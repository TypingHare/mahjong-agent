/**
 * Extend the verified 10-round gpt-5.4-mini Simple pilot to all 100 Friday
 * fixed-opponent rounds (25 deals x 4 seat rotations).
 *
 * Usage:
 *   node eval/mini-100.mjs --check
 *   node eval/mini-100.mjs --run [--concurrency 4] [--budget 15] [--retry-failed]
 *
 * Reuses the 10 verified pilot rounds from:
 *   - eval/runs/pilot-team-two-simple-clear-first-mini (Deals 1-3)
 *   - eval/runs/pilot-team-two-simple-clear-first-mini-part2 (Deals 4-10)
 * and runs the remaining 90 rounds into eval/runs/team-two-simple-clear-first-mini-100.
 */
import assert from "node:assert/strict";
import { fork } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import {
  cellName,
  optionalJSON,
  readJSON,
  saveRound,
  withLock,
} from "./benchmark.mjs";
import { playRound } from "./benchmark-round.mjs";
import { installedVersions, roundSeed } from "./benchmark-suite.mjs";
import { evaluateTrial } from "./evaluate.mjs";
import {
  candidate as fleetCandidate,
  preflight,
  revision,
} from "./fleet-experiment.mjs";
import { canClearMissingSuit, isClearFirstAttempt } from "./fleet-rules.mjs";
import { writeAtomic } from "./reviewer.mjs";
import { pilotLimits, rotations } from "./simple-pilot.mjs";
import { lineupFor, verifyRound } from "./tournament.mjs";

const script = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("../", import.meta.url));
const part1Dir = join(
  root,
  "eval",
  "runs",
  "pilot-team-two-simple-clear-first-mini",
);
const part2Dir = join(
  root,
  "eval",
  "runs",
  "pilot-team-two-simple-clear-first-mini-part2",
);
const defaultOut = join(
  root,
  "eval",
  "runs",
  "team-two-simple-clear-first-mini-100",
);

const save = (file, value) =>
  writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const dollars = (n) => "$" + n.toFixed(6);

/**
 * Read confirmed and held spending from one fleet SQLite journal with a busy
 * timeout so concurrent readers never fail with SQLITE_BUSY.
 */
function readJournalUsage(dbPath) {
  if (!existsSync(dbPath))
    return { accountedUsd: 0, heldUsd: 0, attempts: 0, unknown: 0 };
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='attempts'",
      )
      .get();
    if (!hasTable)
      return { accountedUsd: 0, heldUsd: 0, attempts: 0, unknown: 0 };
    const row = db
      .prepare(
        `SELECT COALESCE(SUM(actual), 0) AS paid,
                COALESCE(SUM(CASE WHEN actual IS NULL THEN reserved ELSE 0 END), 0) AS held,
                COUNT(*) AS attempts,
                SUM(CASE WHEN actual IS NULL THEN 1 ELSE 0 END) AS unknown
         FROM attempts`,
      )
      .get();
    return {
      accountedUsd: Number(row.paid) / 1e6,
      heldUsd: Number(row.held) / 1e6,
      attempts: Number(row.attempts),
      unknown: Number(row.unknown ?? 0),
    };
  } finally {
    db.close();
  }
}

/** Return all 100 (deal, rotation) cells, tagged as reused pilot or extension. */
function schedule100() {
  return Array.from({ length: 100 }, (_, i) => {
    const matchIndex = Math.floor(i / 4);
    const roundIndex = i % 4;
    let source = "extension";
    if (matchIndex < 3 && rotations[matchIndex] === roundIndex)
      source = "pilot-part1";
    else if (
      matchIndex >= 3 &&
      matchIndex < 10 &&
      rotations[matchIndex] === roundIndex
    )
      source = "pilot-part2";
    return { matchIndex, roundIndex, source };
  });
}

