import { randomInt, randomUUID } from "node:crypto";
import { isTile, sortTiles, suitOf, tileIndex, TILES, SUITS } from "./tiles";
import type {
  Action,
  ActionType,
  Game,
  GameEvent,
  LegalAction,
  PlayerState,
  Reaction,
  Tile,
} from "./types";

export class GameError extends Error {
  constructor(public code: string) {
    super(code);
  }
}
function requireRule(condition: unknown, code: string): asserts condition {
  if (!condition) throw new GameError(code);
}
function event(game: Game, entry: Omit<GameEvent, "id">) {
  game.events.push({ id: ++game.revision, ...entry });
}
function active(game: Game) {
  return game.players.filter((p) => !p.won);
}
function nextTurn(game: Game, from: number) {
  for (let step = 1; step <= game.players.length; step++) {
    const next = (from + step) % game.players.length;
    if (!game.players[next].won) return next;
  }
  return from;
}
function count(hand: Tile[], tile: Tile) {
  return hand.filter((t) => t === tile).length;
}
// Usernames are data, including names such as "constructor" and "__proto__".
// Define own properties so JSON-restored dictionaries behave the same way.
function setEntry<T>(record: Record<string, T>, name: string, value: T) {
  Object.defineProperty(record, name, {
    value,
    enumerable: true,
    configurable: true,
    writable: true,
  });
}
function remove(hand: Tile[], tile: Tile, n: number) {
  requireRule(count(hand, tile) >= n, "invalidTile");
  for (let i = 0; i < n; i++) hand.splice(hand.indexOf(tile), 1);
}

/** Try triplets and same-suit sequences. Backtracking handles ambiguous shapes. */
function groups(counts: number[], tripletsOnly = false): boolean {
  const first = counts.findIndex((n) => n > 0);
  if (first < 0) return true;
  if (counts[first] >= 3) {
    counts[first] -= 3;
    const ok = groups(counts, tripletsOnly);
    counts[first] += 3;
    if (ok) return true;
  }
  if (
    !tripletsOnly &&
    first % 9 <= 6 &&
    counts[first + 1] &&
    counts[first + 2]
  ) {
    counts[first]--;
    counts[first + 1]--;
    counts[first + 2]--;
    const ok = groups(counts, tripletsOnly);
    counts[first]++;
    counts[first + 1]++;
    counts[first + 2]++;
    if (ok) return true;
  }
  return false;
}
function standard(hand: Tile[], tripletsOnly = false) {
  const counts = Array<number>(27).fill(0);
  for (const tile of hand) counts[tileIndex(tile)]++;
  return counts.some((n, i) => {
    if (n < 2) return false;
    counts[i] -= 2;
    const ok = groups(counts, tripletsOnly);
    counts[i] += 2;
    return ok;
  });
}
function sevenPairs(hand: Tile[]) {
  return (
    hand.length === 14 && TILES.every((tile) => count(hand, tile) % 2 === 0)
  );
}
export function canWin(player: PlayerState, hand = player.hand): boolean {
  if (!player.missingSuit || hand.length !== 14 - player.melds.length * 3)
    return false;
  const all = [...hand, ...player.melds.map((m) => m.tile)];
  if (all.some((t) => suitOf(t) === player.missingSuit)) return false;
  return (player.melds.length === 0 && sevenPairs(hand)) || standard(hand);
}

/** A fixed three-fan-cap table; UI and agents receive the scoring breakdown. */
export function scoreHand(
  player: PlayerState,
  hand: Tile[],
  bonuses: string[] = [],
) {
  const all = [
    ...hand,
    ...player.melds.flatMap((m) =>
      Array<Tile>(m.type === "kong" ? 4 : 3).fill(m.tile),
    ),
  ];
  const patterns: string[] = [...bonuses];
  let fan = bonuses.length;
  if (new Set(all.map(suitOf)).size === 1) {
    fan += 2;
    patterns.push("fullFlush");
  }
  if (!player.melds.length && sevenPairs(hand)) {
    fan += 2;
    patterns.push("sevenPairs");
  } else if (standard(hand, true)) {
    fan++;
    patterns.push("allPongs");
  }
  if (player.melds.length === 4) {
    fan++;
    patterns.push("singleWait");
  }
  for (const tile of TILES)
    if (count(all, tile) === 4) {
      fan++;
      patterns.push("root");
    }
  return { fan: Math.min(3, fan), points: 2 ** Math.min(3, fan), patterns };
}

