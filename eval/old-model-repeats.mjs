/** Verify the archived mini and Terra cohorts against their paired h3.8 replays. */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { mkdir, readFile } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath, pathToFileURL } from "node:url";
import { replay, scoreTable } from "./archive.mjs";
import { cellName, optionalJSON, readJSON } from "./benchmark.mjs";
import { matchSetup, roundSeed } from "./benchmark-suite.mjs";
import { paidEvidence } from "./model-benchmark.mjs";
import { writeAtomic } from "./reviewer.mjs";
import { lineupFor, pigSettlement, verifyRound } from "./tournament.mjs";

const series = {
  mini: {
    id: "team-two-gpt-5-4-mini",
    label: "GPT-5.4 mini",
    model: "gpt-5.4-mini-2026-03-17",
    first: 273,
  },
  terra: {
    id: "team-two-gpt-6-1-terra",
    label: "GPT-6.1 Terra",
    model: "gpt-6.1-terra",
    first: 386,
  },
};
const published = "harness_baseline/results/old-mini-terra-repeat-100";
const repeatDir = "eval/runs/old-mini-terra-repeat";
const seed = "friday-demo-v3";
const repeatRevision =
  "4502e2a029db6a40dcacccc1e07de9fb76ca44e7d02435662256d353ea72450f";
const fridayOwner =
  "c2707e3d43bbace0f98eed6e0d325e23d645d013b60a2479ad1467ffb994bdba";
const terraProfile =
  "b5033d42569572fc560fc6d06d616365e033f65a4b1d6530fda558ef86e896aa";
const sha = (bytes) => createHash("sha256").update(bytes).digest("hex");
const signed = (value) => (value > 0 ? "+" + value : String(value));
const winTypes = {
  self: "selfDraws",
  replacement: "selfDraws",
  heaven: "selfDraws",
  earth: "selfDraws",
  discard: "discardWins",
  afterKong: "discardWins",
  rob: "robWins",
};

function totals(games) {
  assert.equal(games.length, 100);
  const result = {
    score: 0,
    wins: 0,
    selfDraws: 0,
    discardWins: 0,
    robWins: 0,
    pigRounds: 0,
    pigPaid: 0,
    fallbacks: 0,
  };
  for (const game of games) {
    assert.ok(Number.isSafeInteger(game.score));
    assert.ok(Number.isSafeInteger(game.fallbacks) && game.fallbacks >= 0);
    result.score += game.score;
    result.fallbacks += game.fallbacks;
    assert.ok(game.pigRounds === 0 || game.pigRounds === 1);
    assert.ok(Number.isSafeInteger(game.pigPaid) && game.pigPaid >= 0);
    assert.ok(game.pigRounds || game.pigPaid === 0);
    result.pigRounds += game.pigRounds;
    result.pigPaid += game.pigPaid;
    if (game.winEvent !== null) {
      assert.ok(Object.hasOwn(winTypes, game.winEvent));
      result[winTypes[game.winEvent]]++;
      result.wins++;
    }
  }
  return { ...result, meanPerGame: result.score / games.length };
}

function chartMetrics(first, repeat) {
  const mean = (first.score + repeat.score) / 2;
  return {
    first: first.score,
    repeat: repeat.score,
    mean,
    perGameMean: mean / 100,
    wins: [first.wins, repeat.wins],
    pigRounds: [first.pigRounds, repeat.pigRounds],
    pigPaid: [first.pigPaid, repeat.pigPaid],
    meanWins: (first.wins + repeat.wins) / 2,
  };
}

// Verify paired public evidence without requiring private local game archives to render the released chart.
export async function loadModelRepeatEvidence(repoRoot) {
  const data = await optionalJSON(join(repoRoot, published, "comparison.json"));
  return data && validatePublished(data);
}

