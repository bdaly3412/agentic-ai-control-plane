import { createHash } from 'node:crypto';
import { createProvider, ProviderError } from './providers/index.js';
import type { ChatProvider, ChatRequest, ChatResult, ProviderConfig, ProviderKind } from './providers/index.js';
import type { Payload } from './task.js';

export const modelText = 'model-text-v1';
export const modelLength = 'model-text-length-v1';
export const modelKinds: readonly ProviderKind[] = ['openai-compatible', 'ollama'];
export type ModelTask = typeof modelText | typeof modelLength;
export type ModelResult = { text: string } | { length: number };
export type ModelSelection = { kind: ProviderKind; fingerprint: string; adapter: ChatProvider };

export function modelSelection(kind: ProviderKind, env: NodeJS.ProcessEnv = process.env): ModelSelection {
  const { CP_MODEL: model, CP_PROVIDER_URL: baseUrl, CP_PROVIDER_AUTH, CP_PROVIDER_AUTH_ENV } = env;
  if (!model || !baseUrl) throw new ProviderError('invalid_config');
  let auth: ProviderConfig['auth'];
  if (CP_PROVIDER_AUTH === 'none' && CP_PROVIDER_AUTH_ENV === undefined) auth = { kind: 'none' };
  else if (CP_PROVIDER_AUTH === 'bearer-env' && CP_PROVIDER_AUTH_ENV) auth = { kind: 'bearer-env', env: CP_PROVIDER_AUTH_ENV };
  else throw new ProviderError('invalid_config');
  const adapter = createProvider({ kind, model, baseUrl, auth });
  const fingerprint = createHash('sha256').update(JSON.stringify([kind, model, new URL(baseUrl).origin, auth])).digest('hex');
  return { kind, fingerprint, adapter };
}

const lengthTool = {
  name: 'text_length', description: 'Count Unicode code points in the supplied text.',
  parameters: { type: 'object', properties: { text: { type: 'string', minLength: 1, maxLength: 256 } },
    required: ['text'], additionalProperties: false },
};

export function modelRequest(task: ModelTask, payload: Payload): ChatRequest {
  return { messages: [{ role: 'user', content: payload.message }], ...(task === modelLength ? { tools: [lengthTool] } : {}) };
}

export function modelResult(task: ModelTask, { message }: ChatResult): ModelResult | null {
  if (task === modelText) return !message.toolCalls.length && message.content !== null ? { text: message.content } : null;
  const [call] = message.toolCalls;
  if (!call || message.toolCalls.length !== 1 || call.name !== lengthTool.name) return null;
  const { text } = call.arguments;
  if (Object.keys(call.arguments).length !== 1 || typeof text !== 'string' || text.length === 0 || text.length > 512) return null;
  const length = [...text].length;
  return length <= 256 ? { length } : null;
}
