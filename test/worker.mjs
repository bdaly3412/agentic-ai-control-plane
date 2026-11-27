import { once } from 'node:events';
import { openDb } from '../dist/db.js';
import { modelSelection } from '../dist/model.js';
import { work } from '../dist/worker.js';

const pool = openDb(process.env.DATABASE_URL, process.env.CP_SCHEMA);
const [id, pause, kind] = process.argv.slice(2);
try {
  const outcome = await work(pool, process.env.CP_FAKE_URL, {
    id, leaseMs: kind ? 4000 : 1200, models: kind ? [modelSelection(kind)] : [], onBarrier: async (point) => {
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
