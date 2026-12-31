// History cache, presence and rate limits, against a real Redis.
//
// Starts its own redis-server on a free port, so it never touches a Redis that is
// already running. Skipped if redis-server is not installed.

import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server as HttpServer } from 'node:http';
import { AddressInfo, createServer as createTcpServer } from 'node:net';
import { ChildProcess, spawn, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import express from 'express';
import { io as connectClient, Socket } from 'socket.io-client';
import {
  installQueryFakes, resetMembers, members, queries, cache, redisClient, prismaModule, auth, alice, bob, PUBLIC_ROOM as ROOM,
} from './helpers';

const { getLatestMessages } = require('../src/db/history');
const { refreshPresence } = require('../src/socket/handlers/room');

const skip = spawnSync('redis-server', ['--version']).status !== 0 && 'redis-server is not installed';

let redis: ChildProcess;
let http: HttpServer;
let io: any;
let clients: Socket[] = [];

// Stands in for the messages table
let table: any[] = [];
let dbReads = 0;
let duringDbRead: () => Promise<void> = async () => {};

const message = (n: number) => ({
  id: `m${n}`, roomId: ROOM, content: `message ${n}`, type: 'TEXT',
  createdAt: new Date(n).toISOString(), sender: { id: alice.id, username: alice.username },
});
const seed = (count: number) => { table = Array.from({ length: count }, (_, i) => message(i + 1)); };
const send = async (n: number) => { table.push(message(n)); await cache.cacheMessage(message(n)); };
const ids = (messages: any[]) => messages.map((m) => m.id);
const lastIds = (count: number) => ids(table.slice(-count));

async function until(check: () => Promise<boolean> | boolean, what: string): Promise<void> {
  for (let i = 0; i < 100; i++) {
    if (await check()) return;
    await new Promise((r) => setTimeout(r, 30));
  }
  assert.fail(`timed out waiting for: ${what}`);
}

before(async () => {
  if (skip) return;
  const probe = createTcpServer();
  await new Promise<void>((r) => probe.listen(0, '127.0.0.1', r));
  const { port } = probe.address() as AddressInfo;
  await new Promise((r) => probe.close(r));

  redis = spawn('redis-server', ['--port', `${port}`, '--bind', '127.0.0.1', '--save', '', '--appendonly', 'no'],
    { cwd: tmpdir(), stdio: 'ignore' });
  process.env.REDIS_URL = `redis://127.0.0.1:${port}`;
  await redisClient.initRedis();

  installQueryFakes();
  queries.getRoomHistory = async (_room: string, limit: number) => {
    dbReads++;
    const rows = table.slice(-limit);
    await duringDbRead();
    return rows;
  };

  http = createServer();
  io = require('../src/socket/index').initSocketServer(http);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
});

beforeEach(async () => {
  if (skip) return;
  resetMembers();
  seed(0);
  dbReads = 0;
  duringDbRead = async () => {};
  await redisClient.getCacheClient().flushAll();
});

afterEach(async () => {
  clients.forEach((c) => c.disconnect());
  clients = [];
  if (!skip) await until(() => io.sockets.sockets.size === 0, 'sockets to close');
});

after(async () => {
  if (skip) return;
  io.close();
  await redisClient.closeRedis();
  redis.kill();
});

// History ---------------------------------------------------------------------

test('a message sent after the cache expired does not hide older history', { skip }, async () => {
  seed(5);
  await send(6);
  assert.deepEqual(ids(await getLatestMessages(ROOM, 50)), ['m1', 'm2', 'm3', 'm4', 'm5', 'm6']);
});

test('history is served from the cache once loaded, including new messages', { skip }, async () => {
  seed(5);
  await getLatestMessages(ROOM, 50);
  await send(6);
  assert.deepEqual(ids(await getLatestMessages(ROOM, 50)), lastIds(6));
  assert.equal(dbReads, 1);
});

test('limit is respected, and more than the cache holds comes from the database', { skip }, async () => {
  seed(120);
  for (let i = 0; i < 2; i++) { // cold, then warm
    assert.deepEqual(ids(await getLatestMessages(ROOM, 10)), lastIds(10));
    assert.deepEqual(ids(await getLatestMessages(ROOM, 100)), lastIds(100));
  }
});

test('a message sent while the cache is being filled is not lost', { skip }, async () => {
  seed(5);
  duringDbRead = async () => { duringDbRead = async () => {}; await send(6); };
  await getLatestMessages(ROOM, 50);
  assert.deepEqual(ids(await getLatestMessages(ROOM, 50)), lastIds(6));
});

test('a message saved before the cache is filled but cached after is not duplicated', { skip }, async () => {
  seed(5);
  table.push(message(6));
  await getLatestMessages(ROOM, 50);
  await cache.cacheMessage(message(6));
  assert.deepEqual(ids(await getLatestMessages(ROOM, 50)), lastIds(6));
});

// Presence --------------------------------------------------------------------

async function join(user: typeof alice): Promise<Socket> {
  const client = connectClient(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, {
    auth: { token: auth.generateToken(user) }, transports: ['websocket'], forceNew: true, reconnection: false,
  });
  clients.push(client);
  const ack: any = await client.timeout(3000).emitWithAck('join_room', { roomId: ROOM });
  assert.equal(ack.success, true);
  return client;
}

const online = async () => (await cache.getOnlineUsers(ROOM)).sort();

function countLeft(client: Socket): () => number {
  let count = 0;
  client.on('user_left', () => { count++; });
  return () => count;
}

test('disconnecting marks the user offline and notifies the room', { skip }, async () => {
  const [a, b] = [await join(alice), await join(bob)];
  const left = countLeft(b);
  assert.deepEqual(await online(), [alice.id, bob.id]);

  a.disconnect();
  await until(() => left() === 1, 'user_left');
  assert.deepEqual(await online(), [bob.id]);
});

test('joining returns the room, who is online and read positions', { skip }, async () => {
  await join(alice);
  const b = await join(bob);
  const { data } = await b.timeout(3000).emitWithAck('join_room', { roomId: ROOM });
  assert.equal(data.room.id, ROOM);
  assert.deepEqual(data.online.map((u: any) => u.username).sort(), ['alice', 'bob']);
  assert.deepEqual(data.reads, [{ user: { id: bob.id, username: 'bob' }, messageId: 'm1' }]);
});

for (const how of ['disconnecting', 'leaving']) {
  test(`${how} in one tab keeps the user online in the other`, { skip }, async () => {
    const [tab1, tab2, b] = [await join(alice), await join(alice), await join(bob)];
    const left = countLeft(b);
    const close = (c: Socket) => (how === 'leaving' ? c.emit('leave_room', { roomId: ROOM }) : c.disconnect());

    close(tab1);
    await new Promise((r) => setTimeout(r, 200));
    assert.equal(left(), 0);
    assert.deepEqual(await online(), [alice.id, bob.id]);

    close(tab2);
    await until(() => left() === 1, 'user_left');
    assert.deepEqual(await online(), [bob.id]);
  });
}

test('a client that disconnects during join_room is not left online', { skip }, async () => {
  let finished = false;
  duringDbRead = async () => {
    clients.forEach((c) => c.disconnect());
    await until(() => io.sockets.sockets.size === 0, 'disconnect');
    finished = true;
  };
  await assert.rejects(join(alice));
  await until(() => finished, 'join to resume');
  await new Promise((r) => setTimeout(r, 200));
  assert.deepEqual(await online(), []);
  assert.equal(io.sockets.adapter.rooms.has(ROOM), false);
});

test('connections of a crashed server expire, live ones are kept by the heartbeat', { skip }, async (t) => {
  await join(bob);
  await cache.refreshOnlineUsers([{ roomId: ROOM, userId: alice.id, socketId: 'on-crashed-server' }]);
  assert.deepEqual(await online(), [alice.id, bob.id]);

  const start = Date.now();
  let now = start + cache.PRESENCE_TTL_MS - 1000;
  t.mock.method(Date, 'now', () => now);
  await refreshPresence(io);
  now = start + cache.PRESENCE_TTL_MS + 5000;
  assert.deepEqual(await online(), [bob.id]);
});

// Activity --------------------------------------------------------------------

test('members hear about messages in rooms they do not have open', { skip }, async () => {
  members.add(`${bob.id}:${ROOM}`);
  const listen = async (user: typeof alice) => {
    const client = connectClient(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, {
      auth: { token: auth.generateToken(user) }, transports: ['websocket'], forceNew: true, reconnection: false,
    });
    clients.push(client);
    const events: unknown[] = [];
    client.on('room_activity', (e) => events.push(e));
    client.on('new_message', () => events.push('new_message'));
    await new Promise<void>((r) => client.on('activity_ready', r));
    return { client, events };
  };
  const b = await listen(bob);
  const outsider = await listen({ id: 'eve-id', username: 'eve', email: 'eve@test.dev' });

  const a = await join(alice);
  const left = countLeft(a);
  await a.timeout(3000).emitWithAck('send_message', { roomId: ROOM, content: 'hi' });
  await until(() => b.events.length > 0, 'room_activity');
  assert.deepEqual(b.events, [{ roomId: ROOM, senderId: alice.id }]);
  assert.deepEqual(outsider.events, []);

  // Listening is not being there
  await refreshPresence(io);
  assert.deepEqual(await online(), [alice.id]);
  b.client.disconnect();
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(left(), 0);
});

test('typing is only accepted in rooms the sender has open', { skip }, async () => {
  const a = await join(alice);
  let seen = 0;
  a.on('user_typing', () => { seen++; });
  const b = await join(bob);
  b.emit('typing', { roomId: ROOM, isTyping: true });
  await until(() => seen === 1, 'user_typing');
  b.emit('leave_room', { roomId: ROOM });
  for (const roomId of [ROOM, `activity:${ROOM}`]) b.emit('typing', { roomId, isTyping: true });
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(seen, 1);
});

// Rate limits -----------------------------------------------------------------

async function withApi(trustProxy: number, run: (post: Post) => Promise<void>): Promise<void> {
  prismaModule.prisma = { user: { findUnique: async () => null } };
  const app = express();
  app.set('trust proxy', trustProxy);
  app.use(express.json());
  app.use('/auth', require('../src/routes/auth').default);
  app.use('/rooms', require('../src/routes/rooms').default);
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    await run((path, body, headers = {}) => fetch(base + path, {
      method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body),
    }));
  } finally {
    server.closeAllConnections();
    server.close();
  }
}
type Post = (path: string, body: unknown, headers?: Record<string, string>) => Promise<Response>;

