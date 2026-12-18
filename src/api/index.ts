import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { IncomingMessage, ServerResponse } from "node:http";
import { createServer } from "node:http";
import { createServer as createHttpsServer } from "node:https";
import type { Duplex } from "node:stream";

import { RoomManager } from "./room-manager.js";
import { SignalingServer } from "./signaling.js";

const PORT = Number.parseInt(process.env.MIKROMEET_PORT || process.env.PORT || "3000", 10);
const USE_HTTPS = process.env.USE_HTTPS === "true";

const MAX_LATENT_ROOMS = process.env.MAX_LATENT_ROOMS
  ? Number.parseInt(process.env.MAX_LATENT_ROOMS, 10)
  : 10;
const LATENT_ROOM_MAX_AGE_HOURS = process.env.LATENT_ROOM_MAX_AGE_HOURS
  ? Number.parseFloat(process.env.LATENT_ROOM_MAX_AGE_HOURS)
  : 24;

const roomManager = new RoomManager({
  maxLatentRooms: MAX_LATENT_ROOMS,
  latentRoomMaxAgeHours: LATENT_ROOM_MAX_AGE_HOURS,
});
const signalingServer = new SignalingServer(roomManager);

// Connection tracking for rate limiting
const connectionAttempts = new Map<string, number[]>();
const RATE_LIMIT_WINDOW = 60000; // 1 minute
const MAX_CONNECTIONS_PER_WINDOW = 10;

// Active WebSocket connections, used for heartbeat liveness checks
const activeConnections = new Set<WebSocketConnection>();
const MAX_WEBSOCKET_BUFFER_SIZE = 1024 * 1024; // 1MB max buffer size
const MAX_HTTP_BODY_SIZE = 16 * 1024; // 16KB — the room creation payload is tiny
const WS_OPCODE_TEXT = 0x1;
const WS_OPCODE_CLOSE = 0x8;
const WS_OPCODE_PING = 0x9;
const WS_OPCODE_PONG = 0xa;
const HEARTBEAT_INTERVAL_MS = 30_000;
const HEARTBEAT_TIMEOUT_MS = 65_000; // ~2 missed heartbeats

class WebSocketConnection extends EventTarget {
  public readyState: number;
  public lastActivityAt = Date.now();
  public static CONNECTING = 0;
  public static OPEN = 1;
  public static CLOSING = 2;
  public static CLOSED = 3;

  private socket: Duplex;
  private buffer: Buffer = Buffer.alloc(0);

  constructor(socket: Duplex) {
    super();
    this.socket = socket;
    this.readyState = WebSocketConnection.OPEN;

    socket.on("data", (data: Buffer) => {
      this.lastActivityAt = Date.now();

      // Protect against buffer overflow attacks
      if (this.buffer.length + data.length > MAX_WEBSOCKET_BUFFER_SIZE) {
        console.warn("WebSocket buffer overflow detected, closing connection");
        this.close();
        return;
      }
      this.buffer = Buffer.concat([this.buffer, data]);
      this.processBuffer();
    });

    socket.on("close", () => {
      this.readyState = WebSocketConnection.CLOSED;
      this.dispatchEvent(new Event("close"));
    });

    socket.on("error", (error: Error) => {
      this.dispatchEvent(new ErrorEvent("error", { message: error.message }));
    });
  }

  private processBuffer(): void {
    while (this.buffer.length >= 2) {
      const result = this.parseFrame(this.buffer);
      if (result === null) {
        // Not enough data for a complete frame
        break;
      }

      const { message, consumed } = result;

      // Remove consumed bytes from buffer
      this.buffer = this.buffer.subarray(consumed);

      // Dispatch the message if we have one
      if (message !== null) {
        const messageEvent = new CustomEvent("message", { detail: { data: message } });
        Object.defineProperty(messageEvent, "data", { value: message });
        this.dispatchEvent(messageEvent as unknown as MessageEvent);
      }
    }
  }

