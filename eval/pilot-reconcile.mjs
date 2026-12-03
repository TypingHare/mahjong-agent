/** Audit terminal worker holds from the managed clear-first team's pilot. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFile, realpath } from "node:fs/promises";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { extensionCell } from "./pilot-replay.mjs";
import { boundExtensionHolds } from "./extension-holds.mjs";

const repoRoot = fileURLToPath(new URL("../", import.meta.url));
const readJson = async (path) => JSON.parse(await readFile(path, "utf8"));
const hash = (data) =>
  createHash("sha256").update(JSON.stringify(data)).digest("hex");
// These frozen versions require a Friday reservation before every provider call
// and reap a timed-out worker before persisting its terminal status.
const guardedPilot =
  "ff61509bd0c596e957799494c8f2fb2eb35c282f3487194b85e8e7c3c9264dc7";
const guardedFleet =
  "4502e2a029db6a40dcacccc1e07de9fb76ca44e7d02435662256d353ea72450f";
const positiveInteger = (n) => Number.isSafeInteger(n) && n > 0;
const micros = (usd) => Math.round(usd * 1e6);

async function records(root, cell, extension) {
  const original = join(
    root,
    "eval",
    "runs",
    "pilot-team-two-simple-clear-first",
  );
  const dir = extension
    ? join(root, "eval", "runs", "team-two-simple-clear-first-100")
    : original;
  const suite = await readJson(join(original, "suite.json"));
  const { suiteId, ...spec } = suite;
  assert.equal(hash(spec), suiteId, "Pilot suite digest mismatch");
  const registration = await readJson(join(original, "registration.json"));
  assert.equal(registration.suiteId, suiteId);
  assert.equal(
    await realpath(registration.out),
    original,
    "Only the original managed output is supported",
  );
  assert.equal(spec.format, "simple-team-pilot-v1");
  assert.equal(
    spec.pilotRevision,
    guardedPilot,
    "Unreviewed pilot implementation",
  );
  assert.equal(
    spec.candidate.revision,
    guardedFleet,
    "Unreviewed fleet billing implementation",
  );
  assert.equal(spec.candidate.id, "team-two");
  assert.equal(spec.candidate.kind, "command");
  assert.equal(spec.candidate.settings.workers, 2);
  assert.equal(spec.candidate.settings.offlineControl, false);
  assert.equal(spec.candidate.settings.sharedFridayBudget, true);
  assert.ok(spec.candidate.env.includes("FLEET_SHARE_FRIDAY_BUDGET"));
  assert.deepEqual(spec.candidate.command.slice(1), [
    "-B",
    join(root, "eval", "team_seat.py"),
    "team-two",
  ]);
  assert.deepEqual(spec.candidate.settings.limits, spec.limits);
  const m = /^deal-(\d{2})-rotation-([0-3])$/.exec(cell);
  assert.ok(m, "Invalid pilot cell");
  const marker = await readJson(join(dir, "attempts", cell + ".json"));
  assert.equal(marker.matchIndex, Number(m[1]) - 1);
  assert.equal(marker.roundIndex, Number(m[2]));
  if (extension) {
    assert.ok(extensionCell(suite, marker), "Not an unplayed extension cell");
    assert.deepEqual(
      await readJson(join(dir, "suite.json")),
      suite,
      "Extension suite differs from the pilot",
    );
  } else assert.equal(spec.rotations[marker.matchIndex], marker.roundIndex);
  assert.equal(marker.suiteId, suiteId);
  assert.ok(
    marker.status === "failed" || (extension && marker.status === "started"),
    "Only a recorded managed dispatch can be reconciled",
  );
  const firstMs = Date.parse(marker.startedAt);
  assert.ok(positiveInteger(firstMs));
  const fleetPath = extension
      ? join(dir, "journals", cell, "fleet.sqlite3")
      : join(dir, "fleet.sqlite3"),
    providerPath = join(
      root,
      "eval",
      "runs",
      "friday-demo",
      "paid-budget.sqlite",
    );
  for (const path of [fleetPath, providerPath])
    assert.equal(
      await realpath(path),
      path,
      "Ledger path must resolve to its original location",
    );
  return {
    suite,
    extension,
    originalFleet: join(original, "fleet.sqlite3"),
    namespace: suiteId + "/" + cell,
    firstMs,
    fleetPath,
    providerPath,
  };
}

/** A first-turn failure can precede any valid call in this cell. Use accepted
 * calls from the same registered pilot to attest the shared provider ledger. */
