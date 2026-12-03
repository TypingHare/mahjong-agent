import assert from "node:assert/strict";
import { join } from "node:path";
import { cellName, readJSON } from "../eval/benchmark.mjs";
import { compare } from "../eval/benchmark-report.mjs";
import { matchSetup, roundSeed } from "../eval/benchmark-suite.mjs";
import { paidEvidence } from "../eval/model-benchmark.mjs";
import { lineupFor, verifyRound } from "../eval/tournament.mjs";
import { totalChart } from "../eval/tournament-chart.mjs";
import { writeAtomic } from "../eval/reviewer.mjs";

export const model = "gpt-5.4-nano-2026-03-17";
export const legacyId = "rules-only-gpt-5-4-nano";
export const candidateId = legacyId + "-45s";
const legacyRevision =
  "9ecf33fceeed47828062c071f2e47f48ef4276786206da1e3af9772d2983ab09";
export const cells = Array.from({ length: 100 }, (_, i) => ({
  matchIndex: Math.floor(i / 4),
  roundIndex: i % 4,
}));
const cohort = "team-two-simple-clear-first-100";

export async function loadReference(runs) {
  const [suite, result] = await Promise.all(
    ["suite", "results"].map((name) =>
      readJSON(join(runs, cohort, name + ".json")),
    ),
  );
  assert.equal(suite.suiteId, result.suiteId);
  assert.equal(suite.candidate.model, model);
  assert.equal(suite.candidate.settings.workers, 2);
  assert.equal(suite.opponent.kind, "simple");
  assert.equal(result.summary.verified, 100);
  assert.equal(result.rounds.length, 100);
  assert.deepEqual(result.failures, []);
  const rounds = [];
  for (const r of result.rounds) {
    const dirName = {
      pilot: "pilot-team-two-simple-clear-first",
      extension: cohort,
    }[r.source];
    assert.ok(dirName);
    const dir = join(runs, dirName, "rounds", cellName(r));
    const [archive, manifest, trace] = await Promise.all(
      ["archive", "manifest", "trace"].map((name) =>
        readJSON(join(dir, name + ".json")),
      ),
    );
    const spec = lineupFor(
      "fixed",
      [suite.candidate],
      suite.opponent,
      r.matchIndex,
      r.roundIndex,
    );
    verifyRound(
      suite,
      spec,
      archive,
      manifest,
      roundSeed(suite, r.matchIndex),
      r.matchIndex,
      r.roundIndex,
    );
    assert.equal(r.gameId, manifest.gameId);
    assert.equal(r.seat, spec.seat);
    assert.equal(r.dealer, spec.dealer);
    assert.equal(r.score, archive.game.players[r.seat].score);
    const evidence = paidEvidence(archive, manifest, trace);
    assert.equal(evidence.meteredDecisions, r.meteredFleetDecisions);
    rounds.push({ ...r, pigRounds: Number(r.penalty) });
  }
  const byCell = new Set(rounds.map(cellName));
  assert.ok(cells.every((c) => byCell.has(cellName(c))));
  assert.equal(new Set(rounds.map((r) => r.gameId)).size, 100);
  assert.equal(
    rounds.reduce((n, r) => n + r.score, 0),
    result.summary.totalNetPoints,
  );
  return { suite, rounds };
}

