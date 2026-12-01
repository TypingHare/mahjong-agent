import assert from "node:assert/strict";
import test from "node:test";
import { act, deal, key, options } from "../../game/lib/engine.js";
import { roundRecord } from "../../game/lib/round-record.js";
import { blindView, jsonCopy, moveOf } from "../archive.mjs";
import {
  compareRound,
  renderAgreement,
  summarizeAgreement,
} from "../agreement.mjs";
import { simpleMove } from "../benchmark-seat.mjs";
import { playRound } from "../benchmark-round.mjs";
import { seededWall } from "../seeded-wall.mjs";

function recordedRound() {
  const game = deal(["subject", "east", "north", "west"], 1, (i) =>
    seededWall("blind-comparison", i),
  );
  const trace = [],
    views = [];
  while (game.phase !== "finished") {
    const actor = game.players.findIndex((_, i) => options(game, i).length);
    views.push({ ...blindView(game, 0), key: "replay/" + game.step });
    const move = simpleMove(blindView(game, actor), actor),
      token = key(game);
    act(game, actor, { ...move, key: token });
    if (actor === 0) {
      game.decisions.at(-1).attemptId = "ok";
      trace.push({
        gameId: game.id,
        seat: 0,
        key: token,
        attemptId: "ok",
        status: "accepted",
        controller: { move, justification: "DO-NOT-SHOW" },
      });
    }
  }
  return {
    archive: jsonCopy({ record: roundRecord(game, 1, 0, 1), game }),
    trace,
    views,
    manifest: {
      trialId: "test",
      gameId: game.id,
      rulesVersion: game.version,
      configuration: "fixture",
      revision: "r1",
      promptRevision: "none",
      candidate: { seat: 0, account: "subject" },
      opponents: [1, 2, 3].map((seat) => ({ seat, version: "test" })),
      model: null,
      settings: {},
      limits: {},
    },
  };
}
const reference = (decide) => () => ({ request: decide, close() {} });

test("shadow sees every live pre-action observation, but never the recorded choice or future", async () => {
  const fixture = recordedRound();
  let tick = 0,
    changed = false;
  const round = await compareRound({
    ...fixture,
    createReference: reference((request) => {
      assert.deepEqual(Object.keys(request).sort(), ["choose", "seat", "view"]);
      assert.deepEqual(request.view, fixture.views[tick++]);
      assert.ok(!JSON.stringify(request).includes("DO-NOT-SHOW"));
      for (const i of [1, 2, 3])
        assert.equal(request.view.players[i].hand, undefined);
      if (!request.choose) return {};
      const { view, seat } = request;
      const move = simpleMove(view, seat);
      if (move.action === "exchange") move.tiles.reverse();
      if (move.action === "discard" && !changed) {
        const alternate = view.legalDiscards.find((t) => t !== move.tile);
        if (alternate != null) {
          move.tile = alternate;
          changed = true;
        }
      }
      return { move };
    }),
  });
  assert.equal(tick, fixture.archive.game.decisions.length);
  assert.equal(changed, true);
  assert.equal(round.decisions.filter((r) => !r.matches).length, 1);
  assert.ok(round.decisions.find((d) => d.phase === "exchange").matches);
  const summary = summarizeAgreement([round]);
  assert.equal(summary.all.matches, fixture.trace.length - 1);
  assert.equal(summary.all.total, fixture.trace.length);
  assert.equal(
    summary.all.percent,
    (100 * summary.all.matches) / summary.all.total,
  );
  for (const row of round.decisions)
    assert.deepEqual(
      row.recordedMove,
      moveOf(fixture.archive.game.decisions[row.index - 1], row.phase),
    );
});

test("duplicates, fallbacks, timeouts, untraced and simulated choices never inflate the denominator", async () => {
  const fixture = recordedRound();
  assert.ok(fixture.trace.length > 5);
  const [first, second, third, fourth, fifth] = fixture.trace;
  fixture.trace.push({ ...first, attemptId: "retry", status: "rejected" });
  second.fallback = true;
  third.simulatedInput = true;
  fixture.trace.splice(fixture.trace.indexOf(fourth), 1);
  const timeout = fixture.archive.game.decisions.find(
    (d) => d.seat === 0 && d.key === fifth.key,
  );
  timeout.origin = "timeout";
  const createReference = reference(({ choose, seat, view }) =>
    choose ? { move: simpleMove(view, seat) } : {},
  );
  const result = summarizeAgreement([
    await compareRound({ ...fixture, createReference }),
  ]);
  assert.deepEqual(result.excluded, {
    fallback: 1,
    simulated: 1,
    unknown: 1,
    "server timeout": 1,
  });
  assert.equal(result.all.total, result.candidateTurns - 4);
  assert.equal(result.all.percent, 100);
  const empty = summarizeAgreement([
    await compareRound({ ...fixture, trace: null, createReference }),
  ]);
  assert.equal(empty.all.total, 0);
  assert.equal(empty.all.percent, null);
  assert.match(
    renderAgreement({
      candidate: "a<b",
      roundsVerified: 1,
      roundsExpected: 1,
      summary: empty,
    }),
    /a&amp;lt;b|a&lt;b/,
  );
});

test("settlement is independently verified before any reference policy receives observations", async () => {
  const fixture = recordedRound();
  fixture.archive.record.scores[1]++;
  let created = false;
  await assert.rejects(
    compareRound({
      ...fixture,
      createReference: () => {
        created = true;
      },
    }),
    /Settlement mismatch/,
  );
  assert.equal(created, false);
});

test("team-llm counts gate and model sources, asks Ebony at every decision and discloses backups", async () => {
  const fixture = recordedRound();
  fixture.manifest.candidateId = "team-llm";
  for (const entry of fixture.trace) entry.controller.source = "gate";
  fixture.trace[0].controller.source = "llm";
  fixture.trace[1].controller.source = "backup";
  delete fixture.trace[2].controller.source;
  let choices = 0;
  const createReference = reference(({ choose, seat, view }) => {
    if (!choose) return {};
    choices++;
    return { move: simpleMove(view, seat) };
  });
  const result = summarizeAgreement([
    await compareRound({ ...fixture, createReference }),
  ]);
  assert.equal(choices, fixture.trace.length);
  assert.equal(result.referenceChoices, choices);
  assert.equal(result.observedFrames, fixture.archive.game.decisions.length);
  assert.equal(result.all.total, choices - 2);
  assert.equal(result.bySource.llm.total, 1);
  assert.equal(result.bySource.gate.total, choices - 3);
  assert.equal(result.forced.total + result.nonForced.total, result.all.total);
  assert.deepEqual(result.excluded, {
    fallback: 1,
    "unattributed team-llm source": 1,
  });
});

test("a shipped Ebony control agrees with a fresh Ebony replay on its own choices", async () => {
  const candidate = { kind: "ebony", id: "ebony-control", revision: "local" };
  const round = await playRound({
    seed: "agreement-control",
    dealer: 0,
    seat: 0,
    candidate,
    opponentVersion: "test",
    matchIndex: 0,
    roundIndex: 0,
    suiteId: "public",
  });
  const result = await compareRound(round);
  const { all } = summarizeAgreement([result]);
  assert.equal(result.candidateId, "ebony-control");
  assert.ok(all.total >= 3);
  assert.equal(all.percent, 100);
});
