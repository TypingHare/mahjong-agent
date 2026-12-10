/** Extend the frozen clear-first pilot and pair its 100 scores with the full nano harness. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  cellName,
  optionalJSON,
  readJSON,
  withLock,
} from "../eval/benchmark.mjs";
import { compare } from "../eval/benchmark-report.mjs";
import {
  loadNanoRepeatEvidence,
  nanoRepeatChart,
} from "../eval/repeat-score-chart.mjs";
import { installedVersions, roundSeed } from "../eval/benchmark-suite.mjs";
import { writeAtomic } from "../eval/reviewer.mjs";
import { totalChart } from "../eval/tournament-chart.mjs";
import { runTournament } from "../eval/tournament.mjs";
import { candidate, gateEvidence } from "./clear-first-pilot.mjs";
import { cells, loadReference, model } from "./comparison.mjs";

const here = fileURLToPath(new URL("./", import.meta.url));
const root = resolve(here, "..");
const pilotDir = join(here, "runs", "gpt-5.4-nano-clear-first-20");
const out = join(here, "runs", "gpt-5.4-nano-clear-first-100");
const candidateFile = join(out, "candidate.json");
const journal = join(out, "dispatch.json");
const save = (f, x) => writeAtomic(f, JSON.stringify(x, null, 2) + "\n");
const signed = (n) => (n > 0 ? "+" + n : String(n));

/** Refresh the published comparison from complete matched runs; its JSON retains the original archive index. */
async function publishRepeatComparison(original) {
  if (original.players.some((p) => p.verified !== 100)) return;
  const evidence = await loadNanoRepeatEvidence(root);
  if (!evidence) return;
  const { full, baseline } = evidence;
  assert.deepEqual(
    original.players.map((p) => p.totalScore),
    [full.first, baseline.first],
  );
  const display = join(here, "results", "gpt-5.4-nano-clear-first-100");
  const policies = [
    ["Full harness (h3.8)", full],
    ["Clear-first baseline", baseline],
  ];
  const markdown = [
    "# GPT-5.4 nano against three Simple bots",
    "",
    "Both policies played two 100-game runs on the same 25 opening deals, each rotated through all four seats. The full harness uses nano for regular decisions and mini when a win is available. The clear-first baseline uses nano for all model decisions.",
    "",
    "![First and repeat scores, their two-run mean, and score changes on matched games](comparison.svg)",
    "",
    "| Policy | First 100 | Repeat 100 | Mean 100-game total | Mean per game | Absolute change in total |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
    ...policies.map(
      ([label, p]) =>
        `| ${label} | ${signed(p.first)} | ${signed(p.repeat)} | ${signed(p.mean)} | ${p.perGameMean.toFixed(3)} | ${p.spread} |`,
    ),
    "",
    `The full harness’s total changed by ${full.spread} points across the two runs. The baseline’s total changed by ${baseline.spread}. On matched deals and seats, the average absolute change was ${full.meanAbsoluteChange.toFixed(2)} points per game for the harness and ${baseline.meanAbsoluteChange.toFixed(2)} for the baseline.`,
    "",
    "| Policy | Wins (first / repeat) | Positive-score games (first / repeat) | Identical scores on matched games |",
    "| --- | ---: | ---: | ---: |",
    ...policies.map(
      ([label, p]) =>
        `| ${label} | ${p.wins.join(" / ")} | ${p.positive.join(" / ")} | ${p.sameScore} / 100 |`,
    ),
    "",
    "Each comparison pairs the same opening wall and seat. The averages and changes describe the two observed runs.",
    "",
    "## Original run",
    "",
    `The clear-first cohort includes ${original.reused} pilot games and ${original.newRounds} extension games. The baseline scored ${signed(original.difference)} points relative to the full harness, or ${signed(original.paired.meanDifference.toFixed(2))} per game (95% deal-bootstrap interval ${original.paired.confidence95.map((n) => n.toFixed(2)).join(" to ")}). The full harness recorded ${original.fullPigRounds} missing-suit penalty games and the baseline recorded ${original.pigRounds}.`,
    "",
    "[Download PNG](comparison.png) · [Original paired scores and archive IDs](comparison.json) · [Both runs, scoring sources and replays](../gpt-5.4-nano-old-full-repeat-100/comparison.json)",
    "",
  ].join("\n");
  const svg = nanoRepeatChart(evidence);
  const require = createRequire(join(root, "game", "package.json"));
  let sharpPath;
  try {
    sharpPath = require.resolve("sharp");
  } catch (error) {
    if (error.code !== "MODULE_NOT_FOUND") throw error;
    console.warn(
      "Install the game dependencies to refresh the published comparison figure.",
    );
    return;
  }
  const png = await require(sharpPath)(Buffer.from(svg), { density: 144 })
    .png()
    .toBuffer();
  await Promise.all([
    writeAtomic(join(display, "comparison.svg"), svg),
    writeAtomic(join(display, "comparison.png"), png),
    writeAtomic(join(display, "comparison.md"), markdown),
  ]);
}