/** Count what the arena accepted, including malformed-output substitutes and timeouts. */
export function rulesEvidence(game, seat, trace, clearFirst = new Map()) {
  const decisions = game.decisions.filter((d) => d.seat === seat);
  const recorded = new Map(decisions.map((d) => [d.key, d]));
  const seen = new Set();
  let fallbacks = 0,
    timeouts = 0,
    costUsd = 0;
  for (const t of trace.filter((t) => t.seat === seat)) {
    assert.equal(t.gameId, game.id);
    const d = recorded.get(t.key);
    assert.ok(
      d && !seen.has(d.key),
      "Unexpected or repeated baseline decision",
    );
    seen.add(d.key);
    if (t.status === "timeout") {
      assert.ok(
        !clearFirst.has(d.key),
        "Missing-suit discard reached the arena timeout",
      );
      assert.equal(d.origin, "timeout");
      timeouts++;
      continue;
    }
    assert.equal(t.status, "accepted");
    assert.equal(t.attemptId, d.attemptId);
    assert.ok(t.actionId && t.actionId === d.actionId);
    assert.deepEqual(t.receipt, {
      actionId: d.actionId,
      gameId: game.id,
      seat,
      key: d.key,
      status: "accepted",
    });
    if (clearFirst.has(d.key)) {
      assert.equal(t.controller.source, "fixed");
      assert.equal(
        t.controller.justification,
        "rule: discard the missing suit first",
      );
      assert.equal(d.action, "discard");
      assert.equal(Math.floor(d.tile / 9), clearFirst.get(d.key));
      assert.deepEqual(t.controller.move, { action: "discard", tile: d.tile });
      assert.equal(t.fallback, false);
      assert.deepEqual(t.usage, {
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0,
      });
      continue;
    }
    assert.equal(
      t.controller.source,
      t.fallback ? "invalid-output" : "rules-only",
    );
    assert.ok(
      Number.isSafeInteger(t.usage?.inputTokens) &&
        t.usage.inputTokens > 0 &&
        Number.isFinite(t.usage.costUsd) &&
        t.usage.costUsd > 0,
      "Unmetered baseline action",
    );
    costUsd += t.usage.costUsd;
    if (t.fallback) fallbacks++;
  }
  assert.ok(
    decisions.length > timeouts && seen.size === decisions.length,
    "Missing baseline decision evidence",
  );
  return { decisions: decisions.length, fallbacks, timeouts, costUsd };
}

export async function baselineRounds(out, tournament, referenceSuite) {
  const suite = await readJSON(join(out, "suite.json"));
  for (const key of [
    "privateSeed",
    "rulesVersion",
    "engine",
    "runner",
    "decisionMs",
    "opponent",
  ])
    assert.deepEqual(suite[key], referenceSuite[key], "Different " + key);
  assert.ok(
    tournament.players.every((p) => [legacyId, candidateId].includes(p.id)),
    "Unexpected candidate in the rules-only tournament",
  );
  assert.equal(tournament.suiteId, suite.suiteId);
  assert.equal(tournament.roundsPerPlayer, 100);
  const rounds = [];
  for (const r of tournament.rounds) {
    assert.ok([legacyId, candidateId].includes(r.id));
    const dir = join(out, "candidates", r.id, cellName(r));
    const [archive, manifest, trace] = await Promise.all(
      ["archive", "manifest", "trace"].map((name) =>
        readJSON(join(dir, name + ".json")),
      ),
    );
    assert.equal(manifest.model, model);
    assert.equal(manifest.candidateId, r.id);
    assert.equal(
      manifest.settings.callTimeoutMs,
      r.id === legacyId ? 14000 : 45000,
    );
    if (r.id === legacyId) assert.equal(manifest.revision, legacyRevision);
    assert.equal(manifest.gameId, r.gameId);
    assert.equal(manifest.seed, roundSeed(referenceSuite, r.matchIndex));
    const evidence = rulesEvidence(archive.game, r.seat, trace);
    rounds.push({
      ...r,
      ...evidence,
      callTimeoutMs: manifest.settings.callTimeoutMs,
      revision: manifest.revision,
      score: r.scores[r.seat],
      pigRounds: r.pigRounds[r.seat],
    });
  }
  assert.equal(
    new Set(rounds.map(cellName)).size,
    rounds.length,
    "Both revisions have a verified result for the same cell",
  );
  return rounds;
}

/** A successful retry supersedes the failure marker for that seed and seat. */
export function outstandingFailures(rounds, failures) {
  const complete = new Set(rounds.map(cellName));
  const byCell = new Map();
  for (const failure of failures) {
    const key = cellName(failure);
    if (!complete.has(key) && (!byCell.has(key) || failure.id === candidateId))
      byCell.set(key, failure);
  }
  return [...byCell.values()];
}

