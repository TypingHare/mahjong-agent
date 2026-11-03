import assert from "node:assert/strict";
import { WebSocket } from "ws";
import type { Snapshot, Suit } from "../lib/types";

// Run against a separate server with a disposable DATA_DIR to keep real records clean.
const base = process.argv[2] ?? "http://localhost:3001";
const address = base.replace(/^http/, "ws") + "/ws";
const prefix = `qa${Date.now().toString(36)}`;
const clients: Client[] = [];
class Client {
  socket: WebSocket;
  state: Snapshot | null = null;
  sessionId = "";
  errors: string[] = [];
  updates = new Set<() => void>();
  constructor(
    public username: string,
    hello: Record<string, unknown>,
  ) {
    this.socket = new WebSocket(address);
    clients.push(this);
    this.socket.on("open", () => this.send(hello));
    this.socket.on("error", (error) => {
      console.error(error);
    });
    this.socket.on("message", (raw) => {
      const message = JSON.parse(raw.toString());
      if (message.type === "ping") {
        this.send({ type: "pong" });
        return;
      }
      if (message.type === "welcome") this.sessionId = message.sessionId;
      if (message.type === "state") this.state = message;
      if (message.type === "error") this.errors.push(message.code);
      for (const check of this.updates) check();
    });
  }
  send(input: Record<string, unknown>) {
    this.socket.send(JSON.stringify(input));
  }
  wait(
    predicate: (state: Snapshot) => boolean,
    timeout = 6000,
  ): Promise<Snapshot> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.updates.delete(check);
        reject(
          new Error(
            `Timed out waiting for ${this.username}; errors=${this.errors.join(",")}`,
          ),
        );
      }, timeout);
      const check = () => {
        if (this.state && predicate(this.state)) {
          clearTimeout(timer);
          this.updates.delete(check);
          resolve(this.state);
        }
      };
      this.updates.add(check);
      check();
    });
  }
  async error(input: Record<string, unknown>, expected: string) {
    const start = this.errors.length;
    const done = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.updates.delete(check);
        reject(new Error(`Missing error ${expected}`));
      }, 6000);
      const check = () => {
        if (this.errors.length > start) {
          clearTimeout(timer);
          this.updates.delete(check);
          assert.equal(this.errors.at(-1), expected);
          resolve();
        }
      };
      this.updates.add(check);
    });
    this.send(input);
    await done;
  }
  async close() {
    if (this.socket.readyState === WebSocket.CLOSED) return;
    await new Promise<void>((resolve) => {
      this.socket.once("close", resolve);
      this.socket.close();
    });
  }
}
async function human(suffix: string) {
  const username = `${prefix}_${suffix}`;
  const response = await fetch(base + "/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username }),
  });
  assert.equal(response.status, 200);
  const cookie = response.headers.get("set-cookie")!;
  assert.ok(cookie.includes("mahjong-agent-session-id="));
  assert.ok(!/expires=|max-age=/i.test(cookie));
  const { sessionId } = (await response.json()) as { sessionId: string };
  const client = new Client(username, { type: "hello", sessionId });
  await client.wait(() => true);
  return client;
}
try {
  assert.equal((await fetch(base)).status, 200);
  assert.equal((await fetch(base + "/assets/m1.svg")).status, 200);
  const alice = await human("Alice");
  const bob = await human("Bob");
  const duplicate = await fetch(base + "/api/session", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ username: alice.username }),
  });
  assert.equal(duplicate.status, 409);
  const duplicateSocket = new Client(alice.username, {
    type: "hello",
    sessionId: alice.sessionId,
  });
  await new Promise<void>((resolve) =>
    duplicateSocket.socket.once("close", () => resolve()),
  );
  assert.equal(duplicateSocket.errors[0], "usernameInUse");
  alice.send({ type: "room.create" });
  const created = await alice.wait((s) => Boolean(s.room));
  const roomId = created.room!.id;
  assert.match(roomId, /^\d{4}$/);
  await bob.wait((s) => s.rooms.some((r) => r.id === roomId));
  bob.send({ type: "room.join", roomId });
  await bob.wait((s) => s.room?.id === roomId);
  const agent = new Client(`${prefix}_Agent`, {
    type: "agent.join",
    username: `${prefix}_Agent`,
    roomId,
  });
  await agent.wait((s) => s.room?.id === roomId);
  const carol = await human("Carol");
  carol.send({ type: "room.join", roomId });
  await carol.wait((s) => s.room?.id === roomId);
  const watcher = await human("Watcher");
  watcher.send({ type: "room.join", roomId });
  await watcher.wait((s) => s.room?.members.length === 5);
  assert.ok(!watcher.state!.room!.seats.includes(watcher.username));
  bob.send({ type: "room.seat", seat: null });
  await bob.wait((s) => !s.room?.seats.includes(bob.username));
  bob.send({ type: "room.seat", seat: 1 });
  await bob.wait((s) => s.room?.seats[1] === bob.username);
  await bob.error({ type: "game.start" }, "ownerOnly");
  alice.send({ type: "game.start" });
  await watcher.wait((s) => s.room?.game?.phase === "selecting");
  const late = await human("Late");
  await late.error({ type: "room.join", roomId }, "gameStarted");
  await alice.wait((s) => Boolean(s.room?.game));
  assert.equal(
    alice.state!.room!.game!.players.filter((p) => p.hand).length,
    1,
  );
  assert.equal(
    watcher.state!.room!.game!.players.filter((p) => p.hand).length,
    4,
  );
  assert.deepEqual(watcher.state!.room!.game!.actions, []);
  await alice.error({ type: "room.leave" }, "cannotLeave");
  await watcher.error(
    {
      type: "game.action",
      revision: watcher.state!.room!.game!.revision,
      action: { type: "chooseSuit", suit: "m" },
    },
    "illegalAction",
  );

  const bobHand = bob.state!.room!.game!.players.find(
    (p) => p.username === bob.username,
  )!.hand;
  const bobToken = bob.sessionId;
  await bob.close();
  await watcher.wait((s) =>
    s.room!.members.some((m) => m.username === bob.username && !m.online),
  );
  const bobAgain = new Client(bob.username, {
    type: "hello",
    sessionId: bobToken,
  });
  await bobAgain.wait((s) => Boolean(s.room?.game));
  assert.deepEqual(
    bobAgain.state!.room!.game!.players.find(
      (p) => p.username === bob.username,
    )!.hand,
    bobHand,
  );
  const players = [alice, bobAgain, agent, carol];
  console.log(
    "PASS: sessions, duplicate rejection, discovery, seats, spectators, authorization, hidden hands, disconnect/rejoin.",
  );

  let actions = 0;
  while (watcher.state!.room!.game!.phase !== "finished") {
    assert.ok(
      actions++ < 1000,
      "Game should finish within a finite number of legal actions",
    );
    const revision = watcher.state!.room!.game!.revision;
    await Promise.all(
      players.map((p) => p.wait((s) => s.room!.game!.revision >= revision)),
    );
    const actor = players.find((p) => p.state!.room!.game!.actions.length);
    assert.ok(
      actor,
      "At least one player must have a legal action while the game is active",
    );
    const game = actor.state!.room!.game!;
    const hand = game.players.find((p) => p.username === actor.username)!.hand!;
    const available = game.actions;
    let action: Record<string, unknown>;
    if (available.some((a) => a.type === "chooseSuit")) {
      const suit = (["m", "p", "s"] as Suit[]).sort(
        (a, b) =>
          hand.filter((t) => t[0] === a).length -
          hand.filter((t) => t[0] === b).length,
      )[0];
      action = { type: "chooseSuit", suit };
    } else if (available.some((a) => a.type === "hu")) action = { type: "hu" };
    else if (available.some((a) => a.type === "kong"))
      action = {
        type: "kong",
        tile: available.find((a) => a.type === "kong")!.tiles?.[0],
      };
    else if (available.some((a) => a.type === "pong"))
      action = { type: "pong" };
    else if (available.some((a) => a.type === "pass"))
      action = { type: "pass" };
    else {
      const choices = available.find((a) => a.type === "discard")!.tiles!;
      const tile = [...choices].sort(
        (a, b) =>
          hand.filter((t) => t === a).length -
          hand.filter((t) => t === b).length,
      )[0];
      action = { type: "discard", tile };
    }
    actor.send({ type: "game.action", revision: game.revision, action });
    await watcher.wait((s) => s.room!.game!.revision > revision);
  }
  const completed = watcher.state!.room!.game!;
  await alice.wait((s) => s.records.some((r) => r.id === completed.id));
  const record = alice.state!.records.find((r) => r.id === completed.id)!;
  assert.equal(record.roomId, roomId);
  assert.equal(record.players.length, 4);
  assert.equal(
    Object.values(record.scores).reduce((a, b) => a + b, 0),
    0,
  );
  assert.ok(record.endedAt && record.startedAt && record.createdAt);
  for (const person of [watcher, ...players]) {
    person.send({ type: "room.leave" });
    await person.wait((s) => !s.room);
  }
  await late.wait((s) => !s.rooms.some((r) => r.id === roomId));
  console.log(
    `PASS: full four-seat game (${actions} actions, ${completed.endReason}), scoring, records, and room cleanup.`,
  );
} finally {
  await Promise.all(clients.map((client) => client.close()));
}
