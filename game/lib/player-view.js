import { key, options, view } from "./engine.js";

/** The arena's seat-scoped view, also used for offline replay. */
export function playerView(g, i, deadline) {
  return {
    phase: g.phase,
    turn: g.turn,
    remaining: g.wall.length,
    deadline,
    drawn: g.phase === "discard" && i === g.turn ? g.drawn : null,
    claim: g.claim?.tile,
    claimKind: g.claim ? (g.claim.upgrade ? "addedKong" : "discard") : null,
    version: g.version,
    key: key(g),
    dealer: g.dealer,
    redeals: g.openings ? g.openings.length - 1 : 0,
    ledger: g.ledger,
    sent: g.players[i]?.exchange,
    received: g.players[i]?.received,
    legalDiscards:
      g.turn === i && g.phase === "discard" ? g.players[i].hand : [],
    options: options(g, i),
    players: g.players.map((_, j) => view(g, i, j)),
  };
}
