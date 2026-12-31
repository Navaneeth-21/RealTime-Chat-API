# Twang

Real-time group chat where every room is a string. It shakes when someone types, a pulse runs along it when a message arrives, and a bead slides down it as each person reads.

**Live demo:** https://twang.onrender.com (on a free plan, so the first login after a quiet spell can take about a minute)

![A Twang room: messages hang on both sides of a vertical orange string, with two readers' beads below the newest message](docs/room.png)

The repository contains both parts:

- **API** (`src/`): Express, Socket.IO, PostgreSQL and Redis
- **Web app** (`web/`): React and Vite

## Features

**Chat**
- Live messages, typing indicators and read receipts
- See who is in the room, tracked per connection, so closing one of several tabs doesn't show you as offline
- Unread counts for every room, updated live even when the room isn't open
- Message history with cursor-based pagination

**Rooms**
- Public rooms: anyone with the link can join
- Private rooms: joining needs an invite link, which the owner can reset at any time

**Web app**
- An animated string driven by a small physics simulation. It goes slack when the connection drops.
- Messages that fail to send stay in place and can be sent again
- Light and dark mode, phone layout, and support for reduced-motion settings

**Security**
- Passwords hashed with bcrypt, and JWT authentication for both HTTP and WebSocket
- Rate limits on logins, registration, room creation, invites and every socket event
- Membership checks on history, messages, typing and read receipts
- Row level security on every table, so Supabase's public roles can't reach the data

![The login page: the headline "Talk down the line" above a string tied to the login form](docs/login.png)

## How it works

```
Browser ── HTTP ───────┐
   │                   ▼
   └── WebSocket ──► API server ──► PostgreSQL   users, rooms, messages, read receipts
                       ▲   │
                       │   ▼
                       └─ Redis                  pub/sub, recent messages, presence, rate limits
```

When a message is sent, the server checks membership, saves the message to PostgreSQL, adds it to the Redis cache and publishes it to Redis. Every server subscribed to Redis then delivers it to its own connected clients.

- **History cache:** the latest messages of each room are cached in Redis. An expired cache is refilled from PostgreSQL, so it never hides older messages.
- **Presence:** each connection renews its entry in Redis every 30 seconds. If a server crashes, its users drop off the online list within 90 seconds.
- **If Redis goes down** while the server is running, rate limits are not applied, so that nobody is locked out.

## Getting started

You need Node.js 20.19 or later (or 22.12 or later), PostgreSQL and Redis.

1. Clone the repository and install the API:

   ```bash
   git clone https://github.com/Navaneeth-21/RealTime-Chat-API.git
   cd RealTime-Chat-API
   npm install
   ```

2. Create your settings file, then fill in `DATABASE_URL`, `REDIS_URL` and `JWT_SECRET`:

   ```bash
   cp .env.example .env
   ```

   Generate a value for `JWT_SECRET` with:

   ```bash
   node -e "console.log(require('crypto').randomBytes(64).toString('hex'))"
   ```

3. Create the tables and the database client:

   ```bash
   npx prisma migrate deploy
   npx prisma generate
   ```

4. Start the API on http://localhost:3000:

   ```bash
   npm run dev
   ```

5. In a second terminal, start the web app:

   ```bash
   cd web
   npm install
   npm run dev
   ```

Open http://localhost:5173. To chat with yourself, open the room's link in a private window and create a second account.

In development, Vite forwards API and WebSocket traffic to port 3000. Set `API_URL` if your API runs somewhere else.

## Environment variables

**API** (`.env`)

| Variable | Required | Description |
|---|---|---|
| `DATABASE_URL` | Yes | PostgreSQL connection string |
| `JWT_SECRET` | Yes | Key for signing logins. The server won't start without it. |
| `REDIS_URL` | No | Redis connection string. Default: `redis://localhost:6379` |
| `PORT` | No | Default: `3000` |
| `CLIENT_URL` | No | Address of the web app, without a trailing slash. Only this site may call the API from a browser. Default: `*` (any site) |
| `TRUST_PROXY` | No | Number of proxies in front of the API. Default: `0`. Needed when deployed, so that rate limits see each visitor's real IP address. If it is missing, the server logs a warning with the number to use. |
| `MAX_CACHE_MESSAGES` | No | Messages cached per room. Default: `50` |
| `TTL_SECONDS` | No | How long a room's cached history lasts. Default: `3600` |

**Web app** (set when building)

| Variable | Description |
|---|---|
| `VITE_API_URL` | Address of the API, without a trailing slash. Leave empty if both are served from the same address. |

## HTTP API

All `/rooms` endpoints need an `Authorization: Bearer <token>` header. Tokens last 7 days.

| Endpoint | Body or query | Returns |
|---|---|---|
| `POST /auth/register` | `email`, `username`, `password` | `token`, `user` |
| `POST /auth/login` | `email`, `password` | `token`, `user` |
| `GET /rooms` | | Your rooms, each with an `unread` count (at most 100) |
| `POST /rooms` | `name`, `description?`, `isPrivate?` | The new room, with you as its owner |
| `GET /rooms/:id/messages` | `?limit=50&cursor=<messageId>` | `messages` (oldest first) and `hasMore`. Members only. |
| `POST /rooms/:id/invite` | `reset?` | The invite `code` of a private room. Owner only. `reset: true` replaces the code. |
| `GET /health` | | Server status |

To load older messages, pass the ID of the oldest message you have as `cursor`. The maximum `limit` is 100.

## Socket events

Connect with Socket.IO and pass the token as `auth: { token }`.

**Client to server**

| Event | Payload | Reply |
|---|---|---|
| `join_room` | `roomId`, `invite?` | `room`, `online`, `reads`, `canInvite` |
| `leave_room` | `roomId` | |
| `send_message` | `roomId`, `content` (up to 2000 characters) | The saved message |
| `typing` | `roomId`, `isTyping` | |
| `mark_as_read` | `roomId`, `messageId` | |

Replies are sent to the callback as `{ success, data?, error? }`. Joining a public room makes you a member. `leave_room` only closes the room; you stay a member.

**Server to client**

| Event | Sent when |
|---|---|
| `room_history` | You join a room. Contains its latest messages. |
| `new_message` | A message is sent in a room you have open |
| `room_activity` | A message is sent in any room you're a member of |
| `activity_ready` | The connection will receive `room_activity` from now on |
| `user_joined`, `user_left` | Someone opens the room, or closes it on their last connection |
| `user_typing` | Someone starts or stops typing |
| `message_read` | Someone reads up to a message |
| `error` | An event without a callback was rejected |

## Rate limits

| Action | Limit |
|---|---|
| Log in | 10 per 15 minutes for each IP address and account, 100 per 15 minutes for each IP address |
| Register | 10 per hour for each IP address |
| Create a room | 20 per hour for each user |
| Get or reset an invite | 60 per hour for each user |
| Send a message, join or leave | 20 each per 10 seconds for each user |
| Typing | 30 per 10 seconds for each user |
| Mark as read | 60 per 10 seconds for each user |

Over the limit, HTTP requests get a `429` with `retryAfter` in seconds. Socket events get the error `RATE_LIMITED`.

## Tests

```bash
npm test
```

The database is replaced with fakes. The history, presence and rate limit tests start their own temporary Redis, and are skipped if `redis-server` isn't installed.

`test-multiuser.ts` connects several real accounts to a running server. Set the `TEST_` variables from `.env.example`, then run `npx ts-node test-multiuser.ts`.

## Deployment

The live demo uses Render for the API and the web app, Supabase for PostgreSQL and Upstash for Redis.

| Setting | API (Web Service) | Web app (Static Site) |
|---|---|---|
| Root directory | | `web` |
| Build command | `npm install --include=dev && npx prisma generate` | `npm install && npm run build` |
| Start command | `npm start` | |
| Publish directory | | `dist` |
| Variables | `DATABASE_URL`, `REDIS_URL`, `JWT_SECRET`, `CLIENT_URL`, `TRUST_PROXY` | `VITE_API_URL` |

Run `npx prisma migrate deploy` against the production database before deploying code that changes the schema. On Supabase, also turn off the Data API, because this project doesn't use it.

## Known limitations

- With several API servers, messages, unread counts and rate limits work across all of them, but typing, read receipts and join or leave events only reach people on the same server.
- Members can't be removed from a room, and invite links work until they are reset.
- Users can't change or reset their password.

## Contributing

Contributions are welcome. Feel free to open an issue or a pull request.
