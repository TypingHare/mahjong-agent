// Drive the server's real rules engine from another program, without the web
// server, accounts or the network. The tests use it to play whole hands
// against `game/lib/engine.js`.
//
// Usage: node engine_bridge.mjs <path to game/lib/engine.js>
// Python starts it through `EngineBridge` in local_engine.py.
//
// Protocol: one JSON object on each line of standard input, one JSON reply on
// each line of standard output.
//
//   {"cmd": "deal", "names": ["A", "B", "C", "D"], "dealer": 0}
//   {"cmd": "deal", "names": [...], "dealer": 0, "seed": 42}   // a repeatable wall
//   {"cmd": "act", "seat": 1, "message": {"action": "discard", "key": "...", "tile": 12}}
//   {"cmd": "probe", "seat": 1, "message": {...}}   // try on a copy; the game does not change
//
// With "seed" (a whole number), the engine's shuffle draws from a seeded
// random source, so the same seed and dealer always give the same wall and the
// same hands. The evaluation uses this to play one wall from every seat
// (docs/evaluation.zh.md, section 3.2). The engine itself is not changed: it
// imports `randomInt` from `node:crypto`, and this script swaps that function.
// A redeal inside the hand (all four exchange the same suit) draws its new
// wall from the same seeded source.
//
// Every reply has:
//   ok        true if the engine accepted the action
//   error     the engine's error text when it did not
//   finished  true when the hand is over
//   messages  the `state` frame each player would receive (deal and act only)
//   truth     the hidden state, for checking the harness (deal and act only)
//
// The `view` and `record` functions below are copies of the matching parts of
// `snapshot()` and `archive()` in game/server.js (team repository, commit
// 9340dfa). The server does not export them. Update the copies when they change.
import crypto from "node:crypto";
import { syncBuiltinESMExports } from "node:module";
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const battle = await import(pathToFileURL(process.argv[2]).href);
let g = null;
let started = 0;

// Node's own `randomInt`, put back for a deal without a seed.
const realRandomInt = crypto.randomInt;

// Return a stand-in for `randomInt(max)` that always gives the same sequence
// for the same seed. The generator is mulberry32, a small well-known one; it
// is good enough to shuffle a wall and is not used for anything secret.
function seededRandomInt(seed) {
  let state = seed >>> 0;
  return (max) => {
    if (!Number.isInteger(max) || max <= 0)
      throw Error("seeded randomInt takes one whole number above 0");
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return Math.floor((((t ^ (t >>> 14)) >>> 0) / 4294967296) * max);
  };
}

// Choose the random source the engine uses from now on. `seed` is a whole
// number, or null/undefined for Node's real random numbers.
// `syncBuiltinESMExports` makes the engine's `import { randomInt }` see the
// swapped function.
function setRandomSource(seed) {
  crypto.randomInt = seed == null ? realRandomInt : seededRandomInt(seed);
  syncBuiltinESMExports();
}

// Copy of the `game` object in snapshot(), for player index i.
function view(g, i) {
  return {
    phase: g.phase,
    turn: g.turn,
    remaining: g.wall.length,
    deadline: started + 60000,
    drawn: g.phase === "discard" && i === g.turn ? g.drawn : null,
    claim: g.claim?.tile,
    claimKind: g.claim ? (g.claim.upgrade ? "addedKong" : "discard") : null,
    version: g.version,
    key: battle.key(g),
    dealer: g.dealer,
    redeals: g.openings ? g.openings.length - 1 : 0,
    ledger: g.ledger,
    sent: g.players[i]?.exchange,
    received: g.players[i]?.received,
    legalDiscards:
      g.turn === i && g.phase === "discard" ? g.players[i].hand : [],
    options: battle.options(g, i),
    players: g.players.map((p, j) => ({
      name: p.name,
      score: p.score,
      wins: p.wins,
      river: p.river,
      win: p.win,
      melds: p.melds.map((m) =>
        m.concealed && i !== j && !p.win ? { size: 4, concealed: true } : m,
      ),
      missing: g.phase === "missing" && i !== j ? null : p.missing,
      hand: i === j ? p.hand : undefined,
      count: p.hand.length,
    })),
  };
}

// Copy of the record built in archive().
function record(g) {
  const best = Math.max(...g.players.map((p) => p.score));
  return {
    id: 1,
    version: g.version,
    endReason: g.end,
    ledger: g.ledger,
    openings: g.openings?.length,
    results: g.players.map((p) => ({
      name: p.name,
      win: p.win,
      status: p.status,
      waits: p.waits,
      hand: g.end === "wall" ? p.hand : undefined,
      melds: g.end === "wall" ? p.melds : undefined,
    })),
    start: started,
    end: started + 1,
    players: g.players.map((p) => p.name),
    winners: g.players.filter((p) => p.score === best).map((p) => p.name),
    scores: g.players.map((p) => p.score),
  };
}

// The hidden state. Only the tests read this; the harness never sees it.
function truth(g) {
  return {
    phase: g.phase,
    end: g.end ?? null,
    wall: g.wall,
    hands: g.players.map((p) => p.hand),
    melds: g.players.map((p) => p.melds),
    won: g.players.map((p) => !!p.win),
    scores: g.players.map((p) => p.score),
  };
}

function reply(extra) {
  const finished = g.phase === "finished";
  return {
    ...extra,
    finished,
    truth: truth(g),
    messages: g.players.map((p, i) => ({
      type: "state",
      name: p.name,
      room: {
        game: finished ? null : view(g, i),
        last: finished ? record(g) : null,
      },
    })),
  };
}

for await (const line of createInterface({ input: process.stdin })) {
  if (!line.trim()) continue;
  const m = JSON.parse(line);
  let out;
  try {
    if (m.cmd === "deal") {
      started = Date.now();
      setRandomSource(m.seed);
      g = battle.deal(m.names, m.dealer ?? 0);
      out = reply({ ok: true });
    } else if (m.cmd === "act") {
      try {
        battle.act(g, m.seat, m.message);
        out = reply({ ok: true });
      } catch (e) {
        out = reply({ ok: false, error: e.message });
      }
    } else if (m.cmd === "probe") {
      try {
        battle.act(structuredClone(g), m.seat, m.message);
        out = { ok: true };
      } catch (e) {
        out = { ok: false, error: e.message };
      }
    } else {
      out = { ok: false, error: "unknown command" };
    }
  } catch (e) {
    out = { ok: false, error: String(e) };
  }
  process.stdout.write(JSON.stringify(out) + "\n");
}
