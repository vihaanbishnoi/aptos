import Fastify from 'fastify';
import { config } from './config.js';
import { createPool, migrate } from './db.js';
import { registerRoutes } from './routes.js';
import { startWorkers } from './workers.js';
import { httpPayment } from './payment/client.js';

const app = Fastify({ logger: { level: process.env.LOG_LEVEL ?? 'info' }, disableRequestLogging: true });
const db = createPool(config.databaseUrl, Number(process.env.DB_POOL ?? 30));

for (let i = 0; ; i++) {
  try { await migrate(db); break; } catch (e: any) {
    if (i > 30) throw e;
    app.log.warn({ err: e.message }, 'database not ready, retrying');
    await new Promise((r) => setTimeout(r, 1000));
  }
}

app.addHook('onSend', async (_req, reply) => { reply.header('x-replica', config.replicaId); });
app.setErrorHandler((err: any, _req, reply) => {
  if (err.code === '23514') return reply.code(409).send({ error: 'OUT_OF_STOCK', detail: 'constraint' });
  if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.code ?? 'BAD_REQUEST', message: err.message });
  app.log.error(err);
  return reply.code(503).send({ error: 'UNAVAILABLE', message: err.message });
});

registerRoutes(app, db, httpPayment);
const stop = config.workersEnabled
  ? startWorkers(db, httpPayment, (msg, extra) => app.log.info(extra ?? {}, msg))
  : () => {};

await app.listen({ port: config.port, host: '0.0.0.0' });
app.log.info({ replica: config.replicaId }, 'inventory engine up');

const shutdown = async () => { stop(); await app.close(); await db.end(); process.exit(0); };
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);
