/** Publish the clear-first team and four rule-based controls on one matched schedule. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, copyFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { cellName, readJSON, optionalJSON } from "./benchmark.mjs";
import { matchSetup, roundSeed } from "./benchmark-suite.mjs";
import { evaluateTrial } from "./evaluate.mjs";
import { publishDashboard } from "./friday-demo.mjs";
import { writeAtomic } from "./reviewer.mjs";
import { rotations } from "./simple-pilot.mjs";
import { lineupFor, pigSettlement, verifyRound } from "./tournament.mjs";
import { totalChart } from "./tournament-chart.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const team = "team-two";
const labels = {
  ebony: "Ebony",
  joaquin: "Joaquin · BaselineAI",
  tog: "To-G · Normal",
  "tog-clear-first": "To-G · Clear First",
  [team]: "GPT-5.4 nano",
};
const controls = Object.keys(labels).filter((id) => id !== team);
const signed = (n) => (n > 0 ? "+" + n : String(n));
const digest = (data) => createHash("sha256").update(data).digest("hex");
const saveJSON = (file, value) =>
  writeAtomic(file, JSON.stringify(value, null, 2) + "\n");

/** The release workstation has Sharp for exporting slide-sized figures. */
async function exportPng(dir, name) {
  const require = createRequire(join(root, "game", "package.json"));
  let sharpPath;
  try {
    sharpPath = require.resolve("sharp");
  } catch (error) {
    if (error.code === "MODULE_NOT_FOUND") return false;
    throw error;
  }
  const png = await require(sharpPath)(join(dir, name + ".svg"), {
    density: 144,
  })
    .png()
    .toBuffer();
  await writeAtomic(join(dir, name + ".png"), png);
  return true;
}

/** Require a metered team proposal tied to the same accepted action as the
 * engine. A legal forced discard or a provider fallback is not LLM evidence. */
function hasMeteredMove(archive, manifest, trace) {
  const seat = manifest.candidate.seat;
  const actions = new Map(
    archive.game.decisions
      .filter((d) => d.seat === seat)
      .map((d) => [d.key, d]),
  );
  return trace.some(
    (t) =>
      t.status === "accepted" &&
      t.seat === seat &&
      t.gameId === manifest.gameId &&
      !t.fallback &&
      t.controller?.source === "fleet" &&
      t.actionId &&
      t.actionId === actions.get(t.key)?.actionId &&
      t.attemptId === actions.get(t.key).attemptId &&
      t.receipt?.status === "accepted" &&
      t.receipt.actionId === t.actionId &&
      t.receipt.gameId === t.gameId &&
      t.receipt.key === t.key &&
      t.receipt.seat === seat &&
      t.workers?.some(
        (w) =>
          w.kind === "team" &&
          w.status === "valid" &&
          Number.isInteger(w.usage?.inputTokens) &&
          w.usage.inputTokens > 0 &&
          Number.isFinite(w.usage.costUsd) &&
          w.usage.costUsd > 0,
      ),
  );
}

async function verifyEntry(dir, suite, candidate, cell, source) {
  const manifest = await optionalJSON(join(dir, "manifest.json"));
  if (!manifest) return null;
  const bytes = await readFile(join(dir, "archive.json"));
  const archive = JSON.parse(bytes);
  const lineup = lineupFor(
    "fixed",
    [candidate],
    suite.opponent,
    cell.matchIndex,
    cell.roundIndex,
  );
  verifyRound(
    suite,
    lineup,
    archive,
    manifest,
    roundSeed(suite, cell.matchIndex),
    cell.matchIndex,
    cell.roundIndex,
  );
  // Scoring replays engine actions and settles all four accounts. Team traces
  // additionally prove that paid model workers contributed to each team game.
  const trace =
    candidate.id === team ? await readJSON(join(dir, "trace.json")) : null;
  const report = await evaluateTrial({ archive, manifest, trace });
  assert.ok(
    report.completed && report.ledgerVerified && report.replay.verified,
    "Unverified game " + manifest.gameId,
  );
  const scores = report.seats.map((p) => p.score);
  assert.equal(
    scores.reduce((a, b) => a + b, 0),
    0,
  );
  if (trace)
    assert.ok(
      hasMeteredMove(archive, manifest, trace),
      "Missing paid team decision evidence",
    );
  const pigs = pigSettlement(archive.game),
    seat = lineup.seat;
  return {
    gameId: manifest.gameId,
    netPoints: scores[seat],
    penaltyRounds: pigs.pigRounds[seat],
    penaltyPaid: pigs.pigPaid[seat],
    source,
    suiteId: manifest.suiteId,
    archiveSha256: digest(bytes),
  };
}

