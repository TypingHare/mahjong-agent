import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { act, deal, key, options } from "../../game/lib/engine.js";
import { playerView } from "../../game/lib/player-view.js";
import { simpleMove } from "../benchmark-seat.mjs";
import { roundSeed } from "../benchmark-suite.mjs";
import {
  continuePilotRound,
  finishRecordedExtensionRound,
  recoverPilotPrefix,
} from "../pilot-replay.mjs";
import { seededWall } from "../seeded-wall.mjs";

const digest = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const zero = { inputTokens: 0, outputTokens: 0, costUsd: 0 };
const python = process.env.PYTHON ?? "python";

function project(snapshots) {
  const projection = spawnSync(
    python,
    [
      "-B",
      "-c",
      "import sys,json;from mahjong_harness.fleet_protocol import public_view; print(json.dumps([public_view(0,v) for v in json.load(sys.stdin)]))",
    ],
    {
      cwd: fileURLToPath(new URL("../../harness/", import.meta.url)),
      input: JSON.stringify(snapshots),
      encoding: "utf8",
    },
  );
  assert.equal(projection.status, 0, projection.stderr);
  return JSON.parse(projection.stdout);
}

async function fixture(t, pilotRotation = 0) {
  const dir = await mkdtemp(join(tmpdir(), "mahjong-prefix-"));
  const db = join(dir, "fleet.sqlite3");
  const config = {
    format: "simple-team-pilot-v1",
    rulesVersion: "sichuan-blood-battle-3",
    privateSeed: "test",
    candidate: {
      id: "team-two",
      kind: "command",
      revision: "test",
      command: [python],
      settings: { workers: 2, workerRuntime: "test" },
    },
    opponent: { id: "simple", kind: "simple", revision: "test" },
    rotations: [pilotRotation],
    decisionMs: 60000,
    timeoutMs: 14000,
    limits: { batch: 20, game: 1, decision: 0.65 },
  };
  const suite = { ...config, suiteId: digest(config) },
    cell = { matchIndex: 0, roundIndex: 0 };
  const namespace = suite.suiteId + "/deal-01-rotation-0";
  const game = deal(["Seat0", "Seat1", "Seat2", "Seat3"], 0, (i) =>
    seededWall(roundSeed(suite, 0), i),
  );
  const scope = digest([
    [namespace, "benchmark-team-two/" + game.id],
    "team-two",
  ]);
  const startedAt = new Date().toISOString(),
    marker = { ...cell, suiteId: suite.suiteId, status: "failed", startedAt };
  const conn = new DatabaseSync(db);
  t.after(async () => {
    conn.close();
    await rm(dir, { recursive: true, force: true });
  });
  conn.exec(`
    CREATE TABLE seats(scope TEXT,seat INTEGER,hand TEXT,step INTEGER,pause TEXT);
    CREATE TABLE scope_info(scope TEXT,namespace TEXT,mode TEXT);
    CREATE TABLE limits(name TEXT,cap INTEGER);
    CREATE TABLE views(scope TEXT,seat INTEGER,hand TEXT,step INTEGER,view TEXT);
    CREATE TABLE jobs(scope TEXT,seat INTEGER,hand TEXT,step INTEGER,id TEXT,state TEXT,result TEXT,receipt TEXT,owner TEXT);
    CREATE TABLE attempts(job TEXT,id TEXT,started INTEGER,finished INTEGER,status TEXT,detail TEXT);
    CREATE TABLE operator_log(job TEXT,action TEXT,at INTEGER);
  `);
  conn
    .prepare("INSERT INTO scope_info VALUES(?,?,?)")
    .run(scope, namespace, "team-two");
  conn.prepare("INSERT INTO limits VALUES(?,?)").run("batch", 20000000);
  conn
    .prepare("INSERT INTO limits VALUES(?,?)")
    .run("game/" + game.id, 1000000);
  const snapshots = [],
    receipts = [],
    prefixKeys = new Set();
  let step;
  // Two original candidate actions accepted; the third one lost its workers.
  for (;;) {
    const actor = game.players.findIndex((_, i) => options(game, i).length);
    step = game.step;
    snapshots[step] = structuredClone(playerView(game, 0));
    if (actor === 0 && receipts.length === 2) break;
    const move = simpleMove(playerView(game, actor), actor),
      token = key(game);
    if (actor === 0) {
      const id = "job-" + step,
        receipt = {
          actionId: id,
          gameId: game.id,
          seat: 0,
          key: token,
          status: "accepted",
        };
      const result = {
        actionId: id,
        move,
        controller: { source: "fleet", move },
        fallback: false,
        workers: [],
        usage: zero,
      };
      conn
        .prepare("INSERT INTO jobs VALUES(?,0,?,?,?,'accepted',?,?,NULL)")
        .run(
          scope,
          game.id,
          step,
          id,
          JSON.stringify(result),
          JSON.stringify(receipt),
        );
      receipts.push(receipt);
      prefixKeys.add(token);
    }
    act(game, actor, { ...move, key: token });
  }
  project(snapshots).forEach((v, i) =>
    conn
      .prepare("INSERT INTO views VALUES(?,0,?,?,?)")
      .run(scope, game.id, i, JSON.stringify(v)),
  );
  conn
    .prepare("INSERT INTO seats VALUES(?,0,?,?,NULL)")
    .run(scope, game.id, step);
  conn
    .prepare("INSERT INTO jobs VALUES(?,0,?,?,?,'failed',NULL,NULL,NULL)")
    .run(scope, game.id, step, "job-" + step);
  const args = { suite, marker, cell, db, python };
  return {
    conn,
    args,
    namespace,
    scope,
    prefixKeys,
    receipts,
    step,
    originalId: game.id,
  };
}

