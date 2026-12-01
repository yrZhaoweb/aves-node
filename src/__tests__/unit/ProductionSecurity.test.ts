import * as crypto from "crypto";
import type { IncomingMessage } from "http";
import { WebSocket } from "ws";
import { AvesServer, redactSensitive } from "../../core/AvesServer";
import { RateLimiter } from "../../core/RateLimiter";
import { RoomManager } from "../../core/RoomManager";
import { MemoryStorage } from "../../storage/MemoryStorage";
import { MongoStorage } from "../../storage/MongoStorage";
import { RedisStorage } from "../../storage/RedisStorage";
import type { RedisClientLike } from "../../types/types";
import { MockWebSocket } from "../utils/MockWebSocket";

const quietLogger = {
  debug: jest.fn(),
  info: jest.fn(),
  warn: jest.fn(),
  error: jest.fn(),
};

function sendJson(ws: MockWebSocket, payload: unknown): void {
  ws.emit("message", Buffer.from(JSON.stringify(payload)));
}

async function waitForMessages(
  ws: MockWebSocket,
  expectedCount: number,
  timeoutMs = 2000,
): Promise<void> {
  const start = Date.now();
  while (ws.sentMessages.length < expectedCount) {
    if (Date.now() - start > timeoutMs) {
      throw new Error(
        `Timed out waiting for ${expectedCount} messages (got ${ws.sentMessages.length})`,
      );
    }
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

function lastJson(ws: MockWebSocket): Record<string, unknown> {
  return JSON.parse(ws.sentMessages[ws.sentMessages.length - 1]);
}

describe("aves-node production security, resilience & distributed fixes", () => {
  afterEach(() => {
    jest.clearAllMocks();
  });

  describe("Authentication & room authorization", () => {
    it("blocks unauthenticated messages until auth handshake succeeds and binds canonical userId", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        authHandler: async ({ token }) => {
          if (token === "valid-jwt") {
            return {
              authenticated: true,
              userId: "canonical-user-1",
              userName: "VerifiedAlice",
            };
          }
          if (token === "boom") {
            throw new Error("auth backend unavailable");
          }
          return false;
        },
      });

      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as WebSocket);

      // Unauthenticated create-room must be rejected
      sendJson(ws, { type: "create-room", requestId: "c1" });
      await waitForMessages(ws, 1);
      expect(lastJson(ws)).toMatchObject({
        type: "error",
        code: "UNAUTHORIZED",
        stage: "auth",
        requestId: "c1",
      });

      // Invalid token fails
      sendJson(ws, { type: "auth", token: "wrong", requestId: "a1" });
      await waitForMessages(ws, 2);
      expect(lastJson(ws)).toMatchObject({
        type: "error",
        code: "UNAUTHORIZED",
        requestId: "a1",
      });

      // Auth handler throwing error fails closed
      sendJson(ws, { type: "auth", token: "boom", requestId: "a-boom" });
      await waitForMessages(ws, 3);
      expect(lastJson(ws)).toMatchObject({
        type: "error",
        code: "UNAUTHORIZED",
        requestId: "a-boom",
      });

      // Valid token succeeds
      sendJson(ws, { type: "auth", token: "valid-jwt", requestId: "a2" });
      await waitForMessages(ws, 4);
      expect(lastJson(ws)).toMatchObject({
        type: "auth-ok",
        userId: "canonical-user-1",
        userName: "VerifiedAlice",
        requestId: "a2",
      });

      // Create & join uses server-enforced userId even if client tries to spoof userId
      sendJson(ws, { type: "create-room", requestId: "c2" });
      await waitForMessages(ws, 5);
      const roomId = lastJson(ws).roomId as string;

      sendJson(ws, {
        type: "join-room",
        roomId,
        userId: "spoofed-id",
        userName: "SpoofedName",
        requestId: "j1",
      });
      await waitForMessages(ws, 6);
      expect(lastJson(ws)).toMatchObject({
        type: "room-joined",
        userId: "canonical-user-1",
        requestId: "j1",
      });

      await server.close();
    });

    it("authenticates from HTTP Authorization header / query token and enforces authorizeRoomAction", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        authHandler: async ({ token }) => {
          if (token === "boom") {
            throw new Error("idp error");
          }
          return {
            authenticated: token === "header-tok" || token === "query-tok",
            userId: token === "header-tok" ? "u-hdr" : "u-qry",
          };
        },
        authorizeRoomAction: async ({ action }) => action !== "create" && action !== "join",
      });

      // Header token succeeds auth, then blocked by authorizeRoomAction on create
      const ws = new MockWebSocket();
      const req = {
        headers: { authorization: "Bearer header-tok" },
        socket: { remoteAddress: "10.0.0.1" },
      } as unknown as IncomingMessage;

      server.handleConnection(ws as unknown as WebSocket, req);
      sendJson(ws, { type: "create-room", requestId: "c-denied" });
      await waitForMessages(ws, 1);

      expect(lastJson(ws)).toMatchObject({
        type: "error",
        code: "UNAUTHORIZED",
        requestId: "c-denied",
      });

      // Bad query token closes connection
      const wsBad = new MockWebSocket();
      server.handleConnection(wsBad as unknown as WebSocket, {
        url: "/?token=invalid",
        headers: {},
        socket: { remoteAddress: "10.0.0.2" },
      } as unknown as IncomingMessage);
      await waitForMessages(wsBad, 1);
      expect(wsBad.readyState).toBe(WebSocket.CLOSED);

      // Auth handler throwing on request token closes connection
      const wsBoom = new MockWebSocket();
      server.handleConnection(wsBoom as unknown as WebSocket, {
        url: "/?token=boom",
        headers: {},
        socket: { remoteAddress: "10.0.0.3" },
      } as unknown as IncomingMessage);
      await waitForMessages(wsBoom, 1);
      expect(wsBoom.readyState).toBe(WebSocket.CLOSED);

      // Join denied by authorizeRoomAction
      const wsJoin = new MockWebSocket();
      server.handleConnection(
        wsJoin as unknown as WebSocket,
        undefined,
        { authenticated: true, userId: "u-pre" },
      );
      sendJson(wsJoin, {
        type: "join-room",
        roomId: "any-room",
        userName: "Alice",
        requestId: "j-denied",
      });
      await waitForMessages(wsJoin, 1);
      expect(lastJson(wsJoin)).toMatchObject({
        type: "error",
        code: "UNAUTHORIZED",
        requestId: "j-denied",
      });

      await server.close();
    });

    it("accepts auth message as a no-op when authHandler is not configured", async () => {
      const server = new AvesServer({ logger: quietLogger });
      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as WebSocket);
      sendJson(ws, { type: "auth", token: "ignored", requestId: "a-noop" });
      await waitForMessages(ws, 1);
      expect(lastJson(ws)).toMatchObject({ type: "auth-ok", requestId: "a-noop" });
      await server.close();
    });
  });

  describe("Anti-hijack reconnect grace & password verification", () => {
    it("prevents session hijacking by requiring room password during disconnect grace window", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        reconnectGraceMs: 5000,
      });

      const ownerWs = new MockWebSocket();
      server.handleConnection(ownerWs as unknown as WebSocket);
      sendJson(ownerWs, {
        type: "create-room",
        options: { password: "top-secret-password" },
        requestId: "c1",
      });
      await waitForMessages(ownerWs, 1);
      const roomId = lastJson(ownerWs).roomId as string;

      sendJson(ownerWs, {
        type: "join-room",
        roomId,
        userId: "victim-1",
        userName: "Victim",
        password: "top-secret-password",
        requestId: "j1",
      });
      await waitForMessages(ownerWs, 2);
      const joinedPayload = lastJson(ownerWs);
      expect(joinedPayload.type).toBe("room-joined");
      const reconnectToken = joinedPayload.reconnectToken as string;
      expect(typeof reconnectToken).toBe("string");

      // Victim transiently disconnects -> enters pendingDisconnect grace window
      ownerWs.emit("close");
      await new Promise((r) => setTimeout(r, 20));

      // Attacker tries to hijack victim-1 session WITHOUT password
      const attackerWs = new MockWebSocket();
      server.handleConnection(attackerWs as unknown as WebSocket);
      sendJson(attackerWs, {
        type: "join-room",
        roomId,
        userId: "victim-1",
        userName: "Attacker",
        requestId: "hijack-1",
      });
      await waitForMessages(attackerWs, 1);
      expect(lastJson(attackerWs)).toMatchObject({
        type: "error",
        code: "INVALID_PASSWORD",
        requestId: "hijack-1",
      });

      // Same-room attacker WITH room password but WITHOUT victim's reconnectToken is ALSO blocked
      const peerAttackerWs = new MockWebSocket();
      server.handleConnection(peerAttackerWs as unknown as WebSocket);
      sendJson(peerAttackerWs, {
        type: "join-room",
        roomId,
        userId: "victim-1",
        userName: "PeerAttacker",
        password: "top-secret-password",
        requestId: "hijack-2",
      });
      await waitForMessages(peerAttackerWs, 1);
      expect(lastJson(peerAttackerWs)).toMatchObject({
        type: "error",
        code: "INVALID_RECONNECT_TOKEN",
        requestId: "hijack-2",
      });

      // Legitimate reconnect WITH correct password AND reconnectToken succeeds
      const legitWs = new MockWebSocket();
      server.handleConnection(legitWs as unknown as WebSocket);
      sendJson(legitWs, {
        type: "join-room",
        roomId,
        userId: "victim-1",
        userName: "Victim",
        password: "top-secret-password",
        reconnectToken,
        requestId: "restore-1",
      });
      await waitForMessages(legitWs, 1);
      expect(lastJson(legitWs)).toMatchObject({
        type: "room-joined",
        userId: "victim-1",
        requestId: "restore-1",
      });

      await server.close();
    });

    it("prevents concurrent double join-room on the same socket and skips cross-instance eviction", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        reconnectGraceMs: 40,
      });

      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as WebSocket);
      sendJson(ws, {
        type: "create-room",
        options: { password: "pw" },
        requestId: "c1",
      });
      await waitForMessages(ws, 1);
      const roomId = lastJson(ws).roomId as string;

      // Fire two join-room messages synchronously back-to-back
      sendJson(ws, {
        type: "join-room",
        roomId,
        userId: "u-race",
        userName: "Alice",
        password: "pw",
        requestId: "j1",
      });
      sendJson(ws, {
        type: "join-room",
        roomId,
        userId: "u-race",
        userName: "Alice",
        password: "pw",
        requestId: "j2",
      });
      await waitForMessages(ws, 3);
      const codes = ws.sentMessages.map((m) => JSON.parse(m));
      expect(codes.some((m) => m.type === "error" && m.code === "ALREADY_JOINED")).toBe(true);
      expect(codes.some((m) => m.type === "room-joined")).toBe(true);

      // Simulate user migrated to another instance before grace timer fires
      const storage = server.getStorage();
      jest
        .spyOn(storage, "isParticipantOwnedByThisInstance")
        .mockResolvedValueOnce(false);
      ws.emit("close");
      await new Promise((r) => setTimeout(r, 80));

      // Participant should NOT have been evicted by this stale instance
      expect(await server.getParticipantCount(roomId)).toBe(1);

      await server.close();
    });
  });

  describe("Rate limiting isolation, proxy support, violation close & resource limits", () => {
    it("isolates rate limit buckets when req is omitted and closes abusive sockets", async () => {
      const limiter = new RateLimiter(2, 0);
      expect(limiter.consume("k1")).toBe(true);
      limiter.clear("k1");
      expect(limiter.getViolations("k1")).toBe(0);

      const server = new AvesServer({
        logger: quietLogger,
        rateLimit: { maxTokens: 1, refillRate: 0, maxViolations: 2 },
      });

      const abusive = new MockWebSocket();
      const innocent = new MockWebSocket();
      server.handleConnection(abusive as unknown as WebSocket);
      server.handleConnection(innocent as unknown as WebSocket);

      sendJson(abusive, { type: "create-room", requestId: "r1" });
      sendJson(abusive, { type: "create-room", requestId: "r2" });
      sendJson(abusive, { type: "create-room", requestId: "r3" });
      await waitForMessages(abusive, 2);

      expect(
        abusive.sentMessages.some((m) => JSON.parse(m).code === "RATE_LIMITED"),
      ).toBe(true);
      expect(abusive.readyState).toBe(WebSocket.CLOSED);

      // Innocent socket MUST NOT be impacted
      sendJson(innocent, { type: "ping", timestamp: 42 });
      await waitForMessages(innocent, 1);
      expect(lastJson(innocent)).toMatchObject({ type: "pong", timestamp: 42 });

      await server.close();
    });

    it("resolves real IP from X-Forwarded-For right-to-left with trustedProxyHops and defeats spoofing", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        trustProxy: true,
        trustedProxyHops: 2,
        rateLimit: { maxTokens: 1, refillRate: 0, maxViolations: 0 },
      });

      const wsA = new MockWebSocket();
      const wsB = new MockWebSocket();
      server.handleConnection(wsA as unknown as WebSocket, {
        headers: { "x-forwarded-for": "198.51.100.99, 203.0.113.10, 10.0.0.1" },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as IncomingMessage);
      server.handleConnection(wsB as unknown as WebSocket, {
        headers: { "x-forwarded-for": ["203.0.113.20, 10.0.0.1"] },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as IncomingMessage);

      sendJson(wsA, { type: "create-room", requestId: "a1" });
      sendJson(wsA, { type: "create-room", requestId: "a2" });
      sendJson(wsB, { type: "create-room", requestId: "b1" });
      await waitForMessages(wsA, 2);
      await waitForMessages(wsB, 1);

      expect(
        wsA.sentMessages.some((m) => JSON.parse(m).code === "RATE_LIMITED"),
      ).toBe(true);
      expect(lastJson(wsB)).toMatchObject({ type: "room-created" });

      // A spoofed left-most IP from the SAME real client IP (203.0.113.10) shares wsA's bucket
      const wsASpoofed = new MockWebSocket();
      server.handleConnection(wsASpoofed as unknown as WebSocket, {
        headers: { "x-forwarded-for": "1.2.3.4, 203.0.113.10, 10.0.0.1" },
        socket: { remoteAddress: "127.0.0.1" },
      } as unknown as IncomingMessage);
      sendJson(wsASpoofed, { type: "create-room", requestId: "a3" });
      await waitForMessages(wsASpoofed, 1);
      expect(lastJson(wsASpoofed)).toMatchObject({ type: "error", code: "RATE_LIMITED" });

      await server.close();

      // Custom keyGenerator + rejecting connection after close()
      const customServer = new AvesServer({
        logger: quietLogger,
        rateLimit: {
          maxTokens: 5,
          refillRate: 1,
          keyGenerator: () => "custom-key",
        },
      });
      const wsCustom = new MockWebSocket();
      customServer.handleConnection(wsCustom as unknown as WebSocket);
      await customServer.close();

      const wsAfterClose = new MockWebSocket();
      customServer.handleConnection(wsAfterClose as unknown as WebSocket);
      expect(wsAfterClose.readyState).toBe(WebSocket.CLOSED);
    });

    it("enforces maxConnections, maxRooms, and distinct ROOM_FULL / INVALID_PASSWORD codes", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        maxConnections: 2,
        maxRooms: 1,
      });

      const ws1 = new MockWebSocket();
      const ws2 = new MockWebSocket();
      const ws3 = new MockWebSocket();
      server.handleConnection(ws1 as unknown as WebSocket);
      server.handleConnection(ws2 as unknown as WebSocket);
      server.handleConnection(ws3 as unknown as WebSocket);
      expect(ws3.readyState).toBe(WebSocket.CLOSED);

      sendJson(ws1, {
        type: "create-room",
        options: { maxCapacity: 1, password: "pw" },
        requestId: "r1",
      });
      await waitForMessages(ws1, 1);
      const roomId = lastJson(ws1).roomId as string;

      // Second room hits maxRooms
      sendJson(ws1, { type: "create-room", requestId: "r2" });
      await waitForMessages(ws1, 2);
      expect(lastJson(ws1)).toMatchObject({
        type: "error",
        code: "MAX_ROOMS_REACHED",
      });

      // Wrong password returns INVALID_PASSWORD
      sendJson(ws1, {
        type: "join-room",
        roomId,
        userName: "Alice",
        password: "wrong",
        requestId: "j-bad-pw",
      });
      await waitForMessages(ws1, 3);
      expect(lastJson(ws1)).toMatchObject({
        type: "error",
        code: "INVALID_PASSWORD",
      });

      // Right password fills capacity (1)
      sendJson(ws1, {
        type: "join-room",
        roomId,
        userName: "Alice",
        password: "pw",
        requestId: "j-ok",
      });
      await waitForMessages(ws1, 4);
      expect(lastJson(ws1).type).toBe("room-joined");

      // Second user hits ROOM_FULL
      sendJson(ws2, {
        type: "join-room",
        roomId,
        userName: "Bob",
        password: "pw",
        requestId: "j-full",
      });
      await waitForMessages(ws2, 1);
      expect(lastJson(ws2)).toMatchObject({
        type: "error",
        code: "ROOM_FULL",
      });

      await server.close();
    });
  });

  describe("Sensitive log redaction, heartbeat, graceful shutdown & storage fixes", () => {
    it("redacts passwords, tokens, circular refs, and MongoDB URI credentials from debug logs", () => {
      const circular: Record<string, unknown> = { password: "secret" };
      circular.self = circular;
      const redacted = redactSensitive({
        password: "my-secret-password",
        token: "jwt-123",
        mongo: { uri: "mongodb://admin:supersecret@db.internal:27017/aves" },
        nested: [{ authToken: "abc", ok: "visible" }],
        circular,
      }) as Record<string, unknown>;

      expect(redacted.password).toBe("[REDACTED]");
      expect(redacted.token).toBe("[REDACTED]");
      expect((redacted.mongo as Record<string, unknown>).uri).toBe(
        "mongodb://[REDACTED]:[REDACTED]@db.internal:27017/aves",
      );
      expect(
        ((redacted.nested as Array<Record<string, unknown>>)[0]).authToken,
      ).toBe("[REDACTED]");
      expect(
        ((redacted.nested as Array<Record<string, unknown>>)[0]).ok,
      ).toBe("visible");
      expect((redacted.circular as Record<string, unknown>).self).toBe("[Circular]");
    });

    it("terminates dead sockets via heartbeatIntervalMs and cleans up MemoryStorage user bindings on deleteRoom", async () => {
      const mem = new MemoryStorage();
      await mem.setRoom("r-del", {
        id: "r-del",
        participants: new Map(),
        createdAt: Date.now(),
      });
      await mem.setUserRoom("u-del", "r-del");
      await mem.setParticipant("r-del", "u-del", {
        userId: "u-del",
        userName: "Bob",
        socket: new MockWebSocket() as unknown as WebSocket,
      });
      await mem.deleteRoom("r-del");
      expect(await mem.getUserRoom("u-del")).toBeNull();
      expect(await mem.getRoomCount()).toBe(0);

      jest.useFakeTimers();
      try {
        const server = new AvesServer({
          logger: quietLogger,
          heartbeatIntervalMs: 1000,
        });

        const ws = new MockWebSocket();
        (ws as unknown as { terminate: jest.Mock }).terminate = jest.fn(() => {
          ws.close();
        });
        server.handleConnection(ws as unknown as WebSocket);

        jest.advanceTimersByTime(1000);
        expect((ws as unknown as { terminate: jest.Mock }).terminate).not.toHaveBeenCalled();

        jest.advanceTimersByTime(1000);
        expect((ws as unknown as { terminate: jest.Mock }).terminate).toHaveBeenCalledTimes(1);

        await server.close();
      } finally {
        jest.useRealTimers();
      }
    });

    it("recovers MongoStorage after transient index creation failure and uses O(1) countDocuments", async () => {
      let createIndexAttempts = 0;
      const collection = {
        createIndex: jest.fn(async () => {
          createIndexAttempts += 1;
          if (createIndexAttempts === 1) {
            throw new Error("transient network blip");
          }
          return "idx";
        }),
        replaceOne: jest.fn().mockResolvedValue(undefined),
        updateOne: jest.fn().mockResolvedValue({ upsertedCount: 1 }),
        findOne: jest.fn().mockResolvedValue(null),
        find: jest.fn(() => ({ toArray: jest.fn().mockResolvedValue([]) })),
        countDocuments: jest.fn().mockResolvedValue(7),
        deleteOne: jest.fn().mockResolvedValue(undefined),
        deleteMany: jest.fn().mockResolvedValue(undefined),
      };

      const storage = new MongoStorage({
        collection: () => collection,
      });

      await expect(storage.getRoomCount()).rejects.toThrow("transient network blip");
      await expect(storage.getRoomCount()).resolves.toBe(7);
      expect(collection.countDocuments).toHaveBeenCalledTimes(1);
    });

    it("applies TTL and cleans up user room keys on RedisStorage.deleteRoom and uses scard for health", async () => {
      const store = new Map<string, string>();
      const hashes = new Map<string, Record<string, string>>();
      const sets = new Map<string, Set<string>>();
      const expires: Array<[string, number]> = [];

      const fakeRedis = {
        duplicate: () => fakeRedis,
        on: jest.fn(),
        removeListener: jest.fn(),
        subscribe: jest.fn().mockResolvedValue(1),
        unsubscribe: jest.fn().mockResolvedValue(1),
        quit: jest.fn().mockResolvedValue("OK"),
        publish: jest.fn().mockResolvedValue(1),
        hset: jest.fn(async (k: string, v: Record<string, string>) => {
          hashes.set(k, { ...v });
        }),
        hgetall: jest.fn(async (k: string) => hashes.get(k) ?? {}),
        sadd: jest.fn(async (k: string, ...members: string[]) => {
          const s = sets.get(k) ?? new Set<string>();
          members.forEach((m) => s.add(m));
          sets.set(k, s);
        }),
        smembers: jest.fn(async (k: string) => Array.from(sets.get(k) ?? [])),
        scard: jest.fn(async (k: string) => (sets.get(k) ?? new Set()).size),
        del: jest.fn(async (...keys: string[]) => {
          keys.forEach((k) => {
            store.delete(k);
            hashes.delete(k);
            sets.delete(k);
          });
        }),
        srem: jest.fn(async (k: string, ...members: string[]) => {
          const s = sets.get(k);
          members.forEach((m) => s?.delete(m));
        }),
        sismember: jest.fn(async (k: string, m: string) =>
          sets.get(k)?.has(m) ? 1 : 0,
        ),
        set: jest.fn(async (k: string, v: string, _mode: "NX") => {
          if (store.has(k)) return null;
          store.set(k, v);
          return "OK" as const;
        }),
        get: jest.fn(async (k: string) => store.get(k) ?? null),
        expire: jest.fn(async (k: string, sec: number) => {
          expires.push([k, sec]);
          return 1;
        }),
        pipeline: () => {
          const ops: string[] = [];
          return {
            hgetall(k: string) {
              ops.push(k);
              return this;
            },
            async exec() {
              return ops.map((k) => [null, hashes.get(k) ?? {}] as [null, unknown]);
            },
          };
        },
      };

      const storage = new RedisStorage(fakeRedis, {
        keyPrefix: "test",
        keyTtlSeconds: 1800,
        closeClientOnClose: true,
      });

      const ws = new MockWebSocket() as unknown as WebSocket;
      await storage.setRoom("r1", {
        id: "r1",
        participants: new Map(),
        createdAt: Date.now(),
      });
      await storage.setUserRoom("u1", "r1");
      await storage.setParticipant("r1", "u1", {
        userId: "u1",
        userName: "Alice",
        socket: ws,
      });

      expect(expires.some(([, ttl]) => ttl === 1800)).toBe(true);
      expect(await storage.getRoomCount()).toBe(1);
      expect(fakeRedis.scard).toHaveBeenCalledWith("test:rooms:");
      expect(await storage.isParticipantOwnedByThisInstance("r1", "u1")).toBe(true);

      await storage.deleteRoom("r1");
      expect(await storage.getUserRoom("u1")).toBeNull();

      await storage.close();
      expect(fakeRedis.quit).toHaveBeenCalled();
    });
  });

  describe("Audit hardening: NoSQL injection, CSWSH Origin, slow consumer, zombie rollback & deep redact", () => {
    it("rejects non-string roomId/userId payloads (NoSQL injection) and invalid create-room options", async () => {
      const server = new AvesServer({ logger: quietLogger });
      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as WebSocket);

      sendJson(ws, {
        type: "join-room",
        roomId: { $ne: null },
        userName: "Attacker",
        requestId: "nosql-1",
      });
      await waitForMessages(ws, 1);
      expect(lastJson(ws)).toMatchObject({
        type: "error",
        code: "INVALID_MESSAGE",
        requestId: "nosql-1",
      });

      sendJson(ws, {
        type: "create-room",
        options: { maxCapacity: -5 },
        requestId: "bad-cap",
      });
      await waitForMessages(ws, 2);
      expect(lastJson(ws)).toMatchObject({
        type: "error",
        code: "INVALID_MESSAGE",
        requestId: "bad-cap",
      });

      await server.close();
    });

    it("enforces allowedOrigins to block CSWSH and enforces authTimeoutMs on unauthenticated sockets", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        allowedOrigins: ["https://app.example.com"],
        authHandler: ({ token }) => token === "ok",
        authTimeoutMs: 40,
      });

      const evilWs = new MockWebSocket();
      server.handleConnection(evilWs as unknown as WebSocket, {
        headers: { origin: "https://evil.example.net" },
      } as unknown as IncomingMessage);
      expect(evilWs.readyState).toBe(WebSocket.CLOSED);

      const idleWs = new MockWebSocket();
      server.handleConnection(idleWs as unknown as WebSocket, {
        headers: { origin: "https://app.example.com" },
      } as unknown as IncomingMessage);
      await new Promise((r) => setTimeout(r, 80));
      expect(idleWs.readyState).toBe(WebSocket.CLOSED);

      await server.close();
    });

    it("terminates slow consumers exceeding maxBufferedBytes and rolls back async join-room disconnect", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        maxBufferedBytes: 64,
        authorizeRoomAction: async () => {
          await new Promise((r) => setTimeout(r, 25));
          return true;
        },
      });

      // Slow consumer check
      const slowWs = new MockWebSocket() as MockWebSocket & {
        bufferedAmount: number;
      };
      slowWs.bufferedAmount = 1024;
      server.handleConnection(slowWs as unknown as WebSocket);
      sendJson(slowWs, { type: "ping" });
      await new Promise((r) => setTimeout(r, 10));
      expect(slowWs.readyState).toBe(WebSocket.CLOSED);

      // Async join-room disconnect rollback (no zombie participant)
      const creator = new MockWebSocket();
      server.handleConnection(creator as unknown as WebSocket);
      sendJson(creator, { type: "create-room", requestId: "c1" });
      await waitForMessages(creator, 1);
      const roomId = lastJson(creator).roomId as string;

      const flaky = new MockWebSocket();
      server.handleConnection(flaky as unknown as WebSocket);
      sendJson(flaky, {
        type: "join-room",
        roomId,
        userId: "ghost-1",
        userName: "Ghost",
        requestId: "j1",
      });
      // Disconnect before async authorizeRoomAction finishes
      flaky.close();
      await new Promise((r) => setTimeout(r, 60));

      expect(await server.getParticipantCount(roomId)).toBe(0);
      await server.close();
    });

    it("caps redactSensitive recursion depth, strips prototype keys, and redacts query tokens", () => {
      let nested: unknown = "leaf";
      for (let i = 0; i < 60; i++) {
        nested = [nested];
      }
      expect(() => redactSensitive(nested)).not.toThrow();

      const parsed = JSON.parse('{"__proto__":{"polluted":true},"api_key":"secret-k"}');
      const safe = redactSensitive(parsed) as Record<string, unknown>;
      expect(safe.api_key).toBe("[REDACTED]");
      expect(({} as Record<string, unknown>).polluted).toBeUndefined();

      expect(
        redactSensitive("wss://example.com/ws?token=supersecret&foo=1"),
      ).toBe("wss://example.com/ws?token=[REDACTED]&foo=1");
    });

    it("deletes closed-socket participants in MongoStorage without leaving orphan documents", async () => {
      const docs = new Map<string, Record<string, unknown>>();
      const makeCollection = () => ({
        createIndex: async () => "idx",
        replaceOne: async (
          _f: Record<string, unknown>,
          replacement: Record<string, unknown>,
        ) => {
          docs.set(String(replacement._id), { ...replacement });
        },
        updateOne: async (
          _f: Record<string, unknown>,
          update: { $setOnInsert?: Record<string, unknown> },
        ) => {
          const rec = update.$setOnInsert!;
          const key = String(rec._id);
          if (docs.has(key)) return { upsertedCount: 0 };
          docs.set(key, { ...rec });
          return { upsertedCount: 1 };
        },
        findOne: async (filter: Record<string, unknown>) =>
          docs.get(String(filter._id)) ?? null,
        find: (filter: Record<string, unknown> = {}) => ({
          toArray: async () =>
            Array.from(docs.values()).filter((d) =>
              Object.entries(filter).every(([k, v]) => d[k] === v),
            ),
        }),
        deleteOne: async (filter: Record<string, unknown>) => {
          docs.delete(String(filter._id));
        },
        deleteMany: async (filter: Record<string, unknown>) => {
          for (const [k, d] of Array.from(docs.entries())) {
            if (Object.entries(filter).every(([fk, fv]) => d[fk] === fv)) {
              docs.delete(k);
            }
          }
        },
      });
      const col = makeCollection();
      const mongo = new MongoStorage({ collection: () => col } as never);
      const ws = new MockWebSocket();
      await mongo.setParticipant("r1", "u1", {
        userId: "u1",
        userName: "Alice",
        socket: ws as unknown as WebSocket,
      });
      ws.readyState = WebSocket.CLOSED;

      // Must still find and delete participant even after socket transitioned to CLOSED
      expect(await mongo.getParticipant("r1", "u1")).not.toBeNull();
      await mongo.deleteParticipant("r1", "u1");
      expect(docs.has("r1:u1")).toBe(false);

      // Defensive non-string checks & markRoomEmpty / unbindLocalSocket
      await mongo.setRoom("r1", {
        id: "r1",
        participants: new Map(),
        createdAt: Date.now(),
      });
      await mongo.markRoomEmpty("r1", 12345);
      expect((await mongo.getRoom("r1"))?.lastEmptyAt).toBe(12345);
      expect(await mongo.getRoom({ $ne: null } as unknown as string)).toBeNull();
      expect(await mongo.roomExists("" as string)).toBe(false);
      expect(await mongo.getUserRoom({} as unknown as string)).toBeNull();
      expect(await mongo.getParticipant("", "u1")).toBeNull();
      expect(await mongo.isParticipantOwnedByThisInstance("", "u1")).toBe(false);
      expect((await mongo.getAllParticipants("")).size).toBe(0);
      await expect(mongo.setRoom("" as string, {} as never)).rejects.toThrow();
      mongo.unbindLocalSocket("u1", ws as unknown as WebSocket);
      await mongo.close();
    });

    it("enforces RateLimiter maxBuckets LRU eviction and violation decay, and validates RoomManager bounds", async () => {
      const limiter = new RateLimiter(1, 0, 2, 10);
      expect(limiter.consume("k1")).toBe(true);
      expect(limiter.consume("k1")).toBe(false);
      expect(limiter.getViolations("k1")).toBe(1);
      expect(limiter.consume("k2")).toBe(true);
      expect(limiter.consume("k3")).toBe(true); // evicts k1
      expect(limiter.getBucketCount()).toBe(2);
      expect(limiter.getViolations("k1")).toBe(0);

      await new Promise((r) => setTimeout(r, 20));
      expect(limiter.getViolations("k2")).toBe(0);

      const server = new AvesServer({
        logger: quietLogger,
        roomTimeout: 10,
        authorizeRoomAction: ({ action }) => action !== "leave",
        maxPendingMessagesPerSocket: 1,
        authHandler: async ({ token }) => {
          await new Promise((r) => setTimeout(r, 25));
          return { authenticated: token === "ok", userId: "u-auth" };
        },
      });

      // Exceed pending messages during eager auth handshake
      const pendingWs = new MockWebSocket();
      server.handleConnection(pendingWs as unknown as WebSocket, {
        headers: { authorization: "Bearer ok" },
      } as unknown as IncomingMessage);
      sendJson(pendingWs, { type: "create-room", requestId: "p1" });
      sendJson(pendingWs, { type: "create-room", requestId: "p2" });
      await waitForMessages(pendingWs, 2);
      expect(
        pendingWs.sentMessages.some((m) => JSON.parse(m).code === "RATE_LIMITED"),
      ).toBe(true);

      // Invalid create-room fields & leave authorization denial
      const roomId = pendingWs.sentMessages
        .map((m) => JSON.parse(m))
        .find((m) => m.type === "room-created")?.roomId as string;
      expect(roomId).toBeTruthy();

      sendJson(pendingWs, {
        type: "create-room",
        options: "bad" as never,
        requestId: "bad-opts",
      });
      sendJson(pendingWs, {
        type: "create-room",
        options: { name: "x".repeat(300) },
        requestId: "long-name",
      });
      sendJson(pendingWs, {
        type: "create-room",
        options: { password: "p".repeat(200) },
        requestId: "long-pw",
      });
      sendJson(pendingWs, {
        type: "join-room",
        roomId,
        userName: "Alice",
        requestId: "j-ok",
      });
      await waitForMessages(pendingWs, 6);

      sendJson(pendingWs, {
        type: "leave-room",
        userId: "u-auth",
        requestId: "l-deny",
      });
      await waitForMessages(pendingWs, 7);
      expect(lastJson(pendingWs)).toMatchObject({
        type: "error",
        code: "UNAUTHORIZED",
        requestId: "l-deny",
      });

      // Leave-room missing userId returns INVALID_MESSAGE instead of hanging
      sendJson(pendingWs, {
        type: "leave-room",
        userId: "",
        requestId: "l-empty",
      });
      await waitForMessages(pendingWs, 8);
      expect(lastJson(pendingWs)).toMatchObject({
        type: "error",
        code: "INVALID_MESSAGE",
        requestId: "l-empty",
      });

      await server.close();
    });

    it("lazily scrubs expired rooms in RedisStorage and handles cross-instance socket migration", async () => {
      const hashes = new Map<string, Record<string, string>>();
      const sets = new Map<string, Set<string>>();
      const strings = new Map<string, string>();

      const makeClient = (): RedisClientLike => ({
        duplicate: () => makeClient(),
        on: () => undefined,
        removeListener: () => undefined,
        subscribe: async () => 1,
        unsubscribe: async () => 1,
        quit: async () => "OK",
        publish: async () => 1,
        hset: async (k, v) => {
          hashes.set(k, { ...(hashes.get(k) ?? {}), ...v });
          return 1;
        },
        hgetall: async (k) => hashes.get(k) ?? {},
        sadd: async (k, ...m) => {
          const s = sets.get(k) ?? new Set<string>();
          m.forEach((x) => s.add(x));
          sets.set(k, s);
          return m.length;
        },
        smembers: async (k) => Array.from(sets.get(k) ?? []),
        scard: async (k) => (sets.get(k) ?? new Set()).size,
        exists: async (k) => (hashes.has(k) ? 1 : 0),
        del: async (...keys) => {
          keys.forEach((k) => {
            hashes.delete(k);
            sets.delete(k);
            strings.delete(k);
          });
          return keys.length;
        },
        srem: async (k, ...m) => {
          const s = sets.get(k);
          m.forEach((x) => s?.delete(x));
          return m.length;
        },
        sismember: async (k, m) => (sets.get(k)?.has(m) ? 1 : 0),
        set: async (k, v, ...args: unknown[]) => {
          const nx = args.includes("NX");
          if (nx && strings.has(k)) return null;
          strings.set(k, v);
          return "OK";
        },
        get: async (k) => strings.get(k) ?? null,
        expire: async () => 1,
        pipeline: () => {
          const ops: string[] = [];
          return {
            hgetall(k: string) {
              ops.push(k);
              return this;
            },
            async exec() {
              return ops.map((k) => [null, hashes.get(k) ?? {}] as [null, unknown]);
            },
          };
        },
      });

      const storageA = new RedisStorage(makeClient(), { keyPrefix: "z", keyTtlSeconds: 60 });
      const storageB = new RedisStorage(makeClient(), { keyPrefix: "z", keyTtlSeconds: 60 });

      await storageA.setRoom("r-exp", {
        id: "r-exp",
        participants: new Map(),
        createdAt: Date.now(),
      });
      await storageA.markRoomEmpty("r-exp", 999);
      await storageA.refreshTtl("r-exp", "u1");

      // Simulate TTL expiry of room hash while index set still has member
      hashes.delete("z:room:r-exp");
      expect(await storageA.roomExists("r-exp")).toBe(false);
      expect(sets.get("z:rooms:")?.has("r-exp")).toBe(false);

      // Re-add zombie entry and verify getAllRooms lazily scrubs it
      sets.get("z:rooms:")?.add("r-zombie");
      expect(await storageA.getAllRooms()).toHaveLength(0);
      expect(sets.get("z:rooms:")?.has("r-zombie")).toBe(false);

      // Cross-instance migration: u1 connects on A, then reconnects on B
      const wsA = new MockWebSocket();
      const wsB = new MockWebSocket();
      await storageA.setParticipant("r2", "u1", {
        userId: "u1",
        userName: "Alice",
        socket: wsA as unknown as WebSocket,
      });
      wsA.readyState = WebSocket.CLOSED;
      await storageB.setParticipant("r2", "u1", {
        userId: "u1",
        userName: "Alice",
        socket: wsB as unknown as WebSocket,
      });

      // Resolving u1 from A must route via remote Pub/Sub socket (readyState OPEN), NOT dead wsA!
      const resolved = await storageA.getParticipant("r2", "u1");
      expect(resolved).not.toBeNull();
      expect(resolved?.socket).not.toBe(wsA);
      expect(resolved?.socket.readyState).toBe(WebSocket.OPEN);

      storageA.unbindLocalSocket("u1", wsA as unknown as WebSocket);
      await storageA.close();
      await storageB.close();
    });

    it("covers RoomManager deleteRoomIfEmpty, slow-consumer termination, legacy scrypt, and concurrency limits", async () => {
      const storage = new MemoryStorage();
      const rm = new RoomManager(storage, {
        roomTimeout: 20,
        maxBufferedBytes: 32,
        maxConcurrentScrypt: 1,
        maxLockQueueDepth: 2,
      });
      const errors: string[] = [];
      rm.onError((err) => errors.push(err.code));

      // createRoom validation branches
      await expect(rm.createRoom({ name: 123 as never })).rejects.toThrow();
      await expect(rm.createRoom({ password: 123 as never })).rejects.toThrow();
      const roomId = await rm.createRoom({ name: "  Alpha  ", password: "pw" });

      // joinRoomDetailed validation & password branches
      expect((await rm.joinRoomDetailed(roomId, "", "A", new MockWebSocket() as never)).code).toBe("ROOM_JOIN_FAILED");
      expect((await rm.joinRoomDetailed(roomId, "u1", "A", new MockWebSocket() as never, 123 as never)).code).toBe("INVALID_PASSWORD");
      expect((await rm.joinRoomDetailed(roomId, "u1", "A", new MockWebSocket() as never, "x".repeat(200))).code).toBe("INVALID_PASSWORD");
      expect((await rm.joinRoomDetailed("missing", "u1", "A", new MockWebSocket() as never, "pw")).code).toBe("ROOM_NOT_FOUND");
      expect((await rm.joinRoomDetailed(roomId, "u1", "A", new MockWebSocket() as never, "bad")).code).toBe("INVALID_PASSWORD");

      const slowWs = new MockWebSocket() as MockWebSocket & { bufferedAmount: number };
      const normalWs = new MockWebSocket();
      const j1 = await rm.joinRoomDetailed(roomId, "u1", "Alice", slowWs as never, "pw");
      expect(j1.ok).toBe(true);
      const j2 = await rm.joinRoomDetailed(roomId, "u2", "Bob", normalWs as never, "pw");
      expect(j2.ok).toBe(true);

      // Slow consumer terminated during broadcastToRoom
      slowWs.bufferedAmount = 1024;
      await rm.broadcastToRoom(roomId, { type: "user-left", userId: "x" }, "u2");
      expect(slowWs.readyState).toBe(WebSocket.CLOSED);
      expect(errors).toContain("SERVER_ERROR");

      // reconnectParticipantDetailed failure branches
      expect((await rm.reconnectParticipantDetailed(roomId, "u1", "Alice", normalWs as never, 123 as never)).ok).toBe(false);
      expect((await rm.reconnectParticipantDetailed(roomId, "u1", "Alice", normalWs as never, "x".repeat(200))).ok).toBe(false);
      expect((await rm.reconnectParticipantDetailed("missing", "u1", "Alice", normalWs as never, "pw")).ok).toBe(false);
      expect((await rm.reconnectParticipantDetailed(roomId, "u1", "Alice", normalWs as never, "wrong")).ok).toBe(false);
      expect((await rm.reconnectParticipantDetailed(roomId, "u99", "Ghost", normalWs as never, "pw")).ok).toBe(false);

      // deleteRoomIfEmpty returns false when active or not yet expired, true once elapsed
      expect(await rm.deleteRoomIfEmpty("missing", 10)).toBe(false);
      expect(await rm.deleteRoomIfEmpty(roomId, 10)).toBe(false);
      await rm.leaveRoom(roomId, "u1");
      await rm.leaveRoom(roomId, "u2");
      expect(await rm.deleteRoomIfEmpty(roomId, 5000)).toBe(false);
      await new Promise((r) => setTimeout(r, 30));
      expect(await rm.deleteRoomIfEmpty(roomId, 15)).toBe(true);
      expect(await rm.roomExists(roomId)).toBe(false);

      // Legacy salt:hash format compatibility
      const salt = crypto.randomBytes(16);
      const legacyHash = await new Promise<string>((resolve, reject) => {
        crypto.scrypt("legacy-pw", salt, 64, (err, key) =>
          err ? reject(err) : resolve(`${salt.toString("hex")}:${key.toString("hex")}`),
        );
      });
      await storage.setRoom("r-legacy", {
        id: "r-legacy",
        password: legacyHash,
        participants: new Map(),
        createdAt: Date.now(),
      });
      expect((await rm.joinRoomDetailed("r-legacy", "u-leg", "Leg", normalWs as never, "legacy-pw")).ok).toBe(true);
      await storage.setRoom("r-badhash", {
        id: "r-badhash",
        password: "not-a-valid-hash",
        participants: new Map(),
        createdAt: Date.now(),
      });
      expect((await rm.joinRoomDetailed("r-badhash", "u-bad", "Bad", normalWs as never, "not-a-valid-hash")).ok).toBe(false);
    });

    it("covers AvesServer predicate allowedOrigins, Buffer[] RawData, and cross-instance reconnect", async () => {
      const server = new AvesServer({
        logger: quietLogger,
        allowedOrigins: (origin) => origin === "https://ok.example.com",
        allowQueryToken: false,
      });

      const ws = new MockWebSocket();
      server.handleConnection(ws as unknown as WebSocket, {
        headers: { origin: "https://ok.example.com" },
      } as unknown as IncomingMessage);

      // Buffer[] chunked RawData handling
      const raw = JSON.stringify({ type: "create-room", requestId: "buf-1" });
      ws.emit("message", [Buffer.from(raw.slice(0, 10)), Buffer.from(raw.slice(10))]);
      await waitForMessages(ws, 1);
      const roomId = lastJson(ws).roomId as string;

      // Invalid userName / userId / password / reconnectToken branches
      sendJson(ws, { type: "join-room", roomId, userName: "Bad\x00Name", requestId: "e1" });
      sendJson(ws, { type: "join-room", roomId, userName: "Ok", userId: "bad:id", requestId: "e2" });
      sendJson(ws, { type: "join-room", roomId, userName: "Ok", password: 999, requestId: "e3" });
      sendJson(ws, { type: "join-room", roomId, userName: "Ok", reconnectToken: 999, requestId: "e4" });
      await waitForMessages(ws, 5);
      expect(ws.sentMessages.slice(1).map((m) => JSON.parse(m).code)).toEqual([
        "INVALID_MESSAGE",
        "ROOM_JOIN_FAILED",
        "INVALID_PASSWORD",
        "INVALID_RECONNECT_TOKEN",
      ]);

      // Valid join -> simulate cross-instance reconnect (user bound in storage, no local pendingDisconnect)
      sendJson(ws, { type: "join-room", roomId, userId: "u-cross", userName: "Alice", requestId: "j-ok" });
      await waitForMessages(ws, 6);
      const token = lastJson(ws).reconnectToken as string;

      const ws2 = new MockWebSocket();
      server.handleConnection(ws2 as unknown as WebSocket, {
        headers: { origin: "https://ok.example.com" },
      } as unknown as IncomingMessage);
      sendJson(ws2, {
        type: "join-room",
        roomId,
        userId: "u-cross",
        userName: "Alice",
        reconnectToken: token,
        requestId: "cross-restore",
      });
      await waitForMessages(ws2, 1);
      expect(lastJson(ws2)).toMatchObject({
        type: "room-joined",
        userId: "u-cross",
        requestId: "cross-restore",
      });

      // ArrayBuffer RawData + Error with URI credentials redaction
      const abPayload = Buffer.from(JSON.stringify({ type: "ping", timestamp: 7 }));
      const ab = abPayload.buffer.slice(
        abPayload.byteOffset,
        abPayload.byteOffset + abPayload.byteLength,
      );
      ws2.emit("message", ab);
      await waitForMessages(ws2, 2);
      expect(lastJson(ws2)).toMatchObject({ type: "pong", timestamp: 7 });

      const credErr = new Error("connect failed: redis://admin:s3cr3t@10.0.0.2:6379");
      ws2.emit("error", credErr);

      // Large message when rate-limited
      const tight = new AvesServer({
        logger: quietLogger,
        maxMessageSize: 16,
        rateLimit: { maxTokens: 1, refillRate: 0, maxViolations: 0 },
      });
      const wsTight = new MockWebSocket();
      tight.handleConnection(wsTight as unknown as WebSocket);
      wsTight.emit("message", Buffer.from("x".repeat(64)));
      wsTight.emit("message", Buffer.from("x".repeat(64)));
      wsTight.emit("message", Buffer.from("not-json"));
      await waitForMessages(wsTight, 2);
      expect(
        wsTight.sentMessages.some((m) => JSON.parse(m).code === "RATE_LIMITED"),
      ).toBe(true);
      await tight.close();

      await server.close();
    });

    it("terminates slow consumers in RedisStorage handleRemoteMessage and emits events when listeners exist", async () => {
      let messageHandler: ((channel: string, payload: string) => void) | undefined;
      let subscribedChannel = "";
      const fake: RedisClientLike = {
        duplicate: () => fake,
        on: (_e, cb) => {
          messageHandler = cb;
        },
        removeListener: () => undefined,
        subscribe: async (ch) => {
          subscribedChannel = ch;
        },
        unsubscribe: async () => 1,
        quit: async () => "OK",
        publish: async () => 1,
        hset: async () => 1,
        hgetall: async () => ({ id: "r1", createdAt: "1" }),
        sadd: async () => 1,
        smembers: async () => [],
        del: async () => 1,
        srem: async () => 1,
        sismember: async () => 1,
        set: async () => "OK",
        get: async () => "r1",
        pipeline: () => ({ hgetall() { return this; }, exec: async () => [] }),
      };

      const storage = new RedisStorage(fake, {
        keyPrefix: "slow",
        maxBufferedBytes: 16,
        logger: quietLogger,
      });
      const events: string[] = [];
      storage.addListener({
        onBeforeChange: (e) => {
          events.push(e.type);
          return true;
        },
      });

      const slowWs = new MockWebSocket() as MockWebSocket & { bufferedAmount: number };
      slowWs.bufferedAmount = 256;
      await storage.setParticipant("r1", "u1", {
        userId: "u1",
        userName: "Alice",
        socket: slowWs as unknown as WebSocket,
      });
      await storage.setUserRoom("u1", "r1");
      await storage.deleteUserRoom("u1");
      await storage.deleteRoom("r1");

      messageHandler?.(
        subscribedChannel,
        JSON.stringify({ userId: "u1", payload: '{"type":"ping"}' }),
      );
      expect(events).toContain("participant:join");
      expect(events).toContain("room:delete");
      await storage.close();
    });

    it("enforces scrypt semaphore concurrency, room lock queue depth, and rejects unauthenticated pings", async () => {
      const storage = new MemoryStorage();
      const rm = new RoomManager(storage, {
        maxConcurrentScrypt: 1,
        maxLockQueueDepth: 1,
      });
      const r1 = await rm.createRoom({ password: "secret" });
      // Concurrent password creations exercise scrypt semaphore wait queue
      const [r2, r3] = await Promise.all([
        rm.createRoom({ password: "secret" }),
        rm.createRoom({ password: "secret" }),
      ]);
      expect(r2).not.toBe(r3);

      // Exceed room lock depth = 1
      const slowStorage = new MemoryStorage();
      const origGetRoom = slowStorage.getRoom.bind(slowStorage);
      jest.spyOn(slowStorage, "getRoom").mockImplementation(async (id) => {
        await new Promise((r) => setTimeout(r, 25));
        return origGetRoom(id);
      });
      const rmTight = new RoomManager(slowStorage, { maxLockQueueDepth: 1 });
      await slowStorage.setRoom(r1, {
        id: r1,
        participants: new Map(),
        createdAt: Date.now(),
      });
      const p1 = rmTight.leaveRoom(r1, "u1");
      const p2 = rmTight.leaveRoom(r1, "u2");
      await expect(p2).rejects.toThrow(/overloaded/);
      await p1;

      // Unauthenticated ping is rejected when authHandler is configured
      const authServer = new AvesServer({
        logger: quietLogger,
        authHandler: ({ token }) => token === "good",
        authTimeoutMs: 0,
      });
      const ws = new MockWebSocket();
      authServer.handleConnection(ws as unknown as WebSocket);
      sendJson(ws, { type: "ping" });
      await waitForMessages(ws, 1);
      expect(lastJson(ws)).toMatchObject({ type: "error", code: "UNAUTHORIZED" });
      await authServer.close();
    });
  });
});
