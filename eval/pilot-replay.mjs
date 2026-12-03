/** Recover a receipted Simple pilot prefix before starting any seat processes. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { act, deal, key, options } from "../game/lib/engine.js";
import { playerView } from "../game/lib/player-view.js";
import { roundRecord } from "../game/lib/round-record.js";
import { legalProposal, moveOf } from "./archive.mjs";
import { cellName } from "./benchmark.mjs";
import { takeTurn } from "./benchmark-round.mjs";
import { createCandidateClient, simpleMove } from "./benchmark-seat.mjs";
import { roundSeed } from "./benchmark-suite.mjs";
import { evaluateTrial } from "./evaluate.mjs";
import { seededWall } from "./seeded-wall.mjs";
import { lineupFor, verifyRound } from "./tournament.mjs";

const sha = (x) => createHash("sha256").update(JSON.stringify(x)).digest("hex");
const harnessDir = fileURLToPath(new URL("../harness/", import.meta.url));
const pickActor = (game) =>
  game.players.findIndex((_, seat) => options(game, seat).length);

/** The extension fills unplayed cells of the same frozen 25-by-four schedule. */
export function extensionCell(suite, { matchIndex, roundIndex }) {
  return (
    Number.isInteger(matchIndex) &&
    matchIndex >= 0 &&
    matchIndex < 25 &&
    Number.isInteger(roundIndex) &&
    roundIndex >= 0 &&
    roundIndex < 4 &&
    suite.rotations[matchIndex] !== roundIndex
  );
}

function journal(path, namespace, seat, suite, extension) {
  const conn = new DatabaseSync(path, { readOnly: true });
  try {
    conn.exec("BEGIN");
    const rows = conn
      .prepare(
        "SELECT seats.* FROM seats JOIN scope_info USING(scope) WHERE namespace=? AND mode=?",
      )
      .all(namespace, suite.candidate.id);
    assert.equal(rows.length, 1, "Ambiguous or missing original hand");
    const row = rows[0],
      hand = row.hand,
      scope = row.scope;
    assert.equal(row.seat, seat);
    assert.equal(
      scope,
      sha([
        [namespace, "benchmark-" + suite.candidate.id + "/" + hand],
        suite.candidate.id,
      ]),
      "Wrong original controller scope",
    );
    const views = conn
      .prepare(
        "SELECT step,view FROM views WHERE scope=? AND seat=? AND hand=? ORDER BY step",
      )
      .all(scope, seat, hand);
    const jobs = conn
      .prepare(
        "SELECT * FROM jobs WHERE scope=? AND seat=? AND hand=? ORDER BY step",
      )
      .all(scope, seat, hand);
    const attempts = conn
      .prepare(
        "SELECT a.* FROM attempts a JOIN jobs j ON j.id=a.job WHERE j.scope=? AND j.seat=? AND j.hand=? ORDER BY a.started,a.id",
      )
      .all(scope, seat, hand);
    for (const [name, usd] of [
      ["batch", suite.limits.batch],
      ["game/" + hand, suite.limits.game],
    ]) {
      const limit = conn
        .prepare("SELECT cap FROM limits WHERE name=?")
        .get(name);
      // The controller creates the cap at the first metered worker pair.
      if (extension && !limit && !attempts.length) continue;
      assert.equal(
        limit?.cap,
        Math.round(usd * 1e6),
        "Original budget cap differs: " + name,
      );
    }
    const between =
      extension &&
      !row.pause &&
      jobs.every(
        (j) => j.state === "accepted" && j.result && j.receipt && !j.owner,
      );
    const frontier = between
      ? { id: null, step: row.step, state: "between" }
      : jobs.at(-1);
    assert.ok(
      frontier &&
        frontier.step === row.step &&
        !frontier.owner &&
        !frontier.receipt &&
        (between ||
          (!frontier.result &&
            (["queued", "failed"].includes(frontier.state) ||
              (extension &&
                frontier.state === "paused" &&
                row.pause === "budget exhausted"))) ||
          (extension &&
            frontier.result &&
            frontier.state === "ready" &&
            !row.pause)),
      "No unowned unfinished candidate frontier",
    );
    if (frontier.state === "queued")
      assert.ok(
        conn
          .prepare("SELECT 1 FROM operator_log WHERE job=? AND action='retry'")
          .get(frontier.id),
        "Missing recorded operator retry",
      );
    assert.ok(
      !jobs
        .slice(0, -1)
        .some(
          (j) => j.state !== "accepted" || !j.receipt || !j.result || j.owner,
        ),
      "Missing original accepted result or receipt",
    );
    assert.ok(
      !attempts.some((a) => a.status === "running"),
      "A worker attempt is still live",
    );
    assert.ok(
      views.length === row.step + 1 && views.every((v, i) => v.step === i),
      "Missing or out-of-order candidate snapshots",
    );
    return {
      scope,
      hand,
      frontier,
      pause: row.pause,
      jobs,
      attempts,
      views: views.map((r) => JSON.parse(r.view)),
    };
  } finally {
    conn.close();
  }
}

