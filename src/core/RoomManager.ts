import { WebSocket } from "ws";
import * as crypto from "crypto";
import * as os from "os";
import { AvesError } from "./AvesError";
import {
  Room,
  ParticipantInfo,
  Participant,
  RoomInfo,
  SignalingMessage,
  CreateRoomOptions,
  SignalingErrorCode,
} from "../types/types";
import { IDataStorage } from "../storage/IDataStorage";

const HASH_LENGTH = 64;
const HASH_SALT_LENGTH = 16;
const HASH_DELIMITER = ":";
const SCRYPT_PREFIX = "scrypt";
const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const MAX_PASSWORD_LENGTH = 128;
const MAX_ROOM_NAME_LENGTH = 256;
const MAX_ROOM_CAPACITY = 10_000;
const DEFAULT_MAX_LOCK_QUEUE = 100;
const DEFAULT_MAX_SCRYPT_QUEUE = 64;
const DEFAULT_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;

export interface RoomManagerOptions {
  /** Milliseconds before an empty room is deleted by periodic cleanup. 0 = delete immediately on last leave. */
  roomTimeout?: number;
  /** Maximum queued outbound WebSocket bytes before terminating slow consumers. 0 = disabled. */
  maxBufferedBytes?: number;
  /** Maximum concurrent scrypt derivations. */
  maxConcurrentScrypt?: number;
  /** Maximum queued tasks per room lock. Default 100. */
  maxLockQueueDepth?: number;
}

export type JoinRoomOutcome =
  | {
      ok: true;
      participants: Participant[];
      reconnectToken: string;
    }
  | {
      ok: false;
      code: Extract<
        SignalingErrorCode,
        | "ROOM_NOT_FOUND"
        | "INVALID_PASSWORD"
        | "INVALID_RECONNECT_TOKEN"
        | "ROOM_FULL"
        | "ROOM_JOIN_FAILED"
        | "RATE_LIMITED"
      >;
      message: string;
    };

class ConcurrencySemaphore {
  private active = 0;
  private queue: Array<() => void> = [];

  constructor(
    private readonly maxConcurrent: number,
    private readonly maxQueued: number,
  ) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    if (this.active >= this.maxConcurrent) {
      if (this.queue.length >= this.maxQueued) {
        throw new AvesError({
          message: "Server busy processing password operations, please retry",
          code: "RATE_LIMITED",
          stage: "server",
          retryable: true,
        });
      }
      await new Promise<void>((resolve) => {
        this.queue.push(resolve);
      });
    }

    this.active += 1;
    try {
      return await task();
    } finally {
      this.active -= 1;
      const next = this.queue.shift();
      if (next) {
        next();
      }
    }
  }
}

/**
 * RoomManager handles room lifecycle, password hashing/verification,
 * per-room concurrency serialization, and participant management.
 */
export class RoomManager {
  private storage: IDataStorage;
  private errorCallbacks = new Set<(error: AvesError) => void>();
  private roomLocks = new Map<string, Promise<void>>();
  private roomLockDepths = new Map<string, number>();
  private readonly roomTimeout: number;
  private readonly maxBufferedBytes: number;
  private readonly maxLockQueueDepth: number;
  private readonly scryptSemaphore: ConcurrencySemaphore;

  constructor(storage: IDataStorage, options: RoomManagerOptions = {}) {
    this.storage = storage;
    this.roomTimeout = options.roomTimeout ?? 0;
    this.maxBufferedBytes =
      options.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
    this.maxLockQueueDepth =
      options.maxLockQueueDepth ?? DEFAULT_MAX_LOCK_QUEUE;
    const defaultScrypt = Math.max(2, Math.min(8, os.cpus().length || 2));
    this.scryptSemaphore = new ConcurrencySemaphore(
      Math.max(1, options.maxConcurrentScrypt ?? defaultScrypt),
      DEFAULT_MAX_SCRYPT_QUEUE,
    );
  }