/** The tournament replays each archive and settlement. Check the gate and cross-cohort identity, too. */
async function verifiedRows(dir, result, reference, player, source) {
  if (!result) return [];
  const suite = await readJSON(join(dir, "suite.json"));
  const isPilot = source === "pilot";
  for (const field of [
    "privateSeed",
    "rulesVersion",
    "runner",
    "engine",
    "opponent",
    "decisionMs",
  ])
    assert.deepEqual(
      suite[field],
      reference.suite[field],
      "Different " + field,
    );
  assert.equal(suite.matchCount, isPilot ? 5 : 25);
  assert.equal(result.suiteId, suite.suiteId);
  assert.deepEqual(
    result.players.map((p) => p.id),
    [player.id],
  );
  assert.deepEqual(
    await readJSON(join(dir, "candidates", player.id, "candidate.json")),
    player,
  );
  const rows = [];
  for (const r of result.rounds) {
    const original = reference.rounds.find((c) => cellName(c) === cellName(r));
    assert.ok(
      original &&
        r.id === player.id &&
        r.seat === original.seat &&
        r.dealer === original.dealer,
    );
    assert.equal(r.matchIndex < 5, isPilot, "Archive is in the wrong cohort");
    const folder = join(dir, "candidates", player.id, cellName(r));
    const [archive, manifest, trace] = await Promise.all(
      ["archive", "manifest", "trace"].map((f) =>
        readJSON(join(folder, f + ".json")),
      ),
    );
    assert.equal(manifest.gameId, r.gameId);
    assert.equal(manifest.seed, roundSeed(reference.suite, r.matchIndex));
    assert.equal(manifest.model, model);
    assert.equal(manifest.revision, player.revision);
    assert.deepEqual(manifest.settings, player.settings);
    rows.push({
      source,
      matchIndex: r.matchIndex,
      roundIndex: r.roundIndex,
      seat: r.seat,
      dealer: r.dealer,
      gameId: r.gameId,
      score: r.scores[r.seat],
      pigRounds: r.pigRounds[r.seat],
      pigPaid: r.pigPaid[r.seat],
      fullGameId: original.gameId,
      fullScore: original.score,
      difference: r.scores[r.seat] - original.score,
      ...gateEvidence(archive, r.seat, trace),
    });
  }
  if (isPilot) {
    assert.equal(rows.length, 20);
    assert.equal(result.failures.length, 0);
    assert.equal(new Set(rows.map(cellName)).size, 20);
  }
  return rows;
}

