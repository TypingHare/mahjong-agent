/** Extend the frozen ten-hand team pilot to all 25 Friday deals and four rotations. */
import assert from "node:assert/strict";
import { fork, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { act, deal } from "../game/lib/engine.js";
import { playerView } from "../game/lib/player-view.js";
import { moveOf } from "./archive.mjs";
import { cellName, optionalJSON, readJSON, withLock } from "./benchmark.mjs";
import { playRound } from "./benchmark-round.mjs";
import { simpleMove } from "./benchmark-seat.mjs";
import { roundSeed } from "./benchmark-suite.mjs";
import { evaluateTrial, markdown, saveReports } from "./evaluate.mjs";
import { canClearMissingSuit, isClearFirstAttempt } from "./fleet-rules.mjs";
import { writeAtomic } from "./reviewer.mjs";
import { seededWall } from "./seeded-wall.mjs";
import { lineupFor, verifyRound } from "./tournament.mjs";

const script = fileURLToPath(import.meta.url),
  root = fileURLToPath(new URL("../", import.meta.url));
const runs = join(root, "eval", "runs"),
  pilot = join(runs, "pilot-team-two-simple-clear-first");
const output = join(runs, "team-two-simple-clear-first-100");
const provider = join(runs, "friday-demo", "paid-budget.sqlite");
const suiteId =
  "109e50e4eeca4f0b51789122e0c04bad4b87edba28400e626431fe0729508a73";
const json = (v) => JSON.stringify(v, null, 2) + "\n";
const hash = (v) =>
  createHash("sha256").update(JSON.stringify(v)).digest("hex");
const save = (file, data) => writeAtomic(file, json(data));

export function extensionSchedule(suite) {
  return Array.from({ length: 100 }, (_, i) => {
    const matchIndex = Math.floor(i / 4),
      roundIndex = i % 4;
    return {
      matchIndex,
      roundIndex,
      source:
        suite.rotations[matchIndex] === roundIndex ? "pilot" : "extension",
    };
  });
}

function paths(cell) {
  const name = cellName(cell),
    reused = cell.source === "pilot";
  const base = reused ? pilot : output,
    journal = reused ? pilot : join(output, "journals", name);
  return {
    name,
    journal,
    db: join(journal, "fleet.sqlite3"),
    dir: join(base, "rounds", name),
    marker: join(base, "attempts", name + ".json"),
  };
}

async function frozen() {
  const suite = await readJSON(join(pilot, "suite.json"));
  const { suiteId: id, ...spec } = suite;
  assert.equal(id, suiteId);
  assert.equal(hash(spec), id);
  const registered = await readJSON(join(pilot, "registration.json"));
  assert.equal(registered.suiteId, id);
  assert.equal(resolve(registered.out), resolve(pilot));
  const friday = await readJSON(
    join(runs, "friday-demo", "fixed", "suite.json"),
  );
  assert.equal(suite.privateSeed, friday.privateSeed);
  assert.equal(friday.matchCount, 25);
  assert.equal(friday.roundsPerMatch, 4);
  assert.equal(suite.opponent.kind, "simple");
  assert.equal(suite.limits.batch, 20);
  assert.equal(suite.limits.game, 1);
  return suite;
}

function preflight(suite) {
  const r = spawnSync(
    process.execPath,
    [
      join(root, "eval", "simple-pilot.mjs"),
      "--check",
      "--out",
      pilot,
      "--python",
      suite.candidate.command[0],
    ],
    { cwd: root, env: process.env, encoding: "utf8", windowsHide: true },
  );
  if (r.error) throw r.error;
  assert.equal(
    r.status,
    0,
    r.stderr.trim() || "Original pilot configuration changed",
  );
}

function sharedBudget(suite) {
  const conn = new DatabaseSync(provider, { readOnly: true });
  try {
    const profile = conn
      .prepare("SELECT cap,fingerprint FROM policy WHERE id=1")
      .get();
    assert.equal(profile?.cap, 20e9);
    assert.equal(profile.fingerprint, suite.candidate.settings.workerRuntime);
    const row = conn
      .prepare(
        "SELECT COALESCE(SUM(charged),0) paid,COALESCE(SUM(CASE WHEN charged IS NULL THEN held ELSE 0 END),0) reserved FROM requests",
      )
      .get();
    return {
      capUsd: profile.cap / 1e9,
      accountedUsd: row.paid / 1e9,
      heldUsd: row.reserved / 1e9,
      availableUsd: (profile.cap - row.paid - row.reserved) / 1e9,
    };
  } finally {
    conn.close();
  }
}

function envFor(suite, cell) {
  return {
    ...process.env,
    FLEET_DB: paths(cell).db,
    FLEET_NAMESPACE: suite.suiteId + "/" + cellName(cell),
    FLEET_SHARE_FRIDAY_BUDGET: "1",
    FLEET_TEAM_FINGERPRINT: suite.candidate.settings.workerRuntime,
    FLEET_BATCH_USD: String(suite.limits.batch),
    FLEET_GAME_USD: String(suite.limits.game),
    FLEET_DECISION_USD: String(suite.limits.decision),
    FLEET_TIMEOUT_MS: String(suite.timeoutMs),
  };
}

async function verifyCell(suite, cell, staging) {
  const { dir: published, db, marker, name } = paths(cell);
  const dir = staging ?? published;
  const [archive, manifest, trace, started] = await Promise.all(
    [
      join(dir, "archive.json"),
      join(dir, "manifest.json"),
      join(dir, "trace.json"),
      marker,
    ].map(readJSON),
  );
  assert.equal(started.suiteId, suite.suiteId);
  assert.equal(started.matchIndex, cell.matchIndex);
  assert.equal(started.roundIndex, cell.roundIndex);
  const lineup = lineupFor(
    "fixed",
    [suite.candidate],
    suite.opponent,
    cell.matchIndex,
    cell.roundIndex,
  );
  const seed = roundSeed(suite, cell.matchIndex);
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
    report.replay.error ?? "Unverified settlement",
  );
  const { seat, dealer } = lineup,
    scores = report.seats.map((s) => s.score);
  const game = deal(archive.record.players, dealer, (i) => seededWall(seed, i));
  game.id = manifest.gameId;
  const stagedAttempts = staging
    ? await verifyStagedOutputs(staging, report, archive, trace)
    : null;
  for (const [index, d] of archive.game.decisions.entries()) {
    const attempt = stagedAttempts?.[index];
    if (attempt?.status === "accepted")
      assert.deepEqual(
        moveOf(attempt.controller.move, game.phase),
        moveOf(d, game.phase),
      );
    if (d.seat !== seat)
      assert.deepEqual(
        moveOf(d, game.phase),
        moveOf(simpleMove(playerView(game, d.seat), d.seat), game.phase),
        "Opponent differs from Simple",
      );
    act(game, d.seat, d);
  }
  const entries = new Map(
    trace.filter((t) => t.status === "accepted").map((t) => [t.key, t]),
  );
  let receipts = 0,
    fixedClearDiscards = 0,
    meteredFleetDecisions = 0,
    meteredTeamProposals = 0,
    twoProposals = 0,
    fallbacks = 0;
  const journal = new DatabaseSync(db, { readOnly: true });
  try {
    const get = journal.prepare(
      "SELECT j.*,s.namespace,s.mode FROM jobs j JOIN scope_info s USING(scope) WHERE j.id=?",
    );
    for (const d of report.decisions) {
      if (d.origin === "server timeout") continue;
      const t = entries.get(d.key),
        stored = archive.game.decisions[d.index - 1];
      assert.ok(
        t &&
          t.actionId &&
          d.acceptedAttemptId === t.attemptId &&
          stored.actionId === t.actionId,
        "Missing accepted trace",
      );
      const j = get.get(t.actionId);
      assert.ok(
        j &&
          j.state === "accepted" &&
          j.hand === game.id &&
          j.seat === seat &&
          j.mode === "team-two" &&
          j.namespace === suite.suiteId + "/" + name,
        "Missing original team receipt",
      );
      const receipt = {
        actionId: t.actionId,
        gameId: game.id,
        key: d.key,
        seat,
        status: "accepted",
      };
      assert.deepEqual(t.receipt, receipt);
      assert.deepEqual(JSON.parse(j.receipt), receipt);
      const result = JSON.parse(j.result);
      assert.deepEqual(result.move, t.controller.move);
      assert.deepEqual(result.workers, t.workers);
      assert.deepEqual(result.controller, t.controller);
      assert.equal(result.fallback, t.fallback);
      assert.equal(Boolean(t.human || t.simulatedInput), false);
      receipts++;
      if (t.fallback) {
        fallbacks++;
        continue;
      }
      if (!d.forced && canClearMissingSuit(d.situation.view, seat))
        assert.equal(t.controller.source, "fixed", "Missing clearing rule");
      if (t.controller.source === "fixed") {
        assert.ok(isClearFirstAttempt(d.situation.view, seat, t));
        fixedClearDiscards++;
        continue;
      }
      if (t.controller.source === "gate") {
        assert.ok(d.forced);
        continue;
      }
      assert.equal(t.controller.source, "fleet");
      const valid = t.workers.filter(
        (w) =>
          w.kind === "team" &&
          w.status === "valid" &&
          w.usage?.inputTokens > 0 &&
          w.usage?.costUsd > 0,
      );
      assert.ok(valid.length, "Missing metered team proposal");
      meteredFleetDecisions++;
      meteredTeamProposals += valid.length;
      twoProposals += Number(valid.length === 2);
    }
  } finally {
    journal.close();
  }
  assert.ok(meteredFleetDecisions > 0, "Round had no paid team decisions");
  const own = archive.game.players[seat];
  const pigPaid = archive.game.ledger
    .filter((l) => l.type === "pig" && l.from === own.name)
    .reduce((sum, l) => sum + l.amount, 0);
  return {
    ...cell,
    folder: name,
    path: relative(output, published).replaceAll("\\", "/"),
    gameId: game.id,
    seat,
    dealer,
    scores,
    score: scores[seat],
    won: Boolean(own.win),
    penalty: own.status === "pig",
    pigPaid,
    decisions: report.decisions.length,
    receipts,
    fixedClearDiscards,
    meteredFleetDecisions,
    meteredTeamProposals,
    twoProposals,
    timeouts: report.harness.timeouts,
    fallbacks,
  };
}

