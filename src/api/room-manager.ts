import { randomBytes, randomInt, randomUUID, scryptSync, timingSafeEqual } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import type {
  Participant,
  PreCreatedRoomData,
  Room,
  RoomConfig,
  ServerStats,
  WaitingParticipant,
} from "./types.js";

const PASSWORD_HASH_PREFIX = "scrypt";
const SCRYPT_KEY_LENGTH = 64;

export function hashPassword(password: string): string {
  const salt = randomBytes(16);
  const derived = scryptSync(password, salt, SCRYPT_KEY_LENGTH);
  return `${PASSWORD_HASH_PREFIX}:${salt.toString("hex")}:${derived.toString("hex")}`;
}

export function verifyPasswordHash(password: string | undefined, stored: string): boolean {
  if (password === undefined) return false;

  const parts = stored.split(":");
  if (parts.length === 3 && parts[0] === PASSWORD_HASH_PREFIX) {
    const salt = Buffer.from(parts[1] as string, "hex");
    const expected = Buffer.from(parts[2] as string, "hex");
    if (expected.length !== SCRYPT_KEY_LENGTH) return false;
    const derived = scryptSync(password, salt, SCRYPT_KEY_LENGTH);
    return timingSafeEqual(derived, expected);
  }

  // Legacy plaintext values (migrated to hashed values on load)
  const a = Buffer.from(password);
  const b = Buffer.from(stored);
  return a.length === b.length && timingSafeEqual(a, b);
}

function isPasswordHash(value: string): boolean {
  return value.startsWith(`${PASSWORD_HASH_PREFIX}:`);
}

function timingSafeStringEqual(a: string, b: string): boolean {
  const bufferA = Buffer.from(a);
  const bufferB = Buffer.from(b);
  return bufferA.length === bufferB.length && timingSafeEqual(bufferA, bufferB);
}

export class RoomManager {
  private rooms: Map<string, Room> = new Map();
  private startTime = Date.now();
  private peakParticipants = 0;
  private readonly defaultMaxParticipants = 8;
  private readonly persistencePath: string;
  private readonly maxLatentRooms: number;
  private readonly latentRoomMaxAgeMs: number;

  constructor(options?: {
    persistencePath?: string;
    maxLatentRooms?: number;
    latentRoomMaxAgeHours?: number;
  }) {
    this.persistencePath = options?.persistencePath ?? "data/rooms.json";
    this.maxLatentRooms = options?.maxLatentRooms ?? 10;
    this.latentRoomMaxAgeMs = (options?.latentRoomMaxAgeHours ?? 24) * 60 * 60 * 1000;
    this.loadPreCreatedRooms();
  }

  getRoom(roomId: string): Room | undefined {
    return this.rooms.get(roomId);
  }

  createRoom(roomId: string, config?: RoomConfig): Room {
    const room: Room = {
      id: roomId,
      participants: new Map(),
      waitingRoom: new Map(),
      password: config?.password ? hashPassword(config.password) : undefined,
      isLocked: false,
      hostId: null,
      createdAt: Date.now(),
      maxParticipants: config?.maxParticipants ?? this.defaultMaxParticipants,
      title: config?.title,
      scheduledStart: config?.scheduledStart,
      scheduledEnd: config?.scheduledEnd,
    };
    this.rooms.set(roomId, room);
    return room;
  }

  preCreateRoom(options?: {
    roomId?: string;
    password?: string;
    maxParticipants?: number;
    title?: string;
    scheduledStart?: number;
    scheduledEnd?: number;
  }): {
    roomId: string;
    creatorToken: string;
    title?: string;
    scheduledStart?: number;
    scheduledEnd?: number;
  } | null {
    // Count existing latent (empty pre-created) rooms
    const latentCount = this.getLatentRoomCount();
    if (latentCount >= this.maxLatentRooms) {
      return null;
    }

    const roomId = options?.roomId ?? this.generateRoomId();
    if (this.rooms.has(roomId)) {
      return null;
    }

    const creatorToken = randomUUID();
    const room: Room = {
      id: roomId,
      participants: new Map(),
      waitingRoom: new Map(),
      password: options?.password ? hashPassword(options.password) : undefined,
      isLocked: false,
      hostId: null,
      createdAt: Date.now(),
      maxParticipants: options?.maxParticipants ?? this.defaultMaxParticipants,
      creatorToken,
      isPreCreated: true,
      title: options?.title,
      scheduledStart: options?.scheduledStart,
      scheduledEnd: options?.scheduledEnd,
    };

    this.rooms.set(roomId, room);
    this.persistPreCreatedRooms();

    return {
      roomId,
      creatorToken,
      title: room.title,
      scheduledStart: room.scheduledStart,
      scheduledEnd: room.scheduledEnd,
    };
  }

