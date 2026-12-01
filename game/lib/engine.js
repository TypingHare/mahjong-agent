import { randomInt, randomUUID } from "node:crypto";
import { tiles, suit, count, evaluate } from "./scoring.js";
export { suit };
export const VERSION = "sichuan-blood-battle-3";
const sort = (h) => h.sort((a, b) => a - b);
function check(ok) {
  if (!ok) throw Error("invalidMove");
}
function remove(h, t) {
  check(h.includes(t));
  h.splice(h.indexOf(t), 1);
}
const active = (g) => g.players.filter((p) => !p.win);
function shuffledWall() {
  const wall = tiles.flatMap((t) => Array(4).fill(t));
  for (let i = 107; i > 0; i--) {
    const j = randomInt(i + 1);
    [wall[i], wall[j]] = [wall[j], wall[i]];
  }
  return wall;
}
// A local replay or experiment may supply a private wall for each opening.
// Keeping the provider outside the game makes it impossible to serialize it.
const wallProviders = new WeakMap();
function opening(g) {
  const provider = wallProviders.get(g);
  const wall = provider ? [...provider(g.openings.length)] : shuffledWall();
  if (provider) {
    check(
      wall.length === 108 && tiles.every((tile) => count(wall, tile) === 4),
    );
  }
  g.openings.push({ wall: wall.slice(), time: Date.now() });
  g.wall = wall;
  g.phase = "exchange";
  g.turn = g.dealer;
  g.players.forEach((p, i) =>
    Object.assign(p, {
      hand: sort(wall.splice(0, 13 + Number(i === g.dealer))),
      river: [],
      melds: [],
      wins: [],
      exchange: null,
      missing: null,
      draws: 0,
      score: 0,
    }),
  );
}
export function deal(names, dealer = 0, wallForOpening) {
  check(
    names.length >= 2 &&
      names.length <= 4 &&
      new Set(names).size === names.length &&
      Number.isInteger(dealer) &&
      dealer >= 0 &&
      dealer < names.length,
  );
  const g = {
    version: VERSION,
    id: randomUUID(),
    step: 0,
    dealer,
    openings: [],
    ledger: [],
    decisions: [],
    players: names.map((name) => ({ name })),
    drawn: null,
    interrupted: false,
  };
  if (wallForOpening) wallProviders.set(g, wallForOpening);
  opening(g);
  return g;
}
// The decision key changes on a new opportunity, but remains valid while other
// seats independently submit their exchange, missing suit or claim.
export function key(g) {
  return g.id + "/" + g.step;
}
// A bounded public cue stream contains no tile faces or private decisions.
function cue(game, kind) {
  game.cues ??= [];
  game.cues.push({ sequence: (game.cues.at(-1)?.sequence ?? 0) + 1, kind });
  if (game.cues.length > 24) game.cues.shift();
}
// Move points from one player to another and record the transfer. The payer
// loses exactly what the receiver gains, so a score can go below zero and the
// scores of the table always add up to zero (see RULES.zh.md, "初始分数").
// A refund passes the ledger ID of the kong payment it returns as `refundOf`.
function pay(g, type, from, to, amount, reason, refundOf) {
  const id = g.ledger.length + 1;
  g.ledger.push({
    id,
    event: g.decisions.length,
    type,
    from: from.name,
    to: to.name,
    amount,
    reason,
    refundOf,
  });
  from.score -= amount;
  to.score += amount;
}
// Freeze readiness before transferring funds. Refunds reference original kong
// payments and can therefore credit a player who has already left play.
function finish(g, end) {
  g.phase = "finished";
  g.end = end;
  g.claim = null;
  g.drawn = null;
  if (end !== "wall") return;
  for (const p of g.players) {
    if (p.win) {
      p.status = "won";
      continue;
    }
    if (p.hand.some((t) => suit(t) === p.missing)) {
      p.status = "pig";
      continue;
    }
    p.waits = tiles.flatMap((tile) => {
      const result = evaluate(p, [...p.hand, tile]);
      return result ? [{ tile, ...result }] : [];
    });
    p.status = p.waits.length ? "ready" : "unready";
  }
  const byName = (n) => g.players.find((p) => p.name === n);
  for (const line of g.ledger.slice()) {
    const receiver = byName(line.to);
    if (line.type === "kong" && ["pig", "unready"].includes(receiver.status))
      pay(
        g,
        "refund",
        receiver,
        byName(line.from),
        line.amount,
        line.reason,
        line.id,
      );
  }
  for (const p of active(g).filter((p) => p.status === "pig"))
    for (const q of active(g).filter((q) => q.status !== "pig"))
      pay(g, "pig", p, q, 16, "missingSuit");
  for (const p of active(g).filter((p) => p.status === "unready"))
    for (const q of active(g).filter((q) => q.status === "ready"))
      pay(
        g,
        "ready",
        p,
        q,
        Math.max(...q.waits.map((w) => w.amount)),
        "bestWait",
      );
}
function draw(g, i, replacement = false) {
  g.turn = i;
  g.claim = null;
  g.phase = "discard";
  g.source = replacement ? "replacement" : "draw";
  g.drawn = replacement ? g.wall.pop() : g.wall.shift();
  const p = g.players[i];
  p.hand.push(g.drawn);
  sort(p.hand);
  p.draws++;
  cue(g, "draw");
}
function next(g) {
  if (active(g).length <= 1)
    return finish(g, g.players.length === 4 ? "threeWins" : "lastPlayer");
  if (!g.wall.length) return finish(g, "wall");
  let i = g.turn;
  do {
    i = (i + 1) % g.players.length;
  } while (g.players[i].win);
  draw(g, i);
}
function kongs(p) {
  return p.hand.filter(
    (t) =>
      suit(t) !== p.missing &&
      (count(p.hand, t) === 4 ||
        p.melds.some((m) => m.tile === t && m.size === 3)),
  );
}
function selfEvent(g, p) {
  if (g.source === "dealer") return "heaven";
  if (g.source === "replacement") return "replacement";
  return !g.interrupted && g.turn !== g.dealer && p.draws === 1
    ? "earth"
    : "self";
}
// What the other players may know about a win while the hand is still being
// played: the kind of win, the winning tile, who discarded it and how much each
// payer paid. The winner's tiles and scoring pattern stay private until the
// hand ends. The archived record then shows everything.
function publicWin(win) {
  if (!win) return win;
  const { event, tile, source, eventId, amount } = win;
  return { event, tile, source, eventId, amount };
}
// The row of player `j` as viewer `i` may see it. `i` is -1 for a spectator.
// Private while the hand is played: other players' hands and missing-suit
// choices that are not locked yet, the face of their concealed kongs, and the
// tiles and pattern of a winner.
export function view(g, i, j) {
  const p = g.players[j],
    own = i === j;
  return {
    name: p.name,
    score: p.score,
    wins: p.wins,
    river: p.river,
    win: own ? p.win : publicWin(p.win),
    melds: p.melds.map((m) =>
      m.concealed && !own ? { size: 4, concealed: true } : m,
    ),
    missing: g.phase === "missing" && !own ? null : p.missing,
    hand: own ? p.hand : undefined,
    count: p.hand.length,
  };
}
export function options(g, i) {
  const p = g.players[i];
  if (!p || p.win) return [];
  if (g.phase === "exchange") return p.exchange ? [] : ["exchange"];
  if (g.phase === "missing") return p.missing === null ? ["missing"] : [];
  if (g.phase === "claim")
    return g.claim.answers[i] === null ? g.claim.choices[i] : [];
  if (g.phase !== "discard" || i !== g.turn) return [];
  const result = ["discard"];
  if (g.source !== "pung") {
    if (evaluate(p, p.hand, selfEvent(g, p))) result.push("win");
    if (g.wall.length && kongs(p).length) result.push("kong");
  }
  return result;
}
function win(g, p, hand, event, payers, tile) {
  const result = evaluate(p, hand, event);
  p.win = {
    ...result,
    hand: sort([...hand]),
    melds: p.melds.map((m) => ({ ...m })),
    tile,
    source: g.turn,
    eventId: g.decisions.length,
  };
  p.wins = tile == null ? [] : [tile];
  g.interrupted = true;
  cue(g, "win");
  for (const q of payers) pay(g, "win", q, p, result.amount, event);
}
// Resolve the entire response window against one shared physical source tile.
function settle(g) {
  const c = g.claim;
  if (c.answers.includes(null)) return;
  const source = g.players[g.turn],
    winners = g.players.filter((_, i) => c.answers[i] === "win");
  if (winners.length) {
    for (const p of winners)
      win(
        g,
        p,
        [...p.hand, c.tile],
        c.upgrade
          ? "rob"
          : g.source === "replacement"
            ? "afterKong"
            : "discard",
        [source],
        c.tile,
      );
    next(g);
    return;
  }
  if (c.upgrade) {
    source.melds.find((m) => m.tile === c.tile).size = 4;
    cue(g, "kong");
    for (const p of active(g))
      if (p !== source) pay(g, "kong", p, source, 1, "added");
    draw(g, g.turn, true);
    return;
  }
  for (const action of ["kong", "pung"]) {
    const i = c.answers.indexOf(action);
    if (i < 0) continue;
    const p = g.players[i],
      size = action === "kong" ? 4 : 3;
    for (let j = 1; j < size; j++) remove(p.hand, c.tile);
    p.melds.push({ size, tile: c.tile, from: g.turn });
    cue(g, action);
    source.river.pop();
    g.turn = i;
    g.interrupted = true;
    if (size === 4) {
      pay(g, "kong", source, p, 2, "exposed");
      draw(g, i, true);
    } else {
      g.claim = null;
      g.drawn = null;
      g.source = "pung";
      g.phase = "discard";
    }
    return;
  }
  next(g);
}
function offer(g, tile, upgrade = false) {
  const choices = g.players.map((p, i) => {
    if (p.win || i === g.turn) return [];
    const moves = [];
    if (evaluate(p, [...p.hand, tile])) moves.push("win");
    if (
      !upgrade &&
      g.wall.length &&
      suit(tile) !== p.missing &&
      count(p.hand, tile) >= 2
    ) {
      moves.push("pung");
      if (count(p.hand, tile) === 3) moves.push("kong");
    }
    return moves.length ? [...moves, "pass"] : [];
  });
  g.phase = "claim";
  g.claim = {
    tile,
    upgrade,
    choices,
    answers: choices.map((c) => (c.length ? null : "pass")),
  };
  settle(g);
}
export function act(g, i, m) {
  const { action, tile, tiles: send, missing } = m;
  check(m.key === key(g) && options(g, i).includes(action));
  const p = g.players[i],
    phase = g.phase;
  if (action === "exchange")
    check(
      Array.isArray(send) &&
        send.length === 3 &&
        send.every(
          (t) =>
            p.hand.includes(t) &&
            suit(t) === suit(send[0]) &&
            count(send, t) <= count(p.hand, t),
        ),
    );
  if (action === "missing") check([0, 1, 2].includes(missing));
  if (action === "discard") check(p.hand.includes(tile));
  if (action === "kong" && phase === "discard") check(kongs(p).includes(tile));
  g.decisions.push({ seat: i, action, tile, tiles: send, missing, key: m.key });
  if (action === "exchange") {
    p.exchange = send.slice();
    if (!g.players.every((q) => q.exchange)) return;
    // The same-suit redeal is specific to four-player exchanges.
    const size = g.players.length;
    if (
      size === 4 &&
      g.players.every((q) => suit(q.exchange[0]) === suit(send[0]))
    ) {
      g.openings.at(-1).reason = "sameExchangeSuit";
      opening(g);
    } else {
      for (const q of g.players) for (const t of q.exchange) remove(q.hand, t);
      g.players.forEach((q, j) => {
        q.received = g.players[(j + size - 1) % size].exchange;
        q.hand.push(...q.received);
        sort(q.hand);
      });
      g.phase = "missing";
    }
  } else if (action === "missing") {
    p.missing = missing;
    if (!g.players.every((q) => q.missing !== null)) return;
    g.phase = "discard";
    g.source = "dealer";
  } else if (phase === "claim") {
    g.claim.answers[i] = action;
    if (g.claim.answers.includes(null)) return;
    settle(g);
  } else if (action === "discard") {
    remove(p.hand, tile);
    p.river.push(tile);
    cue(g, "discard");
    offer(g, tile);
  } else if (action === "win") {
    win(
      g,
      p,
      p.hand,
      selfEvent(g, p),
      active(g).filter((q) => q !== p),
      g.drawn,
    );
    next(g);
  } else if (count(p.hand, tile) === 4) {
    g.interrupted = true;
    for (let j = 0; j < 4; j++) remove(p.hand, tile);
    p.melds.push({ tile, size: 4, concealed: true });
    cue(g, "kong");
    for (const q of active(g))
      if (q !== p) pay(g, "kong", q, p, 2, "concealed");
    draw(g, i, true);
  } else {
    g.interrupted = true;
    remove(p.hand, tile);
    offer(g, tile, true);
  }
  g.step++;
}
export function automatic(g, i) {
  const p = g.players[i],
    moves = options(g, i);
  if (!moves.length) return;
  const m = { key: key(g), action: moves[0] };
  if (moves.includes("exchange")) {
    const suits = [0, 1, 2].filter(
      (s) => p.hand.filter((t) => suit(t) === s).length >= 3,
    );
    const s = suits[randomInt(suits.length)];
    m.tiles = p.hand.filter((t) => suit(t) === s).slice(0, 3);
  } else if (moves.includes("missing"))
    m.missing = [0, 1, 2].sort(
      (a, b) =>
        p.hand.filter((t) => suit(t) === a).length -
        p.hand.filter((t) => suit(t) === b).length,
    )[0];
  else if (moves.includes("pass")) m.action = "pass";
  else {
    m.action = "discard";
    const missingTiles = p.hand.filter((tile) => suit(tile) === p.missing);
    const legal = missingTiles.length ? missingTiles : p.hand;
    m.tile = legal[randomInt(legal.length)];
  }
  act(g, i, m);
  g.decisions.at(-1).origin = "timeout";
}
