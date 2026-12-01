import { WebSocket } from "ws";
import type { IncomingMessage } from "http";
import { createRequire } from "module";
import * as path from "path";
import * as crypto from "crypto";
import { AvesError } from "./AvesError";
import { RoomManager } from "./RoomManager";
import { SignalingHandler } from "./SignalingHandler";
import { RateLimiter } from "./RateLimiter";
import {
  AuthResult,
  AvesServerConfig,
  AvesLogger,
  HealthStatus,
  MongoConfig,
  MongoClientLike,
  RoomInfo,
  InboundSignalingMessage,
  OutboundSignalingMessage,
  RedisClientLike,
  RedisConfig,
  SignalingErrorCode,
  SignalingErrorPayload,
  SignalingErrorStage,
  ServerMetrics,
} from "../types/types";
import { IDataStorage } from "../storage/IDataStorage";
import { MemoryStorage } from "../storage/MemoryStorage";
import { RedisStorage } from "../storage/RedisStorage";
import { MongoStorage } from "../storage/MongoStorage";

type NormalizedAvesLogger = Required<AvesLogger>;
type PendingDisconnect = {
  roomId: string;
  timer: ReturnType<typeof setTimeout>;
};

interface ConnectionState {
  id: string;
  ws: WebSocket;
  clientKey: string;
  userId?: string;
  roomId?: string;
  joining: boolean;
  closed: boolean;
  auth?: AuthResult;
  authPending: Promise<void> | null;
  authPendingQueued: number;
  authTimer: ReturnType<typeof setTimeout> | null;
  alive: boolean;
}

const DEFAULT_MAX_VIOLATIONS = 10;
const DEFAULT_AUTH_TIMEOUT_MS = 10_000;
const DEFAULT_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_PENDING_MESSAGES = 8;
const MAX_REDACT_DEPTH = 16;
const MAX_IDENTIFIER_LENGTH = 128;
const MAX_USER_NAME_LENGTH = 128;
const MAX_PASSWORD_LENGTH = 128;
const MAX_REQUEST_ID_LENGTH = 128;
const CLOSE_CLEANUP_CONCURRENCY = 50;

const SENSITIVE_KEYS = new Set([
  "password",
  "pass",
  "pwd",
  "token",
  "authtoken",
  "reconnecttoken",
  "sessiontoken",
  "secret",
  "credential",
  "authorization",
  "apikey",
  "api_key",
  "access_token",
  "refresh_token",
  "cookie",
  "private_key",
  "privatekey",
]);

const FORBIDDEN_OBJECT_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function redactUriCredentials(value: string): string {
  const capped = value.length > 4096 ? `${value.slice(0, 4096)}...[TRUNCATED]` : value;
  return capped
    .replace(
      /([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)([^:@/\s]+):([^@/\s:]+)@/g,
      "$1[REDACTED]:[REDACTED]@",
    )
    .replace(
      /([?&](?:token|password|pwd|secret|apikey|api_key|access_token)=)([^&#\s]+)/gi,
      "$1[REDACTED]",
    );
}

/**
 * Recursively redact passwords, tokens, and URI credentials before logging.
 * Protected against circular references, prototype pollution keys, and deep nesting.
 */
export function redactSensitive(
  value: unknown,
  seen = new WeakSet<object>(),
  depth = 0,
): unknown {
  if (typeof value === "string") {
    return redactUriCredentials(value);
  }
  if (!value || typeof value !== "object") {
    return value;
  }
  if (depth >= MAX_REDACT_DEPTH) {
    return "[MaxDepth]";
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map((item) => redactSensitive(item, seen, depth + 1));
  }

  const out: Record<string, unknown> = Object.create(null);
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_OBJECT_KEYS.has(k)) {
      continue;
    }
    if (SENSITIVE_KEYS.has(k.toLowerCase())) {
      out[k] = v === undefined ? undefined : "[REDACTED]";
    } else {
      out[k] = redactSensitive(v, seen, depth + 1);
    }
  }
  return out;
}

function isSafeIdentifier(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_IDENTIFIER_LENGTH) {
    return false;
  }
  // Reject Mongo operator prefix, Redis key delimiter/glob chars, and control characters.
  if (trimmed.startsWith("$") || /[:*?\x00-\x1f\x7f]/.test(trimmed)) {
    return false;
  }
  return true;
}

function isSafeUserName(value: unknown): value is string {
  if (typeof value !== "string") {
    return false;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_USER_NAME_LENGTH) {
    return false;
  }
  if (/[\x00-\x1f\x7f]/.test(trimmed)) {
    return false;
  }
  return true;
}

function getRawDataByteLength(
  data: Buffer | ArrayBuffer | Buffer[] | string,
): number {
  if (typeof data === "string") {
    return Buffer.byteLength(data);
  }
  if (Array.isArray(data)) {
    let total = 0;
    for (const chunk of data) {
      total += chunk.byteLength;
    }
    return total;
  }
  return data.byteLength;
}

function rawDataToString(
  data: Buffer | ArrayBuffer | Buffer[] | string,
): string {
  if (typeof data === "string") {
    return data;
  }
  if (Array.isArray(data)) {
    return Buffer.concat(data).toString("utf8");
  }
  if (data instanceof ArrayBuffer) {
    return Buffer.from(data).toString("utf8");
  }
  return data.toString("utf8");
}

function writeConsoleLog(
  level: "debug" | "info" | "warn" | "error",
): (message: string, context?: Record<string, unknown>) => void {
  return (message, context) => {
    if (context === undefined) {
      console[level](message);
      return;
    }

    console[level](message, context);
  };
}

