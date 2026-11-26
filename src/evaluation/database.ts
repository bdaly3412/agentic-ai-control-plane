import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';

export function disposableDatabase(value: string | undefined): string {
  const url = value && URL.canParse(value) ? new URL(value) : null;
  if (!value || /[\s?#]/.test(value) || !url || !['postgres:', 'postgresql:'].includes(url.protocol) ||
      url.hostname !== '127.0.0.1' || !/^\d{1,5}$/.test(url.port) || Number(url.port) < 1 || Number(url.port) > 65535 ||
      !url.username || !url.password || !/^\/[a-z][a-z0-9_]*_test$/.test(url.pathname)) {
    throw new Error('CP_TEST_DATABASE_URL must be an explicit postgres URL with credentials, 127.0.0.1, a port, and a *_test database (no query or fragment)');
  }
  return value;
}

export async function withDisposableSchema<T>(connection: string, use: (schema: string) => Promise<T>): Promise<T> {
  const admin = new Pool({ connectionString: disposableDatabase(connection), ssl: false, max: 1,
    connectionTimeoutMillis: 2000, query_timeout: 3000, statement_timeout: 2000, lock_timeout: 1000 });
  // An idle connection can die during CLI execution; cleanup uses a fresh connection if needed.
  admin.on('error', () => {});
  const schema = `cp_eval_${randomUUID().replaceAll('-', '')}`;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
    try {
      return await use(schema);
    } finally {
      try {
        await admin.query(`DROP SCHEMA ${schema} CASCADE`);
        const { rows } = await admin.query<{ present: boolean }>('SELECT to_regnamespace($1) IS NOT NULL AS present', [schema]);
        if (rows[0]?.present !== false) throw new Error('schema still present');
      } catch {
        throw new Error(`could not verify cleanup of disposable schema ${schema}`);
      }
    }
  } finally {
    await admin.end();
  }
}
