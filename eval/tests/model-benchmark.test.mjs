import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { roundSeed } from "../benchmark-suite.mjs";
import {
  modelStudy,
  originalFridayFingerprint,
  paidEvidence,
  sharedBudget,
  verifyModelRounds,
} from "../model-benchmark.mjs";

const model = "gpt-5.4-mini-2026-03-17";
const profile = {
  model,
  leadModel: model,
  revision: "mock",
  version: "a".repeat(64),
  minReservationUsd: 0.31,
  settings: {
    batch_budget_usd: 20,
    game_budget_usd: 1,
    decision_budget_ms: 14000,
  },
};
const study = modelStudy(profile, "mock-python", "mock-revision");

test("keeps a nano archive off the mini score table, even on the same deal and seat", async (t) => {
  const out = await mkdtemp(join(tmpdir(), "model-results-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const id = study.player.id,
    gameId = "synthetic",
    seat = 0;
  const dir = join(out, "candidates", id, "deal-01-rotation-0");
  await mkdir(dir, { recursive: true });
  const manifest = {
    candidateId: id,
    gameId,
    candidate: { seat },
    dealer: 0,
    model,
    revision: study.player.revision,
    promptRevision: study.player.promptRevision,
    settings: study.player.settings,
    seed: roundSeed(study, 0),
    participants: [id, "simple", "simple", "simple"].map((id) => ({ id })),
  };
  const receipt = {
    gameId,
    seat,
    key: "g/1",
    actionId: "a",
    status: "accepted",
  };
  const trace = {
    ...receipt,
    receipt,
    attemptId: "1",
    controller: { source: "fleet" },
    workers: [
      {
        kind: "team",
        status: "valid",
        usage: { inputTokens: 12, costUsd: 0.01 },
      },
    ],
  };
  const write = (name, value) =>
    writeFile(join(dir, name + ".json"), JSON.stringify(value));
  await Promise.all([
    write("manifest", manifest),
    write("trace", [trace]),
    write("archive", {
      game: { id: gameId, decisions: [{ ...receipt, attemptId: "1" }] },
    }),
  ]);
  const tournament = {
    suiteId: "test",
    mode: "fixed",
    baseline: "simple",
    dealCount: 25,
    roundsPerPlayer: 100,
    players: [{ id }],
    failures: [],
    rounds: [
      {
        id,
        matchIndex: 0,
        roundIndex: 0,
        seat,
        dealer: 0,
        gameId,
        scores: [4, -2, -1, -1],
        timeouts: [0, 0, 0, 0],
      },
    ],
  };
  const partial = await verifyModelRounds(out, study, tournament);
  assert.deepEqual(
    [partial.verified, partial.observedNetPoints, partial.totalNetPoints],
    [1, 4, null],
  );
  await write("manifest", { ...manifest, model: "gpt-5.4-nano-2026-03-17" });
  const rejected = await verifyModelRounds(out, study, tournament);
  assert.deepEqual(
    [rejected.verified, rejected.invalid.length, rejected.totalNetPoints],
    [0, 1, null],
  );
});

test("pins mini for both roles, isolated run identity and shared budget", () => {
  assert.equal(study.player.command.at(-1), "team-two");
  assert.equal(study.player.settings.workers, 2);
  assert.ok(
    study.player.env.includes("FLEET_SHARE_FRIDAY_BUDGET") &&
      study.player.env.includes("FLEET_MODEL_STUDY"),
  );
  assert.throws(
    () => modelStudy({ ...profile, model: "nano" }, "python", "source"),
    /MODEL/,
  );
  assert.throws(
    () => modelStudy({ ...profile, leadModel: "nano" }, "python", "source"),
    /LEAD_MODEL/,
  );
});

test("Terra seats two workers against Simple on the mini schedule with a separate identity", () => {
  const terra = "gpt-6.1-terra";
  const config = { ...profile, model: terra, leadModel: terra };
  const next = modelStudy(config, "python", "source", terra);
  assert.equal(next.player.id, "team-two-gpt-6-1-terra");
  assert.equal(next.player.command.at(-1), "team-two");
  assert.equal(next.player.settings.workers, 2);
  assert.equal(next.player.model, terra);
  assert.equal(next.player.settings.leadModel, terra);
  assert.ok(next.player.settings.clearMissingSuitFirst);
  assert.equal(next.privateSeed, study.privateSeed);
  assert.deepEqual(
    [next.deals, next.seatsPerDeal, next.opponent],
    [25, 4, "simple"],
  );
  assert.throws(
    () =>
      modelStudy({ ...config, leadModel: model }, "python", "source", terra),
    /LEAD_MODEL/,
  );
  assert.throws(() => modelStudy(profile, "python", "source", terra), /MODEL/);
});

test("preview does not register, registration is idempotent and preserves shared nano charges", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "model-ledger-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "budget.sqlite"),
    db = new DatabaseSync(path);
  try {
    db.exec(
      "CREATE TABLE policy (id INTEGER,cap INTEGER,fingerprint TEXT); CREATE TABLE requests(charged INTEGER,held INTEGER)",
    );
    db.prepare("INSERT INTO policy VALUES(1,20000000000,?)").run(
      originalFridayFingerprint,
    );
    db.exec(
      "INSERT INTO requests VALUES(1000000000,1000000000),(NULL,500000000)",
    );
    assert.deepEqual(sharedBudget(path, study), {
      capUsd: 20,
      paidUsd: 1,
      heldUsd: 0.5,
      availableUsd: 18.5,
      registered: false,
    });
    assert.equal(
      db
        .prepare(
          "SELECT name FROM sqlite_master WHERE name='model_study_profiles'",
        )
        .get(),
      undefined,
    );
    assert.equal(sharedBudget(path, study, true).registered, true);
    assert.equal(sharedBudget(path, study, true).registered, true);
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM model_study_profiles").get().n,
      1,
    );
    assert.equal(
      db.prepare("SELECT fingerprint FROM policy").get().fingerprint,
      originalFridayFingerprint,
    );
    assert.equal(db.prepare("SELECT COUNT(*) n FROM requests").get().n, 2);
    db.exec("UPDATE model_study_profiles SET model='other'");
    assert.throws(() => sharedBudget(path, study, true), /Conflicting/);
    db.exec(
      "DELETE FROM model_study_profiles; INSERT INTO requests VALUES(NULL,18300000000)",
    );
    assert.throws(() => sharedBudget(path, study, true), /balance/);
    assert.equal(
      db.prepare("SELECT COUNT(*) n FROM model_study_profiles").get().n,
      0,
    );
    assert.throws(
      () => sharedBudget(path, { ...study, profileCapUsd: 15 }, true),
      /policy/,
    );
  } finally {
    db.close();
  }
});

test("admits an actual accepted metered team action, rejects free, fallback and unrelated actions", () => {
  const receipt = {
    gameId: "g",
    seat: 2,
    key: "g/1",
    actionId: "a",
    status: "accepted",
  };
  const trace = {
    ...receipt,
    receipt,
    attemptId: "1",
    controller: { source: "fleet" },
    fallback: false,
    workers: [
      {
        kind: "team",
        status: "valid",
        usage: { inputTokens: 42, costUsd: 0.0001 },
      },
    ],
  };
  const manifest = { gameId: "g", candidate: { seat: 2 } };
  const archive = {
    game: { id: "g", decisions: [{ ...receipt, attemptId: "1" }] },
  };
  assert.deepEqual(paidEvidence(archive, manifest, [trace]), {
    meteredDecisions: 1,
    fallbacks: 0,
  });
  for (const change of [
    { workers: [] },
    { fallback: true },
    { seat: 1 },
    { receipt: { ...receipt, actionId: "other" } },
    { attemptId: "2" },
  ]) {
    assert.throws(() =>
      paidEvidence(archive, manifest, [{ ...trace, ...change }]),
    );
  }
});
