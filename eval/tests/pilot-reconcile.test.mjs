import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  mkdtemp,
  copyFile,
  mkdir,
  writeFile,
  readFile,
  realpath,
  rm,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { reconcilePilot } from "../pilot-reconcile.mjs";

const hash = (x) =>
  createHash("sha256").update(JSON.stringify(x)).digest("hex");
const origin = Date.UTC(2026, 0, 1);
const utc = (n) =>
  new Date(origin + n).toISOString().slice(0, 19).replace("T", " ");
const save = (file, data) => writeFile(file, JSON.stringify(data));
function edit(file, fn) {
  const db = new DatabaseSync(file);
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

// All paths, reservations and accounts below belong to a temporary fixture.
// No provider credential is used and no real budget ledger is opened.
async function fixture(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "pilot-audit-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const runs = join(root, "eval", "runs"),
    dir = join(runs, "pilot-team-two-simple-clear-first"),
    friday = join(runs, "friday-demo");
  await Promise.all([
    mkdir(join(dir, "attempts"), { recursive: true }),
    mkdir(friday, { recursive: true }),
  ]);
  const fp = "a".repeat(64),
    limits = { batch: 20, game: 1, decision: 0.68 };
  const spec = {
    format: "simple-team-pilot-v1",
    pilotRevision:
      "ff61509bd0c596e957799494c8f2fb2eb35c282f3487194b85e8e7c3c9264dc7",
    candidate: {
      kind: "command",
      id: "team-two",
      model: "fixture-model",
      command: ["python", "-B", join(root, "eval", "team_seat.py"), "team-two"],
      env: ["FLEET_SHARE_FRIDAY_BUDGET"],
      revision:
        "4502e2a029db6a40dcacccc1e07de9fb76ca44e7d02435662256d353ea72450f",
      settings: {
        workers: 2,
        offlineControl: false,
        sharedFridayBudget: true,
        workerRuntime: fp,
        limits,
      },
    },
    rotations: [0],
    limits,
  };
  const suiteId = hash(spec),
    cell = "deal-01-rotation-0",
    ns = suiteId + "/" + cell;
  const scope = hash([[ns, "benchmark-team-two/hand"], "team-two"]);
  await Promise.all([
    save(join(dir, "suite.json"), { ...spec, suiteId }),
    save(join(dir, "registration.json"), { out: dir, suiteId }),
    save(join(dir, "attempts", cell + ".json"), {
      suiteId,
      matchIndex: 0,
      roundIndex: 0,
      status: "failed",
      startedAt: new Date(origin).toISOString(),
    }),
  ]);
  const fleet = join(dir, "fleet.sqlite3"),
    provider = join(friday, "paid-budget.sqlite");
  edit(provider, (db) => {
    db.exec(
      "CREATE TABLE policy(id,cap,fingerprint); CREATE TABLE requests(id INTEGER PRIMARY KEY,model,endpoint,held,charged,input_tokens,output_tokens,created)",
    );
    db.prepare("INSERT INTO policy VALUES(1,20000000000,?)").run(fp);
    const ins = db.prepare(
      "INSERT INTO requests VALUES(?, 'fixture-model','chat',82560000,?,?,?,?)",
    );
    ins.run(1, 1000000, 41, 5, utc(1000));
    ins.run(2, null, null, null, utc(5000));
  });
  edit(fleet, (db) => {
    db.exec(
      "CREATE TABLE scope_info(scope,mode,namespace); CREATE TABLE seats(scope,seat,hand,step,pause); CREATE TABLE jobs(id,scope,seat,step,hand,state); CREATE TABLE attempts(id,job,worker,status,reserved,actual,usage,pid,started,finished,detail); CREATE TABLE operator_log(job,action,at); CREATE TABLE limits(name,cap)",
    );
    db.prepare("INSERT INTO scope_info VALUES(?,'team-two',?)").run(scope, ns);
    db.prepare("INSERT INTO seats VALUES(?,0,'hand',15,NULL)").run(scope);
    const job = db.prepare("INSERT INTO jobs VALUES(?,?,0,?,'hand',?)");
    job.run("prev", scope, 1, "accepted");
    job.run("current", scope, 15, "failed");
    db.exec(
      "INSERT INTO limits VALUES('batch',20000000),('game/hand',1000000)",
    );
    const add = db.prepare(
      "INSERT INTO attempts VALUES(?,?,'team',?,?,?,?,123,?,?,?)",
    );
    for (const [id, j, status, reserved, actual, start, end] of [
      ["observed", "prev", "valid", 340000, 1000, 100, 3000],
      ["unknown", "prev", "invalid", 340000, null, 4100, 8200],
      ["A", "current", "timeout", 329500, null, 11200, 24101],
      ["B", "current", "timeout", 329500, null, 11200, 24105],
    ]) {
      const usage =
        actual === null
          ? null
          : { inputTokens: 41, outputTokens: 5, costUsd: 0.001 };
      add.run(
        id,
        j,
        status,
        reserved,
        actual,
        usage ? JSON.stringify(usage) : null,
        origin + start,
        origin + end,
        JSON.stringify({
          id,
          kind: "team",
          attemptId: id,
          status,
          usage,
          respondedAt: origin + end,
        }),
      );
    }
  });
  return {
    root,
    dir,
    provider,
    fleet,
    scope,
    op: (apply = false) => reconcilePilot({ root, apply }),
  };
}

test("releases only proven zero-provider holds, saves the evidence and supports the previously authorized idle retry", async (t) => {
  const { op, provider, fleet } = await fixture(t);
  const untouched = await readFile(provider);
  const peek = await op();
  assert.deepEqual(
    [
      peek.releasedMicros,
      peek.releasableMicros,
      peek.remainingGameMicros,
      peek.perWorkerRoomMicros,
      peek.minimumRequestMicros,
    ],
    [0, 659000, 0, 329500, 82560],
  );
  assert.equal(
    peek.attempts.find((a) => a.attempt === "unknown").releasable,
    false,
  );
  const applied = await op(true);
  assert.equal(applied.releasedMicros, 659000);
  assert.ok(applied.canRetry && applied.authorizedAt);
  assert.equal((await op(true)).releasedMicros, 0);
  edit(fleet, (db) => {
    assert.equal(
      db.prepare("SELECT count(*) n FROM pilot_zero_request_audit").get().n,
      2,
    );
    assert.equal(
      db.prepare("SELECT count(*) n FROM pilot_recovery_authorizations").get()
        .n,
      1,
    );
    const row = db
      .prepare(
        "SELECT actual,status,reserved,usage,detail FROM attempts WHERE id='A'",
      )
      .get();
    assert.equal(row.actual, 0);
    assert.equal(row.status, "timeout");
    assert.equal(row.reserved, 329500);
    assert.equal(row.usage, null);
    assert.equal(JSON.parse(row.detail).usage, null);
    assert.equal(
      db.prepare("SELECT actual FROM attempts WHERE id='unknown'").get().actual,
      null,
    );
    db.prepare("INSERT INTO operator_log VALUES('current','retry',?)").run(
      applied.authorizedAt + 1,
    );
    db.exec("UPDATE jobs SET state='queued' WHERE id='current'");
  });
  const again = await op(true);
  assert.ok(again.queuedAfterRetry && again.canRetry);
  assert.equal(again.operatorConflict, false);
  assert.equal(again.authorizedAt, applied.authorizedAt);
  assert.deepEqual(await readFile(provider), untouched);
});

test("all provider endpoints and models on either outer edge of a time window block a zero proof", async (t) => {
  const { op, provider } = await fixture(t);
  const r = await op();
  const w = r.attempts.find((a) => a.attempt === "A").windowUtcSeconds;
  for (const endpoint of [w.from, w.to]) {
    edit(provider, (db) =>
      db
        .prepare(
          "INSERT OR REPLACE INTO requests VALUES(3,'different-model','response',200000,NULL,NULL,NULL,?)",
        )
        .run(utc(endpoint * 1000 - origin)),
    );
    const safe = await op(true);
    assert.equal(safe.releasedMicros, 0);
    assert.equal(safe.canRetry, false);
    assert.equal(safe.authorizedAt, null);
  }
});

test("fails closed on a replaced provider ledger, changed fingerprint, foreign namespace, or uncorroborated operator command", async (t) => {
  const { op, provider, fleet } = await fixture(t);
  edit(provider, (db) =>
    db.exec("UPDATE requests SET input_tokens=999 WHERE id=1"),
  );
  await assert.rejects(op(true), /unique paid witness/);
  edit(provider, (db) =>
    db.exec(
      "UPDATE requests SET input_tokens=41 WHERE id=1; UPDATE policy SET fingerprint='other'",
    ),
  );
  await assert.rejects(op(true), /fingerprint/);
  edit(provider, (db) =>
    db.prepare("UPDATE policy SET fingerprint=?").run("a".repeat(64)),
  );
  edit(fleet, (db) => db.exec("UPDATE scope_info SET mode='claude'"));
  await assert.rejects(op(true), /team-only/);
  edit(fleet, (db) =>
    db.exec(
      "UPDATE scope_info SET mode='team-two'; INSERT INTO operator_log VALUES('current','retry',5); UPDATE jobs SET state='queued' WHERE id='current'",
    ),
  );
  assert.equal((await op()).operatorConflict, true);
  await assert.rejects(op(true), /operator decision/i);
  edit(fleet, (db) =>
    db.exec(
      "DELETE FROM operator_log; UPDATE jobs SET state='failed' WHERE id='current'; UPDATE seats SET pause='stopped'",
    ),
  );
  assert.equal((await op()).operatorConflict, true);
});

test("accounts for earlier spending against the same decision even when there are no releases to make", async (t) => {
  const { op, fleet } = await fixture(t);
  edit(fleet, (db) =>
    db.exec(
      "UPDATE attempts SET actual=30000 WHERE id IN ('A','B'); UPDATE attempts SET actual=0 WHERE id='unknown'",
    ),
  );
  const r = await op(true);
  assert.equal(r.releasedMicros, 0);
  assert.equal(r.remainingJobMicros, 620000);
  assert.equal(r.perWorkerRoomMicros, 310000);
  assert.ok(r.authorizedAt);
});

test("a failure partway through rolls back released funds and their audit entries", async (t) => {
  const { op, fleet } = await fixture(t);
  edit(fleet, (db) =>
    db.exec(
      "CREATE TRIGGER reject_b BEFORE UPDATE ON attempts WHEN NEW.id='B' BEGIN SELECT RAISE(ABORT,'fixture failure'); END",
    ),
  );
  await assert.rejects(op(true), /fixture failure/);
  edit(fleet, (db) => {
    assert.equal(
      db.prepare("SELECT actual FROM attempts WHERE id='A'").get().actual,
      null,
    );
    assert.equal(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='pilot_zero_request_audit'",
        )
        .get(),
      undefined,
    );
  });
});