test("only the unplayed suffix is dispatched under the original hand and receipts", async (t) => {
  const {
    conn,
    args,
    namespace,
    scope,
    prefixKeys,
    receipts,
    step,
    originalId,
  } = await fixture(t);
  const first = recoverPilotPrefix(args);
  assert.equal(first.game.id, originalId);
  assert.equal(first.frontier.step, step);
  const prefix = first.tableTrace.filter((r) => r.seat === 0);
  assert.deepEqual(
    prefix.map((r) => r.receipt),
    receipts,
  );
  assert.ok(prefix.every((r) => r.submittedAt === null));
  const injected = ({ candidate }) => ({
    request(req) {
      if (req.receipt || !req.choose) return {};
      let move = simpleMove(req.view, req.seat);
      if (candidate.id === "simple") return { move, usage: zero };
      assert.ok(!prefixKeys.has(req.view.key));
      return {
        move,
        actionId: "job-" + req.view.key.split("/").at(-1),
        controller: { source: "gate", move },
        workers: [],
        usage: zero,
        fallback: false,
      };
    },
    close() {},
  });
  await assert.rejects(
    continuePilotRound({ ...args, createClient: injected }),
    /recorded retry/,
  );
  const env = {
    FLEET_DB: args.db,
    FLEET_NAMESPACE: namespace,
    FLEET_SHARE_FRIDAY_BUDGET: "1",
    FLEET_TEAM_FINGERPRINT: "test",
    FLEET_TIMEOUT_MS: "14000",
    FLEET_BATCH_USD: "20",
    FLEET_GAME_USD: "1",
    FLEET_DECISION_USD: "0.65",
  };
  for (const [k, v] of Object.entries(env)) {
    const old = process.env[k];
    process.env[k] = v;
    t.after(() => {
      if (old === undefined) delete process.env[k];
      else process.env[k] = old;
    });
  }
  const jobId = first.frontier.jobId;
  conn.prepare("UPDATE jobs SET state='queued' WHERE id=?").run(jobId);
  conn.prepare("INSERT INTO operator_log VALUES(?,'retry',1)").run(jobId);
  const result = await continuePilotRound({ ...args, createClient: injected });
  assert.equal(result.archive.game.id, originalId);
  assert.ok(result.report.replay.verified && result.report.ledgerVerified);
  assert.deepEqual(
    result.trace.slice(0, 2).map((r) => r.receipt),
    receipts,
  );
  assert.equal(result.trace[2].actionId, jobId);
  assert.ok(result.tableTrace.length > result.trace.length);

  // Model a second interruption after that recovered decision cleared. Store
  // the next visible snapshots, its new accepted receipt and a later failed
  // job under the same hand. Neither dispatch may be repeated.
  const continued = result.trace[2],
    next = result.trace[3];
  const accepted = {
    actionId: continued.actionId,
    move: continued.controller.move,
    controller: continued.controller,
    workers: continued.workers,
    usage: continued.usage,
    fallback: continued.fallback,
  };
  conn
    .prepare("UPDATE jobs SET state='accepted',receipt=?,result=? WHERE id=?")
    .run(
      JSON.stringify(continued.receipt),
      JSON.stringify(accepted),
      continued.actionId,
    );
  const resumedBoard = first.game;
  const suffixViews = new Map();
  for (const decision of result.archive.game.decisions.slice(
    first.tableTrace.length,
  )) {
    const at = resumedBoard.step;
    suffixViews.set(at, structuredClone(playerView(resumedBoard, 0)));
    if (decision.seat === 0 && decision.key === next.key) break;
    act(resumedBoard, decision.seat, decision);
  }
  const steps = [...suffixViews.keys()];
  const normalized = project([...suffixViews.values()]);
  for (const [i, at] of steps.entries()) {
    conn.prepare("DELETE FROM views WHERE step=?").run(at);
    conn
      .prepare("INSERT INTO views VALUES(?,0,?,?,?)")
      .run(scope, originalId, at, JSON.stringify(normalized[i]));
  }
  const nextStep = resumedBoard.step,
    nextId = "job-" + nextStep;
  conn.prepare("UPDATE seats SET step=?").run(nextStep);
  conn
    .prepare("INSERT INTO jobs VALUES(?,0,?,?,?,'failed',NULL,NULL,NULL)")
    .run(scope, originalId, nextStep, nextId);
  const later = recoverPilotPrefix(args);
  assert.equal(later.frontier.jobId, nextId);
  assert.equal(later.manifest.recovery.acceptedFleetReceipts, 3);
  prefixKeys.add(continued.key);
  conn.prepare("UPDATE jobs SET state='queued' WHERE id=?").run(nextId);
  conn.prepare("INSERT INTO operator_log VALUES(?,'retry',2)").run(nextId);
  const twice = await continuePilotRound({ ...args, createClient: injected });
  assert.deepEqual(
    twice.trace.map((x) => x.receipt),
    result.trace.map((x) => x.receipt),
  );
  assert.deepEqual(twice.archive.record.scores, result.archive.record.scores);
});

