/** Prepare free controls, run the approved LLM cohort, or rebuild the portable demo. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { access, mkdir, readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { writeAtomic } from "./reviewer.mjs";
import { runTournament } from "./tournament.mjs";
import { agreementCount } from "./model-agreement.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const defaultOut = join(root, "eval", "runs", "friday-demo");
const seed = "friday-demo-v3";
const mixedExternal = ["eval/external/joaquin.json", "eval/external/tog.json"];
const fixedExternal = [...mixedExternal, "eval/external/tog-clear-first.json"];
const mixedIds = ["ebony", "joaquin", "tog", "team-llm"];
const fixedIds = [...mixedIds, "tog-clear-first"];
const titles = {
  ebony: "Ebony",
  joaquin: "Joaquin · BaselineAI",
  tog: "To-G · Normal",
  "tog-clear-first": "To-G · Clear First",
  "team-llm": "Team LLM harness",
  "team-two": "Team LLM · Clear First",
};
const twoWorkerIds = [
  "team-two",
  "team-two-gpt-5-4-mini",
  "team-two-gpt-6-1-terra",
];
const escape = (s) =>
  String(s).replace(
    /[&<>"']/g,
    (x) =>
      ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[
        x
      ],
  );
async function load(file) {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch (e) {
    if (e.code === "ENOENT") return null;
    throw e;
  }
}

async function command(bin, args, capture = false) {
  const child = spawn(bin, args, {
    cwd: root,
    windowsHide: true,
    stdio: ["ignore", capture ? "pipe" : "inherit", "inherit"],
  });
  const data = [];
  if (capture) child.stdout.on("data", (chunk) => data.push(chunk));
  await new Promise((ok, fail) => {
    child.once("error", fail);
    child.once("close", (code) =>
      code === 0 ? ok() : fail(Error(bin + " exited with code " + code)),
    );
  });
  return Buffer.concat(data).toString("utf8");
}
const opts = (dir, jobs, players, roster) => ({
  out: dir,
  seed,
  deals: "25",
  jobs: String(jobs),
  "expected-players": String(roster.length),
  player: players,
});

function eligibleTournament(r, mode) {
  if (!r) return null;
  assert.equal(r.mode, mode);
  assert.equal(r.dealCount, 25);
  assert.equal(r.roundsPerPlayer, 100);
  const playerIds = r.players.map((p) => p.id);
  assert.equal(new Set(playerIds).size, playerIds.length);
  if (mode === "fixed") {
    assert.equal(r.baseline, "simple");
    assert.ok(playerIds.every((id) => fixedIds.includes(id)));
  } else assert.deepEqual(playerIds.sort(), [...mixedIds].sort());
  return r;
}
const signed = (n) => (n > 0 ? "+" : "") + Number(n.toFixed(2));
function pointsTable(r, ids) {
  const rows = (r?.players ?? [])
    .slice()
    .sort((a, b) => (b.totalScore ?? -Infinity) - (a.totalScore ?? -Infinity));
  for (const id of ids)
    if (!rows.some((x) => x.id === id)) rows.push({ id, verified: 0 });
  return (
    "<table><thead><tr><th>Player</th><th>Verified rounds</th><th>Total net points</th></tr></thead><tbody>" +
    rows
      .map(
        (p) =>
          "<tr><td>" +
          escape((p.id === "team-two" ? p.label : titles[p.id]) ?? p.label) +
          "</td><td>" +
          p.verified +
          "/100</td><td>" +
          (p.totalScore == null ? "Pending" : signed(p.totalScore)) +
          "</td></tr>",
      )
      .join("") +
    "</tbody></table>"
  );
}
function selectedStandingsTable(rows) {
  const body = rows.map((p) => {
    const run = p.selection
      ? (p.selection === "highest" ? "Higher" : "Lower") +
        (p.run === "first" ? " · first run" : " · repeat run")
      : "Single run";
    return `<tr><th scope="row">${escape(p.label)}</th><td>${run}</td><td>${p.verified}/100</td><td>${signed(p.totalScore)}</td></tr>`;
  });
  return (
    '<div style="overflow-x:auto"><table class="selected-standings" aria-label="Standings by selected 100-game total"><thead><tr><th>Player</th><th>Run used</th><th>Verified rounds</th><th>Total net points</th></tr></thead><tbody>' +
    body.join("") +
    "</tbody></table></div>"
  );
}
function meanStandingsTable(rows) {
  const body = rows.map(
    (p) =>
      `<tr><th scope="row">${escape(p.label)}</th><td>${p.runCount}</td><td>${p.verified}/${p.scheduled}</td><td>${signed(p.totalScore)}</td></tr>`,
  );
  return (
    '<div style="overflow-x:auto"><table aria-label="Standings by mean 100-game score"><thead><tr><th>Player</th><th>100-game runs</th><th>Verified rounds</th><th>Mean total per 100 games</th></tr></thead><tbody>' +
    body.join("") +
    "</tbody></table></div>"
  );
}
function togComparison(fixed) {
  const stats = ["tog", "tog-clear-first"].map((id) =>
    fixed?.players.find((p) => p.id === id && p.verified === 100),
  );
  const metrics = ["totalScore", "pigRounds", "pigPaid"];
  const rows = [
    ...stats,
    Object.fromEntries(
      metrics.map((key) => [
        key,
        stats.every((p) => Number.isInteger(p?.[key]))
          ? stats[1][key] - stats[0][key]
          : null,
      ]),
    ),
  ];
  const labels = ["Normal", "Clear First", "Clear First minus Normal"];
  return (
    "<h3>Does clearing the missing suit first help To-G?</h3><p>Both versions use Simple to exchange three tiles and To-G Normal to declare a missing suit, claim tiles and win. Clear First always discards from its missing suit while it holds any tiles of that suit. The two versions played the same 25 deals from all four seats.</p>" +
    '<table class="tog-compare"><thead><tr><th>Version</th><th>Net points</th><th>Penalty rounds</th><th>Points paid</th></tr></thead><tbody>' +
    rows
      .map(
        (row, i) =>
          '<tr><th scope="row">' +
          labels[i] +
          "</th>" +
          metrics
            .map((key) => {
              const value = row?.[key];
              return (
                "<td>" +
                (Number.isInteger(value)
                  ? i === 2 || key === "totalScore"
                    ? signed(value)
                    : value
                  : "Pending") +
                "</td>"
              );
            })
            .join("") +
          "</tr>",
      )
      .join("") +
    "</tbody></table><p><small>A missing-suit penalty round is one in which the wall runs out while the player still holds tiles of their declared missing suit and has yet to win. Points paid for this penalty are already included in net points.</small></p>"
  );
}
function nanoRepeatTable({ full, baseline }) {
  const counts = full.totals?.length ?? 2;
  const headings = Array.from(
    { length: counts },
    (_, i) => `<th>Run ${i + 1}</th>`,
  ).join("");
  const rows = [
    ["Full harness (h3.8)", full],
    ["Clear-first baseline", baseline],
  ].map(([name, r]) => {
    const scores = [...(r.totals ?? [r.first, r.repeat]), r.mean];
    return `<tr><th scope="row">${name}</th>${scores.map((v) => `<td>${signed(v)}</td>`).join("")}</tr>`;
  });
  return (
    '<h3>How closely did nano reproduce its scores?</h3><table class="nano-repeat"><thead><tr><th>Policy</th>' +
    headings +
    "<th>Mean total</th></tr></thead><tbody>" +
    rows.join("") +
    `</tbody></table><p>For the same deal and seat, the average absolute score difference between runs was ${full.meanAbsoluteChange.toFixed(2)} points for the full harness and ${baseline.meanAbsoluteChange.toFixed(2)} for the baseline. Winning hands per 100 games were ${full.wins.join(" / ")} for the full harness and ${baseline.wins.join(" / ")} for the baseline.</p>` +
    "<p><small>The full harness used mini for legal win decisions. The clear-first baseline used nano for all model decisions.</small></p>"
  );
}
function modelRepeatTable({ mini, terra }) {
  const rows = [
    ["GPT-5.4 mini", mini],
    ["GPT-6.1 Terra", terra],
  ].map(
    ([name, r]) =>
      `<tr><th scope="row">${name}</th><td>${signed(r.first)}</td><td>${signed(r.repeat)}</td><td>${signed(r.mean)}</td><td>${r.perGameMean.toFixed(3)}</td><td>${r.wins.join(" / ")}</td><td>${r.meanWins}</td></tr>`,
  );
  return (
    '<h3>Mini and Terra on the same 100 games</h3><div style="overflow-x:auto"><table class="model-repeat"><thead><tr><th>Model</th><th>First total</th><th>Repeat total</th><th>Mean total</th><th>Mean points per game</th><th>Wins, first / repeat</th><th>Mean wins per 100</th></tr></thead><tbody>' +
    rows.join("") +
    "</tbody></table></div><p><small>The repeat used the restored h3.8 harness. Both runs used the same 25 deals from all four seats.</small></p>"
  );
}
async function figure(file, title, expectedSha256, description) {
  const bytes = await readFile(file);
  if (expectedSha256)
    assert.equal(
      createHash("sha256").update(bytes).digest("hex"),
      expectedSha256,
      "Chart and report are from different runs",
    );
  const url = "data:image/svg+xml;base64," + bytes.toString("base64");
  const isFixed = title === "fixed-points";
  const descriptions = {
    "fixed-points":
      "Verified net points and rounds with a missing-suit penalty against three Simple bots",
    "mixed-points":
      "Verified net points for the four players at the mixed table",
    "decision-agreement": "Team LLM and Ebony action agreement by phase",
    "model-agreement":
      "Exact agreement with Ebony across all harness decisions and LLM decisions only",
    "qa-simple-eight-round-agreement":
      "Simple and Ebony action agreement by phase over eight example rounds",
    "qa-l2-four-round-table":
      "Net points for the four players in the local L2 example",
  };
  const img =
    '<img src="' +
    url +
    '" alt="' +
    escape(description ?? descriptions[title]) +
    '">';
  const plot = isFixed
    ? '<div class="wide-plot" tabindex="0" role="region" aria-label="Fixed-opponent scores">' +
      img +
      "</div>"
    : img;
  const hint = isFixed
    ? '<span class="pan-hint">Scroll to see the full chart</span>'
    : "";
  return (
    "<figure>" +
    plot +
    "<figcaption>" +
    hint +
    '<a download="' +
    escape(title) +
    '.svg" href="' +
    url +
    '">Download SVG</a></figcaption></figure>'
  );
}

/** QA fixtures illustrate the scoring method while real team-LLM results are pending. */
async function example(out, mode) {
  const agreement = mode === "agreement";
  const dir = join(out, "qa", mode);
  const data = await load(
    join(dir, agreement ? "agreement.json" : "results.json"),
  );
  if (!data) return "";
  if (agreement) {
    if (
      data.candidate !== "simple" ||
      data.roundsExpected !== 8 ||
      data.roundsVerified !== 8 ||
      !data.summary?.all?.total
    )
      return "";
  } else {
    const roster = ["ebony", "joaquin", "team-l2-qa", "tog"];
    if (
      data.mode !== "mixed" ||
      data.dealCount !== 1 ||
      data.rounds?.length !== 4 ||
      data.players?.length !== 4 ||
      !roster.every((id) =>
        data.players.some((p) => p.id === id && p.verified === 4),
      )
    )
      return "";
  }
  const label = agreement
    ? "Simple and Ebony · 8 rounds"
    : "Four-player table with team L2 · 4 rounds";
  const note = agreement
    ? "Simple and Ebony chose the same action " +
      data.summary.all.matches +
      " times in " +
      data.summary.all.total +
      " decisions (" +
      data.summary.all.percent.toFixed(1) +
      "%). The chart breaks this down by phase."
    : "The local team L2 policy, Ebony, Joaquin and To-G rotated through all four seats on one deal. The chart shows each player’s net points over those four rounds.";
  let image;
  try {
    image = await figure(
      join(dir, agreement ? "agreement.svg" : "totals.svg"),
      agreement ? "qa-simple-eight-round-agreement" : "qa-l2-four-round-table",
    );
  } catch (error) {
    if (error.code === "ENOENT") return "";
    throw error;
  }
  return (
    '<details class="qa-example"><summary>Free example · ' +
    label +
    "</summary><p>" +
    note +
    " This example is excluded from the official team LLM results.</p>" +
    image +
    "</details>"
  );
}
/** Bundle only aggregate figures. A copy of index.html can be opened on its own. */
export async function publishDashboard(out) {
  await mkdir(out, { recursive: true });
  const fixed = eligibleTournament(
    await load(join(out, "fixed", "results.json")),
    "fixed",
  );
  const mixed = eligibleTournament(
    await load(join(out, "mixed", "results.json")),
    "mixed",
  );
  const agreement = await load(join(out, "agreement", "agreement.json"));
  const leaderboard = await load(join(out, "fixed", "leaderboard.json"));
  const expanded = leaderboard?.players.some((p) => p.id === twoWorkerIds[1]);
  const comparison = expanded
    ? await load(join(out, "agreement", "models.json"))
    : null;
  const originalIds = leaderboard
    ? [
        ...fixedIds.filter((id) => id !== "team-llm"),
        ...(expanded ? twoWorkerIds : ["team-two"]),
      ]
    : fixedIds;
  if (leaderboard) {
    assert.equal(leaderboard.format, "friday-fixed-leaderboard-v1");
    assert.equal(leaderboard.controlsSuiteId, fixed?.suiteId);
    assert.equal(leaderboard.teamCoverage?.pilot, 10);
    const n = leaderboard.teamCoverage.continuation;
    assert.ok(Number.isInteger(n) && n >= 0 && n <= 90);
    assert.deepEqual(
      leaderboard.players.map((p) => p.id).sort(),
      [...originalIds].sort(),
    );
    const paid = leaderboard.players.find((p) => p.id === "team-two");
    assert.equal(paid.verified, 10 + n);
    assert.equal(paid.totalScore === null, paid.verified !== 100);
    if (leaderboard.nanoRepeats)
      assert.equal(leaderboard.nanoRepeats.full.first, paid.totalScore);
    if (leaderboard.modelRepeats) {
      assert.ok(expanded);
      for (const [index, scores] of [
        [1, leaderboard.modelRepeats.mini],
        [2, leaderboard.modelRepeats.terra],
      ])
        assert.equal(
          scores.first,
          leaderboard.players.find((p) => p.id === twoWorkerIds[index])
            .totalScore,
        );
    }
    for (const control of fixed.players.filter((p) => p.id !== "team-llm")) {
      const row = leaderboard.players.find((p) => p.id === control.id);
      assert.deepEqual(
        [row.verified, row.totalScore, row.pigRounds, row.pigPaid],
        [
          control.verified,
          control.totalScore,
          control.pigRounds,
          control.pigPaid,
        ],
      );
    }
  }
  if (expanded) {
    assert.equal(comparison?.format, "model-ebony-agreement-v1");
    assert.deepEqual(
      comparison.models.map((m) => m.id),
      twoWorkerIds,
    );
    assert.equal(comparison.seed, leaderboard.seed);
    for (const model of comparison.models) {
      const cells = new Map(
        leaderboard.rounds.map((r) => [
          r.matchIndex + "/" + r.roundIndex,
          r.players[model.id],
        ]),
      );
      assert.equal(model.rounds.length, 100);
      for (const r of model.rounds) {
        const key = r.matchIndex + "/" + r.roundIndex,
          e = cells.get(key);
        assert.ok(
          e &&
            e.gameId === r.gameId &&
            e.archiveSha256 === r.archiveSha256 &&
            e.netPoints === r.netPoints,
        );
        cells.delete(key);
      }
      assert.equal(cells.size, 0);
    }
  }
  const means = leaderboard?.meanStandings;
  const selected = leaderboard?.selectedStandings;
  const standings = means ?? selected;
  const recorded = new Set(
    (fixed?.rounds ?? [])
      .filter((r) => r.id === "team-llm")
      .map((r) => r.gameId),
  );
  if (agreement) {
    assert.equal(agreement.candidate, "team-llm");
    assert.equal(agreement.roundsExpected, 100);
    assert.ok(
      agreement.rounds.every(
        (r) => recorded.has(r.gameId) && r.suiteId === fixed.suiteId,
      ),
      "Agreement must use the team LLM's exact fixed-opponent archives",
    );
  }
  const totals = (mode, r) =>
    r ? figure(join(out, mode, "totals.svg"), mode + "-points") : "";
  const coverage = (r) =>
    r?.players.filter((p) => p.verified === 100).length ?? 0;
  const ratio = agreement?.summary.all;
  const [a, b, agreementExample, mixedExample] = await Promise.all([
    leaderboard
      ? figure(
          join(out, "fixed", "leaderboard.svg"),
          "fixed-points",
          leaderboard.chartSha256,
          means
            ? "Fixed-opponent standings by mean net points per 100 games, with each GPT run shown below."
            : selected
              ? "Eight-player leaderboard using the higher run for the three full harnesses and the lower run for the nano baseline. Both runs and their means appear below."
              : leaderboard.nanoRepeats || leaderboard.modelRepeats
                ? "First-run leaderboard and matched 100-game repeat scores from the same deals and seats"
                : undefined,
        )
      : totals("fixed", fixed),
    mixed?.rounds.length ? totals("mixed", mixed) : "",
    comparison || ratio?.total ? "" : example(out, "agreement"),
    mixed?.rounds.length ? "" : example(out, "mixed"),
  ]);
  const html =
    '<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Sichuan Blood Battle benchmarks</title>' +
    "<style>*{box-sizing:border-box}body{margin:0;background:#f4f4ed;color:#192924;font:17px/1.6 system-ui,sans-serif}main{max-width:1080px;margin:auto;padding:40px 5vw}header{padding:22px 0;border-bottom:3px solid #315948}header p{margin:0}h1{font-size:clamp(30px,5vw,56px);margin:0 0 8px;letter-spacing:-.055em}h2{font-size:clamp(22px,3vw,34px);margin:0}nav{display:flex;gap:1.2em;flex-wrap:wrap;margin:16px 0}a{color:#215543}section{margin:30px 0;padding:clamp(18px,4vw,38px);background:#fff;border:1px solid #d7dfd5;border-radius:12px}p{max-width:72ch}small{color:#555e54}figure{margin:20px 0}img{display:block;width:100%;height:auto}figcaption{text-align:right;font-size:.86em}table{width:100%;border-collapse:collapse;font-variant-numeric:tabular-nums}th,td{text-align:right;padding:8px;border-bottom:1px solid #dde3dc}th:first-child,td:first-child{text-align:left}.result{font-size:1.3em;font-weight:650}@media print{body{background:white}main{max-width:none;padding:0}section{break-inside:avoid;border:0}nav,figcaption{display:none}}</style>" +
    "<style>.qa-example{margin:1.2em 0 .4em;border-left:3px solid #638778;background:#f3f6f3;padding:.65em .9em}.qa-example summary{cursor:pointer;color:#234b3b;font-weight:650}.qa-example[open] summary{margin-bottom:.6em}.qa-example figure{margin-bottom:0}.wide-plot{overflow-x:auto}.pan-hint{display:none}@media screen and (max-width:740px){.wide-plot img{min-width:860px}.pan-hint{display:block;float:left;color:#555e54}}</style>" +
    '<main><header><h1>Sichuan Blood Battle benchmarks</h1><p>Under the arena’s v3 rules, the four players’ net points add up to zero in every round.</p></header><nav><a href="#fixed">Fixed opponents</a><a href="#agreement">Action agreement</a><a href="#mixed">Mixed table</a></nav>' +
    '<section id="fixed"><small>' +
    (standings
      ? standings.filter((p) => p.verified === p.scheduled).length
      : coverage(leaderboard ?? fixed)) +
    "/" +
    (standings?.length ?? originalIds.length) +
    " players complete</small><h2>Who scores the most against three Simple bots?</h2><p>Each candidate plays the same 25 seeded deals from all four seats. " +
    (means
      ? "The standings show the mean net points per 100 games across all completed runs for each GPT entry and the single 100-game total for each rule-based player."
      : selected
        ? "The standings use the higher of two 100-game totals for the nano, mini and Terra full harnesses, the lower total for the nano clear-first baseline, and the single run for each of the four rule-based players. The comparisons below show both runs and their means."
        : leaderboard?.nanoRepeats || leaderboard?.modelRepeats
          ? "The leaderboard ranks each candidate’s first 100-game total. The repeat comparisons show how each model scored on a second run of the same schedule."
          : "We rank candidates by their total net points across the 100 rounds.") +
    "</p>" +
    a +
    (means
      ? meanStandingsTable(means)
      : selected
        ? selectedStandingsTable(selected)
        : pointsTable(leaderboard ?? fixed, originalIds)) +
    (expanded
      ? "<p><small>The three full harnesses used two workers and the same fixed rule for clearing the declared missing suit.</small></p>"
      : leaderboard
        ? "<p><small>The team entrant uses two LLM workers and a fixed discard rule for its declared missing suit. Its " +
          leaderboard.teamCoverage.pilot +
          " pilot rounds and " +
          leaderboard.teamCoverage.continuation +
          " additional verified rounds occupy distinct positions on this schedule.</small></p>"
        : "") +
    (leaderboard?.nanoRepeats ? nanoRepeatTable(leaderboard.nanoRepeats) : "") +
    (leaderboard?.modelRepeats
      ? modelRepeatTable(leaderboard.modelRepeats)
      : "") +
    togComparison(leaderboard ?? fixed) +
    "</section>" +
    '<section id="agreement"><small>' +
    (comparison
      ? "300/300 rounds verified"
      : (agreement?.roundsVerified ?? 0) + "/100 rounds verified") +
    "</small><h2>How often does each harness agree with Ebony?</h2><p>Ebony sees the hand, discards, melds and legal actions available to the seat before each decision. A match requires the same action and tiles. The replay follows the original moves, so each model encounters its own sequence of positions.</p>" +
    (comparison
      ? (await figure(
          join(out, "agreement", "models.svg"),
          "model-agreement",
          comparison.chartSha256,
        )) +
        '<div style="overflow-x:auto"><table><thead><tr><th>Harness</th><th>All decisions</th><th>LLM decisions only</th><th>Fixed clear-first rule</th></tr></thead><tbody>' +
        comparison.models
          .map(
            (m) =>
              '<tr><th scope="row">' +
              escape(m.label) +
              "</th>" +
              [
                m.summary.all,
                m.summary.bySource.fleet,
                m.summary.bySource.fixed,
              ]
                .map((c) => "<td>" + agreementCount(c) + "</td>")
                .join("") +
              "</tr>",
          )
          .join("") +
        "</tbody></table></div><p><small>Each fraction counts exact matches over eligible decisions. The overall rate includes the fixed clear-first rule.</small></p>"
      : ratio?.total
        ? '<p class="result">' +
          ratio.matches +
          " / " +
          ratio.total +
          " = " +
          ratio.percent.toFixed(1) +
          "%</p>" +
          (await figure(
            join(out, "agreement", "agreement.svg"),
            "decision-agreement",
          ))
        : (leaderboard
            ? "<p>Awaiting the official Ebony comparison for the team LLM.</p>"
            : "<p>Awaiting official team LLM game records.</p>") +
          agreementExample) +
    "</section>" +
    '<section id="mixed"><small>' +
    (mixed?.rounds.length ?? 0) +
    "/100 rounds verified</small><h2>How do the four players score at the same table?</h2><p>Ebony, Joaquin, To-G Normal and the team LLM play 100 rounds together. Each player is the dealer 25 times.</p>" +
    b +
    pointsTable(mixed, mixedIds) +
    mixedExample +
    "</section></main></html>";
  await writeAtomic(join(out, "index.html"), html);
  console.log(join(out, "index.html"));
}

