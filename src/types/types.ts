// Shared types for aves-node
import type { IncomingMessage } from "http";
import { WebSocket } from "ws";

export interface Participant {
  id: string;
  name: string;
}

export type SignalingErrorCode =
  | "INVALID_MESSAGE_FORMAT"
  | "INVALID_MESSAGE"
  | "MESSAGE_TOO_LARGE"
  | "RATE_LIMITED"
  | "UNAUTHORIZED"
  | "MAX_ROOMS_REACHED"
  | "ROOM_NOT_FOUND"
  | "ROOM_FULL"
  | "INVALID_PASSWORD"
  | "INVALID_RECONNECT_TOKEN"
  | "ROOM_CREATE_FAILED"
  | "ROOM_JOIN_FAILED"
  | "JOIN_ROOM_MISSING_FIELDS"
  | "ALREADY_JOINED"
  | "LEAVE_NOT_JOINED"
  | "LEAVE_USER_MISMATCH"
  | "SIGNALING_NOT_AUTHENTICATED"
  | "SIGNALING_FORBIDDEN"
  | "SIGNALING_TARGET_NOT_FOUND"
  | "SIGNALING_TARGET_ROOM_MISMATCH"
  | "SERVER_ERROR"
  | (string & {});

export type SignalingErrorStage =
  | "protocol"
  | "auth"
  | "room"
  | "signaling"
  | "transport"
  | "server"
  | (string & {});

export interface SignalingErrorPayload {
  message: string;
  code: SignalingErrorCode;
  stage: SignalingErrorStage;
  retryable: boolean;
  requestId?: string;
}

export interface AuthContext {
  ws: WebSocket;
  req?: IncomingMessage;
  token?: string;
}

export interface AuthResult {
  authenticated: boolean;
  userId?: string;
  userName?: string;
  metadata?: Record<string, unknown>;
}

export interface RoomActionContext {
  action: "create" | "join" | "leave";
  roomId?: string;
  userId?: string;
  userName?: string;
  auth?: AuthResult;
}

export interface RedisConfig {
  host?: string;
  port?: number;
  password?: string;
  db?: number;
  keyPrefix?: string;
  /** Key expiration TTL in seconds for crash resilience. Default 3600. 0 disables TTL. */
  keyTtlSeconds?: number;
  /** Connection timeout in ms for internally created Redis clients. Default 5000. */
  connectTimeout?: number;
  /** Max retries per command for internally created Redis clients. Default 3. */
  maxRetriesPerRequest?: number;
}

export type RedisMessageListener = (channel: string, payload: string) => void;

export interface RedisPipelineLike {
  hgetall(key: string): RedisPipelineLike;
  exec(): Promise<Array<[Error | null, unknown]> | null>;
}

export interface RedisClientLike {
  duplicate(): RedisClientLike;
  on(event: "message", listener: RedisMessageListener): unknown;
  removeListener(event: "message", listener: RedisMessageListener): unknown;
  subscribe(channel: string): Promise<unknown>;
  unsubscribe(channel: string): Promise<unknown>;
  quit(): Promise<unknown>;
  disconnect?(): void;
  publish(channel: string, payload: string): Promise<unknown>;
  hset(key: string, values: Record<string, string>): Promise<unknown>;
  hgetall(key: string): Promise<Record<string, string>>;
  sadd(key: string, ...members: string[]): Promise<unknown>;
  smembers(key: string): Promise<string[]>;
  scard?(key: string): Promise<number>;
  exists?(key: string): Promise<number>;
  del(...keys: string[]): Promise<unknown>;
  srem(key: string, ...members: string[]): Promise<unknown>;
  sismember(key: string, member: string): Promise<number>;
  set(key: string, value: string, ...args: unknown[]): Promise<"OK" | null>;
  get(key: string): Promise<string | null>;
  expire?(key: string, seconds: number): Promise<unknown>;
  pipeline(): RedisPipelineLike;
}

export interface MongoCursorLike<TDocument = unknown> {
  toArray(): Promise<TDocument[]>;
}

export interface MongoCollectionLike<TDocument = unknown> {
  createIndex(index: Record<string, unknown>, options?: Record<string, unknown>): Promise<string>;
  replaceOne(
    filter: Record<string, unknown>,
    replacement: TDocument,
    options?: Record<string, unknown>,
  ): Promise<unknown>;
  updateOne(
    filter: Record<string, unknown>,
    update: Record<string, unknown>,
    options?: Record<string, unknown>,
  ): Promise<{ upsertedCount?: number }>;
  findOne(filter: Record<string, unknown>): Promise<TDocument | null>;
  find(filter?: Record<string, unknown>): MongoCursorLike<TDocument>;
  countDocuments?(filter?: Record<string, unknown>): Promise<number>;
  deleteOne(filter: Record<string, unknown>): Promise<unknown>;
  deleteMany(filter: Record<string, unknown>): Promise<unknown>;
}