export function createGame(
  seats: (string | null)[],
  wallOverride?: Tile[],
): Game {
  const players: PlayerState[] = seats.flatMap((username, seat) =>
    username
      ? [
          {
            username,
            seat,
            hand: [] as Tile[],
            melds: [],
            missingSuit: null,
            won: false,
            score: 0,
            passedHu: false,
            lastDraw: null,
            afterKong: false,
          },
        ]
      : [],
  );
  requireRule(players.length >= 2 && players.length <= 4, "needPlayers");
  const wall = wallOverride
    ? [...wallOverride]
    : TILES.flatMap((t) => [t, t, t, t]);
  if (!wallOverride)
    for (let i = wall.length - 1; i > 0; i--) {
      const j = randomInt(i + 1);
      [wall[i], wall[j]] = [wall[j], wall[i]];
    }
  requireRule(wall.length >= players.length * 13 + 1, "invalidWall");
  for (let i = 0; i < 13; i++)
    for (const player of players) player.hand.push(wall.pop()!);
  for (const player of players) player.hand = sortTiles(player.hand);
  const game: Game = {
    id: randomUUID(),
    startedAt: new Date().toISOString(),
    endedAt: null,
    phase: "selecting",
    players,
    wall,
    turn: 0,
    discards: [],
    reaction: null,
    wins: [],
    events: [],
    revision: 0,
    payments: [],
    endReason: null,
  };
  event(game, { type: "started" });
  return game;
}
function transfer(game: Game, from: string, to: string, points: number) {
  game.players.find((p) => p.username === from)!.score -= points;
  game.players.find((p) => p.username === to)!.score += points;
}
function refundKongs(game: Game, username: string, latestOnly = false) {
  const payments = game.payments.filter(
    (p) => p.to === username && !p.refunded,
  );
  const latest = Math.max(...payments.map((p) => p.group));
  for (const payment of payments)
    if (!latestOnly || payment.group === latest) {
      transfer(game, payment.to, payment.from, payment.points);
      payment.refunded = true;
      event(game, {
        type: "refund",
        actor: payment.to,
        target: payment.from,
        points: payment.points,
      });
    }
}
function readyValue(player: PlayerState) {
  const held = [
    ...player.hand,
    ...player.melds.flatMap((m) =>
      Array<Tile>(m.type === "kong" ? 4 : 3).fill(m.tile),
    ),
  ];
  return Math.max(
    0,
    ...TILES.filter(
      (t) => count(held, t) < 4 && canWin(player, [...player.hand, t]),
    ).map((t) => scoreHand(player, [...player.hand, t]).points),
  );
}
function finish(game: Game, reason: "bloodBattle" | "wall") {
  if (reason === "wall") {
    const remaining = active(game);
    const values = new Map(remaining.map((p) => [p.username, readyValue(p)]));
    // End-of-wall table variant: missing-suit holders pay 8 to each clean hand.
    const pigs = remaining.filter((p) =>
      p.hand.some((t) => suitOf(t) === p.missingSuit),
    );
    const clean = remaining.filter((p) => !pigs.includes(p));
    for (const pig of pigs)
      for (const player of clean) {
        transfer(game, pig.username, player.username, 8);
        event(game, {
          type: "missingPenalty",
          actor: pig.username,
          target: player.username,
          points: 8,
        });
      }
    for (const player of remaining)
      if (!values.get(player.username)) refundKongs(game, player.username);
    for (const payer of clean.filter((p) => !values.get(p.username))) {
      for (const payee of clean.filter((p) => values.get(p.username))) {
        const points = values.get(payee.username)!;
        transfer(game, payer.username, payee.username, points);
        event(game, {
          type: "readyPayment",
          actor: payer.username,
          target: payee.username,
          points,
        });
      }
    }
  }
  game.phase = "finished";
  game.endReason = reason;
  game.endedAt = new Date().toISOString();
  game.reaction = null;
  event(game, { type: "finished" });
}
function draw(game: Game, turn: number, afterKong = false) {
  if (active(game).length <= 1) {
    finish(game, "bloodBattle");
    return;
  }
  if (!game.wall.length) {
    finish(game, "wall");
    return;
  }
  game.turn = turn;
  const player = game.players[turn];
  const tile = game.wall.pop()!;
  player.hand.push(tile);
  player.lastDraw = tile;
  player.passedHu = false;
  player.afterKong = afterKong;
  game.phase = "discard";
  game.reaction = null;
  // Tile identities are intentionally excluded from the public event stream.
  event(game, { type: "draw", actor: player.username });
}
function payKong(
  game: Game,
  player: PlayerState,
  concealed: boolean,
  from?: string,
) {
  const payers = from
    ? [game.players.find((p) => p.username === from)!]
    : active(game).filter((p) => p !== player);
  const points = concealed || from ? 2 : 1;
  const group = game.revision;
  for (const payer of payers) {
    transfer(game, payer.username, player.username, points);
    game.payments.push({
      to: player.username,
      from: payer.username,
      points,
      refunded: false,
      group,
    });
  }
}
function win(
  game: Game,
  player: PlayerState,
  tile: Tile,
  from?: string,
  robbing = false,
  afterKong = false,
) {
  const hand = from ? [...player.hand, tile] : player.hand;
  const bonuses = [
    robbing ? "robbingKong" : afterKong ? "afterKong" : "",
    !game.wall.length ? "lastTile" : "",
  ].filter(Boolean);
  const score = scoreHand(player, hand, bonuses);
  const payers = from
    ? [game.players.find((p) => p.username === from)!]
    : active(game).filter((p) => p !== player);
  const points = score.points + (from ? 0 : 1);
  for (const payer of payers)
    transfer(game, payer.username, player.username, points);
  player.won = true;
  if (from) player.hand.push(tile);
  game.wins.push({ username: player.username, from, tile, ...score, points });
  event(game, {
    type: from ? "hu" : "selfDraw",
    actor: player.username,
    tile,
    target: from,
    points,
  });
}

