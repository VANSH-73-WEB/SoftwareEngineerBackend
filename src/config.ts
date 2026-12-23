const env = process.env;
export const config = {
  port: Number(env.PORT || 3000),
  databaseUrl: env.DATABASE_URL || 'postgres://tomato:tomato@localhost:5432/tomato',
  redisUrl: env.REDIS_URL || 'redis://localhost:6379',
  jwtSecret: env.JWT_SECRET || 'dev-secret-change-me',
  webhookSecret: env.WEBHOOK_SECRET || 'whsec_aiopen_r2_test',
  evalHooks: env.EVAL_HOOKS === 'true',
  seedDemo: env.SEED_DEMO !== 'false',
  adminEmail: env.ADMIN_EMAIL || 'admin@tomato.test',
  adminPassword: env.ADMIN_PASSWORD || 'Admin@12345',
  offerTtlMs: Number(env.OFFER_TTL_MS || 30000),
  riderOfflineMs: Number(env.RIDER_OFFLINE_MS || 60000),
  dispatchRadiusKm: Number(env.DISPATCH_RADIUS_KM || 5),
  rateLimitMax: Number(env.RATE_LIMIT_MAX || 1200),
  runWorker: env.RUN_WORKER !== 'false',
  anthropicKey: env.ANTHROPIC_API_KEY || '',
  anthropicModel: env.ANTHROPIC_MODEL || 'claude-sonnet-5-5',
};
