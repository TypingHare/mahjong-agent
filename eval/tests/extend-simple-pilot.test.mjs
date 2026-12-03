import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  extensionSchedule,
  promoteStagedRound,
  stageExtensionRound,
  summarizeExtension,
  verifyStagedOutputs,
} from "../extend-simple-pilot.mjs";
import { playRound } from "../benchmark-round.mjs";
import { evaluateTrial } from "../evaluate.mjs";
import { rotations } from "../simple-pilot.mjs";
import { matchSetup, roundSeed } from "../benchmark-suite.mjs";

const cell = { matchIndex: 19, roundIndex: 0 };
const cellFolder = "deal-20-rotation-0";
async function privateRounds(t) {
  const dir = await mkdtemp(join(tmpdir(), "mahjong-archive-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}
async function stage(inside, name, manifest = cell) {
  const dir = join(inside, name);
  await mkdir(dir);
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  return dir;
}
const readManifest = async (dir) =>
  JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));

test("legacy anonymous stage verifies and retries the same rename through transient Windows locks", async (t) => {
  const rounds = await privateRounds(t);
  const src = await stage(rounds, ".partial-ofBf5G");
  await stage(rounds, ".partial-other1", { ...cell, roundIndex: 2 });
  const verified = [],
    attempts = [],
    waits = [];
  const row = await promoteStagedRound({
    rounds,
    cell,
    stamped: true,
    verify: async (dir) => {
      verified.push(dir);
      return readManifest(dir);
    },
    wait: async (ms) => {
      waits.push(ms);
    },
    renameDirectory: async (from, dest) => {
      attempts.push(from);
      if (attempts.length < 3)
        throw Object.assign(Error("file handle"), { code: "EPERM" });
      await rename(from, dest);
    },
  });
  assert.deepEqual(verified, [src]);
  assert.deepEqual(attempts, [src, src, src]);
  assert.deepEqual(waits, [75, 150]);
  assert.deepEqual(row, cell);
  assert.deepEqual(await readManifest(join(rounds, cellFolder)), cell);
  assert.deepEqual(
    await promoteStagedRound({
      rounds,
      cell,
      stamped: true,
      verify: readManifest,
    }),
    cell,
  );
});

test("persistent locks preserve the unique stage for a later restart", async (t) => {
  const rounds = await privateRounds(t);
  const src = await stage(rounds, ".partial-" + cellFolder);
  let attempts = 0;
  const opts = { rounds, cell, stamped: true, verify: readManifest };
  await assert.rejects(
    promoteStagedRound({
      ...opts,
      wait: async () => {},
      renameDirectory: async () => {
        attempts++;
        throw Object.assign(Error("busy"), { code: "EBUSY" });
      },
    }),
    { code: "EXTENSION_RECOVERY_BLOCKED" },
  );
  assert.equal(attempts, 7);
  assert.deepEqual(await readManifest(src), cell);
  assert.deepEqual(await promoteStagedRound(opts), cell);
});

test("unverified, ambiguous, or unidentifiable staged evidence blocks promotion", async (t) => {
  const rounds = await privateRounds(t);
  const opts = { rounds, cell, stamped: true, verify: readManifest };
  const unknown = join(rounds, ".partial-abcdef");
  await mkdir(unknown);
  await assert.rejects(
    promoteStagedRound(opts),
    /Cannot attribute staged archive/,
  );
  await writeFile(join(unknown, "manifest.json"), JSON.stringify(cell));
  let renames = 0;
  await assert.rejects(
    promoteStagedRound({
      ...opts,
      verify: async () => {
        throw Error("Missing original team receipt");
      },
      renameDirectory: async () => {
        renames++;
      },
    }),
    /Missing original team receipt/,
  );
  assert.equal(renames, 0);
  await stage(rounds, ".partial-" + cellFolder);
  await assert.rejects(promoteStagedRound(opts), /Multiple staged archives/);
});

test("staged reports and full table trace match an independently replayed offline round", async (t) => {
  const rounds = await privateRounds(t);
  const bot = { id: "simple", kind: "simple", revision: "test" };
  const round = await playRound({
    participants: Array(4).fill(bot),
    candidate: bot,
    dealer: 0,
    seat: 2,
    seed: "stage-test",
    decisionMs: 10000,
    suiteId: "offline",
    ...cell,
  });
  const asSaved = JSON.parse(JSON.stringify(round));
  const { archive, manifest, trace, tableTrace } = asSaved;
  const report = await evaluateTrial({ archive, manifest, trace });
  const dir = await stageExtensionRound(rounds, cellFolder, round);
  const tablePath = join(dir, "table-trace.json");
  const check = () => verifyStagedOutputs(dir, report, archive, trace);
  assert.equal((await check()).length, archive.game.decisions.length);
  await writeFile(tablePath, JSON.stringify(tableTrace.slice(1)));
  await assert.rejects(check);
  await writeFile(tablePath, JSON.stringify(tableTrace));
  await writeFile(join(dir, "report.md"), "incomplete");
  await assert.rejects(check, /Staged Markdown differs/);
});

test("ten existing positions are reused and ninety new positions complete the matched 25-deal schedule", () => {
  const suite = { rotations, privateSeed: "friday-demo-v3" };
  const cells = extensionSchedule(suite);
  assert.equal(cells.length, 100);
  assert.equal(cells.filter((c) => c.source === "extension").length, 90);
  assert.deepEqual(
    cells
      .filter((c) => c.source === "pilot")
      .map((c) => [c.matchIndex, c.roundIndex]),
    rotations.map((r, d) => [d, r]),
  );
  const seeds = new Set();
  for (let i = 0; i < 25; i++) {
    const rows = cells.filter((c) => c.matchIndex === i);
    const bySeat = rows.map((c) => matchSetup(c.matchIndex, c.roundIndex));
    assert.deepEqual(new Set(bySeat.map((c) => c.seat)), new Set([0, 1, 2, 3]));
    assert.equal(new Set(bySeat.map((c) => c.dealer)).size, 1);
    seeds.add(roundSeed(suite, i));
  }
  assert.equal(seeds.size, 25);
});

test("official totals require all positions and unique original games", () => {
  const rows = extensionSchedule({ rotations }).map((cell, i) => ({
    ...cell,
    folder: "position-" + i,
    gameId: "game-" + i,
    score: i % 2 === 0 ? 2 : -1,
    won: i % 2 === 0,
    penalty: i === 1,
    pigPaid: i === 1 ? 32 : 0,
    decisions: 2,
    receipts: 2,
    twoProposals: 1,
    meteredFleetDecisions: 1,
    meteredTeamProposals: 2,
    fixedClearDiscards: 1,
    timeouts: 0,
    fallbacks: 0,
  }));
  assert.equal(summarizeExtension(rows.slice(0, -1)).totalNetPoints, null);
  const full = summarizeExtension(rows);
  assert.equal(full.totalNetPoints, 50);
  assert.equal(full.meanPoints, 0.5);
  assert.equal(full.reused, 10);
  assert.equal(full.newRounds, 90);
  assert.equal(full.penaltyRounds, 1);
  assert.equal(full.pigPaid, 32);
  assert.throws(
    () => summarizeExtension([...rows, { ...rows[0], folder: "other" }]),
    /Duplicate original game/,
  );
  assert.throws(
    () => summarizeExtension([...rows, { ...rows[0], gameId: "other" }]),
    /Duplicate schedule position/,
  );
});