export interface MongoDbLike {
  collection<TDocument>(name: string): MongoCollectionLike<TDocument>;
}

export interface MongoClientLike {
  connect(): Promise<unknown>;
  db(dbName?: string): MongoDbLike;
  close(): Promise<unknown>;
}

export interface MongoConfig {
  /** MongoDB connection string. Used when client/db is not provided. */
  uri?: string;
  /** Database name. Defaults to "aves". */
  dbName?: string;
  /** Prefix for collections. Defaults to "aves". */
  collectionPrefix?: string;
  /** Preconfigured MongoClient. The server does not close injected clients by default. */
  client?: MongoClientLike;
  /** Preconfigured MongoDB database. */
  db?: MongoDbLike;
  /** Close an injected client when AvesServer.close() is called. Default false. */
  closeClientOnClose?: boolean;
  /** Server selection timeout in ms for internally created MongoClient. Default 5000. */
  serverSelectionTimeoutMS?: number;
  /** Socket timeout in ms for internally created MongoClient. Default 15000. */
  socketTimeoutMS?: number;
  /** Max connection pool size for internally created MongoClient. Default 50. */
  maxPoolSize?: number;
}

export interface RateLimitConfig {
  maxTokens?: number;
  refillRate?: number;
  /** Close connection after this many rate-limit violations. 0 = never close. Default 10. */
  maxViolations?: number;
  /** Maximum number of tracked rate-limit buckets in memory. Default 100000. */
  maxBuckets?: number;
  /** Window in ms before violation counters decay. Default 60000. */
  violationDecayMs?: number;
  /** Custom rate-limit key resolver (e.g., user ID or X-Forwarded-For IP). */
  keyGenerator?: (req?: IncomingMessage, ws?: WebSocket) => string;
}

export interface AvesServerConfig {
  debug?: boolean;
  /** Milliseconds before an empty room is automatically deleted. 0 = never. */
  roomTimeout?: number;
  /**
   * Milliseconds to keep a disconnected participant present before broadcasting
   * user-left. A reconnect with the same userId during this window restores the
   * participant without a leave/join flicker. Default 5000.
   */
  reconnectGraceMs?: number;
  /** Trust X-Forwarded-For header when resolving client IP for rate limiting. Default false. */
  trustProxy?: boolean;
  /**
   * Number of trusted reverse-proxy hops when parsing X-Forwarded-For from right
   * to left. Defaults to 1 when `trustProxy` is true.
   */
  trustedProxyHops?: number;
  /**
   * Allowed WebSocket Origin header whitelist or predicate to prevent CSWSH.
   * When configured, connections with non-matching Origin headers are rejected.
   */
  allowedOrigins?:
    | string[]
    | ((origin: string | undefined, req?: IncomingMessage) => boolean);
  /** Allow extracting auth tokens from `?token=` URL query parameter. Default true. */
  allowQueryToken?: boolean;
  /**
   * Maximum time in ms an unauthenticated connection may remain open when
   * `authHandler` is configured. 0 disables the timeout. Default 10000.
   */
  authTimeoutMs?: number;
  /**
   * Maximum queued outbound WebSocket bytes (`ws.bufferedAmount`) before a slow
   * consumer connection is terminated to prevent OOM. 0 disables. Default 2097152 (2 MiB).
   */
  maxBufferedBytes?: number;
  /** Maximum concurrent scrypt password derivations. Default min(8, max(2, cpuCount)). */
  maxConcurrentScrypt?: number;
  /** Maximum queued messages while initial auth handshake is pending. Default 8. */
  maxPendingMessagesPerSocket?: number;
  /** Optional connection / token authentication handler. */
  authHandler?: (
    context: AuthContext,
  ) => boolean | AuthResult | Promise<boolean | AuthResult>;
  /** Optional room action authorization hook (create / join / leave). */
  authorizeRoomAction?: (
    context: RoomActionContext,
  ) => boolean | Promise<boolean>;
  /** Maximum concurrent WebSocket connections. 0 = unlimited. Default 0. */
  maxConnections?: number;
  /** Maximum concurrent rooms. 0 = unlimited. Default 0. */
  maxRooms?: number;
  /** WebSocket ping/pong liveness interval in ms. 0 = disabled. Default 0. */
  heartbeatIntervalMs?: number;
  redis?: RedisClientLike | RedisConfig;
  mongo?: MongoConfig;
  /** Token-bucket rate limiting configuration. */
  rateLimit?: RateLimitConfig;
  /** Maximum incoming WebSocket message size in bytes. Default 65536. */
  maxMessageSize?: number;
  /** Optional structured logger for production observability. */
  logger?: AvesLogger;
}

