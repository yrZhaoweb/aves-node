/**
 * aves-node - WebRTC signaling server library
 *
 * Main exports for the aves-node package
 */

// Main server class
export { AvesServer, redactSensitive } from "./core/AvesServer";

// Core components (for advanced usage)
export { AvesError } from "./core/AvesError";
export type { AvesErrorCode } from "./core/AvesError";
export { RoomManager } from "./core/RoomManager";
export type { JoinRoomOutcome } from "./core/RoomManager";
export { SignalingHandler } from "./core/SignalingHandler";
export { RateLimiter } from "./core/RateLimiter";

// Storage interfaces and implementations
export type { IDataStorage } from "./storage/IDataStorage";
export { BaseStorage } from "./storage/BaseStorage";
export { MemoryStorage } from "./storage/MemoryStorage";
export { RedisStorage } from "./storage/RedisStorage";
export type { RedisStorageOptions } from "./storage/RedisStorage";
export { MongoStorage } from "./storage/MongoStorage";
export type { MongoStorageOptions } from "./storage/MongoStorage";

// Storage events for user-defined persistence
export type {
  DataChangeType,
  DataChangeEvent,
  RoomCreateEvent,
  RoomUpdateEvent,
  RoomDeleteEvent,
  ParticipantJoinEvent,
  ParticipantLeaveEvent,
  UserBindRoomEvent,
  UserUnbindRoomEvent,
  StorageEvent,
  RoomData,
  ParticipantData,
  BeforeChangeCallback,
  AfterChangeCallback,
  IStorageEventListener,
} from "./storage/StorageEvents";
export { toRoomData, toParticipantData } from "./storage/StorageEvents";

// Type definitions
export type {
  Participant,
  AuthContext,
  AuthResult,
  RoomActionContext,
  RateLimitConfig,
  AvesServerConfig,
  AvesLogger,
  HealthStatus,
  ServerMetrics,
  MongoConfig,
  MongoClientLike,
  MongoCollectionLike,
  MongoCursorLike,
  MongoDbLike,
  RedisClientLike,
  RedisConfig,
  RedisMessageListener,
  RedisPipelineLike,
  RoomInfo,
  ParticipantInfo,
  Room,
  CreateRoomOptions,
  InboundSignalingMessage,
  OutboundSignalingMessage,
  SignalingMessage,
  SignalingErrorCode,
  SignalingErrorStage,
  SignalingErrorPayload,
  RTCSessionDescriptionInit,
  RTCIceCandidateInit,
} from "./types/types";
