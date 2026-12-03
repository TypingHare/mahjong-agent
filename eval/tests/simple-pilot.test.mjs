import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { playRound } from "../benchmark-round.mjs";
import { canClearMissingSuit } from "../fleet-rules.mjs";
import { forced } from "../archive.mjs";
import { pilotLimits, rotations, runPilot } from "../simple-pilot.mjs";

const profile = (batch, game, minimum) => ({
  settings: { batch_budget_usd: batch, game_budget_usd: game },
  minReservationUsd: minimum,
});
const limits = pilotLimits(profile(20, 1, 0.104096));
test("bounds the two-worker reservation and caps the shared batch", () => {
  assert.equal(pilotLimits(profile(30, 30, 0.1)).batch, 20);
  assert.equal(pilotLimits(profile(3, 0.200002, 0.1000003)).decision, 0.200002);
  assert.throws(() => pilotLimits(profile(2, 0.2, 0.1000003)), /cannot fund/);
  assert.throws(() => pilotLimits(profile(2, 1, NaN)), /positive/);
});

async function fixture(t) {
  const tmp = await mkdtemp(join(tmpdir(), "mahjong-simple-pilot-")),
    out = join(tmp, "reported"),
    state = join(tmp, "state");
  const prior = { ...process.env };
  t.after(async () => {
    for (const k of Object.keys(process.env).filter((k) =>
      k.startsWith("FLEET_"),
    )) {
      if (prior[k] === undefined) delete process.env[k];
      else process.env[k] = prior[k];
    }
    await rm(tmp, { recursive: true, force: true });
  });
  const suite = {
    suiteId: "test-suite",
    privateSeed: "friday-demo-v3",
    rulesVersion: "sichuan-blood-battle-3",
    candidate: {
      id: "test",
      kind: "simple",
      command: ["python"],
      revision: "test",
      settings: {
        workerRuntime: "test",
        clearMissingSuitFirst: true,
        workers: 2,
      },
    },
    opponent: { id: "simple", kind: "simple", revision: "test" },
    limits,
    timeoutMs: 14000,
    decisionMs: 60000,
  };
  async function play(config) {
    assert.equal(process.env.FLEET_SHARE_FRIDAY_BUDGET, "1");
    // Exercise real v3 replay using four free Simple policies. Only the
    // provider-spending tables that a real fleet opens are stubbed here.
    const db = new DatabaseSync(process.env.FLEET_DB);
    db.exec(
      "CREATE TABLE IF NOT EXISTS scope_info(scope,mode,namespace); CREATE TABLE IF NOT EXISTS jobs(id,scope); CREATE TABLE IF NOT EXISTS attempts(job,actual,reserved)",
    );
    db.close();
    const result = await playRound(config);
    // Fake one metered response and receipt. Every in-game action still comes
    // from the deterministic Simple policy; this fixture has no provider code.
    const sample = result.trace.find((t) => t.status === "accepted");
    addReceipt(result, sample);
    sample.controller.source = "fleet";
    sample.workers = [
      {
        kind: "team",
        status: "valid",
        usage: { inputTokens: 2, outputTokens: 1, costUsd: 0.00001 },
      },
    ];
    // The regular Simple bot clears the missing suit in every eligible spot.
    // Label only replay-confirmed rule decisions with empty workers and usage.
    const fixedKeys = new Set(
      result.report.decisions
        .filter(
          (d) =>
            canClearMissingSuit(d.situation.view, config.seat) &&
            !forced(d.situation.view, config.seat) &&
            d.move.action === "discard" &&
            Math.floor(d.move.tile / 9) ===
              d.situation.view.players[config.seat].missing,
        )
        .map((d) => d.key),
    );
    for (const t of result.trace.filter((t) => fixedKeys.has(t.key))) {
      addReceipt(result, t);
      t.controller.source = "fixed";
      t.controller.justification = "rule: discard the missing suit first";
    }
    return result;
  }
  return {
    suite,
    state,
    out,
    play,
    results: async () =>
      JSON.parse(await readFile(join(out, "results.json"), "utf8")),
  };
}

