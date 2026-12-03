import { createHash, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';

// Scripted, in-memory stand-in for the slice of S3 the adapter uses (bucket, versioning, PutObject,
// ListObjectVersions, GetObject?versionId). It exists so deterministic failure coverage runs in CI without
// any sandbox credentials. It is NOT the live evidence: the sandbox suite runs the same scenarios against SeaweedFS.
type Version = { id: string; body: string; meta: Record<string, string>; etag: string };

export async function startEmulator() {
  const buckets = new Map<string, Map<string, Version[]>>();
  const counts = { puts: 0 };
  const server = createServer(async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://x');
    const [, bucket = '', ...rest] = url.pathname.split('/');
    const key = rest.map(decodeURIComponent).join('/');
    if (!request.headers.authorization?.startsWith('AWS4-HMAC-SHA256 ')) return void response.writeHead(403).end();
    let body = '';
    for await (const chunk of request.setEncoding('utf8')) body += chunk;
    if (request.method === 'PUT' && !key) {
      if (url.searchParams.has('versioning')) return void response.writeHead(buckets.has(bucket) ? 200 : 404).end();
      const existed = buckets.has(bucket);
      if (!existed) buckets.set(bucket, new Map());
      return void response.writeHead(existed ? 409 : 200).end();
    }
    const objects = buckets.get(bucket);
    if (!objects) return void response.writeHead(404).end();
    if (request.method === 'PUT') {
      counts.puts++;
      const meta = Object.fromEntries(Object.entries(request.headers).filter(([name]) => name.startsWith('x-amz-meta-')).map(([n, v]) => [n, String(v)]));
      const version = { id: randomUUID().replaceAll('-', ''), body, meta, etag: createHash('md5').update(body).digest('hex') };
      objects.set(key, [version, ...(objects.get(key) ?? [])]);
      return void response.writeHead(200, { ETag: `"${version.etag}"`, 'x-amz-version-id': version.id }).end();
    }
    if (request.method === 'GET' && url.searchParams.has('versions')) {
      const prefix = url.searchParams.get('prefix') ?? '';
      const items = [...objects].filter(([name]) => name.startsWith(prefix)).flatMap(([name, versions]) => versions.map((v, i) =>
        `<Version><Key>${name}</Key><VersionId>${v.id}</VersionId><IsLatest>${i === 0}</IsLatest><ETag>&#34;${v.etag}&#34;</ETag><Size>${Buffer.byteLength(v.body)}</Size></Version>`));
      return void response.writeHead(200, { 'Content-Type': 'application/xml' }).end(
        `<?xml version="1.0"?><ListVersionsResult xmlns="http://s3.amazonaws.com/doc/2006-03-01/"><Name>${bucket}</Name><IsTruncated>false</IsTruncated>${items.join('')}</ListVersionsResult>`);
    }
    if (request.method === 'GET') {
      const found = objects.get(key)?.find((v) => v.id === url.searchParams.get('versionId'));
      if (!found) return void response.writeHead(404).end();
      return void response.writeHead(200, { ETag: `"${found.etag}"`, 'x-amz-version-id': found.id, 'Content-Type': 'application/json', ...found.meta }).end(found.body);
    }
    response.writeHead(405).end();
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('emulator failed to bind');
  return {
    base: `http://127.0.0.1:${address.port}`, counts,
    close: () => new Promise<void>((resolve, reject) => { server.close((e) => e ? reject(e) : resolve()); server.closeAllConnections(); }),
  };
}
