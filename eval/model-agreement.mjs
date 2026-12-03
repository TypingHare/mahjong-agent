/** Replay the three archived two-worker cohorts against the bundled Ebony policy. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { compareRound, summarizeAgreement } from "./agreement.mjs";
import { cellName, readJSON } from "./benchmark.mjs";
import { installedVersions, roundSeed } from "./benchmark-suite.mjs";
import { paidEvidence } from "./model-benchmark.mjs";
import { lineupFor, pigSettlement, verifyRound } from "./tournament.mjs";
import { writeAtomic } from "./reviewer.mjs";

const runs = fileURLToPath(new URL("./runs/", import.meta.url));
const friday = join(runs, "friday-demo");
const nano = "team-two-simple-clear-first-100";
const mini = "team-two-simple-clear-first-mini-100";
const terra = "team-two-gpt-6.1-terra-100";
const cohorts = [
  {
    id: "team-two",
    label: "GPT-5.4 nano",
    model: "gpt-5.4-nano-2026-03-17",
    run: nano,
    sources: { pilot: "pilot-team-two-simple-clear-first", extension: nano },
  },
  {
    id: "team-two-gpt-5-4-mini",
    label: "GPT-5.4 mini",
    model: "gpt-5.4-mini-2026-03-17",
    run: mini,
    sources: {
      "pilot-part1": "pilot-team-two-simple-clear-first-mini",
      "pilot-part2": "pilot-team-two-simple-clear-first-mini-part2",
      extension: mini,
    },
  },
  {
    id: "team-two-gpt-6-1-terra",
    label: "GPT-6.1 Terra",
    model: "gpt-6.1-terra",
    run: terra,
  },
];
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");
const percent = (count) =>
  count?.total ? count.percent.toFixed(1) + "%" : "—";
export const agreementCount = (c) =>
  c?.total ? percent(c) + " (" + c.matches + "/" + c.total + ")" : "—";

async function replayModel(cohort, reference, python) {
  const split = !!cohort.sources;
  const report = await readJSON(
    join(runs, cohort.run, split ? "results.json" : "model-results.json"),
  );
  assert.equal(report.rounds.length, 100);
  const reportedScore = split
    ? report.summary.totalNetPoints
    : report.totalNetPoints;
  const sources = new Map();
  for (const dir of new Set(
    Object.values(cohort.sources ?? { tournament: cohort.run }),
  )) {
    const suite = await readJSON(join(runs, dir, "suite.json"));
    for (const field of [
      "privateSeed",
      "engine",
      "rulesVersion",
      "opponentVersion",
    ])
      assert.equal(
        suite[field],
        reference[field],
        "Different " + field + " in " + dir,
      );
    assert.equal(suite.opponent.kind, "simple");
    assert.equal(suite.opponent.id, "simple");
    const candidate =
      suite.candidate ??
      (await readJSON(join(runs, dir, "model-candidate.json")));
    assert.equal(candidate.model, cohort.model);
    assert.equal(candidate.settings.workers, 2);
    assert.ok(
      candidate.settings.clearMissingSuitFirst &&
        !candidate.settings.offlineControl,
    );
    sources.set(dir, { suite, candidate });
  }
  const cells = new Set(),
    games = new Set(),
    rounds = [];
  let totalScore = 0;
  for (const row of report.rounds) {
    const { matchIndex, roundIndex } = row;
    assert.ok(
      Number.isInteger(matchIndex) && matchIndex >= 0 && matchIndex < 25,
    );
    assert.ok(
      Number.isInteger(roundIndex) && roundIndex >= 0 && roundIndex < 4,
    );
    const cell = cellName(row);
    assert.ok(!cells.has(cell) && !games.has(row.gameId));
    cells.add(cell);
    games.add(row.gameId);
    const source = split ? cohort.sources[row.source] : cohort.run;
    const { suite, candidate } = sources.get(source);
    const dir = join(
      runs,
      source,
      split ? "rounds" : join("candidates", candidate.id),
      cell,
    );
    const [bytes, manifest, trace] = await Promise.all([
      readFile(join(dir, "archive.json")),
      readJSON(join(dir, "manifest.json")),
      readJSON(join(dir, "trace.json")),
    ]);
    const archive = JSON.parse(bytes);
    const lineup = lineupFor(
      "fixed",
      [candidate],
      suite.opponent,
      matchIndex,
      roundIndex,
    );
    verifyRound(
      suite,
      lineup,
      archive,
      manifest,
      roundSeed(reference, matchIndex),
      matchIndex,
      roundIndex,
    );
    assert.equal(manifest.gameId, row.gameId);
    assert.equal(row.seat, lineup.seat);
    assert.equal(archive.record.scores[row.seat], row.score);
    const evidence = paidEvidence(archive, manifest, trace);
    const replay = await compareRound({ archive, manifest, trace, python });
    assert.equal(
      replay.decisions.filter((d) => d.source === "fleet" && d.matches !== null)
        .length,
      evidence.meteredDecisions,
    );
    const pigs = pigSettlement(archive.game);
    rounds.push({
      gameId: row.gameId,
      matchIndex,
      roundIndex,
      seat: row.seat,
      suiteId: suite.suiteId,
      source,
      archiveSha256: digest(bytes),
      netPoints: row.score,
      penaltyRounds: pigs.pigRounds[row.seat],
      penaltyPaid: pigs.pigPaid[row.seat],
      observedFrames: replay.observedFrames,
      decisions: replay.decisions.map(({ situation, ...decision }) => decision),
    });
    totalScore += row.score;
    if (rounds.length % 25 === 0)
      console.log(cohort.label + ": " + rounds.length + "/100 replayed");
  }
  assert.equal(totalScore, reportedScore);
  return {
    id: cohort.id,
    label: cohort.label,
    model: cohort.model,
    totalScore,
    summary: summarizeAgreement(rounds),
    rounds,
  };
}

function chart(models) {
  const rows = models
    .map((m, i) => {
      const y = 124 + i * 72;
      const bars = [
        [m.summary.all, "#126b68"],
        [m.summary.bySource.fleet, "#476c98"],
      ]
        .map(([c, color], j) => {
          const width = c.percent * 4,
            top = y + j * 23;
          return (
            '<rect x="168" y="' +
            top +
            '" width="400" height="16" rx="2" fill="#e6e9e5"/><rect x="168" y="' +
            top +
            '" width="' +
            width +
            '" height="16" rx="2" fill="' +
            color +
            '"/><text x="586" y="' +
            (top + 14) +
            '">' +
            agreementCount(c) +
            "</text>"
          );
        })
        .join("");
      return (
        '<text x="26" y="' +
        (y + 24) +
        '" font-weight="650">' +
        m.label +
        "</text>" +
        bars
      );
    })
    .join("");
  return (
    '<svg xmlns="http://www.w3.org/2000/svg" width="780" height="350" viewBox="0 0 780 350" role="img" aria-labelledby="title desc"><title id="title">Exact action agreement with Ebony</title><desc id="desc">Each model played 100 games. Bars show the percentage of matching moves on a common zero to one hundred percent scale. Counts show matches divided by choices.</desc><rect width="780" height="350" rx="14" fill="#f7f6f1"/><g font-family="system-ui, sans-serif" font-size="16" fill="#162e38"><text x="26" y="40" font-weight="700" font-size="25">Exact action agreement with Ebony</text><rect x="26" y="61" width="15" height="15" fill="#126b68"/><text x="49" y="74">All harness decisions</text><rect x="291" y="61" width="15" height="15" fill="#476c98"/><text x="314" y="74">LLM decisions only</text><text x="168" y="107">0%</text><text x="568" y="107" text-anchor="end">100%</text><text x="586" y="107">Matches / choices</text>' +
    rows +
    "</g></svg>\n"
  );
}

function markdown(models) {
  const lines = [
    "# Action agreement with Ebony",
    "",
    "Each model played the same 25 deals in all four seats against three Simple bots. Ebony saw only the candidate seat’s pre-action observations. A match requires the same action and tile parameters. The comparison follows the moves actually played in each game.",
    "",
    "![Exact action agreement](models.svg)",
    "",
    "| Harness | All decisions | LLM decisions only | Fixed clear-first rule | Multiple legal choices |",
    "| --- | ---: | ---: | ---: | ---: |",
    ...models.map(
      (m) =>
        "| " +
        [
          m.label,
          ...[
            m.summary.all,
            m.summary.bySource.fleet,
            m.summary.bySource.fixed,
            m.summary.nonForced,
          ].map(agreementCount),
        ].join(" | ") +
        " |",
    ),
    "",
    "## Agreement by game phase",
    "",
    "| Phase | " + models.map((m) => m.label).join(" | ") + " |",
    "| --- | ---: | ---: | ---: |",
  ];
  for (const phase of new Set(
    models.flatMap((m) => Object.keys(m.summary.byPhase)),
  ))
    lines.push(
      "| " +
        [
          phase,
          ...models.map((m) => agreementCount(m.summary.byPhase[phase])),
        ].join(" | ") +
        " |",
    );
  lines.push(
    "",
    "Percentages pool decisions across each model’s 100 games. The overall rate includes the fixed clear-first rule. Models can encounter different later states after choosing different moves. [Per-decision comparisons and archive digests](models.json)",
    "",
  );
  return lines.join("\n");
}

async function main() {
  const reference = await readJSON(join(friday, "fixed", "suite.json"));
  const versions = await installedVersions();
  assert.equal(versions.opponentVersion, reference.opponentVersion);
  assert.equal(versions.engine, reference.engine);
  const models = await Promise.all(
    cohorts.map((c) => replayModel(c, reference, "python")),
  );
  assert.equal(
    new Set(models.flatMap((m) => m.rounds.map((r) => r.gameId))).size,
    300,
  );
  const svg = chart(models);
  const out = join(friday, "agreement");
  await mkdir(out, { recursive: true });
  await Promise.all([
    writeAtomic(join(out, "models.svg"), svg),
    writeAtomic(join(out, "models.md"), markdown(models)),
    writeAtomic(
      join(out, "models.json"),
      JSON.stringify({
        format: "model-ebony-agreement-v1",
        seed: reference.privateSeed,
        ebonyVersion: versions.opponentVersion,
        chartSha256: digest(svg),
        models,
      }) + "\n",
    ),
  ]);
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
  });