function addReceipt(result, t) {
  const archived = result.archive.game.decisions.find(
    (d) => d.key === t.key && d.seat === t.seat,
  );
  t.actionId = archived.actionId = "test-" + t.key;
  t.receipt = {
    actionId: t.actionId,
    gameId: t.gameId,
    seat: t.seat,
    key: t.key,
    status: "accepted",
  };
}

test("archives ten distinct seeded rounds, replays all ten on resume, and binds the original output", async (t) => {
  const { suite, state, out, play, results } = await fixture(t);
  await runPilot(suite, out, state, play);
  const original = await results();
  assert.equal(original.summary.verified, 10);
  assert.equal(original.summary.meteredFleetDecisions, 10);
  assert.ok(original.summary.fixedClearDiscards > 0);
  assert.equal(original.summary.meteredTeamProposals, 10);
  assert.equal(
    original.summary.totalNetPoints,
    original.rounds.reduce((n, r) => n + r.scores[r.seat], 0),
  );
  assert.deepEqual(
    original.rounds.map((r) => r.roundIndex),
    rotations,
  );
  assert.equal(new Set(original.rounds.map((r) => r.matchIndex)).size, 10);
  const blocked = () => assert.fail("Already played");
  await runPilot(suite, out, state, blocked);
  assert.deepEqual(await results(), original);
  await assert.rejects(
    runPilot(suite, join(out, "new"), state, blocked),
    /original pilot directory/,
  );
  const otherVersion = { ...suite, suiteId: "before-clear-first" };
  await assert.rejects(
    runPilot(otherVersion, out, state, blocked),
    /frozen configuration/,
  );
  await assert.rejects(
    runPilot(otherVersion, out, join(state, "different-journal"), blocked),
    /original registration/,
  );
});

test("a fallback or zero-cost local policy cannot earn a paid-pilot score", async (t) => {
  const { suite, state, out, play, results } = await fixture(t);
  await assert.rejects(
    runPilot(suite, out, state, async (config) => {
      const result = await play(config);
      result.trace.find((t) => t.actionId).workers[0].usage.costUsd = 0;
      return result;
    }),
    /No accepted fleet move/,
  );
  assert.equal((await results()).summary.verified, 0);
});

test("a fixed action cannot carry provider usage", async (t) => {
  const { suite, state, out, play, results } = await fixture(t);
  await assert.rejects(
    runPilot(suite, out, state, async (config) => {
      const result = await play(config);
      const fixed = result.trace.find((t) => t.controller?.source === "fixed");
      fixed.usage = { ...fixed.usage, inputTokens: 1 };
      return result;
    }),
    /Invalid clear-first/,
  );
  assert.equal((await results()).summary.verified, 0);
});

test("a clear-first pilot rejects a round played by the old fleet policy", async (t) => {
  const { suite, state, out, play, results } = await fixture(t);
  await assert.rejects(
    runPilot(suite, out, state, async (config) => {
      const result = await play(config);
      const clear = result.trace.find((t) => t.controller?.source === "fixed");
      clear.controller.source = "fleet";
      return result;
    }),
    /Missing clear-first decision/,
  );
  assert.equal((await results()).summary.verified, 0);
});

test("failure leaves a durable attempt and never launches the unfinished round again", async (t) => {
  const { suite, state, out, play, results } = await fixture(t);
  let calls = 0;
  await assert.rejects(
    runPilot(suite, out, state, (config) => {
      if (++calls === 2) throw Error("simulated worker failure");
      return play(config);
    }),
    /simulated worker failure/,
  );
  assert.equal((await results()).summary.verified, 1);
  assert.equal((await results()).summary.totalNetPoints, null);
  await assert.rejects(
    runPilot(suite, out, state, () => assert.fail("Unexpected retry")),
    /already dispatched/,
  );
  assert.equal(calls, 2);
});
