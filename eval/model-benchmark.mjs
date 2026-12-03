/** Run a separately registered model on the same 25 deals and four seats as the Friday controls. */
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { readJSON, optionalJSON, withLock, cellName } from "./benchmark.mjs";
import { matchSetup, roundSeed } from "./benchmark-suite.mjs";
import { candidate, ledger, preflight, revision } from "./fleet-experiment.mjs";
import { pilotLimits } from "./simple-pilot.mjs";
import { writeAtomic } from "./reviewer.mjs";
import { runTournament } from "./tournament.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const mini = "gpt-5.4-mini";
const terra = "gpt-6.1-terra";
const models = [
  { alias: mini, model: mini + "-2026-03-17", label: "GPT-5.4 mini" },
  { alias: terra, model: terra, label: "GPT-6.1 Terra" },
];
const runs = join(root, "eval", "runs");
const provider = join(runs, "friday-demo", "paid-budget.sqlite");
// The shared provider account originally registered the completed nano benchmark.
export const originalFridayFingerprint =
  "c2707e3d43bbace0f98eed6e0d325e23d645d013b60a2479ad1467ffb994bdba";
const seed = "friday-demo-v3";
const save = (file, value) =>
  writeAtomic(file, JSON.stringify(value, null, 2) + "\n");

function studyModel(name) {
  const spec = models.find((m) => m.alias === name || m.model === name);
  assert.ok(spec, "Choose --model " + models.map((m) => m.alias).join(" or "));
  return spec;
}

export function modelStudy(profile, python, sourceRevision, name = mini) {
  const spec = studyModel(name);
  assert.equal(
    profile.model,
    spec.model,
    "MODEL must match the selected benchmark model",
  );
  assert.equal(
    profile.leadModel,
    spec.model,
    "LEAD_MODEL must match the selected benchmark model",
  );
  assert.match(
    profile.version,
    /^[a-f0-9]{64}$/,
    "Invalid team configuration fingerprint",
  );
  assert.ok(
    Number.isInteger(profile.settings.decision_budget_ms) &&
      profile.settings.decision_budget_ms >= 100 &&
      profile.settings.decision_budget_ms <= 300000,
  );
  const limits = pilotLimits(profile);
  const player = candidate("team-two", python, profile, sourceRevision, limits);
  player.id = "team-two-" + spec.alias.replaceAll(".", "-");
  player.label = "Team LLM · " + spec.label;
  player.env.push("FLEET_SHARE_FRIDAY_BUDGET", "FLEET_MODEL_STUDY");
  Object.assign(player.settings, {
    leadModel: profile.leadModel,
    sharedFridayBudget: true,
    timeoutMs: profile.settings.decision_budget_ms,
  });
  return {
    format: "model-fixed-study-v1",
    privateSeed: seed,
    deals: 25,
    seatsPerDeal: 4,
    opponent: "simple",
    player,
    minReservationUsd: profile.minReservationUsd,
    profileCapUsd: profile.settings.batch_budget_usd,
  };
}