/** Build the frozen 100-round suite descriptor from the current harness config. */
async function configuration(python) {
  const profile = preflight(python, "team");
  const limits = pilotLimits(profile);
  const timeoutMs = profile.settings.decision_budget_ms;
  assert.ok(
    Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 300000,
    "Invalid team decision timeout",
  );
  const versions = await installedVersions();
  const rev = await revision();
  const player = fleetCandidate("team-two", python, profile, rev, limits);
  player.env.push("FLEET_SHARE_FRIDAY_BUDGET");
  player.settings.sharedFridayBudget = false;
  const spec = {
    format: "simple-team-mini-100-v1",
    ...versions,
    privateSeed: "friday-demo-v3",
    matchCount: 25,
    roundsPerMatch: 4,
    rotations,
    candidate: player,
    opponent: { id: "simple", kind: "simple", revision: versions.runner },
    decisionMs: 60000,
    timeoutMs,
    limits,
    pilotRevision: digest(
      (
        await readFile(join(root, "eval", "simple-pilot.mjs"), "utf8")
      ).replaceAll("\r\n", "\n"),
    ),
  };
  return { ...spec, suiteId: digest(JSON.stringify(spec)) };
}

/** Replay, verify Clear-First receipts, and summarize one completed round. */
async function verifyCell(dir, suite, cell, lineup, seed, sourceTag) {
  const [archive, manifest, trace] = await Promise.all(
    ["archive", "manifest", "trace"].map((f) =>
      readJSON(join(dir, f + ".json")),
    ),
  );
  verifyRound(
    suite,
    lineup,
    archive,
    manifest,
    seed,
    cell.matchIndex,
    cell.roundIndex,
  );
  const report = await evaluateTrial({ archive, manifest, trace });
  assert.ok(
    report.completed && report.replay.verified && report.ledgerVerified,
    report.replay.error ?? "Round or score verification failed",
  );
  const scores = report.seats.map((p) => p.score);
  assert.equal(
    scores.reduce((a, b) => a + b, 0),
    0,
  );
  const seat = report.seats[lineup.seat];
  assert.equal(seat.score, seat.ledgerScore);
  const archived = new Map(
    archive.game.decisions
      .filter((d) => d.seat === lineup.seat)
      .map((d) => [d.key, d]),
  );
  const accepted = trace.filter(
    (t) =>
      t.seat === lineup.seat &&
      t.gameId === manifest.gameId &&
      t.status === "accepted" &&
      archived.get(t.key)?.attemptId === t.attemptId,
  );
  const receipts = accepted.filter(
    (t) =>
      t.actionId &&
      archived.get(t.key).actionId === t.actionId &&
      t.receipt?.status === "accepted" &&
      t.receipt.actionId === t.actionId &&
      t.receipt.gameId === manifest.gameId &&
      t.receipt.seat === lineup.seat &&
      t.receipt.key === t.key,
  );
  const paidDecisions = receipts
    .filter((t) => !t.fallback && t.controller?.source === "fleet")
    .map(
      (t) =>
        (t.workers ?? []).filter(
          (w) =>
            w.kind === "team" &&
            w.status === "valid" &&
            Number.isSafeInteger(w.usage?.inputTokens) &&
            w.usage.inputTokens > 0 &&
            Number.isFinite(w.usage.costUsd) &&
            w.usage.costUsd > 0,
        ).length,
    )
    .filter((n) => n > 0);
  const fixed = accepted.filter((t) => t.controller?.source === "fixed");
  if (suite.candidate.settings.clearMissingSuitFirst) {
    const keys = new Set(fixed.map((t) => t.key));
    for (const d of report.decisions) {
      if (
        !d.forced &&
        !["fallback", "server timeout"].includes(d.origin) &&
        canClearMissingSuit(d.situation.view, lineup.seat)
      ) {
        assert.ok(
          keys.has(d.key),
          "Missing clear-first decision in " + cellName(cell),
        );
      }
    }
  }
  if (fixed.length) {
    const decisions = new Map(report.decisions.map((d) => [d.key, d]));
    for (const t of fixed) {
      const decision = decisions.get(t.key);
      assert.ok(
        suite.candidate.settings.clearMissingSuitFirst &&
          receipts.includes(t) &&
          decision?.acceptedAttemptId === t.attemptId &&
          isClearFirstAttempt(decision.situation.view, lineup.seat, t),
        "Invalid clear-first decision or receipt in " + cellName(cell),
      );
    }
  }
  assert.ok(
    paidDecisions.length > 0,
    "No accepted fleet move backed by a metered team worker in " +
      cellName(cell),
  );
  const own = archive.game.players[lineup.seat];
  const pigPaid = archive.game.ledger
    .filter((l) => l.type === "pig" && l.from === own.name)
    .reduce((s, l) => s + l.amount, 0);
  return {
    matchIndex: cell.matchIndex,
    roundIndex: cell.roundIndex,
    source: sourceTag,
    folder: cellName(cell),
    gameId: manifest.gameId,
    seat: lineup.seat,
    dealer: lineup.dealer,
    scores,
    score: seat.score,
    won: Boolean(own.win),
    penalty: own.status === "pig",
    pigPaid,
    decisions: report.decisions.length,
    receipts: receipts.length,
    fixedClearDiscards: fixed.length,
    meteredFleetDecisions: paidDecisions.length,
    meteredTeamProposals: paidDecisions.reduce((a, b) => a + b, 0),
    twoProposals: paidDecisions.filter((n) => n === 2).length,
    timeouts: report.harness.timeouts,
    fallbacks: accepted.filter((t) => t.fallback).length,
  };
}

