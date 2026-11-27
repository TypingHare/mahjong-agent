// Tile IDs increase by rank within characters, bamboo, then circles.
import { randomInt } from "node:crypto";
export const suit = (tile) => Math.floor(tile / 9);
const ranks = Array.from({ length: 27 }, (_, i) => i);
const count = (hand, t) => hand.filter((x) => x === t).length;
const sorted = (hand) => hand.sort((a, b) => a - b);
function requireMove(ok) {
  if (!ok) throw Error("invalidMove");
}
function remove(hand, t) {
  hand.splice(hand.indexOf(t), 1);
}
function groups(hand) {
  if (!hand.length) return true;
  const t = hand[0];
  for (const set of [[t, t, t], ...(t % 9 < 7 ? [[t, t + 1, t + 2]] : [])]) {
    const rest = [...hand];
    if (
      set.every((x) => rest.includes(x) && (remove(rest, x), true)) &&
      groups(rest)
    )
      return true;
  }
  return false;
}
// Return the base payment, or zero for an incomplete hand.
export function value(p, t) {
  const h = sorted([...p.hand, t]);
  if (
    count(h, t) +
      p.melds.filter((m) => m.tile === t).reduce((sum, m) => sum + m.size, 0) >
      4 ||
    h.some((x) => suit(x) === p.missing) ||
    h.length !== 14 - 3 * p.melds.length
  )
    return 0;
  const pairs = h.length === 14 && h.every((x, i) => i % 2 || x === h[i + 1]);
  if (
    !pairs &&
    !ranks.some((x) => {
      if (count(h, x) < 2) return false;
      const rest = [...h];
      remove(rest, x);
      remove(rest, x);
      return groups(rest);
    })
  )
    return 0;
  const all = [...h, ...p.melds.flatMap((m) => Array(m.size).fill(m.tile))];
  const pure = all.every((x) => suit(x) === suit(all[0]));
  const triplets =
    ranks.filter((x) => count(h, x) === 2).length === 1 &&
    ranks.every((x) => [0, 2, 3].includes(count(h, x)));
  return Math.min(
    64,
    (pairs ? 4 : triplets ? 2 : 1) *
      (pure ? 4 : 1) *
      2 ** ranks.filter((x) => count(all, x) === 4).length,
  );
}
export function deal(names) {
  const wall = ranks.flatMap((t) => [t, t, t, t]);
  for (let i = wall.length - 1; i > 0; i--) {
    const j = randomInt(i + 1);
    [wall[i], wall[j]] = [wall[j], wall[i]];
  }
  return {
    phase: "exchange",
    wall,
    turn: 0,
    offset: randomInt(1, names.length),
    players: names.map((name) => ({
      name,
      hand: sorted(wall.splice(0, 13)),
      melds: [],
      river: [],
      wins: [],
      score: 0,
      missing: null,
      exchange: null,
    })),
    drawn: null,
  };
}
function pay(from, to, n) {
  from.score -= n;
  to.score += n;
}
function draw(g, i, replacement = false) {
  g.afterKong = replacement;
  g.turn = i;
  g.claim = null;
  if (!g.wall.length) {
    g.phase = "finished";
    const ready = g.players.map((p) =>
      Math.max(
        0,
        ...ranks.filter((t) => count(p.hand, t) < 4).map((t) => value(p, t)),
      ),
    );
    g.players.forEach((p, a) => {
      if (!p.wins.length && !ready[a])
        g.players.forEach((q, b) => {
          if (ready[b] && !q.wins.length)
            pay(
              p,
              q,
              ready[b] * (new Set(p.hand.map(suit)).size === 3 ? 2 : 1),
            );
        });
    });
    return;
  }
  g.drawn = g.wall.pop();
  const p = g.players[i];
  p.hand.push(g.drawn);
  sorted(p.hand);
  g.phase = "discard";
}
function next(g) {
  draw(g, (g.turn + 1) % g.players.length);
}
export function options(g, i) {
  const p = g.players[i];
  if (!p) return [];
  if (g.phase === "exchange") return p.exchange ? [] : ["exchange"];
  if (g.phase === "missing") return p.missing === null ? ["missing"] : [];
  if (g.phase === "claim")
    return g.claim.answers[i] === null ? g.claim.choices[i] : [];
  if (g.phase !== "discard" || g.turn !== i) return [];
  const result = ["discard"];
  if (g.drawn !== null) {
    const copy = { ...p, hand: [...p.hand] };
    remove(copy.hand, g.drawn);
    if (value(copy, g.drawn)) result.push("win");
  }
  if (
    g.wall.length &&
    !p.wins.length &&
    p.hand.some(
      (t) =>
        suit(t) !== p.missing &&
        (count(p.hand, t) === 4 ||
          p.melds.some((m) => m.tile === t && m.size === 3)),
    )
  )
    result.push("kong");
  return result;
}
function settle(g) {
  const c = g.claim,
    source = g.players[g.turn];
  if (c.answers.includes(null)) return;
  const winners = g.players.filter((_, i) => c.answers[i] === "win");
  if (winners.length) {
    for (const p of winners) {
      pay(source, p, value(p, c.tile) * (c.upgrade || g.afterKong ? 2 : 1));
      p.wins.push(c.tile);
    }
    next(g);
    return;
  }
  if (c.upgrade) {
    source.melds.find((m) => m.tile === c.tile).size = 4;
    for (const p of g.players) if (p !== source) pay(p, source, 1);
    draw(g, g.turn, true);
    return;
  }
  for (let n = 1; n < g.players.length; n++) {
    const i = (g.turn + n) % g.players.length,
      action = c.answers[i];
    if (action !== "pung" && action !== "kong") continue;
    const p = g.players[i],
      size = action === "kong" ? 4 : 3;
    for (let k = 1; k < size; k++) remove(p.hand, c.tile);
    p.melds.push({ tile: c.tile, size });
    source.river.pop();
    g.turn = i;
    g.claim = null;
    g.drawn = null;
    g.afterKong = false;
    if (size === 4) {
      pay(source, p, 2);
      draw(g, i, true);
    } else g.phase = "discard";
    return;
  }
  next(g);
}
function offer(g, t, upgrade = false) {
  const choices = g.players.map((p, i) => {
    if (i === g.turn) return [];
    const moves = [];
    if (value(p, t)) moves.push("win");
    if (
      !upgrade &&
      !p.wins.length &&
      suit(t) !== p.missing &&
      count(p.hand, t) >= 2
    ) {
      moves.push("pung");
      if (count(p.hand, t) === 3 && g.wall.length) moves.push("kong");
    }
    return moves.length ? [...moves, "pass"] : [];
  });
  g.phase = "claim";
  g.claim = {
    tile: t,
    upgrade,
    choices,
    answers: choices.map((c) => (c.length ? null : "pass")),
  };
  settle(g);
}
// Validate every client decision before changing the table.
export function act(g, i, { action, tile, tiles, missing }) {
  requireMove(options(g, i).includes(action));
  const p = g.players[i];
  if (action === "exchange") {
    requireMove(
      Array.isArray(tiles) &&
        tiles.length === 3 &&
        tiles.every(
          (t) =>
            p.hand.includes(t) &&
            suit(t) === suit(tiles[0]) &&
            count(tiles, t) <= count(p.hand, t),
        ),
    );
    p.exchange = tiles;
    if (g.players.every((q) => q.exchange)) {
      for (const q of g.players) for (const t of q.exchange) remove(q.hand, t);
      g.players.forEach((q, j) => {
        q.hand.push(...g.players[(j + g.offset) % g.players.length].exchange);
        sorted(q.hand);
      });
      for (const q of g.players) q.exchange = null;
      g.phase = "missing";
    }
  } else if (action === "missing") {
    requireMove([0, 1, 2].includes(missing));
    p.missing = missing;
    if (g.players.every((q) => q.missing !== null)) draw(g, 0);
  } else if (g.phase === "claim") {
    g.claim.answers[i] = action;
    settle(g);
  } else if (action === "discard") {
    requireMove(p.hand.includes(tile) && (!p.wins.length || tile === g.drawn));
    remove(p.hand, tile);
    p.river.push(tile);
    offer(g, tile);
  } else if (action === "win") {
    const t = g.drawn;
    remove(p.hand, t);
    const n = value(p, t) * (g.afterKong ? 4 : 2);
    for (const q of g.players) if (q !== p) pay(q, p, n);
    p.wins.push(t);
    next(g);
  } else {
    requireMove(p.hand.includes(tile) && suit(tile) !== p.missing);
    if (count(p.hand, tile) === 4) {
      for (let j = 0; j < 4; j++) remove(p.hand, tile);
      p.melds.push({ tile, size: 4 });
      for (const q of g.players) if (q !== p) pay(q, p, 2);
      draw(g, i, true);
    } else {
      requireMove(p.melds.some((m) => m.tile === tile && m.size === 3));
      remove(p.hand, tile);
      offer(g, tile, true);
    }
  }
}
export function automatic(g, i) {
  const p = g.players[i],
    moves = options(g, i);
  if (!moves.length) return;
  if (moves.includes("exchange")) {
    const t = p.hand.find(
      (x) => p.hand.filter((y) => suit(x) === suit(y)).length >= 3,
    );
    act(g, i, {
      action: "exchange",
      tiles: p.hand.filter((x) => suit(x) === suit(t)).slice(0, 3),
    });
  } else if (moves.includes("missing"))
    act(g, i, {
      action: "missing",
      missing: [0, 1, 2].sort(
        (a, b) =>
          p.hand.filter((t) => suit(t) === a).length -
          p.hand.filter((t) => suit(t) === b).length,
      )[0],
    });
  else if (moves.includes("win")) act(g, i, { action: "win" });
  else if (moves.includes("pass")) act(g, i, { action: "pass" });
  else
    act(g, i, {
      action: "discard",
      tile: p.wins.length ? g.drawn : p.hand[randomInt(p.hand.length)],
    });
}
