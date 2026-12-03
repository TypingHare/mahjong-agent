/** Ten paid two-worker rounds on the openings used by the local Simple pilot. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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
import { canClearMissingSuit, isClearFirstAttempt } from "./fleet-rules.mjs";
import {
  candidate as fleetCandidate,
  ledger,
  preflight,
  revision,
} from "./fleet-experiment.mjs";
import { writeAtomic } from "./reviewer.mjs";
import { lineupFor, verifyRound } from "./tournament.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
// The previous ten rounds stay under pilot-team-two-simple with their original
// suite and journal. Both versions use the shared Friday provider budget.
const state = join(root, "eval", "runs", "pilot-team-two-simple-clear-first");
export const rotations = Object.freeze([0, 1, 2, 3, 1, 2, 3, 0, 2, 3]);
const save = (file, value) =>
  writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
const digest = (value) => createHash("sha256").update(value).digest("hex");
const dollars = (n) => "$" + n.toFixed(6);

export function pilotLimits(profile) {
  const { batch_budget_usd, game_budget_usd } = profile.settings;
  assert.ok(
    [batch_budget_usd, game_budget_usd, profile.minReservationUsd].every(
      (n) => Number.isFinite(n) && n > 0,
    ),
    "Team preflight must supply positive batch, game and reservation amounts",
  );
  // Fleet reserves integer microdollars per worker. Round caps down and the
  // worker's worst-case request up before reserving both workers atomically.
  const batch = Math.floor(Math.min(batch_budget_usd, 20) * 1e6);
  const game = Math.floor(Math.min(game_budget_usd * 1e6, batch));
  const minimum = Math.ceil(profile.minReservationUsd * 1e6);
  assert.ok(
    2 * minimum <= game,
    "The configured per-game or batch cap cannot fund one two-worker decision",
  );
  const perWorker = Math.min(Math.floor(game / 2), Math.ceil(minimum * 1.1));
  return {
    batch: batch / 1e6,
    game: game / 1e6,
    decision: (2 * perWorker) / 1e6,
  };
}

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
  player.settings.sharedFridayBudget = true;
  const spec = {
    format: "simple-team-pilot-v1",
    ...versions,
    privateSeed: "friday-demo-v3",
    rotations,
    candidate: player,
    opponent: { id: "simple", kind: "simple", revision: versions.runner },
    decisionMs: 60000,
    timeoutMs,
    limits,
    pilotRevision: digest(
      (await readFile(fileURLToPath(import.meta.url), "utf8")).replaceAll(
        "\r\n",
        "\n",
      ),
    ),
  };
  return { ...spec, suiteId: digest(JSON.stringify(spec)) };
}

function costs(db) {
  const { accountedUsd, heldUsd, attempts, unknown } = ledger(db);
  return { accountedUsd, heldUsd, attempts, unknown };
}

function checkRoom(suite, spending) {
  assert.ok(
    spending.accountedUsd + spending.heldUsd + suite.limits.decision <=
      suite.limits.batch + 1e-10,
    "Remaining fleet budget cannot reserve another two-worker decision",
  );
}

async function verifyCell(dir, suite, cell, lineup, seed) {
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
    // A changed label must not let a pre-rule fleet round pass as the new policy.
    // Explicit backups and arena timeouts retain their original attribution.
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
  return {
    ...cell,
    folder: cellName(cell),
    gameId: manifest.gameId,
    seat: lineup.seat,
    dealer: lineup.dealer,
    scores,
    score: seat.score,
    won: Boolean(archive.game.players[lineup.seat].win),
    penalty: archive.game.players[lineup.seat].status === "pig",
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

async function publish(out, suite, rows, db, error = null) {
  const sum = (key) => rows.reduce((n, r) => n + Number(r[key]), 0);
  const spending = costs(db),
    points = sum("score");
  const summary = {
    scheduled: rotations.length,
    verified: rows.length,
    observedNetPoints: points,
    totalNetPoints: rows.length === rotations.length ? points : null,
    meanPoints: rows.length ? points / rows.length : null,
    winningHands: sum("won"),
    positiveScoreRounds: rows.filter((r) => r.score > 0).length,
    penaltyRounds: sum("penalty"),
    timeouts: sum("timeouts"),
    fallbacks: sum("fallbacks"),
    decisions: sum("decisions"),
    receipts: sum("receipts"),
    fixedClearDiscards: sum("fixedClearDiscards"),
    twoProposals: sum("twoProposals"),
    meteredFleetDecisions: sum("meteredFleetDecisions"),
    meteredTeamProposals: sum("meteredTeamProposals"),
    ...spending,
  };
  await save(join(out, "results.json"), {
    mode: "team-two",
    opponents: ["simple", "simple", "simple"],
    suiteId: suite.suiteId,
    summary,
    rounds: rows,
    error,
  });
  const lines = [
    "# Team LLM pilot against three Simple bots",
    "",
    summary.verified +
      "/10 rounds verified. Net points so far: " +
      points +
      ". Mean per verified round: " +
      (summary.meanPoints ?? "pending") +
      ".",
    "",
    "Winning hands: " +
      summary.winningHands +
      ". Missing-suit penalties: " +
      summary.penaltyRounds +
      ". Timeouts: " +
      summary.timeouts +
      ". Fallbacks: " +
      summary.fallbacks +
      ".",
    "",
    "Accepted fleet decisions backed by metered team proposals: " +
      summary.meteredFleetDecisions +
      " of " +
      summary.decisions +
      " total decisions. Missing-suit discards chosen by the rule: " +
      summary.fixedClearDiscards +
      ". Metered proposals: " +
      summary.meteredTeamProposals +
      ".",
    "",
    "Fleet worker usage: " +
      dollars(spending.accountedUsd) +
      " confirmed, " +
      dollars(spending.heldUsd) +
      " reserved for " +
      spending.unknown +
      " unpriced attempts.",
    "",
    "| Deal | Candidate seat | Dealer | Net points |",
    "| ---: | ---: | ---: | ---: |",
    ...rows.map(
      (r) =>
        "| [" +
        (r.matchIndex + 1) +
        "](rounds/" +
        r.folder +
        "/report.md) | " +
        r.seat +
        " | " +
        r.dealer +
        " | " +
        r.score +
        " |",
    ),
  ];
  if (error) lines.push("", "Stopped: " + error);
  await writeAtomic(join(out, "report.md"), lines.join("\n") + "\n");
}

/** Lock and spending journal stay in the same location even when --out changes. */
export async function runPilot(
  suite,
  out,
  controlDir = state,
  play = playRound,
) {
  const db = join(controlDir, "fleet.sqlite3"),
    rounds = join(out, "rounds"),
    attempts = join(controlDir, "attempts");
  return withLock(controlDir, async () => {
    const registration = join(controlDir, "registration.json"),
      recorded = await optionalJSON(registration);
    const config = { out, suiteId: suite.suiteId };
    if (recorded)
      assert.deepEqual(
        recorded,
        config,
        "Resume using the original pilot directory and frozen configuration",
      );
    else {
      assert.ok(
        !existsSync(db) && !existsSync(attempts) && !existsSync(rounds),
        "Existing pilot data needs its original registration",
      );
      await save(registration, config);
    }
    await Promise.all([
      mkdir(rounds, { recursive: true }),
      mkdir(attempts, { recursive: true }),
    ]);
    const saved = await optionalJSON(join(out, "suite.json"));
    if (saved)
      assert.deepEqual(saved, suite, "Saved pilot configuration changed");
    else await save(join(out, "suite.json"), suite);
    Object.assign(process.env, {
      FLEET_DB: db,
      FLEET_SHARE_FRIDAY_BUDGET: "1",
      FLEET_TEAM_FINGERPRINT: suite.candidate.settings.workerRuntime,
      FLEET_BATCH_USD: String(suite.limits.batch),
      FLEET_GAME_USD: String(suite.limits.game),
      FLEET_DECISION_USD: String(suite.limits.decision),
      FLEET_TIMEOUT_MS: String(suite.timeoutMs),
    });
    const rows = [];
    try {
      for (const [matchIndex, roundIndex] of rotations.entries()) {
        const cell = { matchIndex, roundIndex },
          name = cellName(cell),
          dir = join(rounds, name),
          marker = join(attempts, name + ".json");
        const lineup = lineupFor(
          "fixed",
          [suite.candidate],
          suite.opponent,
          matchIndex,
          roundIndex,
        );
        const seed = roundSeed(suite, matchIndex),
          started = await optionalJSON(marker);
        if (existsSync(dir)) {
          assert.ok(
            started?.suiteId === suite.suiteId && existsSync(db),
            "Missing original dispatch marker or spending ledger for " + name,
          );
        } else {
          assert.ok(
            !started,
            name +
              " was already dispatched without a verified archive; inspect its attempt and spending ledger before any retry",
          );
          checkRoom(suite, costs(db));
          await save(marker, {
            ...cell,
            suiteId: suite.suiteId,
            status: "started",
            startedAt: new Date().toISOString(),
          });
          process.env.FLEET_NAMESPACE = suite.suiteId + "/" + name;
          try {
            const result = await play({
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
              matchIndex,
              roundIndex,
            );
            await saveRound(rounds, name, result);
          } catch (error) {
            await save(marker, {
              ...(await readJSON(marker)),
              status: "failed",
              reason: error.message,
            });
            throw error;
          }
        }
        const row = await verifyCell(dir, suite, cell, lineup, seed);
        assert.ok(
          !rows.some((other) => other.gameId === row.gameId),
          "Duplicate pilot game ID",
        );
        rows.push(row);
        console.log("Verified " + rows.length + "/10, net points " + row.score);
        await publish(out, suite, rows, db);
      }
    } catch (error) {
      await publish(out, suite, rows, db, error.message);
      throw error;
    }
  });
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      check: { type: "boolean" },
      run: { type: "boolean" },
      out: { type: "string" },
      python: { type: "string" },
    },
  });
  assert.ok(
    Boolean(v.check) !== Boolean(v.run),
    "Usage: node eval/simple-pilot.mjs --check|--run [--out DIR] [--python PATH]",
  );
  const out = resolve(v.out ?? state),
    venv = join(
      root,
      "harness",
      ".venv",
      process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
    );
  let python = v.python ?? (existsSync(venv) ? venv : "python");
  if (/[\\/]/.test(python)) python = resolve(python);
  if (process.env.MAHJONG_HARNESS_ENV)
    process.env.MAHJONG_HARNESS_ENV = resolve(process.env.MAHJONG_HARNESS_ENV);
  process.chdir(root);
  const suite = await configuration(python);
  console.log(
    "team-two (" +
      suite.candidate.model +
      "), three Simple opponents, ten Friday deals. Two-worker reservation " +
      dollars(suite.limits.decision) +
      ", game cap " +
      dollars(suite.limits.game) +
      ", shared Friday batch cap " +
      dollars(suite.limits.batch) +
      ".",
  );
  if (v.run) return runPilot(suite, out);
  const saved = await optionalJSON(join(state, "registration.json"));
  if (saved)
    assert.deepEqual(
      saved,
      { out, suiteId: suite.suiteId },
      "Pilot registration differs from this directory or configuration",
    );
  else
    assert.ok(
      !existsSync(join(out, "rounds")),
      "Existing pilot data needs its original registration",
    );
  console.log("Local configuration check passed. Use --run to play.");
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
}
