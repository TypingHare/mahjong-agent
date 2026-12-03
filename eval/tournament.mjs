import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  cellName,
  optionalJSON,
  readJSON,
  saveRound,
  validateCandidate,
  withLock,
} from "./benchmark.mjs";
import { evaluateTrial } from "./evaluate.mjs";
import { versionsForReport } from "./replay-versions.mjs";
import { playRound } from "./benchmark-round.mjs";
import {
  installedVersions,
  matchSetup,
  roundSeed,
} from "./benchmark-suite.mjs";
import { seededWall } from "./seeded-wall.mjs";
import { totalChart } from "./tournament-chart.mjs";
import { writeAtomic } from "./reviewer.mjs";

const json = (value) => JSON.stringify(value, null, 2) + "\n";
const save = (file, value) => writeAtomic(file, json(value));
const digest = (value) =>
  createHash("sha256").update(JSON.stringify(value)).digest("hex");

async function playerConfig(ref, versions) {
  const c =
    ref === "simple" || ref === "ebony"
      ? {
          id: ref,
          kind: ref,
          revision:
            ref === "ebony" ? versions.opponentVersion : versions.runner,
        }
      : await readJSON(ref);
  validateCandidate(c);
  assert.ok(
    ["ebony", "simple", "command"].includes(c.kind),
    "Tournament seats require an automated policy",
  );
  if ((c.id === "ebony" || c.id === "simple") && c.id !== c.kind)
    throw Error("Built-in IDs are reserved");
  return c;
}

/** Assign participants to physical seats. Rotating all policies together gives every
 * player every opening hand once per deal and retains the same ordered table. */
export function lineupFor(mode, players, opponent, matchIndex, roundIndex) {
  const { dealer, seat } = matchSetup(matchIndex, roundIndex);
  const participants = Array(4).fill(opponent);
  if (mode === "mixed") {
    assert.equal(players.length, 4);
    players.forEach((p, i) => {
      participants[(seat + i) % 4] = p;
    });
  } else {
    assert.equal(mode, "fixed");
    assert.equal(players.length, 1);
    participants[seat] = players[0];
  }
  return { participants, candidate: players[0], dealer, seat };
}

async function ensureSuite(dir, mode, v, players, versions) {
  const existing = await optionalJSON(join(dir, "suite.json"));
  const opponent =
    mode === "fixed"
      ? v.opponent
        ? await playerConfig(v.opponent, versions)
        : (existing?.opponent ?? (await playerConfig("ebony", versions)))
      : null;
  const matchCount = Number(v.deals ?? existing?.matchCount ?? 25);
  const decisionMs = Number(v["decision-ms"] ?? existing?.decisionMs ?? 60000);
  assert.ok(
    Number.isSafeInteger(matchCount) && matchCount > 0,
    "Positive --deals required",
  );
  assert.ok(
    Number.isSafeInteger(decisionMs) &&
      decisionMs > 0 &&
      decisionMs <= 2147483647,
    "Invalid decision limit",
  );
  // This historical field is part of the suite ID. The report's planned
  // entrant count can grow independently of the frozen deal specification.
  const expectedPlayers = existing?.expectedPlayers ?? 4;
  const spec = {
    format: "mahjong-tournament-1",
    mode,
    ...versionsForReport(versions, existing, v["report-only"]),
    decisionMs,
    expectedPlayers,
    matchCount,
    roundsPerMatch: 4,
    privateSeed:
      v.seed ?? existing?.privateSeed ?? randomBytes(32).toString("hex"),
    opponent,
    mixedPlayers: mode === "mixed" ? players : null,
  };
  const suite = { ...spec, suiteId: digest(spec) };
  if (existing)
    assert.deepEqual(
      existing,
      suite,
      "Experiment settings, lineup or pinned sources changed. Use a fresh output directory.",
    );
  else await save(join(dir, "suite.json"), suite);
  return suite;
}

export function verifyRound(
  suite,
  spec,
  archive,
  manifest,
  seed,
  matchIndex,
  roundIndex,
) {
  const players = spec.participants.map(({ id, revision }, seat) => ({
    seat,
    id,
    revision,
  }));
  assert.deepEqual(
    manifest.participants,
    players,
    "Wrong policies or seat order",
  );
  assert.equal(manifest.suiteId, suite.suiteId);
  assert.equal(manifest.matchIndex, matchIndex);
  assert.equal(manifest.roundIndex, roundIndex);
  assert.equal(manifest.rulesVersion, suite.rulesVersion);
  assert.equal(manifest.candidateId, spec.candidate.id);
  assert.equal(manifest.revision, spec.candidate.revision);
  assert.deepEqual(manifest.settings, spec.candidate.settings ?? {});
  assert.equal(manifest.model, spec.candidate.model ?? null);
  assert.equal(
    manifest.promptRevision,
    spec.candidate.promptRevision ?? "none",
  );
  assert.equal(manifest.candidate.seat, spec.seat);
  assert.equal(manifest.seed, seed);
  assert.equal(manifest.limits.decisionMs, suite.decisionMs);
  assert.equal(archive.game.dealer, spec.dealer);
  assert.equal(manifest.dealer, spec.dealer);
  assert.ok(archive.game.openings?.length);
  for (const [i, opening] of archive.game.openings.entries())
    assert.deepEqual(
      opening.wall,
      seededWall(seed, i),
      "Different opening wall",
    );
}

