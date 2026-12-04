import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, unlink } from "node:fs/promises";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { DatabaseSync } from "node:sqlite";
import {
  cellName,
  optionalJSON,
  reportSuite,
  saveRound,
  withLock,
} from "./benchmark.mjs";
import { compare } from "./benchmark-report.mjs";
import { playRound } from "./benchmark-round.mjs";
import {
  cellsFor,
  createSuite,
  installedVersions,
  matchSetup,
  roundSeed,
  validateSuite,
  verifyConditions,
} from "./benchmark-suite.mjs";
import { runPass3 } from "./fleet-pass3.mjs";
import { writeAtomic } from "./reviewer.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const hash = (value) => createHash("sha256").update(value).digest("hex");
const save = (file, value) =>
  writeAtomic(file, JSON.stringify(value, null, 2) + "\n");
const allModes = ["team-one", "team-two", "claude", "local-one", "local-two"];
const baseEnv = [
  "FLEET_NAMESPACE",
  "FLEET_DB",
  "FLEET_TIMEOUT_MS",
  "FLEET_BATCH_USD",
  "FLEET_GAME_USD",
  "FLEET_DECISION_USD",
];
function workerKind(mode) {
  return mode.split("-")[0];
}
function nworkers(mode) {
  return mode.endsWith("-two") ? 2 : 1;
}

export async function revision() {
  const pkg = join(root, "harness", "mahjong_harness");
  const files = (await readdir(pkg))
    .filter((f) => f.endsWith(".py"))
    .sort()
    .map((f) => join(pkg, f));
  for (const f of [
    "team_seat.py",
    "llm_budget.py",
    "archive.mjs",
    "trace.mjs",
    "evaluate.mjs",
    "benchmark-report.mjs",
    "fleet-experiment.mjs",
    "fleet-rules.mjs",
    "fleet-pass3.mjs",
  ])
    files.push(join(root, "eval", f));
  const hashes = [];
  for (const file of files)
    hashes.push([
      basename(file),
      hash((await readFile(file, "utf8")).replaceAll("\r\n", "\n")),
    ]);
  return hash(JSON.stringify(hashes));
}

export function candidate(mode, python, profile, rev, limits) {
  const kind = workerKind(mode);
  const env = [
    ...baseEnv,
    ...(kind === "claude"
      ? [
          "ANTHROPIC_API_KEY",
          "FLEET_CLAUDE_VERSION",
          "FLEET_CLAUDE_BIN",
          "FLEET_CLAUDE_MODEL",
        ]
      : kind === "team"
        ? ["MAHJONG_HARNESS_ENV", "OPENAI_API_KEY", "FLEET_TEAM_FINGERPRINT"]
        : []),
  ];
  return {
    id: mode,
    kind: "command",
    command: [python, "-B", join(root, "eval", "team_seat.py"), mode],
    env,
    revision: rev,
    model: profile.model,
    promptRevision: profile.revision,
    settings: {
      workers: nworkers(mode),
      workerRuntime: profile.version,
      limits,
      offlineControl: kind === "local",
      ...(kind === "team" ? { clearMissingSuitFirst: true } : {}),
    },
  };
}

export function preflight(python, kind) {
  const result = spawnSync(
    python,
    ["-B", "-m", "mahjong_harness.fleet_worker", kind, "--preflight"],
    {
      cwd: join(root, "harness"),
      encoding: "utf8",
      windowsHide: true,
      timeout: 15000,
    },
  );
  if (result.error) throw result.error;
  const profile = JSON.parse(result.stdout.trim() || "{}");
  assert.ok(
    result.status === 0 && profile.ready,
    kind + " preflight failed: " + (profile.error || "worker unavailable"),
  );
  return profile;
}

export function ledger(path) {
  const result = {
    accountedUsd: 0,
    heldUsd: 0,
    attempts: 0,
    unknown: 0,
    scopes: new Map(),
  };
  if (!existsSync(path)) return result;
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    for (const r of db
      .prepare(
        `SELECT s.mode, s.namespace, COUNT(*) n, COUNT(*)-COUNT(a.actual) unknown,
      coalesce(sum(a.actual),0) actual, SUM(CASE WHEN a.actual IS NULL THEN a.reserved ELSE 0 END) held
      FROM attempts a JOIN jobs j ON j.id=a.job LEFT JOIN scope_info s ON s.scope=j.scope
      GROUP BY s.mode,s.namespace`,
      )
      .all()) {
      const value = {
        accountedUsd: r.actual / 1e6,
        heldUsd: r.held / 1e6,
        attempts: r.n,
        unknown: r.unknown,
      };
      result.scopes.set(JSON.stringify([r.namespace, r.mode]), value);
      for (const k of Object.keys(value)) result[k] += value[k];
    }
  } finally {
    db.close();
  }
  return result;
}

