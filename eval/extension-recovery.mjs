/** Resume an interrupted extension hand while the caller holds its cell writer lock. */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { cellName } from "./benchmark.mjs";
import {
  continuePilotRound,
  finishRecordedExtensionRound,
  extensionCell,
  recoverPilotPrefix,
} from "./pilot-replay.mjs";
import { reconcilePilot } from "./pilot-reconcile.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const blocked = (message) =>
  Object.assign(Error(message), { code: "EXTENSION_RECOVERY_BLOCKED" });

export async function recoverExtensionRound({
  suite,
  cell,
  db,
  marker,
  python = suite.candidate.command[0],
}) {
  const name = cellName(cell),
    namespace = suite.suiteId + "/" + name;
  const original = join(
    root,
    "eval",
    "runs",
    "team-two-simple-clear-first-100",
    "journals",
    name,
    "fleet.sqlite3",
  );
  assert.ok(
    extensionCell(suite, cell),
    "Cannot recover a pilot result as an extension game",
  );
  assert.equal(
    suite.suiteId,
    "109e50e4eeca4f0b51789122e0c04bad4b87edba28400e626431fe0729508a73",
    "Unexpected extension candidate or protocol",
  );
  assert.ok(
    ["failed", "started"].includes(marker.status),
    "Missing original dispatch marker",
  );
  assert.equal(
    resolve(db),
    original,
    "Extension journal belongs to a different cell",
  );
  assert.equal(
    resolve(process.env.FLEET_DB ?? ""),
    original,
    "Use the original cell budget ledger",
  );
  assert.equal(process.env.FLEET_NAMESPACE, namespace);
  const context = { suite, cell, db, marker, python, extension: true };
  async function authorize(prefix) {
    const { frontier } = prefix;
    // A crashed seat may already have a verified move ready to submit. The
    // frozen controller will return that exact cached result without a call.
    if (["ready", "between"].includes(frontier.state)) return;
    const last = prefix.manifest.recovery.priorFrontierAttempts;
    // The provider timestamp has one-second precision. Complete the audit
    // window before judging whether there was room for another worker pair.
    const end = Math.max(...last.map((a) => a.finishedAt ?? 0));
    if (Number.isFinite(end))
      await delay(
        Math.max(
          0,
          Math.min(5000, Math.ceil(end / 1000) * 1000 + 3100 - Date.now()),
        ),
      );
    const args = { cell: name, extension: true };
    let audit = await reconcilePilot(args);
    assert.equal(
      audit.handId,
      frontier.gameId,
      "Spending ledger and original game differ",
    );
    assert.equal(
      audit.jobId,
      frontier.jobId,
      "Spending ledger and original job differ",
    );
    if (
      !audit.canRetry &&
      !audit.operatorConflict &&
      audit.attempts.some((a) => a.providerRequestIds.length)
    ) {
      // Other concurrent tables may still be finishing their calls. Wait once
      // for confirmed usage before choosing a conservative durable upper bound.
      await delay(10000);
      audit = await reconcilePilot(args);
    }
    if (!audit.canRetry)
      throw blocked(
        name +
          " cannot safely retry step " +
          frontier.step +
          (audit.operatorConflict
            ? " after an operator action"
            : " within the original worker and provider caps"),
      );
    const admission = await reconcilePilot({ ...args, apply: true });
    assert.ok(
      admission.jobId === frontier.jobId &&
        admission.canRetry &&
        admission.authorizedAt,
      "Could not authorize this retry under the original limits",
    );
    if (frontier.state === "failed" || frontier.state === "paused")
      execFileSync(
        python,
        [
          "-B",
          "-m",
          "mahjong_harness.fleet",
          "resolve",
          frontier.jobId,
          "retry",
        ],
        {
          cwd: join(root, "harness"),
          encoding: "utf8",
          windowsHide: true,
          timeout: 30000,
        },
      );
  }
  const resumedCached = new Set();
  for (;;) {
    const prefix = recoverPilotPrefix(context),
      { frontier } = prefix;
    const offline = await finishRecordedExtensionRound(context, prefix);
    if (offline) return offline;
    if (marker.reason === "saveRound is not defined") {
      throw blocked(
        name +
          " lost its completed archive and the journal cannot prove every candidate choice",
      );
    }
    if (["between", "ready"].includes(frontier.state)) {
      const point = frontier.state + "/" + frontier.step + "/" + frontier.jobId;
      if (resumedCached.has(point))
        throw blocked(
          name +
            " could not deliver its recovered state at step " +
            frontier.step,
        );
      resumedCached.add(point);
    }
    await authorize(prefix);
    try {
      return await continuePilotRound(context);
    } catch (error) {
      if (error.code !== "CANDIDATE_FAILURE") throw error;
      const next = recoverPilotPrefix(context).frontier;
      assert.equal(
        next.gameId,
        frontier.gameId,
        "Recovery changed the original game",
      );
      assert.ok(
        next.step >= frontier.step,
        "Recovery moved behind a verified decision",
      );
      // Durable authorization and budget checks above govern each retry,
      // including restart after resolve and failure at a later decision.
    }
  }
}