export async function verifyStagedOutputs(dir, report, archive, trace) {
  const [savedReport, savedMarkdown, table] = await Promise.all([
    readJSON(join(dir, "report.json")),
    readFile(join(dir, "report.md"), "utf8"),
    readJSON(join(dir, "table-trace.json")),
  ]);
  assert.deepEqual(
    savedReport,
    JSON.parse(JSON.stringify(report)),
    "Staged report differs from replay",
  );
  assert.equal(
    savedMarkdown,
    markdown(report),
    "Staged Markdown differs from replay",
  );
  const seat = report.manifest.candidate.seat;
  assert.deepEqual(
    table.filter((attempt) => attempt.seat === seat),
    trace,
    "Staged seat traces disagree",
  );
  const decisions = archive.game.decisions;
  const terminal = [];
  for (const attempt of table) {
    const decision = decisions[terminal.length];
    assert.ok(decision, "Unexpected staged table attempt");
    assert.equal(attempt.gameId, archive.game.id);
    assert.equal(attempt.key, decision.key);
    assert.equal(attempt.seat, decision.seat);
    if (attempt.status === "rejected") continue;
    assert.equal(
      attempt.status,
      decision.origin === "timeout" ? "timeout" : "accepted",
    );
    if (attempt.status === "accepted") {
      assert.equal(attempt.attemptId, decision.attemptId);
      assert.equal(attempt.actionId, decision.actionId);
    }
    terminal.push(attempt);
  }
  assert.equal(
    terminal.length,
    decisions.length,
    "Incomplete staged table trace",
  );
  return terminal;
}