async function publish(reference, rows, failures) {
  assert.equal(
    new Set(rows.map(cellName)).size,
    rows.length,
    "Duplicate seed and seat",
  );
  assert.equal(
    new Set(rows.map((r) => r.gameId)).size,
    rows.length,
    "Duplicate game",
  );
  const sum = (rs, field) => rs.reduce((n, r) => n + r[field], 0);
  const fullScore = sum(reference.rounds, "score");
  const clearScore = rows.length === 100 ? sum(rows, "score") : null;
  const paired = compare(
    {
      rounds: rows,
      cells,
      dealIndices: Array.from({ length: 25 }, (_, i) => i),
    },
    { id: reference.suite.candidate.id, rounds: reference.rounds },
    reference.suite.suiteId,
  );
  const result = {
    model,
    title: "GPT-5.4 nano · 100-game total net points",
    mode: "fixed",
    baseline: "Simple",
    expectedPlayers: 2,
    dealCount: 25,
    roundsPerPlayer: 100,
    players: [
      {
        label: "Full harness",
        verified: 100,
        scheduled: 100,
        totalScore: fullScore,
      },
      {
        label: "Clear-first baseline",
        verified: rows.length,
        scheduled: 100,
        totalScore: clearScore,
      },
    ],
    reused: rows.filter((r) => r.source === "pilot").length,
    newRounds: rows.filter((r) => r.source === "extension").length,
    observedPoints: sum(rows, "score"),
    fullPigRounds: sum(reference.rounds, "pigRounds"),
    pigRounds: sum(rows, "pigRounds"),
    forcedMissingDiscards: sum(rows, "forcedMissingDiscards"),
    fallbacks: sum(rows, "fallbacks"),
    timeouts: sum(rows, "timeouts"),
    difference: clearScore === null ? null : clearScore - fullScore,
    paired,
    failures,
    rounds: rows,
  };
  const lines = [
    "# GPT-5.4 nano against three Simple bots",
    "",
    "| Policy | Verified | Total net points | Mean per game | Missing-suit penalty games |",
    "|---|---:|---:|---:|---:|",
    ...result.players.map(
      (p, i) =>
        "| " +
        [
          p.label,
          p.verified + "/100",
          p.totalScore === null ? "Pending" : signed(p.totalScore),
          p.totalScore === null ? "Pending" : (p.totalScore / 100).toFixed(2),
          i === 0 ? result.fullPigRounds : result.pigRounds,
        ].join(" | ") +
        " |",
    ),
    "",
    "Both policies played the same 25 deals in all four seats. The clear-first cohort includes " +
      result.reused +
      " verified pilot games and " +
      result.newRounds +
      " verified extension games. Each seed and seat counts once.",
    "",
  ];
  if (result.difference !== null)
    lines.push(
      "Clear-first minus full harness: " +
        signed(result.difference) +
        " net points over 100 games. " +
        "Mean paired difference per game: " +
        paired.meanDifference.toFixed(2) +
        " (95% deal-bootstrap interval " +
        paired.confidence95.map((v) => v.toFixed(2)).join(" to ") +
        ").",
      "",
    );
  lines.push(
    "![100-game total net points](comparison.svg)",
    "",
    "[Paired scores and archive IDs](comparison.json)",
    "",
  );
  await Promise.all([
    save(join(out, "comparison.json"), result),
    writeAtomic(join(out, "comparison.md"), lines.join("\n")),
    writeAtomic(join(out, "comparison.svg"), totalChart(result)),
  ]);
  await publishRepeatComparison(result);
  console.log(
    rows.length +
      "/100 verified; clear-first " +
      (clearScore === null
        ? "pending (" + signed(result.observedPoints) + " observed)"
        : signed(clearScore)) +
      ", full " +
      signed(fullScore) +
      ". " +
      join(out, "comparison.md"),
  );
  return result;
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      check: { type: "boolean" },
      report: { type: "boolean" },
      run: { type: "boolean" },
      jobs: { type: "string", default: "6" },
      "retry-failed": { type: "boolean" },
      "retry-interrupted": { type: "boolean" },
    },
  });
  assert.equal(
    [v.run, v.check, v.report].filter(Boolean).length,
    1,
    "Choose --check, --run or --report",
  );
  const jobs = Number(v.jobs);
  assert.ok(
    Number.isInteger(jobs) && jobs >= 1 && jobs <= 10,
    "--jobs must be 1 to 10",
  );
  const [reference, player, versions] = await Promise.all([
    loadReference(join(root, "eval", "runs")),
    readJSON(join(pilotDir, "candidate.json")),
    installedVersions(),
  ]);
  for (const [key, value] of Object.entries(versions))
    assert.equal(reference.suite[key], value, "Changed " + key);
  const python = player.command[0];
  if (!v.report)
    assert.deepEqual(
      await candidate(python),
      player,
      "The current policy differs from the pilot",
    );
  const replay = (dir) =>
    runTournament("report", { out: dir, quiet: true, jobs });
  const pilot = await verifiedRows(
    pilotDir,
    await replay(pilotDir),
    reference,
    player,
    "pilot",
  );
  const prior = await optionalJSON(candidateFile);
  if (prior) assert.deepEqual(prior, player);
  await mkdir(out, { recursive: true });
  await withLock(join(out, "dispatch"), async () => {
    const saved = existsSync(join(out, "suite.json"))
      ? await replay(out)
      : null;
    const ext = await verifiedRows(out, saved, reference, player, "extension");
    const done = new Set([...pilot, ...ext].map(cellName));
    assert.equal(done.size, pilot.length + ext.length);
    if (v.report || done.size === 100)
      return publish(reference, [...pilot, ...ext], saved?.failures ?? []);
    if (process.env.MAHJONG_HARNESS_ENV)
      process.env.MAHJONG_HARNESS_ENV = resolve(
        process.env.MAHJONG_HARNESS_ENV,
      );
    const budget = JSON.parse(
      execFileSync(python, ["-B", join(here, "seat.py"), "--check"], {
        encoding: "utf8",
        windowsHide: true,
      }),
    );
    assert.equal(budget.model, model);
    console.log(
      "Verified " +
        pilot.length +
        " reused games, " +
        ext.length +
        " verified extension games. " +
        (100 - done.size) +
        " remaining. Shared balance $" +
        budget.availableUsd.toFixed(4) +
        ".",
    );
    if (v.check) return;
    assert.ok(
      budget.availableUsd >= budget.maxReservationUsd,
      "Cannot fund another request",
    );
    const last = await optionalJSON(journal);
    assert.ok(
      last?.state !== "started" || v["retry-interrupted"],
      "Review the ledgers before --retry-interrupted",
    );
    assert.ok(
      !saved?.failures.length || v["retry-failed"],
      "Review failures before --retry-failed",
    );
    await save(candidateFile, player);
    await save(journal, { state: "started", at: new Date().toISOString() });
    const tournament = await runTournament("fixed", {
      out,
      player: [candidateFile],
      opponent: "simple",
      seed: reference.suite.privateSeed,
      deals: "25",
      jobs,
      "expected-players": "1",
      "decision-ms": reference.suite.decisionMs,
      "retry-failed": v["retry-failed"],
      "stop-on-failure": true,
      includeCell: (c) => c.matchIndex >= 5 && !done.has(cellName(c)),
      onCellResult(cell, r) {
        if (r?.scores) {
          done.add(cellName(cell));
          console.log(
            done.size +
              "/100 verified · " +
              cellName(cell) +
              " · " +
              signed(r.scores[r.seat]),
          );
        } else if (r?.error)
          console.error(cellName(cell) + " failed: " + r.error);
      },
    });
    const fresh = await verifiedRows(
      out,
      tournament,
      reference,
      player,
      "extension",
    );
    const result = await publish(
      reference,
      [...pilot, ...fresh],
      tournament.failures,
    );
    const complete = result.rounds.length === 100 && !result.failures.length;
    await save(journal, {
      state: complete ? "complete" : "failed",
      at: new Date().toISOString(),
    });
    if (!complete)
      throw Error(
        "Incomplete extension. Inspect failed games and spending before retrying.",
      );
  });
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