test("a mismatched private view, cap or receipt stops recovery before any dispatch", async (t) => {
  const { conn, args, receipts } = await fixture(t);
  conn.exec(
    "UPDATE views SET view=json_set(view,'$.remaining',1000) WHERE step=0",
  );
  assert.throws(() => recoverPilotPrefix(args), /Saved view differs/);
  conn.exec("UPDATE limits SET cap=0 WHERE name='batch'");
  assert.throws(() => recoverPilotPrefix(args), /Original budget cap/);
  conn.exec("UPDATE limits SET cap=20000000 WHERE name='batch'");
  conn
    .prepare("UPDATE jobs SET receipt=json_set(receipt,'$.seat',2) WHERE id=?")
    .run(receipts[0].actionId);
  assert.throws(() => recoverPilotPrefix(args), /Stored receipt/);
});

test("the extension can resubmit a verified cached decision after a seat crashes before confirmation", async (t) => {
  const { conn, args } = await fixture(t, 1);
  const context = { ...args, extension: true };
  assert.throws(() => recoverPilotPrefix(args));
  const { game, seat, frontier } = recoverPilotPrefix(context);
  const move = simpleMove(playerView(game, seat), seat);
  const result = {
    actionId: frontier.jobId,
    move,
    controller: { source: "fixed", move },
    workers: [],
    usage: zero,
  };
  conn
    .prepare("UPDATE jobs SET state='ready',result=? WHERE id=?")
    .run(JSON.stringify(result), frontier.jobId);
  assert.equal(recoverPilotPrefix(context).frontier.state, "ready");
  result.move = { type: "invented" };
  conn
    .prepare("UPDATE jobs SET result=? WHERE id=?")
    .run(JSON.stringify(result), frontier.jobId);
  assert.throws(() => recoverPilotPrefix(context));
});

