# Security Policy

## Supported Versions

| Version | Supported |
| --- | --- |
| `1.2.x` | Yes |
| `1.1.x` | Security fixes only (upgrade to `1.2.x` recommended) |
| `< 1.1.0` | No |

## Reporting a Vulnerability

Please do **not** open a public GitHub issue for security vulnerabilities.

Report privately via GitHub Security Advisories:
https://github.com/yrZhaoweb/aves-node/security/advisories/new

## Production Security Baseline

- Always run behind TLS (`wss://`) and set `WebSocketServer({ maxPayload })` to match `maxMessageSize`.
- Enable `authHandler` and `authorizeRoomAction` for production deployments.
- Pass `req` to `avesServer.handleConnection(ws, req)` and enable `trustProxy: true` (or `rateLimit.keyGenerator`) when behind Nginx/ALB/Cloudflare.
- Never disable room password hashing or expose unauthenticated `/metrics` / `/rooms` endpoints publicly.
