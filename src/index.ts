import express from "express";
import { WebSocketServer, WebSocket } from "ws";
import { parse } from "url";
import {
  DrawElement,
  MAX_POINTS_PER_STROKE,
  cleanElement,
  cleanPoint,
  cleanPoints,
} from "./elements";
import { loadRoom, saveRoom } from "./storage";
import {
  DATABASE_UNAVAILABLE_MESSAGE,
  databaseReachable,
  isDatabaseUnavailable,
} from "./database";
import { TOKEN_SECRET, verifyRoomToken } from "./tokens";
import {
  authenticateCredentials,
  beginGoogleAuth,
  clearSession,
  createCredentialsUser,
  currentUser,
  finishGoogleAuth,
  requireUser,
  setSession,
} from "./auth";
import {
  createRoom,
  normalizeRoomId,
  onRoomAccessChanged,
  recentRooms,
  roomAccess,
  unlockRoom,
  updateRoomPassword,
} from "./rooms";

const app = express();
const frontendUrl = process.env.FRONTEND_URL?.replace(/\/$/, "");

// The browser client is the only allowed cross-origin caller. Credentialed CORS
// is required because the API owns the HttpOnly session cookie.
app.use((req, res, next) => {
  const origin = req.header("origin");
  if (origin && frontendUrl && origin === frontendUrl) {
    res.setHeader("Access-Control-Allow-Origin", origin);
    res.setHeader("Access-Control-Allow-Credentials", "true");
    res.setHeader("Vary", "Origin");
  }
  if (req.method === "OPTIONS") {
    if (origin && origin !== frontendUrl) {
      res.sendStatus(403);
      return;
    }
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, PATCH, OPTIONS");
    res.setHeader("Access-Control-Allow-Headers", "Content-Type");
    res.sendStatus(204);
    return;
  }
  next();
});
app.use(express.json({ limit: "4kb" }));

const PORT = process.env.PORT || 8080;
// Keep rooms bounded; the oldest elements fall off first.
const MAX_ELEMENTS = 5000;
const MAX_MESSAGE_BYTES = 256 * 1024;
const SAVE_DELAY_MS = 2000;
const EVICT_DELAY_MS = 10 * 60 * 1000;
const ROOM_ID_PATTERN = /^[A-Za-z0-9]{4,12}$/;

type Member = {
  connectionId: string;
  userId: string | null;
  name: string;
  image: string | null;
};

type Room = {
  id: string;
  clients: Set<WebSocket>;
  elements: Map<string, DrawElement>;
  ready: Promise<void>;
  // False when the stored copy couldn't be read; saving then would wipe it.
  persist: boolean;
  // Unknown (null) if the database couldn't be reached.
  accessVersion: number | null;
  saveTimer?: NodeJS.Timeout;
  evictTimer?: NodeJS.Timeout;
};

const rooms: { [roomId: string]: Room } = {};
const alive = new WeakMap<WebSocket, boolean>();
const members = new WeakMap<WebSocket, Member>();
const tokenVersions = new WeakMap<WebSocket, number>();
const ACCESS_REVOKED = 4003;

// Render's proxy can drop custom close codes, so the denial is also sent as a message.
function denyAccess(ws: WebSocket, reason: string) {
  if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "denied" }));
  ws.close(ACCESS_REVOKED, reason);
}

// A powered-off database is the usual cause of failures here; say so instead of
// a generic "try again" so the problem is obvious from the UI.
function serverError(res: express.Response, error: unknown, message: string) {
  if (isDatabaseUnavailable(error)) {
    res.status(503).json({ error: DATABASE_UNAVAILABLE_MESSAGE });
    return;
  }
  res.status(500).json({ error: message });
}

function requestRoomId(value: unknown, res: express.Response) {
  const roomId = normalizeRoomId(value);
  if (!roomId) {
    res.status(404).json({ error: "Room not found." });
    return null;
  }
  return roomId;
}

app.get("/api/auth/session", async (req, res) => {
  try {
    res.json({ user: await currentUser(req) });
  } catch (error) {
    console.error("[auth] Failed to load session", error);
    serverError(res, error, "Couldn't load your session.");
  }
});

app.post("/api/auth/register", async (req, res) => {
  try {
    const result = await createCredentialsUser(req.body);
    if (result.error || !result.user) {
      res.status(400).json(result);
      return;
    }
    setSession(res, result.user.id);
    res.status(201).json({ user: result.user });
  } catch (error) {
    console.error("[auth] Failed to register", error);
    serverError(res, error, "Couldn't create your account. Please try again.");
  }
});

app.post("/api/auth/signin", async (req, res) => {
  try {
    const result = await authenticateCredentials(req.body);
    if (result.error || !result.user) {
      res.status(401).json(result);
      return;
    }
    setSession(res, result.user.id);
    res.json({ user: result.user });
  } catch (error) {
    console.error("[auth] Failed to sign in", error);
    serverError(res, error, "Couldn't sign you in. Please try again.");
  }
});

