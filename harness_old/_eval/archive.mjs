import assert from "node:assert/strict";
import { act, deal, VERSION } from "../game/lib/engine.js";
import { playerView } from "../game/lib/player-view.js";
import { roundRecord } from "../game/lib/round-record.js";

export const jsonCopy = (value) => JSON.parse(JSON.stringify(value));
const legacyVersion = "sichuan-blood-battle-2";

/** Keep only the parameters used for this decision, including tile multiplicity. */
export function moveOf(m, phase) {
  const move = { action: m.action };
  if (m.action === "exchange") move.tiles = [...m.tiles].sort((a, b) => a - b);
  if (m.action === "missing") move.missing = m.missing;
  if (m.action === "discard" || (m.action === "kong" && phase !== "claim"))
    move.tile = m.tile;
  return move;
}

export function validateArchive({ record, game }) {
  assert.ok(
    [VERSION, legacyVersion].includes(game.version),
    "Unsupported game rules",
  );
  assert.equal(record.version, game.version, "Game and record rules differ");
  assert.equal(game.phase, "finished", "A settled game is required");
  assert.ok(typeof game.id === "string" && game.id, "Missing game ID");
  assert.equal(game.players.length, 4, "Expected four seats");
  assert.equal(
    new Set(record.players).size,
    4,
    "Expected four distinct accounts",
  );
  assert.deepEqual(
    game.players.map((p) => p.name),
    record.players,
    "Seat mapping differs",
  );
  assert.ok(
    Array.isArray(record.scores) &&
      record.scores.length === 4 &&
      record.scores.every(
        (s) =>
          Number.isSafeInteger(s) && (game.version !== legacyVersion || s >= 0),
      ),
    "Invalid final scores",
  );
}

/** V3 transfers the same amount between seats. In v2 the payer's debit was
 * floored and could differ from the credit, including on a refund. */
export function scoreTable({ record, game }, candidateSeat) {
  const legacy = game.version === legacyVersion;
  const scores = new Map(record.players.map((n) => [n, 0]));
  let ledgerError = null;
  for (const line of record.ledger) {
    const { from, to } = line;
    const debit = legacy ? line.debit : line.amount;
    const credit = legacy ? line.credit : line.amount;
    if (
      !scores.has(from) ||
      !scores.has(to) ||
      from === to ||
      ![credit, debit].every((n) => Number.isSafeInteger(n) && n >= 0) ||
      (legacy && debit > scores.get(from)) ||
      (!legacy && ("debit" in line || "credit" in line))
    ) {
      ledgerError =
        "Invalid accounts, amounts or balance at payment " + line.id;
      break;
    }
    scores.set(from, scores.get(from) - debit);
    scores.set(to, scores.get(to) + credit);
  }
  const seats = game.players.map((p, seat) => {
    const payments = record.ledger.filter((l) => l.from === p.name);
    const deals = payments.filter(
      (l) => l.type === "win" && ["discard", "afterKong"].includes(l.reason),
    );
    const robbed = payments.filter(
      (l) => l.type === "win" && l.reason === "rob",
    );
    const kongs = record.ledger.filter(
      (l) => l.type === "kong" && l.to === p.name,
    );
    const completed = (reason) =>
      new Set(kongs.filter((l) => l.reason === reason).map((l) => l.event))
        .size;
    return {
      seat,
      account: p.name,
      candidate: seat === candidateSeat,
      score: record.scores[seat],
      ledgerScore: ledgerError ? null : scores.get(p.name),
      firstPlace: record.scores[seat] === Math.max(...record.scores),
      wins: Number(Boolean(p.win)),
      winType: p.win?.event ?? null,
      pungs: p.melds.filter((m) => m.size === 3).length + completed("added"),
      exposedKongs: completed("exposed"),
      concealedKongs: completed("concealed"),
      addedKongs: completed("added"),
      dealIns: new Set(deals.map((l) => l.event)).size,
      dealInPayments: deals.length,
      robbedKongs: new Set(robbed.map((l) => l.event)).size,
      robPayments: robbed.length,
    };
  });
  return {
    seats,
    ledgerVerified:
      !ledgerError && seats.every((s) => s.score === s.ledgerScore),
    ledgerError:
      ledgerError ??
      (seats.some((s) => s.score !== s.ledgerScore)
        ? "Final scores differ from ledger balances"
        : null),
  };
}

/** Strip trial identity while retaining the same visible game information as the server. */
export function blindView(game, seat) {
  const { key, deadline, ...view } = jsonCopy(playerView(game, seat));
  const names = view.players.map((p) => p.name);
  for (const p of view.players) delete p.name;
  for (const line of view.ledger) {
    line.from = names.indexOf(line.from);
    line.to = names.indexOf(line.to);
  }
  return view;
}

