import { AvesError } from "./AvesError";
import { RoomManager } from "./RoomManager";
import {
  SignalingMessage,
  RTCSessionDescriptionInit,
  RTCIceCandidateInit,
} from "../types/types";

const MAX_PEER_ID_LENGTH = 128;
const MAX_SDP_LENGTH = 65_536;
const MAX_CANDIDATE_LENGTH = 2_048;
const MAX_SDP_MID_LENGTH = 256;
const MAX_USERNAME_FRAGMENT_LENGTH = 256;

/**
 * SignalingHandler processes, sanitizes, and forwards WebRTC signaling messages
 * between participants in a room.
 */
export class SignalingHandler {
  private roomManager: RoomManager;
  private errorCallbacks = new Set<(error: AvesError) => void>();

  constructor(roomManager: RoomManager) {
    this.roomManager = roomManager;
  }

  /**
   * Register a callback for SignalingHandler-level errors
   * (e.g. invalid offer/answer/ICE candidate received).
   */
  onError(callback: (error: AvesError) => void): void {
    this.errorCallbacks.add(callback);
  }

  private emitError(error: AvesError): void {
    this.errorCallbacks.forEach((cb) => cb(error));
  }

  /**
   * Handle and forward an offer message to the target peer.
   */
  async handleOffer(
    fromId: string,
    targetId: string,
    offer: RTCSessionDescriptionInit,
    knownRoomId?: string,
  ): Promise<void> {
    if (!this.validateOffer(offer)) {
      this.emitError(
        new AvesError({ message: `Invalid offer from ${fromId} to ${targetId}`, code: "INVALID_MESSAGE", stage: "signaling", retryable: false }),
      );
      return;
    }
    // Forward only whitelisted SDP fields to prevent payload smuggling/amplification.
    const sanitizedOffer: RTCSessionDescriptionInit = {
      type: "offer",
      sdp: offer.sdp,
    };
    await this.forwardMessage(
      targetId,
      {
        type: "offer",
        fromId,
        targetId,
        offer: sanitizedOffer,
      },
      knownRoomId,
    );
  }

  /**
   * Handle and forward an answer message to the target peer.
   */
  async handleAnswer(
    fromId: string,
    targetId: string,
    answer: RTCSessionDescriptionInit,
    knownRoomId?: string,
  ): Promise<void> {
    if (!this.validateAnswer(answer)) {
      this.emitError(
        new AvesError({ message: `Invalid answer from ${fromId} to ${targetId}`, code: "INVALID_MESSAGE", stage: "signaling", retryable: false }),
      );
      return;
    }
    const sanitizedAnswer: RTCSessionDescriptionInit = {
      type: "answer",
      sdp: answer.sdp,
    };
    await this.forwardMessage(
      targetId,
      {
        type: "answer",
        fromId,
        targetId,
        answer: sanitizedAnswer,
      },
      knownRoomId,
    );
  }

  /**
   * Handle and forward an ICE candidate to the target peer.
   */
  async handleIceCandidate(
    fromId: string,
    targetId: string,
    candidate: RTCIceCandidateInit,
    knownRoomId?: string,
  ): Promise<void> {
    if (!this.validateIceCandidate(candidate)) {
      this.emitError(
        new AvesError({ message: `Invalid ICE candidate from ${fromId} to ${targetId}`, code: "INVALID_MESSAGE", stage: "signaling", retryable: false }),
      );
      return;
    }
    const sanitizedCandidate: RTCIceCandidateInit = {
      candidate: candidate.candidate,
      ...(candidate.sdpMid !== undefined ? { sdpMid: candidate.sdpMid } : {}),
      ...(candidate.sdpMLineIndex !== undefined
        ? { sdpMLineIndex: candidate.sdpMLineIndex }
        : {}),
      ...(candidate.usernameFragment !== undefined
        ? { usernameFragment: candidate.usernameFragment }
        : {}),
    };
    await this.forwardMessage(
      targetId,
      {
        type: "ice-candidate",
        fromId,
        targetId,
        candidate: sanitizedCandidate,
      },
      knownRoomId,
    );
  }

  /**
   * Common logic to forward a signaling message to target user.
   */
  private async forwardMessage(
    targetId: string,
    message: SignalingMessage,
    knownRoomId?: string,
  ): Promise<void> {
    await this.roomManager.sendToUser(targetId, message, knownRoomId);
  }

  /**
   * Validate a signaling message has all required fields.
   */
  validateSignalingMessage(message: unknown): boolean {
    if (!message || typeof message !== "object") {
      return false;
    }

    const msg = message as Record<string, unknown>;
    if (!this.validatePeerIds(msg.fromId, msg.targetId)) {
      return false;
    }

    switch (msg.type) {
      case "offer":
        return this.validateOffer(msg.offer);
      case "answer":
        return this.validateAnswer(msg.answer);
      case "ice-candidate":
        return this.validateIceCandidate(msg.candidate);
      default:
        return false;
    }
  }

  private validatePeerIds(fromId: unknown, targetId: unknown): boolean {
    return (
      typeof fromId === "string" &&
      fromId.trim().length > 0 &&
      fromId.length <= MAX_PEER_ID_LENGTH &&
      typeof targetId === "string" &&
      targetId.trim().length > 0 &&
      targetId.length <= MAX_PEER_ID_LENGTH
    );
  }

  /**
   * Validate a session description (offer or answer) has required fields.
   */
  private validateSessionDescription(
    description: unknown,
    expectedType: "offer" | "answer",
  ): boolean {
    if (!description || typeof description !== "object") {
      return false;
    }

    const record = description as Record<string, unknown>;
    return !!(
      record.type === expectedType &&
      typeof record.sdp === "string" &&
      record.sdp.length > 0 &&
      record.sdp.length <= MAX_SDP_LENGTH
    );
  }

  private validateOffer(offer: unknown): boolean {
    return this.validateSessionDescription(offer, "offer");
  }

  private validateAnswer(answer: unknown): boolean {
    return this.validateSessionDescription(answer, "answer");
  }

  /**
   * Validate an ICE candidate has required fields.
   */
  private validateIceCandidate(candidate: unknown): boolean {
    if (!candidate || typeof candidate !== "object") {
      return false;
    }

    const record = candidate as Record<string, unknown>;
    const sdpMid = record.sdpMid;
    const sdpMLineIndex = record.sdpMLineIndex;
    const usernameFragment = record.usernameFragment;

    return !!(
      typeof record.candidate === "string" &&
      record.candidate.length > 0 &&
      record.candidate.length <= MAX_CANDIDATE_LENGTH &&
      (sdpMid === undefined ||
        sdpMid === null ||
        (typeof sdpMid === "string" && sdpMid.length <= MAX_SDP_MID_LENGTH)) &&
      (sdpMLineIndex === undefined ||
        sdpMLineIndex === null ||
        (typeof sdpMLineIndex === "number" &&
          Number.isInteger(sdpMLineIndex) &&
          sdpMLineIndex >= 0 &&
          sdpMLineIndex <= 1024)) &&
      (usernameFragment === undefined ||
        usernameFragment === null ||
        (typeof usernameFragment === "string" &&
          usernameFragment.length <= MAX_USERNAME_FRAGMENT_LENGTH))
    );
  }
}