test('login attempts are limited per IP and account', { skip }, () => withApi(1, async (post) => {
  const login = (email: string, ip: string) =>
    post('/auth/login', { email, password: 'guess' }, { 'X-Forwarded-For': ip });

  for (let i = 0; i < 10; i++) assert.equal((await login('victim@test.dev', '1.1.1.1')).status, 401);
  const blocked = await login(' VICTIM@test.dev', '1.1.1.1'); // same account
  assert.equal(blocked.status, 429);
  const wait = Number(blocked.headers.get('retry-after'));
  assert.ok(wait > 0 && wait <= 900);

  assert.equal((await login('other@test.dev', '1.1.1.1')).status, 401);
  assert.equal((await login('victim@test.dev', '2.2.2.2')).status, 401);
}));

test('trying many accounts from one IP is limited', { skip }, () => withApi(0, async (post) => {
  const statuses = await Promise.all(Array.from({ length: 101 }, (_, i) =>
    post('/auth/login', { email: `user${i}@test.dev`, password: 'guess' }).then((r) => r.status)));
  assert.equal(statuses.filter((s) => s === 429).length, 1);
}));

test('registration and room creation are limited', { skip }, () => withApi(0, async (post) => {
  // Invalid bodies: they count too, and need no database
  const token = { Authorization: `Bearer ${auth.generateToken(alice)}` };
  for (const [path, max, headers] of [['/auth/register', 10, {}], ['/rooms', 20, token]] as const) {
    for (let i = 0; i < max; i++) assert.equal((await post(path, {}, headers)).status, 400);
    assert.equal((await post(path, {}, headers)).status, 429);
  }
}));