/** Admit this fingerprint to the existing global cap, preserving its owner and all reservations. */
export function sharedBudget(path, study, register = false) {
  assert.ok(
    existsSync(path),
    "Original Friday provider ledger is missing: " + path,
  );
  const { model, settings } = study.player;
  assert.equal(model, studyModel(model).model);
  assert.equal(settings.leadModel, model);
  assert.match(settings.workerRuntime, /^[a-f0-9]{64}$/);
  assert.notEqual(settings.workerRuntime, originalFridayFingerprint);
  const db = new DatabaseSync(path, { readOnly: !register });
  try {
    db.exec("PRAGMA busy_timeout=5000");
    db.exec(register ? "BEGIN IMMEDIATE" : "BEGIN");
    const policy = db
      .prepare("SELECT cap,fingerprint FROM policy WHERE id=1")
      .get();
    const cap = Math.round(study.profileCapUsd * 1e9);
    assert.ok(
      policy?.fingerprint === originalFridayFingerprint &&
        policy.cap === cap &&
        cap > 0 &&
        cap <= 20e9,
      "The model profile budget must match the existing Friday policy and its original fingerprint",
    );
    if (register)
      db.exec(
        "CREATE TABLE IF NOT EXISTS model_study_profiles (fingerprint TEXT PRIMARY KEY,model TEXT NOT NULL,cap INTEGER NOT NULL)",
      );
    const table = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type='table' AND name='model_study_profiles'",
      )
      .get();
    const member =
      table &&
      db
        .prepare(
          "SELECT model,cap FROM model_study_profiles WHERE fingerprint=?",
        )
        .get(settings.workerRuntime);
    if (member)
      assert.ok(
        member.model === model && member.cap === cap,
        "Conflicting model study registration",
      );
    const usage = db
      .prepare(
        "SELECT COALESCE(SUM(charged),0) paid,COALESCE(SUM(CASE WHEN charged IS NULL THEN held ELSE 0 END),0) held FROM requests",
      )
      .get();
    const available = cap - usage.paid - usage.held;
    const minimum = 2 * Math.ceil(study.minReservationUsd * 1e6) * 1000;
    assert.ok(
      available >= minimum,
      "Shared provider balance cannot fund one two-worker decision",
    );
    if (register && !member)
      db.prepare(
        "INSERT INTO model_study_profiles (fingerprint,model,cap) VALUES(?,?,?)",
      ).run(settings.workerRuntime, model, cap);
    db.exec("COMMIT");
    return {
      capUsd: cap / 1e9,
      paidUsd: usage.paid / 1e9,
      heldUsd: usage.held / 1e9,
      availableUsd: available / 1e9,
      registered: Boolean(member || register),
    };
  } finally {
    db.close();
  }
}

/** A paid decision must agree with the accepted engine action and its seat-scoped receipt. */
export function paidEvidence(archive, manifest, trace) {
  assert.equal(archive.game.id, manifest.gameId);
  const seat = manifest.candidate.seat;
  const decisions = new Map(
    archive.game.decisions
      .filter((d) => d.seat === seat)
      .map((d) => [d.key, d]),
  );
  const metered = new Set();
  let fallbacks = 0;
  for (const t of trace) {
    if (
      t.status !== "accepted" ||
      t.gameId !== manifest.gameId ||
      t.seat !== seat
    )
      continue;
    const d = decisions.get(t.key);
    if (!d || t.attemptId !== d.attemptId) continue;
    if (t.fallback) {
      fallbacks++;
      continue;
    }
    if (t.controller?.source !== "fleet") continue;
    assert.ok(
      t.actionId && t.actionId === d.actionId,
      "Missing engine action ID for a fleet decision",
    );
    assert.deepEqual(t.receipt, {
      actionId: t.actionId,
      gameId: manifest.gameId,
      key: t.key,
      seat,
      status: "accepted",
    });
    if (
      t.workers?.some(
        (w) =>
          w.kind === "team" &&
          w.status === "valid" &&
          Number.isSafeInteger(w.usage?.inputTokens) &&
          w.usage.inputTokens > 0 &&
          Number.isFinite(w.usage.costUsd) &&
          w.usage.costUsd > 0,
      )
    )
      metered.add(t.key);
  }
  assert.ok(
    metered.size,
    "No accepted, receipt-matched fleet move backed by a metered team proposal",
  );
  return { meteredDecisions: metered.size, fallbacks };
}

