import { createHash } from 'node:crypto';

export const task = 'fake-effect-v1';
export const provider = 'fake';
export const uuidPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
export type Payload = { message: string };
export type Result = { echoed: string };
export type Receipt = { effectKey: string; payload: Payload; result: Result };

export function parsePayload(value: unknown): Payload {
  if (!value || typeof value !== 'object' || !('message' in value) ||
      Object.keys(value).length !== 1 || typeof value.message !== 'string' ||
      value.message.length === 0 || value.message.length > 256 || value.message.includes('\0') || !value.message.isWellFormed()) {
    throw new Error('payload requires a well-formed message of 1–256 characters without NUL');
  }
  return { message: value.message };
}

export function effectKey(id: string, payload: Payload, name: string = task) {
  return createHash('sha256').update(JSON.stringify([id, name, name === task ? 'echo' : name === 's3-object-v1' ? 'put' : 'chat', payload.message])).digest('hex');
}

export function fixtureUrl(value: string | undefined) {
  if (!value) throw new Error('CP_FAKE_URL must identify a running loopback fixture');
  const url = new URL(value);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || !url.port || url.username || url.password ||
      url.search || url.hash || !uuidPattern.test(url.pathname.slice(1))) {
    throw new Error('CP_FAKE_URL must be the instance URL printed by cp fixture');
  }
  return url.href;
}

export function validateReceipt(value: unknown, key: string, payload: Payload): Result {
  if (!value || typeof value !== 'object' || !('effectKey' in value) || value.effectKey !== key ||
      !('payload' in value) || parsePayload(value.payload).message !== payload.message ||
      !('result' in value) || !value.result || typeof value.result !== 'object' || !('echoed' in value.result) ||
      value.result.echoed !== payload.message || Object.keys(value.result).length !== 1) {
    throw new Error('receipt does not match the effect and payload');
  }
  return { echoed: value.result.echoed };
}
