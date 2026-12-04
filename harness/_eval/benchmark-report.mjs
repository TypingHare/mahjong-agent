import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { writeAtomic } from "./reviewer.mjs";

const mean = (values) =>
  values.length ? values.reduce((a, b) => a + b, 0) / values.length : null;
const indexIn = (index, length) =>
  Number.isInteger(index) && index >= 0 && index < length;

/** Sample whole deals so that seat rotations of one shuffled wall stay together. */
function bootstrap95(differences, suiteId) {
  if (differences.length < 2) return null;
  let state = createHash("sha256").update(suiteId).digest().readUInt32BE(0);
  const samples = [];
  for (let b = 0; b < 10000; b++) {
    let sum = 0;
    for (let i = 0; i < differences.length; i++) {
      state = (Math.imul(1664525, state) + 1013904223) >>> 0;
      sum +=
        differences[Math.floor((state / 0x100000000) * differences.length)];
    }
    samples.push(sum / differences.length);
  }
  samples.sort((a, b) => a - b);
  return [samples[249], samples[9749]];
}

function summarize(entry, matchCount, roundsPerMatch) {
  const { id, kind, revision } = entry.candidate;
  const label = entry.candidate.label || id;
  const simulated =
    id === "browser-pilot" ||
    entry.candidate.settings?.simulatedInput === true ||
    entry.candidate.simulated === true;
  const cells =
    entry.cells ??
    entry.matchIndices.flatMap((matchIndex) =>
      Array.from({ length: roundsPerMatch }, (_, roundIndex) => ({
        matchIndex,
        roundIndex,
      })),
    );
  const schedule = new Set(
    cells.map(({ matchIndex, roundIndex }) => matchIndex + "/" + roundIndex),
  );
  assert.ok(
    schedule.size === cells.length && schedule.size > 0,
    "Expected distinct scheduled cells for " + id,
  );
  assert.ok(
    cells.every(
      ({ matchIndex, roundIndex }) =>
        indexIn(matchIndex, matchCount) && indexIn(roundIndex, roundsPerMatch),
    ),
    "Deal or rotation outside suite for " + id,
  );
  const seen = new Set();
  const failures = [...(entry.failures ?? [])];
  const rounds = [];
  let timeouts = 0,
    decisions = 0,
    fallbacks = 0,
    fallbackObserved = 0;
  let latencySum = 0,
    latencyCount = 0,
    costSum = 0,
    pricedAttempts = 0,
    attempts = 0;
  for (const {
    matchIndex,
    roundIndex,
    seat,
    dealer,
    report,
    path,
  } of entry.rounds) {
    const cell = matchIndex + "/" + roundIndex;
    assert.ok(schedule.has(cell), "Unscheduled round for " + id + ": " + cell);
    assert.ok(!seen.has(cell), "Duplicate round for " + id + ": " + cell);
    seen.add(cell);
    const row = report?.seats?.find((s) => s.candidate && s.seat === seat);
    if (
      !report?.completed ||
      !report.ledgerVerified ||
      !report.replay?.verified ||
      !indexIn(seat, 4) ||
      !indexIn(dealer, 4) ||
      !Number.isSafeInteger(row?.score)
    ) {
      failures.push({
        matchIndex,
        roundIndex,
        error: report?.replay?.error ?? "Unverified round or seat",
      });
      continue;
    }
    rounds.push({
      matchIndex,
      roundIndex,
      seat,
      dealer,
      score: row.score,
      firstPlace: row.firstPlace,
      path,
    });
    const h = report.harness;
    decisions += report.decisionCount ?? report.decisions?.length ?? 0;
    if (!h) continue;
    timeouts += h.timeouts;
    fallbacks += h.fallbacks.count;
    fallbackObserved += h.fallbacks.observed;
    for (const ms of h.latencyMs) {
      latencySum += ms;
      latencyCount++;
    }
    attempts += h.attempts;
    costSum += h.costUsd.total ?? 0;
    pricedAttempts += h.costUsd.observedAttempts;
  }
  rounds.sort(
    (a, b) => a.matchIndex - b.matchIndex || a.roundIndex - b.roundIndex,
  );
  const firstPlaces = rounds.filter((r) => r.firstPlace).length;
  return {
    id,
    label,
    kind,
    revision,
    simulated,
    rank: null,
    cells,
    dealIndices: [...new Set(cells.map((cell) => cell.matchIndex))].sort(
      (a, b) => a - b,
    ),
    scheduled: cells.length,
    verified: rounds.length,
    meanScore: mean(rounds.map((r) => r.score)),
    dealerRounds: rounds.filter((r) => r.dealer === r.seat).length,
    firstPlaces,
    firstPlaceRate: rounds.length ? firstPlaces / rounds.length : null,
    decisions,
    timeouts,
    fallbacks: { count: fallbacks, observed: fallbackObserved },
    latencyMs: {
      mean: latencyCount ? latencySum / latencyCount : null,
      observed: latencyCount,
    },
    costUsd: {
      total: pricedAttempts ? costSum : null,
      pricedAttempts,
      attempts,
    },
    rounds,
    failures,
    versusEbony: null,
    matchedComparisons: [],
  };
}

