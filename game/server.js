import "dotenv/config";
import { readBasePath } from "./lib/base-path.mjs";
import { resolve, sep } from "node:path";
import http from "node:http";
import { spawn } from "node:child_process";
import { isIP } from "node:net";
import { randomInt, randomUUID } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  writeFileSync,
  renameSync,
  existsSync,
  readdirSync,
} from "node:fs";
import { WebSocketServer } from "ws";
import { SignJWT, jwtVerify } from "jose";
import * as battle from "./lib/engine.js";
import { playerView } from "./lib/player-view.js";
import { roundRecord } from "./lib/round-record.js";
import { createAISeats, people, readAICommands } from "./lib/ai-seats.js";
import { ActionReceipts, validActionId } from "./lib/action-receipts.js";

function number(key, max) {
  const v = process.env[key];
  if (!/^[1-9]\d*$/.test(v) || Number(v) > max) throw Error("Invalid " + key);
  return Number(v);
}
const port = number("PORT", 65535),
  turn = number("TURN_SECONDS", 86400),
  claim = number("CLAIM_SECONDS", 86400);
for (const k of ["DEBUG", "SECURE_COOKIE"])
  if (!["0", "1"].includes(process.env[k])) throw Error("Invalid " + k);
if ((process.env.JWT_SECRET || "").length < 32)
  throw Error("Invalid JWT_SECRET");
// AI players are optional: without a command no kind is offered.
const aiCommands = readAICommands(process.env),
  aiLimit = process.env.AI_SEATS_MAX ? number("AI_SEATS_MAX", 1000) : 12;
const secret = new TextEncoder().encode(process.env.JWT_SECRET);
// Proxy mode only listens on loopback. NGINX terminates TLS and overwrites
// X-Real-IP, so browser-supplied forwarding headers cannot set rate-limit keys.
const publicOrigin = process.env.PUBLIC_ORIGIN || "";
const listenHost =
  publicOrigin || process.env.LOCALHOST_ONLY === "1" ? "127.0.0.1" : "0.0.0.0";
const secureCookie = process.env.SECURE_COOKIE === "1";
if (publicOrigin) {
  const url = URL.parse(publicOrigin);
  if (
    !url ||
    url.protocol !== "https:" ||
    url.origin !== publicOrigin ||
    !secureCookie
  )
    throw Error(
      "PUBLIC_ORIGIN requires a canonical HTTPS origin and SECURE_COOKIE=1",
    );
}

const dataDir = resolve(process.env.MAHJONG_DATA_DIR || ".data");
const usersFile = resolve(dataDir, "users.json");
const roomsFile = resolve(dataDir, "rooms.json");
const gamesDir = resolve(dataDir, "games");
mkdirSync(gamesDir, { recursive: true });
function load(path, fallback) {
  return existsSync(path) ? JSON.parse(readFileSync(path, "utf8")) : fallback;
}
function save(path, data) {
  writeFileSync(path + ".tmp", JSON.stringify(data), { mode: 0o600 });
  renameSync(path + ".tmp", path);
}
const users = new Map(Object.entries(load(usersFile, {}))),
  rooms = load(roomsFile, []),
  sockets = new Map();
const receipts = new ActionReceipts();
const records = readdirSync(gamesDir)
  .filter((f) => f.endsWith(".json"))
  .map((f) => {
    const { game, record } = load(resolve(gamesDir, f));
    for (const d of game?.decisions ?? []) receipts.remember(game, d);
    return record;
  });
for (const room of rooms)
  for (const d of room.game?.decisions ?? []) receipts.remember(room.game, d);
