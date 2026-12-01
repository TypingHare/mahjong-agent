/** The settlement summary stored alongside the complete game. */
export function roundRecord(g, roomId, start, end) {
  const best = Math.max(...g.players.map((p) => p.score));
  return {
    id: roomId,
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
    start,
    end,
    players: g.players.map((p) => p.name),
    winners: g.players.filter((p) => p.score === best).map((p) => p.name),
    scores: g.players.map((p) => p.score),
  };
}