/** Verify using the same seat-view allowlist and anonymization used by the fleet. */
function verifyViews(
  python,
  seat,
  rawViews,
  storedViews,
  allowMismatch = false,
) {
  const script = [
    "import json, sys",
    "from mahjong_harness.fleet_protocol import public_view",
    "seat, rows = json.load(sys.stdin)",
    "for index, (raw, saved) in enumerate(rows):",
    "    if public_view(seat, raw) != saved:",
    "        print('Saved view differs at step ' + str(index), file=sys.stderr)",
    "        sys.exit(17)",
  ].join("\n");
  const pairs = storedViews.map((v, i) => [rawViews[i], v]);
  const check = spawnSync(python, ["-B", "-c", script], {
    cwd: harnessDir,
    input: JSON.stringify([seat, pairs]),
    encoding: "utf8",
    timeout: 30000,
  });
  if (check.error) throw check.error;
  if (allowMismatch && check.status === 17) return false;
  assert.equal(
    check.status,
    0,
    check.stderr || "Stored seat snapshots did not replay",
  );
  return true;
}

function verifiedWorkerResult(job, stored) {
  const result = JSON.parse(job.result);
  assert.equal(result.actionId, job.id);
  assert.deepEqual(result.controller?.move, result.move);
  assert.ok(Array.isArray(result.workers));
  const attempts = stored.attempts.filter((x) => x.job === job.id);
  const byId = new Map(attempts.map((x) => [x.id, x]));
  assert.equal(
    new Set(result.workers.map((w) => w.id)).size,
    result.workers.length,
  );
  for (const worker of result.workers) {
    const original = byId.get(worker.id);
    assert.ok(
      original &&
        worker.attemptId === original.id &&
        worker.status === original.status,
      "Missing original worker attempt",
    );
    assert.deepEqual(
      JSON.parse(original.detail),
      worker,
      "Stored worker proposal differs",
    );
  }
  return {
    result,
    workerTimings: attempts.map(({ id, started, finished }) => ({
      id,
      started,
      finished,
    })),
  };
}

function acceptedReply(job, stored, token, seat) {
  const receipt = JSON.parse(job.receipt);
  assert.deepEqual(
    receipt,
    {
      actionId: job.id,
      gameId: job.hand,
      key: token,
      seat,
      status: "accepted",
    },
    "Stored receipt does not identify this decision",
  );
  return { ...verifiedWorkerResult(job, stored), receipt };
}

