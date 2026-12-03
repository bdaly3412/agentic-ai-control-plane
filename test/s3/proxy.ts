import { createServer, request as send } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';

// Transparent forwarding proxy between the worker and the S3 service. It counts requests independently of the
// worker and the service, and injects faults at the network boundary only:
//  - hold_put_reply: forward the PUT, let the service commit it, then withhold the reply (a lost reply).
//  - lookupFailures: answer the next read requests with 503 or a dropped connection WITHOUT forwarding them.
export type LookupFailure = 503 | 'drop';
export type ProxyMode = 'normal' | 'hold_put_reply';

export async function startProxy(backendBase: string, bucket: string) {
  const backend = new URL(backendBase);
  const state = { mode: 'normal' as ProxyMode, lookupFailures: [] as LookupFailure[] };
  const counts = { puts: 0, lists: 0, gets: 0, failedReads: 0, other: 0 };
  const held: ServerResponse[] = [];
  const handler = (incoming: IncomingMessage, outgoing: ServerResponse) => {
    const url = new URL(incoming.url ?? '/', 'http://x');
    const isList = incoming.method === 'GET' && url.searchParams.has('versions');
    const isWrite = incoming.method === 'PUT' && url.pathname.startsWith(`/${bucket}/`);
    if (incoming.method !== 'GET' && !isWrite) counts.other++;
    if (incoming.method === 'GET') {
      if (isList) counts.lists++; else counts.gets++;
      const failure = state.lookupFailures.shift();
      if (failure) {
        counts.failedReads++;
        incoming.resume();
        if (failure === 'drop') return void outgoing.destroy();
        return void outgoing.writeHead(failure).end();
      }
    }
    if (isWrite) counts.puts++;
    const upstream = send({ host: backend.hostname, port: backend.port, method: incoming.method, path: incoming.url, headers: incoming.headers }, (reply) => {
      if (isWrite && state.mode === 'hold_put_reply') {
        reply.resume();
        held.push(outgoing);
        return;
      }
      outgoing.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(outgoing);
    });
    upstream.on('error', () => outgoing.destroy());
    incoming.pipe(upstream);
  };
  const server = createServer(handler);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('proxy failed to bind');
  return {
    url: `http://127.0.0.1:${address.port}/${bucket}`, counts, state,
    close: () => new Promise<void>((resolve, reject) => {
      for (const response of held) response.destroy();
      server.close((e) => e ? reject(e) : resolve());
      server.closeAllConnections();
    }),
  };
}
