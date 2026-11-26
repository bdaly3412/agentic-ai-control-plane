import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { IncomingMessage } from 'node:http';
import { parsePayload } from './task.js';
import type { Receipt } from './task.js';

async function readPayload(request: IncomingMessage) {
  let body = '';
  for await (const chunk of request.setEncoding('utf8')) {
    body += chunk;
    if (body.length > 4096) throw new Error('fixture request too large');
  }
  return parsePayload(JSON.parse(body) as unknown);
}

type Mode = 'normal' | 'hold_after_effect' | 'hold_without_receipt' | 'drop_without_receipt' | 'truncate' | 'corrupt_receipt' | 'oversize';

export async function startFixture(mode: Mode = 'normal', receiptFailures: readonly (429 | 500 | 503 | 'drop')[] = []) {
  const instance = randomUUID();
  const ledger = new Map<string, Receipt>();
  const counts = { posts: 0, effects: 0, reads: 0 };
  const server = createServer(async (request, response) => {
    const [, pathInstance, route, key, ...rest] = request.url?.split('/') ?? [];
    if (pathInstance !== instance || route !== 'effects' || !key || !/^[0-9a-f]{64}$/.test(key) || rest.length) {
      response.writeHead(404).end();
      return;
    }
    if (request.method === 'GET') {
      const failure = receiptFailures[counts.reads++];
      if (failure === 'drop') return response.destroy();
      if (failure) return response.writeHead(failure).end();
      const receipt = ledger.get(key);
      if (!receipt) response.writeHead(404).end();
      else {
        const body = mode === 'corrupt_receipt' ? { ...receipt, payload: { message: 'wrong payload' } } : receipt;
        response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(body));
      }
      return;
    }
    if (request.method !== 'POST') {
      response.writeHead(405).end();
      return;
    }
    counts.posts++;
    try {
      const payload = await readPayload(request);
      if (mode === 'hold_without_receipt') return;
      if (mode === 'drop_without_receipt') {
        response.destroy();
        return;
      }
      if (ledger.has(key)) {
        response.writeHead(409).end();
        return;
      }
      const receipt = { effectKey: key, payload, result: { echoed: payload.message } };
      ledger.set(key, receipt);
      counts.effects++;
      if (mode === 'hold_after_effect' || mode === 'corrupt_receipt') return;
      if (mode === 'truncate') {
        response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"broken":');
        return;
      }
      response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(receipt) + (mode === 'oversize' ? ' '.repeat(4096) : ''));
    } catch {
      response.writeHead(400).end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fixture failed to bind TCP');
  return {
    url: `http://127.0.0.1:${address.port}/${instance}`,
    counts,
    receipt: (key: string) => ledger.get(key),
    close: () => new Promise<void>((resolve, reject) => {
      server.close((error) => error ? reject(error) : resolve());
      server.closeAllConnections();
    }),
  };
}
