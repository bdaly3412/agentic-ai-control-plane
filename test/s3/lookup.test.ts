import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, test } from 'vitest';
import { bodyHash, lookup, objectBody, objectKey, s3Url } from '../../src/s3.js';
import type { S3Target } from '../../src/s3.js';

// Scripted listing/object replies: every non-matching shape must fail closed (never a positive proof).
const key = 'a'.repeat(64);
const payload = { message: 'proof' };
const body = objectBody(payload);
const hash = bodyHash(body);
const name = objectKey(key);
const entry = (o: { kind?: string; key?: string; id?: string; latest?: boolean; size?: number } = {}) =>
  `<${o.kind ?? 'Version'}><Key>${o.key ?? name}</Key><VersionId>${o.id ?? 'v1'}</VersionId><IsLatest>${o.latest ?? true}</IsLatest><ETag>&#34;e&#34;</ETag><Size>${o.size ?? Buffer.byteLength(body)}</Size></${o.kind ?? 'Version'}>`;
const list = (items: string, flag = '<IsTruncated>false</IsTruncated>') =>
  `<ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/">${flag}${items}</ListVersionsResult>`;
const good = { 'x-amz-meta-cp-effect-key': key, 'x-amz-meta-cp-payload-sha256': hash, 'x-amz-version-id': 'v1' };

let server: Server | undefined;
let gets = 0;
afterEach(async () => { await new Promise<void>((r) => { server?.closeAllConnections(); server ? server.close(() => r()) : r(); }); server = undefined; });

async function run(xml: string, objectStatus = 200, objectBody_ = body, headers: Record<string, string> = good, listStatus = 200) {
  server = createServer((request, response) => {
    if (request.url?.includes('versions')) return void response.writeHead(listStatus).end(xml);
    gets++;
    response.writeHead(objectStatus, headers).end(objectBody_);
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('bind');
  const target: S3Target = { url: s3Url(`http://127.0.0.1:${address.port}/bucket-x`), accessKey: 'k', secretKey: 's' };
  return lookup(target, key, payload, 2000);
}

describe('s3 lookup proof', () => {
  test('accepts exactly one matching version', async () => {
    expect(await run(list(entry()))).toMatchObject({ objectKey: name, versionId: 'v1', sha256: hash });
  });
  test.each([
    ['delete marker only', list(entry({ kind: 'DeleteMarker' }))],
    ['version plus delete marker', list(entry() + entry({ kind: 'DeleteMarker', id: 'v2', latest: false }))],
    ['two versions', list(entry() + entry({ id: 'v2', latest: false }))],
    ['truncated listing', list(entry(), '<IsTruncated>true</IsTruncated>')],
    ['missing IsTruncated', list(entry(), '')],
    ['null version id', list(entry({ id: 'null' }))],
    ['prefix sibling key', list(entry({ key: `${name}x` }))],
    ['not latest', list(entry({ latest: false }))],
    ['size mismatch', list(entry({ size: 3 }))],
    ['empty listing', list('')],
    ['not a listing', '<Error/>'],
  ])('rejects %s', async (_label, xml) => { expect(await run(xml)).toBe('invalid'); });
  test('rejects wrong metadata, wrong body, BOM-prefixed body and wrong version header', async () => {
    expect(await run(list(entry()), 200, body, { ...good, 'x-amz-meta-cp-effect-key': 'b'.repeat(64) })).toBe('invalid');
    expect(await run(list(entry()), 200, body, { ...good, 'x-amz-meta-cp-payload-sha256': 'c'.repeat(64) })).toBe('invalid');
    expect(await run(list(entry()), 200, body, { ...good, 'x-amz-version-id': 'v9' })).toBe('invalid');
    expect(await run(list(entry()), 200, body.replace('proof', 'other'))).toBe('invalid');
    // Listing size matches the expected body, so only the byte-exact body comparison can reject a BOM-prefixed body.
    gets = 0;
    expect(await run(list(entry()), 200, `\uFEFF${body}`)).toBe('invalid');
    expect(gets).toBe(1);
    expect(await run(list(entry()), 404)).toBe('invalid');
  });
  test('service errors are transient, never a conclusion about the object', async () => {
    for (const status of [401, 403, 429, 503]) expect(await run(list(entry()), 200, body, good, status)).toBe('transient');
  });
});
