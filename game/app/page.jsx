"use client";
import { formatDate } from "./date";
import { gameUrl } from "./url";
import { useState, useEffect, useRef } from "react";
import { Tutorial } from "./tutorial";
import { Account } from "./account";
import { Avatar } from "./avatar";
import { RoundResult, signedScore } from "./round-result";
import { GameTable } from "./table";
import { ChatPanel } from "./table-social";
import { useTable } from "./table-effects";
import { TableAudio } from "./table-audio";
import { Audit } from "./audit";
// The kinds of AI player the owner of a room can add (see `lib/ai-seats.js`).
// For each: the button's label and its hint, in English and in Chinese.
const AI_PLAYERS = {
  ebony: {
    add: ["+ Ebony bot", "＋ Ebony 机器人"],
    hint: ["A rule-based bot.", "按规则打牌的机器人。"],
  },
  agent: {
    add: ["+ LLM agent", "＋ LLM Agent"],
    hint: [
      "Our LLM agent. It adjusts its strength to the table between rounds.",
      "我们的 LLM agent，每局之间会按牌桌的输赢调整强度。",
    ],
  },
};
const errors = {
  invalidMove: ["That move is unavailable.", "当前无法执行此操作。"],
  duplicate: [
    "This account already has an open table connection.",
    "此账号已在另一窗口连接。",
  ],
  credentials: ["Check your username and password.", "请检查用户名及密码。"],
  unavailable: ["That username is taken.", "用户名已被使用。"],
  rateLimit: ["Please wait a minute before retrying.", "请稍等一分钟再试。"],
  noIds: ["All room numbers are in use.", "房间号已全部用完。"],
  network: ["Connection interrupted.", "连接中断。"],
  originMismatch: [
    "Open the game at its configured public address.",
    "请通过配置的公开地址打开游戏。",
  ],
  authUnavailable: [
    "The server could not complete sign-in or registration. Try again shortly.",
    "服务器暂时无法登录或注册，请稍后重试。",
  ],
  invalidRequest: ["Request could not be completed.", "请求未能完成。"],
};
export default function Page() {
  const [zh, Z] = useState(false),
    [name, N] = useState(null),
    [loaded, L] = useState(false),
    [signup, U] = useState(false),
    [view, V] = useState("rooms"),
    [state, S] = useState(null),
    [err, E] = useState(""),
    [chosen, C] = useState([]),
    [perspective, P] = useState(0),
    [now, T] = useState(0),
    [retry, R] = useState(0);
  const socket = useRef(null),
    tr = (a, b) => (zh ? b : a);
  const suits = [
    tr("Characters", "万"),
    tr("Bamboo", "条"),
    tr("Circles", "筒"),
  ];
  const tileName = (t) => (t % 9) + 1 + " " + suits[Math.floor(t / 9)];
  useEffect(() => {
    Z(localStorage.lang === "zh");
    fetch(gameUrl("/auth/me"))
      .then((r) => r.json())
      .then((d) => N(d.name))
      .catch(() => E("network"))
      .finally(() => L(true));
  }, []);
  useEffect(() => {
    document.documentElement.lang = zh ? "zh-CN" : "en-US";
  }, [zh]);
  useEffect(() => {
    if (!name) return;
    let closed = false,
      timer;
    function connect() {
      const ws = new WebSocket(
        (location.protocol === "https:" ? "wss://" : "ws://") +
          location.host +
          gameUrl("/ws"),
      );
      socket.current = ws;
      ws.onmessage = (e) => {
        if (closed) return;
        const d = JSON.parse(e.data);
        if (d.type === "state") {
          S(d);
          E((old) => (old === "network" ? "" : old));
        } else E(d.error);
      };
      ws.onclose = (e) => {
        if (closed) return;
        S(null);
        if (e.code === 4001) E("duplicate");
        else if (e.code === 4002) {
          N(null);
        } else {
          E("network");
          timer = setTimeout(connect, 1800);
        }
      };
    }
    connect();
    return () => {
      closed = true;
      clearTimeout(timer);
      socket.current?.close();
    };
  }, [name, retry]);
  const room = state?.room,
    g = room?.game,
    me = g?.players.findIndex((p) => p.name === name),
    idx = me === -1 ? Math.min(perspective, g.players.length - 1) : me,
    player = g?.players[idx];
  const spectators =
    room?.members.filter((member) => !room.seats.includes(member.name)) ?? [];
  const seated = room?.seats.includes(name);
  // The viewer's total in this room: the finished rounds (`room.totals`) plus
  // the round in play. A finished round is already in the totals.
  const score = (room?.totals?.[name] ?? 0) + (me >= 0 ? player.score : 0);
  const canReplay =
    room?.owner === name && room.seats.filter(Boolean).length >= 2;
  const hand = player?.hand ?? player?.win?.hand ?? [];
  // Identical tiles are interchangeable. Highlight one copy in suit order.
  const drawnIndex =
    g?.drawn != null && idx === g.turn ? hand.lastIndexOf(g.drawn) : -1;
  const missingIndex = hand.findIndex(
    (face) => Math.floor(face / 9) === player.missing,
  );
  const preselected =
    drawnIndex !== -1 && g.options.includes("discard")
      ? missingIndex === -1 || Math.floor(g.drawn / 9) === player.missing
        ? drawnIndex
        : missingIndex
      : -1;
  // The table to draw. It outlives the round for a moment, so that the last
  // move and the settlement can be seen (`frozen` is true then).
  const { shown, frozen, events } = useTable(room);
  const timerSeat = g
    ? g.phase === "discard" || me === -1
      ? g.turn
      : g.options.length
        ? me
        : -1
    : -1;
  useEffect(() => {
    C(preselected === -1 ? [] : [preselected]);
  }, [g?.key, g?.phase, g?.deadline, room?.id, preselected]);
  useEffect(() => {
    if (!g) return;
    T(Date.now());
    const id = setInterval(() => T(Date.now()), 500);
    return () => clearInterval(id);
  }, [!!g]);
  const act = (action, data = {}) => {
    E("");
    if (socket.current?.readyState === 1)
      socket.current.send(
        JSON.stringify({ action, key: g?.key ?? room?.startKey, ...data }),
      );
    else E("network");
  };
  const button = (label, fn, disabled = false) => (
    <button disabled={disabled} onClick={fn}>
      {label}
    </button>
  );
  function tile(t, i, { onClick, active, drawn, match, offered, dead } = {}) {
    const label = drawn
      ? tr("Just drawn", "刚摸到") + " · " + tileName(t)
      : match
        ? tr("Matching discard", "相同弃牌") + " · " + tileName(t)
        : tileName(t);
    return (
      <button
        type="button"
        key={i}
        title={label}
        aria-label={label}
        aria-pressed={onClick ? Boolean(active) : undefined}
        className={[
          "tile",
          active && "selected",
          drawn && "drawn-tile",
          match && "tile-match",
          offered && "tile-offered",
          dead && "tile-dead",
        ]
          .filter(Boolean)
          .join(" ")}
        disabled={!onClick}
        onClick={onClick}
      >
        <img src={gameUrl("/tiles/" + t + ".svg")} alt="" />
      </button>
    );
  }
  async function auth(e, path) {
    e?.preventDefault();
    const form = e?.currentTarget;
    try {
      const r = await fetch(gameUrl("/auth/" + path), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(
          form ? Object.fromEntries(new FormData(form)) : {},
        ),
      });
      const d = await r.json();
      if (!r.ok) {
        E(d.error);
        return;
      }
      E("");
      if (path === "logout") {
        N(null);
        S(null);
      } else {
        N(d.name);
        if (path === "password") R((x) => x + 1);
      }
      V("rooms");
    } catch {
      E("network");
    }
  }
  const labels = {
    exchange: tr("Exchange three", "换三张"),
    missing: tr("Choose a missing suit", "定缺"),
    discard: tr("Discard", "出牌"),
    claim: tr("Claim discard", "响应"),
    pung: tr("Pung", "碰"),
    kong: tr("Kong", "杠"),
    win: tr("Win", "胡"),
    pass: tr("Pass", "过"),
  };
  // The viewer's seat and hand in the table that is drawn. While a finished
  // round lingers there is no live game, so these come from the still picture.
  const shownIndex = g
    ? idx
    : Math.max(0, shown?.players.findIndex((p) => p.name === name) ?? 0);
  const shownHand = g
    ? hand
    : (shown?.players[shownIndex].hand ??
      shown?.players[shownIndex].win?.hand ??
      []);
  // The buttons for what the viewer may do now. They sit on the table.
  const actionButtons = g && (
    <div className="actions table-actions">
      {g.options.flatMap((a) =>
        a === "missing"
          ? suits.map((s, i) => (
              <button key={s} onClick={() => act(a, { missing: i })}>
                {s}
              </button>
            ))
          : [
              <button
                key={a}
                className={"action-" + a}
                disabled={
                  a === "exchange"
                    ? chosen.length !== 3 ||
                      new Set(chosen.map((i) => Math.floor(player.hand[i] / 9)))
                        .size !== 1
                    : (a === "discard" &&
                        g.version &&
                        !g.legalDiscards.includes(player.hand[chosen[0]])) ||
                      ((a === "discard" ||
                        (a === "kong" && g.phase === "discard")) &&
                        !chosen.length)
                }
                onClick={() => {
                  act(a, {
                    tile: player.hand[chosen[0]],
                    tiles: chosen.map((i) => player.hand[i]),
                  });
                  C([]);
                }}
              >
                {labels[a]}
              </button>,
            ],
      )}
    </div>
  );
  const reading = state && !room && view === "rules";
  // Outside a room the pages are listed in a rail at the side of the window.
  const rail = Boolean(name && !room);
  const pages = [
    [
      "rooms",
      "Rooms",
      "房间",
      "M3 11l9-8 9 8v9a1 1 0 0 1-1 1h-5v-6H9v6H4a1 1 0 0 1-1-1z",
    ],
    ["records", "Records", "记录", "M5 20V11M11 20V4M17 20v-7M2 20h20"],
    [
      "rules",
      "Rulebook",
      "规则",
      "M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2zM8 7h7M8 11h5",
    ],
  ];
  return (
    <main
      className={
        [reading && "rulebook-page", rail && "with-rail"]
          .filter(Boolean)
          .join(" ") || undefined
      }
    >
      {rail && (
        <div className="rail">
          <strong className="rail-brand">
            {tr("Mahjong · Blood Battle", "麻将·血战到底")}
          </strong>
          <nav>
            {pages.map(([k, a, b, icon]) => (
              <button
                key={k}
                aria-current={view === k ? "page" : undefined}
                onClick={() => V(k)}
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d={icon} />
                </svg>
                {tr(a, b)}
              </button>
            ))}
          </nav>
        </div>
      )}
      <div className="page-body">
        <header>
          {!rail && (
            <strong>{tr("Mahjong · Blood Battle", "麻将·血战到底")}</strong>
          )}
          {name && (
            <div className="header-player">
              {state && (
                <span
                  className="player-points"
                  role="status"
                  aria-label={
                    tr("Your total points ", "累计得分 ") + signedScore(score)
                  }
                >
                  <img src={gameUrl("/tiles/points.svg")} alt="" />
                  {signedScore(score)}
                </span>
              )}
              <Account
                name={name}
                tr={tr}
                language={(value) => {
                  Z(value);
                  localStorage.lang = value ? "zh" : "en";
                }}
                password={() => V("password")}
                logout={() => auth(null, "logout")}
              />
            </div>
          )}
        </header>
        <aside className="warning">
          {tr(
            "Use a wider screen for the full table.",
            "使用宽屏可完整查看牌桌。",
          )}
        </aside>
        {err && (
          <aside role="alert">
            {tr(...(errors[err] || errors.invalidRequest))}{" "}
            {err === "duplicate" &&
              button(tr("Reconnect", "重新连接"), () => R((x) => x + 1))}
          </aside>
        )}
        {!loaded ? (
          <p>…</p>
        ) : !name ? (
          <section className="entry">
            <div className="cover">
              <div className="sample" aria-hidden="true">
                {[18, 4, 12].map((t, i) => tile(t, i))}
              </div>
              <h1>{tr("Sichuan Mahjong", "四川麻将")}</h1>
              <p>{tr("Blood Battle", "血战到底")}</p>
            </div>
            <form onSubmit={(e) => auth(e, signup ? "signup" : "login")}>
              <h2>
                {signup ? tr("Create account", "注册") : tr("Sign in", "登录")}
              </h2>
              <label>
                {tr("Username", "用户名")}
                <input
                  name="username"
                  autoComplete="username"
                  pattern="[A-Za-z0-9_]{2,32}"
                  required
                  title={tr(
                    "2–32 letters, digits or underscores",
                    "2至32位字母、数字或下划线",
                  )}
                />
              </label>
              <label>
                {tr("Password", "密码")}
                <input
                  name="password"
                  type="password"
                  minLength={6}
                  autoComplete={signup ? "new-password" : "current-password"}
                  required
                />
              </label>
              <button className="primary">
                {signup ? tr("Create account", "注册") : tr("Sign in", "登录")}
              </button>
              <button
                type="button"
                onClick={() => {
                  U(!signup);
                  E("");
                }}
              >
                {signup
                  ? tr("Use existing account", "使用已有账号")
                  : tr("Create account", "创建账号")}
              </button>
            </form>
          </section>
        ) : (
          <>
            {!state ? (
              <p>{tr("Connecting…", "连接中…")}</p>
            ) : room && view !== "password" ? (
              <section className={shown ? "room-in-play" : undefined}>
                <div className="table-heading">
                  <div>
                    <p>{tr("Sichuan Blood Battle", "四川血战到底")}</p>
                    <h1>
                      {tr("Table", "牌桌")} {room.id}
                    </h1>
                  </div>
                  <dl className="table-details">
                    <div>
                      <dt>{tr("Owner", "房主")}</dt>
                      <dd>{room.owner}</dd>
                    </div>
                    <div>
                      <dt>{tr("Created", "创建时间")}</dt>
                      <dd>
                        <time dateTime={new Date(room.created).toISOString()}>
                          {formatDate(room.created)}
                        </time>
                      </dd>
                    </div>
                  </dl>
                  <TableAudio sound={room.sound} game={g} tr={tr} />
                </div>
                {!shown && room.last && (
                  <RoundResult
                    record={room.last}
                    tr={tr}
                    tile={tile}
                    heading={tr("Round complete", "本局结束")}
                    name={name}
                    totals={room.totals}
                    onReplay={canReplay ? () => act("start") : undefined}
                  />
                )}
                {shown ? (
                  <div className="table-layout">
                    <GameTable
                      room={room}
                      game={shown}
                      perspective={shownIndex}
                      tr={tr}
                      tile={tile}
                      suits={suits}
                      events={events}
                      talk={room.talk ?? []}
                      onToss={
                        g && me !== -1
                          ? (to, item) => act("toss", { to, item })
                          : undefined
                      }
                      status={{
                        phase:
                          frozen || shown.phase === "discard"
                            ? ""
                            : labels[shown.phase],
                        seconds:
                          frozen || timerSeat === -1
                            ? null
                            : Math.max(0, Math.ceil((g.deadline - now) / 1000)),
                      }}
                      selectedFaces={
                        new Set(frozen ? [] : chosen.map((i) => hand[i]))
                      }
                      rack={shownHand.map((face, i) =>
                        tile(face, i, {
                          active: !frozen && chosen.includes(i),
                          drawn: !frozen && i === drawnIndex,
                          // A tile of the suit the viewer gave up is shown
                          // darker: it has to go and cannot be part of a win.
                          dead:
                            shown.players[shownIndex]?.missing != null &&
                            Math.floor(face / 9) ===
                              shown.players[shownIndex].missing,
                          onClick:
                            !frozen &&
                            me !== -1 &&
                            g.options.length &&
                            g.phase !== "missing"
                              ? () =>
                                  C((old) =>
                                    g.phase === "exchange"
                                      ? old.includes(i)
                                        ? old.filter((j) => j !== i)
                                        : [...old.slice(-2), i]
                                      : old.includes(i)
                                        ? []
                                        : [i],
                                  )
                              : undefined,
                        }),
                      )}
                      actions={g && actionButtons}
                    />
                    <ChatPanel
                      key={room.id}
                      talk={room.talk ?? []}
                      name={name}
                      tr={tr}
                      onSay={
                        g && me !== -1
                          ? (text) => act("say", { text })
                          : undefined
                      }
                    />
                  </div>
                ) : (
                  <div className="felt">
                    {room.seats.map((seatedName, index) => {
                      // An AI player is a member like any other; `room.ai`
                      // tells which members they are.
                      const isAI = Boolean(room.ai?.[seatedName]);
                      const online = room.members.find(
                        (member) => member.name === seatedName,
                      )?.online;
                      return (
                        <div className={"seat s" + index} key={index}>
                          {seatedName ? (
                            <>
                              <Avatar name={seatedName} />
                              <b>
                                {seatedName}
                                {isAI && <span className="ai-badge">AI</span>}
                              </b>
                              {!online &&
                                (isAI
                                  ? tr(" (starting…)", "（启动中…）")
                                  : tr(" (offline)", "（离线）"))}
                              {isAI && room.owner === name && (
                                <button
                                  className="ai-remove"
                                  title={tr(
                                    "Remove this AI player",
                                    "移除这个 AI",
                                  )}
                                  aria-label={tr(
                                    "Remove " + seatedName,
                                    "移除 " + seatedName,
                                  )}
                                  onClick={() =>
                                    act("removeAI", { name: seatedName })
                                  }
                                >
                                  ×
                                </button>
                              )}
                            </>
                          ) : (
                            <div className="seat-open">
                              {button(tr("Sit here", "入座"), () =>
                                act("seat", { seat: index }),
                              )}
                              {/* Only the owner fills a free seat with an AI
                                  player, and only with a kind the server has
                                  set up. */}
                              {room.owner === name && (
                                <div className="ai-adds">
                                  {(state.aiKinds ?? []).map((kind) => (
                                    <button
                                      key={kind}
                                      className="ai-add"
                                      title={tr(...AI_PLAYERS[kind].hint)}
                                      onClick={() =>
                                        act("addAI", { seat: index, kind })
                                      }
                                    >
                                      {tr(...AI_PLAYERS[kind].add)}
                                    </button>
                                  ))}
                                </div>
                              )}
                            </div>
                          )}
                        </div>
                      );
                    })}
                    <div className="center">
                      {tr("Waiting for players...", "等待玩家……")}
                    </div>
                  </div>
                )}
                {g ? (
                  <>
                    {me === -1 && (
                      <label>
                        {tr("Perspective", "视角")}{" "}
                        <select
                          value={idx}
                          onChange={(e) => P(+e.target.value)}
                        >
                          {g.players.map((p, i) => (
                            <option key={p.name} value={i}>
                              {p.name}
                            </option>
                          ))}
                        </select>
                      </label>
                    )}
                    {g.redeals > 0 && (
                      <p>
                        {tr("Exchange redeals", "撞牌重开")} · {g.redeals}
                      </p>
                    )}
                    {g.phase === "missing" && g.received && (
                      <p>
                        {tr("Received", "换入")}{" "}
                        {g.received.map((t, i) => tile(t, i))}
                      </p>
                    )}
                    <Audit game={g} tr={tr} tile={tile} />
                  </>
                ) : null}
                <div className="table-controls">
                  {spectators.length > 0 && (
                    <div className="table-spectators">
                      <strong>{tr("Spectators", "旁观者")}</strong>{" "}
                      {spectators
                        .map(
                          (m) =>
                            m.name +
                            (m.online ? "" : tr(" (offline)", "（离线）")),
                        )
                        .join(", ")}
                    </div>
                  )}
                  <div className="table-buttons">
                    {!g &&
                      room.owner === name &&
                      (!room.last || !canReplay) && (
                        <button
                          className="primary"
                          disabled={room.seats.filter(Boolean).length < 2}
                          onClick={() => act("start")}
                        >
                          {tr("Start game", "开局")}
                        </button>
                      )}
                    {!g &&
                      seated &&
                      button(tr("Give up seat", "让座"), () => act("stand"))}
                    {(!g || me === -1) &&
                      button(tr("Leave room", "离开房间"), () => act("leave"))}
                  </div>
                </div>
              </section>
            ) : view === "rooms" ? (
              <section className="lobby">
                <div className="lobby-main">
                  <div className="lobbyLead">
                    <div>
                      <h1>{tr("Sichuan Blood Battle", "四川血战到底")}</h1>
                      <p>{tr("2–4 players", "2–4 人")}</p>
                      {button(tr("Create room", "创建房间"), () =>
                        act("create"),
                      )}
                    </div>
                    <div className="lobbyArt" aria-hidden="true">
                      {[1, 4, 7, 10, 13, 16].map((t) => (
                        <img
                          key={t}
                          src={gameUrl("/tiles/" + t + ".svg")}
                          alt=""
                        />
                      ))}
                    </div>
                  </div>
                  <div className="lobby-heading">
                    <h2>{tr("Tables", "牌桌")}</h2>
                    <span>
                      {tr(
                        `${state.rooms.filter((r) => !r.playing).length} open`,
                        `${state.rooms.filter((r) => !r.playing).length} 桌可加入`,
                      )}
                    </span>
                  </div>
                  {!state.rooms.length && (
                    <p className="emptyRooms">
                      {tr(
                        "No open tables yet. Create a room to take the first seat.",
                        "暂无牌桌。创建房间即可入座。",
                      )}
                    </p>
                  )}
                  <div className="room-grid">
                    {state.rooms.map((r) => (
                      <article key={r.id} className="room-card">
                        <div className="room-card-head">
                          <b>#{r.id}</b>
                          <span>
                            {tr(r.owner + "'s table", r.owner + " 的桌")}
                          </span>
                          <span
                            className={
                              "room-state" + (r.playing ? " playing" : "")
                            }
                          >
                            {r.playing
                              ? tr("In play", "对局中")
                              : tr("Waiting", "等人中")}
                          </span>
                        </div>
                        <div
                          className="room-seats"
                          role="img"
                          aria-label={tr(
                            `${r.seats.filter(Boolean).length} of 4 seats taken`,
                            `4 个座位已坐 ${r.seats.filter(Boolean).length} 人`,
                          )}
                        >
                          {r.seats.map((n, i) =>
                            n ? <Avatar key={i} name={n} /> : <i key={i} />,
                          )}
                          <em>{r.seats.filter(Boolean).length}/4</em>
                        </div>
                        <button
                          className={r.playing ? undefined : "primary"}
                          disabled={r.playing}
                          onClick={() => act("join", { id: r.id })}
                        >
                          {r.playing
                            ? tr("Playing", "对局中")
                            : tr("Join", "加入")}
                        </button>
                      </article>
                    ))}
                  </div>
                </div>
                <div className="lobby-side">
                  <h2>{tr("Recent rounds", "最近对局")}</h2>
                  {!state.records.length && (
                    <p>{tr("No completed games.", "暂无已结束的对局。")}</p>
                  )}
                  <ol>
                    {state.records.slice(0, 6).map((r) => {
                      // The best score of the round and who made it.
                      const best = Math.max(...r.scores);
                      return (
                        <li key={r.start + "-" + r.id}>
                          <span>
                            <b>
                              {r.winners.length
                                ? r.winners.join(tr(", ", "、"))
                                : tr("No winner", "无人胡牌")}
                            </b>
                            <time dateTime={new Date(r.end).toISOString()}>
                              {formatDate(r.end)}
                            </time>
                          </span>
                          <strong>{signedScore(best)}</strong>
                        </li>
                      );
                    })}
                  </ol>
                  {state.records.length > 0 && (
                    <button onClick={() => V("records")}>
                      {tr("View all", "查看全部")}
                    </button>
                  )}
                </div>
              </section>
            ) : view === "records" ? (
              <section>
                <h1>{tr("Records", "对局记录")}</h1>
                {!state.records.length && (
                  <p>{tr("No completed games.", "暂无已结束的对局。")}</p>
                )}
                {state.records.map((r, index) => (
                  <RoundResult
                    key={r.start + "-" + r.id}
                    record={r}
                    name={name}
                    tr={tr}
                    tile={tile}
                    heading={
                      <>
                        #{index + 1}{" "}
                        <time dateTime={new Date(r.end).toISOString()}>
                          {formatDate(r.end)}
                        </time>
                      </>
                    }
                  />
                ))}
              </section>
            ) : view === "rules" ? (
              <Tutorial tr={tr} zh={zh} />
            ) : (
              <form onSubmit={(e) => auth(e, "password")}>
                <h2>{tr("Change password", "修改密码")}</h2>
                {[
                  ["current", "Current password", "当前密码"],
                  ["password", "New password", "新密码"],
                ].map(([k, a, b]) => (
                  <label key={k}>
                    {tr(a, b)}
                    <input
                      type="password"
                      name={k}
                      minLength={6}
                      required
                      autoComplete={
                        k === "current" ? "current-password" : "new-password"
                      }
                    />
                  </label>
                ))}
                <button>{tr("Save password", "保存密码")}</button>
                <button type="button" onClick={() => V("rooms")}>
                  {tr("Back", "返回")}
                </button>
              </form>
            )}
          </>
        )}
      </div>
    </main>
  );
}
