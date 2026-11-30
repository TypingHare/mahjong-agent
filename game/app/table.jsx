// Each seat uses the same local coordinates. Rotating its zone makes the
// discard faces and right-hand meld area follow the seated player's view.
export function GameTable({
  room,
  game,
  perspective,
  selectedFaces,
  rack,
  tile,
  tr,
}) {
  const origin = room.seats.indexOf(game.players[perspective].name);
  const positions = ["south", "west", "north", "east"];
  const position = (name) =>
    positions[(room.seats.indexOf(name) - origin + 4) % 4];
  return (
    <div className="table-scene">
      <div
        className="game-board"
        role="group"
        aria-label={tr("Mahjong table", "麻将桌")}
      >
        <div
          className="table-medallion"
          data-turn={position(game.players[game.turn].name)}
          aria-hidden="true"
        />
        {game.players.map((player, index) => {
          const visibleHand = player.hand ?? player.win?.hand;
          // Another winner's tiles stay face down until the hand ends. Only
          // the winning tile is shown. A self-drawn one is part of the hand.
          const hiddenWin = !visibleHand && player.win;
          const selfDrawn =
            hiddenWin &&
            !["discard", "afterKong", "rob"].includes(player.win.event);
          const backs = player.count - (selfDrawn ? 1 : 0);
          return (
            <div
              className={"table-zone " + position(player.name)}
              key={player.name}
            >
              <div
                className="table-river"
                role="group"
                aria-label={tr("Discards of ", "牌河 · ") + player.name}
              >
                {player.river.map((face, i) =>
                  tile(face, i, {
                    match: selectedFaces.has(face),
                    offered:
                      game.phase === "claim" &&
                      game.claimKind === "discard" &&
                      game.turn === index &&
                      i === player.river.length - 1,
                  }),
                )}
              </div>
              <div
                className={"table-hand" + (player.hand ? " rack" : "")}
                role="group"
                aria-label={
                  player.hand
                    ? tr("Your hand", "你的手牌")
                    : tr("Hand of ", "手牌 · ") + player.name
                }
              >
                {player.hand
                  ? rack
                  : visibleHand
                    ? visibleHand.map((face, i) => tile(face, i))
                    : Array.from({ length: backs }, (_, i) => (
                        <span
                          key={i}
                          className="table-back"
                          aria-label={tr("Face-down tile", "盖牌")}
                          role="img"
                        />
                      ))}
                {hiddenWin &&
                  player.win.tile != null &&
                  tile(player.win.tile, "win")}
              </div>
              <div
                className="table-melds"
                role="group"
                aria-label={tr("Melds of ", "副露 · ") + player.name}
              >
                {player.melds.map((meld, i) => (
                  <div
                    key={i}
                    className="table-meld"
                    role="group"
                    aria-label={
                      meld.size === 3 ? tr("Pung", "碰") : tr("Kong", "杠")
                    }
                  >
                    {Array.from({ length: meld.size }, (_, j) =>
                      meld.tile == null ? (
                        <span
                          key={j}
                          className="table-back"
                          aria-label={tr("Face-down tile", "盖牌")}
                          role="img"
                        />
                      ) : (
                        tile(meld.tile, j)
                      ),
                    )}
                  </div>
                ))}
              </div>
            </div>
          );
        })}
        {game.phase === "claim" && game.claimKind === "addedKong" && (
          <div className="kong-offer">{tile(game.claim, "claim")}</div>
        )}
      </div>
    </div>
  );
}