  validateCreatorToken(roomId: string, token: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room?.creatorToken) return false;
    return timingSafeStringEqual(room.creatorToken, token);
  }

  private getLatentRoomCount(): number {
    let count = 0;
    for (const room of this.rooms.values()) {
      if (room.isPreCreated && room.participants.size === 0) {
        count++;
      }
    }
    return count;
  }

  private generateRoomId(): string {
    // Unambiguous alphabet (no 0/O, 1/I) that matches the client-side validation rules
    const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

    for (let attempt = 0; attempt < 20; attempt++) {
      let id = "";
      for (let i = 0; i < 6; i++) {
        id += alphabet[randomInt(alphabet.length)];
      }
      if (!this.rooms.has(id)) return id;
    }

    // Practically unreachable, but never return an unusable ID
    return randomUUID().replace(/-/g, "").slice(0, 6).toUpperCase();
  }

  private loadPreCreatedRooms(): void {
    try {
      if (!existsSync(this.persistencePath)) return;
      const data = readFileSync(this.persistencePath, "utf-8");
      const rooms: PreCreatedRoomData[] = JSON.parse(data);

      let needsRepersist = false;

      for (const roomData of rooms) {
        // Skip rooms that have exceeded the latent max age
        if (Date.now() - roomData.createdAt > this.latentRoomMaxAgeMs) continue;

        // Migrate legacy plaintext passwords to hashed values at rest
        let password = roomData.password;
        if (password && !isPasswordHash(password)) {
          password = hashPassword(password);
          needsRepersist = true;
        }

        const room: Room = {
          id: roomData.roomId,
          participants: new Map(),
          waitingRoom: new Map(),
          password,
          isLocked: false,
          hostId: null,
          createdAt: roomData.createdAt,
          maxParticipants: roomData.maxParticipants,
          creatorToken: roomData.creatorToken,
          isPreCreated: true,
          title: roomData.title,
          scheduledStart: roomData.scheduledStart,
          scheduledEnd: roomData.scheduledEnd,
        };
        this.rooms.set(roomData.roomId, room);
      }

      if (needsRepersist) this.persistPreCreatedRooms();
    } catch {
      // File doesn't exist or is invalid — start fresh
    }
  }

  private persistPreCreatedRooms(): void {
    const preCreated: PreCreatedRoomData[] = [];
    for (const room of this.rooms.values()) {
      if (room.isPreCreated && room.creatorToken) {
        preCreated.push({
          roomId: room.id,
          password: room.password,
          creatorToken: room.creatorToken,
          createdAt: room.createdAt,
          maxParticipants: room.maxParticipants,
          title: room.title,
          scheduledStart: room.scheduledStart,
          scheduledEnd: room.scheduledEnd,
        });
      }
    }

    try {
      const dir = dirname(this.persistencePath);
      if (!existsSync(dir)) {
        mkdirSync(dir, { recursive: true, mode: 0o700 });
      }
      // Write to a temporary file and rename atomically so a crash mid-write
      // cannot corrupt the persisted rooms file. The file contains bearer
      // credentials (creator tokens), so keep it readable only by the owner.
      const tempPath = `${this.persistencePath}.${process.pid}.tmp`;
      writeFileSync(tempPath, JSON.stringify(preCreated, null, 2), { mode: 0o600 });
      renameSync(tempPath, this.persistencePath);
    } catch (error) {
      console.error("Failed to persist pre-created rooms:", error);
    }
  }

  getOrCreateRoom(roomId: string, config?: RoomConfig): Room {
    const existing = this.getRoom(roomId);
    if (existing) return existing;
    return this.createRoom(roomId, config);
  }

  validatePassword(roomId: string, password?: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return true; // Room doesn't exist yet, will be created
    if (!room.password) return true; // No password required
    return verifyPasswordHash(password, room.password);
  }

  addToWaitingRoom(roomId: string, participant: WaitingParticipant): boolean {
    const room = this.getOrCreateRoom(roomId);
    if (room.participants.size >= room.maxParticipants) {
      return false;
    }
    room.waitingRoom.set(participant.id, participant);
    return true;
  }

  admitFromWaitingRoom(roomId: string, participantId: string): WaitingParticipant | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;

    const participant = room.waitingRoom.get(participantId);
    if (participant) {
      room.waitingRoom.delete(participantId);
    }
    return participant;
  }

  rejectFromWaitingRoom(roomId: string, participantId: string): WaitingParticipant | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;

    const participant = room.waitingRoom.get(participantId);
    if (participant) {
      room.waitingRoom.delete(participantId);
    }
    return participant;
  }

  addParticipant(roomId: string, participant: Participant, isHost = false): boolean {
    const room = this.getOrCreateRoom(roomId);

    if (room.participants.size >= room.maxParticipants) {
      return false;
    }

    // First participant becomes host, unless the room is pre-created and
    // waiting for its creator (host privileges require the creator token)
    if (isHost || (room.participants.size === 0 && !room.isPreCreated)) {
      room.hostId = participant.id;
      participant.isModerator = true;
    }

    room.participants.set(participant.id, participant);

    // Update peak participants
    const currentTotal = this.getTotalParticipants();
    if (currentTotal > this.peakParticipants) {
      this.peakParticipants = currentTotal;
    }

    return true;
  }

  removeParticipant(roomId: string, participantId: string): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    room.participants.delete(participantId);

    // If host left, assign new host
    if (room.hostId === participantId && room.participants.size > 0) {
      const newHost = room.participants.values().next().value;
      if (newHost) {
        room.hostId = newHost.id;
        newHost.isModerator = true;
      }
    }

    if (room.participants.size === 0 && !room.isPreCreated) {
      this.rooms.delete(roomId);
    }
  }

  updateParticipant(roomId: string, participantId: string, updates: Partial<Participant>): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    const participant = room.participants.get(participantId);
    if (participant) {
      Object.assign(participant, updates);
    }
  }

  lockRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room) {
      room.isLocked = true;
    }
  }

  unlockRoom(roomId: string): void {
    const room = this.rooms.get(roomId);
    if (room) {
      room.isLocked = false;
    }
  }

  isRoomLocked(roomId: string): boolean {
    const room = this.rooms.get(roomId);
    return room?.isLocked ?? false;
  }

  getParticipants(roomId: string): Participant[] {
    const room = this.rooms.get(roomId);
    return room ? Array.from(room.participants.values()) : [];
  }

  getWaitingParticipants(roomId: string): WaitingParticipant[] {
    const room = this.rooms.get(roomId);
    return room ? Array.from(room.waitingRoom.values()) : [];
  }

  getOtherParticipants(roomId: string, excludeId: string): Participant[] {
    return this.getParticipants(roomId).filter((p) => p.id !== excludeId);
  }

  broadcast(roomId: string, message: unknown, excludeId?: string): void {
    const participants = this.getOtherParticipants(roomId, excludeId ?? "");
    const messageStr = JSON.stringify(message);

    for (const participant of participants) {
      if (participant.socket.readyState === 1) {
        participant.socket.send(messageStr);
      }
    }
  }

  sendTo(participantId: string, roomId: string, message: unknown): void {
    const room = this.rooms.get(roomId);
    if (!room) return;

    const participant = room.participants.get(participantId);
    if (participant && participant.socket.readyState === 1) {
      participant.socket.send(JSON.stringify(message));
    }
  }

  getRoomCount(): number {
    return this.rooms.size;
  }

  getTotalParticipants(): number {
    let count = 0;
    for (const room of this.rooms.values()) {
      count += room.participants.size;
    }
    return count;
  }

  getStats(): ServerStats {
    return {
      totalRooms: this.rooms.size,
      totalParticipants: this.getTotalParticipants(),
      peakParticipants: this.peakParticipants,
      uptime: Date.now() - this.startTime,
      version: "1.1.0",
    };
  }

  // Clean up abandoned rooms (no participants for a while)
  cleanupAbandonedRooms(maxAgeMs: number = 3600000): number {
    const now = Date.now();
    let cleanedCount = 0;
    let persistNeeded = false;

    for (const [roomId, room] of this.rooms.entries()) {
      if (room.participants.size > 0) continue;

      const maxAge = room.isPreCreated ? this.latentRoomMaxAgeMs : maxAgeMs;
      if (now - room.createdAt > maxAge) {
        this.rooms.delete(roomId);
        cleanedCount++;
        if (room.isPreCreated) persistNeeded = true;
        console.log(`Cleaned up abandoned room: ${roomId}`);
      }
    }

    if (persistNeeded) this.persistPreCreatedRooms();
    return cleanedCount;
  }

  isModerator(roomId: string, participantId: string): boolean {
    const room = this.rooms.get(roomId);
    if (!room) return false;
    const participant = room.participants.get(participantId);
    return participant?.isModerator ?? false;
  }

  kickParticipant(roomId: string, participantId: string): Participant | undefined {
    const room = this.rooms.get(roomId);
    if (!room) return undefined;

    const participant = room.participants.get(participantId);
    if (participant) {
      // Close their socket connection
      if (participant.socket.readyState === 1) {
        participant.socket.close();
      }
      this.removeParticipant(roomId, participantId);
      return participant;
    }
    return undefined;
  }
}
