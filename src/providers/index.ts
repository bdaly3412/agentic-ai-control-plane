export type ProviderKind = 'openai-compatible' | 'ollama';
export type ProviderConfig = {
  kind: ProviderKind;
  model: string;
  /** HTTP(S) origin only. Omit to use the selected protocol's loopback origin. */
  baseUrl?: string;
  auth: { kind: 'none' } | { kind: 'bearer-env'; env: string };
  timeoutMs?: number;
  maxResponseBytes?: number;
};

export type ChatRequest = {
  messages: readonly { role: 'system' | 'user' | 'assistant'; content: string }[];
  tools?: readonly { name: string; description?: string; parameters: Record<string, unknown> }[];
};

export type ToolCall = { id?: string; name: string; arguments: Record<string, unknown> };
export type ChatResult = {
  message: { role: 'assistant'; content: string | null; toolCalls: ToolCall[] };
  finishReason: 'stop' | 'tool_calls';
  usage: { inputTokens?: number; outputTokens?: number; totalTokens?: number };
};

export interface ChatProvider {
  chat(request: ChatRequest, deadline?: AbortSignal): Promise<ChatResult>;
}

export type ProviderErrorCode = 'invalid_config' | 'invalid_request' | 'invalid_response' | 'truncated' | 'streaming_response' |
  'response_too_large' | 'timeout' | 'transport' | 'redirect' | 'rate_limit' | 'http_error';

export class ProviderError extends Error {
  readonly safeToReexecute = false;

  /** retryAfterMs is advisory only and does not imply safe reexecution. */
  constructor(readonly code: ProviderErrorCode, readonly status?: number, readonly retryAfterMs?: number) {
    super(`Provider error: ${code}`);
    this.name = 'ProviderError';
  }
}

const protocols = {
  'openai-compatible': { baseUrl: 'http://127.0.0.1:8080', path: '/v1/chat/completions' },
  ollama: { baseUrl: 'http://127.0.0.1:11434', path: '/api/chat' },
} as const;

const maxTextBytes = 65_536;
const maxArgsBytes = 16_384;
const maxTools = 64;

function plainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && Object.getPrototypeOf(value) === Object.prototype;
}

function present(value: unknown): boolean {
  return value !== null && value !== undefined;
}

function object(value: unknown): Record<string, unknown> {
  if (!plainObject(value)) throw new ProviderError('invalid_response');
  return value;
}

function text(value: unknown, maxBytes: number): value is string {
  return typeof value === 'string' && value.length <= maxBytes && value.isWellFormed() &&
    !value.includes('\0') && Buffer.byteLength(value) <= maxBytes;
}

function functionName(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 64 && !/[^a-zA-Z0-9_-]/.test(value);
}

function jsonValue(value: unknown, depth = 0): boolean {
  if (depth > 32) return false;
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  if (typeof value === 'string') return text(value, maxTextBytes);
  if (Array.isArray(value)) return value.every((item) => jsonValue(item, depth + 1));
  return plainObject(value) && Object.entries(value).every(([key, item]) => text(key, maxTextBytes) && jsonValue(item, depth + 1));
}

function encodeRequest(model: string, request: ChatRequest): string {
  const invalid = () => new ProviderError('invalid_request');
  const { messages, tools } = request;
  if (!Array.isArray(messages) || !messages.length || messages.length > 128 ||
      (tools !== undefined && (!Array.isArray(tools) || tools.length > maxTools))) throw invalid();
  const wireMessages = Array.from(messages, (item: unknown) => {
    if (!plainObject(item)) throw invalid();
    const { role, content } = item;
    if ((role !== 'system' && role !== 'user' && role !== 'assistant') || !text(content, maxTextBytes)) throw invalid();
    return { role, content };
  });
  const names = new Set<string>();
  const wireTools = tools && Array.from(tools, (item: unknown) => {
    if (!plainObject(item)) throw invalid();
    const { name, description, parameters } = item;
    if (!functionName(name) || names.has(name) || (description !== undefined && !text(description, 4096)) ||
        !plainObject(parameters) || !jsonValue(parameters) || Buffer.byteLength(JSON.stringify(parameters)) > maxArgsBytes) throw invalid();
    names.add(name);
    return { type: 'function', function: { name, description, parameters } };
  });
  const body = JSON.stringify({ model, messages: wireMessages, stream: false, ...(wireTools ? { tools: wireTools } : {}) });
  if (Buffer.byteLength(body) > 1_048_576) throw invalid();
  return body;
}

