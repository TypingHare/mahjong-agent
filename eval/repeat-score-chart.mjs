/** Same-opening nano scores from the two completed 100-game series. */
import assert from "node:assert/strict";
import { join } from "node:path";
import { optionalJSON } from "./benchmark.mjs";

const source =
  "harness_baseline/results/gpt-5.4-nano-old-full-repeat-100/comparison.json";
const latestSource =
  "harness_baseline/results/gpt-5.4-nano-paired-100-dec04/comparison.json";
const signed = (v) => (v > 0 ? "+" + v : String(v));
const sum = (xs) => xs.reduce((total, x) => total + x, 0);
const totalsOf = (r) => r.totals ?? [r.first, r.repeat];
const short = (value, digits = 2) => Number(value.toFixed(digits));

function pairedStats(rows, firstKey, repeatKey) {
  const firstRun = rows.map((r) => r[firstKey]);
  const secondRun = rows.map((r) => r[repeatKey]);
  const totals = [firstRun, secondRun].map((run) =>
    sum(run.map((g) => g.score)),
  );
  const changes = rows.map((r) =>
    Math.abs(r[firstKey].score - r[repeatKey].score),
  );
  const [first, repeat] = totals;
  const mean = (first + repeat) / 2;
  return {
    first,
    repeat,
    totals,
    mean,
    perGameMean: mean / rows.length,
    spread: Math.abs(repeat - first),
    meanAbsoluteChange: sum(changes) / rows.length,
    wins: [firstRun, secondRun].map(
      (games) => games.filter((g) => g.won).length,
    ),
    pigRounds: [firstRun, secondRun].map((games) =>
      sum(games.map((g) => g.pigRounds)),
    ),
    pigPaid: [firstRun, secondRun].map((games) =>
      sum(games.map((g) => g.scoreBySource.pig.expense)),
    ),
    positive: [firstRun, secondRun].map(
      (games) => games.filter((g) => g.score > 0).length,
    ),
    sameScore: changes.filter((d) => d === 0).length,
  };
}

export async function loadNanoRepeatEvidence(repoRoot) {
  const data = await optionalJSON(join(repoRoot, source));
  if (!data) return null;
  return verifyNanoPair(repoRoot, data);
}

async function verifyNanoPair(repoRoot, data) {
  assert.equal(data.seed, "friday-demo-v3");
  assert.equal(data.model, "gpt-5.4-nano-2026-03-17");
  assert.equal(data.rerunRevision, data.historicalRevision);
  assert.equal(data.rounds.length, 100);
  const { pigSettlement } = await import("./tournament.mjs");
  const hands = new Set(),
    seats = new Set(),
    walls = new Map();
  for (const row of data.rounds) {
    assert.ok(
      Number.isInteger(row.matchIndex) &&
        row.matchIndex >= 0 &&
        row.matchIndex < 25,
    );
    assert.ok([0, 1, 2, 3].includes(row.seat));
    seats.add(row.matchIndex + "/" + row.seat);
    const wall = row.original.firstWallSha256;
    assert.match(wall, /^[a-f0-9]{64}$/);
    if (walls.has(row.matchIndex))
      assert.equal(walls.get(row.matchIndex), wall);
    walls.set(row.matchIndex, wall);
    for (const key of [
      "original",
      "repeat",
      "firstBaseline",
      "repeatBaseline",
    ]) {
      const game = row[key];
      assert.equal(game.firstWallSha256, wall);
      assert.ok(game.gameId && !hands.has(game.gameId));
      hands.add(game.gameId);
      assert.ok(Number.isInteger(game.score));
      assert.equal(typeof game.won, "boolean");
      const { income, expense, net } = game.scoreBySource.pig;
      assert.ok(
        [income, expense].every((n) => Number.isSafeInteger(n) && n >= 0),
      );
      assert.equal(net, income - expense);
      assert.equal(game.netByTransfer.pig ?? 0, net);
      // All 400 published nano games were checked for a pig with no payee.
      // When the private archives are installed, also check the terminal status
      // directly, including zero-debit cases the public expense table can't show.
      const archive = await optionalJSON(
        join(repoRoot, game.path, "archive.json"),
      );
      if (archive) {
        assert.equal(archive.game.id, game.gameId);
        const pigs = pigSettlement(archive.game);
        assert.equal(pigs.pigPaid[row.seat], expense);
        game.pigRounds = pigs.pigRounds[row.seat];
      } else {
        game.pigRounds = Number(expense > 0);
      }
    }
  }
  assert.equal(seats.size, 100);
  assert.equal(new Set(walls.values()).size, 25);
  for (const key of ["original", "repeat", "firstBaseline", "repeatBaseline"]) {
    const paid = sum(data.rounds.map((r) => r[key].scoreBySource.pig.expense));
    assert.equal(
      paid,
      data.segments.all100.players[key].scoreBySource.pig.expense,
    );
  }
  return {
    full: pairedStats(data.rounds, "original", "repeat"),
    baseline: pairedStats(data.rounds, "firstBaseline", "repeatBaseline"),
  };
}

