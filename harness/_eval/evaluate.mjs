import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { VERSION } from "../game/lib/engine.js";
import { validateArchive, replay, scoreTable } from "./archive.mjs";
import {
  validateManifest,
  indexTrace,
  diagnose,
  harnessMetrics,
} from "./trace.mjs";
import { createReviewer, reviewerInput, writeAtomic } from "./reviewer.mjs";

export async function evaluateTrial({
  archive,
  manifest = null,
  trace = null,
  reviewer = null,
}) {
  validateArchive(archive);
  validateManifest(manifest, archive);
  if ((trace || reviewer) && !manifest)
    throw Error(
      "A manifest identifies the seat for trace attribution and review",
    );
  const candidate = manifest?.candidate;
  const all = archive.game.decisions;
  const expected = candidate
    ? all.filter((d) => d.seat === candidate.seat).length
    : 0;
  const byKey = indexTrace(trace, manifest);
  const report = {
    trialId: manifest?.trialId ?? archive.game.id,
    gameId: archive.game.id,
    baseline: manifest?.baseline ?? null,
    manifest,
    completed: true,
    endReason: archive.record.endReason,
    ...scoreTable(archive, candidate?.seat),
    replay: {
      supported: archive.game.version === VERSION,
      verified: false,
      error: null,
    },
    decisions: [],
    harness: null,
    unmatchedAttempts: [],
    reviewer: {
      requested: Boolean(reviewer),
      eligible: expected,
      graded: 0,
      cached: 0,
      failed: 0,
      model: null,
      gradedByOrigin: {},
      failedResponseUsage: [],
      inputTokens: null,
      outputTokens: null,
      estimatedCostUsd: null,
      newEstimatedCostUsd: null,
    },
  };
  let decisions;
  try {
    decisions = replay(archive, candidate?.seat ?? 0);
    if (!report.ledgerVerified) throw Error(report.ledgerError);
    report.replay.verified = true;
  } catch (err) {
    report.replay.error = err.message;
    return report;
  }
  if (!candidate) return report;
  const reviews = [],
    charges = [];
  for (const decision of decisions) {
    const attempts = byKey.get(decision.key) ?? [];
    byKey.delete(decision.key);
    const diagnostic = diagnose(
      decision,
      attempts,
      manifest.settings?.workers,
      manifest.settings?.clearMissingSuitFirst,
    );
    Object.assign(decision, diagnostic);
    const row = { ...decision, phase: decision.situation.view.phase };
    row.review = null;
    if (reviewer) {
      try {
        row.review = await reviewer(
          reviewerInput(decision, manifest, archive.record.players),
        );
        reviews.push(row.review);
        charges.push(row.review);
        report.reviewer.gradedByOrigin[row.origin] =
          (report.reviewer.gradedByOrigin[row.origin] ?? 0) + 1;
        row.passed =
          (!row.justification || !row.invalidEvidence?.length) &&
          ![
            "factualAccuracy",
            "opponentSupport",
            "uncertainty",
            "moveReasonable",
          ].some((k) => row.review.grade[k] === false);
      } catch (err) {
        row.reviewError = err.message;
        if (err.reviewUsage) {
          report.reviewer.failedResponseUsage.push({
            index: row.index,
            ...err.reviewUsage,
          });
          charges.push(err.reviewUsage);
        }
        report.reviewer.failed++;
      }
    }
    report.decisions.push(row);
  }
  report.unmatchedAttempts = [...byKey.values()].flat();
  report.harness = harnessMetrics(
    report.decisions,
    trace,
    report.unmatchedAttempts,
  );
  const sum = (records, read) =>
    records.every((r) => read(r) != null)
      ? records.reduce((a, r) => a + read(r), 0)
      : null;
  if (charges.length)
    Object.assign(report.reviewer, {
      model: charges[0].model,
      graded: reviews.length,
      cached: reviews.filter((r) => r.cached).length,
      inputTokens: sum(charges, (r) => r.usage?.inputTokens),
      outputTokens: sum(charges, (r) => r.usage?.outputTokens),
      estimatedCostUsd: sum(charges, (r) => r.costUsd),
      newEstimatedCostUsd: sum(
        charges.filter((r) => !r.cached),
        (r) => r.costUsd,
      ),
    });
  return report;
}