export function summarizeLeaderboard(rounds, entrants = labels) {
  return Object.entries(entrants)
    .map(([id, label]) => {
      const entries = rounds.flatMap((r) =>
        r.players[id] ? [r.players[id]] : [],
      );
      const total = entries.reduce((n, r) => n + r.netPoints, 0);
      return {
        id,
        label,
        verified: entries.length,
        scheduled: 100,
        totalScore: entries.length === 100 ? total : null,
        observedSum: total,
        pigRounds: entries.reduce((n, r) => n + r.penaltyRounds, 0),
        pigPaid: entries.reduce((n, r) => n + r.penaltyPaid, 0),
      };
    })
    .sort(
      (a, b) =>
        (b.totalScore ?? -Infinity) - (a.totalScore ?? -Infinity) ||
        a.label.localeCompare(b.label),
    );
}

/** Join the separately verified model archives on deal and rotation. Nano is
 * present in both sources, so its score, identity and archive bytes must agree. */
function addModelScores(report, comparison) {
  assert.equal(comparison.format, "model-ebony-agreement-v1");
  assert.equal(comparison.seed, report.seed);
  const entrants = { ...labels };
  const cells = new Map(report.rounds.map((r) => [cellName(r), r]));
  const games = new Set(
    report.rounds.flatMap((r) => Object.values(r.players).map((p) => p.gameId)),
  );
  for (const model of comparison.models) {
    entrants[model.id] = model.label;
    assert.equal(model.rounds.length, 100);
    for (const row of model.rounds) {
      const cell = cells.get(cellName(row));
      assert.equal(row.seat, cell.candidateSeat);
      const {
        gameId,
        netPoints,
        penaltyRounds,
        penaltyPaid,
        suiteId,
        archiveSha256,
        source,
      } = row;
      const entry = {
        gameId,
        netPoints,
        penaltyRounds,
        penaltyPaid,
        suiteId,
        archiveSha256,
        source,
      };
      if (model.id === team) {
        const old = cell.players[team];
        assert.deepEqual(old, { ...entry, source: old.source });
      } else {
        assert.ok(
          !cell.players[model.id] && !games.has(gameId),
          "Duplicate published model round",
        );
        cell.players[model.id] = entry;
        games.add(gameId);
      }
    }
  }
  report.players = summarizeLeaderboard(report.rounds, entrants);
  report.expectedPlayers = report.players.length;
  for (const model of comparison.models)
    assert.equal(
      report.players.find((p) => p.id === model.id).totalScore,
      model.totalScore,
    );
}

