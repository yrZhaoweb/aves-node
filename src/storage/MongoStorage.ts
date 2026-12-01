import { WebSocket } from "ws";
import * as crypto from "crypto";
import type {
  MongoClientLike,
  MongoCollectionLike,
  MongoDbLike,
  ParticipantInfo,
  Room,
} from "../types/types";
import { BaseStorage } from "./BaseStorage";

interface MongoRoomDocument {
  _id: string;
  id: string;
  name?: string;
  maxCapacity?: number;
  password?: string;
  createdAt: number;
  lastEmptyAt?: number;
}

interface MongoUserRoomDocument {
  _id: string;
  userId: string;
  roomId: string;
}

interface MongoParticipantDocument {
  _id: string;
  roomId: string;
  userId: string;
  userName: string;
  instanceId: string;
  reconnectTokenHash?: string;
}

function assertValidMongoKey(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.length === 0) {
    throw new Error(`Invalid ${fieldName}: expected non-empty string`);
  }
  return value;
}

export interface MongoStorageOptions {
  collectionPrefix?: string;
  client?: Pick<MongoClientLike, "close">;
  closeClientOnClose?: boolean;
  ready?: Promise<unknown>;
}

export class MongoStorage extends BaseStorage {
  private readonly rooms: MongoCollectionLike<MongoRoomDocument>;
  private readonly userRooms: MongoCollectionLike<MongoUserRoomDocument>;
  private readonly participants: MongoCollectionLike<MongoParticipantDocument>;
  private readonly socketMap = new Map<string, WebSocket>();
  private readonly instanceId = crypto.randomUUID();
  private readonly client?: Pick<MongoClientLike, "close">;
  private readonly closeClientOnClose: boolean;
  private readonly ready: Promise<unknown>;
  private indexesReady: Promise<void> | null = null;
  private closed = false;

  constructor(db: MongoDbLike, options: MongoStorageOptions = {}) {
    super();

    const prefix = options.collectionPrefix ?? "aves";
    this.rooms = db.collection<MongoRoomDocument>(`${prefix}_rooms`);
    this.userRooms = db.collection<MongoUserRoomDocument>(
      `${prefix}_user_rooms`,
    );
    this.participants = db.collection<MongoParticipantDocument>(
      `${prefix}_participants`,
    );
    this.client = options.client;
    this.closeClientOnClose = options.closeClientOnClose ?? false;
    this.ready = options.ready ?? Promise.resolve();
  }

  private async ensureReady(): Promise<void> {
    await this.ready;
    if (!this.indexesReady) {
      this.indexesReady = this.ensureIndexes().catch((error) => {
        // Clear cached rejected promise so transient startup failures can recover.
        this.indexesReady = null;
        throw error;
      });
    }
    await this.indexesReady;
  }

  private async ensureIndexes(): Promise<void> {
    await Promise.all([
      this.userRooms.createIndex({ roomId: 1 }),
      this.participants.createIndex({ roomId: 1 }),
    ]);
  }

  async markRoomEmpty(roomId: string, timestamp: number): Promise<void> {
    const safeRoomId = assertValidMongoKey(roomId, "roomId");
    await this.ensureReady();
    const existing = await this.rooms.findOne({ _id: safeRoomId });
    if (!existing) return;
    await this.rooms.replaceOne(
      { _id: safeRoomId },
      { ...existing, lastEmptyAt: timestamp },
      { upsert: false },
    );
  }

  unbindLocalSocket(userId: string, socket?: WebSocket): void {
    if (!socket || this.socketMap.get(userId) === socket) {
      this.socketMap.delete(userId);
    }
  }

  async setRoom(roomId: string, room: Room): Promise<void> {
    const safeRoomId = assertValidMongoKey(roomId, "roomId");
    const emitEvents = this.hasListeners();
    const existing = emitEvents ? await this.getRoom(safeRoomId) : null;
    const event = emitEvents
      ? existing
        ? this.createRoomUpdateEvent(safeRoomId, existing, room)
        : this.createRoomCreateEvent(safeRoomId, room)
      : null;

    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return;
    }

