// src/redis/rateLimit.ts

// Fixed-window counters. They live in Redis so that a limit applies across all
// server instances, not once per instance.

import { getCacheClient } from './client';

export interface RateLimit {
    max: number;
    windowSeconds: number;
}

// Counts one attempt. Returns 0 if it is allowed, otherwise the number of
// seconds until the window resets.
// If Redis is unavailable, attempts are allowed: an outage shouldn't lock everyone out.
export async function hitRateLimit(name: string, { max, windowSeconds }: RateLimit): Promise<number> {
    const key = `ratelimit:${name}`;
    try {
        const redis = getCacheClient();
        // While reconnecting, commands would queue and the request would hang
        if (!redis.isReady) return 0;

        // SET NX starts a window with its expiry; INCR keeps that expiry
        const replies = await redis
            .multi()
            .set(key, 0, { EX: windowSeconds, NX: true })
            .incr(key)
            .ttl(key)
            .exec();
        const count = replies[1] as number;
        const ttl = replies[2] as number;
        return count > max ? Math.max(ttl, 1) : 0;
    } catch {
        return 0; // the Redis client logs its own connection errors
    }
}
