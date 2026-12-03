import assert from "node:assert/strict";
import test from "node:test";
import { makeCase, summarizePass3 } from "../fleet-pass3.mjs";
import { forced } from "../archive.mjs";
import { diagnose } from "../trace.mjs";
import { candidate } from "../fleet-experiment.mjs";
import { canClearMissingSuit, isClearFirstAttempt } from "../fleet-rules.mjs";

test("held-out reliability cases reproduce a non-forced decision and its private seat history", () => {
  const keys = new Set();
  for (let i = 0; i < 8; i++) {
    const a = makeCase("fixture", i),
      b = makeCase("fixture", i);
    assert.deepEqual(a.view, b.view);
    assert.deepEqual(a.history, b.history);
    assert.ok(!keys.has(a.view.key));
    keys.add(a.view.key);
    assert.equal(forced(a.view, a.seat), false);
    for (const v of [a.view, ...a.history]) {
      assert.equal(v.wall, undefined);
      v.players.forEach((p, j) => {
        if (j !== a.seat) assert.equal(p.hand, undefined);
      });
    }
  }
});

test("team reliability inputs skip rule-only decisions; other modes keep their original inputs", () => {
  const options = (mode) =>
    candidate(mode, "python", { version: "test" }, "test", {}).settings;
  const before = makeCase("fixture", 2);
  for (const mode of ["local-one", "local-two", "claude"])
    assert.deepEqual(makeCase("fixture", 2, options(mode)).view, before.view);
  for (const mode of ["team-one", "team-two"]) {
    let excluded = 0;
    for (let index = 2; index < 64; index += 4) {
      const origin = makeCase("fixture", index);
      const team = makeCase("fixture", index, options(mode));
      assert.equal(canClearMissingSuit(team.view, team.seat), false);
      assert.equal(forced(team.view, team.seat), false);
      if (canClearMissingSuit(origin.view, origin.seat)) excluded++;
    }
    assert.ok(excluded > 0);
  }
});

test("the team rule takes precedence over a kong, and single-choice moves retain their gate", () => {
  const view = {
    phase: "discard",
    turn: 0,
    options: ["discard", "kong"],
    players: [{ missing: 1 }],
    legalDiscards: [9, 18],
  };
  const attempt = {
    controller: {
      source: "fixed",
      justification: "rule: discard the missing suit first",
      move: { action: "discard", tile: 9 },
    },
    workers: [],
    fallback: false,
    usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
  };
  assert.ok(isClearFirstAttempt(view, 0, attempt));
  const decision = {
    situation: { view, seat: 0, events: [] },
    move: attempt.controller.move,
  };
  assert.equal(
    diagnose(decision, [attempt], 2, true).attempts[0].missingWorkers,
    0,
  );
  assert.equal(
    diagnose(decision, [attempt], 2, false).attempts[0].missingWorkers,
    2,
  );
  assert.equal(
    isClearFirstAttempt(
      { ...view, options: ["discard"], legalDiscards: [9] },
      0,
      attempt,
    ),
    false,
  );
  assert.equal(
    isClearFirstAttempt(view, 0, { ...attempt, fallback: true }),
    false,
  );
  assert.equal(
    isClearFirstAttempt(view, 0, {
      ...attempt,
      controller: {
        ...attempt.controller,
        move: { action: "discard", tile: 18 },
      },
    }),
    false,
  );
});

test("a failed repeat, interrupted trial and unscheduled remainder stay in the denominator", () => {
  const yes = { passed: true, submitted: true, legal: true };
  const illegal = { passed: false, submitted: true, legal: false };
  const interrupted = { passed: false, submitted: false, legal: false };
  const s = summarizePass3(
    [
      { trials: [yes, yes, yes] },
      { trials: [yes, illegal, interrupted] },
      { trials: [yes] },
    ],
    100,
  );
  assert.equal(s.pass3, 0.01);
  assert.equal(s.recordedTrials, 7);
  assert.equal(s.scheduledTrials, 300);
  assert.equal(s.legalSubmissions, 5);
  assert.equal(s.submitted, 6);
  assert.equal(s.meetsTarget, false);
});