/** Use every designated seat of a completed deal, including a human's single seat. */
export function compare(candidate, reference, suiteId) {
  const deals = [];
  const completed = (rounds) =>
    new Map(rounds.map((r) => [r.matchIndex + "/" + r.roundIndex, r]));
  const left = completed(candidate.rounds);
  const right = completed(reference.rounds);
  for (const matchIndex of candidate.dealIndices) {
    const rotations = candidate.cells
      .filter((c) => c.matchIndex === matchIndex)
      .map((c) => c.roundIndex);
    const pairs = rotations.map((rotation) => {
      const key = matchIndex + "/" + rotation;
      return [left.get(key), right.get(key)];
    });
    if (pairs.some(([a, b]) => !a || !b)) continue;
    assert.ok(
      pairs.every(([a, b]) => a.dealer === b.dealer && a.seat === b.seat),
      "Mismatched dealer or candidate seat in deal " + matchIndex,
    );
    const candidateMean = mean(pairs.map(([r]) => r.score));
    const referenceMean = mean(pairs.map(([, r]) => r.score));
    deals.push({
      dealIndex: matchIndex,
      rotations,
      candidateMean,
      referenceMean,
      difference: candidateMean - referenceMean,
    });
  }
  const differences = deals.map((d) => d.difference);
  return {
    referenceId: reference.id,
    deals,
    pairedRounds: deals.reduce((n, d) => n + d.rotations.length, 0),
    meanDifference: mean(differences),
    confidence95: bootstrap95(differences, suiteId),
  };
}

export function buildStandings({
  suiteId,
  profile = "rated",
  matchCount,
  roundsPerMatch,
  entries,
}) {
  assert.ok(
    typeof suiteId === "string" &&
      suiteId &&
      Number.isSafeInteger(matchCount) &&
      matchCount > 0 &&
      Number.isSafeInteger(roundsPerMatch) &&
      roundsPerMatch > 0,
    "Invalid suite",
  );
  const candidates = entries.map((e) =>
    summarize(e, matchCount, roundsPerMatch),
  );
  assert.equal(
    new Set(candidates.map((c) => c.id)).size,
    candidates.length,
    "Duplicate candidate ID",
  );
  const controls = candidates.filter((c) => c.kind === "ebony");
  assert.ok(controls.length <= 1, "Expected a single Ebony control");
  const control = controls[0];
  for (const c of candidates) {
    const human = c.kind === "human" || c.simulated;
    if (control) c.versusEbony = compare(c, control, suiteId);
    if (human)
      c.matchedComparisons = candidates
        .filter((r) => r.kind !== "human" && !r.simulated)
        .map((r) => (r === control ? c.versusEbony : compare(c, r, suiteId)));
  }
  const ranked = candidates
    .filter(
      (c) =>
        c.kind !== "human" &&
        !c.simulated &&
        c.scheduled === matchCount * roundsPerMatch &&
        c.verified === c.scheduled,
    )
    .sort((a, b) => b.meanScore - a.meanScore || a.id.localeCompare(b.id));
  for (const [i, c] of ranked.entries())
    c.rank =
      i && ranked[i - 1].meanScore === c.meanScore ? ranked[i - 1].rank : i + 1;
  candidates.sort(
    (a, b) =>
      (a.rank ?? Infinity) - (b.rank ?? Infinity) || a.id.localeCompare(b.id),
  );
  return {
    suiteId,
    profile,
    dealCount: matchCount,
    rotationsPerDeal: roundsPerMatch,
    controlId: control?.id ?? null,
    candidates,
  };
}

const cell = (s) =>
  String(s)
    .replace(/[\r\n]/g, " ")
    .replaceAll("|", "\\|");
const display = (n, decimals = 2) => (n == null ? "—" : n.toFixed(decimals));
const nameOf = (c) =>
  c.simulated ? c.label + " (simulated browser pilot)" : c.label;
