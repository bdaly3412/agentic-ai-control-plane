import { createHash, createHmac } from 'node:crypto';
import type { Payload } from './task.js';

// Narrow S3 adapter for the v0.2 sandbox pilot: one PutObject write plus a read-only,
// version-aware lookup. Path-style, SigV4, loopback-only, no SDK dependency.

export const s3Task = 's3-object-v1';
export const s3Provider = 's3-sandbox';
export type S3Result = { objectKey: string; versionId: string; etag: string; sha256: string };
export type S3Target = { url: string; accessKey: string; secretKey: string };
export type S3Outcome = S3Result | 'transient' | 'invalid';

const region = 'us-east-1';
const maxXml = 65_536;
const maxBody = 4096;

export function s3Url(value: string | undefined) {
  if (!value) throw new Error('CP_S3_URL must identify a loopback S3 bucket');
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password ||
      url.search || url.hash || !/^\/[a-z0-9][a-z0-9-]{2,62}$/.test(url.pathname)) {
    throw new Error('CP_S3_URL must be http://127.0.0.1:<port>/<bucket>');
  }
  return url.href.replace(/\/$/, '');
}

export function s3Target(env: NodeJS.ProcessEnv = process.env): S3Target | undefined {
  const { CP_S3_URL: url, CP_S3_ACCESS_KEY: accessKey, CP_S3_SECRET_KEY: secretKey } = env;
  if (!url && !accessKey && !secretKey) return undefined;
  if (!url || !accessKey || !secretKey) throw new Error('CP_S3_URL, CP_S3_ACCESS_KEY and CP_S3_SECRET_KEY are all required');
  return { url: s3Url(url), accessKey, secretKey };
}

export const objectKey = (key: string) => `effects/${key}`;
export const objectBody = (payload: Payload) => JSON.stringify({ message: payload.message });
export const bodyHash = (body: string) => createHash('sha256').update(body).digest('hex');

const sha = (value: string) => createHash('sha256').update(value).digest('hex');
const hmac = (key: Buffer | string, value: string) => createHmac('sha256', key).update(value).digest();
const encode = (value: string) => encodeURIComponent(value).replace(/[!'()*]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase()}`);

type Signed = { method: 'GET' | 'PUT' | 'HEAD'; path: string; query?: Record<string, string>; headers?: Record<string, string>; body?: string };

function sign(target: S3Target, { method, path, query = {}, headers = {}, body = '' }: Signed) {
  const origin = new URL(target.url);
  const date = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const all: Record<string, string> = { ...headers, host: origin.host, 'x-amz-content-sha256': sha(body), 'x-amz-date': date };
  const names = Object.keys(all).map((n) => n.toLowerCase()).sort();
  const lower = Object.fromEntries(Object.entries(all).map(([n, v]) => [n.toLowerCase(), v.trim()]));
  const canonicalQuery = Object.entries(query).map(([k, v]) => [encode(k), encode(v)] as const)
    .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([k, v]) => `${k}=${v}`).join('&');
  const canonicalPath = path.split('/').map(encode).join('/');
  const canonical = [method, canonicalPath, canonicalQuery, ...names.map((n) => `${n}:${lower[n]}`), '', names.join(';'), sha(body)].join('\n');
  const scope = `${date.slice(0, 8)}/${region}/s3/aws4_request`;
  const toSign = ['AWS4-HMAC-SHA256', date, scope, sha(canonical)].join('\n');
  const key = hmac(hmac(hmac(hmac(`AWS4${target.secretKey}`, date.slice(0, 8)), region), 's3'), 'aws4_request');
  const authorization = `AWS4-HMAC-SHA256 Credential=${target.accessKey}/${scope}, SignedHeaders=${names.join(';')}, Signature=${createHmac('sha256', key).update(toSign).digest('hex')}`;
  const { host: _host, ...rest } = all;
  const sent: Record<string, string> = { ...rest, Authorization: authorization };
  return { url: `${origin.origin}${canonicalPath}${canonicalQuery ? `?${canonicalQuery}` : ''}`, headers: sent };
}

type Reply = { status: number; headers: Headers; body: string } | 'transient' | 'invalid';

async function call(target: S3Target, request: Signed, timeout: number): Promise<Reply> {
  const { url, headers } = sign(target, request);
  let response: Response;
  try {
    response = await fetch(url, { method: request.method, headers, redirect: 'manual', signal: AbortSignal.timeout(timeout),
      ...(request.body === undefined ? {} : { body: request.body }) });
  } catch {
    return 'transient';
  }
  // 401/403 are treated like an unavailable service: the lookup is retried within the bound, never concluded as "no object".
  if (response.status === 429 || response.status === 401 || response.status === 403 || response.status >= 500) {
    void response.body?.cancel().catch(() => {});
    return 'transient';
  }
  const chunks: Uint8Array[] = [];
  let size = 0;
  const reader = response.body?.getReader();
  try {
    for (;;) {
      const next = await reader?.read();
      if (!next || next.done) break;
      size += next.value.byteLength;
      if (size > maxXml) {
        void reader?.cancel().catch(() => {});
        return 'invalid';
      }
      chunks.push(next.value);
    }
  } catch {
    return 'transient';
  }
  try {
    return { status: response.status, headers: response.headers, body: new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(chunks, size)) };
  } catch {
    return 'invalid';
  }
}

