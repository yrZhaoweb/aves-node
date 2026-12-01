import type {
  AvesLogger,
  ParticipantInfo,
  RedisClientLike,
  Room,
} from "../types/types";
import { WebSocket } from "ws";
import { BaseStorage } from "./BaseStorage";
import * as crypto from "crypto";

const DEFAULT_KEY_TTL_SECONDS = 3600;
const DEFAULT_MAX_BUFFERED_BYTES = 2 * 1024 * 1024;
const ROOM_FETCH_BATCH_SIZE = 50;

interface RedisParticipantRecord {
  userId: string;
  userName: string;
  instanceId?: string;
  reconnectTokenHash?: string;
}

interface RemoteSignalEnvelope {
  userId: string;
  payload: string;
}

export interface RedisStorageOptions {
  keyPrefix?: string;
  /** Key TTL in seconds to prevent permanent zombie locks after node crashes. Default 3600. 0 disables TTL. */
  keyTtlSeconds?: number;
  /** Close the primary Redis client when close() is called. Default false (true when created internally). */
  closeClientOnClose?: boolean;
  /** Maximum queued outbound WebSocket bytes before terminating a slow consumer. Default 2 MiB. */
  maxBufferedBytes?: number;
  /** Optional structured logger. */
  logger?: AvesLogger;
}

export class RedisStorage extends BaseStorage {
  private readonly redis: RedisClientLike;
  private readonly subscriber: RedisClientLike;
  private readonly socketMap: Map<string, WebSocket> = new Map();
  private readonly keyPrefix: string;
  private readonly keyTtlSeconds: number;
  private readonly closeClientOnClose: boolean;
  private readonly maxBufferedBytes: number;
  private readonly logger?: AvesLogger;
  private readonly instanceId: string;
  private readonly signalChannel: string;
  private readonly subscriptionReady: Promise<void>;
  private lastSubErrorLogAt = 0;
  private closed = false;

  constructor(
    redis: RedisClientLike,
    keyPrefixOrOptions: string | RedisStorageOptions = "aves",
  ) {
    super();
    this.redis = redis;
    if (typeof keyPrefixOrOptions === "string") {
      this.keyPrefix = keyPrefixOrOptions;
      this.keyTtlSeconds = DEFAULT_KEY_TTL_SECONDS;
      this.closeClientOnClose = false;
      this.maxBufferedBytes = DEFAULT_MAX_BUFFERED_BYTES;
    } else {
      this.keyPrefix = keyPrefixOrOptions.keyPrefix ?? "aves";
      this.keyTtlSeconds =
        keyPrefixOrOptions.keyTtlSeconds !== undefined &&
        keyPrefixOrOptions.keyTtlSeconds >= 0
          ? keyPrefixOrOptions.keyTtlSeconds
          : DEFAULT_KEY_TTL_SECONDS;
      this.closeClientOnClose = keyPrefixOrOptions.closeClientOnClose ?? false;
      this.maxBufferedBytes =
        keyPrefixOrOptions.maxBufferedBytes ?? DEFAULT_MAX_BUFFERED_BYTES;
      this.logger = keyPrefixOrOptions.logger;
    }
    this.instanceId = crypto.randomUUID();
    this.subscriber = this.redis.duplicate();
    const subEmitter = this.subscriber as unknown as {
      on?: (event: string, listener: (error: unknown) => void) => void;
    };
    subEmitter.on?.("error", (error: unknown) => {
      const now = Date.now();
      if (!this.closed && now - this.lastSubErrorLogAt > 10_000) {
        this.lastSubErrorLogAt = now;
        this.logger?.warn?.("[RedisStorage] Subscriber connection error", {
          error: error instanceof Error ? error.message : String(error),
        });
      }
    });
    this.signalChannel = this.key("instance", this.instanceId, "signals");
    this.subscriptionReady = this.initializeSubscriber();
    // Prevent unhandled rejection if subscriber fails before any method awaits it
    this.subscriptionReady.catch(() => {});
  }