async function canDispatch(study) {
  if (study.smoke) return true;
  assert.equal(
    await revision(),
    study.rev,
    "Worker or grader source changed during the study",
  );
  assert.deepEqual(
    await installedVersions(),
    study.versions,
    "Game or opponent source changed during the study",
  );
  const l = ledger(study.db);
  return (
    l.accountedUsd + l.heldUsd + study.limits.decision <=
    study.limits.batch + 1e-10
  );
}

function perModeLedger(study, mode, scopes) {
  const total = { accountedUsd: 0, heldUsd: 0, attempts: 0, unknown: 0 };
  const names =
    study.kind === "pass3"
      ? Array.from(
          { length: study.smoke ? 6 : 300 },
          (_, i) => study.id + "-case" + Math.floor(i / 3) + "-rep" + (i % 3),
        )
      : Array.from(
          { length: (study.smoke ? 2 : 25) * 4 },
          (_, i) => study.id + "-match-" + Math.floor(i / 4) + "-" + (i % 4),
        );
  for (const name of names) {
    const value = scopes.get(JSON.stringify([name, mode]));
    if (value) for (const k of Object.keys(total)) total[k] += value[k];
  }
  return total;
}

async function report(out, study) {
  const { scopes, ...wholeLedger } = ledger(study.db);
  const costs = Object.fromEntries(
    study.modes.map((m) => [m, perModeLedger(study, m, scopes)]),
  );
  const result = {
    studyId: study.id,
    profile: study.smoke ? "offline smoke" : "paid model",
    kind: study.kind,
    costs,
    wholeLedger,
  };
  if (study.kind === "pass3") {
    const saved = await optionalJSON(join(out, "pass3-results.json"));
    result.reliability = saved?.summary ?? null;
  } else {
    const suite = await optionalJSON(join(out, "suite.json"));
    validateSuite(suite);
    const standings = await reportSuite(out, suite);
    const one = standings.candidates.find(
      (c) => c.id === (study.smoke ? "local-one" : "team-one"),
    );
    const two = standings.candidates.find(
      (c) => c.id === (study.smoke ? "local-two" : "team-two"),
    );
    result.arms = standings.candidates.map((c) => ({
      mode: c.id,
      verified: c.verified,
      scheduled: c.scheduled,
      meanScore: c.meanScore,
      latencyMs: c.latencyMs,
      timeouts: c.timeouts,
      decisions: c.decisions,
      fallbacks: c.fallbacks,
      failures: c.failures.length,
      costPerVerifiedRoundUsd:
        c.verified && !c.failures.length && !costs[c.id].unknown
          ? costs[c.id].accountedUsd / c.verified
          : null,
    }));
    if (one && two) {
      const pair = compare(two, one, suite.suiteId);
      result.twoMinusOne = {
        pairedRounds: pair.pairedRounds,
        pairedDeals: pair.deals.length,
        meanScoreDifference: pair.meanDifference,
        confidence95: pair.confidence95,
        complete:
          one.verified === one.scheduled && two.verified === two.scheduled,
      };
    }
  }
  await save(join(out, "fleet-report.json"), result);
  const lines = [
    "# Mahjong fleet experiment",
    "",
    result.profile + " · " + result.kind,
    "",
  ];
  if (result.arms) {
    lines.push(
      "| Mode | Verified / scheduled | Mean points | Mean decision ms | Timeouts | Fallbacks / observed | Confirmed USD | Unpriced attempts | Held USD |",
      "|---|---:|---:|---:|---:|---:|---:|---:|---:|",
    );
    for (const a of result.arms) {
      const c = costs[a.mode];
      lines.push(
        `| ${a.mode} | ${a.verified}/${a.scheduled} | ${a.meanScore ?? "—"} | ${a.latencyMs.mean?.toFixed(1) ?? "—"} | ${a.timeouts} | ${a.fallbacks.count}/${a.fallbacks.observed} | ${c.accountedUsd.toFixed(6)} | ${c.unknown} | ${c.heldUsd.toFixed(6)} |`,
      );
    }
    if (result.twoMinusOne) {
      const p = result.twoMinusOne;
      lines.push(
        "",
        `Two workers minus one averaged ${p.meanScoreDifference ?? "—"} points across ${p.pairedDeals} complete matched deals (${p.pairedRounds} rounds). The 95% deal-bootstrap interval is ${p.confidence95?.join(" to ") ?? "unavailable"}. Schedule complete: ${p.complete}.`,
      );
    }
  }
  if (result.reliability) {
    const s = result.reliability;
    lines.push(
      `Pass³: ${s.passedCases}/${s.scheduledCases} scheduled cases. Recorded trials: ${s.recordedTrials}/${s.scheduledTrials}. Legal submissions: ${s.legalSubmissions}/${s.submitted}. Met reliability and legality targets: ${s.meetsTarget}.`,
    );
  }
  lines.push(
    "",
    `Shared ledger across all attempts: $${wholeLedger.accountedUsd.toFixed(6)} confirmed and $${wholeLedger.heldUsd.toFixed(6)} reserved for ${wholeLedger.unknown} unpriced attempts.`,
  );
  await writeAtomic(join(out, "fleet-report.md"), lines.join("\n") + "\n");
  console.log(lines.join("\n"));
  return result;
}

