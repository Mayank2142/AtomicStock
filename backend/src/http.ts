import Fastify, { type FastifyInstance } from 'fastify';
import { databaseUnavailable, transactionConflict } from './db.js';
import { retryResponse, send } from './idempotency.js';

export function service(replica: string, ready: () => Promise<boolean>): FastifyInstance {
  const app = Fastify({
    logger: process.env.NODE_ENV !== 'test' && { name: replica },
    bodyLimit: 32_768,
    logController: new Fastify.LogController({ disableRequestLogging: true }),
  });
  app.setErrorHandler((error, request, reply) => {
    if (!databaseUnavailable(error) && !transactionConflict(error)) return reply.send(error);
    request.log.warn({ err: error }, 'database temporarily unavailable');
    return send(reply, retryResponse);
  });
  app.get('/healthz', async () => ({ status: 'ok', replica }));
  app.get('/readyz', async (request, reply) => {
    try {
      if (await ready()) return { status: 'ready', replica };
    } catch (error) {
      request.log.warn({ err: error }, 'readiness query failed');
    }
    return reply.code(503).send({ status: 'not_ready', replica });
  });
  return app;
}

export async function listen(app: FastifyInstance): Promise<void> {
  const stop = () => {
    void app.close().catch((error: unknown) => {
      app.log.error({ err: error }, 'shutdown failed');
      process.exitCode = 1;
    });
  };
  process.once('SIGTERM', stop);
  process.once('SIGINT', stop);
  await app.listen({ host: '0.0.0.0', port: Number(process.env.PORT ?? 3000), backlog: 4_096 });
}
