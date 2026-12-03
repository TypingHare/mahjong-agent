import { setTimeout as delay } from "node:timers/promises";
import { act, deal, key, options } from "../game/lib/engine.js";
import { playerView } from "../game/lib/player-view.js";
import { roundRecord } from "../game/lib/round-record.js";
import { legalProposal, moveOf } from "./archive.mjs";
import { seededWall } from "./seeded-wall.mjs";
import { createCandidateClient, simpleMove } from "./benchmark-seat.mjs";
import { evaluateTrial } from "./evaluate.mjs";

export { createCandidateClient };
const observerMs = 60_000;

function timeoutError() {
  return Object.assign(new Error("Decision deadline exceeded"), {
    code: "SEAT_TIMEOUT",
  });
}

/** Adapters get a cancellation signal; the timer also bounds clients that ignore it. */
async function requestUntil(client, request, deadline) {
  const controller = new AbortController();
  const ms = deadline - Date.now();
  if (ms <= 0) throw timeoutError();
  let timer;
  const expired = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const error = timeoutError();
      controller.abort(error);
      reject(error);
    }, ms);
  });
  try {
    const reply = await Promise.race([
      client.request(request, { signal: controller.signal }),
      expired,
    ]);
    if (Date.now() > deadline) throw timeoutError();
    return reply;
  } finally {
    clearTimeout(timer);
  }
}

function seatFailure(error, isCandidate, seat) {
  const kind = (isCandidate ? "Candidate" : "Opponent") + " seat " + seat;
  return Object.assign(
    new Error(kind + ": " + error.message, { cause: error }),
    {
      code: isCandidate ? "CANDIDATE_FAILURE" : "OPPONENT_FAILURE",
    },
  );
}

/** Observe without charging an idle seat's acknowledgment to the acting seat. */
async function observe(
  game,
  clients,
  candidateSeat,
  skipSeat,
  allParticipants,
) {
  const results = await Promise.all(
    clients.map(async (client, seat) => {
      if (seat === skipSeat) return null;
      try {
        return await requestUntil(
          client,
          {
            seat,
            view: playerView(game, seat),
            choose: false,
          },
          Date.now() + observerMs,
        );
      } catch (error) {
        throw seatFailure(
          error,
          allParticipants || seat === candidateSeat,
          seat,
        );
      }
    }),
  );
  return results[candidateSeat];
}

/** Illegal candidate submissions can be corrected within the original deadline.
 * A timeout applies a deterministic legal action and preserves its provenance. */
export async function takeTurn({
  game,
  actor,
  client,
  candidate,
  candidateSeat,
  decisionMs,
  trace,
  allParticipants = false,
}) {
  const isCandidate = allParticipants || actor === candidateSeat;
  const startedAt = Date.now();
  const deadlineAt = startedAt + decisionMs;
  const view = playerView(game, actor, deadlineAt);
  const token = key(game);
  let errorMessage;
  for (let n = 1; ; n++) {
    const attemptId = String(n);
    const request = { seat: actor, view, choose: true, deadlineAt, attemptId };
    if (errorMessage) request.error = errorMessage;
    const attempt = {
      gameId: game.id,
      seat: actor,
      key: token,
      attemptId,
      startedAt,
      deadlineAt,
    };
    let reply;
    try {
      reply = await requestUntil(client, request, deadlineAt);
    } catch (error) {
      if (error.code !== "SEAT_TIMEOUT" || !isCandidate)
        throw seatFailure(error, isCandidate, actor);
      act(game, actor, { ...simpleMove(view, actor, false), key: token });
      game.decisions.at(-1).origin = "timeout";
      trace.push({ ...attempt, status: "timeout", respondedAt: Date.now() });
      return;
    }
    const submittedAt = Date.now();
    const move = reply?.move;
    Object.assign(attempt, {
      submittedAt,
      respondedAt: submittedAt,
      workers: reply?.workers ?? [],
      controller: { ...reply?.controller, move },
      usage: reply?.usage ?? null,
      fallback: reply?.fallback === true,
      human: candidate.kind === "human" && !candidate.settings?.simulatedInput,
      simulatedInput: candidate.settings?.simulatedInput === true,
    });
    if (legalProposal(move, view, actor)) {
      act(game, actor, { ...moveOf(move, view.phase), key: token });
      game.decisions.at(-1).attemptId = attemptId;
      if (typeof reply.actionId === "string" && reply.actionId.length) {
        const receipt = {
          actionId: reply.actionId,
          gameId: game.id,
          seat: actor,
          key: token,
          status: "accepted",
        };
        game.decisions.at(-1).actionId = reply.actionId;
        attempt.actionId = reply.actionId;
        attempt.receipt = receipt;
        await requestUntil(client, { receipt }, Date.now() + observerMs);
      }
      if (isCandidate) trace.push({ ...attempt, status: "accepted" });
      return;
    }
    if (!isCandidate)
      throw seatFailure(Error("Illegal move at " + token), false, actor);
    errorMessage =
      "Illegal move. Choose one of the offered actions with legal tiles.";
    trace.push({ ...attempt, status: "rejected", reason: errorMessage });
    // Bound the log from a broken adapter repeatedly submitting the same move.
    await delay(Math.min(50, Math.max(0, deadlineAt - Date.now())));
  }
}