export interface AvesLogger {
  debug?: (message: string, context?: Record<string, unknown>) => void;
  info?: (message: string, context?: Record<string, unknown>) => void;
  warn?: (message: string, context?: Record<string, unknown>) => void;
  error?: (message: string, context?: Record<string, unknown>) => void;
}

export interface RoomInfo {
  id: string;
  name?: string;
  maxCapacity?: number;
  hasPassword: boolean;
  participantCount: number;
  createdAt: number;
  lastEmptyAt?: number;
}

/** Server health status returned by AvesServer.getHealth(). */
export interface HealthStatus {
  /** Number of active WebSocket connections. */
  connections: number;
  /** Total number of rooms (including empty ones not yet cleaned up). */
  rooms: number;
  /** Storage backend type. */
  storage: "memory" | "redis" | "mongodb";
  /** Configured room timeout in milliseconds. 0 = never. */
  roomTimeout: number;
  /** Server uptime in milliseconds since construction. */
  uptime: number;
}

export interface ServerMetrics extends HealthStatus {
  /** Number of participants across all active rooms. */
  participants: number;
  /** Number of disconnect grace timers currently waiting to finalize. */
  pendingDisconnects: number;
  /** Number of active rate-limit buckets. */
  rateLimitBuckets: number;
  /** Configured reconnect grace window in milliseconds. */
  reconnectGraceMs: number;
  /** Configured maximum incoming WebSocket message size in bytes. */
  maxMessageSize: number;
}

// Internal types
export interface ParticipantInfo {
  userId: string;
  userName: string;
  socket: WebSocket;
  /** SHA-256 hash of the per-session reconnect token for anti-hijack restore. */
  reconnectTokenHash?: string;
}

export interface Room {
  id: string;
  name?: string;
  maxCapacity?: number;
  password?: string;
  participants: Map<string, ParticipantInfo>;
  createdAt: number;
  lastEmptyAt?: number;
}

export interface CreateRoomOptions {
  name?: string;
  maxCapacity?: number;
  password?: string;
}

// Inbound signaling message types (client -> server)
export type InboundSignalingMessage =
  | { type: "auth"; token: string; requestId?: string }
  | { type: "ping"; timestamp?: number }
  | { type: "pong"; timestamp?: number }
  | { type: "create-room"; options?: CreateRoomOptions; requestId?: string }
  | {
      type: "join-room";
      roomId: string;
      userId?: string;
      userName: string;
      password?: string;
      reconnectToken?: string;
      requestId?: string;
    }
  | { type: "leave-room"; userId: string; requestId?: string }
  | {
      type: "offer";
      fromId: string;
      targetId: string;
      offer: RTCSessionDescriptionInit;
    }
  | {
      type: "answer";
      fromId: string;
      targetId: string;
      answer: RTCSessionDescriptionInit;
    }
  | {
      type: "ice-candidate";
      fromId: string;
      targetId: string;
      candidate: RTCIceCandidateInit;
    };

// Outbound signaling message types (server -> client)
export type OutboundSignalingMessage =
  | {
      type: "auth-ok";
      userId?: string;
      userName?: string;
      requestId?: string;
    }
  | { type: "ping"; timestamp?: number }
  | { type: "pong"; timestamp?: number }
  | { type: "room-created"; roomId: string; requestId?: string }
  | {
      type: "room-joined";
      participants: Participant[];
      userId: string;
      reconnectToken?: string;
      requestId?: string;
    }
  | { type: "room-left"; roomId: string; userId: string; requestId?: string }
  | { type: "user-joined"; user: Participant }
  | { type: "user-left"; userId: string }
  | {
      type: "offer";
      fromId: string;
      targetId: string;
      offer: RTCSessionDescriptionInit;
    }
  | {
      type: "answer";
      fromId: string;
      targetId: string;
      answer: RTCSessionDescriptionInit;
    }
  | {
      type: "ice-candidate";
      fromId: string;
      targetId: string;
      candidate: RTCIceCandidateInit;
    }
  | ({ type: "error" } & SignalingErrorPayload);

// Combined signaling message type (for backward compatibility)
export type SignalingMessage =
  | InboundSignalingMessage
  | OutboundSignalingMessage;

// WebRTC types (for server-side type checking)
export interface RTCSessionDescriptionInit {
  type: "offer" | "answer";
  sdp: string;
}

export interface RTCIceCandidateInit {
  candidate: string;
  sdpMid?: string | null;
  sdpMLineIndex?: number | null;
  usernameFragment?: string | null;
}