export function comparison(full, baseline, seed, failures = []) {
  function summarize(label, rounds) {
    assert.ok(
      rounds.every(
        (r) =>
          Number.isInteger(r.matchIndex) &&
          r.matchIndex >= 0 &&
          r.matchIndex < 25 &&
          Number.isInteger(r.roundIndex) &&
          r.roundIndex >= 0 &&
          r.roundIndex < 4 &&
          r.seat === matchSetup(r.matchIndex, r.roundIndex).seat &&
          r.dealer === matchSetup(r.matchIndex, r.roundIndex).dealer &&
          Number.isInteger(r.score),
      ),
      "Invalid paired cell or score",
    );
    assert.equal(
      new Set(rounds.map(cellName)).size,
      rounds.length,
      "Duplicate cell",
    );
    const sum = (key) => rounds.reduce((n, r) => n + r[key], 0);
    return {
      label,
      verified: rounds.length,
      scheduled: 100,
      totalScore: rounds.length === 100 ? sum("score") : null,
      pigRounds: sum("pigRounds"),
      fallbacks: sum("fallbacks"),
      timeouts: sum("timeouts"),
    };
  }
  const players = [
    summarize("Full harness · nano", full),
    summarize("Rules only · nano", baseline),
  ];
  assert.equal(players[0].verified, 100);
  const paired = compare(
    {
      rounds: full,
      cells,
      dealIndices: Array.from({ length: 25 }, (_, i) => i),
    },
    { id: candidateId, rounds: baseline },
    seed,
  );
  const differences = baseline.map((r) => {
    const original = full.find(
      (f) => f.matchIndex === r.matchIndex && f.roundIndex === r.roundIndex,
    );
    return {
      matchIndex: r.matchIndex,
      roundIndex: r.roundIndex,
      seat: r.seat,
      dealer: r.dealer,
      fullGame: original.gameId,
      baselineGame: r.gameId,
      fullScore: original.score,
      baselineScore: r.score,
      baselineCallTimeoutMs: r.callTimeoutMs,
      baselineRevision: r.revision,
      difference: original.score - r.score,
    };
  });
  return {
    model,
    mode: "fixed",
    baseline: "Simple",
    expectedPlayers: 2,
    dealCount: 25,
    roundsPerPlayer: 100,
    players,
    fullMinusBaseline:
      paired.pairedRounds === 100
        ? players[0].totalScore - players[1].totalScore
        : null,
    paired,
    differences,
    failures,
  };
}

export async function publish(out, report) {
  const lines = [
    "# GPT-5.4 nano harness comparison",
    "",
    "| Harness | Verified games | Total net points | Missing-suit penalty games | Fallbacks | Timeouts |",
    "|---|---:|---:|---:|---:|---:|",
    ...report.players.map(
      (p) =>
        "| " +
        [
          p.label,
          p.verified + "/100",
          p.totalScore ?? "Pending",
          p.pigRounds,
          p.fallbacks,
          p.timeouts,
        ].join(" | ") +
        " |",
    ),
    "",
    "![Net points against three Simple bots](comparison.svg)",
    "",
  ];
  if (report.fullMinusBaseline !== null) {
    const { meanDifference, confidence95 } = report.paired;
    lines.push(
      "Full harness minus rules-only baseline over 100 games: " +
        report.fullMinusBaseline +
        " net points. Mean difference per game: " +
        meanDifference.toFixed(2) +
        " (95% paired deal-bootstrap interval " +
        confidence95.map((x) => x.toFixed(2)).join(" to ") +
        ").",
    );
  } else
    lines.push(
      "The 100-game difference is pending. Completed matched games: " +
        report.differences.length +
        ".",
    );
  if (report.differences.length) {
    const counts = new Map();
    for (const r of report.differences) {
      const seconds = r.baselineCallTimeoutMs / 1000;
      counts.set(seconds, (counts.get(seconds) ?? 0) + 1);
    }
    lines.push(
      "",
      "Verified baseline games by API timeout: " +
        [...counts]
          .sort(([a], [b]) => a - b)
          .map(([s, n]) => n + " at " + s + " seconds")
          .join(", ") +
        ".",
    );
  }
  if (report.failures.length)
    lines.push(
      "",
      "Failed cells: " + report.failures.map(cellName).join(", ") + ".",
    );
  lines.push(
    "",
    "[Per-game scores, paired differences and failures](comparison.json)",
    "",
  );
  await Promise.all([
    writeAtomic(join(out, "comparison.md"), lines.join("\n")),
    writeAtomic(
      join(out, "comparison.json"),
      JSON.stringify(report, null, 2) + "\n",
    ),
    writeAtomic(join(out, "comparison.svg"), totalChart(report)),
  ]);
}