// Publish the account only after its new credentials have been saved.
function saveUser(name, entry) {
  save(usersFile, { ...Object.fromEntries(users), [name]: entry });
  users.set(name, entry);
}
const own = (n) => rooms.find((r) => r.members.includes(n));
function check(ok, msg = "invalidMove") {
  if (!ok) throw Error(msg);
}
function stamp(ms) {
  return new Date(ms)
    .toISOString()
    .slice(0, 19)
    .replace(/[-:]/g, "")
    .replace("T", "-");
}
function summary(r) {
  return {
    id: r.id,
    owner: r.owner,
    seats: r.seats,
    created: r.created,
    playing: !!r.game,
    startKey: r.startKey ?? String(r.created),
  };
}
function persist() {
  save(roomsFile, rooms);
}
function archiveFile(r) {
  return resolve(gamesDir, stamp(r.started) + "_" + r.id + ".json");
}
function archive(r) {
  const g = r.game;
  const record = roundRecord(g, r.id, r.started, Date.now());
  save(archiveFile(r), {
    record,
    game: g,
  });
  records.unshift(record);
  r.last = record;
  // The room's running totals, by player name, over every finished round.
  // A round still starts every player at 0 (RULES.zh.md, "初始分数"); the
  // totals are kept apart from the game, so the rules code does not see them.
  r.totals ??= {};
  record.players.forEach((name, i) => {
    r.totals[name] = (r.totals[name] ?? 0) + record.scores[i];
  });
  r.lastSound = roundSound(g);
  r.game = null;
}
function deadline(r) {
  r.deadline = Date.now() + 1000 * (r.game.phase === "claim" ? claim : turn);
}
function advance(r, fn) {
  const g = r.game,
    phase = g.phase,
    actor = g.turn,
    draws = g.wall.length,
    opening = g.openings?.length;
  fn();
  if (g.phase === "finished") archive(r);
  else if (
    opening !== g.openings?.length ||
    phase !== g.phase ||
    actor !== g.turn ||
    draws !== g.wall.length
  )
    deadline(r);
}
function leave(r, n, stand) {
  check(!r.game || !r.seats.includes(n));
  r.seats = r.seats.map((x) => (x === n ? null : x));
  if (!stand) r.members = r.members.filter((x) => x !== n);
  if (n === r.owner) {
    // Only a person can own a room. A room without people is closed, and
    // its AI players are stopped.
    const others = people(r).filter((x) => x !== n);
    if (others.length) r.owner = others[randomInt(others.length)];
    else {
      for (const name of Object.keys(r.ai ?? {})) ai.remove(r, name);
      rooms.splice(rooms.indexOf(r), 1);
    }
  }
}
/** What a seated player may toss at another seat. */
const TOSSES = ["tomato", "tea", "coffee", "flower"];
/** The longest line a player may say, in characters (80 fits ~10 English words). */
const TALK_LENGTH = 80;
/** How many recent lines of table talk each snapshot carries. */
const TALK_KEPT = 12;
/** The shortest pause between two lines from one player. */
const TALK_PAUSE_MS = 600;
/**
 * Add a line of table talk to a room: something a player said, or something
 * tossed at another seat. Table talk never changes the game. Like the sound
 * cues, the recent lines travel with every snapshot, and a client shows the
 * sequence numbers it has not seen yet. A player who talks faster than
 * `TALK_PAUSE_MS` is ignored without an error.
 */