/** Re-verify the 10 completed pilot rounds from part 1 and part 2. */
async function loadReusedPilot10() {
  const [suite1, suite2] = await Promise.all([
    readJSON(join(part1Dir, "suite.json")),
    readJSON(join(part2Dir, "suite.json")),
  ]);
  assert.equal(suite1.candidate.model, "gpt-5.4-mini-2026-03-17");
  assert.equal(suite2.candidate.model, "gpt-5.4-mini-2026-03-17");
  const rows = [];
  for (let m = 0; m < 10; m++) {
    const cell = { matchIndex: m, roundIndex: rotations[m] };
    const isPart1 = m < 3;
    const baseDir = isPart1 ? part1Dir : part2Dir;
    const suite = isPart1 ? suite1 : suite2;
    const tag = isPart1 ? "pilot-part1" : "pilot-part2";
    const dir = join(baseDir, "rounds", cellName(cell));
    assert.ok(existsSync(dir), "Missing verified pilot round: " + dir);
    const lineup = lineupFor(
      "fixed",
      [suite.candidate],
      suite.opponent,
      cell.matchIndex,
      cell.roundIndex,
    );
    const seed = roundSeed(suite, cell.matchIndex);
    rows.push(await verifyCell(dir, suite, cell, lineup, seed, tag));
  }
  const spend1 = readJournalUsage(join(part1Dir, "fleet.sqlite3"));
  const spend2 = readJournalUsage(join(part2Dir, "fleet.sqlite3"));
  return {
    rows,
    part1SuiteId: suite1.suiteId,
    part2SuiteId: suite2.suiteId,
    pilotConfirmedUsd: spend1.accountedUsd + spend2.accountedUsd,
  };
}

/**
 * Sum confirmed and held spending across closed extension journals and archived
 * failed attempts. Skips cells currently running in child processes so we never
 * contend with an active writer's SQLite lock.
 */
async function extensionSpending(out, inFlight = new Set()) {
  let accountedUsd = 0,
    heldUsd = 0,
    attempts = 0,
    unknown = 0;
  for (const sub of ["journals", "failed-attempts"]) {
    const base = join(out, sub);
    if (!existsSync(base)) continue;
    const names = await readdir(base);
    for (const name of names) {
      if (sub === "journals" && inFlight.has(name)) continue;
      const dbPath = join(base, name, "fleet.sqlite3");
      if (!existsSync(dbPath)) continue;
      const s = readJournalUsage(dbPath);
      accountedUsd += s.accountedUsd;
      heldUsd += s.heldUsd;
      attempts += s.attempts;
      unknown += s.unknown;
    }
  }
  return { accountedUsd, heldUsd, attempts, unknown };
}

