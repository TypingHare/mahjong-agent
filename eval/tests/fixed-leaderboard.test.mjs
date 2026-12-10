import assert from "node:assert/strict";
import test from "node:test";
import {
  checkTeamReport,
  meanStandings,
  selectStandings,
  summarizeLeaderboard,
} from "../fixed-leaderboard.mjs";

function fixture() {
  const rounds = Array.from({ length: 100 }, (_, i) => ({
    matchIndex: Math.floor(i / 4),
    roundIndex: i % 4,
    candidateSeat: i % 4,
    dealer: Math.floor(i / 4) % 4,
    players: {
      "team-two": {
        gameId: "game-" + i,
        netPoints: i % 2 === 0 ? -1 : 1,
        penaltyRounds: Number(i === 5),
        penaltyPaid: i === 5 ? 32 : 0,
        source: i < 10 ? "pilot" : "continuation",
      },
    },
  }));
  const report = {
    teamSuiteId: "suite",
    rounds,
    players: summarizeLeaderboard(rounds),
  };
  const aggregate = {
    mode: "team-two",
    suiteId: "suite",
    opponents: Array(3).fill("simple"),
    dealCount: 25,
    summary: {
      scheduled: 100,
      verified: 100,
      totalNetPoints: 0,
      penaltyRounds: 1,
      pigPaid: 32,
    },
    pending: [],
    failures: [],
    rounds: rounds.map((cell) => {
      const r = cell.players["team-two"];
      return {
        matchIndex: cell.matchIndex,
        roundIndex: cell.roundIndex,
        gameId: r.gameId,
        score: r.netPoints,
        penalty: Boolean(r.penaltyRounds),
        pigPaid: r.penaltyPaid,
        seat: cell.candidateSeat,
        dealer: cell.dealer,
        source: r.source === "pilot" ? "pilot" : "extension",
      };
    }),
  };
  return { report, aggregate };
}

test("the selected total and its penalties come from the same complete run", () => {
  const pair = (first, repeat) => ({
    first,
    repeat,
    pigRounds: [3, 1],
    pigPaid: [96, 32],
  });
  const control = { id: "ebony", label: "Ebony", totalScore: 25 };
  const report = {
    players: [control],
    nanoRepeats: { full: pair(10, 20), baseline: pair(5, 7) },
    modelRepeats: { mini: pair(30, 30), terra: pair(40, 45) },
  };
  const rows = selectStandings(report);
  assert.deepEqual(
    rows.map((r) => r.totalScore),
    [45, 30, 25, 20, 5],
  );
  assert.deepEqual(
    rows
      .filter((r) => r.selection)
      .map((r) => [r.selection, r.run, r.pigRounds, r.pigPaid]),
    [
      ["highest", "repeat", 1, 32],
      ["highest", "first", 3, 96],
      ["highest", "repeat", 1, 32],
      ["lowest", "first", 3, 96],
    ],
  );
  assert.deepEqual(report.players, [control]);
});

test("distinguishes a zero final score from a missing schedule", () => {
  const { report, aggregate } = fixture();
  assert.equal(report.players[0].totalScore, 0);
  assert.equal(report.players[0].id, "team-two");
  checkTeamReport(report, aggregate);
  const incomplete = summarizeLeaderboard(report.rounds.slice(1)).find(
    (p) => p.id === "team-two",
  );
  assert.equal(incomplete.verified, 99);
  assert.equal(incomplete.observedSum, 1);
  assert.equal(incomplete.totalScore, null);
});

test("mean standings count every completed model run and retain only the clear-first To-G", () => {
  const policy = (...totals) => ({
    first: totals[0],
    repeat: totals[1],
    totals,
    pigRounds: totals.map((_, i) => i),
    pigPaid: totals.map((_, i) => i * 16),
  });
  const controls = [
    ["ebony", 447],
    ["joaquin", 410],
    ["tog", -423],
    ["tog-clear-first", 354],
  ].map(([id, totalScore]) => ({
    id,
    label: id,
    totalScore,
    verified: 100,
    scheduled: 100,
  }));
  const rows = meanStandings({
    players: controls,
    nanoRepeats: {
      full: policy(205, 254, 188),
      baseline: policy(276, 198, 227),
    },
    modelRepeats: { mini: policy(273, 307), terra: policy(386, 362) },
  });
  assert.deepEqual(
    rows.map((r) => [r.label, r.totalScore, r.runCount]),
    [
      ["Ebony", 447, 1],
      ["Joaquin", 410, 1],
      ["GPT-6.1 Terra", 374, 2],
      ["To-G", 354, 1],
      ["GPT-5.4 mini", 290, 2],
      ["GPT-5.4 nano baseline", 701 / 3, 3],
      ["GPT-5.4 nano · h3.8", 647 / 3, 3],
    ],
  );
  assert.deepEqual(
    rows
      .slice(-1)
      .map((r) => [r.verified, r.observedSum, r.pigRounds, r.pigPaid]),
    [[300, 647, 1, 16]],
  );
  assert.equal(controls[3].label, "tog-clear-first");
});

test("rejects a different schedule cell or game even if the totals match", () => {
  for (const mutate of [
    (r) => {
      r.rounds[5] = r.rounds[4];
    },
    (r) => {
      r.rounds[0].gameId = r.rounds[1].gameId;
    },
    (r) => {
      r.rounds[99].source = "pilot";
    },
    (r) => {
      r.rounds[99].seat = 0;
    },
    (r) => {
      r.rounds[5].pigPaid = 0;
    },
    (r) => {
      r.summary.pigPaid = 64;
    },
    (r) => {
      r.suiteId = "other";
    },
    (r) => {
      r.failures.push("unresolved");
    },
  ]) {
    const { report, aggregate } = fixture();
    mutate(aggregate);
    assert.throws(() => checkTeamReport(report, aggregate));
  }
});
