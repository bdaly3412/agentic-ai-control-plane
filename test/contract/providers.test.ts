import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { gzipSync } from 'node:zlib';
import { afterEach, expect, test } from 'vitest';
import { createProvider, ProviderError } from '../../src/providers/index.js';
import type { ChatRequest, ProviderConfig } from '../../src/providers/index.js';

const messages = [{ role: 'user', content: 'Hello' }] as const;
const tools = [{ name: 'lookup', description: 'Look up a city', parameters: { type: 'object' } }];
const kinds = ['openai-compatible', 'ollama'] as const;
const config = { model: 'test-model', auth: { kind: 'none' } } as const;
const close: (() => Promise<void>)[] = [];

afterEach(async () => {
  for (const stop of close.splice(0)) await stop();
});

async function serve(handle: (response: ServerResponse, request: IncomingMessage) => void) {
  const requests: { path: string | undefined; method: string | undefined; auth: string | undefined; body: unknown }[] = [];
  const server = createServer(async (request, response) => {
    let text = '';
    for await (const chunk of request) text += chunk;
    requests.push({ path: request.url, method: request.method, auth: request.headers.authorization, body: JSON.parse(text) });
    handle(response, request);
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  close.push(() => new Promise((resolve, reject) => {
    server.close((error) => error ? reject(error) : resolve());
    server.closeAllConnections();
  }));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('missing fixture address');
  return { baseUrl: `http://127.0.0.1:${address.port}`, requests };
}

function json(response: ServerResponse, value: unknown) {
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(value));
}

test.each(kinds)('%s posts exactly its protocol and normalizes a function call', async (kind) => {
  const openai = kind === 'openai-compatible';
  const fixture = await serve((response) => json(response, openai ? {
    object: 'chat.completion',
    choices: [{ finish_reason: 'tool_calls', message: {
      role: 'assistant', content: null,
      tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'lookup', arguments: '{"city":"Bath"}' } }],
    } }],
    usage: { prompt_tokens: 4, completion_tokens: 3 },
  } : {
    done: true, done_reason: 'stop',
    message: { role: 'assistant', content: '', tool_calls: [{ function: { name: 'lookup', arguments: { city: 'Bath' } } }] },
    prompt_eval_count: 4, eval_count: 3,
  }));
  const provider = createProvider({ ...config, kind, baseUrl: fixture.baseUrl });
  expect(await provider.chat({ messages, tools })).toEqual({
    message: { role: 'assistant', content: null, toolCalls: [{ ...(openai ? { id: 'call_1' } : {}), name: 'lookup', arguments: { city: 'Bath' } }] },
    finishReason: 'tool_calls', usage: { inputTokens: 4, outputTokens: 3 },
  });
  expect(fixture.requests).toEqual([{
    path: openai ? '/v1/chat/completions' : '/api/chat', method: 'POST', auth: undefined,
    body: { model: 'test-model', messages, stream: false, tools: tools.map((tool) => ({ type: 'function', function: tool })) },
  }]);
});

test.each(kinds)('%s reports absent usage as unknown', async (kind) => {
  const message = { role: 'assistant', content: 'Hi' };
  const fixture = await serve((response) => json(response, kind === 'openai-compatible' ? {
    choices: [{ finish_reason: 'stop', message }],
  } : { done: true, done_reason: 'stop', message }));
  const provider = createProvider({ ...config, kind, baseUrl: fixture.baseUrl });
  expect(await provider.chat({ messages })).toEqual({ message: { ...message, toolCalls: [] }, finishReason: 'stop', usage: {} });
});