// New entries identify their cell before the first file is written. Older
// anonymous staging directories can only be attributed using their manifest.
async function stagedDirectory(rounds, cell, stamped) {
  const name = cellName(cell);
  const matches = [];
  for (const entry of await readdir(rounds, { withFileTypes: true })) {
    const src = join(rounds, entry.name);
    if (entry.name === ".partial-" + name) {
      assert.ok(entry.isDirectory(), "Invalid staged cell directory");
      matches.push(src);
    } else if (/^\.partial-[A-Za-z0-9]{6}$/.test(entry.name)) {
      if (!entry.isDirectory())
        throw Error("Invalid anonymous staging directory");
      let manifest;
      try {
        manifest = await readJSON(join(src, "manifest.json"));
        assert.ok(
          Number.isInteger(manifest.matchIndex) &&
            Number.isInteger(manifest.roundIndex),
        );
      } catch (error) {
        // A concurrent worker may have finished renaming its own legacy entry.
        if (error.code === "ENOENT" && !existsSync(src)) continue;
        if (stamped)
          throw Error("Cannot attribute staged archive " + entry.name, {
            cause: error,
          });
        continue;
      }
      if (
        manifest.matchIndex === cell.matchIndex &&
        manifest.roundIndex === cell.roundIndex
      )
        matches.push(src);
    }
  }
  assert.ok(matches.length <= 1, "Multiple staged archives claim " + name);
  return matches[0];
}

