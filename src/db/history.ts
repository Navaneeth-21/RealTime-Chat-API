// src/db/history.ts

// Loads a room's latest messages: Redis first, PostgreSQL when the cache can't answer.

import { MessageDTO } from '../types/socket.types';
import { getRoomHistory } from './queries';
import { MAX_MESSAGES, getCachedHistory, getHistoryVersion, fillHistory } from '../redis/cache';

export async function getLatestMessages(roomId: string, limit: number): Promise<MessageDTO[]> {
    const cached = await getCachedHistory(roomId);
    if (cached && (cached.complete || cached.messages.length >= limit)) {
        return cached.messages.slice(-limit);
    }

    // The version must be read before the query: see fillHistory
    const version = await getHistoryVersion(roomId);
    const messages = await getRoomHistory(roomId, Math.max(limit, MAX_MESSAGES));
    if (version !== undefined) await fillHistory(roomId, messages, version);

    return messages.slice(-limit);
}
