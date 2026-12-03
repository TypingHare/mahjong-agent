/** Recover an interrupted paid pilot under its original suite, game ID and budget. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  cellName,
  optionalJSON,
  readJSON,
  saveRound,
  withLock,
} from "./benchmark.mjs";
import { continuePilotRound, recoverPilotPrefix } from "./pilot-replay.mjs";
import { reconcilePilot } from "./pilot-reconcile.mjs";
import { rotations, runPilot } from "./simple-pilot.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const state = join(root, "eval", "runs", "pilot-team-two-simple-clear-first");

function checked(command, args, cwd, env = process.env) {
  const result = spawnSync(command, args, {
    cwd,
    env,
    encoding: "utf8",
    windowsHide: true,
  });
  if (result.error) throw result.error;
  if (result.status !== 0)
    throw Error(
      result.stderr.trim() || result.stdout.trim() || "Command failed",
    );
}

async function interrupted(out) {
  for (const [matchIndex, roundIndex] of rotations.entries()) {
    const cell = { matchIndex, roundIndex };
    const name = cellName(cell);
    if (existsSync(join(out, "rounds", name))) continue;
    const marker = await optionalJSON(join(state, "attempts", name + ".json"));
    if (!marker) return null;
    assert.equal(
      marker.status,
      "failed",
      name + " has no recorded terminal failure",
    );
    return { cell, name, marker };
  }
  return null;
}

async function recover(suite, out, run, attempted) {
  return withLock(state, async () => {
    const entry = await interrupted(out);
    if (!entry) return false;
    const { name, cell, marker } = entry;
    const db = join(state, "fleet.sqlite3");
    const context = {
      suite,
      cell,
      db,
      marker,
      python: suite.candidate.command[0],
    };
    const { frontier } = await recoverPilotPrefix(context);
    const retryKey = frontier.gameId + "/" + frontier.step;
    assert.ok(
      !attempted.has(retryKey),
      name + " is still stopped at the same decision after recovery",
    );
    const audit = await reconcilePilot({ cell: name });
    assert.equal(
      audit.handId,
      frontier.gameId,
      "Game and spending ledger differ",
    );
    assert.equal(
      audit.jobId,
      frontier.jobId,
      "Decision and spending ledger differ",
    );
    assert.ok(
      !audit.operatorConflict,
      "This decision has a conflicting operator action",
    );
    assert.ok(
      audit.canRetry,
      "Original budget cannot reserve the two worker requests at this decision",
    );
    console.log(
      name +
        " can resume from original step " +
        frontier.step +
        ". Documented unused worker reservations: $" +
        (audit.releasableMicros / 1e6).toFixed(6) +
        ".",
    );
    if (!run) return true;
    attempted.add(retryKey);
    Object.assign(process.env, {
      FLEET_DB: db,
      FLEET_NAMESPACE: suite.suiteId + "/" + name,
      FLEET_SHARE_FRIDAY_BUDGET: "1",
      FLEET_TEAM_FINGERPRINT: suite.candidate.settings.workerRuntime,
      FLEET_BATCH_USD: String(suite.limits.batch),
      FLEET_GAME_USD: String(suite.limits.game),
      FLEET_DECISION_USD: String(suite.limits.decision),
      FLEET_TIMEOUT_MS: String(suite.timeoutMs),
    });
    const settled = await reconcilePilot({ cell: name, apply: true });
    assert.ok(
      settled.jobId === frontier.jobId &&
        settled.canRetry &&
        settled.authorizedAt,
      "Recovery was not authorized for this job under the original caps",
    );
    if (frontier.state === "failed")
      checked(
        context.python,
        [
          "-B",
          "-m",
          "mahjong_harness.fleet",
          "resolve",
          frontier.jobId,
          "retry",
        ],
        join(root, "harness"),
      );
    let result;
    try {
      result = await continuePilotRound(context);
    } catch (error) {
      if (error.code !== "CANDIDATE_FAILURE") throw error;
      const next = await recoverPilotPrefix(context);
      if (
        next.frontier.gameId !== frontier.gameId ||
        next.frontier.step <= frontier.step
      )
        throw error;
      console.error(error.message);
      return "advanced";
    }
    await saveRound(join(out, "rounds"), name, result);
    console.log(name + " recovered under game ID " + frontier.gameId);
    return true;
  });
}

async function main() {
  const { values } = parseArgs({
    options: {
      check: { type: "boolean" },
      run: { type: "boolean" },
    },
  });
  assert.ok(
    Boolean(values.check) !== Boolean(values.run),
    "Usage: node eval/resume-simple-pilot.mjs --check|--run",
  );
  const { out, suiteId } = await readJSON(join(state, "registration.json"));
  // Check the original source, suite, model and prices before opening a paid seat.
  checked(
    process.execPath,
    [join(root, "eval", "simple-pilot.mjs"), "--check", "--out", out],
    root,
  );
  const suite = await readJSON(join(out, "suite.json"));
  assert.equal(suite.suiteId, suiteId);
  const attempted = new Set();
  if (values.check) {
    if (!(await recover(suite, out, false, attempted)))
      console.log("No interrupted round to recover.");
    return;
  }
  for (;;) {
    if ((await recover(suite, out, true, attempted)) === "advanced") continue;
    try {
      return await runPilot(suite, out, state);
    } catch (error) {
      // Study an actual worker failure before another dispatch. A repeated
      // failure at the same decision, an absent journal or a bad archive stops here.
      if (!(await interrupted(out))) throw error;
      console.error(error.message);
    }
  }
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