export async function promoteStagedRound({
  rounds,
  cell,
  stamped,
  verify,
  renameDirectory = rename,
  wait = delay,
}) {
  const name = cellName(cell);
  const dest = join(rounds, name);
  try {
    const src = await stagedDirectory(rounds, cell, stamped);
    if (!src) return existsSync(dest) ? await verify(dest) : null;
    let row;
    try {
      row = await verify(src);
    } catch (error) {
      if (error.code === "ENOENT" && !existsSync(src) && existsSync(dest))
        return await verify(dest);
      throw error;
    }
    async function verifyPublished() {
      const published = await verify(dest);
      assert.deepEqual(
        published,
        row,
        "Published archive differs from staged round",
      );
      return published;
    }
    // Windows scanners can hold a directory handle after all file writes have
    // closed. Retrying the one rename leaves both ledger and clients untouched.
    const backoff = [75, 150, 300, 600, 1200, 2400];
    for (let tries = 0; ; tries++) {
      if (existsSync(dest)) return await verifyPublished();
      try {
        await renameDirectory(src, dest);
        return row;
      } catch (error) {
        if (existsSync(dest)) return await verifyPublished();
        if (
          !["EBUSY", "EPERM", "EACCES"].includes(error.code) ||
          tries >= backoff.length
        )
          throw error;
        await wait(backoff[tries]);
      }
    }
  } catch (cause) {
    throw Object.assign(
      Error("Archive publication blocked for " + name + ": " + cause.message, {
        cause,
      }),
      { code: "EXTENSION_RECOVERY_BLOCKED" },
    );
  }
}

export async function stageExtensionRound(rounds, name, result) {
  const dir = join(rounds, ".partial-" + name);
  await mkdir(dir);
  await Promise.all([
    ...["archive", "manifest", "trace"].map((field) =>
      writeFile(join(dir, field + ".json"), json(result[field]), {
        flag: "wx",
      }),
    ),
    writeFile(join(dir, "table-trace.json"), json(result.tableTrace), {
      flag: "wx",
    }),
    saveReports(dir, result.report),
  ]);
  return dir;
}