/** Check proposals against the visible menu and the tile parameters the engine accepts. */
export function legalProposal(move, view, seat) {
  if (!move || !view.options.includes(move.action)) return false;
  const player = view.players[seat],
    hand = player.hand;
  switch (move.action) {
    case "discard":
      return view.legalDiscards.includes(move.tile);
    case "missing":
      return [0, 1, 2].includes(move.missing);
    case "exchange": {
      if (!Array.isArray(move.tiles) || move.tiles.length !== 3) return false;
      const available = hand.slice();
      return move.tiles.every((tile) => {
        const i = available.indexOf(tile);
        if (i < 0 || Math.floor(tile / 9) !== Math.floor(move.tiles[0] / 9))
          return false;
        available.splice(i, 1);
        return true;
      });
    }
    case "kong":
      return (
        view.phase === "claim" ||
        (hand.includes(move.tile) &&
          Math.floor(move.tile / 9) !== player.missing &&
          (hand.filter((t) => t === move.tile).length === 4 ||
            player.melds.some((m) => m.size === 3 && m.tile === move.tile)))
      );
    default:
      return true;
  }
}

export function forced(view, seat) {
  if (view.options.length !== 1) return false;
  if (view.options[0] === "discard")
    return new Set(view.legalDiscards).size === 1;
  if (view.options[0] === "missing") return false;
  if (view.options[0] !== "exchange") return true;
  const hand = view.players[seat].hand;
  const triples = new Set();
  for (let i = 0; i < hand.length; i++)
    for (let j = i + 1; j < hand.length; j++)
      for (let k = j + 1; k < hand.length; k++)
        if (Math.floor(hand[i] / 9) === Math.floor(hand[k] / 9)) {
          triples.add([hand[i], hand[j], hand[k]].join(","));
          if (triples.size > 1) return false;
        }
  return triples.size === 1;
}

/** Derive referenceable events from changes a seated observer could see. */
export function publicEvents(before, after) {
  if (before.redeals !== after.redeals)
    return [{ type: "redeal", number: after.redeals }];
  const events = [];
  if (after.claimKind === "addedKong" && before.claimKind !== "addedKong")
    events.push({ type: "offeredKong", seat: after.turn, tile: after.claim });
  after.players.forEach((p, seat) => {
    const prev = before.players[seat];
    for (const tile of p.river.slice(prev.river.length))
      events.push({ type: "discard", seat, tile });
    if (p.missing !== null && p.missing !== prev.missing)
      events.push({ type: "missing", seat, suit: p.missing });
    p.melds.forEach((m, i) => {
      if (!prev.melds[i] || m.size !== prev.melds[i].size)
        events.push({ type: m.size === 3 ? "pung" : "kong", seat, ...m });
    });
    if (p.win && !prev.win)
      events.push({ type: "win", seat, event: p.win.event, tile: p.win.tile });
  });
  return events;
}

/** No review inputs escape until all decisions, openings and the settlement match. */
function replayVerified(archive, seat, frames) {
  const { record, game: saved } = archive;
  validateArchive(archive);
  if (saved.version === legacyVersion)
    throw Error(
      "Legacy v2 supports ledger scoring only; v3 cannot replay this archive",
    );
  const g = deal(record.players, saved.dealer, (i) => {
    assert.ok(saved.openings[i], "Missing redeal wall " + i);
    return saved.openings[i].wall;
  });
  g.id = saved.id;
  const decisions = [],
    history = [];
  let before = blindView(g, seat);
  for (const [index, d] of saved.decisions.entries()) {
    // A stateful shadow policy observes opponent turns as well as its own.
    // Key changes are public; replace the game UUID with an anonymous prefix.
    frames?.push({
      decisionIndex: d.seat === seat ? index + 1 : null,
      view: { ...before, key: "replay/" + g.step },
    });
    if (d.seat === seat) {
      decisions.push({
        index: index + 1,
        key: d.key,
        move: moveOf(d, g.phase),
        serverOrigin: d.origin ?? null,
        serverAttemptId: d.attemptId ?? null,
        legal: true,
        forced: forced(before, seat),
        situation: { seat, view: before, events: history.slice() },
      });
    }
    try {
      act(g, d.seat, d);
    } catch (err) {
      throw new Error(
        "Replay failed at decision " + (index + 1) + ": " + err.message,
      );
    }
    const after = blindView(g, seat);
    for (const event of publicEvents(before, after))
      history.push({ id: "e" + (history.length + 1), ...event });
    before = after;
  }
  for (const field of ["phase", "end", "step", "wall", "players", "ledger"]) {
    assert.deepEqual(
      jsonCopy(g[field] ?? null),
      jsonCopy(saved[field] ?? null),
      "Replay mismatch in " + field,
    );
  }
  assert.deepEqual(
    g.openings.map((o) => o.reason),
    saved.openings.map((o) => o.reason),
    "Opening history differs",
  );
  const expected = jsonCopy(
    roundRecord(g, record.id, record.start, record.end),
  );
  for (const field of Object.keys(expected))
    assert.deepEqual(
      expected[field],
      jsonCopy(record[field] ?? null),
      "Settlement mismatch in " + field,
    );
  return decisions;
}

export function replay(archive, seat) {
  return replayVerified(archive, seat);
}

/** Chronological pre-action seat views and separate answers for blind comparison. */
export function replaySeatTimeline(archive, seat) {
  const frames = [];
  const decisions = replayVerified(archive, seat, frames);
  return { frames, decisions };
}