/** Only players with a legal claim are asked to reply. No decision timer is used. */
function openReaction(game: Game, reaction: Reaction) {
  for (const player of active(game)) {
    if (player.username === reaction.from) continue;
    const options: ActionType[] = [];
    if (!player.passedHu && canWin(player, [...player.hand, reaction.tile]))
      options.push("hu");
    const clean =
      !player.hand.some((t) => suitOf(t) === player.missingSuit) &&
      suitOf(reaction.tile) !== player.missingSuit;
    if (reaction.kind === "discard" && clean) {
      if (count(player.hand, reaction.tile) >= 2) options.push("pong");
      if (count(player.hand, reaction.tile) === 3 && game.wall.length)
        options.push("kong");
    }
    if (options.length)
      setEntry(reaction.eligible, player.username, [...options, "pass"]);
  }
  game.reaction = reaction;
  game.phase = "reaction";
  if (!Object.keys(reaction.eligible).length) resolveReaction(game);
}
function resolveReaction(game: Game) {
  const reaction = game.reaction!;
  const fromIndex = game.players.findIndex((p) => p.username === reaction.from);
  const winners = game.players.filter(
    (p) => reaction.replies[p.username] === "hu",
  );
  if (winners.length) {
    if (reaction.kind === "addedKong")
      remove(game.players[fromIndex].hand, reaction.tile, 1);
    else game.discards.at(-1)!.claimed = winners.map((p) => p.username);
    if (reaction.afterKong) refundKongs(game, reaction.from, true);
    for (const player of winners)
      win(
        game,
        player,
        reaction.tile,
        reaction.from,
        reaction.kind === "addedKong",
        reaction.afterKong,
      );
    draw(game, nextTurn(game, fromIndex));
    return;
  }
  if (reaction.kind === "addedKong") {
    const player = game.players[fromIndex];
    remove(player.hand, reaction.tile, 1);
    player.melds.find(
      (m) => m.type === "pong" && m.tile === reaction.tile,
    )!.type = "kong";
    payKong(game, player, false);
    event(game, { type: "kong", actor: player.username, tile: reaction.tile });
    draw(game, fromIndex, true);
    return;
  }
  // Claims of equal priority are resolved in seating order after the discarder.
  for (let step = 1; step < game.players.length; step++) {
    const index = (fromIndex + step) % game.players.length;
    const player = game.players[index];
    const reply = reaction.replies[player.username];
    if (reply !== "pong" && reply !== "kong") continue;
    remove(player.hand, reaction.tile, reply === "kong" ? 3 : 2);
    player.melds.push({
      type: reply,
      tile: reaction.tile,
      concealed: false,
      from: reaction.from,
    });
    player.lastDraw = null;
    player.afterKong = false;
    game.discards.at(-1)!.claimed = [player.username];
    game.reaction = null;
    game.turn = index;
    event(game, { type: reply, actor: player.username, tile: reaction.tile });
    if (reply === "kong") {
      payKong(game, player, false, reaction.from);
      draw(game, index, true);
    } else game.phase = "discard";
    return;
  }
  draw(game, nextTurn(game, fromIndex));
}