const show = (value) => (value == null ? "unavailable" : String(value));
const cell = (v) =>
  show(v)
    .replaceAll("|", "\\|")
    .replace(/[\r\n]+/g, " ");
const ratio = (stat) =>
  stat.observed ? stat.count + "/" + stat.observed : "unavailable";
const moveText = (m) =>
  m
    ? [m.action, m.tile ?? m.missing ?? m.tiles?.join(",")]
        .filter((x) => x != null)
        .join(" ")
    : "unavailable";

export function markdown(r) {
  const lines = [
    "# Mahjong trial " + r.trialId,
    "",
    r.manifest
      ? "Configuration: " +
        r.manifest.configuration +
        (r.baseline && !/baseline/i.test(r.manifest.configuration)
          ? " (baseline)."
          : ".")
      : "Archive-only report.",
    "",
    "Round completed (" +
      r.endReason +
      "). Ledger reconciliation: " +
      (r.ledgerVerified ? "verified." : "failed: " + r.ledgerError),
    "Replay: " +
      (r.replay.verified
        ? "verified."
        : (r.replay.supported === false ? "unavailable: " : "failed: ") +
          r.replay.error),
    "",
    "| Seat | Account | Final score | Ledger | First place | Wins | Pungs | Kongs (exposed/added/concealed) | Deal-ins / payments | Robbed kongs / payments |",
    "|---:|---|---:|---:|---|---:|---:|---|---|---|",
  ];
  for (const s of r.seats)
    lines.push(
      "| " +
        [
          s.seat,
          cell(s.account) + (s.candidate ? " **(candidate)**" : ""),
          s.score,
          show(s.ledgerScore),
          s.firstPlace ? "yes" : "no",
          s.wins,
          s.pungs,
          [s.exposedKongs, s.addedKongs, s.concealedKongs].join("/"),
          s.dealIns + " / " + s.dealInPayments,
          s.robbedKongs + " / " + s.robPayments,
        ].join(" | ") +
        " |",
    );
  lines.push(
    "",
    "## Review coverage",
    "",
    r.reviewer.graded +
      " of " +
      r.reviewer.eligible +
      " candidate decisions graded. " +
      r.reviewer.cached +
      " cached. " +
      r.reviewer.failed +
      " failed. Model: " +
      show(r.reviewer.model) +
      ".",
    "Reviewer input / output tokens: " +
      show(r.reviewer.inputTokens) +
      " / " +
      show(r.reviewer.outputTokens) +
      ". Estimated USD for recorded responses / newly requested responses: " +
      show(r.reviewer.estimatedCostUsd) +
      " / " +
      show(r.reviewer.newEstimatedCostUsd) +
      ".",
  );
  const h = r.harness;
  if (h) {
    lines.push(
      "",
      "## Playing harness",
      "",
      "Matched " +
        h.matchedDecisions +
        " of " +
        r.decisions.length +
        " accepted decisions. Recorded server timeouts: " +
        h.timeouts +
        ".",
      h.traceAvailable
        ? "Recorded attempts: " +
            h.attempts +
            ". Retries: " +
            h.retries +
            ". Unmatched attempts: " +
            r.unmatchedAttempts.length +
            "."
        : "Playing harness trace unavailable.",
      "Missed deadlines: " +
        ratio(h.missedDeadlines) +
        ". Fallbacks: " +
        ratio(h.fallbacks) +
        ". Human interventions: " +
        ratio(h.humanInterventions) +
        ". Worker disagreements: " +
        ratio(h.disagreements) +
        ".",
      "Mean observed submission latency (ms): " +
        (h.latencyMs.length
          ? (
              h.latencyMs.reduce((a, b) => a + b, 0) / h.latencyMs.length
            ).toFixed(1)
          : "unavailable") +
        ".",
      "Playing cost (USD): " +
        show(h.costUsd.total) +
        " across " +
        h.costUsd.observedAttempts +
        " priced attempts. Input / output tokens: " +
        show(h.inputTokens.total) +
        " / " +
        show(h.outputTokens.total) +
        ".",
    );
  } else lines.push("", "Playing harness metrics unavailable.");
  if (r.decisions.length) {
    lines.push(
      "",
      "## Candidate decisions",
      "",
      "| # | Phase | Accepted move | Origin | Forced | Decision review |",
      "|---:|---|---|---|---|---|",
    );
    for (const d of r.decisions) {
      const g = d.review?.grade;
      const criterion = (v) =>
        v == null ? "unavailable" : v ? "pass" : "fail";
      const assessment = g
        ? [
            g.reason,
            "Accuracy " + criterion(g.factualAccuracy),
            "opponent inference " + criterion(g.opponentSupport),
            "uncertainty " + criterion(g.uncertainty),
            "move " + criterion(g.moveReasonable),
            "combined " + criterion(d.passed),
          ].join(". ")
        : (d.reviewError ?? "ungraded");
      lines.push(
        "| " +
          [
            d.index,
            d.phase,
            moveText(d.move),
            d.origin,
            d.forced ? "yes" : "no",
            assessment,
          ]
            .map(cell)
            .join(" | ") +
          " |",
      );
    }
    for (const d of r.decisions.filter(
      (x) =>
        x.attempts.length > 1 ||
        x.attempts.some(
          (a) =>
            a.workers.length ||
            a.missingWorkers ||
            a.controller?.justification ||
            a.invalidEvidence?.length ||
            a.fallback ||
            a.human ||
            a.submissionLate ||
            a.status === "rejected",
        ),
    )) {
      lines.push("", "### Decision " + d.index, "");
      for (const a of d.attempts) {
        lines.push(
          "- Attempt " +
            a.attemptId +
            " (" +
            show(a.status) +
            "). Controller: " +
            moveText(a.controller?.move) +
            ". Missing worker responses: " +
            show(a.missingWorkers) +
            ". Disagreement: " +
            show(a.disagreement) +
            ".",
        );
        for (const w of a.workers)
          lines.push(
            "  - " +
              show(w.id) +
              ": " +
              moveText(w.move) +
              ". Late: " +
              show(w.late) +
              ". " +
              (w.justification ?? ""),
          );
        if (a.controller?.justification)
          lines.push("  - Controller reasoning: " + a.controller.justification);
        if (a.invalidEvidence?.length)
          lines.push(
            "  - Unavailable evidence references: " +
              a.invalidEvidence.join(", "),
          );
      }
    }
  }
  return lines.join("\n") + "\n";
}

