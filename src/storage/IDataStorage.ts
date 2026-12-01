import type { WebSocket } from "ws";
import { Room, ParticipantInfo } from "../types/types";

export interface IDataStorage {
  setRoom(roomId: string, room: Room): Promise<void>;
  getRoom(roomId: string): Promise<Room | null>;
  deleteRoom(roomId: string): Promise<void>;
  getAllRooms(): Promise<Room[]>;
  roomExists(roomId: string): Promise<boolean>;
  /** Lightweight room count for O(1) health checks without loading all rooms. */
  getRoomCount?(): Promise<number>;
  /** Persist the timestamp when a room became empty (used by roomTimeout cleanup). */
  markRoomEmpty?(roomId: string, timestamp: number): Promise<void>;

  /**
   * Atomically bind a user to a room.
   * Returns true if the binding was created; false if the user is already
   * bound to a room (the binding was not created).
   */
  setUserRoom(userId: string, roomId: string): Promise<boolean>;
  getUserRoom(userId: string): Promise<string | null>;
  deleteUserRoom(userId: string): Promise<void>;

  setParticipant(
    roomId: string,
    userId: string,
    participant: ParticipantInfo,
  ): Promise<boolean>;
  getParticipant(
    roomId: string,
    userId: string,
  ): Promise<ParticipantInfo | null>;
  deleteParticipant(roomId: string, userId: string): Promise<void>;
  getAllParticipants(roomId: string): Promise<Map<string, ParticipantInfo>>;

  /**
   * Returns true if the stored participant record currently belongs to this
   * server instance (used to avoid evicting users who reconnected to another
   * instance during a disconnect grace window).
   */
  isParticipantOwnedByThisInstance?(
    roomId: string,
    userId: string,
  ): Promise<boolean>;

  /**
   * Release a stale local WebSocket reference without touching remote state
   * (e.g. when a socket closes or a participant migrated to another instance).
   */
  unbindLocalSocket?(userId: string, socket?: WebSocket): void;

  /**
   * Refresh TTL for an active room and/or user binding in TTL-backed stores.
   */
  refreshTtl?(roomId: string, userId?: string): Promise<void>;

  close?(): void | Promise<void>;
}