function count(value: unknown): number | undefined {
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw new ProviderError('invalid_response');
  return value;
}

function normalize(kind: ProviderKind, body: unknown): ChatResult {
  const root = object(body);
  const openai = kind === 'openai-compatible';
  let choice = root;
  if (openai) {
    if (root.object === 'chat.completion.chunk') throw new ProviderError('streaming_response');
    if (root.object !== undefined && root.object !== 'chat.completion') throw new ProviderError('invalid_response');
    if (!Array.isArray(root.choices) || root.choices.length !== 1) throw new ProviderError('invalid_response');
    choice = object(root.choices[0]);
    if ('delta' in choice) throw new ProviderError('streaming_response');
  } else {
    if (root.done === false) throw new ProviderError('streaming_response');
    if (root.done !== true) throw new ProviderError('invalid_response');
  }
  if (present(root.error)) throw new ProviderError('invalid_response');
  const finish = openai ? choice.finish_reason : root.done_reason;
  if (finish === 'length') throw new ProviderError('truncated');
  if (finish !== 'stop' && !(openai && finish === 'tool_calls')) throw new ProviderError('invalid_response');
  const message = object(choice.message);
  const content = message.content;
  if (message.role !== 'assistant' || (!text(content, maxTextBytes) && !(openai && content === null)) ||
      [message.function_call, message.refusal, message.audio, message.images].some(present)) {
    throw new ProviderError('invalid_response');
  }
  const calls = message.tool_calls === undefined ? [] : message.tool_calls;
  if (!Array.isArray(calls) || calls.length > maxTools || (openai && (finish === 'tool_calls') !== (calls.length > 0)) ||
      (content === null && !calls.length)) throw new ProviderError('invalid_response');
  const ids = new Set<string>();
  const toolCalls = calls.map((value: unknown): ToolCall => {
    const call = object(value);
    const fn = object(call.function);
    if (!functionName(fn.name) || ((openai || call.type !== undefined) && call.type !== 'function')) {
      throw new ProviderError('invalid_response');
    }
    const id = call.id;
    if (openai || id !== undefined) {
      if (!text(id, 256) || !id || /[\s\p{Cc}]/u.test(id) || ids.has(id)) throw new ProviderError('invalid_response');
      ids.add(id);
    }
    let args: Record<string, unknown>;
    if (openai) {
      if (!text(fn.arguments, maxArgsBytes)) throw new ProviderError('invalid_response');
      args = object(JSON.parse(fn.arguments));
    } else {
      args = object(fn.arguments);
    }
    if (!jsonValue(args) || (!openai && Buffer.byteLength(JSON.stringify(args)) > maxArgsBytes)) throw new ProviderError('invalid_response');
    return { ...(typeof id === 'string' ? { id } : {}), name: fn.name, arguments: args };
  });
  const usage: ChatResult['usage'] = {};
  const metrics = openai && present(root.usage) ? object(root.usage) : {};
  const inputTokens = count(openai ? metrics.prompt_tokens : root.prompt_eval_count);
  const outputTokens = count(openai ? metrics.completion_tokens : root.eval_count);
  const totalTokens = openai ? count(metrics.total_tokens) : undefined;
  if (inputTokens !== undefined) usage.inputTokens = inputTokens;
  if (outputTokens !== undefined) usage.outputTokens = outputTokens;
  if (totalTokens !== undefined) usage.totalTokens = totalTokens;

  return {
    message: { role: 'assistant', content: content === '' && toolCalls.length ? null : content, toolCalls },
    finishReason: toolCalls.length ? 'tool_calls' : 'stop',
    usage,
  };
}

function retryAfter(value: string | null): number | undefined {
  if (!value) return;
  const date = /^(Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} GMT$/;
  const ms = /^\d+$/.test(value) ? Number(value) * 1000 : date.test(value) ? Date.parse(value) - Date.now() : NaN;
  if (Number.isSafeInteger(ms)) return Math.max(ms, 0);
}

