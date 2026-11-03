"use client";

import { useState } from "react";
import type {
  Action,
  GameView,
  Language,
  PlayerView,
  RoomView,
  Tile as TileValue,
} from "../lib/types";
import { translate } from "../lib/i18n";
import { SUITS, tileIndex, tileName } from "../lib/tiles";
import { Icon } from "./icons";
import { Tile } from "./tile";

type Send = (message: Record<string, unknown>) => void;
export function TableRoom({
  room,
  username,
  language,
  send,
  disabled,
}: {
  room: RoomView;
  username: string;
  language: Language;
  send: Send;
  disabled: boolean;
}) {
  const t = (key: string) => translate(language, key);
  const game = room.game;
  const seated = room.seats.includes(username);
  const [perspective, setPerspective] = useState(username);
  const [sorted, setSorted] = useState(true);
  const own = game?.players.find((p) => p.username === username);
  const viewing =
    game?.players.find(
      (p) => p.username === (seated ? username : perspective),
    ) ?? game?.players[0];
  const baseSeat = viewing?.seat ?? Math.max(0, room.seats.indexOf(username));
  const active = game && game.phase !== "finished";
  const canLeave = !active || !seated;
  const date = new Date(room.createdAt).toLocaleString(
    language === "zh" ? "zh-CN" : "en-US",
    { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" },
  );
  return (
    <div className="room-page">
      <div className="page-heading room-heading">
        <div>
          <div className="eyebrow">{t("ruleset")}</div>
          <h1>
            {t("room")} <span className="room-number">#{room.id}</span>
          </h1>
          <p>
            {t("created")} {date} <span className="dot-divider">·</span>{" "}
            {t("owner")} {room.owner}
          </p>
        </div>
        <div className="heading-actions">
          {!game && seated && (
            <button
              className="button secondary"
              disabled={disabled}
              onClick={() => send({ type: "room.seat", seat: null })}
            >
              <Icon name="eye" />
              {t("stand")}
            </button>
          )}
          {canLeave && (
            <button
              className="button secondary"
              disabled={disabled}
              onClick={() => send({ type: "room.leave" })}
            >
              <Icon name="exit" />
              {t("leave")}
            </button>
          )}
        </div>
      </div>
      <div className="room-grid">
        <section className="play-area" aria-label={t("room")}>
          <div className="table-caption">
            <span className="pill">
              <span className="status-dot" />
              {t(
                !game
                  ? "waiting"
                  : game.phase === "finished"
                    ? "finished"
                    : "playing",
              )}
            </span>
            <span>
              <Icon name="clock" size={15} />
              {t("noTimer")}
            </span>
          </div>
          <div className={`table-stage ${game ? "in-game" : ""}`}>
            <div className="felt">
              <div className="felt-inner" />
              {!game ? (
                <div className="table-welcome">
                  <span className="table-monogram">麻</span>
                  <span className="eyebrow">
                    {t("tableNumber")} {room.id}
                  </span>
                  <h2>{t("readyToPlay")}</h2>
                  <p>
                    {room.seats.filter(Boolean).length} / 4 {t("seats")}
                  </p>
                </div>
              ) : (
                <div className="wall-counter">
                  <span>{game.remaining}</span>
                  <small>{t("remaining")}</small>
                  <div className="compass">東 · 南 · 西 · 北</div>
                </div>
              )}
              {game &&
                game.players.map((player) => {
                  const position = ["south", "east", "north", "west"][
                    (player.seat - baseSeat + 4) % 4
                  ];
                  return (
                    <div
                      className={`discard-field ${position}`}
                      key={player.username}
                      aria-label={`${player.username} ${t("discard")}`}
                    >
                      {game.discards
                        .filter((d) => d.username === player.username)
                        .map((discard, i) => (
                          <span
                            key={i}
                            className={
                              discard.claimed.length ? "claimed-tile" : ""
                            }
                          >
                            <Tile
                              tile={discard.tile}
                              language={language}
                              small
                            />
                            {discard.claimed.length > 0 && (
                              <span className="claim-mark">↗</span>
                            )}
                          </span>
                        ))}
                    </div>
                  );
                })}
            </div>
            {room.seats.map((name, seat) => {
              const position = ["south", "east", "north", "west"][
                (seat - baseSeat + 4) % 4
              ];
              const player = game?.players.find((p) => p.username === name);
              const member = room.members.find((p) => p.username === name);
              return (
                <div className={`seat-position ${position}`} key={seat}>
                  {name ? (
                    <div
                      className={`seat-label ${game?.turn === name && game.phase !== "finished" && !player?.won ? "current" : ""} ${player?.won ? "winner" : ""}`}
                    >
                      <span
                        className={`status-dot ${member?.online ? "" : "off"}`}
                      />
                      <strong>{name}</strong>
                      {name === username && <small>{t("you")}</small>}
                      {player?.won ? (
                        <Icon name="trophy" size={16} />
                      ) : member?.kind === "agent" ? (
                        <Icon name="bot" size={16} />
                      ) : null}
                      {player?.missingSuit && (
                        <span
                          className={`missing-marker suit-${player.missingSuit}`}
                          title={t("missing")}
                        >
                          {player.missingSuit === "m"
                            ? "万"
                            : player.missingSuit === "p"
                              ? "筒"
                              : "条"}
                        </span>
                      )}
                      {player && (
                        <span className="seat-score">
                          {player.score > 0 ? "+" : ""}
                          {player.score}
                        </span>
                      )}
                      {!member?.online && <small>{t("offline")}</small>}
                    </div>
                  ) : (
                    <button
                      className="empty-seat"
                      disabled={Boolean(game) || disabled}
                      onClick={() => send({ type: "room.seat", seat })}
                    >
                      <Icon name="plus" size={15} />
                      {t(game ? "emptySeat" : "takeSeat")}
                    </button>
                  )}
                  {player && position !== "south" && (
                    <div className="opponent-hand">
                      <div className="back-rack">
                        {Array.from({ length: player.handCount }, (_, i) => (
                          <span key={i} />
                        ))}
                      </div>
                      <small>{player.handCount}</small>
                    </div>
                  )}
                  {player && player.melds.length > 0 && (
                    <div className="seat-melds">
                      {player.melds.map((meld, i) => (
                        <span className="meld" key={i}>
                          {Array.from(
                            { length: meld.type === "kong" ? 4 : 3 },
                            (_, j) => (
                              <Tile
                                key={j}
                                tile={meld.tile}
                                small
                                language={language}
                              />
                            ),
                          )}
                        </span>
                      ))}
                    </div>
                  )}
                </div>
              );
            })}
          </div>
          {!game ? (
            <div className="waiting-footer">
              <div>
                <h3>{t("waitingTitle")}</h3>
                <p>
                  {room.seats.filter(Boolean).length < 2
                    ? t("needPlayers")
                    : t("ownerStarts")}
                </p>
              </div>
              {room.owner === username && (
                <button
                  className="button primary"
                  disabled={
                    disabled ||
                    room.seats.filter(Boolean).length < 2 ||
                    room.seats.some(
                      (n) =>
                        n &&
                        !room.members.find((m) => m.username === n)?.online,
                    )
                  }
                  onClick={() => send({ type: "game.start" })}
                >
                  {t("start")}
                  <Icon name="arrow" />
                </button>
              )}
            </div>
          ) : (
            <>
              <div className="hand-header">
                <span>
                  {seated
                    ? t("yourHand")
                    : `${t("handOf")} ${viewing?.username}`}
                </span>
                <div>
                  {!seated && (
                    <label className="perspective-select">
                      <Icon name="eye" size={16} />
                      {t("perspective")}
                      <select
                        aria-label={t("perspective")}
                        value={viewing?.username}
                        onChange={(event) => setPerspective(event.target.value)}
                      >
                        {game.players.map((p) => (
                          <option key={p.username}>{p.username}</option>
                        ))}
                      </select>
                    </label>
                  )}
                  <button
                    className="text-button"
                    onClick={() => setSorted(!sorted)}
                  >
                    <Icon name="sort" size={16} />
                    {t(sorted ? "drawnOrder" : "sort")}
                  </button>
                </div>
              </div>
              <HandControls
                key={`${game.revision}-${viewing?.username}`}
                game={game}
                viewing={viewing}
                own={own}
                sorted={sorted}
                language={language}
                disabled={disabled}
                onAction={(action) =>
                  send({ type: "game.action", action, revision: game.revision })
                }
              />
              {game.phase === "finished" && (
                <div className="game-result">
                  <div className="result-icon">
                    <Icon name="trophy" size={30} />
                  </div>
                  <div>
                    <h2>{t("gameOver")}</h2>
                    <p>
                      {t(game.endReason === "wall" ? "wallEnd" : "battleEnd")}{" "}
                      {t("winners")}:{" "}
                      {game.wins.map((w) => w.username).join(", ") ||
                        t("noWinners")}
                    </p>
                    <small>{t("recorded")}</small>
                  </div>
                  <button
                    className="button primary"
                    disabled={disabled}
                    onClick={() => send({ type: "room.leave" })}
                  >
                    {t("backLobby")}
                    <Icon name="arrow" />
                  </button>
                </div>
              )}
            </>
          )}
        </section>
        <aside className="room-rail">
          <section className="panel">
            <div className="panel-title">
              <h3>{t("roomDetails")}</h3>
              <span className="muted-label">
                {room.seats.filter(Boolean).length}/4
              </span>
            </div>
            <div className="member-list">
              {room.members.map((member) => (
                <div className="member" key={member.username}>
                  <span
                    className={`status-dot ${member.online ? "" : "off"}`}
                  />
                  <div>
                    <strong>{member.username}</strong>
                    <small>
                      {!room.seats.includes(member.username)
                        ? t("spectator")
                        : t(member.kind)}
                      {room.owner === member.username ? ` · ${t("owner")}` : ""}
                    </small>
                  </div>
                  {game?.players.find((p) => p.username === member.username)
                    ?.won && <Icon name="trophy" size={17} />}
                </div>
              ))}
            </div>
            <div className="rule-label">
              <Icon name="rules" size={16} />
              {t("ruleset")}
            </div>
          </section>
          <section className="panel activity-panel">
            <div className="panel-title">
              <h3>{t("activity")}</h3>
              <span className="live-label">{t("live")}</span>
            </div>
            <div className="event-list">
              {game ? (
                [...game.events]
                  .reverse()
                  .filter((e) => e.type !== "responded")
                  .slice(0, 40)
                  .map((entry) => (
                    <div
                      className={`event ${["hu", "selfDraw"].includes(entry.type) ? "win-event" : ""}`}
                      key={entry.id}
                    >
                      <span className="event-dot" />
                      <p>
                        {entry.actor && <strong>{entry.actor} </strong>}
                        {t(`event_${entry.type}`)}
                        {entry.tile && (
                          <span className="event-tile">
                            {" "}
                            {tileName(entry.tile, language)}
                          </span>
                        )}
                        {entry.points !== undefined && (
                          <span>
                            {" "}
                            · {entry.points} {t("points")}
                          </span>
                        )}
                        {entry.target && <span> → {entry.target}</span>}
                      </p>
                    </div>
                  ))
              ) : (
                <p className="empty-activity">{t("noActivity")}</p>
              )}
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

function HandControls({
  game,
  viewing,
  own,
  sorted,
  language,
  disabled,
  onAction,
}: {
  game: GameView;
  viewing?: PlayerView;
  own?: PlayerView;
  sorted: boolean;
  language: Language;
  disabled: boolean;
  onAction: (action: Action) => void;
}) {
  const [selected, setSelected] = useState<number | null>(null);
  const t = (key: string) => translate(language, key);
  const hand = (viewing?.hand ?? []).map((tile, index) => ({ tile, index }));
  const drawnIndex = viewing?.lastDraw ? (viewing.hand?.length ?? 0) - 1 : -1;
  if (sorted) hand.sort((a, b) => tileIndex(a.tile) - tileIndex(b.tile));
  const discard = game.actions.find((a) => a.type === "discard");
  const kong = game.actions.find((a) => a.type === "kong");
  const selectedTile = viewing?.hand?.[selected ?? -1];
  const choosing = game.actions.some((a) => a.type === "chooseSuit");
  const claim = game.phase === "reaction" && game.actions.length > 0;
  const canAct = Boolean(own && viewing?.username === own.username);
  const primaryMessage = choosing
    ? "chooseSuit"
    : own?.won
      ? "winText"
      : claim
        ? "claimTitle"
        : game.phase === "selecting"
          ? "waitingSuits"
          : game.phase === "reaction"
            ? "waitingClaims"
            : discard
              ? "yourTurn"
              : "theirTurn";
  return (
    <div className="hand-area">
      <div className="hand-tiles">
        {hand.map(({ tile, index }) => (
          <span
            className={`hand-slot ${index === drawnIndex ? "just-drawn" : ""}`}
            key={index}
            title={
              index === drawnIndex
                ? language === "zh"
                  ? "刚摸的牌"
                  : "Just drawn"
                : undefined
            }
          >
            <Tile
              tile={tile}
              language={language}
              selected={selected === index}
              muted={Boolean(discard && !discard.tiles?.includes(tile))}
              disabled={disabled || !discard?.tiles?.includes(tile)}
              onClick={canAct && discard ? () => setSelected(index) : undefined}
            />
            {index === drawnIndex && <i aria-hidden="true" />}
          </span>
        ))}
      </div>
      {game.phase !== "finished" && (
        <div
          className={`action-bar ${game.actions.length ? "has-action" : ""}`}
        >
          <div>
            <strong>
              {t(primaryMessage)}
              {primaryMessage === "theirTurn" ? ` · ${game.turn}` : ""}
            </strong>
            {discard && (
              <small>
                {t(
                  own?.hand?.some((tile) => tile[0] === own.missingSuit)
                    ? "clearSuit"
                    : "selectTile",
                )}
              </small>
            )}
            {choosing && <small>{t("chooseSuitText")}</small>}
            {claim && (
              <small>
                {game.reaction?.from} ·{" "}
                {game.reaction && tileName(game.reaction.tile, language)}
              </small>
            )}
          </div>
          <div className="game-actions">
            {choosing &&
              SUITS.map((suit) => (
                <button
                  key={suit}
                  className={`suit-choice suit-${suit}`}
                  disabled={disabled}
                  onClick={() => onAction({ type: "chooseSuit", suit })}
                >
                  <span>
                    {suit === "m" ? "萬" : suit === "p" ? "筒" : "条"}
                  </span>
                  {t(`suit_${suit}`)}
                </button>
              ))}
            {game.actions.some((a) => a.type === "hu") && (
              <button
                className="button win-button"
                disabled={disabled}
                onClick={() => onAction({ type: "hu" })}
              >
                <Icon name="trophy" size={18} />
                {t("hu")}
              </button>
            )}
            {game.actions.some((a) => a.type === "pong") && (
              <button
                className="button secondary"
                disabled={disabled}
                onClick={() => onAction({ type: "pong" })}
              >
                {t("pong")}
              </button>
            )}
            {kong &&
              (kong.tiles ?? [game.reaction?.tile]).map((tile) => (
                <button
                  className="button secondary"
                  key={tile}
                  disabled={disabled}
                  onClick={() =>
                    onAction({ type: "kong", tile: tile as TileValue })
                  }
                >
                  {t("kong")}
                  {kong.tiles && tile ? ` · ${tileName(tile, language)}` : ""}
                </button>
              ))}
            {game.actions.some((a) => a.type === "pass") && (
              <button
                className="button secondary"
                disabled={disabled}
                onClick={() => onAction({ type: "pass" })}
              >
                {t("pass")}
              </button>
            )}
            {discard && (
              <button
                className="button primary"
                disabled={disabled || !selectedTile}
                onClick={() =>
                  onAction({ type: "discard", tile: selectedTile })
                }
              >
                {t("discard")}
                <Icon name="arrow" size={18} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
