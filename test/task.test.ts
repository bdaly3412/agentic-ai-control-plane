import { expect, test } from 'vitest';
import { effectKey, fixtureUrl, parsePayload, validateReceipt } from '../src/task.js';

test('effect key is deterministic and binds the run and payload', () => {
  const payload = parsePayload({ message: 'echo' });
  const key = effectKey('one', payload);
  expect(key).toMatch(/^[0-9a-f]{64}$/);
  expect(effectKey('one', { message: 'echo' })).toBe(key);
  expect(effectKey('two', payload)).not.toBe(key);
  expect(effectKey('one', { message: 'changed' })).not.toBe(key);
});

test('rejects invalid payloads and cross-effect or mismatched receipts', () => {
  expect(() => parsePayload({ message: '', surplus: true })).toThrow();
  expect(() => parsePayload({ message: 'x\0' })).toThrow();
  expect(() => parsePayload({ message: '\ud800' })).toThrow();
  const payload = { message: 'echo' };
  const receipt = { effectKey: 'key', payload, result: { echoed: 'echo' } };
  expect(validateReceipt(receipt, 'key', payload)).toEqual({ echoed: 'echo' });
  expect(() => validateReceipt(receipt, 'other key', payload)).toThrow();
  expect(() => validateReceipt(receipt, 'key', { message: 'other payload' })).toThrow();
  expect(() => validateReceipt({ ...receipt, result: { echoed: 'wrong' } }, 'key', payload)).toThrow();
});

test('the configured fixture is a specific loopback instance', () => {
  const id = 'c5aeecb7-aef7-44dc-bc13-ec94a3a7713e';
  const url = `http://127.0.0.1:3021/${id}`;
  expect(fixtureUrl(url)).toBe(url);
  expect(() => fixtureUrl(url.replace('127.0.0.1', 'example.com'))).toThrow();
  expect(() => fixtureUrl(`http://127.0.0.1:3021/${'-'.repeat(36)}`)).toThrow();
  expect(() => fixtureUrl(`${url}?instance=other`)).toThrow();
});