/** No provider clients are created here. Unrecorded historical timings stay unknown. */
export function recoverPilotPrefix({
  suite,
  cell,
  db,
  marker,
  python = suite.candidate.command[0],
  extension = false,
}) {
  const { suiteId, ...spec } = suite;
  assert.equal(sha(spec), suiteId, "Pilot suite fingerprint differs");
  assert.equal(suite.format, "simple-team-pilot-v1");
  assert.equal(suite.opponent.kind, "simple");
  assert.equal(suite.candidate.kind, "command");
  assert.equal(suite.candidate.id, "team-two");
  if (extension)
    assert.ok(extensionCell(suite, cell), "Not an unplayed extension cell");
  else assert.equal(suite.rotations[cell.matchIndex], cell.roundIndex);
  assert.equal(marker.suiteId, suiteId);
  assert.equal(marker.matchIndex, cell.matchIndex);
  assert.equal(marker.roundIndex, cell.roundIndex);
  const start = Date.parse(marker.startedAt);
  assert.ok(Number.isFinite(start), "Missing original dispatch time");
  const { participants, dealer, seat, candidate } = lineupFor(
    "fixed",
    [suite.candidate],
    suite.opponent,
    cell.matchIndex,
    cell.roundIndex,
  );
  const namespace = suiteId + "/" + cellName(cell);
  const saved = journal(db, namespace, seat, suite, extension);
  const seed = roundSeed(suite, cell.matchIndex),
    names = participants.map((_, i) => "Seat" + i);
  const game = deal(names, dealer, (i) => seededWall(seed, i));
  game.id = saved.hand;
  const jobs = new Map(saved.jobs.map((j) => [j.step, j])),
    rawViews = [],
    tableTrace = [],
    used = new Set();
  const frontier = {
    jobId: saved.frontier.id,
    gameId: game.id,
    seat,
    step: saved.frontier.step,
    state: saved.frontier.state,
    pause: saved.pause,
  };
  const between = frontier.state === "between";
  while (true) {
    const actor = pickActor(game),
      step = game.step,
      storedView = saved.views[step];
    assert.ok(
      actor >= 0 && storedView && step <= frontier.step,
      "Replay passed the unfinished frontier",
    );
    const token = key(game),
      view = playerView(game, actor);
    rawViews[step] = structuredClone(
      playerView(game, seat, actor === seat ? storedView.deadline : undefined),
    );
    // At exchange and missing-suit selection several actors share one step.
    // Find the last saved observation exactly before sending any new frames.
    const lastFrame =
      between &&
      step === frontier.step &&
      verifyViews(python, seat, [rawViews[step]], [storedView], true);
    if (lastFrame && used.size === jobs.size) break;
    if (!between && actor === seat && step === frontier.step) {
      if (frontier.state === "ready") {
        const { result } = verifiedWorkerResult(saved.frontier, saved);
        assert.ok(
          ["fleet", "gate", "fixed"].includes(result.controller.source) &&
            !result.fallback &&
            legalProposal(result.move, view, actor),
          "Original cached decision is invalid",
        );
      }
      break;
    }
    const attempt = {
      gameId: game.id,
      seat: actor,
      key: token,
      attemptId: "1",
      status: "accepted",
      human: false,
      simulatedInput: false,
      startedAt: null,
      submittedAt: null,
      respondedAt: null,
      deadlineAt: null,
    };
    if (actor === seat) {
      const job = jobs.get(step);
      assert.ok(
        job && !used.has(job.id),
        "No unique receipt for historical candidate choice",
      );
      const { result, receipt, workerTimings } = acceptedReply(
        job,
        saved,
        token,
        actor,
      );
      Object.assign(attempt, {
        ...result,
        receipt,
        workerTimings,
        recoveredFrom: "fleet.sqlite3",
      });
      if (Number.isFinite(storedView.deadline)) {
        attempt.deadlineAt = storedView.deadline;
        attempt.startedAt = storedView.deadline - suite.decisionMs;
      }
      used.add(job.id);
    } else {
      const move = simpleMove(view, actor);
      Object.assign(attempt, {
        controller: { move },
        workers: [],
        usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
        fallback: false,
        recoveredFrom: "deterministic Simple replay",
      });
    }
    const move = attempt.controller.move;
    assert.ok(legalProposal(move, view, actor), "Recovered move is not legal");
    act(game, actor, { ...moveOf(move, view.phase), key: token });
    game.decisions.at(-1).attemptId = attempt.attemptId;
    if (attempt.actionId) game.decisions.at(-1).actionId = attempt.actionId;
    tableTrace.push(attempt);
    // The caller may have died immediately after confirming this move. Its
    // receipt is durable even if the next observation has not been delivered.
    if (lastFrame && actor === seat && used.size === jobs.size) break;
  }
  assert.equal(
    used.size,
    saved.jobs.length - (between ? 0 : 1),
    "Unused historical decision",
  );
  if (between) frontier.step = game.step;
  verifyViews(python, seat, rawViews, saved.views);
  // Archive wall order is exact. Historical wall-opening times were in memory.
  for (const opening of game.openings) opening.time = null;
  const manifest = {
    trialId: "benchmark-" + game.id,
    gameId: game.id,
    rulesVersion: game.version,
    suiteId,
    matchIndex: cell.matchIndex,
    roundIndex: cell.roundIndex,
    configuration: candidate.id,
    candidateId: candidate.id,
    baseline: false,
    revision: candidate.revision,
    candidate: { seat, account: names[seat] },
    opponents: participants.flatMap((p, s) =>
      s === seat ? [] : [{ seat: s, account: names[s], version: p.revision }],
    ),
    seed,
    dealer,
    seatRotation: seat,
    model: candidate.model ?? null,
    promptRevision: candidate.promptRevision ?? "none",
    settings: candidate.settings ?? {},
    limits: { decisionMs: suite.decisionMs, costUsd: null },
    participants: participants.map((p, s) => ({
      seat: s,
      id: p.id,
      revision: p.revision,
    })),
    recovery: {
      frontierStep: frontier.step,
      frontierDecisionIndex: game.decisions.length + 1,
      acceptedFleetReceipts: used.size,
      originalDispatchAt: marker.startedAt,
      priorFrontierAttempts: saved.attempts
        .filter((a) => a.job === frontier.jobId)
        .map((a) => ({
          attemptId: a.id,
          status: a.status,
          startedAt: a.started,
          finishedAt: a.finished,
          usage: a.usage ? JSON.parse(a.usage) : null,
          reservedMicroUsd: a.reserved ?? null,
          actualMicroUsd: a.actual ?? null,
        })),
      timing:
        "Round start uses original dispatch time. Historical arena submission and wall-opening times were not persisted.",
    },
  };
  verifyRound(
    suite,
    { participants, candidate, seat, dealer },
    { game },
    manifest,
    seed,
    cell.matchIndex,
    cell.roundIndex,
  );
  return {
    game,
    manifest,
    tableTrace,
    start,
    frontier,
    namespace,
    seed,
    participants,
    candidate,
    dealer,
    seat,
  };
}