function validatePublished(data) {
  assert.equal(data.seed, seed);
  assert.equal(data.repeatRevision, repeatRevision);
  const games = new Set(),
    walls = new Map(),
    scores = {};
  for (const [key, spec] of Object.entries(series)) {
    const { model, rounds, original, repeat } = data.models[key];
    assert.equal(model, spec.model);
    assert.equal(rounds.length, 100);
    for (const [n, r] of rounds.entries()) {
      assert.equal(r.matchIndex, Math.floor(n / 4));
      assert.equal(r.roundIndex, n % 4);
      const { seat, dealer } = matchSetup(r.matchIndex, r.roundIndex);
      assert.equal(r.seat, seat);
      assert.equal(r.dealer, dealer);
      assert.match(r.openingSha256, /^[a-f0-9]{64}$/);
      if (walls.has(r.matchIndex))
        assert.equal(walls.get(r.matchIndex), r.openingSha256);
      walls.set(r.matchIndex, r.openingSha256);
      for (const g of [r.original, r.repeat]) {
        assert.equal(g.openingSha256, r.openingSha256);
        assert.equal(g.conditionsSha256, r.original.conditionsSha256);
        assert.match(
          g.gameId,
          /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i,
        );
        assert.ok(!games.has(g.gameId));
        games.add(g.gameId);
        assert.match(g.archiveSha256, /^[a-f0-9]{64}$/);
      }
    }
    assert.deepEqual(original, totals(rounds.map((r) => r.original)));
    assert.deepEqual(repeat, totals(rounds.map((r) => r.repeat)));
    assert.equal(original.score, spec.first);
    scores[key] = chartMetrics(original, repeat);
    assert.deepEqual(scores[key], data.models[key].metrics);
  }
  assert.equal(games.size, 400);
  assert.equal(new Set(walls.values()).size, 25);
  return scores;
}

async function inspectGame(repo, folder, suite, player, cell) {
  assert.equal(suite.privateSeed, seed);
  assert.equal(suite.opponent.id, "simple");
  assert.equal(player.kind, "command");
  assert.equal(player.settings.workers, 2);
  assert.ok(
    player.settings.clearMissingSuitFirst && !player.settings.offlineControl,
  );
  const [bytes, manifest, trace] = await Promise.all([
    readFile(join(folder, "archive.json")),
    readJSON(join(folder, "manifest.json")),
    readJSON(join(folder, "trace.json")),
  ]);
  const archive = JSON.parse(bytes);
  const { matchIndex, roundIndex } = cell;
  const lineup = lineupFor(
    "fixed",
    [player],
    suite.opponent,
    matchIndex,
    roundIndex,
  );
  verifyRound(
    suite,
    lineup,
    archive,
    manifest,
    roundSeed(suite, matchIndex),
    matchIndex,
    roundIndex,
  );
  assert.equal(manifest.gameId, archive.game.id);
  const seat = lineup.seat;
  replay(archive, seat);
  const ledger = scoreTable(archive, seat);
  assert.ok(ledger.ledgerVerified);
  const proof = paidEvidence(archive, manifest, trace);
  const result = ledger.seats[seat];
  const settlement = pigSettlement(archive.game);
  return {
    gameId: manifest.gameId,
    archiveSha256: sha(bytes),
    path: relative(repo, folder).replaceAll("\\", "/"),
    revision: player.revision,
    runtimeProfile: player.settings.workerRuntime,
    conditionsSha256: sha(
      JSON.stringify([
        suite.engine,
        suite.runner,
        suite.rulesVersion,
        suite.opponent,
        suite.decisionMs,
      ]),
    ),
    openingSha256: sha(JSON.stringify(archive.game.openings[0].wall)),
    winEvent: result.winType,
    score: result.score,
    pigRounds: settlement.pigRounds[seat],
    pigPaid: settlement.pigPaid[seat],
    meteredDecisions: proof.meteredDecisions,
    fallbacks: proof.fallbacks,
  };
}

async function participants(directory, id) {
  const suite = await readJSON(join(directory, "suite.json"));
  const player =
    suite.candidate ??
    (await readJSON(join(directory, "candidates", id, "candidate.json")));
  return { suite, player };
}