  private key(type: string, ...parts: string[]): string {
    return `${this.keyPrefix}:${type}:${parts.join(":")}`;
  }

  private async applyTtl(...keys: string[]): Promise<void> {
    if (this.keyTtlSeconds <= 0 || typeof this.redis.expire !== "function") {
      return;
    }
    await Promise.all(
      keys.map((k) => this.redis.expire!(k, this.keyTtlSeconds).catch(() => {})),
    );
  }

  private async initializeSubscriber(): Promise<void> {
    this.subscriber.on("message", this.handleRemoteMessage);
    await this.subscriber.subscribe(this.signalChannel);
  }

  private readonly handleRemoteMessage = (
    channel: string,
    payload: string,
  ): void => {
    if (channel !== this.signalChannel || this.closed) {
      return;
    }

    try {
      const message = JSON.parse(payload) as RemoteSignalEnvelope;
      const socket = this.socketMap.get(message.userId);

      if (!socket || socket.readyState !== WebSocket.OPEN) {
        if (socket && socket.readyState !== WebSocket.OPEN) {
          this.socketMap.delete(message.userId);
        }
        return;
      }

      if (
        this.maxBufferedBytes > 0 &&
        typeof socket.bufferedAmount === "number" &&
        socket.bufferedAmount > this.maxBufferedBytes
      ) {
        this.logger?.warn?.(
          "[RedisStorage] Terminating slow consumer exceeding outbound buffer",
          {
            userId: message.userId,
            bufferedAmount: socket.bufferedAmount,
          },
        );
        this.socketMap.delete(message.userId);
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

      socket.send(message.payload);
    } catch (error) {
      this.logger?.warn?.("[RedisStorage] Failed to forward signaling message", {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  private createRemoteSocket(userId: string, instanceId: string): WebSocket {
    return {
      readyState: WebSocket.OPEN,
      send: (payload: string) => {
        void this.redis
          .publish(
            this.key("instance", instanceId, "signals"),
            JSON.stringify({ userId, payload } satisfies RemoteSignalEnvelope),
          )
          .catch((error) => {
            this.logger?.warn?.(
              `[RedisStorage] Failed to publish signaling message for user ${userId}`,
              { error: error instanceof Error ? error.message : String(error) },
            );
          });
      },
    } as unknown as WebSocket;
  }

  private resolveParticipantSocket(
    userId: string,
    instanceId?: string,
  ): WebSocket | null {
    // If participant migrated to another instance, evict any stale local socket
    // and route through Redis Pub/Sub instead of blackholing to a dead socket.
    if (instanceId && instanceId !== this.instanceId) {
      this.socketMap.delete(userId);
      return this.createRemoteSocket(userId, instanceId);
    }

    const localSocket = this.socketMap.get(userId);
    if (localSocket) {
      return localSocket;
    }

    return null;
  }

  unbindLocalSocket(userId: string, socket?: WebSocket): void {
    if (!socket || this.socketMap.get(userId) === socket) {
      this.socketMap.delete(userId);
    }
  }

  async refreshTtl(roomId: string, userId?: string): Promise<void> {
    if (this.keyTtlSeconds <= 0 || typeof this.redis.expire !== "function") {
      return;
    }
    const keys = [
      this.key("room", roomId),
      this.key("room", roomId, "participants"),
    ];
    if (userId) {
      keys.push(
        this.key("room", roomId, "participant", userId),
        this.key("user", userId, "room"),
      );
    }
    await this.applyTtl(...keys);
  }

  async markRoomEmpty(roomId: string, timestamp: number): Promise<void> {
    const roomKey = this.key("room", roomId);
    await this.redis.hset(roomKey, { lastEmptyAt: timestamp.toString() });
    await this.applyTtl(roomKey);
  }

  async setRoom(roomId: string, room: Room): Promise<void> {
    const emitEvents = this.hasListeners();
    const existing = emitEvents ? await this.getRoom(roomId) : null;
    const event = emitEvents
      ? existing
        ? this.createRoomUpdateEvent(roomId, existing, room)
        : this.createRoomCreateEvent(roomId, room)
      : null;

    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return;
    }

    const roomData: Record<string, string> = {
      id: room.id,
      createdAt: room.createdAt.toString(),
    };
    if (room.name) roomData.name = room.name;
    if (room.maxCapacity) roomData.maxCapacity = room.maxCapacity.toString();
    if (room.password) roomData.password = room.password;
    if (room.lastEmptyAt !== undefined) {
      roomData.lastEmptyAt = room.lastEmptyAt.toString();
    }

    const roomKey = this.key("room", roomId);
    await this.redis.hset(roomKey, roomData);
    await this.redis.sadd(this.key("rooms"), roomId);
    await this.applyTtl(roomKey);

    if (event) {
      await this.emitAfterChange(event);
    }
  }

  async getRoom(roomId: string): Promise<Room | null> {
    const roomData = await this.redis.hgetall(this.key("room", roomId));
    if (!roomData || !roomData.id) {
      return null;
    }

    const participants = await this.getAllParticipants(roomId);

    return {
      id: roomData.id,
      name: roomData.name,
      maxCapacity: roomData.maxCapacity
        ? parseInt(roomData.maxCapacity, 10)
        : undefined,
      password: roomData.password,
      participants,
      createdAt: parseInt(roomData.createdAt, 10),
      lastEmptyAt: roomData.lastEmptyAt
        ? parseInt(roomData.lastEmptyAt, 10)
        : undefined,
    };
  }

  async deleteRoom(roomId: string): Promise<void> {
    const emitEvents = this.hasListeners();
    const room = emitEvents ? await this.getRoom(roomId) : null;
    if (emitEvents && !room) {
      // Still scrub stale room index entry if the room hash expired via TTL.
      await this.redis.srem(this.key("rooms"), roomId);
      return;
    }

    const event = room ? this.createRoomDeleteEvent(roomId, room) : null;
    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return;
    }

    const participantIds = await this.redis.smembers(
      this.key("room", roomId, "participants"),
    );
    if (participantIds.length > 0) {
      const keysToDelete: string[] = [];
      for (const id of participantIds) {
        keysToDelete.push(this.key("room", roomId, "participant", id));
        keysToDelete.push(this.key("user", id, "room"));
        this.socketMap.delete(id);
      }
      await this.redis.del(...keysToDelete);
    }
    await this.redis.del(this.key("room", roomId, "participants"));
    await this.redis.srem(this.key("rooms"), roomId);
    await this.redis.del(this.key("room", roomId));

    if (event) {
      await this.emitAfterChange(event);
    }
  }

  async getAllRooms(): Promise<Room[]> {
    const roomIds = await this.redis.smembers(this.key("rooms"));
    if (roomIds.length === 0) {
      return [];
    }

    const rooms: Room[] = [];
    const expiredIds: string[] = [];

    // Process in bounded batches to avoid unbounded Redis command storms.
    for (let i = 0; i < roomIds.length; i += ROOM_FETCH_BATCH_SIZE) {
      const batch = roomIds.slice(i, i + ROOM_FETCH_BATCH_SIZE);
      const batchResults = await Promise.all(
        batch.map(async (roomId) => ({
          roomId,
          room: await this.getRoom(roomId),
        })),
      );
      for (const { roomId, room } of batchResults) {
        if (room) {
          rooms.push(room);
        } else {
          expiredIds.push(roomId);
        }
      }
    }

    if (expiredIds.length > 0) {
      await this.redis.srem(this.key("rooms"), ...expiredIds).catch(() => {});
    }

    return rooms;
  }

  async getRoomCount(): Promise<number> {
    if (typeof this.redis.scard === "function") {
      return await this.redis.scard(this.key("rooms"));
    }
    const roomIds = await this.redis.smembers(this.key("rooms"));
    return roomIds.length;
  }

  async roomExists(roomId: string): Promise<boolean> {
    const inSet = (await this.redis.sismember(this.key("rooms"), roomId)) === 1;
    if (!inSet) {
      return false;
    }

    // Verify backing hash still exists (not expired via TTL); lazily scrub zombie index.
    const roomKey = this.key("room", roomId);
    let alive: boolean;
    if (typeof this.redis.exists === "function") {
      alive = (await this.redis.exists(roomKey)) > 0;
    } else {
      const roomData = await this.redis.hgetall(roomKey);
      alive = Boolean(roomData && roomData.id);
    }

    if (!alive) {
      await this.redis.srem(this.key("rooms"), roomId).catch(() => {});
      return false;
    }
    return true;
  }

  async setUserRoom(userId: string, roomId: string): Promise<boolean> {
    const emitEvents = this.hasListeners();
    const event = emitEvents
      ? this.createUserBindRoomEvent(userId, roomId)
      : null;
    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return false;
    }

    const userKey = this.key("user", userId, "room");
    let result: "OK" | null;
    if (
      this.keyTtlSeconds > 0 &&
      typeof this.redis.expire === "function" &&
      this.redis.set.length !== 3
    ) {
      // Atomic SET key val EX ttl NX prevents immortal orphan lock on crash.
      result = await this.redis.set(
        userKey,
        roomId,
        "EX",
        this.keyTtlSeconds,
        "NX",
      );
    } else {
      result = await this.redis.set(userKey, roomId, "NX");
      if (result === "OK") {
        await this.applyTtl(userKey);
      }
    }

    if (result !== "OK") {
      return false;
    }

    if (event) {
      await this.emitAfterChange(event);
    }
    return true;
  }

  async getUserRoom(userId: string): Promise<string | null> {
    return await this.redis.get(this.key("user", userId, "room"));
  }

  async deleteUserRoom(userId: string): Promise<void> {
    const emitEvents = this.hasListeners();
    const roomId = emitEvents ? await this.getUserRoom(userId) : null;
    if (emitEvents && !roomId) return;

    const event =
      emitEvents && roomId
        ? this.createUserUnbindRoomEvent(userId, roomId)
        : null;
    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return;
    }

    await this.redis.del(this.key("user", userId, "room"));
    this.socketMap.delete(userId);

    if (event) {
      await this.emitAfterChange(event);
    }
  }

  async setParticipant(
    roomId: string,
    userId: string,
    participant: ParticipantInfo,
  ): Promise<boolean> {
    await this.subscriptionReady;

    const emitEvents = this.hasListeners();
    const event = emitEvents
      ? this.createParticipantJoinEvent(roomId, userId, participant)
      : null;
    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return false;
    }

    const participantKey = this.key("room", roomId, "participant", userId);
    const participantsSetKey = this.key("room", roomId, "participants");
    const participantData: Record<string, string> = {
      userId: participant.userId,
      userName: participant.userName,
      instanceId: this.instanceId,
    };
    if (participant.reconnectTokenHash) {
      participantData.reconnectTokenHash = participant.reconnectTokenHash;
    }
    await this.redis.hset(participantKey, participantData);
    await this.redis.sadd(participantsSetKey, userId);
    await this.applyTtl(
      participantKey,
      participantsSetKey,
      this.key("room", roomId),
      this.key("user", userId, "room"),
    );
    this.socketMap.set(userId, participant.socket);

    if (event) {
      await this.emitAfterChange(event);
    }
    return true;
  }