function createLogger(logger?: AvesLogger): NormalizedAvesLogger {
  return {
    debug: logger?.debug ?? writeConsoleLog("debug"),
    info: logger?.info ?? writeConsoleLog("info"),
    warn: logger?.warn ?? writeConsoleLog("warn"),
    error: logger?.error ?? writeConsoleLog("error"),
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function redactError(error: unknown): unknown {
  if (error instanceof Error) {
    const safeMsg = redactUriCredentials(error.message);
    if (safeMsg === error.message) {
      return error;
    }
    const copy = new Error(safeMsg);
    copy.name = error.name;
    return copy;
  }
  return redactSensitive(error);
}

function unrefTimer(
  timer: ReturnType<typeof setTimeout> | ReturnType<typeof setInterval>,
): void {
  const maybeNodeTimer = timer as { unref?: () => void };
  maybeNodeTimer.unref?.();
}

function normalizeAuthResult(result: boolean | AuthResult): AuthResult {
  if (typeof result === "boolean") {
    return { authenticated: result };
  }
  return result;
}

function extractTokenFromRequest(
  req?: IncomingMessage,
  allowQueryToken = true,
): string | undefined {
  if (!req) {
    return undefined;
  }

  const authHeader = req.headers?.authorization;
  if (typeof authHeader === "string" && authHeader.startsWith("Bearer ")) {
    const token = authHeader.slice(7).trim();
    if (token) return token;
  }

  if (allowQueryToken && req.url) {
    try {
      const parsed = new URL(req.url, "http://localhost");
      const token = parsed.searchParams.get("token");
      if (token) return token;
    } catch {
      // Ignore malformed request URLs
    }
  }

  return undefined;
}

/**
 * AvesServer is the main class for the aves-node signaling server.
 * Coordinates RoomManager, SignalingHandler, auth/rate-limiting, heartbeats,
 * and pluggable storage backends (Memory, Redis, MongoDB).
 */
export class AvesServer {
  private roomManager: RoomManager;
  private signalingHandler: SignalingHandler;
  private config: AvesServerConfig;
  private storage: IDataStorage;
  private connections: Set<WebSocket> = new Set();
  private connectionStates: Map<WebSocket, ConnectionState> = new Map();
  private rateLimiter: RateLimiter;
  private pingRateLimiter: RateLimiter;
  private maxViolations: number;
  private maxMessageSize: number;
  private maxConnections: number;
  private maxRooms: number;
  private maxBufferedBytes: number;
  private authTimeoutMs: number;
  private maxPendingMessagesPerSocket: number;
  private pendingRoomCreations = 0;
  private cleanupInProgress = false;
  private cleanupTimer: ReturnType<typeof setInterval> | null = null;
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;
  private pendingDisconnects: Map<string, PendingDisconnect> = new Map();
  private closing = false;
  private connectionCounter = 0;
  private readonly startTime: number;
  private readonly logger: NormalizedAvesLogger;

  constructor(config?: AvesServerConfig) {
    this.startTime = Date.now();
    this.logger = createLogger(config?.logger);

    this.config = {
      debug: config?.debug ?? false,
      roomTimeout: config?.roomTimeout ?? 0,
      reconnectGraceMs: config?.reconnectGraceMs ?? 5000,
      trustProxy: config?.trustProxy ?? false,
      trustedProxyHops: config?.trustedProxyHops,
      allowedOrigins: config?.allowedOrigins,
      allowQueryToken: config?.allowQueryToken ?? true,
      authTimeoutMs: config?.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS,
      maxBufferedBytes: config?.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES,
      maxConcurrentScrypt: config?.maxConcurrentScrypt,
      maxPendingMessagesPerSocket:
        config?.maxPendingMessagesPerSocket ?? DEFAULT_MAX_PENDING_MESSAGES,
      authHandler: config?.authHandler,
      authorizeRoomAction: config?.authorizeRoomAction,
      maxConnections: config?.maxConnections ?? 0,
      maxRooms: config?.maxRooms ?? 0,
      heartbeatIntervalMs: config?.heartbeatIntervalMs ?? 0,
      redis: config?.redis,
      mongo: config?.mongo,
      rateLimit: config?.rateLimit ?? { maxTokens: 60, refillRate: 10 },
      maxMessageSize: config?.maxMessageSize ?? 65536,
    };

    this.rateLimiter = new RateLimiter(
      this.config.rateLimit!.maxTokens,
      this.config.rateLimit!.refillRate,
      this.config.rateLimit?.maxBuckets,
      this.config.rateLimit?.violationDecayMs,
    );
    // Dedicated low-rate bucket for application-level ping/pong keepalive so
    // signaling bursts in larger rooms never drop heartbeats.
    this.pingRateLimiter = new RateLimiter(20, 2, this.config.rateLimit?.maxBuckets);
    this.maxViolations =
      this.config.rateLimit?.maxViolations ?? DEFAULT_MAX_VIOLATIONS;
    this.maxMessageSize = this.config.maxMessageSize!;
    this.maxConnections = this.config.maxConnections ?? 0;
    this.maxRooms = this.config.maxRooms ?? 0;
    this.maxBufferedBytes = this.config.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    this.authTimeoutMs = this.config.authTimeoutMs ?? DEFAULT_AUTH_TIMEOUT_MS;
    this.maxPendingMessagesPerSocket =
      this.config.maxPendingMessagesPerSocket ?? DEFAULT_MAX_PENDING_MESSAGES;

    this.storage = this.initializeStorage();
    this.roomManager = new RoomManager(this.storage, {
      roomTimeout: this.config.roomTimeout ?? 0,
      maxBufferedBytes: this.maxBufferedBytes,
      maxConcurrentScrypt: this.config.maxConcurrentScrypt,
    });
    this.signalingHandler = new SignalingHandler(this.roomManager);

    this.roomManager.onError((err) => {
      this.logger.error("[AvesServer] RoomManager error", {
        error: redactSensitive(err.toJSON()),
      });
    });
    this.signalingHandler.onError((err) => {
      this.logger.error("[AvesServer] SignalingHandler error", {
        error: redactSensitive(err.toJSON()),
      });
    });

    this.startPeriodicCleanup();
    this.startHeartbeat();

    if (this.config.debug) {
      this.logDebug("[AvesServer] Initialized with config", {
        config: redactSensitive({
          debug: this.config.debug,
          roomTimeout: this.config.roomTimeout,
          reconnectGraceMs: this.config.reconnectGraceMs,
          trustProxy: this.config.trustProxy,
          trustedProxyHops: this.config.trustedProxyHops,
          maxConnections: this.maxConnections,
          maxRooms: this.maxRooms,
          maxBufferedBytes: this.maxBufferedBytes,
          heartbeatIntervalMs: this.config.heartbeatIntervalMs,
          storage: this.getStorageType(),
          rateLimit: {
            maxTokens: this.config.rateLimit?.maxTokens,
            refillRate: this.config.rateLimit?.refillRate,
            maxViolations: this.maxViolations,
          },
          maxMessageSize: this.maxMessageSize,
          redis: isRedisClient(this.config.redis)
            ? "[InjectedRedisClient]"
            : this.config.redis,
          mongo: this.config.mongo
            ? {
                uri: this.config.mongo.uri,
                dbName: this.config.mongo.dbName,
                collectionPrefix: this.config.mongo.collectionPrefix,
              }
            : undefined,
        }),
      });
    }
  }

  private initializeStorage(): IDataStorage {
    if (this.config.redis && this.config.mongo) {
      throw new AvesError({
        message: "Configure either redis or mongo storage, not both",
        code: "SERVER_ERROR",
        stage: "server",
        retryable: false,
      });
    }

    const redis = this.config.redis;
    if (redis) {
      if (isRedisClient(redis)) {
        return new RedisStorage(redis, {
          maxBufferedBytes: this.maxBufferedBytes,
          logger: this.logger,
        });
      }
      const redisClient = createRedisClient(redis, this.logger);
      return new RedisStorage(redisClient, {
        keyPrefix: redis.keyPrefix,
        keyTtlSeconds: redis.keyTtlSeconds,
        closeClientOnClose: true,
        maxBufferedBytes: this.maxBufferedBytes,
        logger: this.logger,
      });
    }

    const mongo = this.config.mongo;
    if (mongo) {
      return createMongoStorage(mongo);
    }

    return new MemoryStorage();
  }

  private isOriginAllowed(req?: IncomingMessage): boolean {
    const allowed = this.config.allowedOrigins;
    if (!allowed) {
      return true;
    }

    const rawOrigin = req?.headers?.origin;
    const origin = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin;

    if (typeof allowed === "function") {
      return Boolean(allowed(origin, req));
    }

    if (allowed.length === 0) {
      return true;
    }

    return typeof origin === "string" && allowed.includes(origin);
  }

  private resolveClientKey(ws: WebSocket, req?: IncomingMessage, connId?: string): string {
    if (this.config.rateLimit?.keyGenerator) {
      return this.config.rateLimit.keyGenerator(req, ws);
    }

    const hops =
      this.config.trustedProxyHops !== undefined &&
      this.config.trustedProxyHops > 0
        ? Math.floor(this.config.trustedProxyHops)
        : this.config.trustProxy
          ? 1
          : 0;

    if (hops > 0 && req?.headers) {
      const forwarded = req.headers["x-forwarded-for"];
      const raw = Array.isArray(forwarded) ? forwarded[0] : forwarded;
      if (typeof raw === "string") {
        // Parse from right to left across trusted proxy hops to defeat
        // client-spoofed left-most X-Forwarded-For entries.
        const parts = raw
          .split(",")
          .map((part) => part.trim())
          .filter((part) => part.length > 0 && part.length <= 64);
        if (parts.length > 0) {
          const index = Math.max(0, parts.length - hops);
          const resolved = parts[index];
          if (resolved) {
            return resolved;
          }
        }
      }
    }

    const remoteAddress = req?.socket?.remoteAddress;
    if (remoteAddress) {
      return remoteAddress;
    }

    // Never share a single global "unknown" bucket across unrelated sockets!
    return connId ?? `conn-${++this.connectionCounter}`;
  }

  /**
   * Handle a new WebSocket connection.
   * Optional `preAuth` allows an HTTP upgrade middleware to inject an already
   * verified identity directly into AvesServer.
   */
  handleConnection(
    ws: WebSocket,
    req?: IncomingMessage,
    preAuth?: AuthResult,
  ): void {
    if (this.closing) {
      try {
        ws.close(1001, "Server is shutting down");
      } catch {
        // Ignore close errors
      }
      return;
    }

    if (!this.isOriginAllowed(req)) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Origin not allowed",
          "UNAUTHORIZED",
          "auth",
          false,
        ),
      );
      try {
        ws.close(1008, "Origin not allowed");
      } catch {
        // Ignore close errors
      }
      return;
    }

    if (this.maxConnections > 0 && this.connections.size >= this.maxConnections) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Server connection limit reached",
          "SERVER_ERROR",
          "server",
          true,
        ),
      );
      try {
        ws.close(1013, "Max connections reached");
      } catch {
        // Ignore close errors
      }
      return;
    }

    if (this.config.debug) {
      this.logDebug("[AvesServer] New WebSocket connection");
    }

    const connId = `conn-${++this.connectionCounter}`;
    const clientKey = this.resolveClientKey(ws, req, connId);
    const state: ConnectionState = {
      id: connId,
      ws,
      clientKey,
      joining: false,
      closed: false,
      auth: preAuth,
      authPending: null,
      authPendingQueued: 0,
      authTimer: null,
      alive: true,
    };

    this.connections.add(ws);
    this.connectionStates.set(ws, state);

    // Enforce bounded auth deadline for unauthenticated connections.
    if (
      this.config.authHandler &&
      !state.auth?.authenticated &&
      this.authTimeoutMs > 0
    ) {
      state.authTimer = setTimeout(() => {
        state.authTimer = null;
        if (!state.closed && !state.auth?.authenticated) {
          this.sendError(
            ws,
            this.createErrorPayload(
              "Authentication timeout",
              "UNAUTHORIZED",
              "auth",
              false,
            ),
          );
          try {
            ws.close(1008, "Authentication timeout");
          } catch {
            // Ignore close errors
          }
        }
      }, this.authTimeoutMs);
      unrefTimer(state.authTimer);
    }

    // If authHandler is configured and request carries a token, authenticate eagerly.
    if (this.config.authHandler && !state.auth) {
      const requestToken = extractTokenFromRequest(
        req,
        this.config.allowQueryToken ?? true,
      );
      if (requestToken) {
        state.authPending = (async () => {
          try {
            const raw = await this.config.authHandler!({
              ws,
              req,
              token: requestToken,
            });
            const authResult = normalizeAuthResult(raw);
            if (authResult.authenticated) {
              state.auth = authResult;
              this.clearAuthTimer(state);
            } else {
              this.clearAuthTimer(state);
              this.sendError(
                ws,
                this.createErrorPayload(
                  "Authentication failed",
                  "UNAUTHORIZED",
                  "auth",
                  false,
                ),
              );
              try {
                ws.close(1008, "Unauthorized");
              } catch {
                // Ignore
              }
            }
          } catch (error) {
            this.clearAuthTimer(state);
            this.logger.error("[AvesServer] Auth handler error", {
              error: redactError(error),
            });
            this.sendError(
              ws,
              this.createErrorPayload(
                "Authentication error",
                "UNAUTHORIZED",
                "auth",
                false,
              ),
            );
            try {
              ws.close(1008, "Unauthorized");
            } catch {
              // Ignore
            }
          } finally {
            state.authPending = null;
          }
        })();
      }
    }

    ws.on("pong", () => {
      state.alive = true;
    });

    ws.on("message", (data: Buffer | ArrayBuffer | Buffer[] | string) => {
      state.alive = true;
      const byteLength = getRawDataByteLength(data);

      // Message size limit (check before JSON.parse to prevent allocation spikes)
      if (byteLength > this.maxMessageSize) {
        if (!this.rateLimiter.consume(state.clientKey)) {
          this.handleRateLimitViolation(ws, state);
          return;
        }
        this.sendError(
          ws,
          new AvesError({
            message: `Message exceeds maximum size of ${this.maxMessageSize} bytes`,
            code: "MESSAGE_TOO_LARGE",
            stage: "protocol",
            retryable: false,
          }),
        );
        return;
      }

      let message: unknown;
      try {
        message = JSON.parse(rawDataToString(data));
      } catch (error) {
        if (!this.rateLimiter.consume(state.clientKey)) {
          this.handleRateLimitViolation(ws, state);
          return;
        }
        if (this.config.debug) {
          this.logger.error("[AvesServer] Failed to parse message", {
            error: redactError(error),
          });
        }
        this.sendError(
          ws,
          this.createErrorPayload(
            "Invalid message format",
            "INVALID_MESSAGE_FORMAT",
            "protocol",
            false,
          ),
        );
        return;
      }

      const isKeepalive =
        Boolean(message) &&
        typeof message === "object" &&
        ((message as Record<string, unknown>).type === "ping" ||
          (message as Record<string, unknown>).type === "pong");

      // Rate limiting: keepalive uses a dedicated bucket so signaling bursts
      // never starve heartbeat packets.
      const limiter = isKeepalive ? this.pingRateLimiter : this.rateLimiter;
      if (!limiter.consume(state.clientKey)) {
        this.handleRateLimitViolation(ws, state, limiter);
        return;
      }

      if (this.config.debug) {
        this.logDebug("[AvesServer] Received message", {
          message: redactSensitive(message),
        });
      }

      const dispatch = () => {
        if (state.closed || ws.readyState !== WebSocket.OPEN) {
          return Promise.resolve();
        }
        return this.routeMessage(state, message, req).catch((error) => {
          this.logger.error("[AvesServer] Error handling message", {
            error: redactError(error),
          });
          this.sendError(ws, this.createRouteErrorPayload(error, message));
        });
      };

      if (state.authPending) {
        if (state.authPendingQueued >= this.maxPendingMessagesPerSocket) {
          this.sendError(
            ws,
            this.createErrorPayload(
              "Too many pending messages before authentication completes",
              "RATE_LIMITED",
              "auth",
              true,
              this.extractRequestId(message),
            ),
          );
          return;
        }
        state.authPendingQueued += 1;
        void state.authPending.then(() => {
          state.authPendingQueued = Math.max(0, state.authPendingQueued - 1);
          return dispatch();
        });
      } else {
        void dispatch();
      }
    });

    ws.on("close", () => {
      state.closed = true;
      this.clearAuthTimer(state);

      if (this.config.debug) {
        this.logDebug("[AvesServer] WebSocket connection closed");
      }

      this.connections.delete(ws);
      this.connectionStates.delete(ws);

      // Reclaim per-connection rate-limit buckets immediately to avoid churn bloat.
      if (state.clientKey === state.id) {
        this.rateLimiter.clear(state.clientKey);
        this.pingRateLimiter.clear(state.clientKey);
      }

      if (this.closing) {
        return;
      }

      if (state.userId) {
        const disconnectedUserId = state.userId;
        const disconnectedRoomId = state.roomId;
        state.userId = undefined;
        state.roomId = undefined;
        this.roomManager.unbindLocalSocket(disconnectedUserId, ws);
        this.scheduleDisconnection(disconnectedUserId, disconnectedRoomId);
      }
    });

    ws.on("error", (error) => {
      this.logger.error("[AvesServer] WebSocket error", {
        error: redactError(error),
      });
    });
  }

  private clearAuthTimer(state: ConnectionState): void {
    if (state.authTimer !== null) {
      clearTimeout(state.authTimer);
      state.authTimer = null;
    }
  }

  private handleRateLimitViolation(
    ws: WebSocket,
    state: ConnectionState,
    limiter: RateLimiter = this.rateLimiter,
  ): void {
    const violations = limiter.getViolations(state.clientKey);
    // Avoid amplification: only reply on first few violations or at threshold.
    if (
      violations <= 3 ||
      (this.maxViolations > 0 && violations === this.maxViolations)
    ) {
      this.sendError(
        ws,
        new AvesError({
          message: "Rate limit exceeded",
          code: "RATE_LIMITED",
          stage: "protocol",
          retryable: true,
        }),
      );
    }
    if (this.maxViolations > 0 && violations >= this.maxViolations) {
      this.logger.warn("[AvesServer] Closing abusive rate-limited connection", {
        clientKey: state.clientKey,
        violations,
      });
      try {
        ws.close(1008, "Rate limit exceeded");
      } catch {
        // Ignore
      }
    }
  }

  /**
   * Route incoming messages to appropriate handlers.
   */
  private async routeMessage(
    state: ConnectionState,
    message: unknown,
    req?: IncomingMessage,
  ): Promise<void> {
    const ws = state.ws;

    if (!this.isValidInboundMessage(message)) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Invalid message: missing or invalid type field",
          "INVALID_MESSAGE",
          "protocol",
          false,
        ),
      );
      return;
    }

    if (message.type === "auth") {
      await this.handleAuth(state, message, req);
      return;
    }

    // Enforce authentication gate when authHandler is configured (including keepalive pings).
    if (this.config.authHandler && !state.auth?.authenticated) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Authentication required before accessing signaling operations",
          "UNAUTHORIZED",
          "auth",
          false,
          this.extractRequestId(message),
        ),
      );
      return;
    }

    if (message.type === "ping") {
      this.sendMessage(ws, {
        type: "pong",
        timestamp:
          typeof message.timestamp === "number" ? message.timestamp : Date.now(),
      });
      return;
    }

    if (message.type === "pong") {
      state.alive = true;
      return;
    }

    switch (message.type) {
      case "create-room":
        await this.handleCreateRoom(state, message);
        break;

      case "join-room":
        await this.handleJoinRoom(state, message);
        break;

      case "leave-room":
        await this.handleLeaveRoom(state, message);
        break;

      case "offer":
        await this.handleOffer(state, message);
        break;

      case "answer":
        await this.handleAnswer(state, message);
        break;

      case "ice-candidate":
        await this.handleIceCandidate(state, message);
        break;

      default: {
        const exhaustiveCheck: never = message;
        if (this.config.debug) {
          this.logger.warn("[AvesServer] Unknown message type", {
            type: (exhaustiveCheck as { type: string }).type,
          });
        }
        this.sendError(
          ws,
          this.createErrorPayload(
            `Unknown message type: ${(message as { type: string }).type}`,
            "INVALID_MESSAGE",
            "protocol",
            false,
          ),
        );
      }
    }
  }

  private async handleAuth(
    state: ConnectionState,
    message: Extract<InboundSignalingMessage, { type: "auth" }>,
    req?: IncomingMessage,
  ): Promise<void> {
    const ws = state.ws;
    if (!this.config.authHandler) {
      state.auth = { authenticated: true };
      this.sendMessage(ws, {
        type: "auth-ok",
        requestId: message.requestId,
      });
      return;
    }

    try {
      const raw = await this.config.authHandler({
        ws,
        req,
        token: message.token,
      });
      const authResult = normalizeAuthResult(raw);

      if (!authResult.authenticated) {
        this.sendError(
          ws,
          this.createErrorPayload(
            "Authentication failed",
            "UNAUTHORIZED",
            "auth",
            false,
            message.requestId,
          ),
        );
        return;
      }

      state.auth = authResult;
      this.clearAuthTimer(state);
      this.sendMessage(ws, {
        type: "auth-ok",
        userId: authResult.userId,
        userName: authResult.userName,
        requestId: message.requestId,
      });
    } catch (error) {
      this.logger.error("[AvesServer] Authentication handler threw", {
        error: redactError(error),
      });
      this.sendError(
        ws,
        this.createErrorPayload(
          "Authentication failed",
          "UNAUTHORIZED",
          "auth",
          false,
          message.requestId,
        ),
      );
    }
  }

  private isValidInboundMessage(
    message: unknown,
  ): message is InboundSignalingMessage {
    if (!message || typeof message !== "object") {
      return false;
    }
    const msg = message as Record<string, unknown>;
    return (
      typeof msg.type === "string" &&
      [
        "auth",
        "ping",
        "pong",
        "create-room",
        "join-room",
        "leave-room",
        "offer",
        "answer",
        "ice-candidate",
      ].includes(msg.type)
    );
  }

  private async handleCreateRoom(
    state: ConnectionState,
    message: Extract<InboundSignalingMessage, { type: "create-room" }>,
  ): Promise<void> {
    const ws = state.ws;
    const requestId = this.extractRequestId(message);

    if (
      message.options !== undefined &&
      (typeof message.options !== "object" ||
        message.options === null ||
        Array.isArray(message.options))
    ) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Invalid create-room options",
          "INVALID_MESSAGE",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    if (this.config.authorizeRoomAction) {
      const allowed = await this.config.authorizeRoomAction({
        action: "create",
        userId: state.auth?.userId ?? state.userId,
        userName: state.auth?.userName,
        auth: state.auth,
      });
      if (!allowed) {
        this.sendError(
          ws,
          this.createErrorPayload(
            "Not authorized to create rooms",
            "UNAUTHORIZED",
            "auth",
            false,
            requestId,
          ),
        );
        return;
      }
    }

    if (this.maxRooms > 0) {
      const currentCount = await this.roomManager.getRoomCount();
      if (currentCount + this.pendingRoomCreations >= this.maxRooms) {
        this.sendError(
          ws,
          this.createErrorPayload(
            `Maximum number of rooms (${this.maxRooms}) reached`,
            "MAX_ROOMS_REACHED",
            "room",
            true,
            requestId,
          ),
        );
        return;
      }
    }

    const options = message.options;
    this.pendingRoomCreations += 1;
    let roomId: string;
    try {
      roomId = await this.roomManager.createRoom(options);
    } finally {
      this.pendingRoomCreations = Math.max(0, this.pendingRoomCreations - 1);
    }

    if (state.closed || ws.readyState !== WebSocket.OPEN) {
      return;
    }

    const response: OutboundSignalingMessage = {
      type: "room-created",
      roomId,
      requestId,
    };

    this.sendMessage(ws, response);

    if (this.config.debug) {
      this.logDebug("[AvesServer] Room created", {
        roomId,
        options: redactSensitive(options),
      });
    }
  }

  private async handleJoinRoom(
    state: ConnectionState,
    message: Extract<InboundSignalingMessage, { type: "join-room" }>,
  ): Promise<void> {
    const ws = state.ws;
    const requestId = this.extractRequestId(message);
    const { roomId, password, reconnectToken } = message;
    const userName = state.auth?.userName ?? message.userName;
    let userId: unknown = state.auth?.userId ?? message.userId;

    if (state.userId || state.joining) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Connection already joined to a room; leave first",
          "ALREADY_JOINED",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    if (
      roomId === undefined ||
      roomId === null ||
      roomId === "" ||
      userName === undefined ||
      userName === null ||
      userName === ""
    ) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Missing required fields: roomId, userName",
          "JOIN_ROOM_MISSING_FIELDS",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    if (!isSafeIdentifier(roomId)) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Invalid roomId format",
          "INVALID_MESSAGE",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    if (!isSafeUserName(userName)) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Invalid userName format",
          "INVALID_MESSAGE",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    if (
      password !== undefined &&
      (typeof password !== "string" || password.length > MAX_PASSWORD_LENGTH)
    ) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Invalid password format",
          "INVALID_PASSWORD",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    if (
      reconnectToken !== undefined &&
      (typeof reconnectToken !== "string" || reconnectToken.length > 256)
    ) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Invalid reconnectToken format",
          "INVALID_RECONNECT_TOKEN",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    const normalizedRoomId = roomId.trim();
    const normalizedUserName = userName.trim();
    let normalizedUserId: string;

    if (userId === undefined || userId === null || userId === "") {
      normalizedUserId = this.generateUserId();
    } else if (!isSafeIdentifier(userId)) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Invalid userId",
          "ROOM_JOIN_FAILED",
          "room",
          false,
          requestId,
        ),
      );
      return;
    } else {
      normalizedUserId = userId.trim();
    }

    state.joining = true;
    try {
      if (this.config.authorizeRoomAction) {
        const allowed = await this.config.authorizeRoomAction({
          action: "join",
          roomId: normalizedRoomId,
          userId: normalizedUserId,
          userName: normalizedUserName,
          auth: state.auth,
        });
        if (!allowed) {
          this.sendError(
            ws,
            this.createErrorPayload(
              `Not authorized to join room ${normalizedRoomId}`,
              "UNAUTHORIZED",
              "auth",
              false,
              requestId,
            ),
          );
          return;
        }
      }

      if (state.closed || ws.readyState !== WebSocket.OPEN) {
        return;
      }

      const roomExists = await this.roomManager.roomExists(normalizedRoomId);
      if (!roomExists) {
        this.sendError(
          ws,
          this.createErrorPayload(
            `Room ${normalizedRoomId} does not exist`,
            "ROOM_NOT_FOUND",
            "room",
            false,
            requestId,
          ),
        );
        return;
      }

      const trustedAuthMatch = Boolean(
        state.auth?.authenticated && state.auth.userId === normalizedUserId,
      );
      const pendingDisconnect = this.pendingDisconnects.get(normalizedUserId);
      const isLocalPendingReconnect =
        pendingDisconnect?.roomId === normalizedRoomId;

      // Support cross-instance reconnect when user is still bound to this room
      // in shared storage (e.g. Redis) and proves ownership via trusted auth or reconnectToken.
      let isCrossInstanceReconnect = false;
      if (!isLocalPendingReconnect && (trustedAuthMatch || reconnectToken)) {
        const existingBoundRoom =
          await this.roomManager.getRoomIdByUserId(normalizedUserId);
        isCrossInstanceReconnect = existingBoundRoom === normalizedRoomId;
      }

      if (isLocalPendingReconnect || isCrossInstanceReconnect) {
        const restoreOutcome =
          await this.roomManager.reconnectParticipantDetailed(
            normalizedRoomId,
            normalizedUserId,
            normalizedUserName,
            ws,
            password,
            {
              skipPasswordCheck: trustedAuthMatch,
              reconnectToken,
            },
          );

        if (!restoreOutcome.ok) {
          this.sendError(
            ws,
            this.createErrorPayload(
              restoreOutcome.message,
              restoreOutcome.code,
              "room",
              restoreOutcome.code === "RATE_LIMITED",
              requestId,
            ),
          );
          return;
        }

        // Guard against socket closing while async restore/scrypt was in flight.
        if (
          state.closed ||
          ws.readyState !== WebSocket.OPEN ||
          !this.connections.has(ws)
        ) {
          this.roomManager.unbindLocalSocket(normalizedUserId, ws);
          await this.roomManager.leaveRoom(normalizedRoomId, normalizedUserId);
          await this.roomManager.broadcastToRoom(normalizedRoomId, {
            type: "user-left",
            userId: normalizedUserId,
          });
          return;
        }

        this.cancelPendingDisconnect(normalizedUserId);
        state.userId = normalizedUserId;
        state.roomId = normalizedRoomId;

        this.sendMessage(ws, {
          type: "room-joined",
          participants: restoreOutcome.participants,
          userId: normalizedUserId,
          reconnectToken: restoreOutcome.reconnectToken,
          requestId,
        });

        if (this.config.debug) {
          this.logDebug("[AvesServer] User restored room session", {
            userId: normalizedUserId,
            roomId: normalizedRoomId,
          });
        }
        return;
      }

      const joinOutcome = await this.roomManager.joinRoomDetailed(
        normalizedRoomId,
        normalizedUserId,
        normalizedUserName,
        ws,
        password,
      );

      if (!joinOutcome.ok) {
        this.sendError(
          ws,
          this.createErrorPayload(
            joinOutcome.message,
            joinOutcome.code,
            "room",
            joinOutcome.code === "RATE_LIMITED",
            requestId,
          ),
        );
        return;
      }

      // Guard against socket closing during async join/scrypt to prevent permanent zombie members.
      if (
        state.closed ||
        ws.readyState !== WebSocket.OPEN ||
        !this.connections.has(ws)
      ) {
        this.roomManager.unbindLocalSocket(normalizedUserId, ws);
        await this.roomManager.leaveRoom(normalizedRoomId, normalizedUserId);
        return;
      }

      state.userId = normalizedUserId;
      state.roomId = normalizedRoomId;

      const joinedResponse: OutboundSignalingMessage = {
        type: "room-joined",
        participants: joinOutcome.participants,
        userId: normalizedUserId,
        reconnectToken: joinOutcome.reconnectToken,
        requestId,
      };
      this.sendMessage(ws, joinedResponse);

      const userJoinedMessage: OutboundSignalingMessage = {
        type: "user-joined",
        user: { id: normalizedUserId, name: normalizedUserName },
      };
      await this.roomManager.broadcastToRoom(
        normalizedRoomId,
        userJoinedMessage,
        normalizedUserId,
      );

      if (this.config.debug) {
        this.logDebug("[AvesServer] User joined room", {
          userId: normalizedUserId,
          roomId: normalizedRoomId,
        });
      }
    } finally {
      state.joining = false;
    }
  }

  private generateUserId(): string {
    return crypto.randomBytes(16).toString("hex");
  }

  private async handleLeaveRoom(
    state: ConnectionState,
    message: Extract<InboundSignalingMessage, { type: "leave-room" }>,
  ): Promise<void> {
    const ws = state.ws;
    const requestId = this.extractRequestId(message);
    const { userId } = message;

    if (typeof userId !== "string" || userId.trim().length === 0) {
      this.logger.warn("[AvesServer] Leave room message missing userId");
      this.sendError(
        ws,
        this.createErrorPayload(
          "Leave denied: missing or invalid userId",
          "INVALID_MESSAGE",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    if (!state.userId) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Leave denied: user is not joined to a room",
          "LEAVE_NOT_JOINED",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    if (userId !== state.userId) {
      this.sendError(
        ws,
        this.createErrorPayload(
          "Leave denied: userId does not match the authenticated connection",
          "LEAVE_USER_MISMATCH",
          "room",
          false,
          requestId,
        ),
      );
      return;
    }

    const roomId =
      state.roomId ?? (await this.roomManager.getRoomIdByUserId(userId));

    if (this.config.authorizeRoomAction) {
      const allowed = await this.config.authorizeRoomAction({
        action: "leave",
        roomId: roomId ?? undefined,
        userId,
        userName: state.auth?.userName,
        auth: state.auth,
      });
      if (!allowed) {
        this.sendError(
          ws,
          this.createErrorPayload(
            "Not authorized to leave room",
            "UNAUTHORIZED",
            "auth",
            false,
            requestId,
          ),
        );
        return;
      }
    }

    state.userId = undefined;
    state.roomId = undefined;
    this.cancelPendingDisconnect(userId);
    this.roomManager.unbindLocalSocket(userId, ws);
    await this.finalizeDisconnection(userId, roomId ?? undefined);

    // Always reply with room-left so pending client requests never hang until timeout.
    this.sendMessage(ws, {
      type: "room-left",
      roomId: roomId ?? "",
      userId,
      requestId,
    });
  }

  private scheduleDisconnection(userId: string, knownRoomId?: string): void {
    if (this.closing) {
      return;
    }

    if (knownRoomId) {
      this.registerPendingDisconnect(userId, knownRoomId);
      return;
    }

    void this.roomManager
      .getRoomIdByUserId(userId)
      .then((roomId) => {
        if (!roomId || this.closing) {
          return;
        }
        this.registerPendingDisconnect(userId, roomId);
      })
      .catch((error) => {
        this.logger.warn("[AvesServer] Failed to resolve room on disconnect", {
          userId,
          error: redactSensitive(errorMessage(error)),
        });
      });
  }

  private registerPendingDisconnect(userId: string, roomId: string): void {
    if ((this.config.reconnectGraceMs ?? 0) <= 0) {
      void this.finalizeDisconnection(userId, roomId);
      return;
    }

    this.cancelPendingDisconnect(userId);

    const timer = setTimeout(() => {
      void this.finalizePendingDisconnect(userId, roomId);
    }, this.config.reconnectGraceMs);
    unrefTimer(timer);
    this.pendingDisconnects.set(userId, { roomId, timer });

    if (this.config.debug) {
      this.logDebug("[AvesServer] User disconnect pending grace", {
        userId,
        roomId,
        reconnectGraceMs: this.config.reconnectGraceMs,
      });
    }
  }

  private async finalizePendingDisconnect(
    userId: string,
    roomId: string,
  ): Promise<void> {
    if (this.closing) {
      return;
    }

    const pending = this.pendingDisconnects.get(userId);
    if (!pending || pending.roomId !== roomId) {
      return;
    }

    this.pendingDisconnects.delete(userId);

    // Multi-instance guard: if user reconnected to another server instance during
    // the grace window, do NOT evict their active session.
    const ownedHere = await this.roomManager.isParticipantOwnedByThisInstance(
      roomId,
      userId,
    );
    if (!ownedHere) {
      this.roomManager.unbindLocalSocket(userId);
      if (this.config.debug) {
        this.logDebug(
          "[AvesServer] Skipping pending disconnect; participant migrated to another instance",
          { userId, roomId },
        );
      }
      return;
    }

    await this.finalizeDisconnection(userId, roomId);
  }

  private cancelPendingDisconnect(userId: string): void {
    const pending = this.pendingDisconnects.get(userId);
    if (!pending) {
      return;
    }

    clearTimeout(pending.timer);
    this.pendingDisconnects.delete(userId);
  }

  private async finalizeDisconnection(
    userId: string,
    knownRoomId?: string,
  ): Promise<void> {
    const roomId =
      knownRoomId ?? (await this.roomManager.getRoomIdByUserId(userId));

    if (!roomId) {
      return;
    }

    await this.roomManager.leaveRoom(roomId, userId);

    const userLeftMessage: OutboundSignalingMessage = {
      type: "user-left",
      userId,
    };
    await this.roomManager.broadcastToRoom(roomId, userLeftMessage);

    if (this.config.debug) {
      this.logDebug("[AvesServer] User left room", { userId, roomId });
    }
  }

  private async handleOffer(
    state: ConnectionState,
    message: Extract<InboundSignalingMessage, { type: "offer" }>,
  ): Promise<void> {
    const targetRoomId = await this.authorizeSignalingMessage(
      state,
      message.fromId,
      message.targetId,
      "offer",
    );
    if (!targetRoomId) {
      return;
    }

    if (!this.signalingHandler.validateSignalingMessage(message)) {
      this.sendError(
        state.ws,
        this.createErrorPayload(
          "Rejected offer: invalid signaling payload",
          "INVALID_MESSAGE",
          "signaling",
          false,
        ),
      );
      return;
    }

    await this.signalingHandler.handleOffer(
      message.fromId,
      message.targetId,
      message.offer,
      targetRoomId,
    );
  }

  private async handleAnswer(
    state: ConnectionState,
    message: Extract<InboundSignalingMessage, { type: "answer" }>,
  ): Promise<void> {
    const targetRoomId = await this.authorizeSignalingMessage(
      state,
      message.fromId,
      message.targetId,
      "answer",
    );
    if (!targetRoomId) {
      return;
    }

    if (!this.signalingHandler.validateSignalingMessage(message)) {
      this.sendError(
        state.ws,
        this.createErrorPayload(
          "Rejected answer: invalid signaling payload",
          "INVALID_MESSAGE",
          "signaling",
          false,
        ),
      );
      return;
    }

    await this.signalingHandler.handleAnswer(
      message.fromId,
      message.targetId,
      message.answer,
      targetRoomId,
    );
  }

  private async handleIceCandidate(
    state: ConnectionState,
    message: Extract<InboundSignalingMessage, { type: "ice-candidate" }>,
  ): Promise<void> {
    const targetRoomId = await this.authorizeSignalingMessage(
      state,
      message.fromId,
      message.targetId,
      "ice-candidate",
    );
    if (!targetRoomId) {
      return;
    }

    if (!this.signalingHandler.validateSignalingMessage(message)) {
      this.sendError(
        state.ws,
        this.createErrorPayload(
          "Rejected ice-candidate: invalid signaling payload",
          "INVALID_MESSAGE",
          "signaling",
          false,
        ),
      );
      return;
    }

    await this.signalingHandler.handleIceCandidate(
      message.fromId,
      message.targetId,
      message.candidate,
      targetRoomId,
    );
  }

  private async authorizeSignalingMessage(
    state: ConnectionState,
    fromId: unknown,
    targetId: unknown,
    messageType: "offer" | "answer" | "ice-candidate",
  ): Promise<string | null> {
    const ws = state.ws;
    const authenticatedUserId = state.userId;

    if (!authenticatedUserId) {
      this.sendError(
        ws,
        this.createErrorPayload(
          `Rejected ${messageType}: user is not joined to a room`,
          "SIGNALING_NOT_AUTHENTICATED",
          "signaling",
          false,
        ),
      );
      return null;
    }

    if (typeof fromId !== "string" || fromId.trim().length === 0) {
      this.sendError(
        ws,
        this.createErrorPayload(
          `Rejected ${messageType}: missing fromId`,
          "INVALID_MESSAGE",
          "signaling",
          false,
        ),
      );
      return null;
    }

    if (typeof targetId !== "string" || targetId.trim().length === 0) {
      this.sendError(
        ws,
        this.createErrorPayload(
          `Rejected ${messageType}: missing targetId`,
          "INVALID_MESSAGE",
          "signaling",
          false,
        ),
      );
      return null;
    }

    if (fromId !== authenticatedUserId) {
      this.sendError(
        ws,
        this.createErrorPayload(
          `Rejected ${messageType}: fromId does not match the authenticated user`,
          "SIGNALING_FORBIDDEN",
          "signaling",
          false,
        ),
      );
      return null;
    }

    const senderRoomId =
      state.roomId ?? (await this.roomManager.getRoomIdByUserId(authenticatedUserId));
    if (!senderRoomId) {
      this.sendError(
        ws,
        this.createErrorPayload(
          `Rejected ${messageType}: sender is not in a room`,
          "SIGNALING_NOT_AUTHENTICATED",
          "signaling",
          false,
        ),
      );
      return null;
    }

    const targetRoomId = await this.roomManager.getRoomIdByUserId(targetId);
    if (!targetRoomId) {
      this.sendError(
        ws,
        this.createErrorPayload(
          `Rejected ${messageType}: target user is not in a room`,
          "SIGNALING_TARGET_NOT_FOUND",
          "signaling",
          true,
        ),
      );
      return null;
    }

    if (senderRoomId !== targetRoomId) {
      this.sendError(
        ws,
        this.createErrorPayload(
          `Rejected ${messageType}: peers must belong to the same room`,
          "SIGNALING_TARGET_ROOM_MISMATCH",
          "signaling",
          false,
        ),
      );
      return null;
    }

    return targetRoomId;
  }

  async getRoomInfo(roomId: string): Promise<RoomInfo | null> {
    return await this.roomManager.getRoomInfo(roomId);
  }

  async getParticipantCount(roomId: string): Promise<number> {
    const roomInfo = await this.roomManager.getRoomInfo(roomId);
    return roomInfo ? roomInfo.participantCount : 0;
  }

  async getAllRooms(): Promise<RoomInfo[]> {
    return await this.roomManager.getAllRooms();
  }

  getStorage(): IDataStorage {
    return this.storage;
  }

  /**
   * Lightweight O(1) server health summary (avoids full room table scans).
   */
  async getHealth(): Promise<HealthStatus> {
    const roomCount = await this.roomManager.getRoomCount();
    return {
      connections: this.connections.size,
      rooms: roomCount,
      storage: this.getStorageType(),
      roomTimeout: this.config.roomTimeout ?? 0,
      uptime: Date.now() - this.startTime,
    };
  }

  getStorageType(): HealthStatus["storage"] {
    return this.config.redis
      ? "redis"
      : this.config.mongo
        ? "mongodb"
        : "memory";
  }

  async getMetrics(): Promise<ServerMetrics> {
    const rooms = await this.roomManager.getAllRooms();
    const participants = rooms.reduce(
      (count, room) => count + room.participantCount,
      0,
    );

    return {
      connections: this.connections.size,
      rooms: rooms.length,
      participants,
      pendingDisconnects: this.pendingDisconnects.size,
      storage: this.getStorageType(),
      roomTimeout: this.config.roomTimeout ?? 0,
      uptime: Date.now() - this.startTime,
      rateLimitBuckets: this.rateLimiter.getBucketCount(),
      reconnectGraceMs: this.config.reconnectGraceMs ?? 0,
      maxMessageSize: this.maxMessageSize,
    };
  }

  /**
   * Gracefully shut down the server: clean up participants owned by this
   * instance in shared storage, notify remote peers, close sockets and storage.
   */
  async close(): Promise<void> {
    this.closing = true;

    if (this.cleanupTimer !== null) {
      clearInterval(this.cleanupTimer);
      this.cleanupTimer = null;
    }

    if (this.heartbeatTimer !== null) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }

    const entriesToClean = new Map<string, string | undefined>();
    this.pendingDisconnects.forEach((pending, userId) => {
      clearTimeout(pending.timer);
      entriesToClean.set(userId, pending.roomId);
    });
    this.pendingDisconnects.clear();

    this.connectionStates.forEach((state) => {
      state.closed = true;
      this.clearAuthTimer(state);
      if (state.userId) {
        entriesToClean.set(state.userId, state.roomId);
      }
    });

    if (this.config.debug) {
      this.logDebug("[AvesServer] Closing server");
    }

    for (const ws of this.connections) {
      try {
        ws.close();
      } catch {
        // Connection may already be closing/closed — ignore.
      }
    }
    this.connections.clear();
    this.connectionStates.clear();

    // Clean up participants in bounded parallel batches, verifying instance
    // ownership so rolling restarts never evict users already migrated elsewhere.
    const cleanupList = Array.from(entriesToClean.entries());
    for (let i = 0; i < cleanupList.length; i += CLOSE_CLEANUP_CONCURRENCY) {
      const batch = cleanupList.slice(i, i + CLOSE_CLEANUP_CONCURRENCY);
      await Promise.all(
        batch.map(async ([userId, knownRoomId]) => {
          try {
            const roomId =
              knownRoomId ?? (await this.roomManager.getRoomIdByUserId(userId));
            if (!roomId) return;
            const ownedHere =
              await this.roomManager.isParticipantOwnedByThisInstance(
                roomId,
                userId,
              );
            if (!ownedHere) {
              this.roomManager.unbindLocalSocket(userId);
              return;
            }
            await this.finalizeDisconnection(userId, roomId);
          } catch (error) {
            this.logger.warn("[AvesServer] Failed to clean up participant on close", {
              userId,
              error: redactSensitive(errorMessage(error)),
            });
          }
        }),
      );
    }

    try {
      await this.storage.close?.();
    } catch (error) {
      this.logger.error("[AvesServer] Failed to close storage", {
        error: redactError(error),
      });
    }

    if (this.config.debug) {
      this.logDebug("[AvesServer] Server closed");
    }
  }

  private sendMessage(ws: WebSocket, message: OutboundSignalingMessage): void {
    if (ws.readyState !== WebSocket.OPEN) {
      return;
    }

    if (
      this.maxBufferedBytes > 0 &&
      typeof ws.bufferedAmount === "number" &&
      ws.bufferedAmount > this.maxBufferedBytes
    ) {
      this.logger.warn(
        "[AvesServer] Terminating slow consumer exceeding outbound buffer limit",
        { bufferedAmount: ws.bufferedAmount, limit: this.maxBufferedBytes },
      );
      try {
        if (typeof ws.terminate === "function") {
          ws.terminate();
        } else {
          ws.close(1008, "Slow consumer");
        }
      } catch {
        // Ignore close errors
      }
      return;
    }

    try {
      ws.send(JSON.stringify(message));
    } catch (error) {
      this.logger.error("[AvesServer] Failed to send message", {
        error: redactSensitive(errorMessage(error)),
      });
    }
  }

  private createErrorPayload(
    message: string,
    code: SignalingErrorCode,
    stage: SignalingErrorStage,
    retryable: boolean,
    requestId?: string,
  ): SignalingErrorPayload {
    return {
      message,
      code,
      stage,
      retryable,
      requestId,
    };
  }

  private sendError(
    ws: WebSocket,
    error: SignalingErrorPayload | AvesError,
  ): void {
    const payload: SignalingErrorPayload =
      error instanceof AvesError
        ? {
            message: error.message,
            code: error.code as SignalingErrorCode,
            stage: error.stage,
            retryable: error.retryable,
            requestId: error.requestId,
          }
        : error;

    const message: OutboundSignalingMessage = {
      type: "error",
      ...payload,
    };
    this.sendMessage(ws, message);
  }

  private createRouteErrorPayload(
    error: unknown,
    message: unknown,
  ): SignalingErrorPayload {
    const requestId = this.extractRequestId(message);

    if (error instanceof AvesError) {
      return {
        message: error.message,
        code: error.code as SignalingErrorCode,
        stage: error.stage,
        retryable: error.retryable,
        requestId: error.requestId ?? requestId,
      };
    }

    // Never leak raw internal/driver error messages to untrusted clients.
    return this.createErrorPayload(
      "Internal server error",
      "SERVER_ERROR",
      "server",
      true,
      requestId,
    );
  }

  private extractRequestId(message: unknown): string | undefined {
    if (!message || typeof message !== "object") {
      return undefined;
    }

    const requestId = (message as Record<string, unknown>).requestId;
    if (
      typeof requestId === "string" &&
      requestId.length > 0 &&
      requestId.length <= MAX_REQUEST_ID_LENGTH
    ) {
      return requestId;
    }
    return undefined;
  }

  private startHeartbeat(): void {
    const intervalMs = this.config.heartbeatIntervalMs ?? 0;
    if (intervalMs <= 0) {
      return;
    }

    this.heartbeatTimer = setInterval(() => {
      this.connectionStates.forEach((state, ws) => {
        if (!state.alive) {
          this.logger.warn("[AvesServer] Terminating unresponsive connection", {
            connectionId: state.id,
            userId: state.userId,
          });
          try {
            if (typeof ws.terminate === "function") {
              ws.terminate();
            } else {
              ws.close(1001, "Heartbeat timeout");
            }
          } catch {
            // Ignore close errors
          }
          return;
        }

        state.alive = false;
        try {
          if (typeof ws.ping === "function") {
            ws.ping();
          } else {
            this.sendMessage(ws, { type: "ping", timestamp: Date.now() });
          }
        } catch {
          // Ignore ping errors
        }
      });
    }, intervalMs);
    unrefTimer(this.heartbeatTimer);
  }

  private startPeriodicCleanup(): void {
    this.cleanupTimer = setInterval(async () => {
      if (this.cleanupInProgress || this.closing) {
        return;
      }
      this.cleanupInProgress = true;
      try {
        this.rateLimiter.prune();
        this.pingRateLimiter.prune();

        // Keep long-lived active sessions alive in TTL-backed stores (e.g. Redis).
        for (const state of this.connectionStates.values()) {
          if (state.roomId && state.userId) {
            await this.roomManager
              .refreshTtl(state.roomId, state.userId)
              .catch(() => {});
          }
        }

        if (!this.config.roomTimeout || this.config.roomTimeout <= 0) {
          return;
        }

        const rooms = await this.roomManager.getAllRooms();
        for (const room of rooms) {
          if (room.participantCount === 0) {
            const idleSince = room.lastEmptyAt ?? room.createdAt;
            const age = Date.now() - idleSince;
            if (age > this.config.roomTimeout) {
              const deleted = await this.roomManager.deleteRoomIfEmpty(
                room.id,
                this.config.roomTimeout,
              );
              if (deleted && this.config.debug) {
                this.logDebug("[AvesServer] Cleaned up empty room", {
                  roomId: room.id,
                  idleMs: age,
                });
              }
            }
          }
        }
      } catch (error) {
        if (this.config.debug) {
          this.logger.warn("[AvesServer] Room cleanup failed", {
            error: redactSensitive(errorMessage(error)),
          });
        }
      } finally {
        this.cleanupInProgress = false;
      }
    }, 60_000);
    unrefTimer(this.cleanupTimer);
  }

  private logDebug(
    message: string,
    context?: Record<string, unknown>,
  ): void {
    if (this.config.debug) {
      this.logger.debug(message, context);
    }
  }
}

type RedisConstructor = new (options: RedisConfig) => RedisClientLike;
type RedisModule =
  | RedisConstructor
  | {
      Redis?: RedisConstructor;
      default?: RedisConstructor;
    };
type MongoClientConstructor = new (
  uri: string,
  options?: Record<string, unknown>,
) => MongoClientLike;
type MongoModule = {
  MongoClient?: MongoClientConstructor;
  default?: {
    MongoClient?: MongoClientConstructor;
  };
};

/**
 * Load an optional peer dependency safely in both CJS and native Node ESM.
 */
function loadOptionalModule<T>(moduleName: string): T {
  if (typeof require === "function") {
    return require(moduleName) as T;
  }

  const esmRequire = createRequire(path.join(process.cwd(), "package.json"));
  return esmRequire(moduleName) as T;
}

function isRedisClient(
  value: RedisClientLike | RedisConfig | undefined,
): value is RedisClientLike {
  if (!value) {
    return false;
  }
  const candidate = value as Partial<RedisClientLike>;
  return (
    typeof candidate.duplicate === "function" &&
    typeof candidate.hgetall === "function" &&
    typeof candidate.hset === "function"
  );
}

function createRedisClient(
  redisConfig: RedisConfig,
  logger?: NormalizedAvesLogger,
): RedisClientLike {
  const RedisClient = loadRedisConstructor();
  const client = new RedisClient({
    host: redisConfig.host || "localhost",
    port: redisConfig.port || 6379,
    password: redisConfig.password,
    db: redisConfig.db || 0,
    connectTimeout: redisConfig.connectTimeout ?? 5000,
    maxRetriesPerRequest: redisConfig.maxRetriesPerRequest ?? 3,
  });

  // Attach an error handler so ioredis connection errors never crash the host process.
  const eventEmitter = client as unknown as {
    on?: (event: string, listener: (error: unknown) => void) => void;
  };
  eventEmitter.on?.("error", (error) => {
    logger?.error("[AvesServer] Redis client error", {
      error: redactSensitive(errorMessage(error)),
    });
  });

  return client;
}

function loadRedisConstructor(): RedisConstructor {
  try {
    const redisModule = loadOptionalModule<RedisModule>("ioredis");

    if (typeof redisModule === "function") {
      return redisModule;
    }

    const RedisClient = redisModule.Redis ?? redisModule.default;
    if (RedisClient) {
      return RedisClient;
    }
  } catch (error) {
    throw new AvesError({
      message: "Redis storage requires the optional ioredis dependency",
      code: "SERVER_ERROR",
      stage: "server",
      retryable: false,
      cause: error,
    });
  }

  throw new AvesError({
    message: "Unable to load Redis constructor from ioredis",
    code: "SERVER_ERROR",
    stage: "server",
    retryable: false,
  });
}

function createMongoStorage(mongoConfig: MongoConfig): MongoStorage {
  const collectionPrefix = mongoConfig.collectionPrefix ?? "aves";

  if (mongoConfig.db) {
    return new MongoStorage(mongoConfig.db, {
      collectionPrefix,
      client: mongoConfig.client,
      closeClientOnClose: mongoConfig.closeClientOnClose ?? false,
    });
  }

  if (mongoConfig.client) {
    const ready = mongoConfig.client.connect();
    const db = mongoConfig.client.db(mongoConfig.dbName ?? "aves");
    return new MongoStorage(db, {
      collectionPrefix,
      client: mongoConfig.client,
      closeClientOnClose: mongoConfig.closeClientOnClose ?? false,
      ready,
    });
  }

  if (mongoConfig.uri) {
    const MongoClientCtor = loadMongoClientConstructor();
    const client = new MongoClientCtor(mongoConfig.uri, {
      serverSelectionTimeoutMS: mongoConfig.serverSelectionTimeoutMS ?? 5000,
      socketTimeoutMS: mongoConfig.socketTimeoutMS ?? 15000,
      maxPoolSize: mongoConfig.maxPoolSize ?? 50,
    });
    const ready = client.connect();
    const db = client.db(mongoConfig.dbName ?? "aves");

    return new MongoStorage(db, {
      collectionPrefix,
      client,
      closeClientOnClose: true,
      ready,
    });
  }

  throw new AvesError({
    message: "MongoDB storage requires mongo.uri, mongo.client, or mongo.db",
    code: "SERVER_ERROR",
    stage: "server",
    retryable: false,
  });
}

function loadMongoClientConstructor(): MongoClientConstructor {
  try {
    const mongoModule = loadOptionalModule<MongoModule>("mongodb");
    const MongoClientCtor =
      mongoModule.MongoClient ?? mongoModule.default?.MongoClient;

    if (MongoClientCtor) {
      return MongoClientCtor;
    }
  } catch (error) {
    throw new AvesError({
      message: "MongoDB storage requires the optional mongodb dependency",
      code: "SERVER_ERROR",
      stage: "server",
      retryable: false,
      cause: error,
    });
  }

  throw new AvesError({
    message: "Unable to load MongoClient constructor from mongodb",
    code: "SERVER_ERROR",
    stage: "server",
    retryable: false,
  });
}
