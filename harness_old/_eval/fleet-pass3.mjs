import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { act, deal, key, options } from "../game/lib/engine.js";
import { playerView } from "../game/lib/player-view.js";
import { forced, legalProposal } from "./archive.mjs";
import { createCandidateClient, simpleMove } from "./benchmark-seat.mjs";
import { seededWall } from "./seeded-wall.mjs";
import { optionalJSON } from "./benchmark.mjs";
import { canClearMissingSuit } from "./fleet-rules.mjs";
import { writeAtomic } from "./reviewer.mjs";

// Each case comes from a different held-out wall. Only seat-visible history and
// the current legal menu reach the adapter. The engine remains in the evaluator.
export function makeCase(seed, index, { clearMissingSuitFirst = false } = {}) {
  const digest = createHash("sha256")
    .update(seed + "/" + index)
    .digest("hex");
  const seat = index % 4;
  const game = deal(["North", "East", "South", "West"], seat, (n) =>
    seededWall(digest, n),
  );
  game.id = "pass3-" + digest.slice(0, 20);
  const history = [],
    choices = [];
  while (game.phase !== "finished") {
    const actor = game.players.findIndex((_, i) => options(game, i).length);
    const view = structuredClone(playerView(game, seat));
    if (
      actor === seat &&
      !forced(view, seat) &&
      !(clearMissingSuitFirst && canClearMissingSuit(view, seat))
    ) {
      choices.push({
        historyLength: history.length,
        game: structuredClone(game),
        view,
      });
    }
    history.push(view);
    const move = simpleMove(playerView(game, actor), actor);
    act(game, actor, { ...move, key: key(game) });
  }
  const desired = ["exchange", "missing", "discard", "claim"][index % 4];
  const inPhase = choices.filter((c) => c.view.phase === desired);
  const pool = inPhase.length ? inPhase : choices;
  const picked = pool[parseInt(digest.slice(-8), 16) % pool.length];
  assert.ok(picked, "No non-forced choice on test wall");
  return {
    seat,
    game: picked.game,
    view: picked.view,
    history: history.slice(0, picked.historyLength),
  };
}

export async function measureTrial(input, candidate, timeoutMs) {
  const client = createCandidateClient({ candidate });
  let submitted = false,
    legal = false,
    elapsedMs = null;
  try {
    for (const view of input.history)
      await client.request(
        { seat: input.seat, view, choose: false },
        { signal: AbortSignal.timeout(15000) },
      );
    // Establish the process and its state before starting the decision timer,
    // as the match runner does for a seat already observing the live table.
    await client.request(
      { seat: input.seat, view: input.view, choose: false },
      { signal: AbortSignal.timeout(15000) },
    );
    const start = Date.now(),
      deadlineAt = start + timeoutMs;
    const reply = await client.request(
      { seat: input.seat, view: input.view, choose: true, deadlineAt },
      { signal: AbortSignal.timeout(timeoutMs + 1000) },
    );
    elapsedMs = Date.now() - start;
    submitted = Boolean(reply?.move);
    if (!legalProposal(reply?.move, input.view, input.seat))
      throw Error("illegal move");
    const game = structuredClone(input.game);
    act(game, input.seat, { ...reply.move, key: key(game) });
    legal = true;
    if (
      !reply.actionId ||
      reply.fallback ||
      reply.human ||
      reply.reused ||
      reply.controller?.source !== "fleet" ||
      !reply.workers?.some((w) => w.status === "valid")
    )
      throw Error("missing fresh verified worker decision");
    await client.request(
      {
        receipt: {
          actionId: reply.actionId,
          gameId: game.id,
          seat: input.seat,
          key: input.view.key,
          status: "accepted",
        },
      },
      { signal: AbortSignal.timeout(15000) },
    );
    return {
      passed: elapsedMs <= timeoutMs,
      submitted,
      legal,
      elapsedMs,
      actionId: reply.actionId,
      move: reply.move,
      costUsd: reply.usage?.costUsd ?? null,
      ...(elapsedMs > timeoutMs ? { reason: "late decision" } : {}),
    };
  } catch (error) {
    return {
      passed: false,
      submitted,
      legal,
      elapsedMs,
      reason: error.message,
    };
  } finally {
    client.close();
  }
}

export function summarizePass3(rows, scheduledCases) {
  const trials = rows.flatMap((r) => r.trials.filter(Boolean));
  const passed = rows.filter(
    (r) => r.trials.length === 3 && r.trials.every((t) => t?.passed),
  ).length;
  const submitted = trials.filter((t) => t.submitted).length;
  const legal = trials.filter((t) => t.legal).length;
  return {
    scheduledCases,
    scheduledTrials: scheduledCases * 3,
    recordedTrials: trials.length,
    fullyRunCases: rows.filter((r) => r.trials.filter(Boolean).length === 3)
      .length,
    passedCases: passed,
    pass3: passed / scheduledCases,
    legalSubmissions: legal,
    submitted,
    legalRate: submitted ? legal / submitted : null,
    meetsTarget:
      trials.length === 3 * scheduledCases &&
      passed / scheduledCases >= 0.95 &&
      legal === submitted,
  };
}

export async function runPass3({
  out,
  study,
  candidate,
  namespace,
  limit,
  canDispatch,
}) {
  const scheduled = study.smoke ? 2 : 100;
  const file = join(out, "pass3-results.json"),
    prior = await optionalJSON(file);
  const rows = prior?.rows ?? [];
  let dispatched = 0;
  const save = async () => {
    const summary = summarizePass3(rows, scheduled);
    await writeAtomic(
      file,
      JSON.stringify(
        {
          studyId: study.id,
          mode: candidate.id,
          smoke: study.smoke,
          summary,
          rows,
        },
        null,
        2,
      ) + "\n",
    );
    return summary;
  };
  if (prior) assert.equal(prior.studyId, study.id);
  for (let i = 0; i < scheduled; i++) {
    const row = (rows[i] ??= { case: i + 1, trials: [] });
    if (row.trials.length === 3) continue;
    const input = makeCase(study.caseSeed, i, candidate.settings);
    row.key = input.view.key;
    row.seat = input.seat;
    row.phase = input.view.phase;
    for (let j = row.trials.length; j < 3; j++) {
      if (dispatched >= limit || !(await canDispatch())) return save();
      process.env.FLEET_NAMESPACE = namespace + "-case" + i + "-rep" + j;
      // An interruption is a failed scheduled trial. Resuming must not buy a
      // fourth observation or reuse the interrupted worker's cached proposal.
      row.trials.push({
        passed: false,
        submitted: false,
        legal: false,
        reason: "interrupted trial",
      });
      await save();
      row.trials[j] = await measureTrial(input, candidate, study.timeoutMs);
      await save();
      dispatched++;
    }
  }
  return save();
}
