import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { createCandidateClient } from "../benchmark-seat.mjs";
import { playRound } from "../benchmark-round.mjs";

const lock = JSON.parse(
  await readFile(new URL("./sources.json", import.meta.url)),
);
async function readCandidate(id) {
  return JSON.parse(
    await readFile(new URL("./" + id + ".json", import.meta.url)),
  );
}
function upstreamSkip(id) {
  const spec = lock[id];
  const installed = Object.keys(spec.files).every((path) =>
    existsSync(
      new URL("../runs/external-sources/" + id + "/" + path, import.meta.url),
    ),
  );
  return installed
    ? false
    : "Install pinned dependencies with python eval/external/sources.py";
}
for (const id of ["joaquin", "tog", "tog-clear-first"]) {
  const candidate = await readCandidate(id);
  const skip = upstreamSkip(id === "tog-clear-first" ? "tog" : id);

  test(
    id +
      " recognizes the empty circle suit, duplicate exchange tiles, and a win claim",
    { skip },
    async () => {
      const seat = 1,
        hand = [0, 0, 0, 1, 1, 2, 3, 4, 9, 10, 11, 12, 13];
      const players = Array.from({ length: 4 }, (_, i) => ({
        ...(i === seat ? { hand } : {}),
        river: [],
        melds: [],
        missing: null,
        win: null,
      }));
      const base = {
        players,
        remaining: 55,
        claim: null,
        drawn: null,
        legalDiscards: [],
      };
      const client = createCandidateClient({ candidate });
      try {
        const get = async (phase, options, extra = {}) =>
          (
            await client.request({
              seat,
              choose: true,
              view: { ...base, phase, options, ...extra },
            })
          ).move;
        const { tiles } = await get("exchange", ["exchange"]);
        assert.equal(tiles.length, 3);
        assert.equal(new Set(tiles.map((t) => Math.floor(t / 9))).size, 1);
        const held = [...hand];
        for (const t of tiles) {
          assert.ok(held.includes(t));
          held.splice(held.indexOf(t), 1);
        }
        assert.deepEqual(await get("missing", ["missing"]), {
          action: "missing",
          missing: 2,
        });
        assert.deepEqual(await get("claim", ["win", "pass"], { claim: 9 }), {
          action: "win",
        });
      } finally {
        client.close();
      }
    },
  );

  test(
    id + " finishes a v3 round with three Ebony opponents",
    { skip },
    async () => {
      const { report } = await playRound({
        candidate,
        seed: "external-live-1",
        seat: 1,
        dealer: 0,
        decisionMs: 60000,
        opponentVersion: "test-fixture",
        matchIndex: 0,
        roundIndex: 1,
        suiteId: "external-test",
      });
      assert.equal(report.replay.verified, true);
      assert.equal(report.ledgerVerified, true);
      assert.equal(report.harness.timeouts, 0);
      assert.equal(report.harness.fallbacks.count, 0);
      assert.ok(report.decisions.length > 0);
      assert.ok(
        report.decisions.every(
          (d) => d.origin === "harness" && d.attempts.length === 1,
        ),
      );
    },
  );
}

test(
  "Clear First selects missing-suit tiles by the original full-hand score",
  { skip: upstreamSkip("tog") },
  async () => {
    const old = createCandidateClient({
      candidate: await readCandidate("tog"),
    });
    const variant = createCandidateClient({
      candidate: await readCandidate("tog-clear-first"),
    });
    async function check(
      hand,
      missing,
      river,
      expectedNormal,
      expectedVariant,
      extra = {},
    ) {
      const players = Array.from({ length: 4 }, (_, i) => ({
        ...(i === 0 ? { hand } : {}),
        river: i === 1 ? river : [],
        melds: [],
        missing,
        win: null,
      }));
      const view = {
        players,
        phase: "discard",
        remaining: 40,
        drawn: null,
        options: ["discard"],
        legalDiscards: hand,
        ...extra,
      };
      const ask = async (client) =>
        (await client.request({ seat: 0, choose: true, view })).move;
      assert.deepEqual(await ask(old), expectedNormal);
      assert.deepEqual(await ask(variant), expectedVariant);
    }
    const discard = (tile) => ({ action: "discard", tile });
    try {
      // Fixed deal 1 rotation 2: Normal retains 8/9 circles by discarding 7 characters.
      // Among the two circle discards, 9 circles has more effective draws.
      const archived = [0, 2, 3, 3, 6, 9, 9, 9, 10, 14, 16, 17, 25, 26];
      await check(archived, 2, [0, 11], discard(6), discard(26));
      // Deleting non-missing tiles before evaluation would change this answer to 3.
      await check(
        [0, 1, 3, 6, 11, 13, 13, 13, 14, 16, 19, 22, 25, 26],
        0,
        [],
        discard(6),
        discard(6),
      );
      // Two equally scored candidates (11 and 15); lower tile ID wins.
      await check(
        [1, 1, 2, 5, 7, 11, 13, 15, 20, 22, 23, 23, 24, 25],
        1,
        [0, 1],
        discard(11),
        discard(11),
      );
      // A legal win takes priority even when the input has missing-suit tiles.
      await check(
        archived,
        2,
        [],
        { action: "win" },
        { action: "win" },
        { phase: "claim", options: ["win", "pass"], claim: 6 },
      );
      const clearHand = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13];
      const players = [
        { hand: clearHand, river: [], melds: [], missing: 2, win: null },
      ];
      const request = {
        seat: 0,
        choose: true,
        view: {
          players,
          phase: "discard",
          remaining: 22,
          options: ["discard"],
          legalDiscards: clearHand,
        },
      };
      assert.deepEqual(
        (await variant.request(request)).move,
        (await old.request(request)).move,
      );
    } finally {
      old.close();
      variant.close();
    }
  },
);