async function matched(out, study, candidates, limit) {
  const suiteFile = join(out, "suite.json"),
    versions = await installedVersions();
  const suite =
    (await optionalJSON(suiteFile)) ??
    createSuite(versions, { smoke: study.smoke, decisionMs: study.timeoutMs });
  validateSuite(suite);
  for (const [k, v] of Object.entries(versions))
    assert.equal(suite[k], v, "Suite software changed");
  assert.equal(suite.decisionMs, study.timeoutMs);
  await save(suiteFile, suite);
  for (const c of candidates) {
    const dir = join(out, "candidates", c.id);
    await mkdir(dir, { recursive: true });
    const config = join(dir, "candidate.json"),
      previous = await optionalJSON(config);
    if (previous)
      assert.deepEqual(previous, c, "Candidate configuration changed");
    else await save(config, c);
  }
  let dispatched = 0;
  for (const cell of cellsFor(suite, candidates[0])) {
    // Interleave configurations on the same cell under one shared batch cap.
    for (const c of candidates) {
      const dir = join(out, "candidates", c.id),
        name = cellName(cell);
      const failureFile = join(dir, name + ".failure.json");
      if (existsSync(join(dir, name)) || existsSync(failureFile)) continue;
      if (dispatched >= limit || !(await canDispatch(study))) return;
      process.env.FLEET_NAMESPACE =
        study.id + "-match-" + cell.matchIndex + "-" + cell.roundIndex;
      await save(failureFile, {
        ...cell,
        code: "INTERRUPTED",
        error: "Started round without a verified archive",
      });
      try {
        const result = await playRound({
          ...cell,
          ...matchSetup(cell.matchIndex, cell.roundIndex),
          suiteId: suite.suiteId,
          seed: roundSeed(suite, cell.matchIndex),
          candidate: c,
          python: study.python,
          decisionMs: suite.decisionMs,
          opponentVersion: suite.opponentVersion,
        });
        verifyConditions({ ...cell, ...result, suite, candidate: c });
        await saveRound(dir, name, result);
        await unlink(failureFile);
      } catch (error) {
        await save(failureFile, {
          ...cell,
          code: error.code ?? "ROUND_FAILURE",
          error: error.message,
        });
        console.error(c.id + " " + name + ": " + error.message);
        // Surface the first failure before further paid games can be launched.
        return;
      }
      dispatched++;
    }
  }
}

