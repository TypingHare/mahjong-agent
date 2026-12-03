import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, mkdir } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { cellName, optionalJSON, withLock } from "../eval/benchmark.mjs";
import { installedVersions } from "../eval/benchmark-suite.mjs";
import { writeAtomic } from "../eval/reviewer.mjs";
import { runTournament } from "../eval/tournament.mjs";
import {
  baselineRounds,
  candidateId,
  comparison,
  loadReference,
  model,
  outstandingFailures,
  publish,
} from "./comparison.mjs";

const here = fileURLToPath(new URL("./", import.meta.url));
const root = resolve(here, "..");
const out = join(here, "runs", "gpt-5.4-nano");
const configFile = join(out, candidateId + ".json");
const journal = join(out, "dispatch.json");
const save = (path, obj) =>
  writeAtomic(path, JSON.stringify(obj, null, 2) + "\n");

export async function player(python) {
  const hash = createHash("sha256");
  for (const file of [
    "harness_baseline/seat.py",
    "harness_baseline/rules.txt",
    "eval/llm_budget.py",
    "harness/mahjong_harness/llm.py",
    "harness/mahjong_harness/fleet_protocol.py",
  ]) {
    hash
      .update(file)
      .update("\0")
      .update(
        (await readFile(join(root, file), "utf8")).replaceAll("\r\n", "\n"),
      );
  }
  return {
    id: candidateId,
    label: "Rules only · nano (45s)",
    kind: "command",
    revision: hash.digest("hex"),
    model,
    promptRevision: "rules-only-v1",
    command: [python, "-B", join(here, "seat.py")],
    env: ["MAHJONG_HARNESS_ENV"],
    settings: {
      modelCallsPerDecision: 1,
      reasoningEffort: "low",
      callTimeoutMs: 45000,
      gameCapUsd: 1,
      sharedFridayCapUsd: 20,
      maxOutputTokens: 2048,
      invalidOutput: "hash-of-visible-prompt",
    },
  };
}

/** A timeout leaves one cell open. An outage or a hard failure pauses dispatch. */
export function dispatchPolicy(completed) {
  let consecutiveTimeouts = 0;
  return {
    includeCell: (cell) => !completed.has(cellName(cell)),
    onCellResult(cell, outcome) {
      if (outcome?.scores) {
        consecutiveTimeouts = 0;
        completed.add(cellName(cell));
        console.log(
          completed.size +
            "/100 verified · " +
            cellName(cell) +
            " · " +
            outcome.scores[outcome.seat] +
            " net points",
        );
      } else if (outcome?.error)
        console.error(cellName(cell) + " failed: " + outcome.error);
    },
    "stop-on-failure"(outcome) {
      if (
        /Seat process closed \(75\)$/.test(outcome.error) &&
        ++consecutiveTimeouts < 2
      ) {
        console.error(
          "One API request timed out. Continuing with the other games.",
        );
        return false;
      }
      console.error("Pausing new games. In-flight games will finish.");
      return true;
    },
  };
}