function pilotWitnesses(path, suiteId) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const ns = suiteId + "/";
    return db
      .prepare(
        `SELECT a.* FROM attempts a JOIN jobs j ON j.id=a.job
      JOIN scope_info s ON s.scope=j.scope
      WHERE substr(s.namespace,1,?)=? AND s.mode='team-two' AND j.state='accepted'
      AND j.receipt IS NOT NULL AND a.worker='team' AND a.status='valid'
      ORDER BY a.started LIMIT 64`,
      )
      .all(ns.length, ns);
  } finally {
    db.close();
  }
}

// Allow one second on each side in addition to rounding the endpoints outward:
// provider CURRENT_TIMESTAMP is UTC with second precision, fleet time is in ms.
function window(started, finished) {
  assert.ok(
    positiveInteger(started) &&
      positiveInteger(finished) &&
      started <= finished,
    "Invalid attempt interval",
  );
  return {
    from: Math.floor(started / 1000) - 1,
    to: Math.ceil(finished / 1000) + 1,
  };
}
const inside = (r, w) => r.second >= w.from && r.second <= w.to;
const reservationHash = (rows) =>
  hash(rows.map((r) => [r.id, r.model, r.endpoint, r.held, r.created]));

/** Require one-to-one corroboration with positive calls made by the same workers.
 * A blank, reset or unrelated ledger with identical settings is not evidence.
 * Unknown attempts can be released only if the entire ledger (all models,
 * jobs and endpoints) is empty throughout the expanded attempt interval.
 */
function providerEvidence(provider, suite, attempts, extension) {
  const policy = provider
    .prepare("SELECT cap,fingerprint FROM policy WHERE id=1")
    .get();
  assert.equal(
    policy?.fingerprint,
    suite.candidate.settings.workerRuntime,
    "Friday policy fingerprint mismatch",
  );
  assert.equal(
    policy.cap,
    Math.round(suite.limits.batch * 1e9),
    "Friday budget cap mismatch",
  );
  const requests = provider
    .prepare(
      "SELECT id,model,endpoint,held,charged,input_tokens,output_tokens,created,unixepoch(created) second FROM requests ORDER BY id",
    )
    .all();
  requests.forEach((r, i) => {
    assert.ok(
      r.id === i + 1 &&
        /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d$/.test(r.created) &&
        positiveInteger(r.second) &&
        positiveInteger(r.held) &&
        (r.charged === null ||
          (Number.isSafeInteger(r.charged) &&
            r.charged >= 0 &&
            r.charged <= r.held)) &&
        (!i || r.second >= requests[i - 1].second),
      "Incomplete or nonchronological Friday request history",
    );
  });
  const used = new Set(),
    witnesses = [];
  for (const a of attempts.filter((a) => a.status === "valid")) {
    const usage = JSON.parse(a.usage ?? "null");
    assert.ok(
      positiveInteger(usage?.inputTokens) &&
        Number.isFinite(usage.costUsd) &&
        usage.costUsd > 0,
      "Valid team worker is missing its usage",
    );
    const w = window(a.started, a.finished);
    const matches = requests.filter(
      (r) =>
        inside(r, w) &&
        r.input_tokens === usage.inputTokens &&
        r.output_tokens === usage.outputTokens &&
        r.charged === Math.round(usage.costUsd * 1e9),
    );
    // Parallel seats can report identical token counts. Such a call cannot be
    // an identifying witness. A different, unique original pilot call is required.
    if (extension && (matches.length !== 1 || used.has(matches[0].id)))
      continue;
    assert.ok(
      matches.length === 1 && !used.has(matches[0].id),
      "Could not identify a unique paid witness in the original Friday ledger",
    );
    used.add(matches[0].id);
    witnesses.push({ attempt: a.id, request: matches[0].id });
  }
  assert.ok(
    witnesses.length > 0,
    "No matching completed team call to establish ledger continuity",
  );
  const modelHolds = new Set(
    witnesses
      .map((w) => requests[w.request - 1])
      .filter((r) => r.model === suite.candidate.model)
      .map((r) => r.held),
  );
  assert.equal(
    modelHolds.size,
    1,
    "Cannot verify the configured base model's per-request reservation",
  );
  return {
    requests,
    policy,
    witnesses,
    minimumRequestMicros: Math.ceil([...modelHolds][0] / 1000),
  };
}