async function main() {
  const [kind, ...args] = process.argv.slice(2);
  assert.ok(
    ["match", "pass3", "report"].includes(kind),
    "Choose match, pass3 or report",
  );
  const { values: v } = parseArgs({
    args,
    options: {
      out: { type: "string" },
      python: { type: "string" },
      modes: { type: "string" },
      paid: { type: "boolean" },
      limit: { type: "string" },
    },
  });
  assert.ok(v.out, "--out DIR is required");
  const out = resolve(v.out);
  await withLock(join(out, ".fleet-experiment"), async () => {
    let study = await optionalJSON(join(out, "fleet-study.json"));
    if (kind === "report") {
      assert.ok(study, "Missing fleet-study.json");
      await report(out, study);
      return;
    }
    const smoke = !v.paid;
    const modes = (
      v.modes ??
      (kind === "pass3"
        ? smoke
          ? "local-two"
          : "team-two"
        : smoke
          ? "local-one,local-two"
          : "team-one,team-two,claude")
    ).split(",");
    assert.ok(
      new Set(modes).size === modes.length &&
        modes.every(
          (m) => allModes.includes(m) && smoke === m.startsWith("local-"),
        ),
      "Offline runs use local modes. Paid modes require --paid.",
    );
    assert.ok(
      kind !== "pass3" || modes.length === 1,
      "Use one mode per pass3 study",
    );
    const limit = Number(v.limit ?? Number.MAX_SAFE_INTEGER);
    assert.ok(
      Number.isSafeInteger(limit) && limit > 0,
      "--limit must be a positive integer",
    );
    const defaultPython = join(
      root,
      "harness",
      ".venv",
      process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
    );
    let python =
      v.python ?? (existsSync(defaultPython) ? defaultPython : "python");
    if (/[\\/]/.test(python)) python = resolve(python);
    if (process.env.MAHJONG_HARNESS_ENV)
      process.env.MAHJONG_HARNESS_ENV = resolve(
        process.env.MAHJONG_HARNESS_ENV,
      );
    const db = process.env.FLEET_DB ?? join(out, "fleet.sqlite3");
    assert.ok(isAbsolute(db), "FLEET_DB must be absolute");
    process.env.FLEET_DB = db;
    const timeoutMs = Number(process.env.FLEET_TIMEOUT_MS ?? 14000);
    assert.ok(
      Number.isInteger(timeoutMs) && timeoutMs >= 100 && timeoutMs <= 300000,
      "Invalid FLEET_TIMEOUT_MS",
    );
    process.env.FLEET_TIMEOUT_MS = String(timeoutMs);
    const limits = Object.fromEntries(
      ["batch", "game", "decision"].map((k) => [
        k,
        smoke ? 0 : Number(process.env["FLEET_" + k.toUpperCase() + "_USD"]),
      ]),
    );
    if (!smoke) {
      assert.ok(
        Object.values(limits).every((n) => Number.isFinite(n) && n > 0) &&
          limits.decision <= limits.game &&
          limits.game <= limits.batch,
        "Set approved positive decision, game and batch limits in ascending order",
      );
      if (kind === "pass3")
        assert.ok(
          limits.game >= 3 * limits.decision,
          "Allow three independent decisions for each pass3 hand",
        );
    }
    const rev = await revision();
    const profiles = {};
    for (const m of modes) {
      const k = workerKind(m);
      profiles[k] ??= preflight(python, k);
      assert.ok(
        limits.decision / nworkers(m) >= profiles[k].minReservationUsd,
        "Decision cap is too low for " + m,
      );
    }
    const config = {
      kind,
      smoke,
      modes,
      python,
      db,
      timeoutMs,
      limits,
      rev,
      versions: await installedVersions(),
      profiles,
    };
    if (study) {
      for (const [k, value] of Object.entries(config))
        assert.deepEqual(study[k], value, "Cannot resume after changing " + k);
    } else {
      assert.ok(
        !existsSync(join(out, "suite.json")) &&
          !existsSync(join(out, "candidates")),
        "Choose a fresh output directory",
      );
      study = {
        id: randomUUID(),
        caseSeed: smoke
          ? "public-fleet-smoke-v1"
          : randomBytes(32).toString("hex"),
        ...config,
      };
      await save(join(out, "fleet-study.json"), study);
    }
    if (study.profiles.team)
      process.env.FLEET_TEAM_FINGERPRINT = study.profiles.team.version;
    const candidates = modes.map((m) =>
      candidate(m, python, profiles[workerKind(m)], rev, limits),
    );
    if (kind === "match") await matched(out, study, candidates, limit);
    else
      await runPass3({
        out,
        study,
        candidate: candidates[0],
        namespace: study.id,
        limit,
        canDispatch: () => canDispatch(study),
      });
    const summary = await report(out, study);
    if (
      summary.arms?.some((a) => a.failures) ||
      (summary.reliability?.recordedTrials ===
        summary.reliability?.scheduledTrials &&
        summary.reliability &&
        !summary.reliability.meetsTarget)
    )
      process.exitCode = 1;
  });
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