/** Write results.json and a matched markdown leaderboard report. */
async function publishReport(out, pilot, suite, extRows, errors, inFlight) {
  const rows = [...pilot.rows, ...extRows].sort(
    (a, b) => a.matchIndex - b.matchIndex || a.roundIndex - b.roundIndex,
  );
  const sum = (key) => rows.reduce((n, r) => n + Number(r[key]), 0);
  const extSpend = await extensionSpending(out, inFlight);
  const points = sum("score");
  const summary = {
    scheduled: 100,
    verified: rows.length,
    reusedPilot: pilot.rows.length,
    extensionCompleted: extRows.length,
    observedNetPoints: points,
    totalNetPoints: rows.length === 100 ? points : null,
    meanPoints: rows.length ? points / rows.length : null,
    winningHands: sum("won"),
    positiveScoreRounds: rows.filter((r) => r.score > 0).length,
    penaltyRounds: sum("penalty"),
    pigPaid: sum("pigPaid"),
    timeouts: sum("timeouts"),
    fallbacks: sum("fallbacks"),
    decisions: sum("decisions"),
    receipts: sum("receipts"),
    fixedClearDiscards: sum("fixedClearDiscards"),
    meteredFleetDecisions: sum("meteredFleetDecisions"),
    meteredTeamProposals: sum("meteredTeamProposals"),
    twoProposals: sum("twoProposals"),
    pilotConfirmedUsd: pilot.pilotConfirmedUsd,
    extensionConfirmedUsd: extSpend.accountedUsd,
    extensionHeldUsd: extSpend.heldUsd,
    extensionUnknownAttempts: extSpend.unknown,
    totalConfirmedUsd: pilot.pilotConfirmedUsd + extSpend.accountedUsd,
  };
  await save(join(out, "results.json"), {
    mode: "team-two",
    model: suite.candidate.model,
    opponents: ["simple", "simple", "simple"],
    suiteId: suite.suiteId,
    part1SuiteId: pilot.part1SuiteId,
    part2SuiteId: pilot.part2SuiteId,
    summary,
    rounds: rows,
    errors,
  });

  const lbPath = join(root, "eval", "demo", "fixed", "leaderboard.json");
  let lb = null;
  if (existsSync(lbPath)) lb = await readJSON(lbPath);

  const fmt = (n) => (n >= 0 ? "+" : "") + n;
  const lines = [
    "# Team LLM · Clear First (" +
      suite.candidate.model +
      ") — 100-round Simple benchmark",
    "",
    summary.verified +
      "/100 rounds verified (" +
      summary.reusedPilot +
      " reused pilot + " +
      summary.extensionCompleted +
      " extension). Total net points: **" +
      fmt(points) +
      "**. Mean per round: **" +
      (summary.meanPoints === null
        ? "pending"
        : summary.meanPoints.toFixed(2)) +
      "**.",
    "",
    "Winning hands: " +
      summary.winningHands +
      "/" +
      summary.verified +
      ". Positive-score rounds: " +
      summary.positiveScoreRounds +
      "/" +
      summary.verified +
      ". Missing-suit penalty rounds: " +
      summary.penaltyRounds +
      " (paid " +
      summary.pigPaid +
      "). Timeouts: " +
      summary.timeouts +
      ". Fallbacks: " +
      summary.fallbacks +
      ".",
    "",
    "Confirmed spend: " +
      dollars(summary.pilotConfirmedUsd) +
      " (10 pilot) + " +
      dollars(summary.extensionConfirmedUsd) +
      " (" +
      summary.extensionCompleted +
      " extension + archived retries) = **" +
      dollars(summary.totalConfirmedUsd) +
      "** total. Extension held reservations: " +
      dollars(summary.extensionHeldUsd) +
      " (" +
      summary.extensionUnknownAttempts +
      " unpriced attempts).",
    "",
  ];

  if (lb) {
    const doneKeys = new Set(
      rows.map((r) => r.matchIndex + ":" + r.roundIndex),
    );
    const refSums = {
      ebony: 0,
      joaquin: 0,
      "tog-clear-first": 0,
      "team-two": 0,
      tog: 0,
    };
    for (const r of lb.rounds) {
      if (!doneKeys.has(r.matchIndex + ":" + r.roundIndex)) continue;
      for (const k of Object.keys(refSums)) refSums[k] += r.players[k].netPoints;
    }
    const board = [
      ["Ebony", refSums.ebony],
      ["Joaquin · BaselineAI", refSums.joaquin],
      ["To-G · Clear First", refSums["tog-clear-first"]],
      ["Team LLM · Clear First (" + suite.candidate.model + ")", points],
      ["Team LLM · Clear First (gpt-5.4-nano)", refSums["team-two"]],
      ["To-G · Normal", refSums.tog],
    ].sort((a, b) => b[1] - a[1]);

    lines.push(
      "## Matched comparison on the " + summary.verified + " verified rounds",
      "",
      "| Candidate | Total net points | Mean / round |",
      "| --- | ---: | ---: |",
      ...board.map(
        ([label, pts]) =>
          "| " +
          label +
          " | " +
          fmt(pts) +
          " | " +
          (summary.verified ? (pts / summary.verified).toFixed(2) : "n/a") +
          " |",
      ),
      "",
    );
  }

  lines.push(
    "## Per-deal summary (up to 4 rotations per deal)",
    "",
    "| Deal | Verified | Mini sum | Rotations (r0, r1, r2, r3) |",
    "| ---: | ---: | ---: | --- |",
  );
  for (let m = 0; m < 25; m++) {
    const dealRows = rows.filter((r) => r.matchIndex === m);
    if (!dealRows.length) continue;
    const byRot = [0, 1, 2, 3].map((ri) => {
      const found = dealRows.find((r) => r.roundIndex === ri);
      return found ? fmt(found.score) : "·";
    });
    const dealSum = dealRows.reduce((a, r) => a + r.score, 0);
    lines.push(
      "| " +
        (m + 1) +
        " | " +
        dealRows.length +
        "/4 | " +
        fmt(dealSum) +
        " | " +
        byRot.join(", ") +
        " |",
    );
  }
  if (errors.length) {
    lines.push("", "## Failed cells", "");
    for (const e of errors) lines.push("- " + e.folder + ": " + e.error);
  }
  await writeAtomic(join(out, "report.md"), lines.join("\n") + "\n");
}

