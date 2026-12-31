import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, Server } from 'node:http';
import { AddressInfo } from 'node:net';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import express from 'express';
import jwt from 'jsonwebtoken';
import { installFakes, prismaModule, auth, alice, bob, PRIVATE_ROOM, PUBLIC_ROOM } from './helpers';

let server: Server;
let base: string;

before(async () => {
  installFakes();

  // Like Prisma, return only the selected columns
  prismaModule.prisma = {
    user: {
      findFirst: async () => null,
      findUnique: async () => null,
      create: async ({ data, select }: any) => {
        const row: any = { id: 'new-id', avatar: null, ...data };
        return Object.fromEntries(Object.keys(select).filter((k) => select[k]).map((k) => [k, row[k]]));
      },
    },
  };

  const app = express();
  app.use(express.json());
  app.use('/auth', require('../src/routes/auth').default);
  app.use('/rooms', require('../src/routes/rooms').default);
  server = createServer(app);
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

after(() => { server.close(); });

const getMessages = (room: string, token: string) =>
  fetch(`${base}/rooms/${room}/messages`, { headers: { Authorization: `Bearer ${token}` } });

test('register does not return the password or its hash', async () => {
  const res = await fetch(`${base}/auth/register`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'new@test.dev', username: 'newuser', password: 'password123' }),
  });
  assert.equal(res.status, 201);
  const body: any = await res.json();
  assert.equal(body.user.username, 'newuser');
  assert.ok(body.token);
  assert.ok(!('password' in body.user));
});

test('login with an unknown email does the same bcrypt work as a wrong password', async (t) => {
  const bcrypt = require('bcryptjs');
  const compare = t.mock.method(bcrypt, 'compare');
  const res = await fetch(`${base}/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email: 'unknown@test.dev', password: 'password123' }),
  });
  assert.equal(res.status, 401);
  const hash = compare.mock.calls[0].arguments[1];
  assert.equal(hash.length, 60); // bcrypt returns early for anything else
  assert.equal(bcrypt.getRounds(hash), 10);
});

test('non-members cannot read room history', async () => {
  for (const room of [PRIVATE_ROOM, PUBLIC_ROOM]) {
    const res = await getMessages(room, auth.generateToken(bob));
    assert.equal(res.status, 403);
    assert.ok(!(await res.text()).includes('secret history'));
  }
});

test('members can read room history', async () => {
  const res = await getMessages(PRIVATE_ROOM, auth.generateToken(alice));
  assert.equal(res.status, 200);
  assert.equal(((await res.json()) as any).messages.length, 1);
});

test('only the owner of a private room can get and reset its invite', async () => {
  const invite = async (room: string, user: typeof alice, body = {}) => {
    const res = await fetch(`${base}/rooms/${room}/invite`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${auth.generateToken(user)}` },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json()) as any };
  };
  const first = await invite(PRIVATE_ROOM, alice);
  assert.equal(first.status, 200);
  assert.ok(first.body.code);
  assert.equal((await invite(PRIVATE_ROOM, alice)).body.code, first.body.code);
  assert.notEqual((await invite(PRIVATE_ROOM, alice, { reset: true })).body.code, first.body.code);

  const denied = await invite(PRIVATE_ROOM, bob, { reset: true });
  assert.equal(denied.status, 403);
  assert.ok(!('code' in denied.body));
  assert.equal((await invite(PUBLIC_ROOM, alice)).status, 400);
});

test('without JWT_SECRET, tokens signed with the old fallback are rejected', async () => {
  const saved = process.env.JWT_SECRET;
  delete process.env.JWT_SECRET;
  try {
    const res = await getMessages(PRIVATE_ROOM, jwt.sign(alice, 'fallback-secret'));
    assert.equal(res.status, 401);
  } finally {
    process.env.JWT_SECRET = saved;
  }
});

test('the app refuses to start without JWT_SECRET', () => {
  // Empty rather than unset, so that a local .env cannot fill it in
  const result = spawnSync(
    process.execPath,
    ['-r', require.resolve('ts-node/register/transpile-only'), path.join(__dirname, '../src/app.ts')],
    { env: { ...process.env, JWT_SECRET: '', PORT: '0' }, encoding: 'utf8', timeout: 15000 },
  );
  assert.equal(result.status, 1);
  assert.match(result.stderr, /JWT_SECRET environment variable is not set/);
});