async function readResponse(response: Response, signal: AbortSignal, limit: number): Promise<string> {
  const mime = response.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase();
  const stream = mime === 'text/event-stream' || mime === 'application/x-ndjson' || mime === 'application/ndjson' || mime === 'application/json-seq';
  if (mime !== 'application/json' || !response.body) {
    void response.body?.cancel().catch(() => {});
    throw new ProviderError(stream ? 'streaming_response' : 'invalid_response');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  let size = 0;
  let raw = '';
  try {
    for (;;) {
      const chunk = await reader.read().catch(() => { throw new ProviderError(signal.aborted ? 'timeout' : 'truncated'); });
      if (chunk.done) return raw + decoder.decode();
      size += chunk.value.byteLength;
      if (size > limit) throw new ProviderError('response_too_large');
      raw += decoder.decode(chunk.value, { stream: true });
    }
  } catch (error) {
    void reader.cancel().catch(() => {});
    throw error instanceof ProviderError ? error : new ProviderError('invalid_response');
  } finally {
    reader.releaseLock();
  }
}

export function createProvider(config: ProviderConfig): ChatProvider {
  const invalid = () => new ProviderError('invalid_config');
  if (!plainObject(config)) throw invalid();
  const { kind, model, auth, timeoutMs = 30_000, maxResponseBytes = 1_048_576 } = config;
  if ((kind !== 'openai-compatible' && kind !== 'ollama') || !text(model, 256) || !model.trim() || /\p{Cc}/u.test(model) ||
      !plainObject(auth) || (auth.kind !== 'none' && auth.kind !== 'bearer-env') ||
      !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 120_000 ||
      !Number.isInteger(maxResponseBytes) || maxResponseBytes < 1 || maxResponseBytes > 4_194_304) throw invalid();
  const protocol = protocols[kind];
  const url = config.baseUrl === undefined ? protocol.baseUrl : config.baseUrl;
  if (!text(url, 2048) || !/^https?:\/\/[^/]+\/?$/i.test(url) || /[\s\p{Cc}\\@?#]/u.test(url)) throw invalid();
  let origin: URL;
  try {
    origin = new URL(url);
  } catch {
    throw invalid();
  }
  if (origin.pathname !== '/') throw invalid();
  const endpoint = new URL(protocol.path, origin);
  const headers = new Headers({ 'content-type': 'application/json', accept: 'application/json' });
  if (auth.kind === 'bearer-env') {
    const loopback = origin.hostname === '[::1]' || /^127\.\d+\.\d+\.\d+$/.test(origin.hostname);
    if ((origin.protocol !== 'https:' && !loopback) || !text(auth.env, 128) ||
        !/^[A-Za-z_][A-Za-z0-9_]*$/.test(auth.env) || /\s/.test(auth.env)) throw invalid();
    const token = process.env[auth.env];
    if (!text(token, 4096) || !/^[A-Za-z0-9._~+/-]+=*$/.test(token) || /\s/.test(token)) throw invalid();
    headers.set('authorization', `Bearer ${token}`);
  }
  return {
    async chat(request, deadline) {
      let body: string;
      try {
        body = encodeRequest(model, request);
      } catch {
        throw new ProviderError('invalid_request');
      }
      const timeout = AbortSignal.timeout(timeoutMs);
      const signal = deadline ? AbortSignal.any([timeout, deadline]) : timeout;
      let response: Response;
      try {
        response = await fetch(endpoint, {
          method: 'POST', redirect: 'manual', headers, signal, body,
        });
      } catch {
        throw new ProviderError(signal.aborted ? 'timeout' : 'transport');
      }
      if (!response.ok) {
        void response.body?.cancel().catch(() => {});
        const status = response.status;
        if (status === 429) throw new ProviderError('rate_limit', status, retryAfter(response.headers.get('retry-after')));
        throw new ProviderError(status >= 300 && status < 400 ? 'redirect' : 'http_error', status);
      }
      const raw = await readResponse(response, signal, maxResponseBytes);
      try {
        return normalize(kind, JSON.parse(raw));
      } catch (error) {
        throw error instanceof ProviderError ? error : new ProviderError('invalid_response');
      }
    },
  };
}
