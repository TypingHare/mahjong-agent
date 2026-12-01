import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import { simpleMove } from "../benchmark-seat.mjs";

const lock = JSON.parse(
  await readFile(new URL("./sources.json", import.meta.url)),
).tog;
const root = new URL("../runs/external-sources/tog/", import.meta.url);
for (const [path, expected] of Object.entries(lock.files)) {
  const data = await readFile(new URL(path, root), "utf8").catch(() => {
    throw Error("First run: python eval/external/sources.py");
  });
  const digest = createHash("sha256")
    .update(data.replaceAll("\r\n", "\n"))
    .digest("hex");
  if (digest !== expected)
    throw Error("Upstream source digest mismatch: " + path);
}
const ai = await import(new URL("js/ai.js", root));
const clearFirst = process.argv[2] === "--clear-first";

function clearFirstDiscard(view, legalDiscards) {
  const missingTiles = [...new Set(legalDiscards)].filter(
    (tile) => Math.floor(tile / 9) === view.missing,
  );
  if (!missingTiles.length) return ai.chooseDiscard(view, "normal");
  if (missingTiles.length === 1) return missingTiles[0];

  // Analyze the complete hand. Normal's threshold for counting effective draws
  // uses the best shanten across ALL discards, including off-suit candidates.
  const { rows, minSh } = ai.analyzeDiscards(view);
  const rankPenalty = [3, 1, 0, 0, 0, 0, 0, 1, 3];
  function score({ tile, sh, uke }) {
    const effectiveDraws = sh <= minSh + 1 ? uke : 0;
    // Normal's +120 clearing bonus is constant across the eligible tiles.
    return -1000 * sh + 6 * effectiveDraws - rankPenalty[tile % 9];
  }
  const eligible = rows.filter(({ tile }) => missingTiles.includes(tile));
  eligible.sort((a, b) => score(b) - score(a) || a.tile - b.tile);
  return eligible[0].tile;
}

/** Construct the inputs used by the normal rule policy from the seat snapshot.
 * An opponent's concealed kong contributes a meld, but no visible faces. */
function choose(game, seat) {
  const own = game.players[seat],
    options = game.options;
  if (options.includes("exchange")) return simpleMove(game, seat);
  const counts = Array(27).fill(0);
  for (const t of own.hand) counts[t]++;
  if (options.includes("missing"))
    return { action: "missing", missing: ai.chooseMissing(counts) };
  const visible = [...counts];
  for (const p of game.players) {
    for (const t of p.river) visible[t]++;
    for (const m of p.melds) if (m.tile != null) visible[m.tile] += m.size;
  }
  const view = {
    counts,
    visible,
    meldCount: own.melds.length,
    missing: own.missing,
    wallLeft: game.remaining,
    level: "normal",
    opponents: game.players
      .filter((_, i) => i !== seat)
      .map((p) => ({
        discards: p.river,
        melds: p.melds,
        done: Boolean(p.win),
        missing: p.missing,
      })),
  };
  if (options.includes("win") && ai.shouldRon(view, game.claim ?? game.drawn))
    return { action: "win" };
  if (game.phase === "claim") {
    if (options.includes("kong") && ai.shouldKong(view, game.claim))
      return { action: "kong" };
    if (options.includes("pung") && ai.shouldPung(view, game.claim))
      return { action: "pung" };
    return { action: "pass" };
  }
  // Upstream asks about concealed/added kongs on the just-drawn tile.
  const t = game.drawn;
  if (
    options.includes("kong") &&
    t != null &&
    Math.floor(t / 9) !== own.missing &&
    (counts[t] === 4 || own.melds.some((m) => m.size === 3 && m.tile === t)) &&
    ai.shouldConcealedKong(view, t)
  )
    return { action: "kong", tile: t };
  const tile = clearFirst
    ? clearFirstDiscard(view, game.legalDiscards)
    : ai.chooseDiscard(view, "normal");
  return { action: "discard", tile };
}

for await (const line of createInterface({ input: process.stdin })) {
  const { view, seat, choose: acting } = JSON.parse(line);
  const reply = acting
    ? {
        move: choose(view, seat),
        usage: { costUsd: 0, inputTokens: 0, outputTokens: 0 },
      }
    : {};
  process.stdout.write(JSON.stringify(reply) + "\n");
}
