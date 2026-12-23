import Redis from 'ioredis';
import { config } from './config';
export const redis = new Redis(config.redisUrl, { maxRetriesPerRequest: 3 });
export const GEO_KEY = 'riders:geo';   // GEO set: rider id -> position
export const SEEN_KEY = 'riders:seen'; // ZSET: rider id -> last ping (ms)
