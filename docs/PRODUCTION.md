# aves-node Production Guide

`@yrzhao/aves-node` is the signaling layer for Aves. It coordinates authentication, rooms, and WebRTC negotiation without relaying media or data-channel traffic.

## TLS, Reverse Proxy & Payload Limits

1. Terminate TLS at your load balancer/reverse proxy (`wss://`).
2. Always pass `req` into `aves.handleConnection(ws, req)` and enable `trustProxy: true` behind Nginx/ALB/Cloudflare (or provide a custom `rateLimit.keyGenerator`).
3. Always configure `WebSocketServer({ maxPayload })` to match `AvesServer`'s `maxMessageSize` so oversized frames are rejected at the transport layer before buffering into memory.

```nginx
location / {
  proxy_pass http://127.0.0.1:8080;
  proxy_http_version 1.1;
  proxy_set_header Upgrade $http_upgrade;
  proxy_set_header Connection "upgrade";
  proxy_set_header Host $host;
  proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
  proxy_read_timeout 3600s;
  proxy_send_timeout 3600s;
}
```

## Authentication & Authorization

Configure `authHandler` and `authorizeRoomAction` to enforce verified user identities:

```ts
const aves = new AvesServer({
  authHandler: async ({ token }) => {
    const user = await verifyJwt(token);
    if (!user) return false;
    return { authenticated: true, userId: user.id, userName: user.name };
  },
  authorizeRoomAction: async ({ action, roomId, auth }) => {
    return canUserPerform(auth?.userId, action, roomId);
  },
});
```

- When `authHandler` returns a `userId`, `AvesServer` binds that canonical ID to the connection and ignores client-spoofed `userId` values.
- Clients can pass tokens via `Authorization: Bearer <token>`, `?token=<token>`, or the initial `{ type: "auth", token }` signaling message (recommended for browsers to keep tokens out of URL access logs).

## DoS Protection & Liveness

- `rateLimit`: `{ maxTokens: 120, refillRate: 30, maxViolations: 10 }` (returns `RATE_LIMITED` and closes abusive connections after `maxViolations`).
- `maxConnections` & `maxRooms`: Cap concurrent sockets and rooms.
- `heartbeatIntervalMs: 30_000`: Periodically pings sockets and terminates half-open dead TCP connections.
- `debug: false`: Keep disabled in production. Even when enabled, passwords, tokens, and DB URI credentials are automatically redacted.

## Multi-Instance Deployment (Redis)

- Use `RedisStorage` for horizontal scaling. Keys automatically receive `keyTtlSeconds` (default 3600s) to prevent permanent zombie locks after node crashes.
- `getHealth()` executes O(1) `SCARD` rather than loading all rooms, making it safe for frequent Kubernetes liveness/readiness probes.
- During `await aves.close()`, all local participants are cleanly removed from Redis and `user-left` is broadcast to peers on other instances before closing sockets and Redis clients.
