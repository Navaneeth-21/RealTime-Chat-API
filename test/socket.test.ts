import { test, before, after, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server as HttpServer } from 'node:http';
import { AddressInfo } from 'node:net';
import { io as connectClient, Socket } from 'socket.io-client';
import { installFakes, resetMembers, members, invites, auth, alice, bob, PRIVATE_ROOM, PUBLIC_ROOM } from './helpers';

let http: HttpServer;
let io: any;
let clients: Socket[] = [];

before(async () => {
  installFakes();
  http = createServer();
  io = require('../src/socket/index').initSocketServer(http);
  await new Promise<void>((r) => http.listen(0, '127.0.0.1', r));
});
beforeEach(resetMembers);
afterEach(() => { clients.forEach((c) => c.disconnect()); clients = []; });
after(() => { io.close(); });

function open(token: string): Socket {
  const client = connectClient(`http://127.0.0.1:${(http.address() as AddressInfo).port}`, {
    auth: { token }, transports: ['websocket'], forceNew: true, reconnection: false,
  });
  clients.push(client);
  return client;
}

async function connect(user: typeof alice): Promise<Socket> {
  const client = open(auth.generateToken(user));
  await new Promise<void>((resolve, reject) => {
    client.on('connect', resolve);
    client.on('connect_error', reject);
  });
  return client;
}

const call = (c: Socket, event: string, payload: unknown): Promise<any> =>
  c.timeout(3000).emitWithAck(event, payload);

test('a sent message is delivered live to other members', async () => {
  const [a, b] = [await connect(alice), await connect(bob)];
  assert.equal((await call(a, 'join_room', { roomId: PUBLIC_ROOM })).success, true);
  assert.equal((await call(b, 'join_room', { roomId: PUBLIC_ROOM })).success, true);

  const received = new Promise<any>((resolve, reject) => {
    b.on('new_message', resolve);
    setTimeout(() => reject(new Error('new_message was not delivered')), 3000).unref();
  });
  assert.equal((await call(a, 'send_message', { roomId: PUBLIC_ROOM, content: 'hi bob' })).success, true);
  assert.equal((await received).content, 'hi bob');
});

test('non-members cannot join a private room', async () => {
  const b = await connect(bob);
  let history: unknown;
  b.on('room_history', (h) => { history = h; });

  assert.deepEqual(await call(b, 'join_room', { roomId: PRIVATE_ROOM }), { success: false, error: 'NOT_A_MEMBER' });
  assert.equal(history, undefined);
  assert.ok(!members.has(`${bob.id}:${PRIVATE_ROOM}`));
});

test('a valid invite lets someone into a private room, for good', async () => {
  invites.set(PRIVATE_ROOM, 'right-code');
  const b = await connect(bob);
  const denied = { success: false, error: 'NOT_A_MEMBER' };
  for (const invite of ['wrong-code', '', null, { not: 'x' }, ['right-code']]) {
    assert.deepEqual(await call(b, 'join_room', { roomId: PRIVATE_ROOM, invite }), denied);
  }
  const joined = await call(b, 'join_room', { roomId: PRIVATE_ROOM, invite: 'right-code' });
  assert.equal(joined.success, true);
  assert.equal(joined.data.canInvite, false);

  invites.clear(); // membership no longer depends on the invite
  assert.equal((await call(b, 'join_room', { roomId: PRIVATE_ROOM })).success, true);
});

test('existing members can join a private room', async () => {
  const a = await connect(alice);
  assert.equal((await call(a, 'join_room', { roomId: PRIVATE_ROOM })).success, true);
});

// An unhandled error here would exit the real server, and fails the test run.
for (const event of ['join_room', 'leave_room', 'typing', 'mark_as_read', 'send_message', 'error']) {
  test(`malformed "${event}" events do not crash the server`, async () => {
    const a = await connect(alice);
    const failures: unknown[] = [];
    const onFailure = (err: unknown) => { failures.push(err); };
    process.on('uncaughtException', onFailure);
    process.on('unhandledRejection', onFailure);
    try {
      a.emit(event);
      for (const bad of [null, 'text', 42, {}, { roomId: null }, { roomId: { a: 1 } }]) a.emit(event, bad);
      a.emit(event, { roomId: PUBLIC_ROOM }); // valid room, no ack callback
      await new Promise((r) => setTimeout(r, 200));
      assert.deepEqual(failures, []);
      // The same connection still works
      assert.equal((await call(a, 'join_room', { roomId: PUBLIC_ROOM })).success, true);
    } finally {
      process.off('uncaughtException', onFailure);
      process.off('unhandledRejection', onFailure);
    }
  });
}

test('neither the JWT secret nor tokens are logged', async () => {
  const lines: string[] = [];
  const original = { info: console.info, warn: console.warn, error: console.error };
  const capture = (...args: unknown[]) => { lines.push(args.map(String).join(' ')); };
  Object.assign(console, { info: capture, warn: capture, error: capture });
  const good = auth.generateToken(alice);
  const bad = `${good.slice(0, -5)}wrong`;
  try {
    await connect(alice);
    const rejected = open(bad);
    await new Promise((r) => rejected.on('connect_error', r));
  } finally {
    Object.assign(console, original);
  }
  const output = lines.join('\n');
  assert.ok(output.includes('alice'), 'expected some connection logging');
  assert.ok(!output.includes(process.env.JWT_SECRET!));
  assert.ok(!output.includes(good.slice(0, 20)));
});