const bucketPath = (target: S3Target) => new URL(target.url).pathname;
const unescapeXml = (v: string) => v.replace(/&#(\d{1,5});/g, (_, n: string) => String.fromCharCode(Number(n)))
  .replaceAll('&quot;', '"').replaceAll('&amp;', '&');

type Entry = { kind: 'Version' | 'DeleteMarker'; key: string; versionId: string; isLatest: boolean; etag: string; size: number };

function parseVersions(xml: string): { entries: Entry[]; truncated: boolean } | null {
  if (!xml.includes('<ListVersionsResult')) return null;
  const entries: Entry[] = [];
  for (const [, kind, inner] of xml.matchAll(/<(Version|DeleteMarker)>([\s\S]*?)<\/\1>/g) as IterableIterator<[string, 'Version' | 'DeleteMarker', string]>) {
    const field = (name: string) => unescapeXml(new RegExp(`<${name}>([^<]*)</${name}>`).exec(inner)?.[1] ?? '');
    entries.push({ kind, key: field('Key'), versionId: field('VersionId'), isLatest: field('IsLatest') === 'true', etag: field('ETag'), size: Number(field('Size')) });
  }
  return { entries, truncated: !/<IsTruncated>false<\/IsTruncated>/.test(xml) };
}

/** The one write. A 200 only means "the service answered"; proof comes from lookup(). */
export async function put(target: S3Target, key: string, payload: Payload, timeout: number): Promise<'sent' | 'transient' | 'invalid'> {
  const body = objectBody(payload);
  const reply = await call(target, {
    method: 'PUT', path: `${bucketPath(target)}/${objectKey(key)}`, body,
    headers: { 'content-type': 'application/json', 'x-amz-meta-cp-effect-key': key, 'x-amz-meta-cp-payload-sha256': bodyHash(body) },
  }, timeout);
  if (typeof reply === 'string') return reply;
  return reply.status === 200 ? 'sent' : 'invalid';
}

/**
 * Read-only proof lookup. Positive only if the bucket holds exactly one version of the key,
 * no delete marker, whose stored metadata and body hash bind it to this effect key and payload.
 * Any extra version (a second write, or tampering) is a mismatch, never "close enough".
 */
export async function lookup(target: S3Target, key: string, payload: Payload, timeout: number): Promise<S3Outcome> {
  const name = objectKey(key);
  const listing = await call(target, { method: 'GET', path: bucketPath(target), query: { versions: '', prefix: name } }, timeout);
  if (typeof listing === 'string') return listing;
  if (listing.status !== 200) return 'invalid';
  const parsed = parseVersions(listing.body);
  if (!parsed || parsed.truncated) return 'invalid';
  const { entries } = parsed;
  const [entry] = entries;
  if (entries.length !== 1 || !entry || entry.kind !== 'Version' || entry.key !== name || !entry.isLatest || !entry.versionId || entry.versionId === 'null') return 'invalid';
  const body = objectBody(payload);
  const expected = bodyHash(body);
  const object = await call(target, { method: 'GET', path: `${bucketPath(target)}/${name}`, query: { versionId: entry.versionId } }, timeout);
  if (typeof object === 'string') return object;
  if (object.status !== 200 || Buffer.byteLength(object.body) > maxBody) return 'invalid';
  const { headers } = object;
  if (object.body !== body || bodyHash(object.body) !== expected || headers.get('x-amz-meta-cp-effect-key') !== key ||
      headers.get('x-amz-meta-cp-payload-sha256') !== expected || headers.get('x-amz-version-id') !== entry.versionId ||
      entry.size !== Buffer.byteLength(body)) return 'invalid';
  return { objectKey: name, versionId: entry.versionId, etag: entry.etag.replaceAll('"', ''), sha256: expected };
}

/** Test and operator helper: count the versions the service itself holds for a key. */
export async function listVersions(target: S3Target, key: string, timeout = 2000) {
  const listing = await call(target, { method: 'GET', path: bucketPath(target), query: { versions: '', prefix: objectKey(key) } }, timeout);
  if (typeof listing === 'string' || listing.status !== 200) throw new Error('version listing failed');
  const parsed = parseVersions(listing.body);
  if (!parsed) throw new Error('version listing failed');
  return parsed.entries;
}

export async function ensureBucket(target: S3Target, timeout = 5000) {
  const made = await call(target, { method: 'PUT', path: bucketPath(target), body: '' }, timeout);
  if (typeof made === 'string' || (made.status !== 200 && made.status !== 409)) throw new Error('bucket create failed');
  const body = '<VersioningConfiguration xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Status>Enabled</Status></VersioningConfiguration>';
  const enabled = await call(target, { method: 'PUT', path: bucketPath(target), query: { versioning: '' }, body }, timeout);
  if (typeof enabled === 'string' || enabled.status !== 200) throw new Error('enabling versioning failed');
}