async function register(dir, player) {
  const target = join(dir, "candidates", player.id);
  await mkdir(target, { recursive: true });
  const file = join(target, "candidate.json");
  const previous = await optionalJSON(file);
  if (previous)
    assert.deepEqual(
      previous,
      player,
      "Different configuration under candidate ID " + player.id,
    );
  else await save(file, player);
}

function cells(suite, ids) {
  const keys = suite.mode === "fixed" ? ids : [null];
  return keys.flatMap((id) =>
    Array.from({ length: suite.matchCount * 4 }, (_, n) => ({
      id,
      matchIndex: Math.floor(n / 4),
      roundIndex: n % 4,
    })),
  );
}

function cellLocation(cell) {
  const parent = cell.id ? "candidates/" + cell.id : "table";
  return { parent, path: parent + "/" + cellName(cell) };
}

/** Count each seat's terminal status once, even if it pays zero or several opponents. */
export function pigSettlement(game) {
  return {
    pigRounds: game.players.map((player) => Number(player.status === "pig")),
    pigPaid: game.players.map((player) =>
      game.ledger.reduce(
        (sum, transfer) =>
          transfer.type === "pig" && transfer.from === player.name
            ? sum + transfer.amount
            : sum,
        0,
      ),
    ),
  };
}

/** Publish a result only after validating the conditions and replaying settlement.
 * Replay disk artifacts on every resume, including the cells present before this run. */
async function inspectCell(dir, suite, registered, cell, play, options) {
  const { id, matchIndex, roundIndex } = cell;
  const { parent, path } = cellLocation(cell);
  const base = join(dir, path);
  const named = id ? [registered.get(id)] : suite.mixedPlayers;
  const spec = lineupFor(
    suite.mode,
    named,
    suite.opponent,
    matchIndex,
    roundIndex,
  );
  const seed = roundSeed(suite, matchIndex);
  let manifest = await optionalJSON(join(base, "manifest.json"));
  let archive, report;
  if (manifest) {
    archive = await readJSON(join(base, "archive.json"));
    verifyRound(suite, spec, archive, manifest, seed, matchIndex, roundIndex);
    report = await evaluateTrial({
      archive,
      manifest,
      trace: await readJSON(join(base, "trace.json")),
    });
  } else {
    const failFile = base + ".failure.json";
    const previousFailure = await optionalJSON(failFile);
    if (!play || (previousFailure && !options.retryFailed))
      return previousFailure ? { ...cell, error: previousFailure.error } : null;
    await mkdir(join(dir, parent), { recursive: true });
    let result;
    try {
      result = await playRound({
        ...spec,
        seed,
        python: options.python,
        decisionMs: suite.decisionMs,
        matchIndex,
        roundIndex,
        suiteId: suite.suiteId,
      });
    } catch (error) {
      if (!["CANDIDATE_FAILURE", "OPPONENT_FAILURE"].includes(error.code))
        throw error;
      await save(failFile, {
        ...cell,
        error: error.message,
        attempts: (previousFailure?.attempts ?? 0) + 1,
      });
      return { ...cell, error: error.message };
    }
    ({ manifest, archive, report } = result);
    verifyRound(suite, spec, archive, manifest, seed, matchIndex, roundIndex);
    await saveRound(join(dir, parent), cellName(cell), result);
  }
  assert.ok(
    report.ledgerVerified && report.replay.verified,
    report.replay.error ?? "Score reconciliation failed",
  );
  const scores = report.seats.map((row) => row.score);
  assert.equal(
    scores.reduce((a, b) => a + b, 0),
    0,
    "v3 score sum differs from zero",
  );
  return {
    ...cell,
    path,
    gameId: archive.game.id,
    dealer: spec.dealer,
    seat: spec.seat,
    playerIds: spec.participants.map((p) => p.id),
    scores,
    ...pigSettlement(archive.game),
    timeouts: spec.participants.map(
      (_, s) =>
        archive.game.decisions.filter(
          (d) => d.seat === s && d.origin === "timeout",
        ).length,
    ),
  };
}