export async function verifyModelRounds(out, study, tournament) {
  const id = study.player.id;
  assert.ok(
    tournament.mode === "fixed" &&
      tournament.baseline === "simple" &&
      tournament.dealCount === 25 &&
      tournament.roundsPerPlayer === 100,
  );
  assert.deepEqual(
    tournament.players.map((p) => p.id),
    [id],
  );
  const rows = [],
    invalid = [],
    seen = new Set();
  for (const r of tournament.rounds) {
    assert.ok(
      r.id === id &&
        Number.isInteger(r.matchIndex) &&
        Number.isInteger(r.roundIndex) &&
        r.matchIndex >= 0 &&
        r.matchIndex < 25 &&
        r.roundIndex >= 0 &&
        r.roundIndex < 4,
    );
    const name = cellName(r);
    assert.ok(!seen.has(name), "Duplicate deal and seat in model results");
    seen.add(name);
    const dir = join(out, "candidates", id, name);
    try {
      const [archive, manifest, trace] = await Promise.all(
        ["archive", "manifest", "trace"].map((f) =>
          readJSON(join(dir, f + ".json")),
        ),
      );
      assert.equal(manifest.candidateId, id);
      assert.equal(manifest.model, study.player.model);
      assert.equal(manifest.revision, study.player.revision);
      assert.equal(manifest.promptRevision, study.player.promptRevision);
      assert.deepEqual(manifest.settings, study.player.settings);
      assert.equal(manifest.gameId, r.gameId);
      assert.equal(
        manifest.seed,
        roundSeed({ privateSeed: seed }, r.matchIndex),
      );
      const { seat, dealer } = matchSetup(r.matchIndex, r.roundIndex);
      assert.deepEqual(
        [r.seat, r.dealer, manifest.candidate.seat, manifest.dealer],
        [seat, dealer, seat, dealer],
      );
      assert.deepEqual(
        manifest.participants.map((p) => p.id),
        Array.from({ length: 4 }, (_, s) => (s === seat ? id : "simple")),
      );
      rows.push({
        matchIndex: r.matchIndex,
        roundIndex: r.roundIndex,
        gameId: r.gameId,
        seat: r.seat,
        score: r.scores[r.seat],
        timeouts: r.timeouts[r.seat],
        ...paidEvidence(archive, manifest, trace),
      });
    } catch (error) {
      invalid.push({ cell: name, gameId: r.gameId, error: error.message });
    }
  }
  const observed = rows.reduce((n, r) => n + r.score, 0);
  return {
    model: study.player.model,
    leadModel: study.player.settings.leadModel,
    suiteId: tournament.suiteId,
    scheduled: 100,
    verified: rows.length,
    observedNetPoints: observed,
    totalNetPoints: rows.length === 100 ? observed : null,
    timeouts: rows.reduce((n, r) => n + r.timeouts, 0),
    fallbacks: rows.reduce((n, r) => n + r.fallbacks, 0),
    meteredDecisions: rows.reduce((n, r) => n + r.meteredDecisions, 0),
    rounds: rows,
    invalid,
    failures: tournament.failures,
  };
}

