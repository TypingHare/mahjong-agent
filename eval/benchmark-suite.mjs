import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { VERSION } from "../game/lib/engine.js";
import { seededWall } from "./baseline.mjs";

const digest = (s) => createHash("sha256").update(s).digest("hex");
const frozen = JSON.parse(
  await readFile(
    new URL("./frozen-source-digests.json", import.meta.url),
    "utf8",
  ),
);

async function hashSources(root, paths, component) {
  const files = await Promise.all(
    paths.sort().map(async (path) => {
      const source = await readFile(new URL(path, root), "utf8");
      return [path, digest(source.replaceAll("\r\n", "\n"))];
    }),
  );
  const canonical = digest(JSON.stringify(files));
  // The published suite hashed a mixture of LF and CRLF files. Only these
  // verified source snapshots retain its public component identifiers.
  const { canonicalDigests, publishedDigest } = frozen[component];
  return canonicalDigests.includes(canonical) ? publishedDigest : canonical;
}

/** Fingerprint actual workspace files so an uncommitted policy change gets a new suite. */
export async function installedVersions(
  root = new URL("../", import.meta.url),
) {
  const vendor = "bot/vendor/ebony72/";
  const vendored = (
    await readdir(fileURLToPath(new URL(vendor, root)), { recursive: true })
  )
    .filter((p) => p.endsWith(".py"))
    .map((p) => vendor + p.replaceAll("\\", "/"));
  const opponentVersion = await hashSources(
    root,
    ["bot/policy.py", "eval/ebony_seat.py", ...vendored],
    "ebony",
  );
  const engine = await hashSources(
    root,
    [
      "game/lib/engine.js",
      "game/lib/scoring.js",
      "game/lib/player-view.js",
      "game/lib/round-record.js",
    ],
    "engine",
  );
  const runner = await hashSources(
    root,
    [
      "eval/seeded-wall.mjs",
      "eval/benchmark-suite.mjs",
      "eval/benchmark-round.mjs",
      "eval/benchmark-seat.mjs",
    ],
    "runner",
  );
  return {
    opponentVersion: "ebony72-sha256-" + opponentVersion,
    engine,
    runner,
    rulesVersion: VERSION,
  };
}

export function createSuite(
  versions,
  { smoke = false, decisionMs = 60000 } = {},
) {
  assert.ok(
    Number.isSafeInteger(decisionMs) && decisionMs > 0,
    "decisionMs must be a positive integer",
  );
  const spec = {
    format: 1,
    profile: smoke ? "smoke" : "rated",
    privateSeed: smoke
      ? "mahjong-public-smoke-v1"
      : randomBytes(32).toString("hex"),
    matchCount: smoke ? 2 : 25,
    roundsPerMatch: 4,
    // One independent wall per person per deal, twice at each dealer-relative position.
    humanDeals: smoke ? [0, 1] : [0, 3, 7, 10, 14, 17, 21, 24],
    decisionMs,
    ...versions,
  };
  return { ...spec, suiteId: digest(JSON.stringify(spec)) };
}

export function validateSuite(suite) {
  const { suiteId, ...spec } = suite;
  assert.equal(
    digest(JSON.stringify(spec)),
    suiteId,
    "Suite configuration changed",
  );
  assert.equal(spec.format, 1);
}

/** Deal and rotation are zero-based. Rotation 0 gives the candidate the dealer hand. */
export function matchSetup(matchIndex, roundIndex) {
  const dealer = matchIndex % 4;
  return { dealer, seat: (dealer + roundIndex) % 4 };
}

export function cellsFor(suite, candidate) {
  if (candidate.kind === "human")
    return suite.humanDeals.map((matchIndex, i) => ({
      matchIndex,
      roundIndex: i % 4,
    }));
  return Array.from({ length: suite.matchCount * 4 }, (_, i) => ({
    matchIndex: Math.floor(i / 4),
    roundIndex: i % 4,
  }));
}

export function roundSeed(suite, matchIndex) {
  return createHmac("sha256", suite.privateSeed)
    .update(String(matchIndex))
    .digest("hex");
}

/** Verify the scheduled conditions independently of the run's own score report. */
export function verifyConditions({
  suite,
  candidate,
  matchIndex,
  roundIndex,
  archive,
  manifest,
}) {
  const { seat, dealer } = matchSetup(matchIndex, roundIndex);
  const seed = roundSeed(suite, matchIndex);
  assert.equal(manifest.suiteId, suite.suiteId, "Wrong suite");
  assert.equal(manifest.candidateId, candidate.id, "Wrong candidate");
  assert.equal(
    manifest.revision,
    candidate.revision,
    "Candidate revision changed",
  );
  assert.equal(manifest.matchIndex, matchIndex, "Wrong match");
  assert.equal(manifest.roundIndex, roundIndex, "Wrong round");
  assert.equal(manifest.candidate.seat, seat, "Wrong candidate seat");
  assert.equal(manifest.dealer, dealer, "Wrong scheduled dealer");
  assert.equal(archive.game.dealer, dealer, "Wrong archive dealer");
  assert.equal(manifest.seed, seed, "Wrong round seed");
  assert.equal(
    manifest.limits.decisionMs,
    suite.decisionMs,
    "Wrong decision limit",
  );
  assert.equal(
    manifest.rulesVersion,
    suite.rulesVersion,
    "Wrong rules version",
  );
  assert.equal(manifest.seatRotation, seat, "Wrong physical seat rotation");
  assert.deepEqual(
    manifest.settings,
    candidate.settings ?? {},
    "Wrong candidate settings",
  );
  assert.equal(
    manifest.model,
    candidate.model ?? null,
    "Wrong candidate model",
  );
  assert.equal(
    manifest.promptRevision,
    candidate.promptRevision ?? "none",
    "Wrong prompt revision",
  );
  assert.equal(
    manifest.opponents.length,
    3,
    "Expected exactly three Ebony opponents",
  );
  for (const opponent of manifest.opponents) {
    assert.equal(
      opponent.version,
      suite.opponentVersion,
      "Wrong Ebony version",
    );
    assert.equal(
      archive.game.players[opponent.seat].name,
      "Ebony" + opponent.seat,
      "Wrong opponent seat",
    );
  }
  assert.ok(archive.game.openings?.length, "Missing opening");
  for (const [i, opening] of archive.game.openings.entries())
    assert.deepEqual(
      opening.wall,
      seededWall(seed, i),
      "Opening wall differs from schedule",
    );
}
