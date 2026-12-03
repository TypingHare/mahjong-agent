import assert from "node:assert/strict";
import test from "node:test";
import {
  checkTeamReport,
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