  /**
   * Register a callback for RoomManager-level errors.
   */
  onError(callback: (error: AvesError) => void): void {
    this.errorCallbacks.add(callback);
  }

  private emitError(error: AvesError): void {
    this.errorCallbacks.forEach((cb) => cb(error));
  }

  /**
   * Serialize mutating operations targeting the same roomId within this process
   * to avoid TOCTOU races on capacity checks and empty-room deletion.
   */
  private async withRoomLock<T>(
    roomId: string,
    task: () => Promise<T>,
  ): Promise<T> {
    const depth = this.roomLockDepths.get(roomId) ?? 0;
    if (depth >= this.maxLockQueueDepth) {
      throw new AvesError({
        message: `Room ${roomId} is temporarily overloaded, please retry`,
        code: "RATE_LIMITED",
        stage: "room",
        retryable: true,
      });
    }
    this.roomLockDepths.set(roomId, depth + 1);

    const previous = this.roomLocks.get(roomId) ?? Promise.resolve();
    let releaseLock!: () => void;
    const current = new Promise<void>((resolve) => {
      releaseLock = resolve;
    });

    const tail = previous.then(() => current);
    this.roomLocks.set(roomId, tail);

    await previous;
    try {
      return await task();
    } finally {
      releaseLock();
      const remaining = (this.roomLockDepths.get(roomId) ?? 1) - 1;
      if (remaining <= 0) {
        this.roomLockDepths.delete(roomId);
      } else {
        this.roomLockDepths.set(roomId, remaining);
      }
      if (this.roomLocks.get(roomId) === tail) {
        this.roomLocks.delete(roomId);
      }
    }
  }

  /**
   * Create a new room and return its unique ID.
   * Passwords are hashed with scrypt before storage.
   */
  async createRoom(options?: CreateRoomOptions): Promise<string> {
    let normalizedName: string | undefined;
    if (options?.name !== undefined) {
      if (typeof options.name !== "string") {
        throw new AvesError({
          message: "Invalid room name: expected string",
          code: "INVALID_MESSAGE",
          stage: "room",
          retryable: false,
        });
      }
      const trimmed = options.name.trim();
      if (trimmed.length > MAX_ROOM_NAME_LENGTH) {
        throw new AvesError({
          message: `Room name exceeds maximum length of ${MAX_ROOM_NAME_LENGTH} characters`,
          code: "INVALID_MESSAGE",
          stage: "room",
          retryable: false,
        });
      }
      normalizedName = trimmed.length > 0 ? trimmed : undefined;
    }

    let normalizedCapacity: number | undefined;
    if (options?.maxCapacity !== undefined) {
      if (
        typeof options.maxCapacity !== "number" ||
        !Number.isInteger(options.maxCapacity) ||
        options.maxCapacity < 1 ||
        options.maxCapacity > MAX_ROOM_CAPACITY
      ) {
        throw new AvesError({
          message: `Invalid maxCapacity: expected integer between 1 and ${MAX_ROOM_CAPACITY}`,
          code: "INVALID_MESSAGE",
          stage: "room",
          retryable: false,
        });
      }
      normalizedCapacity = options.maxCapacity;
    }

    let hashedPassword: string | undefined;
    if (options?.password !== undefined && options.password !== "") {
      if (typeof options.password !== "string") {
        throw new AvesError({
          message: "Invalid room password: expected string",
          code: "INVALID_MESSAGE",
          stage: "room",
          retryable: false,
        });
      }
      if (options.password.length > MAX_PASSWORD_LENGTH) {
        throw new AvesError({
          message: `Password exceeds maximum length of ${MAX_PASSWORD_LENGTH} characters`,
          code: "INVALID_MESSAGE",
          stage: "room",
          retryable: false,
        });
      }
      hashedPassword = await this.scryptSemaphore.run(() =>
        hashPassword(options.password!),
      );
    }

    const roomId = this.generateRoomId();
    const now = Date.now();
    const room: Room = {
      id: roomId,
      name: normalizedName,
      maxCapacity: normalizedCapacity,
      password: hashedPassword,
      participants: new Map(),
      createdAt: now,
      lastEmptyAt: now,
    };
    await this.storage.setRoom(roomId, room);
    return roomId;
  }

