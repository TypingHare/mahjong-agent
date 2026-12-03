import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile, readdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { isDeepStrictEqual, parseArgs } from "node:util";
import { pathToFileURL } from "node:url";
import {
  legalProposal,
  moveOf,
  replaySeatTimeline,
  scoreTable,
} from "./archive.mjs";
import { createCandidateClient } from "./benchmark-seat.mjs";
import {
  installedVersions,
  roundSeed,
  validateSuite,
  verifyConditions,
} from "./benchmark-suite.mjs";
import { writeAtomic } from "./reviewer.mjs";
import { diagnose, indexTrace, validateManifest } from "./trace.mjs";

const readJSON = async (file) =>
  JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
async function readTrace(file) {
  try {
    return await readJSON(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}
const newCount = () => ({ matches: 0, total: 0, percent: null });
function countMove(count, matches) {
  count.total++;
  count.matches += Number(matches);
  count.percent = (100 * count.matches) / count.total;
}

/** Ask Ebony before exposing the recorded answer. Its replies never enter the
 * replay engine: the next observation always follows the actual archived move. */
export async function compareRound({
  archive,
  manifest,
  trace,
  python = "python",
  createReference,
}) {
  assert.ok(manifest, "A manifest identifying the candidate is required");
  validateManifest(manifest, archive);
  const seat = manifest.candidate.seat;
  const candidateId = manifest.candidateId ?? manifest.configuration;
  const { frames, decisions } = replaySeatTimeline(archive, seat);
  const audit = scoreTable(archive, seat);
  assert.ok(audit.ledgerVerified, audit.ledgerError);
  const attempts = indexTrace(trace, manifest);
  const candidates = new Map(decisions.map((d) => [d.index, d]));
  const reference = createReference
    ? createReference()
    : createCandidateClient({ candidate: { kind: "ebony" }, python });
  const rows = [];
  try {
    for (const frame of frames) {
      const decision = candidates.get(frame.decisionIndex);
      const provenance = decision
        ? diagnose(
            decision,
            attempts.get(decision.key) ?? [],
            manifest.settings?.workers,
            manifest.settings?.clearMissingSuitFirst,
          )
        : null;
      const accepted = provenance?.attempts.find(
        (a) => a.attemptId === provenance.acceptedAttemptId,
      );
      const reportedSource = accepted?.controller?.source ?? accepted?.source;
      const source = [
        "gate",
        "llm",
        "bot",
        "backup",
        "fallback",
        "fleet",
        "fixed",
      ].includes(reportedSource)
        ? reportedSource
        : "unspecified";
      let origin = provenance?.origin;
      if (accepted?.simulatedInput || manifest.settings?.simulatedInput)
        origin = "simulated";
      if (origin === "harness" && ["backup", "fallback"].includes(source))
        origin = "fallback";
      if (
        origin === "harness" &&
        candidateId === "team-llm" &&
        !["gate", "llm"].includes(source)
      )
        origin = "unattributed team-llm source";
      const choose = Boolean(decision);
      // The only adapter inputs are the observed seat, its public/private view,
      // and whether a decision is requested. No trace, archive, or move is sent.
      const reply = await reference.request(
        { seat, view: frame.view, choose },
        { signal: AbortSignal.timeout(60_000) },
      );
      if (!decision) continue;
      const phase = decision.situation.view.phase;
      assert.ok(
        legalProposal(reply.move, frame.view, seat),
        "Ebony returned an illegal move at decision " + decision.index,
      );
      const ebonyMove = moveOf(reply.move, phase);
      rows.push({
        index: decision.index,
        phase,
        origin,
        source,
        forced: decision.forced,
        situation: decision.situation,
        recordedMove: decision.move,
        ebonyMove,
        matches:
          origin === "harness"
            ? isDeepStrictEqual(ebonyMove, decision.move)
            : null,
        ebonyFallback: Boolean(reply.fallback),
      });
    }
  } finally {
    await reference.close();
  }
  return {
    gameId: archive.game.id,
    candidateId,
    revision: manifest.revision,
    suiteId: manifest.suiteId ?? null,
    rulesVersion: manifest.rulesVersion,
    seat,
    matchIndex: manifest.matchIndex ?? null,
    roundIndex: manifest.roundIndex ?? null,
    traceAvailable: trace != null,
    observedFrames: frames.length,
    decisions: rows,
  };
}

/** Micro-average all eligible decisions. A round with twenty decisions counts
 * twenty times; forced choices are also shown as a separate sensitivity check. */
export function summarizeAgreement(rounds) {
  const all = newCount(),
    nonForced = newCount(),
    forced = newCount(),
    bySource = {},
    byPhase = {},
    excluded = {};
  let candidateTurns = 0,
    ebonyFallbacks = 0;
  for (const round of rounds)
    for (const row of round.decisions) {
      candidateTurns++;
      if (row.matches === null) {
        excluded[row.origin] = (excluded[row.origin] ?? 0) + 1;
        continue;
      }
      countMove(all, row.matches);
      countMove((byPhase[row.phase] ??= newCount()), row.matches);
      countMove((bySource[row.source] ??= newCount()), row.matches);
      countMove(row.forced ? forced : nonForced, row.matches);
      if (row.ebonyFallback) ebonyFallbacks++;
    }
  return {
    all,
    nonForced,
    forced,
    byPhase,
    bySource,
    excluded,
    candidateTurns,
    ebonyFallbacks,
    observedFrames: rounds.reduce((s, r) => s + r.observedFrames, 0),
    referenceChoices: candidateTurns,
  };
}

const rate = (c) => (c.percent == null ? "n/a" : c.percent.toFixed(1) + "%");
const describe = (c) => rate(c) + " (" + c.matches + "/" + c.total + ")";
const escapeXml = (v) =>
  String(v).replace(
    /[<>&"']/g,
    (c) =>
      ({
        "<": "&lt;",
        ">": "&gt;",
        "&": "&amp;",
        '"': "&quot;",
        "'": "&apos;",
      })[c],
  );

export function renderAgreement(report) {
  const { summary: s } = report;
  const rows = [
    ["All choices", s.all],
    ["Non-forced", s.nonForced],
    ...Object.entries(s.byPhase),
  ];
  const height = 138 + rows.length * 42;
  const svgRows = rows.map(([label, c], i) => {
    const y = 96 + 42 * i;
    return (
      '<text x="24" y="' +
      (y + 15) +
      '">' +
      escapeXml(label) +
      "</text>" +
      '<rect x="150" y="' +
      y +
      '" width="338" height="18" fill="#ecf0f4"/>' +
      '<rect x="150" y="' +
      y +
      '" width="' +
      (c.percent ?? 0) * 3.38 +
      '" height="18" fill="' +
      (i === 0 ? "#175e52" : "#457898") +
      '"/>' +
      '<text x="506" y="' +
      (y + 15) +
      '">' +
      escapeXml(describe(c)) +
      "</text>"
    );
  });
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 720 ' +
    height +
    '" role="img" aria-labelledby="title desc">' +
    '<title id="title">Action agreement with Ebony</title><desc id="desc">Exact action and tile matches over eligible choices.</desc>' +
    '<rect width="100%" height="100%" fill="white"/><g font-family="system-ui, sans-serif" font-size="14" fill="#142833">' +
    '<text x="24" y="36" font-size="24" font-weight="700">Action agreement with Ebony</text>' +
    '<text x="24" y="64">' +
    escapeXml(report.candidate) +
    " · " +
    report.roundsVerified +
    "/" +
    report.roundsExpected +
    " rounds · matches / eligible choices</text>" +
    svgRows.join("") +
    '<text x="24" y="' +
    (height - 15) +
    '" fill="#456070">Bars use a common 0–100% scale. Forced decisions are included in the overall rate.</text></g></svg>\n'
  );
}

function markdown(report) {
  const { summary: s } = report;
  const lines = [
    "# Action agreement with Ebony",
    "",
    "Candidate: " +
      String(report.candidate).replace(/[\r\n]/g, " ") +
      ". Verified rounds: " +
      report.roundsVerified +
      "/" +
      report.roundsExpected +
      ".",
    "",
    "Exact matches: **" +
      describe(s.all) +
      "**. Non-forced choices: **" +
      describe(s.nonForced) +
      "**.",
    "",
    "![Agreement by phase](agreement.svg)",
    "",
    "| Phase | Matches | Eligible choices | Agreement |",
    "|---|---:|---:|---:|",
  ];
  for (const [phase, c] of Object.entries(s.byPhase))
    lines.push(
      "| " +
        phase +
        " | " +
        c.matches +
        " | " +
        c.total +
        " | " +
        rate(c) +
        " |",
    );
  lines.push(
    "",
    "Ebony observed " +
      s.observedFrames +
      " pre-action snapshots and answered all " +
      s.referenceChoices +
      " candidate opportunities. Forced choices counted: " +
      describe(s.forced) +
      ".",
    "",
    "Candidate turns: " +
      s.candidateTurns +
      ". Excluded by origin: " +
      (Object.entries(s.excluded)
        .map(([k, v]) => k + " " + v)
        .join(", ") || "none") +
      ". Scored Ebony adapter fallbacks: " +
      s.ebonyFallbacks +
      ".",
    "",
    "Each accepted, attributable automated candidate choice contributes one comparison. For team-llm, eligible controller sources are gate and llm. Backups, timeouts, human, simulated, and unattributed actions remain visible in the exclusions. A match requires the same action and tiles or missing suit; exchange tile order is immaterial. Ebony observes intervening seat snapshots, and the recorded move determines the next position.",
    "",
    "Reference policy: " + report.ebonyVersion + ".",
  );
  lines.push(
    "",
    "| Scored source | Matches | Choices | Agreement |",
    "|---|---:|---:|---:|",
  );
  for (const [source, c] of Object.entries(s.bySource))
    lines.push(
      "| " +
        source +
        " | " +
        c.matches +
        " | " +
        c.total +
        " | " +
        rate(c) +
        " |",
    );
  if (report.failures.length)
    lines.push(
      "",
      "## Unscored rounds",
      "",
      ...report.failures.map((f) => "- " + f.cell + ": " + f.error),
    );
  return lines.join("\n") + "\n";
}

async function loadBatch(base, python) {
  const candidate = await readJSON(join(base, "candidate.json"));
  assert.ok(
    candidate.kind !== "human" && !candidate.settings?.simulatedInput,
    "Select the automated candidate whose decisions should be compared",
  );
  const suite = await readJSON(resolve(base, "../..", "suite.json"));
  const tournament =
    suite.mode === "fixed" ? await import("./tournament.mjs") : null;
  if (tournament) {
    const { suiteId, ...spec } = suite;
    assert.equal(
      suiteId,
      createHash("sha256").update(JSON.stringify(spec)).digest("hex"),
      "Fixed suite changed",
    );
  } else validateSuite(suite);
  const folders = new Set(
    (await readdir(base, { withFileTypes: true }))
      .filter((d) => d.isDirectory())
      .map((d) => d.name),
  );
  const rounds = [],
    failures = [],
    games = new Set();
  const deals = suite.matchCount,
    rotations = suite.roundsPerMatch;
  assert.ok(
    Number.isInteger(deals) && deals > 0 && rotations === 4,
    "Expected a fixed-opponent suite with four seat rotations per deal",
  );
  for (let i = 0; i < deals; i++)
    for (let j = 0; j < rotations; j++) {
      const cell = "deal-" + String(i + 1).padStart(2, "0") + "-rotation-" + j;
      try {
        assert.ok(folders.has(cell), "Round archive missing");
        const dir = join(base, cell);
        const [archive, manifest, trace] = await Promise.all([
          readJSON(join(dir, "archive.json")),
          readJSON(join(dir, "manifest.json")),
          readTrace(join(dir, "trace.json")),
        ]);
        if (tournament)
          tournament.verifyRound(
            suite,
            tournament.lineupFor("fixed", [candidate], suite.opponent, i, j),
            archive,
            manifest,
            roundSeed(suite, i),
            i,
            j,
          );
        else
          verifyConditions({
            suite,
            candidate,
            matchIndex: i,
            roundIndex: j,
            archive,
            manifest,
          });
        assert.ok(!games.has(archive.game.id), "Duplicate game UUID");
        const round = await compareRound({ archive, manifest, trace, python });
        games.add(round.gameId);
        rounds.push(round);
      } catch (error) {
        failures.push({ cell, error: error.message });
      }
    }
  return {
    candidate: candidate.id,
    roundsExpected: deals * rotations,
    rounds,
    failures,
  };
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      "candidate-dir": { type: "string" },
      archive: { type: "string" },
      manifest: { type: "string" },
      trace: { type: "string" },
      out: { type: "string" },
      python: { type: "string", default: "python" },
    },
  });
  assert.ok(
    v.out &&
      (v["candidate-dir"]
        ? !(v.archive || v.manifest || v.trace)
        : v.archive && v.manifest),
    "Usage: node eval/agreement.mjs (--candidate-dir DIR | --archive FILE --manifest FILE [--trace FILE]) --out DIR [--python PATH]",
  );
  let batch;
  if (v["candidate-dir"])
    batch = await loadBatch(resolve(v["candidate-dir"]), v.python);
  else {
    const [archive, manifest, trace] = await Promise.all([
      readJSON(v.archive),
      readJSON(v.manifest),
      v.trace ? readJSON(v.trace) : null,
    ]);
    const round = await compareRound({
      archive,
      manifest,
      trace,
      python: v.python,
    });
    batch = {
      candidate: round.candidateId,
      roundsExpected: 1,
      rounds: [round],
      failures: [],
    };
  }
  const report = {
    ...batch,
    roundsVerified: batch.rounds.length,
    ebonyVersion: (await installedVersions()).opponentVersion,
    summary: summarizeAgreement(batch.rounds),
  };
  const out = resolve(v.out);
  await mkdir(out, { recursive: true });
  await Promise.all(
    [
      ["agreement.json", JSON.stringify(report, null, 2) + "\n"],
      ["agreement.md", markdown(report)],
      ["agreement.svg", renderAgreement(report)],
    ].map(([name, contents]) => writeAtomic(join(out, name), contents)),
  );
  console.log(
    report.candidate +
      " · " +
      describe(report.summary.all) +
      " · " +
      report.roundsVerified +
      "/" +
      report.roundsExpected +
      " rounds · " +
      out,
  );
  if (report.failures.length || !report.summary.all.total) process.exitCode = 1;
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
