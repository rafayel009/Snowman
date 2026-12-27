// Snowball Valley — Cloudflare Worker + Durable Objects backend.
// Mirrors the Python/FastAPI protocol exactly so the game client is unchanged.
const WEATHERS = ["clear", "calm", "flurries", "steady", "overcast", "blizzard"];
const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ123456789";
const BOT_LOBBY_CODE = "0000";
const MAX_STRANGERS = 10;
const CHALLENGES = [
  ["hits", 5, "Land 5 snowball hits"],
  ["snowmen", 2, "Build 2 snowmen (2+ balls)"],
  ["target", 60, "Score 60 target-throw points"],
  ["score", 200, "Earn 200 points"],
  ["igloo", 6, "Add 6 igloo blocks"],
];
const pick = a => a[(Math.random() * a.length) | 0];
const uid = () => crypto.randomUUID().replace(/-/g, "").slice(0, 12);
function today() { return new Date().toISOString().slice(0, 10); }
function dailyChallenge() {
  const day = Math.floor(Date.now() / 86400000);
  const [kind, goal, label] = CHALLENGES[day % CHALLENGES.length];
  return { date: today(), kind, goal, label, reward: 100 };
}
function newRoomCode() {
  let c = "";
  do { c = Array.from({ length: 4 }, () => pick(CODE_ALPHABET)).join(""); }
  while (c === BOT_LOBBY_CODE);
  return c;
}
const json = (obj, status = 200) =>
  new Response(JSON.stringify(obj), { status, headers: { "content-type": "application/json" } });

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const path = url.pathname;
    if (path === "/health") return json({ ok: true, host: "cloudflare" });
    if (path === "/daily") return json(dailyChallenge());
    if (path === "/leaderboard" || path === "/score") {
      const stub = env.BOARD.get(env.BOARD.idFromName("board"));
      return stub.fetch(request);
    }
    if (path === "/ws") {
      if (request.headers.get("Upgrade") !== "websocket")
        return new Response("websocket only", { status: 426 });
      const mode = url.searchParams.get("mode") || "strangers";
      const code = (url.searchParams.get("code") || "").trim().toUpperCase();
      let roomName, kind, roomCode = null, botLobby = false, create = false;
      if (mode === "room_create") {
        roomCode = newRoomCode(); kind = "room"; create = true;
        roomName = "room:" + roomCode;
      } else if (mode === "room_join") {
        if (code === BOT_LOBBY_CODE) {
          kind = "bot"; botLobby = true; create = true;
          roomName = "bot:" + uid();
        } else {
          kind = "room"; roomCode = code; roomName = "room:" + code;
        }
      } else if (mode === "strangers") {
        const lobby = env.LOBBY.get(env.LOBBY.idFromName("lobby"));
        const res = await lobby.fetch("https://lobby/assign");
        const { valley } = await res.json();
        kind = "strangers"; roomName = "strangers:" + valley;
      } else {
        return json({ type: "error", message: "unknown mode" }, 400);
      }
      const stub = env.ROOM.get(env.ROOM.idFromName(roomName));
      const headers = new Headers(request.headers);
      headers.set("x-room-kind", kind);
      headers.set("x-room-code", roomCode || "");
      headers.set("x-room-create", create ? "1" : "0");
      headers.set("x-bot-lobby", botLobby ? "1" : "0");
      headers.set("x-room-name", roomName);
      return stub.fetch(new Request(request.url, { headers }));
    }
    // everything else: static assets (index.html, /static/*, og-preview.png)
    return env.ASSETS.fetch(request);
  },
};

/* ---------------- Lobby: strangers matchmaking ---------------- */
export class Lobby {
  constructor(state) { this.state = state; }
  async fetch() {
    let valleys = (await this.state.storage.get("valleys")) || [];
    const now = Date.now();
    valleys = valleys.filter(v => now - v.updated < 10 * 60 * 1000);
    let v = valleys.find(v => v.count < MAX_STRANGERS);
    if (!v) { v = { id: uid(), count: 0, updated: now }; valleys.push(v); }
    v.count++; v.updated = now;
    await this.state.storage.put("valleys", valleys);
    return json({ valley: v.id });
  }
}