test.each(kinds)('%s returns a sanitized 429 and does not retry', async (kind) => {
  const secret = 'simulated-secret-X123';
  process.env.CP_TEST_PROVIDER_TOKEN = secret;
  try {
    const fixture = await serve((response) => {
      response.writeHead(429, { 'retry-after': '2' });
      response.end(`leaked token ${secret}`);
    });
    const provider = createProvider({ ...config, kind, baseUrl: fixture.baseUrl, auth: { kind: 'bearer-env', env: 'CP_TEST_PROVIDER_TOKEN' } });
    const error: unknown = await provider.chat({ messages }).catch((failure: unknown) => failure);
    expect(error).toBeInstanceOf(ProviderError);
    expect(error).toMatchObject({ code: 'rate_limit', status: 429, retryAfterMs: 2000, safeToReexecute: false });
    expect(String(error) + JSON.stringify(error)).not.toContain(secret);
    expect(error).not.toHaveProperty('cause');
    expect(fixture.requests.map((request) => request.auth)).toEqual([`Bearer ${secret}`]);
  } finally {
    delete process.env.CP_TEST_PROVIDER_TOKEN;
  }
});

test.each(kinds)('%s refuses redirects without reaching the destination', async (kind) => {
  const target = await serve((response) => response.end());
  const fixture = await serve((response) => {
    response.writeHead(307, { location: `${target.baseUrl}/must-not-post` });
    response.end();
  });
  const provider = createProvider({ ...config, kind, baseUrl: fixture.baseUrl });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'redirect', status: 307 });
  expect(fixture.requests).toHaveLength(1);
  expect(target.requests).toHaveLength(0);
});

test('a provider-shaped error in a non-2xx response does not trigger fallback', async () => {
  const fixture = await serve((response) => {
    response.statusCode = 503;
    json(response, { error: 'busy' });
  });
  const provider = createProvider({ ...config, kind: 'ollama', baseUrl: fixture.baseUrl });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'http_error', status: 503, safeToReexecute: false });
  expect(fixture.requests.map(({ path }) => path)).toEqual(['/api/chat']);
});

const assistant = { role: 'assistant', content: 'Hi' };
const openaiResponse = (message: unknown = assistant, finish_reason: unknown = 'stop') => ({ choices: [{ finish_reason, message }] });
const ollamaResponse = (message: unknown = assistant, done_reason: unknown = 'stop') => ({ done: true, done_reason, message });
const fn = (args: unknown = '{}') => ({ name: 'lookup', arguments: args });
const call = { id: 'call_1', type: 'function', function: fn() };

test.each(kinds)('%s preserves reported zero but does not make up missing counters', async (kind) => {
  const openai = kind === 'openai-compatible';
  const fixture = await serve((response) => json(response, openai ? {
    ...openaiResponse(), usage: { completion_tokens: 0, total_tokens: 5 },
  } : { ...ollamaResponse(), eval_count: 0 }));
  const provider = createProvider({ ...config, kind, baseUrl: fixture.baseUrl });
  expect((await provider.chat({ messages })).usage).toEqual(openai ? { outputTokens: 0, totalTokens: 5 } : { outputTokens: 0 });
});

const invalidResponses = [
  ['openai-compatible', 'multiple choices', { choices: [assistant, assistant] }],
  ['openai-compatible', 'wrong role', openaiResponse({ ...assistant, role: 'user' })],
  ['openai-compatible', 'multimodal content', openaiResponse({ ...assistant, content: [{ type: 'text', text: 'Hi' }] })],
  ['openai-compatible', 'legacy function call', openaiResponse({ ...assistant, function_call: fn() })],
  ['openai-compatible', 'refusal payload', openaiResponse({ ...assistant, refusal: 'not supported' })],
  ['openai-compatible', 'missing calls at tool finish', openaiResponse(assistant, 'tool_calls')],
  ['openai-compatible', 'call at stop finish', openaiResponse({ ...assistant, tool_calls: [call] })],
  ['openai-compatible', 'unsupported call type', openaiResponse({ ...assistant, tool_calls: [{ ...call, type: 'custom' }] }, 'tool_calls')],
  ['openai-compatible', 'duplicate call IDs', openaiResponse({ ...assistant, tool_calls: [call, call] }, 'tool_calls')],
  ['openai-compatible', 'array arguments', openaiResponse({ ...assistant, tool_calls: [{ ...call, function: fn('[]') }] }, 'tool_calls')],
  ['openai-compatible', 'object instead of serialized arguments', openaiResponse({ ...assistant, tool_calls: [{ ...call, function: fn({}) }] }, 'tool_calls')],
  ['openai-compatible', 'argument byte limit', openaiResponse({ ...assistant, tool_calls: [{ ...call, function: fn(JSON.stringify({ key: '🌍'.repeat(5000) })) }] }, 'tool_calls')],
  ['openai-compatible', 'oversized content', openaiResponse({ ...assistant, content: 'x'.repeat(65_537) })],
  ['openai-compatible', 'invalid usage count', { ...openaiResponse(), usage: { prompt_tokens: 1.5 } }],
  ['ollama', 'missing completion marker', { done_reason: 'stop', message: assistant }],
  ['ollama', 'null content', ollamaResponse({ ...assistant, content: null })],
  ['ollama', 'unsupported call type', ollamaResponse({ ...assistant, tool_calls: [{ type: 'custom', function: fn({}) }] })],
  ['ollama', 'string instead of object arguments', ollamaResponse({ ...assistant, tool_calls: [{ function: fn('{}') }] })],
  ['ollama', 'array arguments', ollamaResponse({ ...assistant, tool_calls: [{ function: fn([]) }] })],
  ['ollama', 'unsupported finish reason', ollamaResponse(assistant, 'other')],
  ['ollama', 'invalid usage count', { ...ollamaResponse(), eval_count: -1 }],
] as const;