  /**
   * Add a user to a room with detailed failure reason and locked participant snapshot.
   * Password verification is performed OUTSIDE the per-room lock to prevent
   * head-of-line blocking under brute-force or reconnect bursts.
   */
  async joinRoomDetailed(
    roomId: string,
    userId: string,
    userName: string,
    socket: WebSocket,
    password?: string,
  ): Promise<JoinRoomOutcome> {
    const normalizedUserId = userId.trim();
    if (!normalizedUserId) {
      return {
        ok: false,
        code: "ROOM_JOIN_FAILED",
        message: "Invalid userId",
      };
    }

    if (password !== undefined && typeof password !== "string") {
      return {
        ok: false,
        code: "INVALID_PASSWORD",
        message: "Invalid password format",
      };
    }

    if (typeof password === "string" && password.length > MAX_PASSWORD_LENGTH) {
      return {
        ok: false,
        code: "INVALID_PASSWORD",
        message: `Password exceeds maximum length of ${MAX_PASSWORD_LENGTH} characters`,
      };
    }

    // Perform expensive scrypt verification outside the room lock.
    const preRoom = await this.storage.getRoom(roomId);
    if (!preRoom) {
      return {
        ok: false,
        code: "ROOM_NOT_FOUND",
        message: `Room ${roomId} does not exist`,
      };
    }

    let verifiedPasswordHash: string | undefined;
    if (preRoom.password) {
      const match = await this.scryptSemaphore.run(() =>
        verifyPassword(password ?? "", preRoom.password!),
      );
      if (!match) {
        return {
          ok: false,
          code: "INVALID_PASSWORD",
          message: `Invalid password for room ${roomId}`,
        };
      }
      verifiedPasswordHash = preRoom.password;
    }

    return this.withRoomLock(roomId, async () => {
      const room = await this.storage.getRoom(roomId);
      if (!room) {
        return {
          ok: false,
          code: "ROOM_NOT_FOUND",
          message: `Room ${roomId} does not exist`,
        };
      }

      // Re-verify only if room password changed while waiting for the lock.
      if (room.password && room.password !== verifiedPasswordHash) {
        const match = await this.scryptSemaphore.run(() =>
          verifyPassword(password ?? "", room.password!),
        );
        if (!match) {
          return {
            ok: false,
            code: "INVALID_PASSWORD",
            message: `Invalid password for room ${roomId}`,
          };
        }
      }

      if (room.maxCapacity && room.participants.size >= room.maxCapacity) {
        return {
          ok: false,
          code: "ROOM_FULL",
          message: `Room ${roomId} has reached maximum capacity (${room.maxCapacity})`,
        };
      }

      const bound = await this.storage.setUserRoom(normalizedUserId, roomId);
      if (!bound) {
        return {
          ok: false,
          code: "ROOM_JOIN_FAILED",
          message: `User ${normalizedUserId} is already bound to a room`,
        };
      }

      const reconnectToken = generateReconnectToken();
      const reconnectTokenHash = hashReconnectToken(reconnectToken);

      try {
        const participantInfo: ParticipantInfo = {
          userId: normalizedUserId,
          userName,
          socket,
          reconnectTokenHash,
        };

        const stored = await this.storage.setParticipant(
          roomId,
          normalizedUserId,
          participantInfo,
        );
        if (!stored) {
          await this.storage.deleteUserRoom(normalizedUserId);
          return {
            ok: false,
            code: "ROOM_JOIN_FAILED",
            message: `Failed to add participant ${normalizedUserId} to room ${roomId}`,
          };
        }

        // Snapshot peers inside the room lock so concurrent joins never miss each other.
        const participants: Participant[] = [];
        room.participants.forEach((p, id) => {
          if (id !== normalizedUserId) {
            participants.push({ id: p.userId, name: p.userName });
          }
        });

        return { ok: true, participants, reconnectToken };
      } catch (error) {
        await this.storage.deleteUserRoom(normalizedUserId);
        throw error;
      }
    });
  }