/* ---------------- Leaderboard ---------------- */
export class Board {
  constructor(state) { this.state = state; }
  async load() {
    let board = await this.state.storage.get("board");
    if (!board || board.date !== today()) board = { date: today(), entries: {} };
    return board;
  }
  view(board) {
    const entries = Object.values(board.entries)
      .sort((a, b) => b.score - a.score).slice(0, 10);
    return { date: board.date, entries, daily: dailyChallenge() };
  }
  async fetch(request) {
    const board = await this.load();
    if (request.method === "POST") {
      let data;
      try { data = await request.json(); } catch { return json({ ok: false }, 400); }
      const name = String(data.name || "Snowy").slice(0, 20).trim() || "Snowy";
      const num = (k, cap) => Math.max(0, Math.min(cap, parseInt(data[k]) || 0));
      const e = board.entries[name] || { name, score: 0, hits: 0, snowmen: 0, target: 0, igloo: 0, badge: false };
      for (const [k, cap] of [["score", 100000], ["hits", 10000], ["snowmen", 1000], ["target", 100000], ["igloo", 10000]])
        e[k] = Math.max(e[k] || 0, num(k, cap));
      const ch = dailyChallenge();
      const progress = e[ch.kind] || 0;
      if (progress >= ch.goal) e.badge = true;
      board.entries[name] = e;
      await this.state.storage.put("board", board);
      return json({ ok: true, daily: ch, progress, badge: e.badge, ...this.view(board) });
    }
    return json(this.view(board));
  }
}