test("only a corroborated completed earlier retry is allowed when a later job fails", async (t) => {
  const { op, fleet, scope } = await fixture(t);
  const auth = await op(true);
  edit(fleet, (db) => {
    db.prepare("INSERT INTO operator_log VALUES('current','retry',?)").run(
      auth.authorizedAt + 1,
    );
    db.exec(
      "UPDATE jobs SET state='accepted' WHERE id='current'; UPDATE seats SET step=21",
    );
    db.prepare("INSERT INTO jobs VALUES('later',?,0,21,'hand','failed')").run(
      scope,
    );
    db.exec(
      "INSERT INTO attempts SELECT 'C','later',worker,status,10000,1,usage,pid,started,finished,detail FROM attempts WHERE id='A'",
    );
  });
  const next = await op(true);
  assert.equal(next.jobId, "later");
  assert.equal(next.operatorConflict, false);
  assert.ok(next.authorizedAt);
  edit(fleet, (db) =>
    db.exec("INSERT INTO operator_log VALUES('prev','retry',1)"),
  );
  assert.equal((await op()).operatorConflict, true);
});

test("a new failed attempt at the already-authorized frontier needs another operator decision", async (t) => {
  const { op, fleet } = await fixture(t);
  const auth = await op(true);
  edit(fleet, (db) => {
    db.prepare("INSERT INTO operator_log VALUES('current','retry',?)").run(
      auth.authorizedAt + 1,
    );
    db.prepare(
      "INSERT INTO attempts SELECT 'C','current',worker,status,10000,1,usage,pid,?, ?,detail FROM attempts WHERE id='A'",
    ).run(auth.authorizedAt + 2, auth.authorizedAt + 4);
  });
  assert.equal((await op()).operatorConflict, true);
  await assert.rejects(op(true), /operator decision/i);
});