export function legalActions(game: Game, username: string): LegalAction[] {
  const player = game.players.find((p) => p.username === username);
  if (!player || player.won || game.phase === "finished") return [];
  if (game.phase === "selecting")
    return player.missingSuit ? [] : [{ type: "chooseSuit", suits: SUITS }];
  if (game.phase === "reaction") {
    const reaction = game.reaction!;
    return Object.hasOwn(reaction.replies, username)
      ? []
      : (Object.hasOwn(reaction.eligible, username)
          ? reaction.eligible[username]
          : []
        ).map((type) => ({ type }));
  }
  if (game.players[game.turn] !== player) return [];
  const missing = player.hand.filter((t) => suitOf(t) === player.missingSuit);
  const actions: LegalAction[] = [
    {
      type: "discard",
      tiles: [...new Set(missing.length ? missing : player.hand)],
    },
  ];
  if (player.lastDraw && canWin(player)) actions.push({ type: "hu" });
  if (!missing.length && game.wall.length) {
    const kongs = TILES.filter(
      (t) =>
        count(player.hand, t) === 4 ||
        (player.lastDraw === t &&
          player.melds.some((m) => m.type === "pong" && m.tile === t)),
    );
    if (kongs.length) actions.push({ type: "kong", tiles: kongs });
  }
  return actions;
}
export function act(game: Game, username: string, action: Action) {
  const legal = legalActions(game, username).find(
    (a) => a.type === action.type,
  );
  requireRule(legal, "illegalAction");
  if (legal.tiles)
    requireRule(
      isTile(action.tile) && legal.tiles.includes(action.tile),
      "invalidTile",
    );
  if (legal.suits)
    requireRule(
      action.suit && legal.suits.includes(action.suit),
      "invalidSuit",
    );
  const player = game.players.find((p) => p.username === username)!;
  if (action.type === "chooseSuit") {
    player.missingSuit = action.suit!;
    event(game, { type: "chooseSuit", actor: username });
    if (game.players.every((p) => p.missingSuit)) draw(game, 0);
    return;
  }
  if (game.phase === "reaction") {
    const reaction = game.reaction!;
    setEntry(reaction.replies, username, action.type);
    if (reaction.eligible[username].includes("hu") && action.type !== "hu")
      player.passedHu = true;
    event(game, { type: "responded", actor: username });
    if (
      Object.keys(reaction.eligible).every((name) =>
        Object.hasOwn(reaction.replies, name),
      )
    )
      resolveReaction(game);
    return;
  }
  if (action.type === "hu") {
    win(game, player, player.lastDraw!, undefined, false, player.afterKong);
    draw(game, nextTurn(game, game.turn));
    return;
  }
  if (action.type === "kong") {
    const tile = action.tile!;
    if (count(player.hand, tile) === 4) {
      remove(player.hand, tile, 4);
      player.melds.push({ type: "kong", tile, concealed: true });
      event(game, { type: "concealedKong", actor: username });
      payKong(game, player, true);
      draw(game, game.turn, true);
    } else
      openReaction(game, {
        kind: "addedKong",
        tile,
        from: username,
        eligible: {},
        replies: {},
        afterKong: false,
      });
    return;
  }
  const tile = action.tile!;
  remove(player.hand, tile, 1);
  player.lastDraw = null;
  game.discards.push({ tile, username, claimed: [] });
  event(game, { type: "discard", actor: username, tile });
  openReaction(game, {
    kind: "discard",
    tile,
    from: username,
    eligible: {},
    replies: {},
    afterKong: player.afterKong,
  });
  player.afterKong = false;
}
