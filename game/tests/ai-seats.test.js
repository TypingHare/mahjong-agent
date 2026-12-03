import { test, expect } from "bun:test";
import { mkdtempSync, symlinkSync, rmSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import {
  AGENT_NAMES,
  createAISeats,
  people,
  readAICommands,
} from "../lib/ai-seats.js";

/** A stand-in for `spawn`: remembers what was started and never runs it. */
function fakeSpawn() {
  const started = [];
  const spawn = (command, args, options) => {
    const child = new EventEmitter();
    child.pid = 100000 + started.length;
    child.killed = false;
    child.kill = () => (child.killed = true);
    started.push({ command, args, env: options.env, child });
    return child;
  };
  return { spawn, started };
}
function emptyRoom() {
  return {
    id: 1234,
    owner: "amy",
    members: ["amy"],
    seats: ["amy", null, null, null],
  };
}
const settle = () => Bun.sleep(5);

test("a kind of AI player is offered only when its command is set", () => {
  const commands = readAICommands({
    AI_EBONY_COMMAND: "uv run  --project ../harness python ai/ebony_seat.py",
    AI_AGENT_COMMAND: " ",
  });
  expect([...commands.keys()]).toEqual(["ebony"]);
  expect(commands.get("ebony")).toEqual([
    "uv",
    "run",
    "--project",
    "../harness",
    "python",
    "ai/ebony_seat.py",
  ]);
  expect(readAICommands({}).size).toBe(0);
});

test("AI seats are added, named, limited, restarted and removed", async () => {
  const { spawn, started } = fakeSpawn();
  const seats = createAISeats({
    commands: readAICommands({
      AI_EBONY_COMMAND: "ebony --flag",
      AI_AGENT_COMMAND: "agent",
    }),
    limit: 2,
    url: "http://127.0.0.1:3000/mahjong",
    token: async (name, version) => `token-${name}-${version}`,
    spawn,
    restartMs: 1,
    // Always the first free nickname, so the test knows the name.
    random: () => 0,
  });
  expect(seats.kinds).toEqual(["ebony", "agent"]);
  const room = emptyRoom();
  const first = seats.add(room, 2, "ebony");
  const second = seats.add(room, 1, "agent");
  expect([first, second]).toEqual(["Ebony-1", AGENT_NAMES[0]]);
  expect(room.seats).toEqual(["amy", AGENT_NAMES[0], "Ebony-1", null]);
  expect(room.ai).toEqual({ "Ebony-1": "ebony", [AGENT_NAMES[0]]: "agent" });
  expect(people(room)).toEqual(["amy"]);
  expect(seats.hasRoom()).toBe(false);
  await settle();
  // Each seat is one process, with what it needs in its environment.
  expect(started.map((s) => [s.command, ...s.args])).toEqual([
    ["ebony", "--flag"],
    ["agent"],
  ]);
  const env = started[0].env;
  expect(env.MAHJONG_AI_URL).toBe("http://127.0.0.1:3000/mahjong");
  expect(env.MAHJONG_AI_ROOM).toBe("1234");
  expect(env.MAHJONG_AI_SEAT).toBe("2");
  expect(env.MAHJONG_AI_NAME).toBe("Ebony-1");
  expect(env.MAHJONG_AI_COOKIE).toBe(
    "session=token-Ebony-1-" + seats.version("Ebony-1"),
  );
  expect("JWT_SECRET" in env).toBe(false);
  expect(seats.version("amy")).toBeUndefined();

  // A process that stops by itself is started again.
  started[0].child.emit("exit", 1);
  await Bun.sleep(20);
  expect(started.length).toBe(3);
  expect(started[2].env.MAHJONG_AI_NAME).toBe("Ebony-1");

  // A removed seat leaves the room, its process is stopped and stays stopped.
  seats.remove(room, "Ebony-1");
  expect(room.seats).toEqual(["amy", AGENT_NAMES[0], null, null]);
  expect(room.members).toEqual(["amy", AGENT_NAMES[0]]);
  expect(room.ai).toEqual({ [AGENT_NAMES[0]]: "agent" });
  expect(seats.version("Ebony-1")).toBeUndefined();
  started[2].child.emit("exit", 0);
  await Bun.sleep(20);
  expect(started.length).toBe(3);
  expect(seats.hasRoom()).toBe(true);
  // The freed name is used again.
  expect(seats.add(room, 3, "ebony")).toBe("Ebony-1");
  seats.stopAll();
  expect(seats.version(AGENT_NAMES[0])).toBeUndefined();
});

test("a saved room gets its AI players back, unless the kind was switched off", async () => {
  const { spawn, started } = fakeSpawn();
  const seats = createAISeats({
    commands: readAICommands({ AI_EBONY_COMMAND: "ebony" }),
    limit: 12,
    url: "http://127.0.0.1:3000",
    token: async () => "token",
    spawn,
  });
  const room = {
    ...emptyRoom(),
    members: ["amy", "Ebony-3", "Agent-1"],
    seats: ["amy", "Ebony-3", "Agent-1", null],
    ai: { "Ebony-3": "ebony", "Agent-1": "agent" },
  };
  seats.restore(room);
  await settle();
  expect(started.map((s) => s.env.MAHJONG_AI_NAME)).toEqual(["Ebony-3"]);
  expect(started[0].env.MAHJONG_AI_SEAT).toBe("1");
  // The agent kind has no command any more: its seat is given up.
  expect(room.seats).toEqual(["amy", "Ebony-3", null, null]);
  expect(room.ai).toEqual({ "Ebony-3": "ebony" });
  seats.stopAll();
});

// The whole path on the real server: only the owner adds an AI player, the
// process connects with its own session, plays a round and is stopped again.
test("the owner of a room adds and removes an AI player on the real server", async () => {
  const cwd = mkdtempSync(resolve(".ai-seats-test-"));
  symlinkSync(resolve("out"), cwd + "/out");
  const port = 20000 + Math.floor(Math.random() * 30000),
    url = "http://127.0.0.1:" + port;
  const proc = Bun.spawn(["bun", resolve("server.js")], {
    cwd,
    env: {
      ...process.env,
      PORT: String(port),
      BASE_PATH: "",
      PUBLIC_ORIGIN: "",
      JWT_SECRET: "test-only-secret".repeat(3),
      SECURE_COOKIE: "0",
      DEBUG: "0",
      TURN_SECONDS: "1",
      CLAIM_SECONDS: "1",
      AI_EBONY_COMMAND: "bun " + resolve("tests/fake-ai-seat.js"),
      AI_AGENT_COMMAND: "",
      AI_SEATS_MAX: "2",
      AI_TEST_DIR: cwd,
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const clients = [];
  try {
    const ready = await proc.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("listening");
    async function signup(username) {
      const r = await fetch(url + "/auth/signup", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ username, password: "abcdef" }),
      });
      expect(r.status).toBe(200);
      return r.headers.get("set-cookie").split(";")[0];
    }
    function connect(cookie) {
      const ws = new WebSocket(url.replace("http", "ws") + "/ws", {
        headers: { Cookie: cookie },
      });
      clients.push(ws);
      const c = {
        state: null,
        errors: 0,
        send(m) {
          ws.send(JSON.stringify({ key: c.state?.room?.startKey, ...m }));
        },
      };
      ws.on("message", (data) => {
        const m = JSON.parse(data);
        if (m.type === "state") c.state = m;
        else if (m.type === "error") c.errors++;
      });
      return c;
    }
    async function until(fn) {
      for (let j = 0; j < 3000; j++) {
        if (fn()) return;
        await Bun.sleep(5);
      }
      throw Error("Timed out: " + fn);
    }
    const owner = connect(await signup("East")),
      guest = connect(await signup("West"));
    await until(() => owner.state && guest.state);
    // Only the kind with a command is offered.
    expect(owner.state.aiKinds).toEqual(["ebony"]);
    owner.send({ action: "create" });
    await until(() => guest.state.rooms.length);
    guest.send({ action: "join", id: guest.state.rooms[0].id });
    await until(() => guest.state.room);

    // Refused: not the owner, a kind that is not set up, a taken seat.
    guest.send({ action: "addAI", seat: 1, kind: "ebony" });
    await until(() => guest.errors === 1);
    owner.send({ action: "addAI", seat: 1, kind: "agent" });
    owner.send({ action: "addAI", seat: 0, kind: "ebony" });
    await until(() => owner.errors === 2);
    expect(owner.state.room.seats).toEqual(["East", null, null, null]);

    owner.send({ action: "addAI", seat: 1, kind: "ebony" });
    await until(() => owner.state.room.seats[1]);
    const name = owner.state.room.seats[1];
    expect(name).toBe("Ebony-1");
    expect(owner.state.room.ai).toEqual({ "Ebony-1": "ebony" });
    // Everyone in the room sees which member is an AI player.
    expect(guest.state.room.ai).toEqual({ "Ebony-1": "ebony" });
    // The process connects with the session the server gave it.
    await until(
      () => owner.state.room.members.find((m) => m.name === name)?.online,
    );
    const seat = JSON.parse(readFileSync(`${cwd}/${name}.json`, "utf8"));
    expect(seat.room).toBe(String(owner.state.room.id));
    expect(seat.seat).toBe("1");
    expect(seat.secret).toBe(false);

    // A person cannot take the seat, and only the owner removes the player.
    guest.send({ action: "seat", seat: 1 });
    guest.send({ action: "removeAI", name });
    await until(() => guest.errors === 3);
    // The limit of this server is two AI seats.
    owner.send({ action: "addAI", seat: 2, kind: "ebony" });
    await until(() => owner.state.room.seats[2] === "Ebony-2");
    owner.send({ action: "addAI", seat: 3, kind: "ebony" });
    await until(() => owner.errors === 3);

    const alive = (pid) => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    // Removing stops the process and frees the seat.
    owner.send({ action: "removeAI", name });
    await until(() => owner.state.room.seats[1] === null);
    expect(owner.state.room.ai).toEqual({ "Ebony-2": "ebony" });
    await until(() => !alive(seat.pid));

    // When the last person leaves, the room is closed and its AI players stop.
    // The second process may still be starting: wait until it has connected.
    await until(
      () => owner.state.room.members.find((m) => m.name === "Ebony-2")?.online,
    );
    const other = JSON.parse(readFileSync(`${cwd}/Ebony-2.json`, "utf8"));
    expect(alive(other.pid)).toBe(true);
    guest.send({ action: "leave" });
    await until(() => !guest.state.room);
    owner.send({ action: "leave" });
    await until(() => !owner.state.room && !owner.state.rooms.length);
    await until(() => !alive(other.pid));
    expect(JSON.parse(readFileSync(`${cwd}/.data/rooms.json`, "utf8"))).toEqual(
      [],
    );

    // A round with an AI player. The stand-in never answers, so the server's
    // time limit plays for it, as for any client that is slow.
    owner.send({ action: "create" });
    await until(() => owner.state.room);
    owner.send({ action: "addAI", seat: 3, kind: "ebony" });
    await until(() =>
      owner.state.room.members.some((m) => m.name === "Ebony-1" && m.online),
    );
    const playing = JSON.parse(readFileSync(`${cwd}/Ebony-1.json`, "utf8"));
    expect(playing.pid).not.toBe(seat.pid);
    owner.send({ action: "start" });
    await until(() => owner.state.room.game);
    expect(owner.state.room.game.players.map((p) => p.name)).toEqual([
      "East",
      "Ebony-1",
    ]);
    // The exchange of the AI seat is made by the time limit: the round goes on.
    await until(
      () =>
        owner.state.room.game.phase !== "exchange" ||
        owner.state.room.game.options.length,
    );
    // During a round nobody is added or removed.
    const refused = owner.errors;
    owner.send({ action: "removeAI", name: "Ebony-1" });
    owner.send({ action: "addAI", seat: 1, kind: "ebony" });
    await until(() => owner.errors === refused + 2);

    // The AI players are processes of the server and stop with it.
    expect(alive(playing.pid)).toBe(true);
    proc.kill();
    await proc.exited;
    await until(() => !alive(playing.pid));
  } finally {
    for (const ws of clients) ws.terminate();
    proc.kill();
    await proc.exited;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 120000);