export async function playRound({
  seed,
  dealer,
  seat,
  candidate,
  python = "python",
  decisionMs = 60_000,
  opponentVersion,
  matchIndex,
  roundIndex,
  suiteId,
  humanClient,
  legacyBaseline = false,
  participants,
}) {
  if (![seat, dealer].every((s) => Number.isInteger(s) && s >= 0 && s < 4))
    throw Error("Candidate and dealer seats must be 0 through 3");
  if (
    !Number.isSafeInteger(decisionMs) ||
    decisionMs <= 0 ||
    decisionMs > 2_147_483_647
  )
    throw Error("Invalid benchmark decision time limit");
  const start = Date.now();
  if (
    participants &&
    (participants.length !== 4 || participants[seat]?.id !== candidate.id)
  )
    throw Error(
      "The lineup requires four participants and the declared candidate seat",
    );
  const names = Array.from({ length: 4 }, (_, i) =>
    participants
      ? "Seat" + i
      : i === seat && !legacyBaseline
        ? "Candidate"
        : "Ebony" + i,
  );
  const game = deal(names, dealer, (opening) => seededWall(seed, opening));
  const manifest = {
    trialId: (legacyBaseline ? "baseline-" : "benchmark-") + game.id,
    gameId: game.id,
    rulesVersion: game.version,
    suiteId,
    matchIndex,
    roundIndex,
    configuration: candidate.id,
    candidateId: candidate.id,
    baseline: candidate.kind === "ebony",
    revision: candidate.revision,
    candidate: { seat, account: names[seat] },
    opponents: names.flatMap((account, i) =>
      i === seat
        ? []
        : [
            {
              seat: i,
              account,
              version: participants?.[i].revision ?? opponentVersion,
            },
          ],
    ),
    seed,
    dealer,
    seatRotation: seat,
    model: candidate.model ?? null,
    promptRevision: candidate.promptRevision ?? "none",
    settings: candidate.settings ?? {},
    limits: { decisionMs, costUsd: null },
  };
  if (participants)
    manifest.participants = participants.map(({ id, revision }, seat) => ({
      seat,
      id,
      revision,
    }));
  const clients = [],
    trace = [];
  try {
    for (let i = 0; i < 4; i++) {
      clients.push(
        participants
          ? createCandidateClient({ candidate: participants[i], python })
          : i === seat
            ? createCandidateClient({ candidate, python, humanClient })
            : createCandidateClient({ candidate: { kind: "ebony" }, python }),
      );
    }
    while (game.phase !== "finished") {
      const actor = game.players.findIndex((_, i) => options(game, i).length);
      if (actor < 0) throw Error("No active decision");
      await observe(game, clients, seat, actor, Boolean(participants));
      await takeTurn({
        game,
        actor,
        client: clients[actor],
        candidate: participants?.[actor] ?? candidate,
        candidateSeat: seat,
        decisionMs,
        trace,
        allParticipants: Boolean(participants),
      });
    }
    await observe(game, clients, seat, -1, Boolean(participants));
  } finally {
    for (const client of clients) client.close();
  }
  const archive = { record: roundRecord(game, 0, start, Date.now()), game };
  const candidateTrace = participants
    ? trace.filter((attempt) => attempt.seat === seat)
    : trace;
  const report = await evaluateTrial({
    archive,
    manifest,
    trace: candidateTrace,
  });
  if (!report.replay.verified || !report.ledgerVerified)
    throw Error(report.replay.error ?? "Benchmark ledger failed verification");
  return {
    archive,
    manifest,
    trace: candidateTrace,
    report,
    ...(participants ? { tableTrace: trace } : {}),
  };
}