test("the same extension hand can restart after the last receipt and before the next job exists", async (t) => {
  const { conn, args, receipts } = await fixture(t, 1);
  const context = { ...args, extension: true };
  const pending = recoverPilotPrefix(context);
  conn.exec("DELETE FROM jobs WHERE state='failed'");
  const between = recoverPilotPrefix(context);
  assert.equal(between.frontier.state, "between");
  assert.equal(between.game.id, pending.game.id);
  assert.equal(
    between.manifest.recovery.acceptedFleetReceipts,
    receipts.length,
  );
  assert.deepEqual(between.game.decisions, pending.game.decisions);
  const last = receipts.at(-1);
  const game = deal(["Seat0", "Seat1", "Seat2", "Seat3"], 0, (i) =>
    seededWall(roundSeed(args.suite, 0), i),
  );
  game.id = pending.game.id;
  for (const d of pending.game.decisions) {
    if (d.actionId === last.actionId) break;
    act(game, d.seat, d);
  }
  const step = game.step,
    snapshot = project([playerView(game, 0)])[0];
  conn.prepare("DELETE FROM views WHERE step>?").run(step);
  conn
    .prepare("UPDATE views SET view=? WHERE step=?")
    .run(JSON.stringify(snapshot), step);
  conn.prepare("UPDATE seats SET step=?").run(step);
  const justConfirmed = recoverPilotPrefix(context);
  assert.equal(justConfirmed.game.decisions.at(-1).actionId, last.actionId);
  assert.equal(justConfirmed.game.decisions.length, game.decisions.length + 1);
});

test("a completed game lost before saving is finalized offline only if every candidate choice is receipted", async (t) => {
  const { conn, args, originalId, scope } = await fixture(t, 1);
  const game = deal(["Seat0", "Seat1", "Seat2", "Seat3"], 0, (i) =>
    seededWall(roundSeed(args.suite, 0), i),
  );
  game.id = originalId;
  // Derive the expected settlement independently and persist the same journal
  // a crashed worker would leave just after its final candidate receipt.
  conn.exec("DELETE FROM jobs; DELETE FROM views");
  const frames = [];
  let finalFrame,
    lastTurn,
    tail = 0;
  while (game.phase !== "finished") {
    const actor = game.players.findIndex((_, s) => options(game, s).length),
      token = key(game);
    frames[game.step] = structuredClone(playerView(game, 0));
    const move = simpleMove(playerView(game, actor), actor);
    if (actor === 0) {
      const id = "job-" + game.step,
        receipt = {
          actionId: id,
          gameId: originalId,
          key: token,
          seat: 0,
          status: "accepted",
        };
      const result = {
        actionId: id,
        move,
        controller: { source: "gate", move },
        workers: [],
        usage: zero,
      };
      conn
        .prepare("INSERT INTO jobs VALUES(?,0,?,?,?,'accepted',?,?,NULL)")
        .run(
          scope,
          originalId,
          game.step,
          id,
          JSON.stringify(result),
          JSON.stringify(receipt),
        );
      lastTurn = game.step;
      finalFrame = frames[lastTurn];
      tail = 0;
    } else tail++;
    act(game, actor, { ...move, key: token });
  }
  const latest = frames.slice(0, lastTurn + 1);
  latest[lastTurn] = finalFrame;
  project(latest).forEach((view, i) =>
    conn
      .prepare("INSERT INTO views VALUES(?,0,?,?,?)")
      .run(scope, originalId, i, JSON.stringify(view)),
  );
  conn.prepare("UPDATE seats SET step=?").run(lastTurn);
  const result = await finishRecordedExtensionRound(args);
  assert.ok(
    result.report.completed &&
      result.report.replay.verified &&
      result.report.ledgerVerified,
  );
  assert.equal(result.archive.game.id, originalId);
  assert.deepEqual(
    result.archive.record.scores,
    game.players.map((p) => p.score),
  );
  assert.equal(result.manifest.recovery.completedOffline, true);
  assert.equal(result.manifest.recovery.remainingSimpleMoves, tail);
  assert.ok(tail > 0);
  assert.ok(
    result.tableTrace
      .slice(-tail)
      .every((a) => a.seat !== 0 && a.respondedAt === null),
  );
  conn.prepare("DELETE FROM jobs WHERE step=?").run(lastTurn);
  assert.equal(await finishRecordedExtensionRound(args), null);
});