/** Read all completed runs for the standings; the historical two-run report remains reproducible. */
export async function loadLatestNanoRepeatEvidence(repoRoot) {
  const data = await optionalJSON(join(repoRoot, latestSource));
  if (!data) return loadNanoRepeatEvidence(repoRoot);
  const history = await optionalJSON(join(repoRoot, source));
  assert.ok(
    history,
    "Missing the historical nano runs referenced by the three-run study",
  );
  const pair = await verifyNanoPair(repoRoot, history);
  assert.equal(data.historicalReport, source);
  assert.equal(data.seed, history.seed);
  assert.equal(data.rounds.length, 100);
  const cells = new Map(
    history.rounds.map((r) => [r.matchIndex + "/" + r.seat, r]),
  );
  const gameIds = new Set();
  const keys = {
    full: ["original", "repeat"],
    baseline: ["firstBaseline", "repeatBaseline"],
  };
  for (const r of data.rounds) {
    const key = r.matchIndex + "/" + r.seat;
    const old = cells.get(key);
    assert.ok(old && cells.delete(key), "Unmatched nano deal or seat");
    assert.equal(r.openingSha256, old.original.firstWallSha256);
    for (const [id, historicalKeys] of Object.entries(keys)) {
      assert.equal(r[id].length, 3);
      for (const [index, game] of r[id].entries()) {
        assert.ok(game.gameId && !gameIds.has(game.gameId));
        gameIds.add(game.gameId);
        assert.ok(Number.isSafeInteger(game.score));
        assert.equal(typeof game.won, "boolean");
        if (index < 2) {
          const previous = old[historicalKeys[index]];
          for (const field of ["gameId", "score", "won", "archiveSha256"])
            assert.equal(game[field], previous[field]);
        }
      }
    }
  }
  assert.equal(cells.size, 0);
  assert.equal(gameIds.size, 600);
  const latest = {};
  for (const id of Object.keys(keys)) {
    const totals = [0, 1, 2].map((i) =>
      sum(data.rounds.map((r) => r[id][i].score)),
    );
    const wins = [0, 1, 2].map(
      (i) => data.rounds.filter((r) => r[id][i].won).length,
    );
    const positive = [0, 1, 2].map(
      (i) => data.rounds.filter((r) => r[id][i].score > 0).length,
    );
    const mean = sum(totals) / totals.length;
    const differences = data.rounds.flatMap((r) => {
      const [a, b, c] = r[id].map((g) => g.score);
      return [Math.abs(a - b), Math.abs(b - c), Math.abs(c - a)];
    });
    const meanAbsoluteChange = sum(differences) / differences.length;
    const summary = data.models[id],
      third = data.thirdRun[id];
    assert.deepEqual(totals, summary.totalScores);
    assert.deepEqual(wins, summary.wins);
    assert.equal(mean, summary.meanTotal);
    assert.ok(
      Math.abs(meanAbsoluteChange - summary.variability.meanAbsoluteChange) <
        1e-9,
    );
    assert.equal(third.verified, data.rounds.length);
    assert.equal(third.pigPaid, third.scoreBySource.pig.expense);
    assert.ok(
      Number.isSafeInteger(third.pigRounds) &&
        third.pigRounds >= 0 &&
        third.pigRounds <= third.verified,
    );
    latest[id] = {
      first: totals[0],
      repeat: totals[1],
      totals,
      mean,
      perGameMean: mean / data.rounds.length,
      wins,
      positive,
      meanAbsoluteChange,
      pigRounds: [...pair[id].pigRounds, third.pigRounds],
      pigPaid: [...pair[id].pigPaid, third.pigPaid],
    };
  }
  return latest;
}

// This panel also fits the width of the original seven-entrant scoreboard.
const width = 1140,
  height = 448;