function talk(r, n, line) {
  const now = Date.now();
  r.spoke ??= {};
  if (now - (r.spoke[n] ?? 0) < TALK_PAUSE_MS) return;
  r.spoke[n] = now;
  r.talkSequence = (r.talkSequence ?? 0) + 1;
  r.talk = [
    ...(r.talk ?? []),
    { sequence: r.talkSequence, from: n, ...line },
  ].slice(-TALK_KEPT);
}
function command(n, m) {
  const r = own(n);
  let receiptGame, receiptDecision;
  switch (m.action) {
    case "say": {
      // One short line of visible characters. Control characters become
      // spaces, and the cut is made between characters, not inside an emoji.
      const text =
        typeof m.text === "string"
          ? [...m.text.replace(/\p{C}+/gu, " ").trim()]
              .slice(0, TALK_LENGTH)
              .join("")
          : "";
      check(r?.seats.includes(n) && text);
      talk(r, n, { kind: "say", text });
      break;
    }
    case "toss":
      check(
        r?.seats.includes(n) &&
          TOSSES.includes(m.item) &&
          typeof m.to === "string" &&
          m.to !== n &&
          r.seats.includes(m.to),
      );
      talk(r, n, { kind: "toss", item: m.item, to: m.to });
      break;
    case "create": {
      check(!r);
      const used = new Set(rooms.map((x) => x.id)),
        free = Array.from({ length: 9000 }, (_, i) => 1000 + i).filter(
          (id) => !used.has(id),
        );
      check(free.length, "noIds");
      rooms.push({
        id: free[randomInt(free.length)],
        created: Date.now(),
        owner: n,
        members: [n],
        seats: [n, null, null, null],
        game: null,
      });
      break;
    }
    case "join": {
      const dest = rooms.find((x) => x.id === m.id);
      check(!r && dest && !dest.game);
      dest.members.push(n);
      break;
    }
    case "leave":
    case "stand":
      check(r);
      leave(r, n, m.action === "stand");
      break;
    case "addAI":
      // Only the owner adds an AI player, to a free seat, between rounds.
      check(
        r &&
          !r.game &&
          r.owner === n &&
          Number.isInteger(m.seat) &&
          r.seats[m.seat] === null &&
          ai.kinds.includes(m.kind) &&
          ai.hasRoom(),
      );
      ai.add(r, m.seat, m.kind);
      break;
    case "removeAI":
      check(r && !r.game && r.owner === n && Object.hasOwn(r.ai ?? {}, m.name));
      ai.remove(r, m.name);
      break;
    case "seat":
      check(
        r && !r.game && Number.isInteger(m.seat) && r.seats[m.seat] === null,
      );
      r.seats = r.seats.map((x) => (x === n ? null : x));
      r.seats[m.seat] = n;
      break;
    case "start": {
      const occupied =
        r?.seats.flatMap((name, seat) => (name ? [{ name, seat }] : [])) ?? [];
      check(
        r &&
          !r.game &&
          r.owner === n &&
          occupied.length >= 2 &&
          m.key === (r.startKey ?? String(r.created)),
      );
      r.started = Date.now();
      check(!existsSync(archiveFile(r)));
      // The protocol takes a physical seat. Engine turns index occupied seats.
      const dealerSeat =
        m.dealer === undefined
          ? (
              occupied.find(({ seat }) => seat >= (r.nextDealer ?? 0)) ??
              occupied[0]
            ).seat
          : m.dealer;
      const dealer = occupied.findIndex(({ seat }) => seat === dealerSeat);
      r.game = battle.deal(
        occupied.map(({ name }) => name),
        dealer,
      );
      r.nextDealer = (dealerSeat + 1) % r.seats.length;
      r.startKey = randomUUID();
      r.last = null;
      deadline(r);
      break;
    }
    default: {
      if (m.actionId !== undefined) {
        check(validActionId(m.actionId));
        const confirmed = receipts.lookup(n, m.actionId, m);
        if (confirmed) {
          send(n, { type: "receipt", ...confirmed });
          return;
        }
      }
      check(r?.game);
      advance(r, () => {
        battle.act(
          r.game,
          r.game.players.findIndex((p) => p.name === n),
          m,
        );
        // An optional client correlation ID ties one accepted retry to the archive.
        const accepted = r.game.decisions.at(-1);
        if (m.actionId !== undefined) {
          accepted.actionId = m.actionId;
          receiptGame = r.game;
          receiptDecision = accepted;
        }
        if (
          typeof m.attemptId === "string" &&
          m.attemptId.length <= 128 &&
          m.attemptId
        )
          accepted.attemptId = m.attemptId;
      });
    }
  }
  persist();
  if (receiptDecision) {
    const receipt = receipts.remember(receiptGame, receiptDecision);
    send(n, { type: "receipt", ...receipt });
  }
  broadcast();
}
function roundSound(game) {
  return { round: game.id, cues: game.cues ?? [] };
}
// Construct each snapshot for its recipient. The shuffled wall stays server-side.
function snapshot(n) {
  const r = own(n),
    g = r?.game,
    i = g?.players.findIndex((p) => p.name === n);
  return {
    type: "state",
    name: n,
    // The kinds of AI player an owner may add; empty when none is set up.
    aiKinds: ai.kinds,
    rooms: rooms.map(summary),
    records: records
      .filter((x) => x.players.includes(n))
      .sort((a, b) => b.start - a.start || b.end - a.end || a.id - b.id),
    room: r
      ? {
          ...summary(r),
          members: r.members.map((name) => ({
            name,
            online: sockets.has(name),
          })),
          // Which members are AI players, and of which kind.
          ai: r.ai ?? {},
          last: r.last,
          // Points of each player over the finished rounds of this room.
          totals: r.totals ?? {},
          sound: g ? roundSound(g) : r.lastSound,
          talk: r.talk ?? [],
          game: g ? playerView(g, i, r.deadline) : null,
        }
      : null,
  };
}
function log(n, d, m) {
  if (process.env.DEBUG === "1") console.log(n, d, JSON.stringify(m));
}
function send(n, m) {
  const ws = sockets.get(n);
  if (ws?.readyState === 1) {
    if (ws.bufferedAmount > 1024 * 1024) return ws.terminate();
    log(n, "server -> client", m);
    ws.send(JSON.stringify(m));
  }
}
function broadcast() {
  for (const n of sockets.keys()) send(n, snapshot(n));
}
async function identity(req) {
  const token = (req.headers.cookie || "")
    .split(";")
    .map((x) => x.trim())
    .find((x) => x.startsWith("session="))
    ?.slice(8);
  try {
    const { payload } = await jwtVerify(token, secret, {
      algorithms: ["HS256"],
    });
    // An account, or an AI player that this server started.
    const version = users.get(payload.sub)?.version ?? ai.version(payload.sub);
    if (version === payload.v) return payload.sub;
  } catch {}
}
// Next exports the browser application at build time. Bun serves its static
// files and the authenticated WebSocket on the same LAN-visible listener.
const basePath = readBasePath(process.env.BASE_PATH);
const cookiePath = basePath + "/";
/** Sign a session token for an account or an AI player. */
function sessionToken(name, version) {
  return new SignJWT({ v: version })
    .setProtectedHeader({ alg: "HS256" })
    .setSubject(name)
    .setExpirationTime("30d")
    .sign(secret);
}
const ai = createAISeats({
  commands: aiCommands,
  limit: aiLimit,
  url: `http://127.0.0.1:${port}${basePath}`,
  token: sessionToken,
  spawn,
});
/** AI players leave a room that no person has visited for this long. */
const AI_IDLE_MS = 10 * 60 * 1000;
const cookieAttributes = `Path=${cookiePath}; HttpOnly; SameSite=Strict${secureCookie ? "; Secure" : ""}`;
let authInFlight = 0;
const root = resolve("out"),
  attempts = new Map();
