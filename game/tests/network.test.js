import { test, expect } from "bun:test";
import {
  mkdtempSync,
  symlinkSync,
  rmSync,
  readFileSync,
  readdirSync,
} from "node:fs";
import { resolve } from "node:path";
import { once } from "node:events";
import { WebSocket } from "ws";
// Use an isolated working directory so testing never changes real accounts.
test("real clients complete a recorded round and reconnect with private hands", async () => {
  const cwd = mkdtempSync(resolve(".network-test-"));
  symlinkSync(resolve("out"), cwd + "/out");
  const port = 20000 + Math.floor(Math.random() * 30000),
    url = "http://127.0.0.1:" + port;
  const proc = Bun.spawn(["bun", resolve("server.js")], {
    cwd,
    env: {
      ...process.env,
      PORT: String(port),
      JWT_SECRET: "test-only-secret".repeat(3),
      SECURE_COOKIE: "0",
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
        ws,
        state: null,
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
    const extra = [];
    for (const [seat, name] of [
      [1, "South"],
      [3, "North"],
    ]) {
      const c = connect(await signup(name));
      extra.push(c);
      await until(() => c.state);
      c.send({ action: "join", id: a.state.room.id });
      await until(() => c.state.room);
      c.send({ action: "seat", seat });
      await until(() => a.state.room.seats[seat]);
    }
    a.send({ action: "start" });
    await until(() => b.state.room.game);
    expect(b.state.room.game.players[0].hand).toBeUndefined();
    b.ws.close();
    await until(() => a.state.room.members.some((m) => !m.online));
    await until(() => a.state.room.game.phase === "discard");
    b = connect(cb);
    await until(() => b.state?.room?.game);
    expect(b.state.room.game.players[2].hand.length).toBe(13);
    for (let j = 0; j < 400 && !a.state.records.length; j++) {
      const c = [a, b, ...extra].find((c) => c.state.room.game?.options.length);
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
