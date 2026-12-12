import { describe, expect, test } from 'vitest';
import { defineScenarios } from '../s3/scenarios.js';

// Real-service run: needs a disposable SeaweedFS (see compose.sandbox.yaml and docs/sandbox-pilot.md).
// Excluded from `npm test`; run with `npm run test:sandbox`. Requires CP_SANDBOX_S3_BASE, CP_SANDBOX_S3_ACCESS_KEY, CP_SANDBOX_S3_SECRET_KEY.
const base = process.env.CP_SANDBOX_S3_BASE;
const accessKey = process.env.CP_SANDBOX_S3_ACCESS_KEY;
const secretKey = process.env.CP_SANDBOX_S3_SECRET_KEY;

if (!base || !accessKey || !secretKey) {
  describe('s3 recovery against a real SeaweedFS sandbox', () => {
    test('needs sandbox environment variables', () => { expect.fail('CP_SANDBOX_S3_BASE, CP_SANDBOX_S3_ACCESS_KEY and CP_SANDBOX_S3_SECRET_KEY are required'); });
  });
} else {
  if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(base)) throw new Error('CP_SANDBOX_S3_BASE must be http://127.0.0.1:<port>');
  defineScenarios(() => ({ name: 'seaweedfs', base, accessKey, secretKey }), 's3 recovery against a real SeaweedFS sandbox');
}
