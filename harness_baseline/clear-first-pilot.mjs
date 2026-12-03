/** Twenty paired games with the rules-only policy and the team's missing-suit discard gate. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { replay } from "../eval/archive.mjs";
import {
  cellName,
  optionalJSON,
  readJSON,
  withLock,
} from "../eval/benchmark.mjs";
import {
  installedVersions,
  roundSeed,
  matchSetup,
} from "../eval/benchmark-suite.mjs";
import { canClearMissingSuit } from "../eval/fleet-rules.mjs";
import { totalChart } from "../eval/tournament-chart.mjs";
import { runTournament } from "../eval/tournament.mjs";
import { writeAtomic } from "../eval/reviewer.mjs";
import { player } from "./benchmark.mjs";
import { baselineRounds, cells, model, rulesEvidence } from "./comparison.mjs";

const here = fileURLToPath(new URL("./", import.meta.url));
const root = resolve(here, "..");
const controlDir = join(here, "runs", "gpt-5.4-nano");
const out = join(here, "runs", "gpt-5.4-nano-clear-first-20");
const id = "rules-only-nano-clear-first";
const schedule = cells.slice(0, 20);
const save = (file, obj) =>
  writeAtomic(file, JSON.stringify(obj, null, 2) + "\n");

async function controls() {
  const [suite, result, versions] = await Promise.all([
    readJSON(join(controlDir, "suite.json")),
    readJSON(join(controlDir, "results.json")),
    installedVersions(),
  ]);
  for (const [k, v] of Object.entries(versions))
    assert.equal(suite[k], v, "Different " + k);
  assert.equal(suite.opponent.id, "simple");
  assert.equal(suite.matchCount, 25);
  const rows = await baselineRounds(controlDir, result, suite);
  const byCell = new Map(rows.map((r) => [cellName(r), r]));
  return {
    suite,
    rounds: schedule.map((cell) => {
      const r = byCell.get(cellName(cell));
      assert.ok(r, "Missing matched original game " + cellName(cell));
      const { seat, dealer } = matchSetup(cell.matchIndex, cell.roundIndex);
      assert.equal(r.seat, seat);
      assert.equal(r.dealer, dealer);
      return r;
    }),
  };
}

export async function candidate(python) {
  const original = await player(python);
  const hash = createHash("sha256").update(original.revision);
  for (const file of [
    "harness_baseline/clear_first_seat.py",
    ...["agents", "analysis", "actions", "tools", "state", "tiles"].map(
      (f) => "harness/mahjong_harness/" + f + ".py",
    ),
  ]) {
    hash
      .update(file)
      .update("\0")
      .update(
        (await readFile(join(root, file), "utf8")).replaceAll("\r\n", "\n"),
      );
  }
  return {
    ...original,
    id,
    label: "Nano · clear first",
    revision: hash.digest("hex"),
    command: [python, "-B", join(here, "clear_first_seat.py")],
    settings: {
      ...original.settings,
      clearMissingSuitFirst: true,
      baseRevision: original.revision,
      modelCallsPerDecision: "0 if clearing, otherwise 1",
    },
  };
}

export function gateEvidence(archive, seat, trace) {
  const required = new Map();
  for (const d of replay(archive, seat)) {
    const view = d.situation.view;
    if (canClearMissingSuit(view, seat))
      required.set(d.key, view.players[seat].missing);
  }
  const evidence = rulesEvidence(archive.game, seat, trace, required);
  return { ...evidence, forcedMissingDiscards: required.size };
}

export function summarize(label, rounds) {
  const sum = (key) => rounds.reduce((n, r) => n + r[key], 0);
  return {
    label,
    scheduled: 20,
    verified: rounds.length,
    totalScore: rounds.length === 20 ? sum("score") : null,
    observedScore: sum("score"),
    pigRounds: sum("pigRounds"),
    pigPaid: sum("penaltyPoints"),
  };
}

async function publish(reference, tournament) {
  const rounds = [];
  if (tournament) {
    const suite = await readJSON(join(out, "suite.json"));
    for (const k of [
      "privateSeed",
      "rulesVersion",
      "opponent",
      "runner",
      "engine",
      "decisionMs",
    ])
      assert.deepEqual(suite[k], reference.suite[k]);
    assert.equal(tournament.roundsPerPlayer, 20);
    assert.deepEqual(
      tournament.players.map((p) => p.id),
      [id],
    );
    for (const r of tournament.rounds) {
      const control = reference.rounds.find((c) => cellName(c) === cellName(r));
      assert.ok(
        control && control.seat === r.seat && control.dealer === r.dealer,
      );
      const dir = join(out, "candidates", id, cellName(r));
      const [archive, manifest, trace] = await Promise.all(
        ["archive", "manifest", "trace"].map((f) =>
          readJSON(join(dir, f + ".json")),
        ),
      );
      assert.equal(manifest.seed, roundSeed(reference.suite, r.matchIndex));
      assert.equal(manifest.model, model);
      assert.equal(manifest.settings.clearMissingSuitFirst, true);
      assert.equal(manifest.settings.callTimeoutMs, 45000);
      rounds.push({
        matchIndex: r.matchIndex,
        roundIndex: r.roundIndex,
        seat: r.seat,
        dealer: r.dealer,
        gameId: r.gameId,
        score: r.scores[r.seat],
        pigRounds: r.pigRounds[r.seat],
        penaltyPoints: r.pigPaid[r.seat],
        originalGameId: control.gameId,
        originalScore: control.score,
        originalPig: control.pigRounds,
        originalPenalty: control.pigPaid[control.seat],
        originalTimeoutMs: control.callTimeoutMs,
        ...gateEvidence(archive, r.seat, trace),
      });
    }
  }
  assert.equal(new Set(rounds.map(cellName)).size, rounds.length);
  const players = [
    summarize(
      "Nano · rules only",
      reference.rounds.map((r) => ({ ...r, penaltyPoints: r.pigPaid[r.seat] })),
    ),
    summarize("Nano · clear first", rounds),
  ];
  const fixed = rounds.reduce((n, r) => n + r.forcedMissingDiscards, 0);
  const netPointDifference =
    rounds.length === 20 ? players[1].totalScore - players[0].totalScore : null;
  const failures = tournament?.failures ?? [];
  const result = {
    model,
    mode: "fixed",
    baseline: "Simple",
    expectedPlayers: 2,
    dealCount: 5,
    roundsPerPlayer: 20,
    players,
    netPointDifference,
    forcedMissingDiscards: fixed,
    failures,
    rounds,
  };
  const lines = [
    "# GPT-5.4 nano missing-suit pilot",
    "",
    "Five matched deals from all four seats against three Simple opponents. The variant uses the team's fixed missing-suit discard rule on its own discard turns.",
    "",
    "| Policy | Verified | Total net points | Missing-suit penalty games | Points paid for missing suit |",
    "|---|---:|---:|---:|---:|",
    ...players.map(
      (p) =>
        "| " +
        [
          p.label,
          p.verified + "/20",
          p.totalScore ?? "Pending",
          p.pigRounds,
          p.pigPaid,
        ].join(" | ") +
        " |",
    ),
    "",
    ...(netPointDifference === null
      ? []
      : [
          "Net points gained with the plugin across the 20 matched games: " +
            (netPointDifference > 0 ? "+" : "") +
            netPointDifference +
            ".",
          "",
        ]),
    fixed +
      " plugin discards verified from seat-visible replays. Each used zero model tokens.",
    "",
    "Original games retain their recorded 14- or 45-second API timeout. The plugin games use the current 45-second setting.",
    "",
    "![Score and missing-suit penalties](comparison.svg)",
    "",
    "[Per-game evidence](comparison.json)",
    "",
  ];
  await Promise.all([
    save(join(out, "comparison.json"), result),
    writeAtomic(join(out, "comparison.md"), lines.join("\n")),
    writeAtomic(join(out, "comparison.svg"), totalChart(result)),
  ]);
  console.log(
    players
      .map(
        (p) =>
          p.label +
          " " +
          p.verified +
          "/20, " +
          (p.totalScore ?? "pending") +
          " points, " +
          p.pigRounds +
          " penalty games",
      )
      .join("\n"),
  );
  if (failures.length)
    console.error("Failed games:", failures.map(cellName).join(", "));
  return result;
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      run: { type: "boolean" },
      check: { type: "boolean" },
      report: { type: "boolean" },
      jobs: { type: "string", default: "2" },
      python: { type: "string" },
      "retry-failed": { type: "boolean" },
      "retry-interrupted": { type: "boolean" },
    },
  });
  assert.equal(
    [v.run, v.check, v.report].filter(Boolean).length,
    1,
    "Choose --check, --run or --report",
  );
  const jobs = Number(v.jobs);
  assert.ok(
    Number.isInteger(jobs) && jobs >= 1 && jobs <= 10,
    "--jobs must be 1 to 10",
  );
  const reference = await controls();
  await mkdir(out, { recursive: true });
  const existing = () =>
    existsSync(join(out, "suite.json"))
      ? runTournament("report", { out, jobs, quiet: true })
      : null;
  if (v.report)
    return withLock(join(out, "dispatch"), async () =>
      publish(reference, await existing()),
    );
  const python = resolve(
    v.python ??
      join(
        root,
        "harness",
        ".venv",
        process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
      ),
  );
  if (process.env.MAHJONG_HARNESS_ENV)
    process.env.MAHJONG_HARNESS_ENV = resolve(process.env.MAHJONG_HARNESS_ENV);
  const config = await candidate(python);
  const check = JSON.parse(
    execFileSync(python, ["-B", join(here, "seat.py"), "--check"], {
      encoding: "utf8",
      windowsHide: true,
    }),
  );
  assert.equal(check.model, config.model);
  assert.equal(check.timeoutMs, config.settings.callTimeoutMs);
  console.log(
    "Clear-first pilot: 5 deals × 4 seats, " +
      model +
      ", three Simple bots. Existing shared balance $" +
      check.availableUsd.toFixed(4) +
      ".",
  );
  const file = join(out, "candidate.json"),
    journal = join(out, "dispatch.json");
  const prior = await optionalJSON(file);
  if (prior) assert.deepEqual(config, prior, "The registered pilot changed");
  if (v.check) return;
  await withLock(join(out, "dispatch"), async () => {
    const last = await optionalJSON(journal);
    assert.ok(
      last?.state !== "started" || v["retry-interrupted"],
      "Review ledgers and use --retry-interrupted to resume",
    );
    assert.ok(
      last?.state !== "failed" || v["retry-failed"],
      "Review failures and use --retry-failed to resume",
    );
    const saved = await existing();
    let count = saved?.rounds.length ?? 0;
    if (count === 20) return publish(reference, saved);
    assert.ok(
      check.availableUsd >= check.maxReservationUsd,
      "Shared balance cannot reserve a request",
    );
    const done = new Set((saved?.rounds ?? []).map(cellName));
    await save(file, config);
    await save(journal, { state: "started", at: new Date().toISOString() });
    const tournament = await runTournament("fixed", {
      out,
      player: [file],
      opponent: "simple",
      seed: reference.suite.privateSeed,
      deals: "5",
      jobs,
      "decision-ms": reference.suite.decisionMs,
      "expected-players": "1",
      "retry-failed": v["retry-failed"],
      "stop-on-failure": true,
      includeCell: (c) => !done.has(cellName(c)),
      onCellResult(cell, r) {
        if (r?.scores)
          console.log(
            ++count +
              "/20 verified · " +
              cellName(cell) +
              " · " +
              r.scores[r.seat] +
              " points",
          );
        else if (r?.error) console.error(cellName(cell), r.error);
      },
    });
    const result = await publish(reference, tournament);
    const complete = result.rounds.length === 20 && !result.failures.length;
    await save(journal, {
      state: complete ? "complete" : "failed",
      at: new Date().toISOString(),
    });
    if (!complete)
      throw Error(
        "The pilot is incomplete; review the failed game before retrying.",
      );
  });
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((e) => {
    console.error(e.message);
    process.exitCode = 1;
  });