/* ---------------- Room ---------------- */
export class Room {
  constructor(state, env) {
    this.state = state; this.env = env;
    this.players = new Map();       // id -> player
    this.sockets = new Map();       // id -> ws
    this.entities = new Map();      // id -> entity
    this.dirtyPlayers = new Map();
    this.dirtyEntities = new Map();
    this.deleted = new Set();
    this.weather = pick(WEATHERS);
    this.dayStartedAt = Date.now() - Math.random() * 240000;
    this.teamScores = { red: 0, blue: 0 };
    this.kind = null; this.code = null; this.created = false;
    this.flushTimer = null;
    this.state.blockConcurrencyWhile(async () => {
      const saved = await this.state.storage.get("room");
      if (saved) { this.created = true; this.kind = saved.kind; this.code = saved.code; }
      const ents = await this.state.storage.get("entities");
      if (ents) for (const e of ents) this.entities.set(e.id, e);
    });
  }
  broadcast(msg, exclude = null) {
    const payload = JSON.stringify(msg);
    for (const [pid, ws] of this.sockets) {
      if (pid === exclude) continue;
      try { ws.send(payload); } catch { /* dead socket cleaned on close */ }
    }
  }
  scheduleFlush() {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      if (!this.dirtyPlayers.size && !this.dirtyEntities.size && !this.deleted.size) return;
      const msg = { type: "snapshot",
        players: [...this.dirtyPlayers.values()],
        entities: [...this.dirtyEntities.values()],
        deleted: [...this.deleted] };
      this.dirtyPlayers.clear(); this.dirtyEntities.clear(); this.deleted.clear();
      this.broadcast(msg);
      this.state.storage.put("entities", [...this.entities.values()]);
    }, 83); // ~12 Hz coalesced tick, same as the Python backend
  }
  async alarm() {
    // weather change every ~45-80s while the room has players
    if (this.players.size && this.kind !== "bot") {
      const choices = WEATHERS.filter(w => w !== this.weather);
      this.weather = pick(choices);
      this.broadcast({ type: "weather", weather: this.weather });
    }
    if (this.players.size)
      await this.state.storage.setAlarm(Date.now() + 45000 + Math.random() * 35000);
  }
  async fetch(request) {
    const kind = request.headers.get("x-room-kind");
    const code = request.headers.get("x-room-code") || null;
    const create = request.headers.get("x-room-create") === "1";
    const botLobby = request.headers.get("x-bot-lobby") === "1";
    if (create && !this.created) {
      this.created = true; this.kind = kind; this.code = code;
      await this.state.storage.put("room", { kind, code });
    }
    if (!this.kind) { this.kind = kind; this.code = code; }
    const pair = new WebSocketPair();
    const [client, server] = Object.values(pair);
    server.accept();
    const playerId = uid();
    let joined = false, player = null;
    let lastChat = 0, lastEvent = 0, lastPlayer = 0, lastEntity = 0;
    const joinTimer = setTimeout(() => { if (!joined) try { server.close(); } catch {} }, 30000);

    server.addEventListener("message", async ev => {
      let msg;
      try { msg = JSON.parse(ev.data); } catch { return; }
      if (!joined) {
        if (msg.type !== "join") {
          server.send(JSON.stringify({ type: "error", message: "join first" }));
          server.close(); return;
        }
        if (this.kind === "room" && !this.created) {
          server.send(JSON.stringify({ type: "error", message: "Room not found. Check the code." }));
          server.close(); return;
        }
        if (this.kind === "room" && this.players.size >= 20) {
          server.send(JSON.stringify({ type: "error", message: "Room is full (20 players)." }));
          server.close(); return;
        }
        joined = true; clearTimeout(joinTimer);
        player = {
          id: playerId,
          name: String(msg.name || "Snowy").slice(0, 20),
          avatar: msg.avatar || {},
          x: msg.x ?? 1200, pose: "idle", facing: 1,
          team: this.players.size % 2 === 0 ? "red" : "blue",
        };
        this.players.set(playerId, player);
        this.sockets.set(playerId, server);
        server.send(JSON.stringify({
          type: "joined", playerId, roomKind: this.kind,
          roomCode: this.kind === "room" ? this.code : null,
          botLobby, players: [...this.players.values()],
          entities: [...this.entities.values()],
          weather: this.weather, team: player.team,
          teamScores: this.teamScores,
          dayElapsed: (Date.now() - this.dayStartedAt) / 1000,
        }));
        this.broadcast({ type: "player_joined", player }, playerId);
        if (this.players.size === 1)
          this.state.storage.setAlarm(Date.now() + 45000 + Math.random() * 35000);
        return;
      }
      const now = Date.now();
      switch (msg.type) {
        case "player": {
          if (now - lastPlayer < 50) return;
          lastPlayer = now;
          const st = msg.state || {};
          const delta = {};
          for (const k of ["x", "pose", "facing", "carryR", "handLift", "react", "bubble", "petKind", "petX", "team"])
            if (k in st) delta[k] = st[k];
          Object.assign(player, delta);
          const buf = this.dirtyPlayers.get(playerId) || { id: playerId };
          Object.assign(buf, delta);
          this.dirtyPlayers.set(playerId, buf);
          this.scheduleFlush();
          break;
        }
        case "entity": case "entities": {
          if (now - lastEntity < 40) return;
          lastEntity = now;
          const incoming = msg.type === "entity" ? [msg.entity] : (msg.entities || []).slice(0, 40);
          for (const e of incoming) {
            if (!e || typeof e !== "object" || !e.id) continue;
            e.owner = playerId;
            if (this.entities.size >= 400 && !this.entities.has(e.id)) continue;
            this.entities.set(e.id, e);
            this.dirtyEntities.set(e.id, e);
            this.deleted.delete(e.id);
          }
          this.scheduleFlush();
          break;
        }
        case "entity_del": {
          if (this.entities.delete(msg.id)) {
            this.dirtyEntities.delete(msg.id);
            this.deleted.add(msg.id);
            this.scheduleFlush();
          }
          break;
        }
        case "hit": {
          const target = this.players.get(String(msg.targetId));
          if (target && target.team !== player.team) {
            this.teamScores[player.team]++;
            this.broadcast({ type: "team_scores", teamScores: this.teamScores });
          }
          this.broadcast({ type: "hit", targetId: msg.targetId, fromId: playerId }, playerId);
          break;
        }
        case "chat": case "emoji": {
          if (now - lastChat < 800) return;
          lastChat = now;
          let text;
          if (msg.type === "chat") {
            text = String(msg.text || "").trim().slice(0, 140);
            if (!text) return;
          } else {
            text = String(msg.text || "");
            if (!["❄️", "⛄", "🎯", "😂", "🥶", "👍", "❤️", "🔥"].includes(text)) return;
          }
          this.broadcast({ type: msg.type, fromId: playerId, name: player.name, text }, playerId);
          break;
        }
        case "event": {
          if (now - lastEvent < 1000) return;
          lastEvent = now;
          if (["race_start", "race_finish", "target_start", "igloo_done"].includes(msg.kind))
            this.broadcast({ type: "event", kind: msg.kind, fromId: playerId, name: player.name }, playerId);
          break;
        }
        case "ping":
          server.send(JSON.stringify({ type: "pong" }));
          break;
      }
    });
    const cleanup = () => {
      clearTimeout(joinTimer);
      if (this.sockets.get(playerId) === server) {
        this.sockets.delete(playerId);
        if (this.players.delete(playerId))
          this.broadcast({ type: "player_left", playerId });
      }
    };
    server.addEventListener("close", cleanup);
    server.addEventListener("error", cleanup);
    return new Response(null, { status: 101, webSocket: client });
  }
}
