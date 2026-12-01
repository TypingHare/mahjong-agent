import test from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import {
  cellsFor,
  createSuite,
  installedVersions,
  matchSetup,
  roundSeed,
  validateSuite,
} from "../benchmark-suite.mjs";
import { playRound } from "../benchmark-round.mjs";
import { saveReports } from "../evaluate.mjs";

const run = promisify(execFile);
const cli = fileURLToPath(new URL("../benchmark.mjs", import.meta.url));

test("the suite has identical walls in four seat rotations and eight single-exposure human rounds", () => {
  const suite = createSuite({});
  validateSuite(suite);
  const full = cellsFor(suite, { kind: "ebony" });
  assert.equal(full.length, 100);
  const human = cellsFor(suite, { kind: "human" });
  assert.equal(new Set(human.map((c) => c.matchIndex)).size, 8);
  for (let role = 0; role < 4; role++)
    assert.equal(human.filter((c) => c.roundIndex === role).length, 2);
  for (let deal = 0; deal < 25; deal++) {
    const starts = full
      .filter((c) => c.matchIndex === deal)
      .map((c) => matchSetup(deal, c.roundIndex));
    assert.equal(new Set(starts.map((c) => c.seat)).size, 4);
    assert.equal(new Set(starts.map((c) => c.dealer)).size, 1);
  }
  assert.equal(
    new Set(full.map((c) => roundSeed(suite, c.matchIndex))).size,
    25,
  );
  assert.throws(
    () => validateSuite({ ...suite, decisionMs: 20 }),
    /configuration changed/,
  );
});

test("CLI resumes a partial schedule once, then excludes a corrupted archive from rankings", async (t) => {
  // Seed a disposable suite with exactly one fully settled cell, as after interruption.
  const out = await mkdtemp(join(tmpdir(), "mahjong-resume-test-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const suite = createSuite(await installedVersions(), { smoke: true });
  const candidate = {
    id: "simple",
    kind: "simple",
    revision: suite.runner,
    label: "simple",
    settings: {},
  };
  const dir = join(out, "candidates", candidate.id);
  const first = join(dir, "deal-01-rotation-0");
  await mkdir(first, { recursive: true });
  await writeFile(join(out, "suite.json"), JSON.stringify(suite));
  await writeFile(join(dir, "candidate.json"), JSON.stringify(candidate));
  const result = await playRound({
    matchIndex: 0,
    roundIndex: 0,
    ...matchSetup(0, 0),
    seed: roundSeed(suite, 0),
    candidate,
    opponentVersion: suite.opponentVersion,
    suiteId: suite.suiteId,
    decisionMs: suite.decisionMs,
  });
  // A verified round can be scored even when worker/usage evidence is unavailable.
  for (const field of ["archive", "manifest"])
    await writeFile(
      join(first, field + ".json"),
      JSON.stringify(result[field]),
    );
  await saveReports(first, result.report);
  const read = async (file) => JSON.parse(await readFile(file, "utf8"));
  const invoke = (...args) =>
    run(process.execPath, [cli, ...args, "--out", out], { windowsHide: true });
  await invoke("resume", "--candidate", "simple");
  assert.equal(
    (await read(join(first, "archive.json"))).game.id,
    result.archive.game.id,
  );
  await invoke("report");
  assert.equal((await read(join(out, "standings.json"))).profile, "smoke");
  const summary = async () =>
    (await read(join(out, "standings.json"))).candidates[0];
  assert.equal((await summary()).rank, 1);
  assert.equal((await summary()).verified, 8);
  assert.equal(new Set((await summary()).rounds.map((r) => r.path)).size, 8);
  await assert.rejects(invoke("run", "--candidate", "simple"), /use resume/);
  const tampered = result.archive;
  tampered.game.openings[0].wall.reverse();
  await writeFile(join(first, "archive.json"), JSON.stringify(tampered));
  await assert.rejects(invoke("report"));
  const incomplete = await summary();
  assert.equal(incomplete.rank, null);
  assert.equal(incomplete.verified, 7);
  assert.match(incomplete.failures[0].error, /wall differs/);
});
