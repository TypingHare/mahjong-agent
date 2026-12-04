import { test, expect } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  copyFileSync,
  rmSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { resolve } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
import { simpleMove } from "../../eval/benchmark-seat.mjs";
// Use an isolated working directory so testing never changes real accounts.
test("real clients complete a recorded round and reconnect with private hands", async () => {
  const cwd = mkdtempSync(resolve(".network-test-"));
  mkdirSync(cwd + "/out/tiles", { recursive: true });
  copyFileSync(resolve("out/index.html"), cwd + "/out/index.html");
  copyFileSync(resolve("out/tiles/1.svg"), cwd + "/out/tiles/1.svg");
  const port = 20000 + Math.floor(Math.random() * 30000),
    url = "http://127.0.0.1:" + port + (process.env.BASE_PATH ?? ""),
    origin = "https://mahjong.example.test";
  const proc = Bun.spawn(["bun", resolve("server.js")], {
    cwd,
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: "test-only-secret".repeat(3),
      SECURE_COOKIE: "1",
      PUBLIC_ORIGIN: origin,
      DEBUG: "0",
      TURN_SECONDS: "1",
      CLAIM_SECONDS: "1",
    },
    stdout: "pipe",
    stderr: "inherit",
  });
  const clients = [];
  try {
    const ready = await proc.stdout.getReader().read();
    expect(new TextDecoder().decode(ready.value)).toContain("listening");
    expect((await fetch(url + "/")).status).toBe(200);
    expect((await fetch(url + "/tiles/1.svg")).status).toBe(200);
    // Simulate TLS termination: the upstream is plain HTTP and sees the
    // browser's public HTTPS Origin.
    const rejected = await fetch(url + "/auth/signup", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Origin: "https://other.example.test",
      },
      body: JSON.stringify({ username: "Blocked", password: "abcdef" }),
    });
    expect(rejected.status).toBe(403);
    expect(await rejected.json()).toEqual({ error: "originMismatch" });
    async function signupRequest(username) {
      return fetch(url + "/auth/signup", {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: origin,
          "X-Real-IP": "192.0.2.1",
        },
        body: JSON.stringify({ username, password: "abcdef" }),
      });
    }
    async function signup(username) {
      const r = await signupRequest(username);
      expect(r.status).toBe(200);
      const cookie = r.headers.get("set-cookie");
      expect(cookie).toContain("HttpOnly; SameSite=Strict; Secure");
      return cookie.split(";")[0];
    }
    function connect(cookie) {
      const ws = new WebSocket(url.replace("http", "ws") + "/ws", {
        headers: { Cookie: cookie, Origin: origin },
      });
      clients.push(ws);
      const c = {
        ws,
        state: null,
        receipts: [],
        send(m) {
          ws.send(
            JSON.stringify({
              key: c.state?.room?.game?.key ?? c.state?.room?.startKey,
              ...m,
            }),
          );
        },
      };
      ws.on("message", (data) => {
        const m = JSON.parse(data);
        if (m.type === "state") c.state = m;
        if (m.type === "receipt") c.receipts.push(m);
      });
      return c;
    }
    async function until(fn) {
      for (let j = 0; j < 1500; j++) {
        if (fn()) return;
        await Bun.sleep(5);
      }
      throw Error("Timed out: " + fn);
    }
    // Force a write error even when the tests run with elevated privileges.
    const blockedPath = cwd + "/.data/users.json.tmp";
    mkdirSync(blockedPath);
    const failed = await signupRequest("East");
    expect(failed.status).toBe(500);
    expect(await failed.json()).toEqual({ error: "authUnavailable" });
    rmSync(blockedPath, { recursive: true });
    const ca = await signup("East"),
      cb = await signup("West"),
      a = connect(ca);
    let b = connect(cb);
    await until(() => a.state && b.state);
    const duplicate = connect(ca);
    expect((await once(duplicate.ws, "close"))[0]).toBe(4001);
    a.send({ action: "create" });
    await until(() => b.state.rooms.length);
    b.send({ action: "join", id: b.state.rooms[0].id });
    await until(() => b.state.room);
    b.send({ action: "seat", seat: 2 });
    await until(() => a.state.room.seats[2]);
    a.send({ action: "start" });
    await until(() => b.state.room.game);
    expect(b.state.room.game.players.map((p) => p.name)).toEqual([
      "East",
      "West",
    ]);
    expect(b.state.room.game.players[0].hand).toBeUndefined();
    const before = a.state.room.game;
    const move = simpleMove(before, 0);
    const firstMessage = {
      ...move,
      key: before.key,
      actionId: "network-test-1",
    };
    a.send(firstMessage);
    await until(() => a.receipts.length === 1);
    a.send(firstMessage);
    await until(() => a.receipts.length === 2);
    expect(a.receipts[1]).toEqual(a.receipts[0]);
    const endpoint = url + "/auth/action-receipt/network-test-1";
    expect((await fetch(endpoint)).status).toBe(401);
    const checkReceipt = async (cookie) =>
      (await (await fetch(endpoint, { headers: { Cookie: cookie } })).json())
        .receipt;
    expect(await checkReceipt(cb)).toBeNull();
    expect((await checkReceipt(ca)).key).toBe(before.key);
    b.ws.close();
    await until(() => a.state.room.members.some((m) => !m.online));
    await until(() => a.state.room.game.phase === "discard");
    b = connect(cb);
    await until(() => b.state?.room?.game);
    expect(b.state.room.game.players[1].hand.length).toBe(13);
    for (let j = 0; j < 400 && !a.state.records.length; j++) {
      const c = [a, b].find((c) => c.state.room.game?.options.length);
      if (!c) {
        await Bun.sleep(5);
        continue;
      }
      const g = c.state.room.game,
        action = g.phase === "claim" ? "pass" : "discard";
      c.send({ action, tile: g.legalDiscards[0] });
      await until(() => c.state.room.game !== g);
      await Bun.sleep(40);
    }
    expect(a.state.records.length).toBe(1);
    // The room keeps each player's total over its finished rounds.
    const done = a.state.records[0];
    done.players.forEach((player, k) =>
      expect(a.state.room.totals[player]).toBe(done.scores[k]),
    );
    const files = readdirSync(cwd + "/.data/games");
    expect(files[0]).toMatch(/^\d{8}-\d{6}_\d{4}\.json$/);
    expect(
      JSON.parse(readFileSync(cwd + "/.data/games/" + files[0])).game.phase,
    ).toBe("finished");
  } finally {
    clients.forEach((ws) => ws.terminate());
    proc.kill();
    await proc.exited;
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