  async getParticipant(
    roomId: string,
    userId: string,
  ): Promise<ParticipantInfo | null> {
    await this.subscriptionReady;

    const participantData = (await this.redis.hgetall(
      this.key("room", roomId, "participant", userId),
    )) as unknown as RedisParticipantRecord;
    if (!participantData || !participantData.userId) {
      return null;
    }

    const socket = this.resolveParticipantSocket(
      userId,
      participantData.instanceId,
    );
    if (!socket) {
      return null;
    }

    return {
      userId: participantData.userId,
      userName: participantData.userName,
      socket,
      reconnectTokenHash: participantData.reconnectTokenHash,
    };
  }

  async isParticipantOwnedByThisInstance(
    roomId: string,
    userId: string,
  ): Promise<boolean> {
    const participantData = (await this.redis.hgetall(
      this.key("room", roomId, "participant", userId),
    )) as unknown as RedisParticipantRecord;
    if (!participantData || !participantData.userId) {
      return false;
    }
    return participantData.instanceId === this.instanceId;
  }

  async deleteParticipant(roomId: string, userId: string): Promise<void> {
    const emitEvents = this.hasListeners();
    const participant = emitEvents
      ? await this.getParticipant(roomId, userId)
      : null;
    if (emitEvents && !participant) return;

    const event = participant
      ? this.createParticipantLeaveEvent(roomId, userId, participant)
      : null;
    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return;
    }

