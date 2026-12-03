import { afterAll, beforeAll } from 'vitest';
import { startEmulator } from './s3/emulator.js';
import { defineScenarios } from './s3/scenarios.js';

// Deterministic coverage: no sandbox credentials, no Docker beyond the test PostgreSQL.
let emulator: Awaited<ReturnType<typeof startEmulator>>;
beforeAll(async () => { emulator = await startEmulator(); });
afterAll(async () => { await emulator.close(); });

defineScenarios(() => ({ name: 'emulator', base: emulator.base, accessKey: 'emulated', secretKey: 'emulated-secret' }),
  's3 recovery against a scripted S3 emulator');