/** Continue from the original failed job after its existing journal records an explicit retry. */
export async function continuePilotRound({
  suite,
  cell,
  db,
  marker,
  python = suite.candidate.command[0],
  createClient = createCandidateClient,
  extension = false,
}) {
  const prefix = recoverPilotPrefix({
    suite,
    cell,
    db,
    marker,
    python,
    extension,
  });
  const { game, manifest, tableTrace, frontier, participants, seat } = prefix;
  assert.ok(
    frontier.state === "queued" ||
      (extension && ["ready", "between"].includes(frontier.state)),
    "The original failed decision needs a recorded retry",
  );
  assert.ok(!frontier.pause, "Original controller remains paused");
  assert.ok(
    process.env.FLEET_DB && resolve(process.env.FLEET_DB) === resolve(db),
    "Use the original fleet journal",
  );
  assert.equal(
    process.env.FLEET_NAMESPACE,
    prefix.namespace,
    "Use the original hand namespace",
  );
  assert.equal(process.env.FLEET_SHARE_FRIDAY_BUDGET, "1");
  assert.equal(
    process.env.FLEET_TEAM_FINGERPRINT,
    suite.candidate.settings.workerRuntime,
  );
  for (const k of ["batch", "game", "decision"])
    assert.equal(
      Number(process.env["FLEET_" + k.toUpperCase() + "_USD"]),
      suite.limits[k],
      "Original fleet budget differs",
    );
  assert.equal(Number(process.env.FLEET_TIMEOUT_MS), suite.timeoutMs);
  const clients = [];
  async function notify(s) {
    return clients[s].request(
      { seat: s, view: playerView(game, s), choose: false },
      { signal: AbortSignal.timeout(60000) },
    );
  }
  try {
    for (const p of participants)
      clients.push(createClient({ candidate: p, python }));
    while (game.phase !== "finished") {
      const actor = pickActor(game);
      assert.ok(actor >= 0, "No active decision");
      await Promise.all(
        clients.map((_, s) => (s === actor ? null : notify(s))),
      );
      await takeTurn({
        game,
        actor,
        client: clients[actor],
        candidate: participants[actor],
        candidateSeat: seat,
        decisionMs: suite.decisionMs,
        trace: tableTrace,
        allParticipants: true,
      });
      if (
        frontier.jobId &&
        game.decisions.length === manifest.recovery.frontierDecisionIndex
      )
        assert.equal(
          tableTrace.at(-1).actionId,
          frontier.jobId,
          "New job at original frontier",
        );
    }
    await Promise.all(clients.map((_, s) => notify(s)));
  } finally {
    for (const client of clients) client.close();
  }
  return completedRound(prefix, suite, cell);
}