async function main() {
  const { values: v } = parseArgs({
    options: {
      check: { type: "boolean" },
      run: { type: "boolean" },
      report: { type: "boolean" },
      jobs: { type: "string", default: "2" },
      python: { type: "string" },
      "retry-failed": { type: "boolean" },
      "retry-interrupted": { type: "boolean" },
    },
  });
  assert.equal(
    [v.check, v.run, v.report].filter(Boolean).length,
    1,
    "Choose --check, --run or --report",
  );
  assert.ok(
    v.run || !(v["retry-failed"] || v["retry-interrupted"]),
    "Retries require --run",
  );
  const jobs = Number(v.jobs);
  assert.ok(
    Number.isInteger(jobs) && jobs >= 1 && jobs <= 10,
    "--jobs must be 1 to 10",
  );
  const [reference, versions] = await Promise.all([
    loadReference(join(root, "eval", "runs")),
    installedVersions(),
  ]);
  const { suite, rounds: full } = reference;
  for (const [key, value] of Object.entries(versions))
    assert.equal(suite[key], value, "Changed " + key + " since the nano games");
  const inspect = async () =>
    existsSync(join(out, "suite.json"))
      ? runTournament("report", { out, jobs, quiet: true })
      : null;
  const score = async (tournament) => {
    const rounds = tournament
      ? await baselineRounds(out, tournament, suite)
      : [];
    return comparison(
      full,
      rounds,
      suite.suiteId,
      outstandingFailures(rounds, tournament?.failures ?? []),
    );
  };
  const render = async (result) => {
    await publish(out, result);
    console.log(
      "Full harness: " +
        result.players[0].totalScore +
        " points. Rules only: " +
        result.players[1].verified +
        "/100 verified, " +
        (result.players[1].totalScore ?? "total pending") +
        ".\n" +
        join(out, "comparison.md"),
    );
    if (result.failures.length)
      console.log(
        "Open failed games: " + result.failures.map(cellName).join(", "),
      );
  };
  if (v.report) {
    await withLock(join(out, "dispatch"), async () =>
      render(await score(await inspect())),
    );
    return;
  }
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
  const candidate = await player(python);
  const check = JSON.parse(
    execFileSync(python, ["-B", join(here, "seat.py"), "--check"], {
      encoding: "utf8",
      windowsHide: true,
    }),
  );
  assert.equal(check.model, model);
  assert.equal(check.timeoutMs, candidate.settings.callTimeoutMs);
  console.log(
    model +
      " · one call per decision · 25 deals × 4 seats vs three Simple bots.\n" +
      "Verified reference: " +
      full.reduce((sum, r) => sum + r.score, 0) +
      " net points. Available shared budget: $" +
      check.availableUsd.toFixed(4) +
      " of $20. Per-game cap: $1.",
  );
  const checkCandidate = async () => {
    const saved = await optionalJSON(configFile);
    if (saved)
      assert.deepEqual(
        saved,
        candidate,
        "Registered baseline code, settings or interpreter changed",
      );
    else
      assert.ok(
        !existsSync(join(out, "candidates", candidateId, "candidate.json")),
        "Missing registered baseline configuration",
      );
  };
  await checkCandidate();
  if (v.check) {
    const existing = await score(await inspect());
    console.log(
      existing.differences.length +
        "/100 games verified. " +
        (100 - existing.differences.length) +
        " games remain. New calls allow 45 seconds.",
    );
    return;
  }
  await withLock(join(out, "dispatch"), async () => {
    await checkCandidate();
    const last = await optionalJSON(journal);
    assert.ok(
      last?.state !== "started" || v["retry-interrupted"],
      "Previous dispatch was interrupted. Review the ledgers and archives before using --retry-interrupted.",
    );
    assert.ok(
      last?.state !== "failed" || v["retry-failed"],
      "Inspect the failed cells before using --retry-failed.",
    );
    const previous = await score(await inspect());
    const completed = new Set(previous.differences.map(cellName));
    if (completed.size === 100) {
      await render(previous);
      return;
    }
    assert.ok(
      !previous.failures.length || v["retry-failed"],
      "Use --retry-failed to retry the open failed games.",
    );
    assert.ok(
      check.availableUsd >= check.maxReservationUsd,
      "Shared balance cannot reserve one nano request",
    );
    await mkdir(out, { recursive: true });
    await save(configFile, candidate);
    const started = new Date().toISOString();
    console.log(
      "Reusing " +
        completed.size +
        " verified games. Scheduling " +
        (100 - completed.size) +
        " remaining games with a 45-second API timeout.",
    );
    await save(journal, { state: "started", started });
    const result = await runTournament("fixed", {
      out,
      player: [configFile],
      opponent: "simple",
      seed: suite.privateSeed,
      deals: "25",
      "decision-ms": suite.decisionMs,
      "expected-players": existsSync(join(out, "candidate.json")) ? "2" : "1",
      jobs,
      "retry-failed": v["retry-failed"],
      ...dispatchPolicy(completed),
    });
    try {
      const combined = await score(result);
      await render(combined);
      if (combined.failures.length || combined.differences.length !== 100)
        throw Error(
          "Inspect the failed cells and request diagnostics before using --retry-failed.",
        );
    } catch (error) {
      await save(journal, { state: "failed", started, error: error.message });
      throw error;
    }
    await save(journal, { state: "complete", started });
  });
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