async function extensionFixture(t) {
  const original = await fixture(t);
  const { root, dir, provider } = original;
  const out = join(root, "eval", "runs", "team-two-simple-clear-first-100"),
    cell = "deal-01-rotation-1";
  const journal = join(out, "journals", cell),
    fleet = join(journal, "fleet.sqlite3");
  await mkdir(journal, { recursive: true });
  await mkdir(join(out, "attempts"), { recursive: true });
  await copyFile(join(dir, "suite.json"), join(out, "suite.json"));
  const suite = JSON.parse(await readFile(join(dir, "suite.json"), "utf8"));
  await save(join(out, "attempts", cell + ".json"), {
    suiteId: suite.suiteId,
    matchIndex: 0,
    roundIndex: 1,
    status: "failed",
    startedAt: new Date(origin).toISOString(),
  });
  edit(original.fleet, (db) => {
    db.exec(
      "ALTER TABLE jobs ADD COLUMN receipt TEXT;UPDATE jobs SET receipt='{}' WHERE state='accepted'",
    );
  });
  await copyFile(original.fleet, fleet);
  const ns = suite.suiteId + "/" + cell,
    scope = hash([[ns, "benchmark-team-two/hand"], "team-two"]);
  edit(fleet, (db) => {
    db.prepare("UPDATE scope_info SET scope=?,namespace=?").run(scope, ns);
    db.prepare("UPDATE seats SET scope=?,seat=1").run(scope);
    db.prepare("UPDATE jobs SET scope=?,seat=1").run(scope);
  });
  return {
    root,
    fleet,
    provider,
    op: (apply = false) =>
      reconcilePilot({ root, cell, extension: true, apply }),
  };
}