async function cellWorker(cell) {
  const suite = await frozen();
  assert.deepEqual(
    extensionSchedule(suite).find(
      (c) =>
        c.matchIndex === cell.matchIndex && c.roundIndex === cell.roundIndex,
    ),
    cell,
  );
  assert.equal(cell.source, "extension", "Cannot dispatch a reused pilot cell");
  const p = paths(cell);
  assert.equal(process.env.FLEET_DB, p.db);
  assert.equal(process.env.FLEET_NAMESPACE, suiteId + "/" + p.name);
  return withLock(p.journal, async () => {
    if (existsSync(p.dir)) return verifyCell(suite, cell);
    const marker = await optionalJSON(p.marker);
    const rounds = dirname(p.dir);
    const promote = (stamped) =>
      promoteStagedRound({
        rounds,
        cell,
        stamped,
        verify: (dir) => verifyCell(suite, cell, dir),
      });
    const archived = await promote(Boolean(marker));
    if (archived) return archived;
    if (!marker) {
      assert.ok(!existsSync(p.db), "An unstamped fleet journal already exists");
      assert.ok(
        sharedBudget(suite).availableUsd >= suite.limits.decision,
        "Remaining shared budget cannot cover a two-worker decision",
      );
      await writeFile(
        p.marker,
        json({
          ...cell,
          suiteId,
          status: "started",
          startedAt: new Date().toISOString(),
        }),
        { flag: "wx" },
      );
    } else {
      assert.equal(marker.suiteId, suiteId);
      assert.equal(marker.matchIndex, cell.matchIndex);
      assert.equal(marker.roundIndex, cell.roundIndex);
      assert.ok(
        existsSync(p.db),
        "Interrupted cell has no recoverable journal",
      );
    }
    const lineup = lineupFor(
      "fixed",
      [suite.candidate],
      suite.opponent,
      cell.matchIndex,
      cell.roundIndex,
    );
    const seed = roundSeed(suite, cell.matchIndex),
      python = suite.candidate.command[0];
    async function recover() {
      const { recoverExtensionRound } = await import(
        "./extension-recovery.mjs"
      );
      return recoverExtensionRound({
        suite,
        cell,
        db: p.db,
        marker: await readJSON(p.marker),
        python,
      });
    }
    try {
      let result;
      if (marker) result = await recover();
      else {
        try {
          result = await playRound({
            ...lineup,
            seed,
            decisionMs: suite.decisionMs,
            python,
            ...cell,
            suiteId,
          });
        } catch (error) {
          if (error.code !== "CANDIDATE_FAILURE") throw error;
          await save(p.marker, {
            ...(await readJSON(p.marker)),
            status: "failed",
            reason: error.message,
          });
          result = await recover();
        }
      }
      verifyRound(
        suite,
        lineup,
        result.archive,
        result.manifest,
        seed,
        cell.matchIndex,
        cell.roundIndex,
      );
      await stageExtensionRound(rounds, p.name, result);
      const published = await promote(true);
      assert.ok(published, "Completed staging directory disappeared");
      return published;
    } catch (error) {
      await save(p.marker, {
        ...(await readJSON(p.marker)),
        status: "failed",
        reason: error.message,
      });
      throw error;
    }
  });
}

function launch(suite, cell) {
  return new Promise((done, fail) => {
    const proc = fork(script, ["--worker"], {
      cwd: root,
      env: envFor(suite, cell),
      windowsHide: true,
      stdio: ["ignore", "inherit", "inherit", "ipc"],
    });
    let response;
    proc.on("message", (message) => {
      response = message;
    });
    proc.once("error", fail);
    proc.once("exit", (code) => {
      if (code === 0 && response?.row) done(response.row);
      else
        fail(
          Object.assign(
            Error(response?.error ?? "Cell process exited " + code),
            { code: response?.code },
          ),
        );
    });
    proc.send(cell);
  });
}

export function summarizeExtension(rows) {
  assert.equal(
    new Set(rows.map((r) => r.gameId)).size,
    rows.length,
    "Duplicate original game",
  );
  assert.equal(
    new Set(rows.map((r) => r.folder)).size,
    rows.length,
    "Duplicate schedule position",
  );
  const sum = (k) => rows.reduce((n, r) => n + Number(r[k]), 0),
    observed = sum("score");
  return {
    scheduled: 100,
    verified: rows.length,
    reused: rows.filter((r) => r.source === "pilot").length,
    newRounds: rows.filter((r) => r.source === "extension").length,
    observedNetPoints: observed,
    totalNetPoints: rows.length === 100 ? observed : null,
    meanPoints: rows.length ? observed / rows.length : null,
    winningHands: sum("won"),
    positiveScoreRounds: rows.filter((r) => r.score > 0).length,
    penaltyRounds: sum("penalty"),
    pigPaid: sum("pigPaid"),
    ...Object.fromEntries(
      [
        "decisions",
        "receipts",
        "fixedClearDiscards",
        "twoProposals",
        "meteredFleetDecisions",
        "meteredTeamProposals",
        "timeouts",
        "fallbacks",
      ].map((k) => [k, sum(k)]),
    ),
  };
}

