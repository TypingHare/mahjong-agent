import assert from "node:assert/strict";
import test from "node:test";
import { buildStandings, markdown } from "../benchmark-report.mjs";

function entry(id, kind, scores, matchIndices = [0, 1, 2]) {
  return {
    candidate: { id, kind, revision: "test" },
    matchIndices,
    failures: [],
    rounds: scores.map((score, i) => ({
      matchIndex: matchIndices[Math.floor(i / 2)],
      roundIndex: i % 2,
      seat: i % 2,
      dealer: 1,
      path: id + "/trial " + i,
      report: {
        completed: true,
        ledgerVerified: true,
        replay: { verified: true },
        decisions: [{}, {}],
        seats: [
          { seat: i % 2, candidate: true, score, firstPlace: score >= 20 },
        ],
        harness: {
          timeouts: 0,
          fallbacks: { count: 1, observed: 2 },
          latencyMs: [3, 7],
          attempts: 2,
          costUsd: { total: null, observedAttempts: 0 },
        },
      },
    })),
  };
}
const standings = (...entries) =>
  buildStandings({
    suiteId: "fixture",
    matchCount: 3,
    roundsPerMatch: 2,
    entries,
  });
const withId = (s, id) => s.candidates.find((c) => c.id === id);

test("paired differences and percentile interval use whole deals", () => {
  const s = standings(
    entry("control", "ebony", [0, 10, 20, 30, 40, 50]),
    entry("bot", "simple", [0, 10, 30, 40, 60, 70]),
  );
  const c = withId(s, "bot");
  assert.equal(c.rank, 1);
  assert.equal(c.meanScore, 35);
  assert.equal(c.versusEbony.meanDifference, 10);
  assert.deepEqual(
    c.versusEbony.deals.map((d) => d.difference),
    [0, 10, 20],
  );
  assert.deepEqual(c.versusEbony.confidence95, [0, 20]);
  assert.deepEqual(withId(s, "control").versusEbony.confidence95, [0, 0]);
  assert.equal(c.dealerRounds, 3);
  assert.equal(c.firstPlaces, 4);
  assert.deepEqual(c.fallbacks, { count: 6, observed: 12 });
  assert.equal(c.costUsd.total, null);
  assert.equal(c.latencyMs.mean, 5);
  assert.match(markdown(s), /bot\/trial%200\/report\.md/);
});

test("human comparisons match just the assigned rotation of each distinct deal for every bot", () => {
  const human = entry("alice", "human", [0, 10, 20, 0], [1, 2]);
  human.rounds = [human.rounds[1], human.rounds[2]];
  human.cells = human.rounds.map(({ matchIndex, roundIndex }) => ({
    matchIndex,
    roundIndex,
  }));
  const s = standings(
    entry("control", "ebony", [99, 99, 1, 3, 1, 5]),
    entry("bot", "simple", [99, 99, 2, 2, 6, 6]),
    human,
  );
  const alice = withId(s, "alice");
  assert.equal(alice.rank, null);
  assert.deepEqual(
    alice.versusEbony.deals.map((m) => m.difference),
    [7, 19],
  );
  assert.equal(alice.versusEbony.meanDifference, 13);
  assert.equal(alice.versusEbony.pairedRounds, 2);
  assert.equal(alice.scheduled, 2);
  assert.deepEqual(alice.versusEbony.confidence95, [7, 19]);
  assert.equal(alice.matchedComparisons[1].meanDifference, 11);
  assert.match(markdown(s), /Matched comparisons for alice/);
});

test("incomplete and failed audits retain coverage while full score ties share rank", () => {
  const values = [2, 4, 5, 1, 0, 4];
  const broken = entry("broken", "command", [2, 4, 5, 1, 0]);
  broken.rounds[1].report.replay = { verified: false, error: "Bad replay" };
  const s = standings(
    entry("control", "ebony", values),
    entry("tie", "simple", values),
    broken,
    entry("browser-pilot", "human", [1, 3], [2]),
  );
  const c = withId(s, "broken");
  assert.equal(c.rank, null);
  assert.equal(c.verified, 4);
  assert.equal(c.scheduled, 6);
  assert.equal(c.versusEbony.pairedRounds, 2);
  assert.equal(c.failures[0].error, "Bad replay");
  assert.equal(withId(s, "control").rank, 1);
  assert.equal(withId(s, "tie").rank, 1);
  assert.match(markdown(s), /simulated browser pilot/);
});

test("reject duplicate cells and comparisons with different dealers", () => {
  const c = entry("control", "ebony", [1, 3]);
  c.rounds.push(c.rounds[0]);
  assert.throws(() => standings(c), /Duplicate round/);
  c.rounds.pop();
  const other = entry("candidate", "command", [1, 3]);
  other.rounds[0].dealer = 0;
  assert.throws(() => standings(c, other), /Mismatched dealer/);
});