test("extension bounds both overlapping workers independently, preserving unknown provider liability and original fleet evidence", async (t) => {
  const { op, fleet, provider } = await extensionFixture(t);
  edit(provider, (db) =>
    db
      .prepare(
        "INSERT INTO requests VALUES(3,'fixture-model','chat',82560000,NULL,NULL,NULL,?)",
      )
      .run(utc(15000)),
  );
  const outer = await readFile(provider);
  const preview = await op();
  const pair = preview.bounds.filter((b) => ["A", "B"].includes(b.attempt));
  assert.deepEqual(
    pair.map((b) => [b.original, b.bound]),
    [
      [329500, 82560],
      [329500, 82560],
    ],
  );
  assert.ok(preview.canRetry);
  await op(true);
  edit(fleet, (db) => {
    for (const id of ["A", "B"]) {
      const a = db
        .prepare("SELECT actual,usage,status,reserved FROM attempts WHERE id=?")
        .get(id);
      assert.deepEqual(
        [a.actual, a.usage, a.status, a.reserved],
        [null, null, "timeout", 82560],
      );
      assert.equal(
        JSON.parse(
          db
            .prepare(
              "SELECT evidence FROM extension_worker_bounds WHERE attempt_id=?",
            )
            .get(id).evidence,
        ).original,
        329500,
      );
    }
  });
  assert.deepEqual(await readFile(provider), outer);
  edit(provider, (db) => db.exec("UPDATE requests SET charged=500 WHERE id=3"));
  assert.equal((await op(true)).bounds.length, 0);
  edit(provider, (db) =>
    db
      .prepare(
        "INSERT INTO requests VALUES(4,'fixture-model','chat',82560000,NULL,NULL,NULL,?)",
      )
      .run(utc(17000)),
  );
  await assert.rejects(op(), /history changed/);
});

test("only the automatic zero-attempt game-cap pause is eligible after a prior uncertain hold can be bounded", async (t) => {
  const { op, fleet } = await extensionFixture(t);
  edit(fleet, (db) => {
    db.exec(
      "UPDATE seats SET step=20,pause='budget exhausted'; UPDATE jobs SET state='accepted' WHERE id='current'",
    );
    db.exec(
      "INSERT INTO jobs SELECT 'waiting',scope,seat,20,hand,'paused',NULL FROM jobs WHERE id='current'",
    );
  });
  const check = await op();
  assert.ok(check.canRetry && check.releasableMicros > 0);
  const first = await op(true);
  edit(fleet, (db) => {
    db.prepare("INSERT INTO operator_log VALUES('waiting','retry',?)").run(
      first.authorizedAt + 1,
    );
    db.exec(
      "UPDATE seats SET pause=NULL; UPDATE jobs SET state='queued' WHERE id='waiting'",
    );
  });
  assert.ok((await op()).queuedAfterRetry);
  edit(fleet, (db) => db.exec("UPDATE seats SET pause='stopped'"));
  assert.equal((await op()).canRetry, false);
});

test("extension uses a registered prior witness when both first-turn workers fail and keeps a repeated authorization durable and bounded", async (t) => {
  const { op, fleet } = await extensionFixture(t);
  edit(fleet, (db) =>
    db.exec(
      "DELETE FROM attempts WHERE job='prev'; DELETE FROM jobs WHERE id='prev'",
    ),
  );
  const first = await op(true);
  assert.ok(first.canRetry && first.authorizedAt);
  for (let generation = 1; generation <= 3; generation++) {
    edit(fleet, (db) => {
      const when = Date.now() + generation * 30;
      db.prepare("INSERT INTO operator_log VALUES('current','retry',?)").run(
        when,
      );
      for (const id of ["one", "two"]) {
        const name = id + generation;
        db.prepare(
          "INSERT INTO attempts VALUES(?, 'current','team','invalid',1000,1,NULL,123,?,?,NULL)",
        ).run(name, when + 1, when + 2);
      }
    });
    const next = await op();
    if (generation < 3) {
      assert.equal(next.canRetry, true);
      assert.ok((await op(true)).authorizedAt);
    } else assert.equal(next.canRetry, false);
  }
});