async function main() {
  process.chdir(root);
  const [mode, ...args] = process.argv.slice(2);
  assert.ok(
    ["prepare", "paid", "report"].includes(mode),
    "Usage: node eval/friday-demo.mjs prepare|paid|report [--out DIR] [--python PATH]",
  );
  const { values: v } = parseArgs({
    args,
    options: {
      out: { type: "string" },
      python: { type: "string" },
      jobs: { type: "string" },
      "retry-failed": { type: "boolean" },
    },
  });
  const out = resolve(v.out ?? defaultOut),
    fixed = join(out, "fixed"),
    mixed = join(out, "mixed");
  const venv = join(
    root,
    "harness",
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
  const python =
    v.python ??
    process.env.MAHJONG_HARNESS_PYTHON ??
    (await access(venv).then(
      () => venv,
      () => "python",
    ));
  await mkdir(out, { recursive: true });
  if (mode === "prepare") {
    await command("python", ["eval/external/sources.py"]);
    await runTournament("fixed", {
      ...opts(fixed, v.jobs ?? 4, ["ebony", ...fixedExternal], fixedIds),
      opponent: "simple",
    });
  } else if (mode === "paid") {
    // Before creating games, validate credentials, metering, and the identities of
    // the completed free controls. Cost limits span both tournaments and retries.
    const controls = eligibleTournament(
      await load(join(fixed, "results.json")),
      "fixed",
    );
    assert.ok(
      fixedIds
        .filter((id) => id !== "team-llm")
        .every((id) =>
          controls?.players.some((p) => p.id === id && p.verified === 100),
        ),
      "Run prepare and complete the four free controls first",
    );
    const pre = JSON.parse(
      await command(python, ["eval/llm_budget.py", "--preflight"], true),
    );
    assert.ok(
      typeof pre.fingerprint === "string" &&
        pre.budgetUsd > 0 &&
        pre.budgetUsd <= 20,
      "Invalid paid preflight",
    );
    const hash = createHash("sha256").update(pre.fingerprint);
    for (const path of [
      "eval/team_seat.py",
      "eval/llm_budget.py",
      "harness/mahjong_harness/harness.py",
      "harness/mahjong_harness/factory.py",
      "harness/mahjong_harness/llm.py",
    ])
      hash.update(await readFile(path));
    const rev = hash.digest("hex");
    const team = join(out, "team-llm.json");
    const config = {
      id: "team-llm",
      kind: "command",
      label: "Team LLM Harness",
      revision: "6238ee6/" + rev,
      model: pre.model,
      promptRevision: "6238ee6",
      settings: {
        ...pre.settings,
        decider: "LLM",
        budgetUsd: pre.budgetUsd,
        paidConfig: pre.fingerprint,
      },
      command: [python, "-B", "eval/team_seat.py", "LLM"],
      env: ["MAHJONG_HARNESS_ENV", "MAHJONG_LLM_EXPECTED_CONFIG"],
    };
    process.env.MAHJONG_LLM_EXPECTED_CONFIG = pre.fingerprint;
    await writeAtomic(team, JSON.stringify(config, null, 2) + "\n");
    try {
      const first = await runTournament("fixed", {
        ...opts(fixed, 1, [team], fixedIds),
        opponent: "simple",
        "stop-on-failure": true,
        "retry-failed": v["retry-failed"],
      });
      assert.equal(
        first.players.find((p) => p.id === "team-llm")?.verified,
        100,
        "Official fixed schedule incomplete",
      );
      await command(process.execPath, [
        "eval/agreement.mjs",
        "--candidate-dir",
        join(fixed, "candidates", "team-llm"),
        "--out",
        join(out, "agreement"),
      ]);
      const third = await runTournament("mixed", {
        ...opts(mixed, 1, [team, "ebony", ...mixedExternal], mixedIds),
        "stop-on-failure": true,
        "retry-failed": v["retry-failed"],
      });
      assert.equal(
        third.rounds.length,
        100,
        "Official mixed schedule incomplete",
      );
    } finally {
      await publishDashboard(out);
    }
    return;
  }
  await publishDashboard(out);
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
