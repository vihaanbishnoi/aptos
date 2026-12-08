import Fastify, { LogController, type FastifyInstance } from 'fastify';
import type { Db } from './db.js';
import type { PaymentProvider } from './payment/client.js';
import { registerRoutes } from './routes.js';
import { config } from './config.js';

/** The HTTP app without listening or workers, so tests can drive it with inject(). */
export function buildApp(db: Db, pay: PaymentProvider, opts: { logger?: boolean } = {}): FastifyInstance {
  const app = Fastify({
    logger: opts.logger === false ? false : { level: process.env.LOG_LEVEL ?? 'info' },
    logController: new LogController({ disableRequestLogging: true }),
  });
  app.addHook('onSend', async (_req, reply) => { reply.header('x-replica', config.replicaId); });
  app.setErrorHandler((err: any, _req, reply) => {
    if (err.code === '23514') return reply.code(409).send({ error: 'OUT_OF_STOCK', detail: 'constraint' });
    // malformed input that reached Postgres (bad uuid, number out of range): the caller's
    // mistake, never retryable, so 400 and not 503
    if (err.code === '22P02' || err.code === '22003') return reply.code(400).send({ error: 'BAD_REQUEST' });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: err.code ?? 'BAD_REQUEST', message: err.message });
    app.log.error(err);
    // retryable with the same Idempotency-Key; internal details stay in the log
    return reply.code(503).header('retry-after', '1').send({ error: 'UNAVAILABLE' });
  });
  registerRoutes(app, db, pay);
  return app;
}
