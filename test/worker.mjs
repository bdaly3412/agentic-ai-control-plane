import { once } from 'node:events';
import { openDb } from '../dist/db.js';
import { work } from '../dist/worker.js';

const pool = openDb(process.env.DATABASE_URL, process.env.CP_SCHEMA);
const [id, pause] = process.argv.slice(2);
try {
  const outcome = await work(pool, process.env.CP_FAKE_URL, {
    id, leaseMs: 1200, onBarrier: async (point) => {
      if (point !== pause) return;
      const released = once(process, 'message');
      process.send(point);
      await released;
    },
  });
  process.send({ outcome });
} finally {
  await pool.end();
  process.disconnect();
}