/** Play and verify one extension cell inside its own isolated child process. */
async function runSingleCellWorker(payload) {
  const { out, suite, cell, retryFailed } = payload;
  const name = cellName(cell);
  const rounds = join(out, "rounds");
  const dir = join(rounds, name);
  const journalDir = join(out, "journals", name);
  const db = join(journalDir, "fleet.sqlite3");
  const marker = join(out, "attempts", name + ".json");
  await mkdir(journalDir, { recursive: true });
  await mkdir(join(out, "attempts"), { recursive: true });
  await mkdir(rounds, { recursive: true });

  return withLock(journalDir, async () => {
    const lineup = lineupFor(
      "fixed",
      [suite.candidate],
      suite.opponent,
      cell.matchIndex,
      cell.roundIndex,
    );
    const seed = roundSeed(suite, cell.matchIndex);
    if (existsSync(dir)) {
      return verifyCell(dir, suite, cell, lineup, seed, "extension");
    }
    const existingMarker = await optionalJSON(marker);
    if (existingMarker) {
      if (!retryFailed) {
        throw new Error(
          name +
            " previously stopped (" +
            (existingMarker.reason ?? existingMarker.status) +
            "); re-run with --retry-failed to archive its interrupted attempt and retry",
        );
      }
      const archiveTag = Date.now();
      const failedDir = join(out, "failed-attempts", name + "-" + archiveTag);
      await mkdir(failedDir, { recursive: true });
      if (existsSync(marker))
        await rename(marker, join(failedDir, "marker.json"));
      if (existsSync(db)) await rename(db, join(failedDir, "fleet.sqlite3"));
    }
    await writeFile(
      marker,
      JSON.stringify(
        {
          ...cell,
          suiteId: suite.suiteId,
          status: "started",
          startedAt: new Date().toISOString(),
        },
        null,
        2,
      ) + "\n",
      { flag: "wx" },
    );
    try {
      const result = await playRound({
        ...lineup,
        ...cell,
        seed,
        decisionMs: suite.decisionMs,
        suiteId: suite.suiteId,
        python: suite.candidate.command[0],
      });
      verifyRound(
        suite,
        lineup,
        result.archive,
        result.manifest,
        seed,
        cell.matchIndex,
        cell.roundIndex,
      );
      await saveRound(rounds, name, result);
      return verifyCell(dir, suite, cell, lineup, seed, "extension");
    } catch (error) {
      await save(marker, {
        ...(await readJSON(marker)),
        status: "failed",
        reason: error.message,
      });
      throw error;
    }
  });
}

