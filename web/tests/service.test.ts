import { afterAll, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { Service } from "../server/service";
import { Store } from "../server/store";

const cache = resolve(".cache/tests");
mkdirSync(cache, { recursive: true });
const directory = mkdtempSync(resolve(cache, "service-"));
afterAll(() => rmSync(directory, { recursive: true, force: true }));

test("sessions, room authorization, per-recipient privacy, spectators and durable reconnection", () => {
  const service = new Service(new Store(directory));
  const users = ["Alice", "Bob", "Carol", "David", "Watcher"].map((name) =>
    service.login(name),
  );
  for (const user of users) service.connect(user.sessionId);
  expect(() => service.login("Alice")).toThrow("usernameInUse");
  expect(() => service.connect(users[0].sessionId)).toThrow("usernameInUse");
  service.command(users[0], { type: "room.create" });
  const roomId = service.summaries()[0].id;
  for (const user of users.slice(1))
    service.command(user, { type: "room.join", roomId });
  expect(service.summaries()[0].occupied).toBe(4);
  expect(service.summaries()[0].spectators).toBe(1);
  expect(() => service.command(users[1], { type: "game.start" })).toThrow(
    "ownerOnly",
  );
  service.command(users[0], { type: "game.start" });
  const alice = service.snapshot(users[0]);
  const spectator = service.snapshot(users[4]);
  expect(alice.room!.game!.players[0].hand?.length).toBe(13);
  expect(alice.room!.game!.players[1].hand).toBeNull();
  expect(JSON.stringify(alice)).not.toContain('"wall":');
  expect(
    spectator.room!.game!.players.every((p) => p.hand?.length === 13),
  ).toBe(true);
  expect(spectator.room!.game!.actions).toEqual([]);
  expect(() => service.command(users[0], { type: "room.leave" })).toThrow(
    "cannotLeave",
  );
  service.command(users[4], { type: "room.leave" });
  expect(() =>
    service.command(users[4], { type: "room.join", roomId }),
  ).toThrow("gameStarted");
  service.online.delete("Alice");
  const restored = new Service(new Store(directory));
  const aliceAgain = restored.login("Alice");
  expect(aliceAgain.sessionId).toBe(users[0].sessionId);
  restored.connect(aliceAgain.sessionId);
  expect(restored.snapshot(aliceAgain).room!.game!.id).toBe(
    alice.room!.game!.id,
  );
  expect(restored.snapshot(aliceAgain).room!.game!.players[0].hand).toEqual(
    alice.room!.game!.players[0].hand,
  );
});

test("a second HTTP login cannot reserve the same name before a WebSocket connects", () => {
  const service = new Service(new Store(directory));
  service.login("ReservedName");
  expect(() => service.login("reservedname")).toThrow("usernameInUse");
});