const linkTo = (path, name) =>
  path.replaceAll("\\", "/").split("/").map(encodeURIComponent).join("/") +
  "/" +
  name;

export function markdown(standings) {
  const { suiteId, dealCount, rotationsPerDeal, candidates } = standings;
  const lines = [
    standings.profile === "smoke"
      ? "# Mahjong smoke-test standings (public deals)"
      : "# Mahjong benchmark standings",
    "",
    `Suite ${cell(suiteId)} · ${dealCount} deals × ${rotationsPerDeal} seat rotations per automated candidate · three Ebony opponents.`,
    "",
    "| Rank | Candidate | Verified / scheduled | Mean points | Difference vs Ebony | Paired rounds | 95% deal bootstrap interval | Rounds as dealer | First place (ties included) |",
    "|---:|---|---:|---:|---:|---:|---|---:|---:|",
  ];
  for (const c of candidates) {
    const v = c.versusEbony;
    lines.push(
      "| " +
        [
          c.rank ?? "—",
          cell(nameOf(c)),
          `${c.verified}/${c.scheduled}`,
          display(c.meanScore),
          display(v?.meanDifference),
          v?.pairedRounds ?? 0,
          v?.confidence95?.map((n) => display(n)).join(" to ") ?? "—",
          c.dealerRounds,
          c.verified
            ? `${c.firstPlaces}/${c.verified} (${display(c.firstPlaceRate * 100, 1)}%)`
            : "—",
        ].join(" | ") +
        " |",
    );
  }
  lines.push(
    "",
    "## Decision reliability and playing cost",
    "",
    "| Candidate | Timeouts / decisions | Fallbacks / observed choices | Mean latency (ms) | Timed choices | Observed cost (USD) | Priced / recorded attempts |",
    "|---|---:|---:|---:|---:|---:|---:|",
  );
  for (const c of candidates)
    lines.push(
      "| " +
        [
          cell(nameOf(c)),
          `${c.timeouts}/${c.decisions}`,
          `${c.fallbacks.count}/${c.fallbacks.observed}`,
          display(c.latencyMs.mean, 1),
          c.latencyMs.observed,
          display(c.costUsd.total, 4),
          `${c.costUsd.pricedAttempts}/${c.costUsd.attempts}`,
        ].join(" | ") +
        " |",
    );
  for (const c of candidates) {
    if (c.matchedComparisons.some((v) => v.deals.length)) {
      lines.push(
        "",
        "## Matched comparisons for " + cell(nameOf(c)),
        "",
        "Each reference plays the same deal from the same seat. The smaller human schedule gives a less precise comparison.",
        "",
        "| Deal | Seat rotation | Reference | Candidate points/round | Reference points/round | Difference |",
        "|---:|---|---|---:|---:|---:|",
      );
      for (const v of c.matchedComparisons) {
        for (const d of v.deals)
          lines.push(
            "| " +
              [
                d.dealIndex + 1,
                d.rotations.join(", "),
                cell(v.referenceId),
                display(d.candidateMean),
                display(d.referenceMean),
                display(d.difference),
              ].join(" | ") +
              " |",
          );
        if (v.deals.length)
          lines.push(
            "| " +
              [
                "Mean",
                "—",
                cell(v.referenceId),
                display(mean(v.deals.map((d) => d.candidateMean))),
                display(mean(v.deals.map((d) => d.referenceMean))),
                display(v.meanDifference),
              ].join(" | ") +
              " |",
          );
      }
    }
  }
  lines.push("", "## Verified rounds", "");
  for (const c of candidates) {
    lines.push("### " + cell(nameOf(c)), "");
    for (const m of c.dealIndices) {
      const links = c.rounds
        .filter((r) => r.matchIndex === m)
        .map(
          (r) =>
            `[Seat ${r.seat} · ${r.score} pts](<${linkTo(r.path, "report.md")}>)`,
        );
      if (links.length) lines.push(`- Deal ${m + 1} · ${links.join(", ")}`);
    }
    for (const f of c.failures)
      lines.push(
        `- Deal ${f.matchIndex + 1}, rotation ${f.roundIndex} · ${cell(f.error ?? f.message ?? f.reason ?? "Failed attempt")}`,
      );
    lines.push("");
  }
  return lines.join("\n") + "\n";
}

export async function saveStandings(out, standings) {
  await mkdir(out, { recursive: true });
  await writeAtomic(
    join(out, "standings.json"),
    JSON.stringify(standings, null, 2) + "\n",
  );
  await writeAtomic(join(out, "standings.md"), markdown(standings));
}
