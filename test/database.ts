import { randomUUID } from 'node:crypto';
import { Pool } from 'pg';
import { openDb } from '../src/db.js';

export async function setupTestDb() {
  const connection = process.env.CP_TEST_DATABASE_URL;
  if (!connection) throw new Error('CP_TEST_DATABASE_URL must identify a disposable PostgreSQL database');
  const admin = new Pool({ connectionString: connection, connectionTimeoutMillis: 2000 });
  const schema = `cp_test_${randomUUID().replaceAll('-', '')}`;
  try {
    await admin.query(`CREATE SCHEMA ${schema}`);
  } catch (error) {
    await admin.end();
    throw error;
  }
  return { pool: openDb(connection, schema), admin, schema, connection };
}

export async function closeTestDb({ pool, admin, schema }: Awaited<ReturnType<typeof setupTestDb>>) {
  try {
    await pool.end();
    await admin.query(`DROP SCHEMA ${schema} CASCADE`);
  } finally {
    await admin.end();
  }
}
