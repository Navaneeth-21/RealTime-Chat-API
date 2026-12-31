// src/redis/cache.ts

// when a user opens a chat room, the first thing they need is the recent message history. Hitting postgresql for every join would be come waste of time.
// So Redis stores the last N messages per room in a list.


import { getCacheClient } from "./client";
import { MessageDTO } from "../types/socket.types";
import { logger } from "../utils/logger";


const keys = {
    // Newest message first. When this list exists it holds the latest MAX_MESSAGES
    // messages of the room, or all of them if the room has fewer.
    roomHistory: (roomId: string) => `room:${roomId}:history`,
    // Incremented on every new message, so a cache fill can tell it is out of date
    historyVersion: (roomId: string) => `room:${roomId}:history:version`,
    // Sorted set: one "userId:socketId" per connection, scored by expiry time
    presence: (roomId: string) => `room:${roomId}:presence`,
};

export const MAX_MESSAGES = parseInt(process.env.MAX_CACHE_MESSAGES || '50');
const TTL_SECONDS = parseInt(process.env.TTL_SECONDS || '3600');
const VERSION_TTL_SECONDS = 86400;

// A connection counts as online until this long after its last heartbeat, so
// users don't stay online forever if a server dies without cleaning up.
export const PRESENCE_TTL_MS = 90_000;
export const PRESENCE_HEARTBEAT_MS = 30_000;


// cacheMessage
// Called after every new message is created.
// LPUSHX only appends if the list already exists. Creating it here would leave a
// list holding just this message, hiding the rest of the room's history.
// The TTL is not refreshed, so the list is rebuilt from PostgreSQL regularly.

export async function cacheMessage(message: MessageDTO): Promise<void> {
    const key = keys.roomHistory(message.roomId);
    const versionKey = keys.historyVersion(message.roomId);
    try {
        await getCacheClient()
            .multi()
            .incr(versionKey)
            .expire(versionKey, VERSION_TTL_SECONDS)
            .lPushX(key, JSON.stringify(message))
            .lTrim(key, 0, MAX_MESSAGES - 1)
            .exec();
    } catch (err) {
        logger.error('Failed to cache message:', err);
        // The list may now be missing this message, so drop it
        await deleteRoomMessages(message.roomId);
    }
}


// getCachedHistory
// Returns messages oldest first, or null if the room is not cached.
// complete: the list is the room's entire history, not just the latest part.

export async function getCachedHistory(
    roomId: string
): Promise<{ messages: MessageDTO[]; complete: boolean } | null> {
    try {
        const items = await getCacheClient().lRange(keys.roomHistory(roomId), 0, -1);
        if (!items.length) return null;

        // A message saved while the cache was being filled can be in the list twice
        const messages = [...new Set(items)]
            .map(item => JSON.parse(item) as MessageDTO)
            .reverse();
        return { messages, complete: items.length < MAX_MESSAGES };

    } catch (err) {
        logger.error('Failed to get cached history:', err);
        return null;
    }
}


// Read this before loading history from PostgreSQL, then pass it to fillHistory.
// undefined means Redis is unavailable.

export async function getHistoryVersion(roomId: string): Promise<string | null | undefined> {
    try {
        return await getCacheClient().get(keys.historyVersion(roomId));
    } catch (err) {
        logger.error('Failed to get history version:', err);
        return undefined;
    }
}


// fillHistory
// Caches the latest messages (oldest first) loaded from PostgreSQL. If a message
// was sent since the version was read, the list may lack it, so it is dropped.

export async function fillHistory(
    roomId: string,
    messages: MessageDTO[],
    version: string | null
): Promise<void> {
    if (!messages.length) return;
    const key = keys.roomHistory(roomId);
    try {
        const newestFirst = messages.slice(-MAX_MESSAGES).reverse().map(m => JSON.stringify(m));
        const replies = await getCacheClient()
            .multi()
            .del(key)
            .rPush(key, newestFirst)
            .expire(key, TTL_SECONDS)
            .get(keys.historyVersion(roomId))
            .exec();
        if (replies[3] !== version) await deleteRoomMessages(roomId);
    } catch (err) {
        logger.error('Failed to fill history cache:', err);
    }
}


// When a room is deleted or a message is moderated out
export async function deleteRoomMessages(roomId: string): Promise<void> {
    try {
        const redis = getCacheClient();
        await redis.del(keys.roomHistory(roomId));
    } catch (err) {
        logger.error('Failed to delete room messages:', err);
    }
}


//  Online User Tracking
//  Tracked per connection, not per user, so that closing one of several tabs
//  doesn't mark the user offline.

const presenceMember = (userId: string, socketId: string) => `${userId}:${socketId}`;

export interface PresenceEntry {
    roomId: string;
    userId: string;
    socketId: string;
}


// Marks connections as online, or extends them if they already are.
// Called when a user joins a room, and on every heartbeat.

export async function refreshOnlineUsers(entries: PresenceEntry[]): Promise<void> {
    if (!entries.length) return;
    try {
        const now = Date.now();
        const pipeline = getCacheClient().multi();
        for (const { roomId, userId, socketId } of entries) {
            pipeline.zAdd(keys.presence(roomId), {
                score: now + PRESENCE_TTL_MS,
                value: presenceMember(userId, socketId),
            });
        }
        for (const roomId of new Set(entries.map(e => e.roomId))) {
            pipeline.zRemRangeByScore(keys.presence(roomId), '-inf', now);
            pipeline.pExpire(keys.presence(roomId), PRESENCE_TTL_MS);
        }
        await pipeline.exec();
    } catch (err) {
        logger.error('Failed to refresh online users:', err);
    }
}


// removeOnlineUser
// Called when a connection leaves a room or disconnects.
// Returns true if the user is still online in the room through another connection.

export async function removeOnlineUser({ roomId, userId, socketId }: PresenceEntry): Promise<boolean> {
    try {
        await getCacheClient().zRem(keys.presence(roomId), presenceMember(userId, socketId));
        return (await getOnlineUsers(roomId)).includes(userId);
    } catch (err) {
        logger.error('Failed to remove online user:', err);
        return false;
    }
}


// fetching the list of all user IDs currently active in a specific room

export async function getOnlineUsers(roomId: string): Promise<string[]> {
    try {
        const members = await getCacheClient().zRangeByScore(keys.presence(roomId), Date.now(), '+inf');
        return [...new Set(members.map(m => m.slice(0, m.lastIndexOf(':'))))];
    } catch (err) {
        logger.error('Failed to get online users:', err);
        return [];
    }
}