  private parseFrame(data: Buffer): { message: string | null; consumed: number } | null {
    if (data.length < 2) return null;

    const opcode = data[0] & 0x0f;
    const masked = (data[1] & 0x80) !== 0;
    let payloadLength = data[1] & 0x7f;
    let offset = 2;

    // Calculate header length
    if (payloadLength === 126) {
      if (data.length < 4) return null;
      payloadLength = data.readUInt16BE(2);
      offset = 4;
    } else if (payloadLength === 127) {
      if (data.length < 10) return null;
      payloadLength = Number(data.readBigUInt64BE(2));
      offset = 10;
    }

    // Add mask key length if masked
    if (masked) {
      offset += 4;
    }

    // Check if we have the complete frame
    const totalLength = offset + payloadLength;
    if (data.length < totalLength) return null;

    // Handle close frame
    if (opcode === WS_OPCODE_CLOSE) {
      this.close();
      return { message: null, consumed: totalLength };
    }

    // Ping from the client — reply with a pong carrying the same payload
    if (opcode === WS_OPCODE_PING) {
      const payload = Buffer.from(data.subarray(offset, totalLength));
      if (masked) {
        const mask = data.subarray(offset - 4, offset);
        for (let i = 0; i < payload.length; i++) {
          payload[i] = payload[i]! ^ mask[i % 4]!;
        }
      }
      this.sendFrame(WS_OPCODE_PONG, payload);
      return { message: null, consumed: totalLength };
    }

    // Pong frames need no action — activity was already recorded on receipt
    if (opcode === WS_OPCODE_PONG) {
      return { message: null, consumed: totalLength };
    }

    // Only handle text frames for now
    if (opcode !== WS_OPCODE_TEXT) {
      return { message: null, consumed: totalLength };
    }

    // Extract payload
    const payload = data.subarray(offset, totalLength);
    if (masked) {
      const mask = data.subarray(offset - 4, offset);
      for (let i = 0; i < payload.length; i++) {
        payload[i] ^= mask[i % 4];
      }
    }

    return { message: payload.toString("utf-8"), consumed: totalLength };
  }

  private sendFrame(opcode: number, payload: Buffer): void {
    if (this.readyState !== WebSocketConnection.OPEN) return;

    let frame: Buffer;

    if (payload.length < 126) {
      frame = Buffer.allocUnsafe(2);
      frame[0] = 0x80 | opcode;
      frame[1] = payload.length;
    } else if (payload.length < 65536) {
      frame = Buffer.allocUnsafe(4);
      frame[0] = 0x80 | opcode;
      frame[1] = 126;
      frame.writeUInt16BE(payload.length, 2);
    } else {
      frame = Buffer.allocUnsafe(10);
      frame[0] = 0x80 | opcode;
      frame[1] = 127;
      frame.writeBigUInt64BE(BigInt(payload.length), 2);
    }

    this.socket.write(Buffer.concat([frame, payload]));
  }

  send(data: string): void {
    this.sendFrame(WS_OPCODE_TEXT, Buffer.from(data, "utf-8"));
  }

  ping(): void {
    this.sendFrame(WS_OPCODE_PING, Buffer.alloc(0));
  }

  close(): void {
    if (this.readyState === WebSocketConnection.CLOSED) return;
    if (this.readyState === WebSocketConnection.OPEN) {
      this.sendFrame(WS_OPCODE_CLOSE, Buffer.alloc(0));
    }
    this.readyState = WebSocketConnection.CLOSING;
    this.socket.end();
  }

  terminate(): void {
    this.readyState = WebSocketConnection.CLOSED;
    this.socket.destroy();
  }
}

function checkRateLimit(ip: string): boolean {
  const now = Date.now();
  const attempts = connectionAttempts.get(ip) || [];

  // Remove old attempts outside the window
  const validAttempts = attempts.filter((time) => now - time < RATE_LIMIT_WINDOW);

  if (validAttempts.length >= MAX_CONNECTIONS_PER_WINDOW) {
    return false;
  }

  validAttempts.push(now);
  connectionAttempts.set(ip, validAttempts);
  return true;
}

function parseOptionalTimestamp(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;

  const timestamp =
    typeof value === "number" ? value : typeof value === "string" ? Date.parse(value) : Number.NaN;

  if (!Number.isFinite(timestamp) || timestamp <= 0) {
    throw new Error("Invalid timestamp");
  }

  return timestamp;
}

function parseOptionalParticipantLimit(value: unknown): number | undefined {
  if (value === undefined || value === null || value === "") return undefined;

  const parsed = typeof value === "number" ? value : Number.parseInt(String(value), 10);
  if (!Number.isInteger(parsed) || parsed < 2 || parsed > 50) {
    throw new Error("Invalid participant limit");
  }

  return parsed;
}

function parseOptionalString(value: unknown, maxLength: number): string | undefined {
  if (typeof value !== "string") return undefined;

  const trimmed = value.trim();
  if (!trimmed) return undefined;

  return trimmed.slice(0, maxLength);
}