if (!existsSync(root + "/index.html")) throw Error("Run bun run build first");
async function handler(req, res, pathname) {
  let path;
  try {
    const decoded = decodeURIComponent(pathname);
    if (decoded.includes("\0")) return res.writeHead(400).end();
    path = resolve(root, "." + decoded);
  } catch {
    res.writeHead(400).end();
    return;
  }
  if (path === root) path = resolve(root, "index.html");
  if (!path.startsWith(root + sep) || !["GET", "HEAD"].includes(req.method)) {
    res.writeHead(404).end();
    return;
  }
  const file = Bun.file(path);
  if (!(await file.exists())) {
    res.writeHead(404).end();
    return;
  }
  res.setHeader("Content-Type", file.type);
  res.end(
    req.method === "HEAD" ? undefined : Buffer.from(await file.arrayBuffer()),
  );
}
// Agents can authenticate without an Origin header. Browsers must use the
// configured public HTTPS origin, or the same local origin in LAN mode.
function originOK(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return (
    origin ===
    (publicOrigin || `${secureCookie ? "https" : "http"}://${req.headers.host}`)
  );
}
const server = http.createServer(
  { requestTimeout: 15000, headersTimeout: 10000, maxHeaderSize: 16384 },
  async (req, res) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader(
      "Content-Security-Policy",
      "frame-ancestors 'none'; object-src 'none'; base-uri 'none'",
    );
    res.setHeader("Referrer-Policy", "same-origin");
    const pathname = req.url.split("?")[0];
    if (basePath && pathname === basePath)
      return res.writeHead(308, { Location: basePath + "/" }).end();
    if (!pathname.startsWith(basePath + "/")) return res.writeHead(404).end();
    const path = pathname.slice(basePath.length);
    if (!path.startsWith("/auth/")) return handler(req, res, path);
    res.setHeader("Content-Type", "application/json");
    res.setHeader("Cache-Control", "no-store");
    let admitted = false;
    try {
      const n = await identity(req);
      if (path.startsWith("/auth/action-receipt/") && req.method === "GET") {
        if (!n) return res.writeHead(401).end();
        const id = path.slice("/auth/action-receipt/".length);
        if (!validActionId(id)) return res.writeHead(400).end();
        return res.end(JSON.stringify({ receipt: receipts.lookup(n, id) }));
      }
      if (path === "/auth/me" && req.method === "GET")
        return res.end(JSON.stringify({ name: n || null }));
      check(
        req.method === "POST" &&
          req.headers["content-type"]?.startsWith("application/json"),
        "invalidRequest",
      );
      check(originOK(req), "originMismatch");
      if (path === "/auth/logout") {
        res.setHeader("Set-Cookie", `session=; ${cookieAttributes}; Max-Age=0`);
        return res.end("{}");
      }
      const proxyIp = req.headers["x-real-ip"];
      const ip =
          publicOrigin && isIP(proxyIp ?? "")
            ? proxyIp
            : req.socket.remoteAddress,
        now = Date.now(),
        a = attempts.get(ip);
      if (!a || now > a.until)
        attempts.set(ip, { count: 0, until: now + 60000 });
      check(++attempts.get(ip).count <= 40, "rateLimit");
      // Limit simultaneous password hashes across clients as well as per-IP attempts.
      check(authInFlight < 4, "rateLimit");
      authInFlight++;
      admitted = true;
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        check(body.length <= 8192, "invalidRequest");
      }
      let payload;
      try {
        payload = JSON.parse(body);
      } catch {
        throw Error("invalidRequest");
      }
      check(
        payload && typeof payload === "object" && !Array.isArray(payload),
        "invalidRequest",
      );
      const { username, password, current } = payload;
      check(
        typeof password === "string" &&
          password.length >= 6 &&
          password.length <= 1024,
        "credentials",
      );
      const user = path === "/auth/password" ? n : username;
      check(
        typeof user === "string" && /^[A-Za-z0-9_]{2,32}$/.test(user),
        "credentials",
      );
      if (path === "/auth/signup") {
        check(!users.has(user), "unavailable");
        const hash = await Bun.password.hash(password);
        check(!users.has(user), "unavailable");
        saveUser(user, { hash, version: randomUUID() });
      } else {
        const entry = users.get(user);
        check(
          path !== "/auth/password" || typeof current === "string",
          "credentials",
        );
        check(
          entry &&
            (await Bun.password.verify(
              path === "/auth/password" ? current : password,
              entry.hash,
            )),
          "credentials",
        );
        if (path === "/auth/password") {
          const hash = await Bun.password.hash(password);
          check(users.get(user) === entry, "credentials");
          saveUser(user, { hash, version: randomUUID() });
          sockets.get(user)?.close(4002, "reauthenticate");
        } else check(path === "/auth/login", "invalidRequest");
      }
      const token = await sessionToken(user, users.get(user).version);
      res.setHeader(
        "Set-Cookie",
        `session=${token}; ${cookieAttributes}; Max-Age=2592000`,
      );
      res.end(JSON.stringify({ name: user }));
    } catch (e) {
      const status = new Map([
        ["invalidRequest", 400],
        ["credentials", 400],
        ["unavailable", 400],
        ["originMismatch", 403],
        ["rateLimit", 429],
      ]).get(e.message);
      if (!status)
        console.error("Authentication failed", { code: e.code ?? e.name });
      res.statusCode = status ?? 500;
      res.end(
        JSON.stringify({ error: status ? e.message : "authUnavailable" }),
      );
    } finally {
      if (admitted) authInFlight--;
    }
  },
);
const wss = new WebSocketServer({ noServer: true, maxPayload: 4096 });
server.on("upgrade", async (req, socket, head) => {
  if (req.url !== basePath + "/ws") return socket.destroy();
  const n = originOK(req) ? await identity(req) : undefined;
  if (!n) {
    socket.end("HTTP/1.1 403 Forbidden\r\n\r\n");
    return;
  }
  wss.handleUpgrade(req, socket, head, (ws) => {
    if (sockets.has(n)) {
      ws.close(4001, "duplicate");
      return;
    }
    sockets.set(n, ws);
    ws.alive = true;
    ws.on("error", () => ws.terminate());
    ws.on("pong", () => (ws.alive = true));
    let windowStart = Date.now(),
      messages = 0;
    ws.on("message", (raw, binary) => {
      try {
        if (Date.now() - windowStart > 1000) {
          windowStart = Date.now();
          messages = 0;
        }
        if (++messages > 30) return ws.close(1008, "rateLimit");
        check(!binary);
        const m = JSON.parse(raw);
        log(n, "client -> server", m);
        command(n, m);
      } catch (e) {
        send(n, {
          type: "error",
          error: e.message === "noIds" ? "noIds" : "invalidMove",
        });
      }
    });
    ws.on("close", () => {
      sockets.delete(n);
      broadcast();
    });
    broadcast();
  });
});
setInterval(() => {
  for (const ws of sockets.values()) {
    if (!ws.alive) ws.terminate();
    else {
      ws.alive = false;
      ws.ping();
    }
  }
  for (const [k, v] of attempts) if (v.until < Date.now()) attempts.delete(k);
  // AI players do not wait forever in a room that its people have left
  // without closing it. A running round is finished first.
  let changed = false;
  for (const r of rooms) {
    if (!Object.keys(r.ai ?? {}).length) continue;
    if (people(r).some((name) => sockets.has(name))) r.peopleSeen = Date.now();
    else if (!r.game && Date.now() - (r.peopleSeen ?? 0) > AI_IDLE_MS) {
      for (const name of Object.keys(r.ai)) ai.remove(r, name);
      changed = true;
    }
  }
  if (changed) {
    persist();
    broadcast();
  }
}, 30000);
setInterval(() => {
  for (const r of rooms)
    if (r.game && Date.now() >= r.deadline) {
      const g = r.game,
        waiting = g.players
          .map((_, i) => i)
          .filter((i) => battle.options(g, i).length);
      advance(r, () => {
        for (const i of waiting) battle.automatic(g, i);
      });
      if (r.game) deadline(r);
      persist();
      broadcast();
    }
}, 250);
server.listen(port, listenHost, () => {
  console.log(
    `Mahjong listening on ${port} at ${basePath || ""}/${publicOrigin ? " for " + publicOrigin : ""}`,
  );
  // The rooms were saved with their AI players: start those again. Their
  // people get ten minutes to come back before the AI players leave.
  for (const r of rooms) {
    r.peopleSeen = Date.now();
    ai.restore(r);
  }
  persist();
});
// The AI players are processes of this server and stop with it.
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    ai.stopAll();
    process.exit(0);
  });