async function execute(mode, jobs) {
  const suite = await frozen(),
    schedule = extensionSchedule(suite);
  if (mode !== "report") preflight(suite);
  await withLock(output, async () => {
    const suiteFile = join(output, "suite.json");
    if (existsSync(suiteFile))
      assert.deepEqual(
        await readJSON(suiteFile),
        suite,
        "Extension configuration changed",
      );
    else
      await writeFile(suiteFile, await readFile(join(pilot, "suite.json")), {
        flag: "wx",
      });
    await Promise.all(
      ["attempts", "rounds", "journals"].map((f) =>
        mkdir(join(output, f), { recursive: true }),
      ),
    );
    const rows = [],
      pending = [],
      failures = new Map();
    for (const cell of schedule) {
      const p = paths(cell);
      if (cell.source === "pilot" || existsSync(p.dir))
        rows.push(await verifyCell(suite, cell));
      else {
        pending.push(cell);
        const prior = await optionalJSON(p.marker);
        if (prior)
          failures.set(
            p.name,
            prior.reason ?? "Dispatched without completed archive",
          );
      }
    }
    assert.equal(rows.filter((r) => r.source === "pilot").length, 10);
    async function publish() {
      const ordered = [...rows].sort(
        (a, b) => a.matchIndex - b.matchIndex || a.roundIndex - b.roundIndex,
      );
      const done = new Set(ordered.map((r) => r.folder));
      const result = {
        suiteId,
        mode: "team-two",
        opponents: ["simple", "simple", "simple"],
        dealCount: 25,
        summary: summarizeExtension(ordered),
        rounds: ordered,
        pending: schedule
          .filter((c) => !done.has(cellName(c)))
          .map((c) => cellName(c)),
        failures: [...failures].map(([cell, error]) => ({ cell, error })),
        sharedProviderBudget: sharedBudget(suite),
      };
      await save(join(output, "results.json"), result);
      return result;
    }
    await publish();
    console.log(
      "Verified " + rows.length + "/100; " + pending.length + " cells pending.",
    );
    if (mode !== "run") return;
    let index = 0,
      stop = false,
      writing = Promise.resolve();
    async function worker() {
      while (!stop && index < pending.length) {
        const cell = pending[index++],
          name = cellName(cell);
        try {
          const row = await launch(suite, cell);
          rows.push(row);
          failures.delete(name);
          console.log(
            rows.length +
              "/100 verified, " +
              name +
              ", " +
              row.score +
              " net points",
          );
        } catch (error) {
          failures.set(name, error.message);
          if (error.code !== "EXTENSION_RECOVERY_BLOCKED") stop = true;
          console.error(name + ": " + error.message);
        }
        writing = writing.then(publish);
        await writing;
      }
    }
    await Promise.all(
      Array.from({ length: Math.min(jobs, pending.length) }, worker),
    );
    if (failures.size)
      throw Error(
        "Incomplete extension; see results.json and the original cell markers.",
      );
  });
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      check: { type: "boolean" },
      run: { type: "boolean" },
      report: { type: "boolean" },
      worker: { type: "boolean" },
      jobs: { type: "string" },
    },
  });
  if (v.worker) {
    assert.ok(process.send, "Workers require a coordinator");
    process.once("message", async (cell) => {
      try {
        const row = await cellWorker(cell);
        process.send({ row }, () => process.disconnect());
      } catch (error) {
        process.exitCode = 1;
        process.send({ error: error.message, code: error.code }, () =>
          process.disconnect(),
        );
      }
    });
    return;
  }
  const modes = ["check", "run", "report"].filter((m) => v[m]);
  assert.equal(modes.length, 1, "Use --check, --run or --report");
  const jobs = Number(v.jobs ?? 1);
  assert.ok(
    Number.isInteger(jobs) && jobs >= 1 && jobs <= 8,
    "--jobs must be from 1 to 8",
  );
  if (process.env.MAHJONG_HARNESS_ENV)
    process.env.MAHJONG_HARNESS_ENV = resolve(process.env.MAHJONG_HARNESS_ENV);
  await execute(modes[0], jobs);
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