async function completedRound(prefix, suite, cell) {
  const { game, manifest, tableTrace, seat, start } = prefix;
  assert.equal(game.phase, "finished", "Cannot archive an unfinished hand");
  const archive = { record: roundRecord(game, 0, start, Date.now()), game };
  verifyRound(
    suite,
    prefix,
    archive,
    manifest,
    prefix.seed,
    cell.matchIndex,
    cell.roundIndex,
  );
  const trace = tableTrace.filter((t) => t.seat === seat),
    report = await evaluateTrial({ archive, manifest, trace });
  assert.ok(
    report.ledgerVerified && report.replay.verified,
    report.replay.error ?? "Score reconciliation failed",
  );
  return { archive, manifest, trace, tableTrace, report };
}

/** A completed table can lose its files after play. Reapply verified receipts
 * and the deterministic opponents only. Return null at the first new candidate
 * decision, before creating any seat client or changing either budget ledger. */
export async function finishRecordedExtensionRound(
  { suite, cell, db, marker, python },
  replayed,
) {
  const prefix =
    replayed ??
    recoverPilotPrefix({ suite, cell, db, marker, python, extension: true });
  if (prefix.frontier.state !== "between") return null;
  const { seat, dealer, seed, participants } = prefix;
  const game = deal(
    prefix.game.players.map((p) => p.name),
    dealer,
    (i) => seededWall(seed, i),
  );
  Object.assign(game, structuredClone(prefix.game));
  const tableTrace = prefix.tableTrace.slice();
  let remainingSimpleMoves = 0;
  while (game.phase !== "finished") {
    const actor = pickActor(game);
    assert.ok(actor >= 0, "No active decision before settlement");
    if (actor === seat) return null;
    assert.equal(
      participants[actor].kind,
      "simple",
      "Unrecorded opponent cannot be replayed offline",
    );
    const view = playerView(game, actor),
      move = simpleMove(view, actor),
      token = key(game);
    assert.ok(legalProposal(move, view, actor));
    act(game, actor, { ...moveOf(move, view.phase), key: token });
    game.decisions.at(-1).attemptId = "1";
    tableTrace.push({
      gameId: game.id,
      seat: actor,
      key: token,
      attemptId: "1",
      status: "accepted",
      human: false,
      simulatedInput: false,
      startedAt: null,
      submittedAt: null,
      respondedAt: null,
      deadlineAt: null,
      controller: { move },
      workers: [],
      usage: { inputTokens: 0, outputTokens: 0, costUsd: 0 },
      fallback: false,
      recoveredFrom: "deterministic Simple replay",
    });
    remainingSimpleMoves++;
  }
  const manifest = structuredClone(prefix.manifest);
  Object.assign(manifest.recovery, {
    completedOffline: true,
    remainingSimpleMoves,
    endTimeSource:
      "Archive finalization time; the original arena finish timestamp was not persisted.",
  });
  return completedRound({ ...prefix, game, manifest, tableTrace }, suite, cell);
}