/** Check the continuation runner's independent whole-field report before release. */
export function checkTeamReport(report, aggregate) {
  const player = report.players.find((p) => p.id === team);
  assert.ok(
    aggregate,
    "The verified continuation report is required for publication",
  );
  assert.equal(aggregate.suiteId, report.teamSuiteId);
  assert.equal(aggregate.mode, team);
  assert.equal(aggregate.dealCount, 25);
  assert.deepEqual(aggregate.opponents, ["simple", "simple", "simple"]);
  assert.deepEqual(
    [
      aggregate.summary.scheduled,
      aggregate.summary.verified,
      aggregate.summary.totalNetPoints,
      aggregate.summary.penaltyRounds,
      aggregate.summary.pigPaid,
    ],
    [100, 100, player.totalScore, player.pigRounds, player.pigPaid],
    "The team summary disagrees with the independently replayed scores",
  );
  assert.deepEqual(aggregate.pending, []);
  assert.deepEqual(aggregate.failures, []);
  assert.equal(aggregate.rounds.length, 100);
  const byCell = new Map(aggregate.rounds.map((r) => [cellName(r), r]));
  for (const cell of report.rounds) {
    const entry = cell.players[team];
    const row = byCell.get(cellName(cell));
    assert.ok(row && entry, "Missing team result at " + cellName(cell));
    assert.deepEqual(
      [
        row.gameId,
        row.seat,
        row.dealer,
        row.score,
        Number(row.penalty),
        row.pigPaid,
        row.source,
      ],
      [
        entry.gameId,
        cell.candidateSeat,
        cell.dealer,
        entry.netPoints,
        entry.penaltyRounds,
        entry.penaltyPaid,
        entry.source === "pilot" ? "pilot" : "extension",
      ],
      "Team report disagrees at " + cellName(cell),
    );
  }
}

async function build(friday, pilotDir, continuationDir, progress) {
  const fixedDir = join(friday, "fixed");
  const [controlSuite, reference, pilot, extension] = await Promise.all([
    readJSON(join(fixedDir, "suite.json")),
    readJSON(join(fixedDir, "results.json")),
    readJSON(join(pilotDir, "suite.json")),
    optionalJSON(join(continuationDir, "suite.json")),
  ]);
  assert.equal(reference.suiteId, controlSuite.suiteId);
  assert.ok(
    reference.mode === "fixed" &&
      reference.baseline === "simple" &&
      reference.dealCount === 25 &&
      reference.roundsPerPlayer === 100,
  );
  assert.ok(
    pilot.candidate.id === team &&
      pilot.candidate.settings.clearMissingSuitFirst &&
      pilot.candidate.settings.workers === 2 &&
      !pilot.candidate.settings.offlineControl &&
      pilot.candidate.settings.sharedFridayBudget,
  );
  assert.equal(controlSuite.privateSeed, "friday-demo-v3");
  assert.equal(pilot.privateSeed, controlSuite.privateSeed);
  assert.equal(pilot.rulesVersion, controlSuite.rulesVersion);
  assert.equal(pilot.engine, controlSuite.engine);
  assert.equal(pilot.opponent.id, "simple");
  assert.equal(pilot.opponent.kind, "simple");
  if (extension)
    assert.deepEqual(
      extension,
      pilot,
      "Continuation must use the original pilot policy and suite",
    );
  const controlConfigs = await Promise.all(
    controls.map((id) =>
      readJSON(join(fixedDir, "candidates", id, "candidate.json")),
    ),
  );
  const expected = new Map(
    reference.rounds
      .filter((r) => controls.includes(r.id))
      .map((r) => [[r.id, r.matchIndex, r.roundIndex].join("/"), r]),
  );
  assert.equal(
    expected.size,
    400,
    "Missing control round or duplicate deal/seat",
  );
  const allIds = new Set(),
    rounds = [],
    teamCoverage = { pilot: 0, continuation: 0 };
  for (let m = 0; m < 25; m++)
    for (let r = 0; r < 4; r++) {
      const cell = { matchIndex: m, roundIndex: r },
        name = cellName(cell),
        { dealer, seat } = matchSetup(m, r),
        players = {};
      for (const candidate of controlConfigs) {
        const original = expected.get([candidate.id, m, r].join("/"));
        assert.ok(original, "Missing reference cell");
        const entry = await verifyEntry(
          join(fixedDir, "candidates", candidate.id, name),
          controlSuite,
          candidate,
          cell,
          "Friday controls",
        );
        assert.ok(
          entry &&
            entry.gameId === original.gameId &&
            seat === original.seat &&
            dealer === original.dealer &&
            entry.netPoints === original.scores[seat] &&
            entry.penaltyRounds === original.pigRounds[seat] &&
            entry.penaltyPaid === original.pigPaid[seat],
          "Control does not match its published round " +
            candidate.id +
            "/" +
            name,
        );
        players[candidate.id] = entry;
      }
      const isPilot = m < rotations.length && rotations[m] === r;
      const dir = join(isPilot ? pilotDir : continuationDir, "rounds", name);
      const key = isPilot ? "pilot" : "continuation";
      const entry = await verifyEntry(dir, pilot, pilot.candidate, cell, key);
      if (entry) {
        assert.ok(
          isPilot || extension,
          "Continuation archives require the pinned suite",
        );
        players[team] = entry;
        teamCoverage[key]++;
      } else assert.ok(progress && !isPilot, "Missing team archive " + name);
      for (const e of Object.values(players)) {
        assert.ok(!allIds.has(e.gameId), "Repeated archive " + e.gameId);
        allIds.add(e.gameId);
      }
      rounds.push({ ...cell, candidateSeat: seat, dealer, players });
    }
  assert.equal(teamCoverage.pilot, 10);
  if (!progress) assert.equal(teamCoverage.continuation, 90);
  const players = summarizeLeaderboard(rounds);
  for (const id of controls) {
    const a = reference.players.find((p) => p.id === id),
      b = players.find((p) => p.id === id);
    assert.deepEqual(
      [b.verified, b.totalScore, b.pigRounds, b.pigPaid],
      [a.verified, a.totalScore, a.pigRounds, a.pigPaid],
    );
  }
  return {
    format: "friday-fixed-leaderboard-v1",
    mode: "fixed",
    baseline: "simple",
    seed: controlSuite.privateSeed,
    rulesVersion: controlSuite.rulesVersion,
    controlsSuiteId: controlSuite.suiteId,
    teamSuiteId: pilot.suiteId,
    teamRevision: pilot.candidate.revision,
    teamModel: pilot.candidate.model,
    teamCoverage,
    dealCount: 25,
    roundsPerPlayer: 100,
    expectedPlayers: 5,
    players,
    rounds,
  };
}

