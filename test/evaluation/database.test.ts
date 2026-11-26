import { expect, test } from 'vitest';
import { disposableDatabase, withDisposableSchema } from '../../src/evaluation/database.js';
import { Client } from 'pg';

test('requires an explicit loopback PostgreSQL disposable URL with no override parameters', () => {
  const valid = 'postgresql://cp:fixture@127.0.0.1:52654/control_plane_test';
  expect(disposableDatabase(valid)).toBe(valid);
  for (const candidate of [undefined, '', 'not a URL', valid.replace('127.0.0.1', 'example.invalid'),
    valid.replace(':52654', ''), valid.replace('control_plane_test', 'control_plane'), valid.replace('cp:fixture@', ''),
    `${valid}?host=example.invalid`, `${valid}#`, `${valid}?`, valid.replace('postgresql:', 'http:')]) {
    expect(() => disposableDatabase(candidate)).toThrow(/CP_TEST_DATABASE_URL/);
  }
});

test('drops only its random schema when the evaluation body fails', async () => {
  const connection = disposableDatabase(process.env.CP_TEST_DATABASE_URL);
  const failure = new Error('fixture failure');
  const inspector = new Client({ connectionString: connection, connectionTimeoutMillis: 2000, query_timeout: 2000 });
  await inspector.connect();
  let schema: string | undefined;
  try {
    await expect(withDisposableSchema(connection, async created => {
      schema = created;
      expect(created).toMatch(/^cp_eval_[a-f0-9]{32}$/);
      expect((await inspector.query('SELECT to_regnamespace($1) IS NOT NULL AS present', [created])).rows[0]?.present).toBe(true);
      throw failure;
    })).rejects.toBe(failure);
    expect(schema).toBeDefined();
    expect((await inspector.query('SELECT to_regnamespace($1) IS NOT NULL AS present', [schema])).rows[0]?.present).toBe(false);
  } finally {
    await inspector.end();
  }
});
