import Fastify from 'fastify';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import { readFileSync } from 'fs';
import { join } from 'path';
import { ZodError } from 'zod';
import { AppError } from './errors';
import { config } from './config';
import { pool } from './db';
import { redis } from './redis';
import { authRoutes } from './routes/auth';
import { orderRoutes } from './routes/orders';
import { paymentRoutes } from './routes/payments';
import { supportRoutes } from './routes/support';
import { adminRoutes } from './routes/admin';

const DOCS_HTML = `<!doctype html><html><head><title>Tomato Live API</title><meta charset="utf-8">
<link rel="stylesheet" href="https://unpkg.com/swagger-ui-dist@5/swagger-ui.css"></head><body><div id="ui"></div>
<script src="https://unpkg.com/swagger-ui-dist@5/swagger-ui-bundle.js"></script>
<script>SwaggerUIBundle({url:'/openapi.json',dom_id:'#ui'})</script></body></html>`;

export async function buildApp() {
  const app = Fastify({ logger: process.env.LOG === 'true', bodyLimit: 1_000_000 });
  await app.register(cors, { origin: true });
  // Limit per authenticated user (token), falling back to IP, so a load test from one IP is not throttled as one client.
  await app.register(rateLimit, { max: config.rateLimitMax, timeWindow: '1 minute', keyGenerator: (req) => (req.headers.authorization as string)?.slice(-40) || req.ip });

  // Keep the raw body: the payment webhook signature is computed over the exact bytes received.
  app.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    req.rawBody = body as string;
    if (!body) return done(null, {});
    try { done(null, JSON.parse(body as string)); } catch { done(new AppError(400, 'INVALID_JSON', 'Body is not valid JSON') as any); }
  });

  app.setErrorHandler((err: any, _req, reply) => {
    if (err instanceof ZodError) return reply.code(400).send({ error: { code: 'VALIDATION_ERROR', message: 'Invalid request', details: err.issues.map((i) => ({ path: i.path.join('.'), message: i.message })) } });
    if (err instanceof AppError) return reply.code(err.status).send({ error: { code: err.code, message: err.message, details: err.details } });
    if (err.statusCode && err.statusCode < 500) return reply.code(err.statusCode).send({ error: { code: err.code || 'BAD_REQUEST', message: err.message } });
    console.error(err);
    return reply.code(500).send({ error: { code: 'INTERNAL', message: 'Internal server error' } });
  });
  app.setNotFoundHandler((_req, reply) => reply.code(404).send({ error: { code: 'NOT_FOUND', message: 'Route not found' } }));

  app.get('/health', async () => { await pool.query('SELECT 1'); await redis.ping(); return { ok: true }; });
  app.get('/openapi.json', async (_req, reply) => reply.type('application/json').send(readFileSync(join(__dirname, '..', 'openapi.json'), 'utf8')));
  app.get('/docs', async (_req, reply) => reply.type('text/html').send(DOCS_HTML));

  await app.register(authRoutes);
  await app.register(orderRoutes);
  await app.register(paymentRoutes);
  await app.register(supportRoutes);
  await app.register(adminRoutes);
  return app;
}
