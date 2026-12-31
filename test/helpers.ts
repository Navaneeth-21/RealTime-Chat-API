// Shared test setup. Nothing here touches a real database or Redis.
//
// Modules are loaded with require() so that their exports can be replaced:
// the compiled code looks up e.g. queries_1.isRoomMember at call time.

process.env.JWT_SECRET = 'test-secret-value-that-must-not-be-logged';
process.env.DATABASE_URL = 'postgresql://test:test@127.0.0.1:1/test';
process.env.REDIS_URL = 'redis://127.0.0.1:1';

export const queries = require('../src/db/queries');
export const cache = require('../src/redis/cache');
export const redisClient = require('../src/redis/client');
export const prismaModule = require('../src/db/prisma');
export const auth = require('../src/middleware/auth');

export const PUBLIC_ROOM = 'public-room';
export const PRIVATE_ROOM = 'private-room';

export const alice = { id: 'alice-id', username: 'alice', email: 'alice@test.dev' };
export const bob = { id: 'bob-id', username: 'bob', email: 'bob@test.dev' };

// "userId:roomId"
export const members = new Set<string>();

// Current invite code per room
export const invites = new Map<string, string>();

export function resetMembers(): void {
  invites.clear();
  members.clear();
  members.add(`${alice.id}:${PRIVATE_ROOM}`);
  members.add(`${alice.id}:${PUBLIC_ROOM}`);
}

const history = [{ id: 'm1', content: 'secret history' }];

// Tests in redis.test.ts use these with a real Redis
export function installQueryFakes(): void {
  resetMembers();

  queries.getRoomById = async (id: string) =>
    id === PUBLIC_ROOM || id === PRIVATE_ROOM
      ? { id, name: id, isPrivate: id === PRIVATE_ROOM, memberCount: 1 }
      : null;
  queries.isRoomMember = async (u: string, r: string) => members.has(`${u}:${r}`);
  queries.getUserRoomIds = async (u: string) =>
    [...members].filter((m) => m.startsWith(`${u}:`)).map((m) => m.slice(u.length + 1));
  queries.canManageInvites = async (u: string, r: string) => u === alice.id && members.has(`${u}:${r}`);
  queries.isValidInvite = async (r: string, code: string) => invites.get(r) === code;
  queries.getInviteCode = async (r: string, reset: boolean) => {
    if (reset || !invites.has(r)) invites.set(r, `code-${Math.random()}`);
    return invites.get(r);
  };
  queries.joinRoom = async (u: string, r: string) => { members.add(`${u}:${r}`); };
  queries.getRoomHistory = async () => history;
  queries.upsertReadReceipt = async () => {};
  queries.getUsersByIds = async (ids: string[]) =>
    [alice, bob].filter((u) => ids.includes(u.id)).map(({ id, username }) => ({ id, username }));
  queries.getReadPositions = async () => [{ user: { id: bob.id, username: bob.username }, messageId: 'm1' }];
  queries.persistMessage = async (senderId: string, roomId: string, content: string, type: string) => ({
    id: 'new-message', roomId, content, type,
    createdAt: new Date().toISOString(),
    sender: { id: senderId, username: senderId },
  });

}

export function installFakes(): void {
  installQueryFakes();

  cache.getCachedHistory = async () => null;
  cache.getHistoryVersion = async () => undefined;
  cache.cacheMessage = async () => {};
  cache.refreshOnlineUsers = async () => {};
  cache.getOnlineUsers = async () => [];
  cache.removeOnlineUser = async () => false;

  // In-memory pub/sub with Redis semantics: subscribe() matches the exact
  // channel name, pSubscribe() treats it as a glob pattern.
  type Listener = (message: string, channel: string) => void;
  const exact: [string, Listener][] = [];
  const patterns: [RegExp, Listener][] = [];
  const bus = {
    subscribe: async (channel: string, fn: Listener) => { exact.push([channel, fn]); },
    pSubscribe: async (pattern: string, fn: Listener) => {
      patterns.push([new RegExp(`^${pattern.replace(/\*/g, '.*')}$`), fn]);
    },
    publish: async (channel: string, message: string) => {
      exact.filter(([c]) => c === channel).forEach(([, fn]) => fn(message, channel));
      patterns.filter(([p]) => p.test(channel)).forEach(([, fn]) => fn(message, channel));
    },
  };
  redisClient.getSubscriber = () => bus;
  redisClient.getPublisher = () => bus;
}