function handleWebSocketUpgrade(req: IncomingMessage, socket: Duplex, _head: Buffer): void {
  // Rate limiting
  const ip = req.socket.remoteAddress || "unknown";
  if (!checkRateLimit(ip)) {
    console.warn(`Rate limit exceeded for IP: ${ip}`);
    socket.destroy();
    return;
  }

  const key = req.headers["sec-websocket-key"];
  if (!key) {
    socket.destroy();
    return;
  }

  const acceptKey = createHash("sha1")
    .update(`${key}258EAFA5-E914-47DA-95CA-C5AB0DC85B11`)
    .digest("base64");

  const response = [
    "HTTP/1.1 101 Switching Protocols",
    "Upgrade: websocket",
    "Connection: Upgrade",
    `Sec-WebSocket-Accept: ${acceptKey}`,
    "",
    "",
  ].join("\r\n");

  socket.write(response);

  const ws = new WebSocketConnection(socket);
  activeConnections.add(ws);
  ws.addEventListener("close", () => {
    activeConnections.delete(ws);
  });
  signalingServer.handleConnection(ws as unknown as WebSocket);
}

const requestHandler = (req: IncomingMessage, res: ServerResponse) => {
  const url = new URL(req.url ?? "/", `http://${req.headers.host}`);

  // Security headers
  res.setHeader("X-Content-Type-Options", "nosniff");
  res.setHeader("X-Frame-Options", "DENY");
  res.setHeader("X-XSS-Protection", "1; mode=block");
  res.setHeader("Referrer-Policy", "strict-origin-when-cross-origin");

  // CORS headers
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");

  if (req.method === "OPTIONS") {
    res.writeHead(204);
    res.end();
    return;
  }

  try {
    if (url.pathname === "/") {
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(
        JSON.stringify({
          name: "MikroMeet API",
          version: "1.1.0",
          endpoints: {
            health: "/health",
            config: "/config",
            websocket: "/ws",
          },
        }),
      );
    } else if (url.pathname === "/health") {
      const stats = roomManager.getStats();
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ status: "ok", ...stats }));
    } else if (url.pathname === "/config") {
      // Expose ICE server configuration (without credentials)
      const iceServers: RTCIceServer[] = [{ urls: "stun:stun.cloudflare.com:3478" }];

      // Add TURN servers from environment if configured
      const turnUrl = process.env.TURN_SERVER_URL;
      if (
        turnUrl &&
        /^turns?:[^:]+:\d+/.test(turnUrl) &&
        process.env.TURN_SERVER_USERNAME &&
        process.env.TURN_SERVER_CREDENTIAL
      ) {
        iceServers.push({
          urls: turnUrl,
          username: process.env.TURN_SERVER_USERNAME,
          credential: process.env.TURN_SERVER_CREDENTIAL,
        });
      }

      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ iceServers }));
    } else if (url.pathname === "/api/rooms" && req.method === "POST") {
      // Rate limiting for room creation
      const ip = req.socket.remoteAddress || "unknown";
      if (!checkRateLimit(ip)) {
        console.warn(`Rate limit exceeded for room creation from IP: ${ip}`);
        res.writeHead(429, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Too many requests. Please try again later." }));
        return;
      }

      const contentLength = Number(req.headers["content-length"] ?? 0);
      if (contentLength > MAX_HTTP_BODY_SIZE) {
        res.writeHead(413, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "Request body too large" }));
        return;
      }

      let body = "";
      let bodyBytes = 0;
      let bodyTooLarge = false;
      req.on("data", (chunk: Buffer) => {
        if (bodyTooLarge) return;
        bodyBytes += chunk.length;
        if (bodyBytes > MAX_HTTP_BODY_SIZE) {
          bodyTooLarge = true;
          res.writeHead(413, {
            "Content-Type": "application/json",
            // Close the connection — the unread request body would corrupt keep-alive framing
            Connection: "close",
          });
          res.end(JSON.stringify({ error: "Request body too large" }));
          return;
        }
        body += chunk.toString();
      });
      req.on("end", () => {
        if (bodyTooLarge) return;
        try {
          const options = body ? JSON.parse(body) : {};
          const scheduledStart = parseOptionalTimestamp(options.scheduledStart);
          const scheduledEnd = parseOptionalTimestamp(options.scheduledEnd);

          if (
            scheduledStart !== undefined &&
            scheduledEnd !== undefined &&
            scheduledEnd <= scheduledStart
          ) {
            throw new Error("Invalid schedule range");
          }

          const roomId = parseOptionalString(options.roomId, 12)?.toUpperCase();
          if (roomId && !/^[A-Z0-9]{6}$/.test(roomId)) {
            throw new Error("Invalid room ID");
          }

          const result = roomManager.preCreateRoom({
            roomId,
            password: parseOptionalString(options.password, 50),
            maxParticipants: parseOptionalParticipantLimit(options.maxParticipants),
            title: parseOptionalString(options.title, 80),
            scheduledStart,
            scheduledEnd,
          });

          if (!result) {
            res.writeHead(429, { "Content-Type": "application/json" });
            res.end(
              JSON.stringify({
                error: "Cannot create room. Limit reached or room ID already exists.",
              }),
            );
            return;
          }

          res.writeHead(201, { "Content-Type": "application/json" });
          res.end(JSON.stringify(result));
        } catch {
          res.writeHead(400, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ error: "Invalid request body" }));
        }
      });
      return;
    } else {
      res.writeHead(404, { "Content-Type": "text/plain" });
      res.end("Not found");
    }
  } catch (error) {
    console.error("Request error:", error);
    res.writeHead(500, { "Content-Type": "text/plain" });
    res.end("Internal server error");
  }
};