function markdown(r) {
  const games = r.teamCoverage.pilot + r.teamCoverage.continuation;
  return [
    "# Scores against three Simple bots",
    "",
    "Every entrant plays the same 25 deals from all four seats. Each total is the sum of 100 final round scores.",
    "",
    "![Net points and missing-suit penalty rounds](leaderboard.svg)",
    "",
    "| Candidate | Verified rounds | Total net points | Missing-suit penalty rounds |",
    "| --- | ---: | ---: | ---: |",
    ...r.players.map(
      (p) =>
        "| " +
        [
          p.label,
          p.verified + "/100",
          p.totalScore === null ? "Pending" : signed(p.totalScore),
          p.totalScore === null ? "Pending" : p.pigRounds,
        ].join(" | ") +
        " |",
    ),
    "",
    "GPT-5.4 nano played " +
      games +
      " verified rounds with two LLM workers and a fixed rule to clear its missing suit. The ten pilot rounds and " +
      r.teamCoverage.continuation +
      " continuation rounds occupy distinct deal and seat positions. Only a completed 100-round schedule receives a score in the chart.",
    "",
    "The [round data](leaderboard.json) gives each player's score, penalty, source game ID and SHA-256 archive digest for each deal and seat. The [four-control report](results.md) covers the rule bots. See `eval/FRIDAY.md` for the team archive locations.",
    "",
  ].join("\n");
}

