import { useState } from "react";
import { Avatar } from "./avatar";
import { TableEffects } from "./table-effects";
import { TableSocial, TOSSES } from "./table-social";

// Where each player sits on the screen, counted from the viewer's own seat.
// Play runs counter-clockwise, so the next player sits on the right.
const POSITIONS = ["south", "east", "north", "west"];

/**
 * Each player's points of this round as the ledger records them: every payment
 * counts in full for both sides, so the four numbers add up to zero.
 */
export function ledgerNet(ledger, names) {
  const net = Object.fromEntries(names.map((name) => [name, 0]));
  for (const line of ledger ?? []) {
    if (line.from in net) net[line.from] -= line.amount;
    if (line.to in net) net[line.to] += line.amount;
  }
  return net;
}

/**
 * The table, seen from above. The four discard areas surround the turn dial in
 * the middle, every tile is upright, and each player has a name plate on the
 * table with the missing suit and the player's total points in this room.
 *
 * `rack` is the viewer's own hand, already built as tile buttons. `actions` is
 * the row of action buttons, shown next to the viewer's name plate. `events`
 * come from `useTable()` and drive the effects on top of the table.
 *
 * `talk` is the room's recent table talk, shown as bubbles on the table (the
 * chat panel beside the table is `ChatPanel`). A seated viewer gets
 * `onToss(name, item)`: a small menu of things to toss when they press another
 * player's portrait.
 */