function inspect(fleet, provider, record, apply) {
  const { suite, namespace, firstMs } = record;
  const scopes = fleet
    .prepare("SELECT scope,mode FROM scope_info WHERE namespace=?")
    .all(namespace);
  assert.ok(
    scopes.length === 1 && scopes[0].mode === "team-two",
    "Cell must have one managed team-only scope",
  );
  const scope = scopes[0].scope;
  const jobs = fleet
    .prepare(
      "SELECT id,seat,step,hand,state FROM jobs WHERE scope=? ORDER BY step",
    )
    .all(scope);
  const last = jobs.at(-1);
  assert.ok(
    last && jobs.every((j) => j.hand === last.hand && j.seat === last.seat),
    "Pilot hand not uniquely identified",
  );
  assert.equal(
    scope,
    hash([[namespace, "benchmark-team-two/" + last.hand], "team-two"]),
    "Pilot namespace/hand mismatch",
  );
  assert.ok(
    !fleet
      .prepare("SELECT 1 FROM attempts WHERE status='running' LIMIT 1")
      .get(),
    "A fleet worker is still running",
  );
  const attempts = fleet
    .prepare(
      "SELECT a.* FROM attempts a JOIN jobs j ON j.id=a.job WHERE j.scope=? ORDER BY a.started,a.id",
    )
    .all(scope);
  assert.ok(
    attempts.every((a) => a.worker === "team" && a.started >= firstMs),
    "Found non-team or out-of-cell attempts",
  );
  const target = attempts.filter((a) => a.job === last.id);
  const seat = fleet
    .prepare("SELECT hand,step,pause FROM seats WHERE scope=? AND seat=?")
    .get(scope, last.seat);
  assert.ok(
    seat?.hand === last.hand && seat.step === last.step,
    "Current seat no longer identifies the terminal job",
  );
  const actions = fleet
    .prepare(
      "SELECT o.* FROM operator_log o JOIN jobs j ON j.id=o.job WHERE j.scope=? ORDER BY o.rowid",
    )
    .all(scope);
  const authTable = record.extension
    ? "extension_recovery_authorizations"
    : "pilot_recovery_authorizations";
  const authRows = fleet
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(authTable)
    ? fleet
        .prepare(
          "SELECT * FROM " +
            authTable +
            " WHERE scope=? ORDER BY authorized_at",
        )
        .all(scope)
    : [];
  const auth = new Map(authRows.map((a) => [a.job_id, a]));
  assert.ok(
    authRows.every(
      (a) =>
        jobs.some((j) => j.id === a.job_id) &&
        a.hand_id === last.hand &&
        a.suite_id === suite.suiteId &&
        a.namespace === namespace &&
        a.intent === "retry" &&
        positiveInteger(a.authorized_at),
    ),
    "Recovery authorization or ledger scope mismatch",
  );
  const targetActions = actions.filter((o) => o.job === last.id);
  const retry = targetActions.at(-1);
  // A coordinator may have crashed after resolving the job and before dispatch.
  // Only an explicit idle retry newer than every prior completed worker qualifies.
  const queuedAfterRetry =
    last.state === "queued" &&
    retry?.action === "retry" &&
    (target.length > 0 ||
      (record.extension && auth.get(last.id)?.generation === 0)) &&
    target.every((a) => positiveInteger(a.finished) && a.finished <= retry.at);
  const seen = new Map();
  const unmatchedOperator = actions.some((o) => {
    const ordinal = seen.get(o.job) ?? 0;
    const approval = authRows.filter((a) => a.job_id === o.job)[ordinal];
    if (
      o.action !== "retry" ||
      !approval ||
      o.at < approval.authorized_at ||
      (!record.extension && ordinal > 0)
    )
      return true;
    seen.set(o.job, ordinal + 1);
    return (
      o.job !== last.id &&
      !jobs.some((j) => j.id === o.job && j.state === "accepted")
    );
  });
  let priorAuth = auth.get(last.id);
  // Extension generations are pinned to the number of physical worker attempts.
  // Restarting an unspent generation reuses its authorization. An exhausted
  // generation can advance only after both workers actually ended.
  const targetAuth = authRows.filter((a) => a.job_id === last.id);
  const newGeneration =
    record.extension &&
    priorAuth &&
    last.state === "failed" &&
    targetAuth.length < 3 &&
    targetActions.length === targetAuth.length &&
    target.length === priorAuth.generation + 2 &&
    target
      .slice(-2)
      .every((a) => a.finished >= a.started && a.started >= retry?.at);
  if (newGeneration) priorAuth = null;
  const budgetAdmission =
    record.extension &&
    last.state === "paused" &&
    seat.pause === "budget exhausted" &&
    target.length === 0 &&
    targetActions.length === 0;
  const conflict =
    (Boolean(seat.pause) && !budgetAdmission) ||
    unmatchedOperator ||
    (targetActions.length > 0 &&
      !queuedAfterRetry &&
      !newGeneration &&
      !(
        record.extension &&
        priorAuth?.generation === target.length &&
        targetActions.length + 1 === targetAuth.length
      )) ||
    Boolean(
      priorAuth && target.some((a) => a.started > priorAuth.authorized_at),
    );
  if (!conflict)
    assert.ok(
      (last.state === "failed" || queuedAfterRetry || budgetAdmission) &&
        (target.length > 0 || budgetAdmission || queuedAfterRetry) &&
        target.every((a) => positiveInteger(a.finished)),
      "Terminal job is not a finished failure or explicitly queued for retry",
    );
  const evidenceAttempts = record.extension
    ? pilotWitnesses(record.originalFleet, suite.suiteId)
    : attempts;
  const { requests, policy, witnesses, minimumRequestMicros } =
    providerEvidence(provider, suite, evidenceAttempts, record.extension);
  const audits = fleet
    .prepare(
      "SELECT 1 FROM sqlite_master WHERE type='table' AND name='pilot_zero_request_audit'",
    )
    .get()
    ? fleet
        .prepare(
          "SELECT attempt_id,evidence FROM pilot_zero_request_audit WHERE scope=?",
        )
        .all(scope)
    : [];
  for (const entry of audits) {
    const saved = JSON.parse(entry.evidence);
    const a = attempts.find((a) => a.id === entry.attempt_id);
    assert.ok(
      a?.actual === 0 &&
        a.status === saved.status &&
        a.reserved === saved.reserved &&
        saved.suiteId === suite.suiteId &&
        saved.fingerprint === policy.fingerprint &&
        requests.length >= saved.providerRows &&
        reservationHash(requests.slice(0, saved.providerRows)) ===
          saved.providerHash &&
        !requests.some((r) => inside(r, saved.windowUtcSeconds)),
      "Reconciliation audit does not match original attempt or provider history",
    );
  }
  const proposal = [];
  for (const a of attempts.filter((a) => a.actual === null)) {
    const w = window(a.started, a.finished);
    const hits = requests.filter((r) => inside(r, w)).map((r) => r.id);
    const detail = JSON.parse(a.detail ?? "null");
    const terminal =
      a.job === last.id &&
      a.status === "timeout" &&
      positiveInteger(a.pid) &&
      a.usage === null &&
      detail?.usage === null &&
      detail.kind === "team" &&
      detail.id === a.id &&
      detail.attemptId === a.id &&
      detail.status === a.status &&
      detail.respondedAt >= a.started &&
      detail.respondedAt <= a.finished &&
      w.to + 1 < Math.floor(Date.now() / 1000);
    proposal.push({
      attempt: a.id,
      job: a.job,
      status: a.status,
      reserved: a.reserved,
      started: a.started,
      finished: a.finished,
      windowUtcSeconds: w,
      providerRequestIds: hits,
      releasable: !conflict && terminal && hits.length === 0,
    });
  }
  const eligible = record.extension ? [] : proposal.filter((a) => a.releasable);
  if (apply && conflict)
    throw Error(
      "An operator decision exists for this hand; no changes applied",
    );
  if (apply && eligible.length) {
    fleet.exec(
      "CREATE TABLE IF NOT EXISTS pilot_zero_request_audit (attempt_id TEXT PRIMARY KEY, scope TEXT NOT NULL, evidence TEXT NOT NULL, recorded TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)",
    );
    const append = fleet.prepare(
      "INSERT INTO pilot_zero_request_audit(attempt_id,scope,evidence) VALUES(?,?,?)",
    );
    const settle = fleet.prepare(
      "UPDATE attempts SET actual=0 WHERE id=? AND actual IS NULL AND status='timeout' AND reserved=?",
    );
    const providerHash = reservationHash(requests);
    for (const a of eligible) {
      append.run(
        a.attempt,
        scope,
        JSON.stringify({
          ...a,
          method: "zero-provider-reservations-v1",
          suiteId: suite.suiteId,
          namespace,
          hand: last.hand,
          fingerprint: policy.fingerprint,
          witnesses,
          providerRows: requests.length,
          providerHash,
        }),
      );
      assert.equal(
        settle.run(a.attempt, a.reserved).changes,
        1,
        "Attempt changed during reconciliation",
      );
    }
  }
  const bounds =
    record.extension && !conflict
      ? boundExtensionHolds({
          fleet,
          scope,
          suiteId: suite.suiteId,
          fingerprint: policy.fingerprint,
          attempts,
          requests,
          windows: proposal,
          reservationHash,
          apply,
        })
      : [];
  const adjustments = [
    ...eligible.map((a) => ({ job: a.job, amount: a.reserved })),
    ...bounds.map((a) => ({ job: a.job, amount: a.original - a.bound })),
  ];
  const freed = adjustments.reduce((n, a) => n + a.amount, 0);
  const gameCap = fleet
    .prepare("SELECT cap FROM limits WHERE name=?")
    .get("game/" + last.hand)?.cap;
  const batchCap = fleet
    .prepare("SELECT cap FROM limits WHERE name='batch'")
    .get()?.cap;
  assert.equal(gameCap, micros(suite.limits.game));
  assert.equal(batchCap, micros(suite.limits.batch));
  const gameUsed = fleet
    .prepare(
      "SELECT coalesce(sum(coalesce(a.actual,a.reserved)),0) n FROM attempts a JOIN jobs j ON j.id=a.job WHERE j.hand=?",
    )
    .get(last.hand).n;
  const batchUsed = fleet
    .prepare(
      "SELECT coalesce(sum(coalesce(actual,reserved)),0) n FROM attempts",
    )
    .get().n;
  const remainingGameMicros = gameCap - gameUsed,
    potential = apply ? 0 : freed;
  const jobUsed = fleet
    .prepare(
      "SELECT coalesce(sum(coalesce(actual,reserved)),0) n FROM attempts WHERE job=?",
    )
    .get(last.id).n;
  const remainingJobMicros = micros(suite.limits.decision) - jobUsed;
  const projectedRemainingJobMicros =
    remainingJobMicros +
    (apply
      ? 0
      : adjustments
          .filter((a) => a.job === last.id)
          .reduce((n, a) => n + a.amount, 0));
  const share = Math.max(
    0,
    Math.floor(
      Math.min(
        projectedRemainingJobMicros,
        remainingGameMicros + potential,
        batchCap - batchUsed + potential,
      ) / 2,
    ),
  );
  const providerAvailableNanos =
    policy.cap - requests.reduce((n, r) => n + (r.charged ?? r.held), 0);
  const canRetry =
    !conflict &&
    share >= minimumRequestMicros &&
    providerAvailableNanos >= 2 * minimumRequestMicros * 1000;
  let authorizedAt = priorAuth?.authorized_at ?? null;
  if (apply && canRetry && !priorAuth) {
    if (record.extension)
      fleet.exec(
        "CREATE TABLE IF NOT EXISTS extension_recovery_authorizations (job_id TEXT NOT NULL, scope TEXT NOT NULL, hand_id TEXT NOT NULL, suite_id TEXT NOT NULL, namespace TEXT NOT NULL, intent TEXT NOT NULL, authorized_at INTEGER NOT NULL, generation INTEGER NOT NULL, PRIMARY KEY(job_id,generation))",
      );
    else
      fleet.exec(
        "CREATE TABLE IF NOT EXISTS pilot_recovery_authorizations (job_id TEXT PRIMARY KEY, scope TEXT NOT NULL, hand_id TEXT NOT NULL, suite_id TEXT NOT NULL, namespace TEXT NOT NULL, intent TEXT NOT NULL, authorized_at INTEGER NOT NULL)",
      );
    authorizedAt = Date.now();
    if (record.extension)
      fleet
        .prepare(
          "INSERT INTO extension_recovery_authorizations VALUES(?,?,?,?,?,'retry',?,?)",
        )
        .run(
          last.id,
          scope,
          last.hand,
          suite.suiteId,
          namespace,
          authorizedAt,
          target.length,
        );
    else
      fleet
        .prepare(
          "INSERT INTO pilot_recovery_authorizations(job_id,scope,hand_id,suite_id,namespace,intent,authorized_at) VALUES(?,?,?,?,?,'retry',?)",
        )
        .run(last.id, scope, last.hand, suite.suiteId, namespace, authorizedAt);
  }
  return {
    applied: apply,
    handId: last.hand,
    jobId: last.id,
    jobState: last.state,
    queuedAfterRetry,
    step: last.step,
    operatorConflict: conflict,
    applicable: adjustments.length > 0,
    bounds,
    releasedMicros: apply ? freed : 0,
    releasableMicros: freed,
    remainingGameMicros,
    projectedRemainingGameMicros: remainingGameMicros + potential,
    remainingJobMicros,
    projectedRemainingJobMicros,
    perWorkerRoomMicros: share,
    minimumRequestMicros,
    providerAvailableNanos,
    canRetry,
    authorizedAt,
    priorAuditCount: audits.length,
    witnesses,
    attempts: proposal,
  };
}