export function summarize(
  suite,
  players,
  outcomes,
  plannedPlayers = suite.expectedPlayers,
) {
  const rounds = outcomes.filter((r) => r?.scores);
  assert.equal(
    new Set(rounds.map((r) => r.gameId)).size,
    rounds.length,
    "Duplicate game ID",
  );
  const failures = outcomes.filter((r) => r?.error);
  const scheduled = suite.matchCount * 4;
  const rows = players.map(({ id, label }) => {
    let verified = 0,
      sum = 0,
      dealerRounds = 0,
      timeouts = 0,
      pigRounds = 0,
      pigPaid = 0;
    for (const r of rounds) {
      if (suite.mode === "fixed" && r.id !== id) continue;
      const seat = suite.mode === "fixed" ? r.seat : r.playerIds.indexOf(id);
      assert.ok(seat >= 0);
      verified++;
      sum += r.scores[seat];
      timeouts += r.timeouts[seat];
      pigRounds += r.pigRounds[seat];
      pigPaid += r.pigPaid[seat];
      dealerRounds += Number(seat === r.dealer);
    }
    return {
      id,
      label: label || id,
      verified,
      scheduled,
      observedSum: sum,
      totalScore: verified === scheduled ? sum : null,
      meanScore: verified ? sum / verified : null,
      dealerRounds,
      timeouts,
      pigRounds,
      pigPaid,
    };
  });
  rows.sort(
    (a, b) =>
      (b.totalScore ?? -Infinity) - (a.totalScore ?? -Infinity) ||
      a.id.localeCompare(b.id),
  );
  return {
    suiteId: suite.suiteId,
    mode: suite.mode,
    baseline: suite.opponent?.id ?? null,
    dealCount: suite.matchCount,
    roundsPerPlayer: scheduled,
    expectedPlayers: Math.max(
      suite.expectedPlayers,
      plannedPlayers,
      players.length,
    ),
    players: rows,
    rounds,
    failures,
  };
}

function markdown(result) {
  const cell = (s) =>
    String(s)
      .replaceAll("|", "\\|")
      .replace(/[\r\n]/g, " ");
  const lines = [
    "# " +
      (result.mode === "fixed"
        ? "Fixed-opponent benchmark"
        : "Four-player table"),
    "",
    result.dealCount +
      " deals × 4 rotations. " +
      (result.baseline
        ? "Three " + cell(result.baseline) + " opponents per round."
        : "All four policies play each round."),
    "",
    "Entrants: " +
      result.players.length +
      "/" +
      result.expectedPlayers +
      " planned.",
    "",
    "![Total net points](totals.svg)",
    "",
    "| Policy | Verified / planned | Total net points | Mean per verified round | As dealer | Timeouts | Missing-suit penalty rounds | Penalty points paid |",
    "|---|---:|---:|---:|---:|---:|---:|---:|",
    ...result.players.map(
      (p) =>
        "| " +
        [
          cell(p.label),
          p.verified + "/" + p.scheduled,
          p.totalScore ?? "Incomplete",
          p.meanScore?.toFixed(2) ?? "—",
          p.dealerRounds,
          p.timeouts,
          p.pigRounds,
          p.pigPaid,
        ].join(" | ") +
        " |",
    ),
    "",
    "A player incurs a missing-suit penalty if the wall runs out before they win and they still hold tiles of their declared missing suit. Each such round counts once. Penalty points paid include the player's payments to every eligible opponent across verified rounds.",
  ];
  if (result.failures.length)
    lines.push(
      "",
      "## Failed rounds",
      "",
      ...result.failures.map(
        (r) =>
          "- " +
          cell(r.id ?? "table") +
          ", deal " +
          (r.matchIndex + 1) +
          ", rotation " +
          r.roundIndex +
          " — " +
          cell(r.error),
      ),
    );
  return lines.join("\n") + "\n";
}

async function parallelMap(items, jobs, fn, logInspected = true) {
  const results = Array(items.length);
  let next = 0,
    finished = 0,
    failure;
  async function worker() {
    while (!failure && next < items.length) {
      const i = next++;
      try {
        results[i] = await fn(items[i]);
        if (++finished % 20 === 0 && logInspected)
          console.log(
            finished + "/" + items.length + " scheduled cells inspected",
          );
      } catch (err) {
        failure = err;
      }
    }
  }
  await Promise.all(
    Array.from({ length: Math.min(items.length, jobs) }, worker),
  );
  if (failure) throw failure;
  return results;
}