const ink = "#162e38",
  muted = "#455f68",
  rule = "#cbd5ce",
  paper = "#f7f6f1";
const teal = "#126b68",
  rust = "#944e36";
const txt = (x, y, s, size = 16, extra = "") =>
  `<text x="${x}" y="${y}" font-size="${size}" ${extra}>${s}</text>`;
const middle = 'text-anchor="middle"';
const bold = 'font-weight="700"';
const subdued = 'fill="' + muted + '"';
const diamond = (x, y, color, radius = 7) =>
  `<path d="M${x} ${y - radius}l${radius} ${radius} -${radius} ${radius} -${radius} -${radius}z" fill="${color}"/>`;

function totalScoreAxis(records, left, right) {
  const endpoints = records.flatMap(([, r]) => totalsOf(r));
  const interval = Math.max(
    10,
    Math.ceil((Math.max(...endpoints) - Math.min(...endpoints)) / 5 / 10) * 10,
  );
  const low = Math.floor(Math.min(...endpoints) / interval) * interval;
  const high = Math.max(
    low + interval,
    Math.ceil(Math.max(...endpoints) / interval) * interval,
  );
  const x = (v) => left + ((v - low) / (high - low)) * (right - left);
  return { low, high, interval, x };
}

function repeatPanel(e) {
  const records = [
    ["Full harness", e.full, teal],
    ["Clear-first baseline", e.baseline, rust],
  ];
  const { low, high, interval, x } = totalScoreAxis(records, 278, 598);
  const nodes = [
    `<g font-family="Arial, sans-serif" fill="${ink}">`,
    txt(38, 49, "GPT-5.4 nano on the same 100 rounds", 32, bold),
    txt(
      39,
      81,
      "Two runs per policy on the same 25 deals and four seats against three Simple bots.",
      18,
      subdued,
    ),
    txt(39, 133, "Policy", 16, bold),
    txt(437, 133, "100-round net points", 16, middle + " " + bold),
    txt(716, 133, "Mean total", 16, middle + " " + bold),
    txt(859, 133, "Mean / game", 16, middle + " " + bold),
    txt(1029, 133, "Winning hands", 16, middle + " " + bold),
    txt(1029, 155, "first / repeat", 14, middle + " " + subdued),
    '<path d="M38 167H1102" stroke="' + rule + '"/>',
  ];
  for (let v = low; v <= high; v += interval) {
    const px = x(v);
    nodes.push(
      `<path d="M${px} 171V281" stroke="${rule}" stroke-dasharray="2 5"/>`,
      txt(px, 301, v, 14, middle + " " + subdued),
    );
  }
  records.forEach(([label, r, color], i) => {
    const py = 207 + i * 67;
    nodes.push(
      txt(39, py + 7, label, 21, bold),
      `<path d="M${x(r.first)} ${py}H${x(r.repeat)}" stroke="${color}" stroke-width="3"/>`,
      `<circle cx="${x(r.first)}" cy="${py}" r="6" fill="${paper}" stroke="${color}" stroke-width="3"/>`,
      `<circle cx="${x(r.repeat)}" cy="${py}" r="7" fill="${color}"/>`,
      diamond(x(r.mean), py, color),
      txt(x(r.first), py - 12, signed(r.first), 16, middle + " " + bold),
      txt(x(r.repeat), py - 12, signed(r.repeat), 16, middle + " " + bold),
      txt(716, py + 8, signed(r.mean), 23, middle + " " + bold),
      txt(859, py + 7, signed(Number(r.perGameMean.toFixed(3))), 19, middle),
      txt(1029, py + 7, r.wins.join(" / "), 20, middle),
    );
  });
  const footer =
    e.full.meanAbsoluteChange < e.baseline.meanAbsoluteChange
      ? "Full-harness scores changed less in this repeat"
      : "Score changes across paired games";
  nodes.push(
    `<circle cx="287" cy="324" r="4.5" fill="${paper}" stroke="${ink}" stroke-width="2"/>`,
    txt(299, 330, "First", 14),
    `<circle cx="359" cy="324" r="5" fill="${ink}"/>`,
    txt(371, 330, "Repeat", 14),
    diamond(457, 324, ink),
    txt(469, 330, "Two-run mean", 14),
    '<path d="M38 347H1102" stroke="' + rule + '"/>',
    txt(39, 377, footer, 21, bold),
    txt(
      39,
      403,
      `Scores changed by ${e.full.meanAbsoluteChange.toFixed(2)} points on average for the full harness and ${e.baseline.meanAbsoluteChange.toFixed(2)} for the baseline, using absolute differences across paired games.`,
      16,
    ),
    txt(
      39,
      431,
      "The full harness used mini for win decisions. The clear-first baseline used nano throughout.",
      14,
      subdued,
    ),
    "</g>",
  );
  return nodes.join("\n");
}