function completedReadme(previous, report, hasPng) {
  const start = "<!-- fixed-results:start -->";
  const end = "<!-- fixed-results:end -->";
  assert.ok(
    previous.includes(start) && previous.includes(end),
    "Missing release README markers",
  );
  const scores = report.players
    .map((p) => "**" + p.label + "** " + signed(p.totalScore))
    .join(", ");
  const body = [
    "",
    "",
    "![Total net points and missing-suit penalty rounds](fixed/leaderboard.svg)",
    "",
    "Each candidate played the same 25 deals from all four seats against three Simple bots. The verified 100-game totals are " +
      scores +
      ". The team used two LLM workers and a fixed rule for clearing the declared missing suit.",
    "",
    [
      "[Score table](fixed/leaderboard.md)",
      "[Download SVG](fixed/leaderboard.svg)",
      ...(hasPng
        ? ["[Download high-resolution PNG](fixed/leaderboard.png)"]
        : []),
      "[Scores, game IDs and archive digests for all " +
        report.players.length * 100 +
        " rounds](fixed/leaderboard.json)",
    ].join(" · "),
    "",
    "",
  ].join("\n");
  return (
    previous.slice(0, previous.indexOf(start) + start.length) +
    body +
    previous.slice(previous.indexOf(end))
  );
}

function checkPrevious(previous, report) {
  if (!previous) return;
  assert.equal(previous.controlsSuiteId, report.controlsSuiteId);
  for (const [index, old] of previous.rounds.entries()) {
    const next = report.rounds[index];
    assert.ok(
      next &&
        old.matchIndex === next.matchIndex &&
        old.roundIndex === next.roundIndex,
    );
    for (const [id, entry] of Object.entries(old.players))
      assert.deepEqual(
        next.players[id],
        entry,
        "Previously verified archive changed at " + cellName(old) + "/" + id,
      );
  }
}

async function main() {
  const { values: v } = parseArgs({
    options: { publish: { type: "boolean" }, progress: { type: "boolean" } },
  });
  assert.ok(
    Boolean(v.publish) !== Boolean(v.progress),
    "Use --progress for the local dashboard or --publish to release the verified games",
  );
  const runs = join(root, "eval", "runs"),
    friday = join(runs, "friday-demo"),
    out = join(friday, "fixed");
  const report = await build(
    friday,
    join(runs, "pilot-team-two-simple-clear-first"),
    join(runs, "team-two-simple-clear-first-100"),
    Boolean(v.progress),
  );
  if (report.teamCoverage.continuation === 90)
    checkTeamReport(
      report,
      await readJSON(
        join(runs, "team-two-simple-clear-first-100", "results.json"),
      ),
    );
  const comparison = await optionalJSON(
    join(friday, "agreement", "models.json"),
  );
  if (comparison) addModelScores(report, comparison);
  checkPrevious(await optionalJSON(join(out, "leaderboard.json")), report);
  const demo = join(root, "eval", "demo");
  if (v.publish)
    checkPrevious(
      await optionalJSON(join(demo, "fixed", "leaderboard.json")),
      report,
    );
  const chart = totalChart(report);
  report.chartSha256 = digest(chart);
  await writeAtomic(join(out, "leaderboard.svg"), chart);
  await writeAtomic(join(out, "leaderboard.md"), markdown(report));
  await saveJSON(join(out, "leaderboard.json"), report);
  await publishDashboard(friday);
  if (v.publish) {
    await mkdir(join(demo, "fixed"), { recursive: true });
    for (const ext of ["json", "md", "svg"])
      await copyFile(
        join(out, "leaderboard." + ext),
        join(demo, "fixed", "leaderboard." + ext),
      );
    if (comparison) {
      await mkdir(join(demo, "agreement"), { recursive: true });
      for (const ext of ["json", "md", "svg"])
        await copyFile(
          join(friday, "agreement", "models." + ext),
          join(demo, "agreement", "models." + ext),
        );
      await exportPng(join(demo, "agreement"), "models");
    }
    await copyFile(join(friday, "index.html"), join(demo, "index.html"));
    const readme = join(demo, "README.md");
    await writeAtomic(
      readme,
      completedReadme(
        await readFile(readme, "utf8"),
        report,
        await exportPng(join(demo, "fixed"), "leaderboard"),
      ),
    );
  }
  console.log(
    report.players.reduce((n, p) => n + p.verified, 0) +
      " verified rounds on the leaderboard.",
  );
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
