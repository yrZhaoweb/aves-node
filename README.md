# Aves Node

Production-grade Node.js WebRTC signaling server library. `@yrzhao/aves-node` manages rooms, participants, authentication/authorization hooks, rate limiting, heartbeats, and WebRTC signaling routing over WebSocket. It does not relay media or data-channel traffic.

Version: `1.2.0`

## Install

```bash
npm install @yrzhao/aves-node ws
```

Optional storage backends (supported in both CommonJS and native Node ESM):

```bash
npm install ioredis
npm install mongodb
```

## Quick Start

```ts
import { WebSocketServer } from "ws";
import { AvesServer } from "@yrzhao/aves-node";

const maxMessageSize = 256 * 1024;
const aves = new AvesServer({
  trustProxy: true,
  roomTimeout: 5 * 60 * 1000,
  reconnectGraceMs: 5_000,
  heartbeatIntervalMs: 30_000,
  maxConnections: 5_000,
  maxRooms: 1_000,
  maxMessageSize,
  rateLimit: { maxTokens: 120, refillRate: 30, maxViolations: 10 },
  authHandler: async ({ token }) => {
    const user = await verifyJwt(token);
    if (!user) return false;
    return { authenticated: true, userId: user.id, userName: user.name };
  },
});

const wss = new WebSocketServer({ port: 8080, maxPayload: maxMessageSize });
wss.on("connection", (ws, req) => {
  aves.handleConnection(ws, req);
});
```

## Key Capabilities

- **Authentication & Room Authorization**: Built-in `authHandler` (supports HTTP `Authorization: Bearer`, query `token`, initial `{ type: "auth", token }` handshake, or pre-authenticated context in `handleConnection(ws, req, preAuth)`), plus `authorizeRoomAction` for `create`/`join`/`leave`.
- **Anti-Hijack Reconnect Grace**: Disconnect grace windows enforce room password verification (or verified auth identity match) on restore, and check cross-instance ownership before evicting participants.
- **Reverse-Proxy-Safe Rate Limiting & DoS Protection**: Per-IP (`trustProxy: true` for `X-Forwarded-For`), custom `keyGenerator`, or unique per-connection isolation (never a shared global `"unknown"` bucket); returns `RATE_LIMITED` and closes abusive sockets after `maxViolations`.
- **Sensitive Log Redaction**: `redactSensitive` automatically scrubs passwords, tokens, and database URI credentials from debug logs.
- **Lightweight Health & Metrics**: `getHealth()` uses O(1) room count queries (`SCARD` / `countDocuments` / `Map.size`) rather than full-table scans.
- **Storage Backends**: `MemoryStorage`, `RedisStorage` (multi-instance pub/sub + key TTL crash resilience + owned client graceful shutdown), and `MongoStorage` (single-instance persistence with resilient index initialization).
- **Dual CJS & Native Node ESM**: Optional `ioredis` / `mongodb` loading works identically in CommonJS and native Node ESM (`createRequire`).

## Storage Choices

| Backend | Best For | Notes |
| --- | --- | --- |
| `MemoryStorage` | Local development, tests, single instance | O(1) operations, no persistence |
| `RedisStorage` | Multi-instance realtime signaling | Pub/sub routing, configurable `keyTtlSeconds` (default 3600s), cross-instance disconnect guard |
| `MongoStorage` | Single-instance state persistence | Persists room metadata; does not route live WebSocket frames across instances |

See [STORAGE_GUIDE.md](docs/STORAGE_GUIDE.md) and [PRODUCTION.md](docs/PRODUCTION.md).

## Error Codes

`INVALID_MESSAGE_FORMAT`, `INVALID_MESSAGE`, `MESSAGE_TOO_LARGE`, `RATE_LIMITED`, `UNAUTHORIZED`, `MAX_ROOMS_REACHED`, `ROOM_NOT_FOUND`, `ROOM_FULL`, `INVALID_PASSWORD`, `ROOM_CREATE_FAILED`, `ROOM_JOIN_FAILED`, `JOIN_ROOM_MISSING_FIELDS`, `ALREADY_JOINED`, `LEAVE_NOT_JOINED`, `LEAVE_USER_MISMATCH`, `SIGNALING_NOT_AUTHENTICATED`, `SIGNALING_FORBIDDEN`, `SIGNALING_TARGET_NOT_FOUND`, `SIGNALING_TARGET_ROOM_MISMATCH`, `SERVER_ERROR`.

## Protocol

Client to server: `auth`, `ping`, `pong`, `create-room`, `join-room`, `leave-room`, `offer`, `answer`, `ice-candidate`.

Server to client: `auth-ok`, `ping`, `pong`, `room-created`, `room-joined`, `room-left`, `user-joined`, `user-left`, `offer`, `answer`, `ice-candidate`, `error`.

MIT