test.each(invalidResponses)('%s rejects %s', async (kind, _name, result) => {
  const fixture = await serve((response) => json(response, result));
  const provider = createProvider({ ...config, kind, baseUrl: fixture.baseUrl });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'invalid_response' });
  expect(fixture.requests).toHaveLength(1);
});

test.each(kinds)('%s rejects length truncation even if the message is otherwise valid', async (kind) => {
  const fixture = await serve((response) => json(response, kind === 'ollama' ? ollamaResponse(assistant, 'length') : openaiResponse(assistant, 'length')));
  const provider = createProvider({ ...config, kind, baseUrl: fixture.baseUrl });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'truncated' });
});

test.each([
  ['openai-compatible', 'text/event-stream', 'data: [DONE]\n\n'],
  ['openai-compatible', 'application/json', '{"object":"chat.completion.chunk","choices":[{"delta":{"content":"a"}}]}'],
  ['ollama', 'application/x-ndjson', '{"done":false}\n{"done":true}\n'],
  ['ollama', 'application/json', '{"done":false}'],
] as const)('%s rejects stream framing (%s)', async (kind, mime, body) => {
  const fixture = await serve((response) => {
    response.setHeader('content-type', mime);
    response.end(body);
  });
  const provider = createProvider({ ...config, kind, baseUrl: fixture.baseUrl });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'streaming_response' });
});

test('rejects a broken HTTP body without replaying the POST', async () => {
  const fixture = await serve((response) => {
    response.writeHead(200, { 'content-type': 'application/json', 'content-length': '500' });
    response.write('{"done":true', () => response.socket?.end());
  });
  const provider = createProvider({ ...config, kind: 'ollama', baseUrl: fixture.baseUrl });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'truncated', safeToReexecute: false });
  expect(fixture.requests).toHaveLength(1);
});

test('a dropped connection before headers is a transport error with no replay', async () => {
  const fixture = await serve((response) => response.destroy());
  const provider = createProvider({ ...config, kind: 'openai-compatible', baseUrl: fixture.baseUrl });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'transport', safeToReexecute: false });
  expect(fixture.requests).toHaveLength(1);
});

test('enforces the decoded byte limit even without EOF', async () => {
  const compressed = gzipSync(JSON.stringify(ollamaResponse({ ...assistant, content: 'x'.repeat(4096) })));
  expect(compressed.byteLength).toBeLessThan(256);
  const fixture = await serve((response) => {
    response.writeHead(200, { 'content-encoding': 'gzip', 'content-type': 'application/json' });
    response.write(compressed);
  });
  const provider = createProvider({ ...config, kind: 'ollama', baseUrl: fixture.baseUrl, maxResponseBytes: 256, timeoutMs: 1000 });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'response_too_large' });
  expect(fixture.requests).toHaveLength(1);
});

