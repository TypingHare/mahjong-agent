import test from "node:test";
import assert from "node:assert/strict";
import { createHumanClient } from "../human-seat.mjs";
import { seededWall } from "../baseline.mjs";
import { deal } from "../../game/lib/engine.js";
import { playerView } from "../../game/lib/player-view.js";

test("browser seat exposes only its view and accepts one keyed legal move", async (t) => {
  const client = await createHumanClient({ onUrl: () => {} });
  t.after(() => client.close());
  const game = deal(["a", "b", "c", "d"], 2, (i) =>
    seededWall("browser-test", i),
  );
  const view = playerView(game, 1);
  const pending = client.request({ seat: 1, view, choose: true });
  const state = await (await fetch(client.url + "state")).json();
  assert.equal(state.seat, 1);
  assert.deepEqual(state.view.players[1].hand, game.players[1].hand);
  assert.equal(state.view.players[2].hand, undefined);
  assert.equal(state.view.wall, undefined);
  assert.equal((await fetch(client.url + "../state")).status, 404);
  const origin = new URL(client.url).origin;
  const post = (move, revision = state.revision, source = origin) =>
    fetch(client.url + "move", {
      method: "POST",
      headers: { "Content-Type": "application/json", Origin: source },
      body: JSON.stringify({ move, revision }),
    });
  const hand = state.view.players[1].hand;
  const face = hand.find(
    (t) =>
      hand.filter((v) => Math.floor(v / 9) === Math.floor(t / 9)).length >= 3,
  );
  const tiles = hand
    .filter((t) => Math.floor(t / 9) === Math.floor(face / 9))
    .slice(0, 3);
  const good = { action: "exchange", tiles };
  assert.equal(
    (await post(good, state.revision, "http://example.invalid")).status,
    403,
  );
  assert.equal((await post(good, state.revision - 1)).status, 409);
  assert.equal((await post({ action: "win" })).status, 422);
  assert.equal((await post(good)).status, 200);
  assert.deepEqual((await pending).move, good);
  assert.equal((await post(good)).status, 409);
  const cancel = new AbortController();
  const timed = client.request(
    { seat: 1, view, choose: true },
    { signal: cancel.signal },
  );
  cancel.abort();
  assert.deepEqual(await timed, {});
  assert.equal(
    (await (await fetch(client.url + "state")).json()).choose,
    false,
  );
});

test("ending the session rejects an active decision and all later observations", async (t) => {
  const client = await createHumanClient({ onUrl: () => {} });
  t.after(() => client.close());
  const game = deal(["a", "b", "c", "d"], 0, (i) =>
    seededWall("withdraw-test", i),
  );
  const view = playerView(game, 0);
  assert.equal(client.withdrawn, false);
  const stopped = assert.rejects(
    client.request({ seat: 0, view, choose: true }),
    /ended the session/,
  );
  const response = await fetch(client.url + "withdraw", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Origin: new URL(client.url).origin,
    },
    body: "{}",
  });
  assert.equal(response.status, 200);
  await stopped;
  assert.equal(client.withdrawn, true);
  assert.equal(
    (await (await fetch(client.url + "state")).json()).withdrawn,
    true,
  );
  await assert.rejects(
    client.request({ seat: 0, view, choose: false }),
    /ended the session/,
  );
});