  /**
   * Add a user to a room.
   * @returns true if successful, false if room doesn't exist or validation fails
   */
  async joinRoom(
    roomId: string,
    userId: string,
    userName: string,
    socket: WebSocket,
    password?: string,
  ): Promise<boolean> {
    const result = await this.joinRoomDetailed(
      roomId,
      userId,
      userName,
      socket,
      password,
    );
    return result.ok;
  }

  /**
   * Rebind an existing participant to a fresh socket without changing room
   * membership. Enforces room password + per-session reconnectToken verification
   * unless caller verified identity via trusted auth (`skipPasswordCheck: true`).
   */
  async reconnectParticipantDetailed(
    roomId: string,
    userId: string,
    userName: string,
    socket: WebSocket,
    password?: string,
    options?: { skipPasswordCheck?: boolean; reconnectToken?: string },
  ): Promise<JoinRoomOutcome> {
    if (password !== undefined && typeof password !== "string") {
      return {
        ok: false,
        code: "INVALID_PASSWORD",
        message: "Invalid password format",
      };
    }

    if (typeof password === "string" && password.length > MAX_PASSWORD_LENGTH) {
      return {
        ok: false,
        code: "INVALID_PASSWORD",
        message: `Password exceeds maximum length of ${MAX_PASSWORD_LENGTH} characters`,
      };
    }

    const preRoom = await this.storage.getRoom(roomId);
    if (!preRoom) {
      return {
        ok: false,
        code: "ROOM_NOT_FOUND",
        message: `Room ${roomId} does not exist`,
      };
    }

    let verifiedPasswordHash: string | undefined;
    if (preRoom.password && !options?.skipPasswordCheck) {
      const match = await this.scryptSemaphore.run(() =>
        verifyPassword(password ?? "", preRoom.password!),
      );
      if (!match) {
        return {
          ok: false,
          code: "INVALID_PASSWORD",
          message: `Invalid password for room ${roomId}`,
        };
      }
      verifiedPasswordHash = preRoom.password;
    }

    return this.withRoomLock(roomId, async () => {
      const room = await this.storage.getRoom(roomId);
      if (!room) {
        return {
          ok: false,
          code: "ROOM_NOT_FOUND",
          message: `Room ${roomId} does not exist`,
        };
      }

      if (
        room.password &&
        !options?.skipPasswordCheck &&
        room.password !== verifiedPasswordHash
      ) {
        const match = await this.scryptSemaphore.run(() =>
          verifyPassword(password ?? "", room.password!),
        );
        if (!match) {
          return {
            ok: false,
            code: "INVALID_PASSWORD",
            message: `Invalid password for room ${roomId}`,
          };
        }
      }

      const boundRoomId = await this.storage.getUserRoom(userId);
      if (boundRoomId !== roomId) {
        return {
          ok: false,
          code: "ROOM_JOIN_FAILED",
          message: `Participant ${userId} is no longer bound to room ${roomId}`,
        };
      }

      const existing = await this.storage.getParticipant(roomId, userId);
      if (!existing) {
        return {
          ok: false,
          code: "ROOM_JOIN_FAILED",
          message: `Participant ${userId} not found in room ${roomId}`,
        };
      }

      // Anti-hijack session token verification for non-trusted-auth reconnects.
      if (!options?.skipPasswordCheck && existing.reconnectTokenHash) {
        const provided = options?.reconnectToken;
        if (
          typeof provided !== "string" ||
          provided.length === 0 ||
          !constantTimeStringEqual(
            hashReconnectToken(provided),
            existing.reconnectTokenHash,
          )
        ) {
          return {
            ok: false,
            code: "INVALID_RECONNECT_TOKEN",
            message: `Invalid or missing reconnect token for participant ${userId}`,
          };
        }
      }

      const nextReconnectToken = generateReconnectToken();
      const nextReconnectTokenHash = hashReconnectToken(nextReconnectToken);

      const stored = await this.storage.setParticipant(roomId, userId, {
        userId,
        userName,
        socket,
        reconnectTokenHash: nextReconnectTokenHash,
      });
      if (!stored) {
        return {
          ok: false,
          code: "ROOM_JOIN_FAILED",
          message: `Failed to restore participant ${userId} in room ${roomId}`,
        };
      }

      const participants: Participant[] = [];
      room.participants.forEach((p, id) => {
        if (id !== userId) {
          participants.push({ id: p.userId, name: p.userName });
        }
      });

      return { ok: true, participants, reconnectToken: nextReconnectToken };
    });
  }

