import { config } from './config.js';
import { createPool, migrate } from './db.js';
import { buildApp } from './app.js';
import { startWorkers } from './workers.js';
import { httpPayment } from './payment/client.js';

const db = createPool(config.databaseUrl, Number(process.env.DB_POOL ?? 30));

for (let i = 0; ; i++) {
  try { await migrate(db); break; } catch (e: any) {
    if (i > 30) throw e;
    console.warn('database not ready, retrying:', e.message);
    await new Promise((r) => setTimeout(r, 1000));
  }
}

const app = buildApp(db, httpPayment);
const stop = config.workersEnabled
  ? startWorkers(db, httpPayment, (msg, extra) => app.log.info(extra ?? {}, msg))
  : () => {};

await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ replica: config.replicaId }, 'inventory engine up');

const shutdown = async () => { stop(); await app.close(); await db.end(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