    await this.redis.del(this.key("room", roomId, "participant", userId));
    await this.redis.srem(this.key("room", roomId, "participants"), userId);
    this.socketMap.delete(userId);

    if (event) {
      await this.emitAfterChange(event);
    }
  }

  async getAllParticipants(
    roomId: string,
  ): Promise<Map<string, ParticipantInfo>> {
    await this.subscriptionReady;

    const participantIds = await this.redis.smembers(
      this.key("room", roomId, "participants"),
    );

    if (participantIds.length === 0) {
      return new Map();
    }

    const pipeline = this.redis.pipeline();
    for (const userId of participantIds) {
      pipeline.hgetall(this.key("room", roomId, "participant", userId));
    }
    const results = await pipeline.exec();

    const participants = new Map<string, ParticipantInfo>();
    const expiredParticipantIds: string[] = [];

    if (!results) {
      return participants;
    }

    for (let i = 0; i < participantIds.length; i++) {
      const userId = participantIds[i];
      const [err, participantData] = results[i] as [
        Error | null,
        RedisParticipantRecord | null,
      ];

      if (err || !participantData || !participantData.userId) {
        if (!err) {
          expiredParticipantIds.push(userId);
        }
        continue;
      }

      const socket = this.resolveParticipantSocket(
        userId,
        participantData.instanceId,
      );
      if (!socket) {
        continue;
      }

      participants.set(userId, {
        userId: participantData.userId,
        userName: participantData.userName,
        socket,
        reconnectTokenHash: participantData.reconnectTokenHash,
      });
    }

    if (expiredParticipantIds.length > 0) {
      await this.redis
        .srem(this.key("room", roomId, "participants"), ...expiredParticipantIds)
        .catch(() => {});
    }

    return participants;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.socketMap.clear();
    this.subscriber.removeListener("message", this.handleRemoteMessage);

    await this.shutdownClients();
  }

  private async shutdownClients(): Promise<void> {
    const closeWithTimeout = async (
      client: RedisClientLike,
      doUnsubscribe: boolean,
    ): Promise<void> => {
      const graceful = async () => {
        if (doUnsubscribe) {
          try {
            await this.subscriptionReady;
          } catch {
            // Ignore setup failures during shutdown.
          }
          try {
            await client.unsubscribe(this.signalChannel);
          } catch {
            // Ignore unsubscribe failures during shutdown.
          }
        }
        try {
          await client.quit();
        } catch {
          // Ignore quit failures during shutdown.
        }
      };

      let timer: ReturnType<typeof setTimeout> | null = null;
      const timeout = new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          try {
            client.disconnect?.();
          } catch {
            // Ignore disconnect errors.
          }
          resolve();
        }, 500);
        (timer as { unref?: () => void }).unref?.();
      });

      await Promise.race([graceful(), timeout]);
      if (timer !== null) {
        clearTimeout(timer);
      }
    };

    await closeWithTimeout(this.subscriber, true);
    if (this.closeClientOnClose) {
      await closeWithTimeout(this.redis, false);
    }
  }
}