export async function verifyOriginalModels(repo) {
  const board = await readJSON(join(repo, "eval/demo/fixed/leaderboard.json"));
  assert.equal(board.seed, seed);
  assert.equal(board.rounds.length, 100);
  const originals = {};
  for (const [key, spec] of Object.entries(series)) {
    const rounds = [];
    for (const cell of board.rounds) {
      const old = cell.players[spec.id];
      const dir = join(repo, "eval/runs", old.source);
      const { suite, player } = await participants(dir, spec.id);
      assert.equal(player.model, spec.model);
      assert.equal(suite.suiteId, old.suiteId);
      const nested = suite.candidate ? "rounds" : join("candidates", player.id);
      const game = await inspectGame(
        repo,
        join(dir, nested, cellName(cell)),
        suite,
        player,
        cell,
      );
      assert.deepEqual(
        [
          game.gameId,
          game.archiveSha256,
          game.score,
          game.pigRounds,
          game.pigPaid,
        ],
        [
          old.gameId,
          old.archiveSha256,
          old.netPoints,
          old.penaltyRounds,
          old.penaltyPaid,
        ],
      );
      const { seat, dealer } = matchSetup(cell.matchIndex, cell.roundIndex);
      assert.deepEqual([seat, dealer], [cell.candidateSeat, cell.dealer]);
      rounds.push({
        matchIndex: cell.matchIndex,
        roundIndex: cell.roundIndex,
        seat,
        dealer,
        original: game,
      });
    }
    rounds.sort(
      (a, b) => a.matchIndex - b.matchIndex || a.roundIndex - b.roundIndex,
    );
    assert.equal(totals(rounds.map((r) => r.original)).score, spec.first);
    originals[key] = rounds;
  }
  return originals;
}

function shortPilotBounds(folder, db) {
  if (!existsSync(folder)) return [];
  const byGame = new Map();
  const lookup = db.prepare(
    "SELECT j.hand FROM attempts a JOIN jobs j ON j.id=a.job WHERE a.id=?",
  );
  for (const name of readdirSync(folder).sort()) {
    if (!name.endsWith(".json")) continue;
    const receipt = JSON.parse(readFileSync(join(folder, name), "utf8"));
    assert.match(name, /^[a-f0-9]{32}-[1-9]\d*\.json$/);
    assert.equal(name.split("-")[0], receipt.attempt);
    assert.equal(receipt.model, series.mini.model);
    assert.equal(receipt.maxOutputTokens, 2048);
    assert.ok(
      Number.isSafeInteger(receipt.maxInputTokens) &&
        receipt.maxInputTokens >= 4096,
    );
    assert.equal(
      receipt.reservedNanoUsd,
      receipt.maxInputTokens * 750 + 2048 * 4500,
    );
    const gameId = lookup.get(receipt.attempt)?.hand;
    assert.ok(
      gameId,
      "Short-pilot reservation receipt missing its fleet attempt",
    );
    byGame.set(gameId, (byGame.get(gameId) ?? 0) + 1);
  }
  return [...byGame]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([gameId, requests]) => ({ gameId, requests }));
}

// The mini fleet journal counts worker attempts; Terra's provider ledgers count individual requests.
function miniSpending(root, scoredIds) {
  const db = new DatabaseSync(join(root, repeatDir, "mini/fleet.sqlite3"), {
    readOnly: true,
  });
  try {
    const namespaces = db
      .prepare("SELECT DISTINCT namespace FROM scope_info")
      .all()
      .map((r) => r.namespace);
    assert.deepEqual(namespaces, ["old-mini-terra-repeat-mini"]);
    const { cap } = db
      .prepare("SELECT cap FROM limits WHERE name='batch'")
      .get();
    const grouped = db
      .prepare(
        `SELECT j.hand,COUNT(*) attempts,COUNT(a.actual) priced,
      COALESCE(SUM(a.actual),0) usage, SUM(CASE WHEN a.actual IS NULL THEN a.reserved ELSE 0 END) unpricedReserve
      FROM attempts a JOIN jobs j ON j.id=a.job GROUP BY j.hand`,
      )
      .all();
    const scoredSet = new Set(scoredIds);
    const summarize = (rows) => {
      const sum = (key) => rows.reduce((n, r) => n + r[key], 0);
      return {
        games: rows.length,
        workerAttempts: sum("attempts"),
        pricedAttempts: sum("priced"),
        unpricedAttempts: sum("attempts") - sum("priced"),
        reportedUsageUsd: sum("usage") / 1e6,
        unpricedReserveUsd: sum("unpricedReserve") / 1e6,
      };
    };
    const scored = summarize(grouped.filter((r) => scoredSet.has(r.hand)));
    assert.equal(scored.games, scoredSet.size);
    const other = summarize(grouped.filter((r) => !scoredSet.has(r.hand)));
    const total = summarize(grouped);
    assert.equal(
      total.workerAttempts,
      db.prepare("SELECT COUNT(*) n FROM attempts").get().n,
    );
    const messageBoundReceipts = shortPilotBounds(
      join(root, repeatDir, "mini/mini14-message-bounds"),
      db,
    );
    return {
      fleetCapUsd: cap / 1e6,
      scored,
      other,
      total,
      messageBoundReceipts,
    };
  } finally {
    db.close();
  }
}