export async function runTournament(mode, v) {
  // Allow the demo to refresh an existing report from the saved configurations alone.
  if (mode === "report") {
    const dir = resolve(v.out);
    const saved = await readJSON(join(dir, "suite.json"));
    assert.ok(
      saved.format === "mahjong-tournament-1" &&
        ["mixed", "fixed"].includes(saved.mode),
      "Output must be an existing tournament",
    );
    const ids =
      saved.mode === "mixed"
        ? saved.mixedPlayers.map((p) => p.id)
        : (await readdir(join(dir, "candidates"), { withFileTypes: true }))
            .filter((d) => d.isDirectory())
            .map((d) => d.name);
    return runTournament(saved.mode, {
      ...v,
      "report-only": true,
      player: ids.map((id) => join(dir, "candidates", id, "candidate.json")),
    });
  }
  assert.ok(
    mode === "fixed" || mode === "mixed",
    "Choose fixed or mixed tournament",
  );
  const dir = resolve(v.out);
  const jobs = Number(v.jobs ?? 1);
  assert.ok(
    Number.isSafeInteger(jobs) && jobs > 0 && jobs <= 32,
    "--jobs must be 1–32",
  );
  let plannedPlayers;
  if (v["expected-players"] !== undefined) {
    plannedPlayers = Number(v["expected-players"]);
    assert.ok(
      Number.isSafeInteger(plannedPlayers) &&
        plannedPlayers > 0 &&
        (mode !== "mixed" || plannedPlayers === 4),
      "Invalid --expected-players",
    );
  }
  const versions = await installedVersions();
  const requested = await Promise.all(
    (v.player ?? []).map((ref) => playerConfig(ref, versions)),
  );
  assert.equal(
    new Set(requested.map((p) => p.id)).size,
    requested.length,
    "Duplicate player ID",
  );
  if (mode === "mixed") {
    assert.ok(!v.opponent, "Mixed mode accepts four players");
    assert.equal(
      requested.length,
      4,
      "Mixed mode requires four distinct players",
    );
  } else assert.ok(requested.length, "Supply at least one --player");
  return withLock(dir, async () => {
    const suite = await ensureSuite(dir, mode, v, requested, versions);
    if (mode === "fixed" && plannedPlayers === undefined) {
      const lastReport = await optionalJSON(join(dir, "results.json"));
      if (
        lastReport?.suiteId === suite.suiteId &&
        Number.isSafeInteger(lastReport.expectedPlayers) &&
        lastReport.expectedPlayers > 0
      )
        plannedPlayers = lastReport.expectedPlayers;
    }
    const all = new Map();
    for (const p of requested) await register(dir, p);
    for (const d of await readdir(join(dir, "candidates"), {
      withFileTypes: true,
    })) {
      if (!d.isDirectory()) continue;
      const p = validateCandidate(
        await readJSON(join(dir, "candidates", d.name, "candidate.json")),
      );
      assert.equal(p.id, d.name);
      all.set(p.id, p);
    }
    const requestedIds = new Set(requested.map((p) => p.id));
    let halted = false;
    const outcomes = await parallelMap(
      cells(suite, [...all.keys()]),
      jobs,
      async (cell) => {
        const requestedCell =
          (!cell.id || requestedIds.has(cell.id)) &&
          (!v.includeCell || v.includeCell(cell));
        const play = !halted && !v["report-only"] && requestedCell;
        const outcome = await inspectCell(dir, suite, all, cell, play, {
          python: v.python ?? "python",
          retryFailed: !!v["retry-failed"],
        });
        // Preserve partial reports, but stop launching paid jobs after a failure.
        if (play && v.onCellResult) v.onCellResult(cell, outcome);
        if (play && outcome?.error && v["stop-on-failure"]) {
          const policy = v["stop-on-failure"];
          if (typeof policy !== "function" || policy(outcome)) halted = true;
        }
        return outcome;
      },
      !v.onCellResult && !v.quiet,
    );
    const result = summarize(
      suite,
      [...all.values()],
      outcomes,
      plannedPlayers,
    );
    await writeAtomic(join(dir, "totals.svg"), totalChart(result));
    await save(join(dir, "results.json"), result);
    await writeAtomic(join(dir, "results.md"), markdown(result));
    return result;
  });
}

async function main() {
  const [mode, ...args] = process.argv.slice(2);
  const { values: v } = parseArgs({
    args,
    options: {
      out: { type: "string" },
      opponent: { type: "string" },
      player: { type: "string", multiple: true },
      python: { type: "string" },
      deals: { type: "string" },
      seed: { type: "string" },
      jobs: { type: "string" },
      "decision-ms": { type: "string" },
      "expected-players": { type: "string" },
      "report-only": { type: "boolean" },
      "retry-failed": { type: "boolean" },
      "stop-on-failure": { type: "boolean" },
    },
  });
  assert.ok(
    v.out,
    "Usage: node eval/tournament.mjs fixed|mixed --out DIR --player ebony --player FILE [...] or report --out DIR",
  );
  const r = await runTournament(mode, v);
  console.log(join(resolve(v.out), "results.md"));
  if (r.failures.length) process.exitCode = 1;
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((err) => {
    console.error(err.message);
    process.exitCode = 1;
  });