  /**
   * Rebind an existing participant to a fresh socket (boolean wrapper).
   */
  async reconnectParticipant(
    roomId: string,
    userId: string,
    userName: string,
    socket: WebSocket,
    password?: string,
    options?: { skipPasswordCheck?: boolean; reconnectToken?: string },
  ): Promise<boolean> {
    const result = await this.reconnectParticipantDetailed(
      roomId,
      userId,
      userName,
      socket,
      password,
      options,
    );
    return result.ok;
  }

  /**
   * Remove a user from a room.
   * When `roomTimeout` is 0, deletes the room immediately if empty;
   * otherwise records `lastEmptyAt` so periodic cleanup removes it after timeout.
   */
  async leaveRoom(roomId: string, userId: string): Promise<void> {
    return this.withRoomLock(roomId, async () => {
      const room = await this.storage.getRoom(roomId);
      if (!room) {
        await this.storage.deleteUserRoom(userId);
        return;
      }

      await this.storage.deleteParticipant(roomId, userId);
      await this.storage.deleteUserRoom(userId);

      const participants = await this.storage.getAllParticipants(roomId);
      if (participants.size === 0) {
        if (this.roomTimeout > 0) {
          const now = Date.now();
          if (typeof this.storage.markRoomEmpty === "function") {
            await this.storage.markRoomEmpty(roomId, now);
          } else {
            await this.storage.setRoom(roomId, {
              ...room,
              participants: new Map(),
              lastEmptyAt: now,
            });
          }
        } else {
          await this.storage.deleteRoom(roomId);
        }
      }
    });
  }

  /**
   * Safely delete an empty room inside its per-room lock after verifying it is
   * still empty and has exceeded `roomTimeout`.
   */
  async deleteRoomIfEmpty(roomId: string, roomTimeout: number): Promise<boolean> {
    return this.withRoomLock(roomId, async () => {
      const room = await this.storage.getRoom(roomId);
      if (!room) {
        return false;
      }
      if (room.participants.size > 0) {
        return false;
      }
      const idleSince = room.lastEmptyAt ?? room.createdAt;
      if (Date.now() - idleSince <= roomTimeout) {
        return false;
      }
      await this.storage.deleteRoom(roomId);
      return true;
    });
  }

  /**
   * Get the list of participants in a room.
   */
  async getRoomParticipants(roomId: string): Promise<Participant[]> {
    const participants = await this.storage.getAllParticipants(roomId);
    return Array.from(participants.values()).map((p) => ({
      id: p.userId,
      name: p.userName,
    }));
  }

  async roomExists(roomId: string): Promise<boolean> {
    return await this.storage.roomExists(roomId);
  }

  async getRoomCount(): Promise<number> {
    if (typeof this.storage.getRoomCount === "function") {
      return await this.storage.getRoomCount();
    }
    const rooms = await this.storage.getAllRooms();
    return rooms.length;
  }