function terraReceipts(file, owner, capUsd, start, end) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    const policy = db
      .prepare("SELECT cap,fingerprint FROM policy WHERE id=1")
      .get();
    assert.equal(policy.fingerprint, owner);
    assert.equal(policy.cap, capUsd * 1e9);
    const lastId =
      end ?? db.prepare("SELECT COALESCE(MAX(id),0) id FROM requests").get().id;
    assert.ok(
      Number.isSafeInteger(start) &&
        Number.isSafeInteger(lastId) &&
        lastId >= start,
    );
    const row = db
      .prepare(
        `SELECT COUNT(*) n,COUNT(charged) settled,COALESCE(SUM(charged),0) paid,
      COALESCE(SUM(CASE WHEN charged IS NULL THEN held ELSE 0 END),0) outstanding
      FROM requests WHERE model=? AND id>? AND id<=?`,
      )
      .get(series.terra.model, start, lastId);
    if (owner !== fridayOwner) {
      assert.equal(
        db
          .prepare("SELECT COUNT(*) n FROM requests WHERE id>? AND id<=?")
          .get(start, lastId).n,
        row.n,
      );
    }
    return {
      fromIdExclusive: start,
      toIdInclusive: lastId,
      requests: row.n,
      settled: row.settled,
      pending: row.n - row.settled,
      confirmedUsd: row.paid / 1e9,
      pendingReserveUsd: row.outstanding / 1e9,
    };
  } finally {
    db.close();
  }
}

export async function auditRepeatBilling(repo, scoredMiniIds, terraResult) {
  const fresh = join(repo, repeatDir);
  const { lastId: start } = await readJSON(
    join(fresh, "terra/friday_start.json"),
  );
  const { lastId: end } = terraResult.fridayAtCompletion;
  const friday = terraReceipts(
    join(repo, "eval/runs/friday-demo/paid-budget.sqlite"),
    fridayOwner,
    20,
    start,
    end,
  );
  const file = join(fresh, "terra-extra-budget.sqlite");
  assert.ok(
    existsSync(file) || !terraResult.extraEndLastId,
    "Missing supplemental Terra ledger",
  );
  const extra = existsSync(file)
    ? terraReceipts(
        file,
        "old-mini-terra-repeat-terra/" + terraProfile,
        10,
        0,
        terraResult.extraEndLastId,
      )
    : {
        fromIdExclusive: 0,
        toIdInclusive: 0,
        requests: 0,
        settled: 0,
        pending: 0,
        confirmedUsd: 0,
        pendingReserveUsd: 0,
      };
  const allocatedUsd = extra.confirmedUsd + extra.pendingReserveUsd;
  assert.ok(allocatedUsd <= 10);
  return {
    mini: miniSpending(repo, scoredMiniIds),
    terra: {
      friday,
      extra: {
        ...extra,
        capUsd: 10,
        allocatedUsd,
        unallocatedUsd: 10 - allocatedUsd,
      },
    },
  };
}