app.post("/api/auth/signout", (_req, res) => {
  clearSession(res);
  res.status(204).end();
});

app.get("/api/auth/google", beginGoogleAuth);
app.get(["/api/auth/callback/google", "/api/auth/google/callback"], finishGoogleAuth);

app.get("/api/rooms/recent", (req, res) => {
  requireUser(req, res, async (user) => {
    try {
      res.json({ rooms: await recentRooms(user.id) });
    } catch (error) {
      console.error("[rooms] Failed to load recent rooms", error);
      serverError(res, error, "Couldn't load recent rooms.");
    }
  });
});

app.post("/api/rooms", (req, res) => {
  requireUser(req, res, async (user) => {
    try {
      const result = await createRoom(user, req.body);
      if (result.error) {
        res.status(400).json(result);
        return;
      }
      res.status(201).json(result);
    } catch (error) {
      console.error("[rooms] Failed to create room", error);
      serverError(res, error, "Couldn't create the room. Please try again.");
    }
  });
});

app.get("/api/rooms/:roomId/access", (req, res) => {
  const roomId = requestRoomId(req.params.roomId, res);
  if (!roomId) return;
  requireUser(req, res, async (user) => {
    try {
      res.json(await roomAccess(roomId, user));
    } catch (error) {
      console.error("[rooms] Failed to check room access", error);
      serverError(res, error, "Couldn't open this room.");
    }
  });
});

app.post("/api/rooms/:roomId/unlock", (req, res) => {
  const roomId = requestRoomId(req.params.roomId, res);
  if (!roomId) return;
  requireUser(req, res, async (user) => {
    try {
      const result = await unlockRoom(roomId, user, req.body);
      res.status(result.error ? 403 : 200).json(result);
    } catch (error) {
      console.error("[rooms] Failed to unlock room", error);
      serverError(res, error, "Couldn't unlock this room.");
    }
  });
});

app.patch("/api/rooms/:roomId/privacy", (req, res) => {
  const roomId = requestRoomId(req.params.roomId, res);
  if (!roomId) return;
  requireUser(req, res, async (user) => {
    try {
      const result = await updateRoomPassword(roomId, user, req.body);
      res.status(result.error ? 403 : 200).json(result);
    } catch (error) {
      console.error("[rooms] Failed to update room privacy", error);
      serverError(res, error, "Couldn't update room privacy.");
    }
  });
});

app.get(["/", "/health"], (_req, res) => {
  res.json({ status: "ok", rooms: Object.keys(rooms).length });
});

// Separate from /health so the platform's health check never waits on Postgres.
app.get("/health/db", async (_req, res) => {
  const reachable = await databaseReachable();
  res.status(reachable ? 200 : 503).json({ database: reachable ? "ok" : "unreachable" });
});

// When a room's password changes, everyone holding an older token is disconnected
// and has to get a new one (re-entering the password).
onRoomAccessChanged((roomId, accessVersion) => {
  const room = rooms[roomId];
  if (!room) return;
  room.accessVersion = accessVersion;
  room.clients.forEach((client) => {
    if (tokenVersions.get(client) !== accessVersion) {
      denyAccess(client, "Room access changed");
    }
  });
});

const httpServer = app.listen(PORT, () => {
  console.log(`HTTP + WebSocket server listening on port ${PORT}`);
});

const wss = new WebSocketServer({
  server: httpServer,
  maxPayload: MAX_MESSAGE_BYTES,
});

function getRoom(roomId: string) {
  if (!rooms[roomId]) {
    const room: Room = {
      id: roomId,
      clients: new Set(),
      elements: new Map(),
      ready: Promise.resolve(),
      persist: true,
      accessVersion: null,
    };
    room.ready = loadRoom(roomId).then((stored) => {
      room.persist = stored !== null;
      room.accessVersion = stored?.accessVersion ?? null;
      stored?.elements.forEach((el) => room.elements.set(el.id, el));
    });
    rooms[roomId] = room;
  }
  return rooms[roomId];
}

function scheduleSave(room: Room) {
  if (!room.persist) return;
  clearTimeout(room.saveTimer);
  room.saveTimer = setTimeout(() => {
    saveRoom(room.id, Array.from(room.elements.values()));
  }, SAVE_DELAY_MS);
}

function flushSave(room: Room) {
  if (!room.saveTimer) return;
  clearTimeout(room.saveTimer);
  room.saveTimer = undefined;
  return saveRoom(room.id, Array.from(room.elements.values()));
}

function addElement(room: Room, element: DrawElement) {
  room.elements.delete(element.id);
  room.elements.set(element.id, element);
  if (room.elements.size > MAX_ELEMENTS) {
    const oldest = room.elements.keys().next().value;
    if (oldest) room.elements.delete(oldest);
  }
}

function broadcast(room: Room, message: unknown, senderWs?: WebSocket) {
  const data = JSON.stringify(message);
  room.clients.forEach((client) => {
    if (client !== senderWs && client.readyState === WebSocket.OPEN) {
      client.send(data);
    }
  });
}