export function GameTable({
  room,
  game,
  perspective,
  selectedFaces,
  rack,
  actions,
  status,
  events,
  talk,
  onToss,
  suits,
  tile,
  tr,
}) {
  // The player whose toss menu is open, if any.
  const [target, setTarget] = useState(null);
  const origin = room.seats.indexOf(game.players[perspective].name);
  const position = (name) =>
    POSITIONS[(room.seats.indexOf(name) - origin + 4) % 4];
  const net = ledgerNet(
    game.ledger,
    game.players.map((p) => p.name),
  );
  // A plate shows the player's total in this room: the finished rounds plus
  // the round on the table. When the round has just ended, `room.totals`
  // already holds it while the table still shows it, so it is taken out again.
  const ended = room.game ? null : room.last;
  const earlier = (name) =>
    (room.totals?.[name] ?? 0) -
    (ended?.scores[ended.players.indexOf(name)] ?? 0);
  const online = (name) =>
    room.members.find((member) => member.name === name)?.online;
  const back = (key) => (
    <span
      key={key}
      className="table-back"
      aria-label={tr("Face-down tile", "盖牌")}
      role="img"
    />
  );

  // How many copies of the one selected face can already be seen.
  const viewer = game.players[perspective];
  const face = selectedFaces.size === 1 ? [...selectedFaces][0] : null;
  let shown = 0;
  if (face != null)
    for (const player of game.players) {
      shown += player.river.filter((t) => t === face).length;
      for (const meld of player.melds)
        if (meld.tile === face) shown += meld.size;
    }
  const held = (viewer.hand ?? []).filter((t) => t === face).length;

  return (
    <div className="table-scene">
      <div
        className="game-board"
        role="group"
        aria-label={tr("Mahjong table", "麻将桌")}
      >
        {game.players.map((player, index) => {
          const place = position(player.name);
          const mine = Boolean(player.hand);
          const visibleHand = player.hand ?? player.win?.hand;
          // Another winner's tiles stay face down until the hand ends. Only
          // the winning tile is shown. A self-drawn one is part of the hand.
          const hiddenWin = !visibleHand && player.win;
          const selfDrawn =
            hiddenWin &&
            !["discard", "afterKong", "rob"].includes(player.win.event);
          const backs = player.count - (selfDrawn ? 1 : 0);
          const points = earlier(player.name) + net[player.name];
          const plate = (
            <div
              className="table-plate"
              data-player={player.name}
              aria-current={index === game.turn ? "true" : undefined}
            >
              {onToss && !mine ? (
                <button
                  type="button"
                  className="plate-avatar"
                  aria-expanded={target === player.name}
                  aria-label={
                    tr("Toss something at ", "丢东西给 ") + player.name
                  }
                  onClick={() =>
                    setTarget(target === player.name ? null : player.name)
                  }
                >
                  <Avatar name={player.name} />
                </button>
              ) : (
                <span className="plate-avatar">
                  <Avatar name={player.name} />
                </span>
              )}
              {onToss && target === player.name && (
                <div className="toss-menu" role="group">
                  {TOSSES.map(([item, picture, english, chinese]) => (
                    <button
                      key={item}
                      type="button"
                      title={tr(english, chinese)}
                      aria-label={tr(english, chinese)}
                      onClick={() => {
                        onToss(player.name, item);
                        setTarget(null);
                      }}
                    >
                      {picture}
                    </button>
                  ))}
                </div>
              )}
              <b className="plate-name">
                {player.name}
                {room.ai?.[player.name] && <span className="ai-badge">AI</span>}
                {!online(player.name) && (
                  <span
                    className="offline-dot"
                    role="img"
                    aria-label={tr("Offline", "离线")}
                  />
                )}
              </b>
              {player.missing != null && (
                <span
                  className={"plate-missing suit-" + player.missing}
                  title={tr("Missing suit", "定缺")}
                >
                  {tr("No ", "缺") + suits[player.missing]}
                </span>
              )}
              <strong
                className={
                  "plate-points" +
                  (points > 0 ? " up" : points < 0 ? " down" : "")
                }
                title={tr("Points won or lost this round", "本局输赢")}
              >
                {(points > 0 ? "+" : points < 0 ? "−" : "") + Math.abs(points)}
              </strong>
              {player.win && (
                <span className="plate-won">{tr("Won", "已胡")}</span>
              )}
            </div>
          );
          const hand = (
            <div
              className={"table-hand" + (mine ? " rack" : "")}
              role="group"
              aria-label={
                mine
                  ? tr("Your hand", "你的手牌")
                  : tr("Hand of ", "手牌 · ") + player.name
              }
            >
              {mine
                ? rack
                : visibleHand
                  ? visibleHand.map((t, i) => tile(t, i))
                  : Array.from({ length: backs }, (_, i) => back(i))}
              {hiddenWin &&
                player.win.tile != null &&
                tile(player.win.tile, "win")}
            </div>
          );
          const melds = (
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
                    meld.tile == null
                      ? back(j)
                      : tile(meld.tile, j, {
                          match: selectedFaces.has(meld.tile),
                        }),
                  )}
                </div>
              ))}
            </div>
          );
          return (
            <div className={"table-zone " + place} key={player.name}>
              {place === "south" ? (
                <>
                  <div className="table-mine">
                    {plate}
                    <p className="table-count" role="status">
                      {face == null
                        ? ""
                        : tr(
                            `On the table: ${shown}. In your hand: ${held}. Not seen yet: ${Math.max(0, 4 - shown - held)}.`,
                            `桌上亮出 ${shown} 张，你手里 ${held} 张，还有 ${Math.max(0, 4 - shown - held)} 张没出现。`,
                          )}
                    </p>
                    {actions}
                  </div>
                  <div className="table-row">
                    {hand}
                    {melds}
                  </div>
                </>
              ) : (
                <>
                  {plate}
                  {hand}
                  {melds}
                </>
              )}
            </div>
          );
        })}
        <div className="table-center">
          {game.players.map((player, index) => (
            <div
              className={"table-river " + position(player.name)}
              key={player.name}
              role="group"
              aria-label={tr("Discards of ", "牌河 · ") + player.name}
            >
              {player.river.map((t, i) =>
                tile(t, i, {
                  match: selectedFaces.has(t),
                  offered:
                    game.phase === "claim" &&
                    game.claimKind === "discard" &&
                    game.turn === index &&
                    i === player.river.length - 1,
                }),
              )}
            </div>
          ))}
          <div
            className="table-dial"
            data-turn={position(game.players[game.turn].name)}
          >
            <span className="dial-side south" aria-hidden="true" />
            <span className="dial-side east" aria-hidden="true" />
            <span className="dial-side north" aria-hidden="true" />
            <span className="dial-side west" aria-hidden="true" />
            {status.phase && <span className="dial-phase">{status.phase}</span>}
            {status.seconds != null && (
              <span
                className="turn-timer"
                aria-label={tr("Seconds remaining", "剩余秒数")}
              >
                {status.seconds}
              </span>
            )}
            <span className="dial-wall">
              {tr(
                `${game.remaining} tiles left`,
                `牌墙剩 ${game.remaining} 张`,
              )}
            </span>
          </div>
        </div>
        {game.phase === "claim" && game.claimKind === "addedKong" && (
          <div className="kong-offer">{tile(game.claim, "claim")}</div>
        )}
        <TableEffects events={events} tr={tr} />
        <TableSocial talk={talk} />
      </div>
    </div>
  );
}
