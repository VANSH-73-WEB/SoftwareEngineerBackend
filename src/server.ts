import { buildApp } from './app';
import { config } from './config';
import { migrate, pool } from './db';
import { redis } from './redis';
import { seed } from './seed';
import { startWorker } from './services/dispatch';

async function main() {
  await migrate();
  await seed();
  const app = await buildApp();
  const stop = config.runWorker ? startWorker() : () => {};
  await app.listen({ port: config.port, host: '0.0.0.0' });
  console.log(`Tomato Live listening on :${config.port} (docs at /docs, worker=${config.runWorker}, evalHooks=${config.evalHooks})`);
  const shutdown = async () => { stop(); await app.close(); await pool.end(); redis.disconnect(); process.exit(0); };
  process.on('SIGTERM', shutdown); process.on('SIGINT', shutdown);
}
main().catch((e) => { console.error(e); process.exit(1); });