async function publish(output, study, tournament) {
  const report = await verifyModelRounds(output, study, tournament);
  const file = join(output, "model-results.json");
  await save(file, report);
  const total = report.totalNetPoints;
  await writeAtomic(
    join(output, "model-results.md"),
    [
      "# " + studyModel(report.model).label + " against three Simple bots",
      "",
      "Both worker roles use `" +
        report.model +
        "`. Each candidate seat plays every one of the 25 Friday deals.",
      "",
      "| Verified rounds | Net points over 100 rounds | Metered decisions | Timeouts | Fallbacks |",
      "| ---: | ---: | ---: | ---: | ---: |",
      "| " +
        [
          report.verified + "/100",
          total == null ? "Pending" : total > 0 ? "+" + total : total,
          report.meteredDecisions,
          report.timeouts,
          report.fallbacks,
        ].join(" | ") +
        " |",
      "",
      "Each verified round has a reconciled score and at least one accepted action backed by a metered team worker. " +
        report.invalid.length +
        " archived rounds failed the model evidence check. " +
        report.failures.length +
        " scheduled rounds have a recorded tournament failure.",
      "",
      "[Per-round scores and evidence counts](model-results.json) · [Tournament archive index](results.json)",
      "",
    ].join("\n"),
  );
  console.log(
    report.verified +
      "/100 verified model games. Net points: " +
      (report.totalNetPoints ?? "pending") +
      ". Timeouts: " +
      report.timeouts +
      ". Fallbacks: " +
      report.fallbacks +
      ".\n" +
      file,
  );
  if (report.invalid.length || report.failures.length)
    throw Error(
      "Inspect the recorded failures in model-results.json before retrying.",
    );
  return report;
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      check: { type: "boolean" },
      run: { type: "boolean" },
      report: { type: "boolean" },
      model: { type: "string", default: mini },
      python: { type: "string" },
      jobs: { type: "string", default: "1" },
      "retry-failed": { type: "boolean" },
      "retry-interrupted": { type: "boolean" },
    },
  });
  assert.equal(
    [v.check, v.run, v.report].filter(Boolean).length,
    1,
    "Choose --check, --run or --report",
  );
  const spec = studyModel(v.model);
  const runName = "team-two-" + spec.alias + "-100";
  const output = join(runs, runName);
  const jobs = Number(v.jobs);
  assert.ok(
    Number.isInteger(jobs) && jobs >= 1 && jobs <= 10,
    "--jobs must be 1–10",
  );
  assert.ok(
    v.run || !(v["retry-failed"] || v["retry-interrupted"]),
    "Retry flags require --run",
  );
  const registration = join(output, "model-study.json");
  if (v.report) {
    const study = await readJSON(registration);
    assert.equal(study.player.model, spec.model);
    await publish(
      output,
      study,
      await runTournament("report", { out: output }),
    );
    return;
  }
  const python = resolve(
    v.python ??
      join(
        root,
        "harness",
        ".venv",
        process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
      ),
  );
  if (process.env.MAHJONG_HARNESS_ENV)
    process.env.MAHJONG_HARNESS_ENV = resolve(process.env.MAHJONG_HARNESS_ENV);
  // Preflight and every isolated worker must resolve the same model profile.
  process.env.FLEET_MODEL_STUDY = spec.alias === terra ? terra : "1";
  process.env.FLEET_SHARE_FRIDAY_BUDGET = "1";
  const profile = preflight(python, "team");
  const study = modelStudy(profile, python, await revision(), spec.model);
  const checkRegistration = async () => {
    const previous = await optionalJSON(registration);
    if (previous)
      assert.deepEqual(
        previous,
        study,
        "The registered model, worker code or budget has changed",
      );
    else
      assert.ok(
        !existsSync(join(output, "fleet.sqlite3")) &&
          !existsSync(join(output, "suite.json")),
        "Existing run needs its original model-study.json",
      );
    return previous;
  };
  await checkRegistration();
  const shared = sharedBudget(provider, study);
  const limits = study.player.settings.limits;
  const fleet = ledger(join(output, "fleet.sqlite3"));
  assert.ok(
    fleet.accountedUsd +
      fleet.heldUsd +
      (2 * Math.ceil(study.minReservationUsd * 1e6)) / 1e6 <=
      limits.batch + 1e-9,
    "The model fleet ledger cannot fund another two-worker decision",
  );
  console.log(
    study.player.model +
      " for both model roles, two workers vs three Simple bots. 25 deals × 4 seats.\n" +
      "Per game $" +
      limits.game +
      ", per decision $" +
      limits.decision +
      ", $" +
      shared.availableUsd.toFixed(6) +
      " available under the existing $" +
      shared.capUsd +
      " shared cap.\n" +
      output,
  );
  if (v.check) return;
  await withLock(join(output, "dispatch"), async () => {
    const journalDir = join(output, "dispatch", "history");
    await mkdir(journalDir, { recursive: true });
    const histories = await Promise.all(
      (await readdir(journalDir))
        .filter((x) => x.endsWith(".json"))
        .map((x) => readJSON(join(journalDir, x))),
    );
    const open = histories.filter(
      (h) =>
        h.status === "started" &&
        !histories.some((later) => later.resumes?.includes(h.id)),
    );
    assert.ok(
      !open.length || v["retry-interrupted"],
      "Previous run was interrupted. Inspect fleet.sqlite3 and the archives; --retry-interrupted authorizes redispatch of missing games.",
    );
    if (!(await checkRegistration())) await save(registration, study);
    const file = join(output, "model-candidate.json");
    await save(file, study.player);
    sharedBudget(provider, study, true);
    Object.assign(process.env, {
      FLEET_DB: join(output, "fleet.sqlite3"),
      FLEET_NAMESPACE: runName,
      FLEET_TIMEOUT_MS: String(study.player.settings.timeoutMs),
      FLEET_TEAM_FINGERPRINT: profile.version,
      FLEET_BATCH_USD: String(limits.batch),
      FLEET_GAME_USD: String(limits.game),
      FLEET_DECISION_USD: String(limits.decision),
    });
    const attempt = {
      id: randomUUID(),
      status: "started",
      at: new Date().toISOString(),
      resumes: open.map((h) => h.id),
      retryFailed: !!v["retry-failed"],
    };
    const record = join(journalDir, attempt.id + ".json");
    await save(record, attempt);
    const result = await runTournament("fixed", {
      out: output,
      player: [file],
      opponent: "simple",
      seed,
      deals: "25",
      jobs,
      "expected-players": "1",
      "stop-on-failure": true,
      "retry-failed": !!v["retry-failed"],
    });
    await save(record, {
      ...attempt,
      status: result.failures.length ? "returned-with-failures" : "returned",
      finishedAt: new Date().toISOString(),
    });
    await publish(output, study, result);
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