    await this.ensureReady();
    await this.rooms.replaceOne(
      { _id: safeRoomId },
      {
        _id: safeRoomId,
        id: room.id,
        name: room.name,
        maxCapacity: room.maxCapacity,
        password: room.password,
        createdAt: room.createdAt,
        lastEmptyAt: room.lastEmptyAt,
      },
      { upsert: true },
    );
    if (event) {
      await this.emitAfterChange(event);
    }
  }

  async getRoom(roomId: string): Promise<Room | null> {
    if (typeof roomId !== "string" || roomId.length === 0) {
      return null;
    }
    await this.ensureReady();
    const room = await this.rooms.findOne({ _id: roomId });
    if (!room) {
      return null;
    }

    return {
      id: room.id,
      name: room.name,
      maxCapacity: room.maxCapacity,
      password: room.password,
      participants: await this.getAllParticipants(roomId),
      createdAt: room.createdAt,
      lastEmptyAt: room.lastEmptyAt,
    };
  }

  async deleteRoom(roomId: string): Promise<void> {
    if (typeof roomId !== "string" || roomId.length === 0) {
      return;
    }
    const emitEvents = this.hasListeners();
    const room = emitEvents ? await this.getRoom(roomId) : null;
    if (emitEvents && !room) return;

    const event = room ? this.createRoomDeleteEvent(roomId, room) : null;
    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return;
    }

    await this.ensureReady();
    const existingParticipants = await this.participants
      .find({ roomId })
      .toArray();
    for (const p of existingParticipants) {
      this.socketMap.delete(p.userId);
    }
    await this.participants.deleteMany({ roomId });
    await this.userRooms.deleteMany({ roomId });
    await this.rooms.deleteOne({ _id: roomId });
    if (event) {
      await this.emitAfterChange(event);
    }
  }

  async getAllRooms(): Promise<Room[]> {
    await this.ensureReady();
    // Single bulk query for rooms + single bulk query for participants (O(2) instead of 2N+1).
    const [roomDocuments, participantDocuments] = await Promise.all([
      this.rooms.find({}).toArray(),
      this.participants.find({}).toArray(),
    ]);

    const participantsByRoom = new Map<string, Map<string, ParticipantInfo>>();
    for (const doc of participantDocuments) {
      const resolved = this.resolveParticipant(doc);
      if (!resolved) continue;
      let map = participantsByRoom.get(doc.roomId);
      if (!map) {
        map = new Map();
        participantsByRoom.set(doc.roomId, map);
      }
      map.set(doc.userId, resolved);
    }

    return roomDocuments.map((room) => ({
      id: room.id,
      name: room.name,
      maxCapacity: room.maxCapacity,
      password: room.password,
      participants: participantsByRoom.get(room.id) ?? new Map(),
      createdAt: room.createdAt,
      lastEmptyAt: room.lastEmptyAt,
    }));
  }

  async getRoomCount(): Promise<number> {
    await this.ensureReady();
    if (typeof this.rooms.countDocuments === "function") {
      return await this.rooms.countDocuments({});
    }
    const roomDocuments = await this.rooms.find({}).toArray();
    return roomDocuments.length;
  }

  async roomExists(roomId: string): Promise<boolean> {
    if (typeof roomId !== "string" || roomId.length === 0) {
      return false;
    }
    await this.ensureReady();
    return (await this.rooms.findOne({ _id: roomId })) !== null;
  }

  async setUserRoom(userId: string, roomId: string): Promise<boolean> {
    const safeUserId = assertValidMongoKey(userId, "userId");
    const safeRoomId = assertValidMongoKey(roomId, "roomId");

    const emitEvents = this.hasListeners();
    const event = emitEvents
      ? this.createUserBindRoomEvent(safeUserId, safeRoomId)
      : null;
    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return false;
    }

    await this.ensureReady();
    const result = await this.userRooms.updateOne(
      { _id: safeUserId },
      {
        $setOnInsert: {
          _id: safeUserId,
          userId: safeUserId,
          roomId: safeRoomId,
        },
      },
      { upsert: true },
    );

    if ((result.upsertedCount ?? 0) !== 1) {
      return false;
    }

    if (event) {
      await this.emitAfterChange(event);
    }
    return true;
  }

  async getUserRoom(userId: string): Promise<string | null> {
    if (typeof userId !== "string" || userId.length === 0) {
      return null;
    }
    await this.ensureReady();
    const binding = await this.userRooms.findOne({ _id: userId });
    return binding?.roomId ?? null;
  }

  async deleteUserRoom(userId: string): Promise<void> {
    if (typeof userId !== "string" || userId.length === 0) {
      return;
    }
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

    await this.ensureReady();
    await this.userRooms.deleteOne({ _id: userId });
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
    const safeRoomId = assertValidMongoKey(roomId, "roomId");
    const safeUserId = assertValidMongoKey(userId, "userId");

    const emitEvents = this.hasListeners();
    const event = emitEvents
      ? this.createParticipantJoinEvent(safeRoomId, safeUserId, participant)
      : null;
    if (event) {
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return false;
    }

    await this.ensureReady();
    await this.participants.replaceOne(
      { _id: this.participantId(safeRoomId, safeUserId) },
      {
        _id: this.participantId(safeRoomId, safeUserId),
        roomId: safeRoomId,
        userId: participant.userId,
        userName: participant.userName,
        instanceId: this.instanceId,
        reconnectTokenHash: participant.reconnectTokenHash,
      },
      { upsert: true },
    );
    this.socketMap.set(safeUserId, participant.socket);
    if (event) {
      await this.emitAfterChange(event);
    }
    return true;
  }

  async getParticipant(
    roomId: string,
    userId: string,
  ): Promise<ParticipantInfo | null> {
    if (
      typeof roomId !== "string" ||
      roomId.length === 0 ||
      typeof userId !== "string" ||
      userId.length === 0
    ) {
      return null;
    }
    await this.ensureReady();
    const participant = await this.participants.findOne({
      _id: this.participantId(roomId, userId),
    });
    if (!participant) {
      return null;
    }

    return this.resolveParticipant(participant);
  }

  async isParticipantOwnedByThisInstance(
    roomId: string,
    userId: string,
  ): Promise<boolean> {
    if (
      typeof roomId !== "string" ||
      roomId.length === 0 ||
      typeof userId !== "string" ||
      userId.length === 0
    ) {
      return false;
    }
    await this.ensureReady();
    const participant = await this.participants.findOne({
      _id: this.participantId(roomId, userId),
    });
    return Boolean(participant && participant.instanceId === this.instanceId);
  }

  async deleteParticipant(roomId: string, userId: string): Promise<void> {
    if (
      typeof roomId !== "string" ||
      roomId.length === 0 ||
      typeof userId !== "string" ||
      userId.length === 0
    ) {
      return;
    }

    await this.ensureReady();
    const doc = await this.participants.findOne({
      _id: this.participantId(roomId, userId),
    });
    if (!doc) {
      this.socketMap.delete(userId);
      return;
    }

    const emitEvents = this.hasListeners();
    if (emitEvents) {
      const socket =
        this.socketMap.get(userId) ??
        ({ readyState: WebSocket.CLOSED } as unknown as WebSocket);
      const event = this.createParticipantLeaveEvent(roomId, userId, {
        userId: doc.userId,
        userName: doc.userName,
        socket,
        reconnectTokenHash: doc.reconnectTokenHash,
      });
      const shouldProceed = await this.emitBeforeChange(event);
      if (!shouldProceed) return;

      await this.participants.deleteOne({
        _id: this.participantId(roomId, userId),
      });
      this.socketMap.delete(userId);
      await this.emitAfterChange(event);
      return;
    }

    await this.participants.deleteOne({
      _id: this.participantId(roomId, userId),
    });
    this.socketMap.delete(userId);
  }

  async getAllParticipants(
    roomId: string,
  ): Promise<Map<string, ParticipantInfo>> {
    if (typeof roomId !== "string" || roomId.length === 0) {
      return new Map();
    }
    await this.ensureReady();
    const participantDocuments = await this.participants
      .find({ roomId })
      .toArray();
    const participants = new Map<string, ParticipantInfo>();

    for (const participant of participantDocuments) {
      const resolved = this.resolveParticipant(participant);
      if (resolved) {
        participants.set(participant.userId, resolved);
      }
    }

    return participants;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }

    this.closed = true;
    this.socketMap.clear();

    if (this.closeClientOnClose && this.client) {
      await this.client.close();
    }
  }

  private participantId(roomId: string, userId: string): string {
    return `${roomId}:${userId}`;
  }

  private resolveParticipant(
    participant: MongoParticipantDocument,
  ): ParticipantInfo | null {
    if (participant.instanceId !== this.instanceId) {
      return null;
    }

    // Return participant even when socket is closing/closed so disconnect
    // grace-window reconnect and cleanup work reliably; delivery paths still
    // gate sends on socket.readyState === WebSocket.OPEN.
    const socket = this.socketMap.get(participant.userId);
    if (!socket) {
      return null;
    }

    return {
      userId: participant.userId,
      userName: participant.userName,
      socket,
      reconnectTokenHash: participant.reconnectTokenHash,
    };
  }
}
