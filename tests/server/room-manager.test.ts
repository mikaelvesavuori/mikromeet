import { rmSync } from "node:fs";
import { beforeEach, describe, expect, it } from "vitest";

import { RoomManager } from "../../src/api/room-manager.js";
import type { Participant } from "../../src/api/types.js";

describe("RoomManager", () => {
  let roomManager: RoomManager;
  const persistencePath = "/tmp/mikromeet-room-manager-test-rooms.json";

  beforeEach(() => {
    rmSync(persistencePath, { force: true });
    roomManager = new RoomManager({ persistencePath });
  });

  describe("createRoom", () => {
    it("should create a new room", () => {
      const room = roomManager.createRoom("test-room");

      expect(room.id).toBe("test-room");
      expect(room.participants.size).toBe(0);
      expect(room.createdAt).toBeGreaterThan(0);
    });

    it("should replace existing room when creating with same ID", () => {
      const room1 = roomManager.createRoom("test-room");
      const room2 = roomManager.createRoom("test-room");

      // createRoom always creates a new room object
      expect(room1).not.toBe(room2);
      expect(room2.id).toBe("test-room");
    });
  });

  describe("preCreateRoom", () => {
    it("stores scheduling metadata", () => {
      const startsAt = Date.UTC(2026, 3, 30, 12, 0, 0);
      const endsAt = Date.UTC(2026, 3, 30, 12, 30, 0);
      const result = roomManager.preCreateRoom({
        roomId: "ABC123",
        title: "Roadmap sync",
        scheduledStart: startsAt,
        scheduledEnd: endsAt,
      });

      expect(result?.roomId).toBe("ABC123");
      expect(result?.creatorToken).toBeTruthy();
      expect(roomManager.getRoom("ABC123")).toMatchObject({
        title: "Roadmap sync",
        scheduledStart: startsAt,
        scheduledEnd: endsAt,
      });
    });
  });

  describe("getRoom", () => {
    it("should return undefined for non-existent room", () => {
      const room = roomManager.getRoom("non-existent");
      expect(room).toBeUndefined();
    });

    it("should return existing room", () => {
      roomManager.createRoom("test-room");
      const room = roomManager.getRoom("test-room");

      expect(room).toBeDefined();
      expect(room?.id).toBe("test-room");
    });
  });

  describe("getOrCreateRoom", () => {
    it("should create room if it does not exist", () => {
      const room = roomManager.getOrCreateRoom("new-room");
      expect(room.id).toBe("new-room");
    });

    it("should return existing room if it exists", () => {
      const room1 = roomManager.createRoom("existing-room");
      const room2 = roomManager.getOrCreateRoom("existing-room");

      expect(room1).toBe(room2);
    });
  });

  describe("addParticipant", () => {
    it("should add participant to room", () => {
      const mockSocket = { readyState: 1 } as WebSocket;
      const participant: Participant = {
        id: "participant-1",
        name: "Test User",
        socket: mockSocket,
        roomId: "test-room",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      };

      const added = roomManager.addParticipant("test-room", participant);

      expect(added).toBe(true);
      expect(roomManager.getParticipants("test-room")).toHaveLength(1);
    });

    it("should reject participant when room is full (8 participants)", () => {
      roomManager.createRoom("full-room");

      // Add 8 participants
      for (let i = 0; i < 8; i++) {
        const mockSocket = { readyState: 1 } as WebSocket;
        const participant: Participant = {
          id: `participant-${i}`,
          name: `User ${i}`,
          socket: mockSocket,
          roomId: "full-room",
          isModerator: false,
          isMuted: false,
          isVideoOff: false,
          isHandRaised: false,
          joinedAt: Date.now(),
        };
        roomManager.addParticipant("full-room", participant);
      }

      // Try to add 9th participant
      const mockSocket = { readyState: 1 } as WebSocket;
      const participant: Participant = {
        id: "participant-9",
        name: "User 9",
        socket: mockSocket,
        roomId: "full-room",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      };

      const added = roomManager.addParticipant("full-room", participant);
      expect(added).toBe(false);
    });
  });

  describe("removeParticipant", () => {
    it("should remove participant from room", () => {
      const mockSocket = { readyState: 1 } as WebSocket;
      const participant: Participant = {
        id: "participant-1",
        name: "Test User",
        socket: mockSocket,
        roomId: "test-room",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      };

      roomManager.addParticipant("test-room", participant);
      roomManager.removeParticipant("test-room", "participant-1");

      expect(roomManager.getParticipants("test-room")).toHaveLength(0);
    });

    it("should delete room when last participant leaves", () => {
      const mockSocket = { readyState: 1 } as WebSocket;
      const participant: Participant = {
        id: "participant-1",
        name: "Test User",
        socket: mockSocket,
        roomId: "test-room",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      };

      roomManager.addParticipant("test-room", participant);
      roomManager.removeParticipant("test-room", "participant-1");

      expect(roomManager.getRoom("test-room")).toBeUndefined();
      expect(roomManager.getRoomCount()).toBe(0);
    });
  });

  describe("getParticipants", () => {
    it("should return empty array for non-existent room", () => {
      const participants = roomManager.getParticipants("non-existent");
      expect(participants).toEqual([]);
    });

    it("should return all participants in room", () => {
      const mockSocket1 = { readyState: 1 } as WebSocket;
      const mockSocket2 = { readyState: 1 } as WebSocket;

      roomManager.addParticipant("test-room", {
        id: "p1",
        name: "User 1",
        socket: mockSocket1,
        roomId: "test-room",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      });
      roomManager.addParticipant("test-room", {
        id: "p2",
        name: "User 2",
        socket: mockSocket2,
        roomId: "test-room",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      });

      const participants = roomManager.getParticipants("test-room");
      expect(participants).toHaveLength(2);
      expect(participants.map((p) => p.id).sort()).toEqual(["p1", "p2"]);
    });
  });

  describe("getOtherParticipants", () => {
    it("should exclude specified participant", () => {
      const mockSocket1 = { readyState: 1 } as WebSocket;
      const mockSocket2 = { readyState: 1 } as WebSocket;

      roomManager.addParticipant("test-room", {
        id: "p1",
        name: "User 1",
        socket: mockSocket1,
        roomId: "test-room",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      });
      roomManager.addParticipant("test-room", {
        id: "p2",
        name: "User 2",
        socket: mockSocket2,
        roomId: "test-room",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      });

      const others = roomManager.getOtherParticipants("test-room", "p1");
      expect(others).toHaveLength(1);
      expect(others[0]?.id).toBe("p2");
    });
  });

  describe("room and participant counts", () => {
    it("should track room count", () => {
      expect(roomManager.getRoomCount()).toBe(0);

      roomManager.createRoom("room-1");
      expect(roomManager.getRoomCount()).toBe(1);

      roomManager.createRoom("room-2");
      expect(roomManager.getRoomCount()).toBe(2);
    });

    it("should track total participants", () => {
      const mockSocket = { readyState: 1 } as WebSocket;

      roomManager.addParticipant("room-1", {
        id: "p1",
        name: "User 1",
        socket: mockSocket,
        roomId: "room-1",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      });
      roomManager.addParticipant("room-2", {
        id: "p2",
        name: "User 2",
        socket: mockSocket,
        roomId: "room-2",
        isModerator: false,
        isMuted: false,
        isVideoOff: false,
        isHandRaised: false,
        joinedAt: Date.now(),
      });

      expect(roomManager.getTotalParticipants()).toBe(2);
    });
  });

  describe("password security", () => {
    it("stores passwords as scrypt hashes, never plaintext", () => {
      const result = roomManager.preCreateRoom({ roomId: "ABC123", password: "hunter2" });

      expect(result?.roomId).toBe("ABC123");
      const room = roomManager.getRoom("ABC123");
      expect(room?.password).toMatch(/^scrypt:[0-9a-f]{32}:[0-9a-f]{128}$/);
      expect(room?.password).not.toContain("hunter2");
      expect(roomManager.validatePassword("ABC123", "hunter2")).toBe(true);
      expect(roomManager.validatePassword("ABC123", "wrong")).toBe(false);
    });

    it("persists pre-created rooms with owner-only permissions and reloads them", async () => {
      const { statSync, readFileSync } = await import("node:fs");
      roomManager.preCreateRoom({ roomId: "DEF456", password: "hunter2", title: "Test" });

      const stats = statSync(persistencePath);
      expect(stats.mode & 0o777).toBe(0o600);

      const persisted = JSON.parse(readFileSync(persistencePath, "utf-8"));
      expect(persisted[0].password).toMatch(/^scrypt:/);

      const reloaded = new RoomManager({ persistencePath });
      expect(reloaded.validatePassword("DEF456", "hunter2")).toBe(true);
      expect(reloaded.validateCreatorToken("DEF456", persisted[0].creatorToken)).toBe(true);
    });

    it("migrates legacy plaintext passwords to hashes on load", async () => {
      const { readFileSync, writeFileSync } = await import("node:fs");
      writeFileSync(
        persistencePath,
        JSON.stringify([
          {
            roomId: "LEG123",
            password: "hunter2",
            creatorToken: "legacy-token",
            createdAt: Date.now(),
            maxParticipants: 8,
          },
        ]),
      );

      const reloaded = new RoomManager({ persistencePath });
      expect(reloaded.validatePassword("LEG123", "hunter2")).toBe(true);
      expect(reloaded.validatePassword("LEG123", "nope")).toBe(false);

      const persisted = JSON.parse(readFileSync(persistencePath, "utf-8"));
      expect(persisted[0].password).toMatch(/^scrypt:/);
      // Creator tokens are bearer credentials used as-is, but must survive migration
      expect(reloaded.validateCreatorToken("LEG123", "legacy-token")).toBe(true);
    });
  });

  describe("generated room IDs", () => {
    it("generates unambiguous 6-character uppercase IDs", () => {
      const generator = new RoomManager({ persistencePath, maxLatentRooms: 100 });
      for (let i = 0; i < 20; i++) {
        const result = generator.preCreateRoom();
        expect(result?.roomId).toMatch(/^[A-Z2-9]{6}$/);
        expect(result?.roomId).not.toMatch(/[01OI]/);
      }
    });
  });

  describe("pre-created room host assignment", () => {
    const makeParticipant = (id: string, roomId: string): Participant => ({
      id,
      name: "Test User",
      socket: { readyState: 1 } as WebSocket,
      roomId,
      isModerator: false,
      isMuted: false,
      isVideoOff: false,
      isHandRaised: false,
      joinedAt: Date.now(),
    });

    it("does not make a creator-less first joiner host of a pre-created room", () => {
      roomManager.preCreateRoom({ roomId: "PRE123" });

      const added = roomManager.addParticipant("PRE123", makeParticipant("p1", "PRE123"), false);

      expect(added).toBe(true);
      expect(roomManager.isModerator("PRE123", "p1")).toBe(false);
      expect(roomManager.getRoom("PRE123")?.hostId).toBeNull();
    });

    it("makes the creator host of a pre-created room", () => {
      roomManager.preCreateRoom({ roomId: "PRE124" });

      const added = roomManager.addParticipant("PRE124", makeParticipant("p1", "PRE124"), true);

      expect(added).toBe(true);
      expect(roomManager.isModerator("PRE124", "p1")).toBe(true);
      expect(roomManager.getRoom("PRE124")?.hostId).toBe("p1");
    });

    it("makes the first joiner host of a regular room", () => {
      roomManager.createRoom("REG123");

      roomManager.addParticipant("REG123", makeParticipant("p1", "REG123"), false);

      expect(roomManager.isModerator("REG123", "p1")).toBe(true);
      expect(roomManager.getRoom("REG123")?.hostId).toBe("p1");
    });
  });
});