export async function saveReports(directory, report) {
  await mkdir(directory, { recursive: true });
  await writeAtomic(
    join(directory, "report.json"),
    JSON.stringify(report, null, 2) + "\n",
  );
  await writeAtomic(join(directory, "report.md"), markdown(report));
}

const readJSON = async (file) =>
  JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const { values: v } = parseArgs({
      options: {
        archive: { type: "string" },
        manifest: { type: "string" },
        trace: { type: "string" },
        out: { type: "string" },
        cache: { type: "string" },
        review: { type: "boolean", default: false },
      },
    });
    if (!v.archive || !v.out)
      throw Error(
        "Usage: node eval/evaluate.mjs --archive FILE --out DIR [--manifest FILE] [--trace FILE] [--review] [--cache DIR]",
      );
    const archive = await readJSON(v.archive);
    const manifest = v.manifest ? await readJSON(v.manifest) : null;
    const trace = v.trace ? await readJSON(v.trace) : null;
    const reviewer = v.review
      ? createReviewer({ directory: v.cache ?? join(v.out, "review-cache") })
      : null;
    const report = await evaluateTrial({ archive, manifest, trace, reviewer });
    await saveReports(v.out, report);
    console.log(join(v.out, "report.md"));
    const tableOnly =
      !report.replay.supported && !manifest && !trace && !reviewer;
    if (
      !report.ledgerVerified ||
      (!tableOnly && !report.replay.verified) ||
      report.reviewer.failed
    )
      process.exitCode = 1;
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
