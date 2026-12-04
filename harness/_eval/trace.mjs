import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";
import { legalProposal, moveOf } from "./archive.mjs";
import { isClearFirstAttempt } from "./fleet-rules.mjs";

export function validateManifest(m, { game }) {
  if (!m) return;
  for (const field of [
    "trialId",
    "configuration",
    "revision",
    "rulesVersion",
    "gameId",
    "promptRevision",
  ])
    assert.ok(
      typeof m[field] === "string" && m[field],
      "Missing manifest " + field,
    );
  assert.equal(m.gameId, game.id, "Incorrect manifest game ID");
  assert.equal(m.rulesVersion, game.version, "Incorrect manifest rules");
  assert.ok(
    Number.isInteger(m.candidate?.seat) && game.players[m.candidate.seat],
    "Invalid candidate seat",
  );
  assert.equal(
    m.candidate.account,
    game.players[m.candidate.seat].name,
    "Candidate account differs from archive",
  );
  assert.ok(
    Array.isArray(m.opponents) && m.opponents.length === 3,
    "Expected three opponent versions",
  );
  const seats = new Set([m.candidate.seat]);
  for (const opponent of m.opponents) {
    assert.ok(
      Number.isInteger(opponent.seat) &&
        game.players[opponent.seat] &&
        !seats.has(opponent.seat),
      "Invalid opponent seat",
    );
    assert.ok(
      typeof opponent.version === "string" && opponent.version,
      "Missing opponent version",
    );
    seats.add(opponent.seat);
  }
  for (const field of ["model", "settings", "limits"])
    assert.ok(Object.hasOwn(m, field), "Missing manifest " + field);
  if (m.dealer !== undefined)
    assert.equal(m.dealer, game.dealer, "Incorrect matched dealer");
  if (m.settings?.workers !== undefined)
    assert.ok(
      Number.isInteger(m.settings.workers) && m.settings.workers >= 0,
      "Invalid worker count",
    );
}

const hasTime = (v) => Number.isFinite(v) && v >= 0;
function timedAfter(time, deadline) {
  return hasTime(time) && hasTime(deadline) ? time > deadline : null;
}

/** Trace files may contain other seats and games. An attempt ID is unique within its decision. */
export function indexTrace(trace, manifest) {
  assert.ok(
    trace == null || Array.isArray(trace),
    "The trace must be a JSON array of attempts",
  );
  const byKey = new Map();
  for (const t of trace ?? []) {
    if (t.gameId !== manifest.gameId || t.seat !== manifest.candidate.seat)
      continue;
    assert.ok(
      typeof t.key === "string" &&
        t.key &&
        typeof t.attemptId === "string" &&
        t.attemptId,
      "Missing trace decision or attempt ID",
    );
    const group = byKey.get(t.key) ?? [];
    assert.ok(
      !group.some((a) => a.attemptId === t.attemptId),
      "Duplicate trace attempt for " + t.key,
    );
    assert.ok(
      t.workers == null || Array.isArray(t.workers),
      "Invalid trace workers",
    );
    for (const field of ["inputTokens", "outputTokens", "costUsd"])
      if (t.usage?.[field] != null)
        assert.ok(hasTime(t.usage[field]), "Invalid trace usage " + field);
    group.push(t);
    byKey.set(t.key, group);
  }
  return byKey;
}

function sameMove(a, b, phase) {
  if (!a || !b) return false;
  try {
    return isDeepStrictEqual(moveOf(a, phase), moveOf(b, phase));
  } catch {
    return false;
  }
}