function createAppServer() {
  if (USE_HTTPS) {
    const certPath = process.env.SSL_CERT_PATH;
    const keyPath = process.env.SSL_KEY_PATH;
    if (!certPath || !keyPath) {
      console.error("SSL_CERT_PATH and SSL_KEY_PATH must be set when USE_HTTPS=true");
      process.exit(1);
    }
    return createHttpsServer(
      {
        cert: readFileSync(certPath),
        key: readFileSync(keyPath),
      },
      requestHandler,
    );
  }
  return createServer(requestHandler);
}

const server = createAppServer();

// WebSocket upgrade handling
server.on("upgrade", (request, socket, head) => {
  if (request.url === "/ws") {
    handleWebSocketUpgrade(request, socket, head);
  } else {
    socket.destroy();
  }
});

server.listen(PORT, () => {
  const protocol = USE_HTTPS ? "https" : "http";
  console.log(`MikroMeet server running on ${protocol}://127.0.0.1:${PORT}`);
  console.log(`Health check: ${protocol}://127.0.0.1:${PORT}/health`);
  console.log(`Config endpoint: ${protocol}://127.0.0.1:${PORT}/config`);
});

// Graceful shutdown
process.on("SIGTERM", () => {
  console.log("SIGTERM received, shutting down gracefully");
  server.close(() => {
    console.log("Server closed");
    process.exit(0);
  });
});

process.on("SIGINT", () => {
  console.log("SIGINT received, shutting down gracefully");
  server.close(() => {
    console.log("Server closed");
    process.exit(0);
  });
});

// Heartbeat: ping clients periodically and terminate connections that go silent
// (e.g. half-open TCP connections from crashed/dormant clients)
setInterval(() => {
  const now = Date.now();
  for (const ws of activeConnections) {
    if (now - ws.lastActivityAt > HEARTBEAT_TIMEOUT_MS) {
      console.warn("Terminating unresponsive WebSocket connection");
      ws.terminate();
      activeConnections.delete(ws);
      continue;
    }
    ws.ping();
  }
}, HEARTBEAT_INTERVAL_MS);

// Periodic cleanup of rate limit data
setInterval(() => {
  const now = Date.now();
  for (const [ip, attempts] of connectionAttempts.entries()) {
    const validAttempts = attempts.filter((time) => now - time < RATE_LIMIT_WINDOW);
    if (validAttempts.length === 0) {
      connectionAttempts.delete(ip);
    } else {
      connectionAttempts.set(ip, validAttempts);
    }
  }
}, RATE_LIMIT_WINDOW);

// Periodic cleanup of abandoned rooms (every 30 minutes)
const ROOM_CLEANUP_INTERVAL = 30 * 60 * 1000; // 30 minutes
const ROOM_MAX_AGE = 60 * 60 * 1000; // 1 hour

setInterval(() => {
  const cleaned = roomManager.cleanupAbandonedRooms(ROOM_MAX_AGE);
  if (cleaned > 0) {
    console.log(`Cleaned up ${cleaned} abandoned rooms`);
  }
}, ROOM_CLEANUP_INTERVAL);