function alt(e) {
  return `The full harness scored ${totalsOf(e.full).join(", ")}, averaging ${short(e.full.mean)} net points over 100 rounds. The clear-first baseline scored ${totalsOf(e.baseline).join(", ")}, averaging ${short(e.baseline.mean)}. Mean absolute differences per paired game were ${short(e.full.meanAbsoluteChange)} and ${short(e.baseline.meanAbsoluteChange)} points.`;
}

export function nanoRepeatChart(e) {
  const panel = nanoPanel(e);
  const count = totalsOf(e.full).length;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${panel.height}" viewBox="0 0 ${width} ${panel.height}" role="img" aria-labelledby="title desc">
<title id="title">GPT-5.4 nano · ${count} runs of 100 rounds</title><desc id="desc">${alt(e)}</desc>
<rect width="100%" height="100%" rx="16" fill="${paper}"/>
${panel.body}
</svg>\n`;
}

function nanoPanel(nano) {
  return totalsOf(nano.full).length === 2
    ? { body: repeatPanel(nano), height }
    : modelPanel(nano, null);
}

function modelPanel(nano, models) {
  const policies = [
    ...(nano
      ? [
          ["Nano · full harness", nano.full],
          ["Nano · clear-first baseline", nano.baseline],
        ]
      : []),
    ...(models
      ? [
          ["Mini · full harness", models.mini],
          ["Terra · full harness", models.terra],
        ]
      : []),
  ];
  const runCount = Math.max(...policies.map(([, r]) => totalsOf(r).length));
  const threeRuns = runCount === 3;
  const columns = threeRuns
    ? [485, 555, 625, 712, 809, 930, 1060]
    : [600, 695, 788, 888, 982, 1070];
  const left = threeRuns ? 270 : 286,
    right = threeRuns ? 426 : 525;
  const axis = totalScoreAxis(policies, left, right);
  const firstY = 184,
    rowHeight = 51;
  const bottom = firstY + (policies.length - 1) * rowHeight + 23;
  const firstMarker = (x, y) =>
    `<circle cx="${x}" cy="${y}" r="5" fill="${paper}" stroke="${rust}" stroke-width="2.5"/>`;
  const repeatMarker = (x, y) =>
    `<circle cx="${x}" cy="${y}" r="5.5" fill="${teal}"/>`;
  const thirdMarker = (x, y) =>
    `<path d="M${x} ${y - 6}l6 10h-12z" fill="${rust}"/>`;
  const markers = [firstMarker, repeatMarker, thirdMarker];
  const nodes = [
    '<g font-family="Arial, sans-serif" fill="' + ink + '">',
    txt(38, 49, "Model scores across repeated 100-round runs", 32, bold),
    txt(
      39,
      81,
      "Each run uses the same 25 deals, each played from all four seats against three Simple bots.",
      18,
      subdued,
    ),
    txt(39, 134, "Policy", 16, bold),
    txt(
      (left + right) / 2,
      134,
      "100-round net points",
      16,
      middle + " " + bold,
    ),
    ...[
      ...Array.from({ length: runCount }, (_, i) => "Run " + (i + 1)),
      "Mean total",
      "Mean / game",
      "Wins",
      "Mean wins",
    ].map((label, i) => txt(columns[i], 134, label, 15, middle + " " + bold)),
    txt(columns.at(-2), 151, "by run", 13, middle + " " + subdued),
    txt(columns.at(-1), 151, "per 100", 13, middle + " " + subdued),
    '<path d="M38 158H1102" stroke="' + rule + '"/>',
  ];
  for (let i = 0; i < policies.length; i += 2)
    nodes.push(
      `<rect x="29" y="${firstY + i * rowHeight - 21}" width="1082" height="44" rx="2" fill="#edf1e9"/>`,
    );
  for (let tick = axis.low; tick <= axis.high; tick += axis.interval) {
    const x = axis.x(tick);
    nodes.push(
      `<path d="M${x} 160V${bottom}" stroke="${rule}" stroke-dasharray="2 4"/>`,
      txt(x, bottom + 17, tick, 13, middle + " " + subdued),
    );
  }
  for (const [i, [label, r]] of policies.entries()) {
    const y = firstY + i * rowHeight;
    const totals = totalsOf(r);
    const positions = totals.map((v, n) => [
      axis.x(v),
      y + (n - (totals.length - 1) / 2) * 9,
    ]);
    nodes.push(
      txt(39, y + 6, label, 19, bold),
      `<polyline points="${positions.map((p) => p.join(",")).join(" ")}" stroke="${muted}" stroke-width="1.5" fill="none"/>`,
      ...positions.map(([x, py], n) => markers[n](x, py)),
      diamond(axis.x(r.mean), y, ink, 4.5),
    );
    const meanWins = sum(r.wins) / r.wins.length;
    const values = [
      ...Array.from({ length: runCount }, (_, n) =>
        n < totals.length ? signed(totals[n]) : "—",
      ),
      signed(short(r.mean)),
      signed(short(r.perGameMean, 3)),
      r.wins.join(" / "),
      String(short(meanWins)),
    ];
    for (const [j, value] of values.entries()) {
      const style =
        middle +
        (j === runCount || j === values.length - 1
          ? " " + bold + ' fill="' + teal + '"'
          : "");
      nodes.push(txt(columns[j], y + 6, value, 17, style));
    }
  }
  const legendY = bottom + 45;
  const notesY = legendY + 40;
  nodes.push(
    ...markers
      .slice(0, runCount)
      .flatMap((marker, n) => [
        marker(left + 75 * n, legendY),
        txt(left + 11 + 75 * n, legendY + 5, "Run " + (n + 1), 14),
      ]),
    diamond(left + 75 * runCount, legendY, ink, 4.5),
    txt(left + 12 + 75 * runCount, legendY + 5, "Mean", 14),
    `<path d="M38 ${notesY - 19}H1102" stroke="${rule}"/>`,
  );
  if (nano)
    nodes.push(
      txt(
        39,
        notesY + 13,
        nano.full.meanAbsoluteChange < nano.baseline.meanAbsoluteChange
          ? "Nano's full harness varied less on the paired games"
          : "Nano's score changes on the paired games",
        21,
        bold,
      ),
      txt(
        39,
        notesY + 40,
        `On the same deal and seat, scores differed by ${nano.full.meanAbsoluteChange.toFixed(2)} points on average for the full harness and ${nano.baseline.meanAbsoluteChange.toFixed(2)} for the baseline.`,
        17,
      ),
    );
  nodes.push(
    txt(
      39,
      notesY + (nano ? 67 : 11),
      models
        ? "Mini and Terra compare their historical leaderboard runs with the restored h3.8 harness."
        : "The full harness used mini for win decisions. The clear-first baseline used nano throughout.",
      15,
      subdued,
    ),
    "</g>",
  );
  return { body: nodes.join("\n"), height: notesY + (nano ? 91 : 34) };
}

export function withNanoRepeatPanel(svg, e, models) {
  if (!e && !models) return svg;
  const view = /width="(\d+)" height="(\d+)" viewBox="0 0 (\d+) (\d+)"/;
  const match = svg.match(view);
  assert.ok(
    match &&
      Number(match[1]) === width &&
      match[1] === match[3] &&
      match[2] === match[4],
    "Expected fixed-entrant score chart",
  );
  const panel = models ? modelPanel(e, models) : nanoPanel(e);
  const description = [
    e && alt(e),
    ...(models
      ? [
          ["Mini", models.mini],
          ["Terra", models.terra],
        ].map(
          ([name, row]) =>
            `${name} scored ${row.first} and ${row.repeat} points, averaging ${row.mean} per run and ${row.perGameMean} per game. Wins were ${row.wins.join(" and ")}, averaging ${row.meanWins} per run.`,
        )
      : []),
  ]
    .filter(Boolean)
    .join(" ");
  const originalHeight = Number(match[2]),
    total = originalHeight + panel.height;
  return svg
    .replace(
      view,
      `width="${width}" height="${total}" viewBox="0 0 ${width} ${total}"`,
    )
    .replace("</desc>", " " + description + "</desc>")
    .replace(
      "Total net points summed across verified rounds",
      "First-run totals across 100 rounds. Model repeat scores and averages appear below.",
    )
    .replace(
      "</svg>",
      `<g transform="translate(0 ${originalHeight})"><path d="M38 0H1102" stroke="${rule}"/>${panel.body}</g>\n</svg>`,
    );
}