test('messages are limited per user across connections, then allowed again', { skip }, async () => {
  const [tab1, tab2, b] = [await join(alice), await join(alice), await join(bob)];
  const say = (c: Socket): Promise<any> =>
    c.timeout(3000).emitWithAck('send_message', { roomId: ROOM, content: 'hi' });

  for (let i = 0; i < 20; i++) assert.equal((await say(i % 2 ? tab1 : tab2)).success, true);
  assert.deepEqual(await say(tab1), { success: false, error: 'RATE_LIMITED' });
  assert.deepEqual(await say(tab2), { success: false, error: 'RATE_LIMITED' });
  assert.equal((await say(b)).success, true);

  const ttl = await redisClient.getCacheClient().ttl(`ratelimit:send_message:${alice.id}`);
  assert.ok(ttl > 0 && ttl <= 10, 'the window must expire');
  await redisClient.getCacheClient().del(`ratelimit:send_message:${alice.id}`);
  assert.equal((await say(tab1)).success, true);
});

test('typing floods are dropped and reported', { skip }, async () => {
  const [a, b] = [await join(alice), await join(bob)];
  let seen = 0;
  b.on('user_typing', () => { seen++; });
  const error = new Promise<any>((r) => a.once('error' as any, r));
  for (let i = 0; i < 40; i++) a.emit('typing', { roomId: ROOM, isTyping: true });
  assert.equal((await error).code, 'RATE_LIMITED');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(seen, 30);
});

test('requests are allowed while Redis is unavailable', { skip }, async (t) => {
  t.mock.method(redisClient, 'getCacheClient', () => ({ isReady: false }));
  await withApi(0, async (post) => {
    for (let i = 0; i < 12; i++) {
      assert.equal((await post('/auth/login', { email: 'a@test.dev', password: 'x' })).status, 401);
    }
  });
});