  async isParticipantOwnedByThisInstance(
    roomId: string,
    userId: string,
  ): Promise<boolean> {
    if (typeof this.storage.isParticipantOwnedByThisInstance === "function") {
      return await this.storage.isParticipantOwnedByThisInstance(roomId, userId);
    }
    return true;
  }

  unbindLocalSocket(userId: string, socket?: WebSocket): void {
    this.storage.unbindLocalSocket?.(userId, socket);
  }

  async refreshTtl(roomId: string, userId?: string): Promise<void> {
    await this.storage.refreshTtl?.(roomId, userId);
  }

  /**
   * Broadcast a message to all participants in a room with outbound backpressure checks.
   */
  async broadcastToRoom(
    roomId: string,
    message: SignalingMessage,
    excludeUserId?: string,
  ): Promise<void> {
    const participants = await this.storage.getAllParticipants(roomId);
    const messageStr = JSON.stringify(message);

    participants.forEach((participant, userId) => {
      if (excludeUserId && userId === excludeUserId) {
        return;
      }

      this.safeSendToParticipant(participant.socket, userId, messageStr, true);
    });
  }

  /**
   * Send a message to a specific user.
   * Accepts an optional `knownRoomId` to avoid redundant storage lookups on hot paths.
   */
  async sendToUser(
    userId: string,
    message: SignalingMessage,
    knownRoomId?: string,
  ): Promise<void> {
    const roomId = knownRoomId ?? (await this.storage.getUserRoom(userId));
    if (!roomId) {
      this.emitError(
        new AvesError({
          message: `sendToUser failed: user ${userId} not found in any room`,
          code: "SIGNALING_TARGET_NOT_FOUND",
          stage: "signaling",
          retryable: false,
        }),
      );
      return;
    }

    const participant = await this.storage.getParticipant(roomId, userId);
    if (!participant) {
      return;
    }

    this.safeSendToParticipant(
      participant.socket,
      userId,
      JSON.stringify(message),
      false,
    );
  }

  private safeSendToParticipant(
    socket: WebSocket,
    userId: string,
    payload: string,
    isBroadcast: boolean,
  ): void {
    if (socket.readyState !== WebSocket.OPEN) {
      return;
    }

    if (
      this.maxBufferedBytes > 0 &&
      typeof socket.bufferedAmount === "number" &&
      socket.bufferedAmount > this.maxBufferedBytes
    ) {
      this.emitError(
        new AvesError({
          message: `Terminating slow consumer ${userId}: outbound buffer (${socket.bufferedAmount} bytes) exceeded limit`,
          code: "SERVER_ERROR",
          stage: "transport",
          retryable: true,
        }),
      );
      try {
        if (typeof socket.terminate === "function") {
          socket.terminate();
        } else {
          socket.close(1008, "Slow consumer");
        }
      } catch {
        // Ignore close errors
      }
      return;
    }

    try {
      socket.send(payload);
    } catch (error) {
      this.emitError(
        new AvesError({
          message: isBroadcast
            ? `Failed to send broadcast to user ${userId}`
            : `Failed to send message to user ${userId}`,
          code: "SERVER_ERROR",
          stage: "transport",
          retryable: true,
          cause: error,
        }),
      );
    }
  }

  async getRoomIdByUserId(userId: string): Promise<string | null> {
    return await this.storage.getUserRoom(userId);
  }

  async getRoomInfo(roomId: string): Promise<RoomInfo | null> {
    const room = await this.storage.getRoom(roomId);
    return room ? this.toRoomInfo(room) : null;
  }

  async getAllRooms(): Promise<RoomInfo[]> {
    const rooms = await this.storage.getAllRooms();
    return rooms.map((room) => this.toRoomInfo(room));
  }

  private toRoomInfo(room: Room): RoomInfo {
    return {
      id: room.id,
      name: room.name,
      maxCapacity: room.maxCapacity,
      hasPassword: !!room.password,
      participantCount: room.participants.size,
      createdAt: room.createdAt,
      lastEmptyAt: room.lastEmptyAt,
    };
  }