export async function verifyModelCohort(
  repo,
  key,
  originalRows,
  revision,
  result,
) {
  const spec = series[key];
  assert.ok(spec);
  const dir = join(repo, repeatDir, key);
  assert.deepEqual(
    [result.model, result.planned, result.verified, result.rounds.length],
    [spec.model, 100, 100, 100],
  );
  assert.equal(result.workerRevision, revision);
  const byName = new Map(result.rounds.map((r) => [cellName(r), r]));
  const rounds = [];
  for (const { original, ...cell } of originalRows) {
    const row = byName.get(cellName(cell));
    assert.ok(row);
    assert.deepEqual(
      [row.seat, row.dealer, row.historicalGameId, row.oldScore],
      [cell.seat, cell.dealer, original.gameId, original.score],
    );
    const archivePath = row.relativeArchive.replaceAll("\\", "/");
    const phase = archivePath.split("/")[0];
    assert.ok(phase === "main25" || (key === "mini" && phase === "pilot14"));
    assert.equal(
      archivePath,
      phase + "/candidates/" + row.id + "/" + cellName(cell),
    );
    const { suite, player } = await participants(join(dir, phase), row.id);
    assert.equal(player.model, spec.model);
    assert.equal(player.revision, revision);
    assert.equal(player.settings.workerRuntime, original.runtimeProfile);
    const repeat = await inspectGame(
      repo,
      join(dir, archivePath),
      suite,
      player,
      cell,
    );
    assert.equal(repeat.openingSha256, original.openingSha256);
    assert.equal(repeat.conditionsSha256, original.conditionsSha256);
    // Older combined reports omit the settlement columns; the signed archive
    // still supplies the same evidence for every original and repeat game.
    if (row.pigRounds !== undefined || row.pigPaid !== undefined) {
      assert.deepEqual(
        [repeat.pigRounds, repeat.pigPaid],
        [row.pigRounds[cell.seat], row.pigPaid[cell.seat]],
      );
    }
    assert.deepEqual(
      [
        repeat.gameId,
        repeat.score,
        repeat.winEvent !== null,
        repeat.meteredDecisions,
        repeat.fallbacks,
      ],
      [row.gameId, row.score, row.won, row.meteredDecisions, row.fallbacks],
    );
    rounds.push({
      ...cell,
      openingSha256: original.openingSha256,
      original,
      repeat,
    });
  }
  const original = totals(rounds.map((r) => r.original)),
    repeat = totals(rounds.map((r) => r.repeat));
  assert.deepEqual(
    [original.score, repeat.score, repeat.wins],
    [result.historyScore, result.totalScore, result.wins],
  );
  return {
    label: spec.label,
    model: spec.model,
    original,
    repeat,
    metrics: chartMetrics(original, repeat),
    rounds,
  };
}

export async function restoredSource(repo) {
  for (const directory of ["harness", "harness_old"]) {
    const path = directory + "/source-manifest.json";
    const manifest = await optionalJSON(join(repo, path));
    if (manifest?.candidateRevision !== repeatRevision) continue;
    const files = await Promise.all(
      manifest.files.map(async (entry) => {
        const content = await readFile(
          join(repo, directory, entry.path),
          "utf8",
        );
        const digest = sha(content.replaceAll("\r\n", "\n"));
        assert.equal(digest, entry.sha256, entry.path);
        return [basename(entry.path), digest];
      }),
    );
    assert.equal(sha(JSON.stringify(files)), repeatRevision);
    return { path, manifest };
  }
  throw new Error(
    "Cannot locate the restored source manifest for revision " + repeatRevision,
  );
}

async function build(repo) {
  const originals = await verifyOriginalModels(repo);
  const { path: sourceManifest, manifest: frozen } = await restoredSource(repo);
  const models = {};
  const combined = {};
  for (const key of Object.keys(series)) {
    combined[key] = await readJSON(join(repo, repeatDir, key, "combined.json"));
    models[key] = await verifyModelCohort(
      repo,
      key,
      originals[key],
      frozen.candidateRevision,
      combined[key],
    );
  }
  const data = {
    seed,
    sourceManifest,
    promptVersion: frozen.promptVersion,
    repeatRevision: frozen.candidateRevision,
    models,
    billing: await auditRepeatBilling(
      repo,
      models.mini.rounds.map((r) => r.repeat.gameId),
      combined.terra,
    ),
  };
  validatePublished(data);
  return data;
}

