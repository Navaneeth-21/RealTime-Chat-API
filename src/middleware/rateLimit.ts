// src/middleware/rateLimit.ts

import { createHash } from 'crypto';
import { Request, Response, NextFunction } from 'express';
import { Socket } from 'socket.io';
import { RateLimit, hitRateLimit } from '../redis/rateLimit';
import { SocketData, SocketErrorCode, ClientToServerEvents, ServerToClientEvents } from '../types/socket.types';
import { logger } from '../utils/logger';

const MINUTE = 60;
const HOUR = 60 * MINUTE;

// -------------- HTTP --------------------

let warnedAboutProxy = false;

function clientIp(req: Request): string {
    const forwarded = req.headers['x-forwarded-for'];
    if (forwarded && !req.app.get('trust proxy') && !warnedAboutProxy) {
        warnedAboutProxy = true;
        const hops = String(forwarded).split(',').length;
        logger.warn(
            'Requests arrive through a proxy but TRUST_PROXY is not set, so all clients share ' +
            `one IP rate limit. This request passed through ${hops} proxies: if it is a normal ` +
            `request, set TRUST_PROXY=${hops}`
        );
    }
    return req.ip ?? 'unknown';
}

function httpRateLimit(name: string, limit: RateLimit, keyOf: (req: Request) => string) {
    return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
        const retryAfter = await hitRateLimit(`${name}:${keyOf(req)}`, limit);
        if (!retryAfter) return next();
        res.set('Retry-After', String(retryAfter));
        res.status(429).json({ error: 'Too many requests, please try again later', retryAfter });
    };
}

// Hashed so that email addresses are not stored in Redis
function emailKey(req: Request): string {
    const email = String(req.body?.email ?? '').toLowerCase().trim();
    return createHash('sha256').update(email).digest('hex');
}

// Per IP and account: slows down password guessing. The IP is part of the key so
// that an attacker can't lock the real user out. Per IP: limits trying many accounts.
export const loginRateLimit = [
    httpRateLimit('login-ip', { max: 100, windowSeconds: 15 * MINUTE }, clientIp),
    httpRateLimit('login', { max: 10, windowSeconds: 15 * MINUTE }, (req) => `${clientIp(req)}:${emailKey(req)}`),
];

export const registerRateLimit =
    httpRateLimit('register', { max: 10, windowSeconds: HOUR }, clientIp);

// Must run after httpAuthMiddleware
export const createRoomRateLimit =
    httpRateLimit('create-room', { max: 20, windowSeconds: HOUR }, (req) => req.user!.id);

export const inviteRateLimit =
    httpRateLimit('invite', { max: 60, windowSeconds: HOUR }, (req) => req.user!.id);

// -------------- SOCKET --------------------

const SOCKET_LIMITS = new Map<string, RateLimit>([
    ['send_message', { max: 20, windowSeconds: 10 }],
    ['join_room',    { max: 20, windowSeconds: 10 }],
    ['leave_room',   { max: 20, windowSeconds: 10 }],
    ['typing',       { max: 30, windowSeconds: 10 }],
    ['mark_as_read', { max: 60, windowSeconds: 10 }],
]);
const OTHER_EVENTS: RateLimit = { max: 10, windowSeconds: 10 };

// Limits are per user, so opening more connections doesn't raise them.
export function applySocketRateLimit(
    socket: Socket<ClientToServerEvents, ServerToClientEvents, Record<string, never>, SocketData>
): void {
    socket.use(async (packet, next) => {
        const [event, ...args] = packet as [string, ...unknown[]];
        const limit = SOCKET_LIMITS.get(event);
        const name = limit ? event : 'other';

        const retryAfter = await hitRateLimit(`${name}:${socket.data.user.id}`, limit ?? OTHER_EVENTS);
        if (!retryAfter) return next();

        // Dropped: next() is not called, so no handler runs
        const ack = args[args.length - 1];
        if (typeof ack === 'function') {
            ack({ success: false, error: SocketErrorCode.RATE_LIMITED });
        } else {
            socket.emit('error', {
                code: SocketErrorCode.RATE_LIMITED,
                message: `Too many ${name} events, retry in ${retryAfter}s`,
            });
        }
    });
}
