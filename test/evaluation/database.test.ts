import { expect, test } from 'vitest';
import { disposableDatabase } from '../../src/evaluation/database.js';

test('requires an explicit loopback PostgreSQL disposable URL with no override parameters', () => {
  const valid = 'postgresql://cp:fixture@127.0.0.1:52654/control_plane_test';
  expect(disposableDatabase(valid)).toBe(valid);
  for (const candidate of [undefined, '', 'not a URL', valid.replace('127.0.0.1', 'example.invalid'),
    valid.replace(':52654', ''), valid.replace('control_plane_test', 'control_plane'), valid.replace('cp:fixture@', ''),
    `${valid}?host=example.invalid`, `${valid}#`, `${valid}?`, valid.replace('postgresql:', 'http:')]) {
    expect(() => disposableDatabase(candidate)).toThrow(/CP_TEST_DATABASE_URL/);
  }
});