function markdown(report) {
  const lines = [
    "# Full-harness mini and Terra scores across two 100-game runs",
    "",
    "Both runs use the same 25 opening deals, each rotated through four seats against three Simple bots. The repeat uses the restored h3.8 full harness with two workers. Each model plays its own regular and win decisions. The original benchmark used the archived source revision recorded for each game.",
    "",
    "| Model | First 100 | h3.8 repeat 100 | Mean 100-game total | Mean per game | Wins (first / repeat) | Mean wins per 100 |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  ];
  for (const m of Object.values(report.models)) {
    lines.push(
      `| ${m.label} | ${signed(m.original.score)} | ${signed(m.repeat.score)} | ${signed(m.metrics.mean)} | ${signed(m.metrics.perGameMean.toFixed(3))} | ${m.original.wins} / ${m.repeat.wins} | ${m.metrics.meanWins} |`,
    );
  }
  lines.push(
    "",
    "| Model | Run | Self-draw wins | Discard wins | Robbing-kong wins | Winning games | Missing-suit penalty rounds | Penalty points paid | Accepted fallback decisions |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const m of Object.values(report.models)) {
    for (const [label, r] of [
      ["Original", m.original],
      ["h3.8 repeat", m.repeat],
    ]) {
      lines.push(
        `| ${m.label} | ${label} | ${r.selfDraws} | ${r.discardWins} | ${r.robWins} | ${r.wins} / 100 | ${r.pigRounds} | ${r.pigPaid} | ${r.fallbacks} |`,
      );
    }
  }
  lines.push(
    "",
    "All 400 game IDs are distinct. The point total for each scored seat was reconciled against the settlement ledger, and wins were counted from the engine’s recorded win events. Each candidate seat with a terminal missing-suit penalty counts once per round. Penalty points paid sum its outgoing missing-suit transfers and are already included in net points.",
    "",
    "## Repeat costs",
    "",
    "The mini fleet journal records reported usage for priced worker attempts and retains reservations for attempts without reported usage. These reservations may exceed the eventual provider charge.",
    "",
    "| Mini attempts | Game IDs | Worker attempts | Priced | Reported usage (USD) | Unpriced | Reserved estimate (USD) |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  const mini = report.billing.mini;
  for (const [label, r] of [
    ["Scored games", mini.scored],
    ["Other attempted game IDs", mini.other],
    ["All attempts", mini.total],
  ]) {
    lines.push(
      `| ${label} | ${r.games} | ${r.workerAttempts} | ${r.pricedAttempts} | ${r.reportedUsageUsd.toFixed(6)} | ${r.unpricedAttempts} | ${r.unpricedReserveUsd.toFixed(6)} |`,
    );
  }
  if (mini.messageBoundReceipts.length) {
    const receipts = new Map(
      mini.messageBoundReceipts.map((r) => [r.gameId, r.requests]),
    );
    const scoped = report.models.mini.rounds.filter((r) =>
      receipts.has(r.repeat.gameId),
    );
    const cells = scoped.map(
      (r) => "#" + (1 + 4 * r.matchIndex + r.roundIndex),
    );
    const requests = [...receipts.values()].reduce((a, b) => a + b, 0);
    const coverage = cells.length
      ? ` The scored pilot games with these receipts were ${cells.join(" and ")}.`
      : "";
    lines.push(
      "",
      `On retry, the short-deadline mini pilot reserved input using the UTF-8 byte length of its two JSON-encoded messages plus 4,096 tokens of overhead. Output remained capped at 2,048 tokens. The adapter recorded ${requests} admitted requests across ${receipts.size} game IDs.${coverage} Earlier reservations retain their original amounts.`,
    );
  }
  lines.push(
    "",
    "Terra costs use individual provider-request receipts. The Friday row includes Terra requests between this repeat’s starting and ending ledger entries. The additional allowance is scoped to this repeat.",
    "",
    "| Terra ledger | Requests | Settled | Confirmed (USD) | Pending | Pending reservation (USD) |",
    "| --- | ---: | ---: | ---: | ---: | ---: |",
  );
  const { friday, extra } = report.billing.terra;
  for (const [label, r] of [
    ["Friday shared ledger", friday],
    ["Additional $10", extra],
  ]) {
    lines.push(
      `| ${label} | ${r.requests} | ${r.settled} | ${r.confirmedUsd.toFixed(6)} | ${r.pending} | ${r.pendingReserveUsd.toFixed(6)} |`,
    );
  }
  lines.push(
    "",
    `Of the additional $10, $${extra.allocatedUsd.toFixed(6)} was allocated to confirmed usage and pending reservations. $${extra.unallocatedUsd.toFixed(6)} remained unallocated.`,
    "",
    "[Paired round scores, opening hashes and archive paths](comparison.json) · [Original leaderboard](../../../eval/demo/fixed/leaderboard.md)",
    "",
    `[Original mini and Terra archive IDs](../../../eval/demo/agreement/models.json) · [Restored harness source manifest](../../../${report.sourceManifest})`,
    "",
  );
  return lines.join("\n");
}

if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
) {
  const repo = resolve(dirname(fileURLToPath(import.meta.url)), "..");
  const data = await build(repo);
  const dir = join(repo, published);
  await mkdir(dir, { recursive: true });
  await writeAtomic(
    join(dir, "comparison.json"),
    JSON.stringify(data, null, 2) + "\n",
  );
  await writeAtomic(join(dir, "comparison.md"), markdown(data));
  console.log(JSON.stringify(await loadModelRepeatEvidence(repo)));
}