  private generateRoomId(): string {
    return `room-${crypto.randomBytes(8).toString("hex")}`;
  }
}

function generateReconnectToken(): string {
  return crypto.randomBytes(24).toString("hex");
}

function hashReconnectToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

async function hashPassword(password: string): Promise<string> {
  const salt = crypto.randomBytes(HASH_SALT_LENGTH);
  return new Promise((resolve, reject) => {
    crypto.scrypt(
      password,
      salt,
      HASH_LENGTH,
      { N: SCRYPT_N, r: SCRYPT_R, p: SCRYPT_P },
      (err, derivedKey) => {
        if (err) reject(err);
        else
          resolve(
            `${SCRYPT_PREFIX}$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("hex")}$${derivedKey.toString("hex")}`,
          );
      },
    );
  });
}

function constantTimeStringEqual(a: string, b: string): boolean {
  const hashA = crypto.createHash("sha256").update(a).digest();
  const hashB = crypto.createHash("sha256").update(b).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Verify a password against self-describing `scrypt$N$r$p$salt$hash` or
 * legacy `salt:hash` records using constant-time comparison.
 */
async function verifyPassword(
  password: string,
  stored: string,
): Promise<boolean> {
  if (typeof password !== "string" || password.length > MAX_PASSWORD_LENGTH) {
    return false;
  }

  // Self-describing scrypt format: scrypt$N$r$p$saltHex$hashHex
  if (stored.startsWith(`${SCRYPT_PREFIX}$`)) {
    const parts = stored.split("$");
    if (parts.length !== 6) {
      return false;
    }
    const n = parseInt(parts[1], 10);
    const r = parseInt(parts[2], 10);
    const p = parseInt(parts[3], 10);
    const saltHex = parts[4];
    const hashHex = parts[5];

    if (
      !Number.isInteger(n) ||
      n < 1024 ||
      n > 131072 ||
      !Number.isInteger(r) ||
      r < 1 ||
      r > 32 ||
      !Number.isInteger(p) ||
      p < 1 ||
      p > 16 ||
      !saltHex ||
      !hashHex ||
      saltHex.length % 2 !== 0 ||
      hashHex.length % 2 !== 0
    ) {
      return false;
    }

    const salt = Buffer.from(saltHex, "hex");
    const expectedHash = Buffer.from(hashHex, "hex");
    if (expectedHash.length !== HASH_LENGTH) {
      return false;
    }

    return new Promise((resolve, reject) => {
      crypto.scrypt(
        password,
        salt,
        HASH_LENGTH,
        { N: n, r, p },
        (err, derivedKey) => {
          if (err) reject(err);
          else if (derivedKey.length !== expectedHash.length) resolve(false);
          else resolve(crypto.timingSafeEqual(derivedKey, expectedHash));
        },
      );
    });
  }

  // Legacy v1.2.0 `saltHex:hashHex` format
  const delimiterIndex = stored.indexOf(HASH_DELIMITER);
  if (delimiterIndex === -1) {
    return false;
  }

  const saltHex = stored.slice(0, delimiterIndex);
  const hashHex = stored.slice(delimiterIndex + 1);
  if (
    !saltHex ||
    !hashHex ||
    saltHex.length % 2 !== 0 ||
    hashHex.length % 2 !== 0
  ) {
    return false;
  }

  const salt = Buffer.from(saltHex, "hex");
  const expectedHash = Buffer.from(hashHex, "hex");
  if (expectedHash.length !== HASH_LENGTH) {
    return false;
  }

  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, HASH_LENGTH, (err, derivedKey) => {
      if (err) reject(err);
      else if (derivedKey.length !== expectedHash.length) resolve(false);
      else resolve(crypto.timingSafeEqual(derivedKey, expectedHash));
    });
  });
}