/** Fork a worker process for one cell with its own FLEET_DB and namespace. */
function spawnCell(out, suite, cell, retryFailed) {
  const name = cellName(cell);
  const db = join(out, "journals", name, "fleet.sqlite3");
  const env = {
    ...process.env,
    FLEET_DB: db,
    FLEET_NAMESPACE: suite.suiteId + "/" + name,
    FLEET_SHARE_FRIDAY_BUDGET: "0",
    FLEET_TEAM_FINGERPRINT: suite.candidate.settings.workerRuntime,
    FLEET_BATCH_USD: String(suite.limits.batch),
    FLEET_GAME_USD: String(suite.limits.game),
    FLEET_DECISION_USD: String(suite.limits.decision),
    FLEET_TIMEOUT_MS: String(suite.timeoutMs),
  };
  return new Promise((resolveDone, rejectDone) => {
    const proc = fork(script, ["--worker"], {
      cwd: root,
      env,
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let reply;
    proc.on("message", (msg) => {
      reply = msg;
    });
    proc.once("error", rejectDone);
    proc.once("exit", (code) => {
      if (code === 0 && reply?.row) resolveDone(reply.row);
      else rejectDone(new Error(reply?.error ?? "Worker exited " + code));
    });
    proc.send({ out, suite, cell, retryFailed });
  });
}

if (process.argv.includes("--worker")) {
  process.chdir(root);
  process.once("message", async (payload) => {
    try {
      const row = await runSingleCellWorker(payload);
      process.send({ row });
    } catch (error) {
      process.send({ error: error.message });
      process.exitCode = 1;
    }
  });
} else {
  const { values: v } = parseArgs({
    options: {
      check: { type: "boolean" },
      run: { type: "boolean" },
      out: { type: "string" },
      concurrency: { type: "string", default: "4" },
      budget: { type: "string", default: "15" },
      "retry-failed": { type: "boolean", default: false },
    },
  });
  assert.ok(
    Boolean(v.check) !== Boolean(v.run),
    "Usage: node eval/mini-100.mjs --check|--run [--concurrency 4] [--budget 15] [--retry-failed] [--out DIR]",
  );
  const concurrency = Number(v.concurrency);
  const maxExtBudget = Number(v.budget);
  assert.ok(
    Number.isInteger(concurrency) && concurrency >= 1 && concurrency <= 10,
    "--concurrency must be an integer 1..10",
  );
  assert.ok(
    Number.isFinite(maxExtBudget) && maxExtBudget > 0 && maxExtBudget <= 20,
    "--budget must be in (0, 20]",
  );

  const out = resolve(v.out ?? defaultOut);
  const venv = join(
    root,
    "harness",
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  const python = existsSync(venv) ? venv : "python";
  process.chdir(root);

  const pilot = await loadReusedPilot10();
  const suite = await configuration(python);
  const allCells = schedule100();
  const extCells = allCells.filter((c) => c.source === "extension");
  assert.equal(pilot.rows.length, 10);
  assert.equal(extCells.length, 90);

  const alreadyDone = extCells.filter((c) =>
    existsSync(join(out, "rounds", cellName(c))),
  ).length;
  const interrupted = extCells.filter(
    (c) =>
      !existsSync(join(out, "rounds", cellName(c))) &&
      existsSync(join(out, "attempts", cellName(c) + ".json")),
  ).length;
  const pilotPts = pilot.rows.reduce((a, r) => a + r.score, 0);
  console.log(
    "Re-verified 10 pilot rounds (" +
      suite.candidate.model +
      "): +" +
      pilotPts +
      " pts, confirmed spend " +
      dollars(pilot.pilotConfirmedUsd) +
      ".",
  );
  console.log(
    "Extension schedule: " +
      extCells.length +
      " rounds total (" +
      alreadyDone +
      " completed, " +
      (extCells.length - alreadyDone) +
      " remaining" +
      (interrupted
        ? ", " + interrupted + " interrupted awaiting --retry-failed"
        : "") +
      "). Concurrency: " +
      concurrency +
      ", extension budget cap: $" +
      maxExtBudget.toFixed(2) +
      ", game cap: $" +
      suite.limits.game.toFixed(2) +
      ", timeout: " +
      suite.timeoutMs +
      "ms.",
  );
  console.log("Output: " + out);

  if (v.check) {
    console.log(
      "Local configuration check passed. Use --run to play remaining rounds.",
    );
  } else {
    await mkdir(out, { recursive: true });
    const savedSuite = await optionalJSON(join(out, "suite.json"));
    if (savedSuite)
      assert.deepEqual(
        savedSuite,
        suite,
        "Saved 100-round configuration changed",
      );
    else await save(join(out, "suite.json"), suite);

    const extRows = [];
    const errors = [];
    const queue = [];

    for (const cell of extCells) {
      const dir = join(out, "rounds", cellName(cell));
      if (existsSync(dir)) {
        const lineup = lineupFor(
          "fixed",
          [suite.candidate],
          suite.opponent,
          cell.matchIndex,
          cell.roundIndex,
        );
        const seed = roundSeed(suite, cell.matchIndex);
        extRows.push(
          await verifyCell(dir, suite, cell, lineup, seed, "extension"),
        );
      } else {
        queue.push(cell);
      }
    }

    const inFlight = new Set();
    let publishChain = Promise.resolve();
    const recordProgress = () => {
      publishChain = publishChain.then(() =>
        publishReport(out, pilot, suite, extRows, errors, inFlight),
      );
      return publishChain;
    };
    await recordProgress();

    let stopDispatch = false;
    let nextIdx = 0;

    async function workerLoop() {
      while (!stopDispatch) {
        const idx = nextIdx++;
        if (idx >= queue.length) return;
        const cell = queue[idx];
        const name = cellName(cell);
        const spend = await extensionSpending(out, inFlight);
        // Reserve worst-case headroom for all active workers plus this new cell.
        const projected =
          spend.accountedUsd +
          spend.heldUsd +
          (inFlight.size + 1) * suite.limits.decision;
        if (projected > maxExtBudget) {
          stopDispatch = true;
          errors.push({
            folder: name,
            error:
              "Stopped: extension budget cap $" +
              maxExtBudget.toFixed(2) +
              " reached",
          });
          await recordProgress();
          return;
        }
        inFlight.add(name);
        try {
          const row = await spawnCell(out, suite, cell, v["retry-failed"]);
          inFlight.delete(name);
          extRows.push(row);
          const doneCount = pilot.rows.length + extRows.length;
          const totalPts = pilotPts + extRows.reduce((a, r) => a + r.score, 0);
          const nowSpend = await extensionSpending(out, inFlight);
          console.log(
            "[" +
              doneCount +
              "/100] " +
              row.folder +
              ": " +
              (row.score >= 0 ? "+" : "") +
              row.score +
              " | total " +
              (totalPts >= 0 ? "+" : "") +
              totalPts +
              " (mean " +
              (totalPts / doneCount).toFixed(2) +
              ") | ext spend $" +
              nowSpend.accountedUsd.toFixed(3),
          );
          await recordProgress();
        } catch (error) {
          inFlight.delete(name);
          console.error("[FAIL] " + name + ": " + error.message);
          errors.push({ folder: name, error: error.message });
          await recordProgress();
        }
      }
    }

    await Promise.all(
      Array.from({ length: Math.min(concurrency, queue.length) }, () =>
        workerLoop(),
      ),
    );
    await publishChain;
    console.log(
      "Finished! Verified " +
        (pilot.rows.length + extRows.length) +
        "/100 rounds. Report: " +
        join(out, "report.md"),
    );
    if (errors.length) process.exitCode = 1;
  }
}