/** Preview by default. The caller can hold the pilot writer lock across this and
 * its recovery action. This function only locks/updates the fleet database and
 * holds a read snapshot on the original provider ledger until the fleet commit.
 */
export async function reconcilePilot({
  root = repoRoot,
  cell = "deal-01-rotation-0",
  apply = false,
  extension = false,
} = {}) {
  const record = await records(await realpath(root), cell, extension);
  const provider = new DatabaseSync(record.providerPath, { readOnly: true });
  try {
    provider.exec("PRAGMA query_only=ON; PRAGMA busy_timeout=5000; BEGIN");
    const fleet = new DatabaseSync(record.fleetPath, { readOnly: !apply });
    try {
      fleet.exec("PRAGMA busy_timeout=5000");
      fleet.exec(apply ? "BEGIN IMMEDIATE" : "BEGIN");
      const result = inspect(fleet, provider, record, apply);
      fleet.exec("COMMIT");
      return result;
    } finally {
      fleet.close();
    }
  } finally {
    provider.close();
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  try {
    const { values: v } = parseArgs({
      options: {
        check: { type: "boolean" },
        apply: { type: "boolean" },
        cell: { type: "string" },
      },
    });
    assert.ok(!(v.check && v.apply), "Choose --check or --apply");
    console.log(
      JSON.stringify(
        await reconcilePilot({ apply: v.apply, cell: v.cell }),
        null,
        2,
      ),
    );
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