function broadcastPresence(room: Room) {
  const users = Array.from(room.clients, (client) => members.get(client)).filter(
    (member): member is Member => !!member
  );
  broadcast(room, { type: "presence", count: room.clients.size, users });
}

function cleanString(value: unknown, maxLength: number) {
  return typeof value === "string" && value.trim()
    ? value.trim().slice(0, maxLength)
    : null;
}

function handleMessage(ws: WebSocket, room: Room, data: Record<string, any>) {
  const member = members.get(ws);

  switch (data.type) {
    case "join": {
      // Only used without room tokens; with them, identity comes from the signed token.
      if (!member || TOKEN_SECRET) return;
      const image = cleanString(data.user?.image, 500);
      member.userId = cleanString(data.user?.id, 64);
      member.name = cleanString(data.user?.name, 60) ?? "Guest";
      member.image = image?.startsWith("https://") ? image : null;
      broadcastPresence(room);
      return;
    }
    case "add": {
      const element = cleanElement(data.element);
      if (!element) return;
      addElement(room, element);
      broadcast(room, { type: "add", element }, ws);
      scheduleSave(room);
      return;
    }
    case "append": {
      const stroke = room.elements.get(data.id);
      const points = cleanPoints(data.points, 500);
      if (stroke?.kind !== "stroke" || !points) return;
      if (stroke.points.length + points.length > MAX_POINTS_PER_STROKE) return;
      stroke.points.push(...points);
      broadcast(room, { type: "append", id: stroke.id, points }, ws);
      scheduleSave(room);
      return;
    }
    case "remove": {
      if (typeof data.id !== "string" || !room.elements.delete(data.id)) return;
      broadcast(room, { type: "remove", id: data.id }, ws);
      scheduleSave(room);
      return;
    }
    case "clear": {
      room.elements.clear();
      broadcast(room, { type: "clear" }, ws);
      scheduleSave(room);
      return;
    }
    case "cursor-leave": {
      if (!member) return;
      broadcast(room, { type: "cursor-leave", connectionId: member.connectionId }, ws);
      return;
    }
    case "cursor": {
      if (!member) return;
      const point = cleanPoint(data);
      if (!point) return;
      broadcast(
        room,
        { type: "cursor", connectionId: member.connectionId, ...point },
        ws
      );
      return;
    }
  }
}

wss.on("connection", async function connection(ws, req) {
  const { query } = parse(req.url || "", true);
  const roomId = String(query.roomId || "").toUpperCase();

  if (!ROOM_ID_PATTERN.test(roomId)) {
    ws.send(JSON.stringify({ type: "error", error: "Invalid room ID." }));
    ws.close();
    return;
  }

  const token = TOKEN_SECRET ? verifyRoomToken(String(query.token || "")) : null;
  if (TOKEN_SECRET && token?.roomId !== roomId) {
    denyAccess(ws, "Invalid room token");
    return;
  }

  const room = getRoom(roomId);
  clearTimeout(room.evictTimer);
  room.clients.add(ws);
  alive.set(ws, true);
  const member: Member = {
    connectionId: Math.random().toString(36).slice(2, 10),
    userId: token?.userId ?? null,
    name: token?.name ?? "Guest",
    image: token?.image ?? null,
  };
  members.set(ws, member);
  if (token) tokenVersions.set(ws, token.accessVersion);
  ws.on("pong", () => alive.set(ws, true));

  // Messages can arrive while the room is still loading from the database.
  const ready = room.ready;

  ws.on("message", async function message(raw) {
    await ready;
    if (ws.readyState !== WebSocket.OPEN) return; // rejected while the room was loading
    try {
      handleMessage(ws, room, JSON.parse(raw.toString()));
    } catch (error) {
      console.error("Error handling message", error);
    }
  });

  ws.on("close", () => {
    room.clients.delete(ws);
    broadcastPresence(room);
    if (room.clients.size > 0) return;
    flushSave(room);
    // Keep the room warm briefly so a refresh doesn't hit the database again.
    room.evictTimer = setTimeout(() => {
      if (room.clients.size === 0 && rooms[roomId] === room) delete rooms[roomId];
    }, EVICT_DELAY_MS);
  });

  await ready;
  if (ws.readyState !== WebSocket.OPEN) return;
  if (token && room.accessVersion !== null && token.accessVersion !== room.accessVersion) {
    denyAccess(ws, "Room access changed");
    return;
  }
  ws.send(
    JSON.stringify({
      type: "init",
      connectionId: member.connectionId,
      elements: Array.from(room.elements.values()),
    })
  );
  broadcastPresence(room);
});

// Drop connections that vanished without a close frame (closed laptop, lost network).
const heartbeat = setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!alive.get(ws)) return ws.terminate();
    alive.set(ws, false);
    ws.ping();
  });
}, 30000);

// Render sends SIGTERM on redeploys; persist anything pending first.
process.on("SIGTERM", async () => {
  clearInterval(heartbeat);
  await Promise.all(Object.values(rooms).map(flushSave));
  process.exit(0);
});