test.each([false, true])('times out without retry (headers already sent: %s)', async (sendHeaders) => {
  const fixture = await serve((response) => {
    if (sendHeaders) {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.write('{');
    }
  });
  const provider = createProvider({ ...config, kind: 'openai-compatible', baseUrl: fixture.baseUrl, timeoutMs: 250 });
  await expect(provider.chat({ messages })).rejects.toMatchObject({ code: 'timeout', safeToReexecute: false });
  expect(fixture.requests).toHaveLength(1);
});

test('invalid JSON does not expose a simulated secret via the parser error', async () => {
  const secret = 'simulated-json-secret';
  const fixture = await serve((response) => {
    response.setHeader('content-type', 'application/json');
    response.end(secret);
  });
  const provider = createProvider({ ...config, kind: 'ollama', baseUrl: fixture.baseUrl });
  const error: unknown = await provider.chat({ messages }).catch((failure: unknown) => failure);
  expect(error).toBeInstanceOf(ProviderError);
  expect(error).toMatchObject({ code: 'invalid_response' });
  expect(String(error) + JSON.stringify(error)).not.toContain(secret);
  expect(error).not.toHaveProperty('cause');
});

test.each([
  ['unknown provider', { kind: 'fake' }],
  ['missing explicit auth', { auth: undefined }],
  ['empty model', { model: ' ' }],
  ['bad scheme', { baseUrl: 'ftp://127.0.0.1' }],
  ['embedded credentials', { baseUrl: 'https://name:simulated-secret@example.invalid' }],
  ['query', { baseUrl: 'http://127.0.0.1?key=simulated-secret' }],
  ['fragment', { baseUrl: 'http://127.0.0.1#key' }],
  ['path prefix', { baseUrl: 'http://127.0.0.1/prefix' }],
  ['missing environment variable', { auth: { kind: 'bearer-env', env: 'CP_TEST_ABSENT_PROVIDER_TOKEN' } }],
  ['invalid environment name', { auth: { kind: 'bearer-env', env: 'bad name' } }],
  ['unbounded timeout', { timeoutMs: Infinity }],
  ['invalid body limit', { maxResponseBytes: 0 }],
] as const)('rejects config: %s', (_name, overrides) => {
  expect(() => createProvider({ ...config, kind: 'ollama', ...overrides } as ProviderConfig)).toThrow(
    expect.objectContaining({ code: 'invalid_config' }),
  );
});

test('plaintext auth is restricted to literal loopback and invalid tokens are sanitized', () => {
  const base = { ...config, kind: 'ollama', auth: { kind: 'bearer-env', env: 'CP_TEST_PROVIDER_TOKEN' } } as const;
  try {
    process.env.CP_TEST_PROVIDER_TOKEN = 'simulated-secret';
    expect(() => createProvider({ ...base, baseUrl: 'http://example.invalid' })).toThrow(expect.objectContaining({ code: 'invalid_config' }));
    expect(() => createProvider({ ...base, baseUrl: 'https://example.invalid' })).not.toThrow();
    process.env.CP_TEST_PROVIDER_TOKEN = 'simulated-secret\nInjected: value';
    expect(() => createProvider(base)).toThrow('Provider error: invalid_config');
  } finally {
    delete process.env.CP_TEST_PROVIDER_TOKEN;
  }
});

test.each([
  { messages: [] },
  { messages: [{ role: 'tool', content: 'x' }] },
  { messages: [{ role: 'user', content: 'x'.repeat(65_537) }] },
  { messages, tools: [{ name: 'lookup', parameters: [] }] },
  { messages, tools: [...tools, ...tools] },
])('rejects malformed requests before network I/O (%#)', async (request) => {
  const fixture = await serve((response) => json(response, ollamaResponse()));
  const provider = createProvider({ ...config, kind: 'ollama', baseUrl: fixture.baseUrl });
  await expect(provider.chat(request as ChatRequest)).rejects.toMatchObject({ code: 'invalid_request' });
  expect(fixture.requests).toHaveLength(0);
});