export function diagnose(
  decision,
  attempts,
  expectedWorkers,
  clearMissingSuitFirst = false,
) {
  const { view, events } = decision.situation;
  const ids = new Set(events.map((e) => e.id));
  const checkRefs = (refs) =>
    refs == null
      ? null
      : Array.isArray(refs)
        ? refs.filter((id) => !ids.has(id))
        : ["Invalid evidence list"];
  const records = attempts.map((t) => {
    const workers = (t.workers ?? []).map((w) => ({
      ...w,
      invalidEvidence: checkRefs(w.evidence),
      legal: w.move
        ? legalProposal(w.move, view, decision.situation.seat)
        : null,
      late: timedAfter(w.respondedAt, t.deadlineAt),
    }));
    const proposals = workers.filter((w) => w.move);
    return {
      ...t,
      workers,
      controllerMoveLegal: t.controller?.move
        ? legalProposal(t.controller.move, view, decision.situation.seat)
        : null,
      missingWorkers:
        clearMissingSuitFirst &&
        isClearFirstAttempt(view, decision.situation.seat, t)
          ? 0
          : Number.isInteger(expectedWorkers)
            ? Math.max(0, expectedWorkers - proposals.length)
            : null,
      disagreement:
        proposals.length < 2
          ? null
          : proposals
              .slice(1)
              .some((w) => !sameMove(w.move, proposals[0].move, view.phase)),
      submissionLate: timedAfter(t.submittedAt, t.deadlineAt),
      latencyMs:
        hasTime(t.startedAt) &&
        hasTime(t.submittedAt) &&
        t.submittedAt >= t.startedAt
          ? t.submittedAt - t.startedAt
          : null,
      invalidEvidence: checkRefs(t.controller?.evidence),
    };
  });
  const matches = records.filter(
    (t) =>
      sameMove(t.controller?.move, decision.move, view.phase) &&
      (decision.serverAttemptId
        ? t.attemptId === decision.serverAttemptId && t.status !== "rejected"
        : t.status === "accepted"),
  );
  const timeout = decision.serverOrigin === "timeout";
  const accepted = !timeout && matches.length === 1 ? matches[0] : null;
  return {
    origin: timeout
      ? "server timeout"
      : accepted?.human === true
        ? "human"
        : accepted?.fallback === true
          ? "fallback"
          : accepted
            ? "harness"
            : "unknown",
    acceptedAttemptId: accepted?.attemptId ?? null,
    attempts: records,
    justification:
      typeof accepted?.controller?.justification === "string"
        ? accepted.controller.justification.trim() || null
        : null,
    evidence: accepted?.controller?.evidence ?? null,
    invalidEvidence: accepted?.invalidEvidence ?? null,
  };
}

export function harnessMetrics(decisions, trace, unmatched) {
  const known = decisions.filter((d) => d.acceptedAttemptId !== null);
  const accepted = known.map((d) =>
    d.attempts.find((t) => t.attemptId === d.acceptedAttemptId),
  );
  const attempts = decisions.flatMap((d) => d.attempts).concat(unmatched);
  const late = decisions.map((d) =>
    d.origin === "server timeout"
      ? true
      : d.attempts.some((t) => t.submissionLate === true)
        ? true
        : d.attempts.some((t) => t.submissionLate === false)
          ? false
          : null,
  );
  const measured = (values) => ({
    count: values.filter((v) => v === true).length,
    observed: values.filter((v) => typeof v === "boolean").length,
  });
  const sum = (field) => {
    const values = attempts.map((a) => a.usage?.[field]).filter(hasTime);
    return {
      total: values.length ? values.reduce((a, b) => a + b, 0) : null,
      observedAttempts: values.length,
    };
  };
  return {
    traceAvailable: trace != null,
    matchedDecisions: known.length,
    attempts: attempts.length,
    retries: [...new Set(attempts.map((t) => t.key))].reduce(
      (n, k) => n + attempts.filter((t) => t.key === k).length - 1,
      0,
    ),
    timeouts: decisions.filter((d) => d.origin === "server timeout").length,
    missedDeadlines: measured(late),
    fallbacks: measured(accepted.map((a) => a.fallback)),
    humanInterventions: measured(accepted.map((a) => a.human)),
    disagreements: measured(accepted.map((a) => a.disagreement)),
    latencyMs: accepted.map((a) => a.latencyMs).filter(hasTime),
    inputTokens: sum("inputTokens"),
    outputTokens: sum("outputTokens"),
    costUsd: sum("costUsd"),
  };
}
