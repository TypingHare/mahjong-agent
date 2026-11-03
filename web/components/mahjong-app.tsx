"use client";

import { useEffect, useState, type FormEvent } from "react";
import { translate, rulePages } from "../lib/i18n";
import type { Language, Snapshot } from "../lib/types";
import { Icon } from "./icons";
import { Tile } from "./tile";
import { TableRoom } from "./table-room";
import { useTable } from "./use-table";

type Page = "lobby" | "rooms" | "records" | "rules";
export default function MahjongApp() {
  const table = useTable();
  const [language, setLanguage] = useState<Language>("en");
  const [page, setPage] = useState<Page>("lobby");
  const [username, setUsername] = useState("");
  const [rulePage, setRulePage] = useState(0);
  const [endpoint, setEndpoint] = useState("");
  const [copied, setCopied] = useState(false);
  const t = (key: string) => translate(language, key);
  useEffect(() => {
    const saved = localStorage.getItem("mahjong-language");
    if (saved === "zh") setLanguage("zh");
    setEndpoint(
      `${location.protocol === "https:" ? "wss" : "ws"}://${location.host}/ws`,
    );
  }, []);
  useEffect(() => {
    document.documentElement.lang = language === "zh" ? "zh-CN" : "en";
  }, [language]);
  const chooseLanguage = (value: Language) => {
    setLanguage(value);
    localStorage.setItem("mahjong-language", value);
  };
  const snapshot = table.snapshot;
  const room = snapshot?.room;
  const disabled = table.pending || table.connection !== "connected";
  const navigationLocked = Boolean(room);
  const onLogin = (event: FormEvent) => {
    event.preventDefault();
    table.login(username);
  };
  const languageSelect = (
    <div className="language-switch" aria-label="Language">
      <button
        aria-pressed={language === "en"}
        onClick={() => chooseLanguage("en")}
      >
        EN
      </button>
      <span>/</span>
      <button
        aria-pressed={language === "zh"}
        onClick={() => chooseLanguage("zh")}
      >
        简中
      </button>
    </div>
  );
  const brand = (
    <div className="brand">
      <img src="/assets/mark.svg" width="38" height="42" alt="" />
      <div>
        <strong>
          Mahjong<span>Agent</span>
        </strong>
        <small>{t("localPlay")}</small>
      </div>
    </div>
  );
  return (
    <>
      <div className="small-screen">
        <span className="table-monogram">麻</span>
        <h2>{t("smallScreen")}</h2>
        <p>{t("smallScreenText")}</p>
      </div>
      {!snapshot ? (
        <div className="signin-page">
          <header>
            {brand}
            {languageSelect}
          </header>
          <main className="signin-main">
            <section className="signin-story">
              <div className="eyebrow">
                <span className="status-dot" />
                {t("ruleset")}
              </div>
              <h1>
                {language === "en" ? (
                  <>
                    Good company.
                    <br />A better hand.
                  </>
                ) : (
                  <>
                    好友相聚，
                    <br />
                    好牌开局。
                  </>
                )}
              </h1>
              <p>{t("welcomeText")}</p>
              <div className="tile-still-life">
                <div className="still-life-circle" />
                <Tile tile="s2" language={language} />
                <Tile tile="m5" language={language} />
                <Tile tile="p8" language={language} />
              </div>
              <span className="still-life-caption">一桌 · 四席 · 血战到底</span>
            </section>
            <section className="signin-card">
              <div className="eyebrow">{t("localPlay")}</div>
              <h2>{t("signIn")}</h2>
              <p>{t("signInText")}</p>
              <form onSubmit={onLogin}>
                <label htmlFor="username">{t("username")}</label>
                <input
                  id="username"
                  name="username"
                  placeholder={t("usernamePlaceholder")}
                  minLength={2}
                  maxLength={24}
                  required
                  autoComplete="username"
                  value={username}
                  onChange={(e) => setUsername(e.target.value)}
                  autoFocus
                />
                <small>{t("usernameHint")}</small>
                {table.error && (
                  <div className="form-error" role="alert">
                    {t(table.error)}
                  </div>
                )}
                <button
                  className="button primary"
                  disabled={table.pending || table.connection === "connecting"}
                >
                  {t(
                    table.pending || table.connection === "connecting"
                      ? "connecting"
                      : "enter",
                  )}
                  <Icon name="arrow" />
                </button>
              </form>
              <div className="signin-note">
                <Icon name="link" size={18} />
                <p>{t("signInFoot")}</p>
              </div>
            </section>
          </main>
          <footer>
            <span>{t("tagline")}</span>
            <span>{t("noTimer")}</span>
          </footer>
        </div>
      ) : (
        <div className="app-shell">
          <aside className="sidebar">
            {brand}
            <div className="nav-label">{t("localPlay")}</div>
            <nav>
              {(["lobby", "rooms", "records", "rules"] as Page[]).map(
                (item) => (
                  <button
                    key={item}
                    className={page === item && !room ? "active" : ""}
                    disabled={navigationLocked}
                    onClick={() => setPage(item)}
                  >
                    <Icon name={item} />
                    <span>{t(item)}</span>
                    {item === "rooms" && <small>{snapshot.rooms.length}</small>}
                  </button>
                ),
              )}
            </nav>
            <div className="sidebar-bottom">
              <div className="sidebar-tile">
                <span>麻</span>
                <p>{t("tagline")}</p>
              </div>
              <div className="identity">
                <span className="status-dot" />
                <div>
                  <strong>{snapshot.username}</strong>
                  <small>{t("human")}</small>
                </div>
                <button
                  className="icon-button"
                  disabled={Boolean(room)}
                  onClick={table.logout}
                  title={t("signOut")}
                  aria-label={t("signOut")}
                >
                  <Icon name="exit" size={17} />
                </button>
              </div>
            </div>
          </aside>
          <div className="main-shell">
            <header className="topbar">
              <div className="breadcrumb">
                {t("app")}
                <span>/</span>
                <strong>
                  {t(room ? "room" : page)}
                  {room ? ` #${room.id}` : ""}
                </strong>
              </div>
              <div className="topbar-right">
                <span className="connection">
                  <span
                    className={`status-dot ${table.connection === "connected" ? "" : "off"}`}
                  />
                  {t(table.connection)}
                </span>
                {languageSelect}
              </div>
            </header>
            {table.connection === "reconnecting" && (
              <div className="connection-banner" role="status">
                {t("connectionLost")}
              </div>
            )}
            {table.error && (
              <div className="error-banner" role="alert">
                <span>{t(table.error)}</span>
                <button
                  className="icon-button"
                  onClick={table.clearError}
                  aria-label={t("close")}
                >
                  <Icon name="close" size={16} />
                </button>
              </div>
            )}
            <main className={`main-content ${room ? "table-content" : ""}`}>
              {room ? (
                <TableRoom
                  room={room}
                  username={snapshot.username}
                  language={language}
                  send={table.send}
                  disabled={disabled}
                />
              ) : page === "lobby" || page === "rooms" ? (
                <>
                  <div className="page-heading">
                    <div>
                      <div className="eyebrow">
                        {t(page === "lobby" ? "ruleset" : "localPlay")}
                      </div>
                      <h1>{t(page === "lobby" ? "welcome" : "rooms")}</h1>
                      <p>
                        {t(page === "lobby" ? "welcomeText" : "openTablesText")}
                      </p>
                    </div>
                    <button
                      className="button primary"
                      disabled={disabled}
                      onClick={() => table.send({ type: "room.create" })}
                    >
                      <Icon name="plus" />
                      {t("createRoom")}
                    </button>
                  </div>
                  <div className="stats-row">
                    <div>
                      <span className="stat-icon">
                        <Icon name="people" />
                      </span>
                      <strong>{snapshot.onlineCount}</strong>
                      <span>{t("playersOnline")}</span>
                    </div>
                    <div>
                      <span className="stat-icon">
                        <Icon name="rooms" />
                      </span>
                      <strong>
                        {
                          snapshot.rooms.filter((r) => r.status === "waiting")
                            .length
                        }
                      </strong>
                      <span>{t("openRooms")}</span>
                    </div>
                    <div>
                      <Icon name="clock" size={17} />
                      <span>{t("noTimer")}</span>
                    </div>
                  </div>
                  <div className="lobby-grid">
                    <div className="lobby-primary">
                      <section className="panel rooms-panel">
                        <div className="panel-title">
                          <div>
                            <h2>{t("openTables")}</h2>
                            <p>{t("openTablesText")}</p>
                          </div>
                          <span className="live-label">
                            <span className="status-dot" />
                            {t("live")}
                          </span>
                        </div>
                        {snapshot.rooms.length ? (
                          <div className="room-list">
                            <div className="room-list-header">
                              <span>{t("room")}</span>
                              <span>{t("owner")}</span>
                              <span>{t("seats")}</span>
                              <span>{t("status")}</span>
                              <span />
                            </div>
                            {snapshot.rooms.map((r) => (
                              <div className="room-row" key={r.id}>
                                <span className="room-id">
                                  <Icon name="rooms" size={19} />#{r.id}
                                </span>
                                <span className="truncate">{r.owner}</span>
                                <span className="seat-count">
                                  {r.occupied}
                                  <small>/4</small>
                                </span>
                                <span>
                                  <span className={`pill ${r.status}`}>
                                    {t(r.status)}
                                  </span>
                                </span>
                                <button
                                  className="button join-button"
                                  disabled={disabled || r.status !== "waiting"}
                                  onClick={() =>
                                    table.send({
                                      type: "room.join",
                                      roomId: r.id,
                                    })
                                  }
                                >
                                  {t(
                                    r.occupied === 4 ? "watchRoom" : "joinRoom",
                                  )}
                                  <Icon name="arrow" size={16} />
                                </button>
                              </div>
                            ))}
                          </div>
                        ) : (
                          <div className="empty-rooms">
                            <div className="empty-tiles">
                              <Tile tile="m3" language={language} />
                              <Tile tile="s7" language={language} />
                              <Tile tile="p4" language={language} />
                            </div>
                            <h3>{t("noRooms")}</h3>
                            <p>{t("noRoomsText")}</p>
                            <button
                              className="text-button"
                              disabled={disabled}
                              onClick={() =>
                                table.send({ type: "room.create" })
                              }
                            >
                              <Icon name="plus" size={17} />
                              {t("createRoom")}
                            </button>
                          </div>
                        )}
                        <div className="panel-footer">
                          <Icon name="people" size={16} />
                          {t("fourSeats")}
                          <span>·</span>
                          {t("ruleset")}
                        </div>
                      </section>
                      <section className="agent-card">
                        <div className="agent-symbol">
                          <Icon name="bot" size={27} />
                        </div>
                        <div>
                          <h3>{t("agentTitle")}</h3>
                          <p>{t("agentText")}</p>
                          <div className="endpoint">
                            <code>{endpoint}</code>
                            <button
                              className="icon-button"
                              aria-label={t("copy")}
                              title={t("copy")}
                              onClick={async () => {
                                try {
                                  await navigator.clipboard.writeText(endpoint);
                                  setCopied(true);
                                  setTimeout(() => setCopied(false), 1800);
                                } catch {
                                  setCopied(false);
                                }
                              }}
                            >
                              <Icon
                                name={copied ? "check" : "copy"}
                                size={16}
                              />
                            </button>
                            {copied && <small>{t("copied")}</small>}
                          </div>
                        </div>
                      </section>
                    </div>
                    <aside className="lobby-rail">
                      <section className="guide-card">
                        <div className="eyebrow">{t("ruleset")}</div>
                        <h2>{t("handFlow")}</h2>
                        {[1, 2, 3].map((n) => (
                          <div className="guide-step" key={n}>
                            <span>0{n}</span>
                            <div>
                              <h3>{t(`step${n}`)}</h3>
                              <p>{t(`step${n}Text`)}</p>
                            </div>
                          </div>
                        ))}
                        <button
                          className="text-button"
                          onClick={() => setPage("rules")}
                        >
                          {t("readRules")}
                          <Icon name="arrow" size={17} />
                        </button>
                      </section>
                      <div className="quiet-note">
                        <span>慢慢来</span>
                        <p>{t("noTimer")}</p>
                        <div className="note-line" />
                      </div>
                    </aside>
                  </div>
                </>
              ) : page === "records" ? (
                <Records snapshot={snapshot} language={language} />
              ) : (
                <div className="rules-page">
                  <div className="page-heading">
                    <div>
                      <div className="eyebrow">{t("ruleset")}</div>
                      <h1>{t("ruleTitle")}</h1>
                      <p>{t("ruleIntro")}</p>
                    </div>
                  </div>
                  <div className="rules-layout">
                    <nav className="rule-navigation">
                      {rulePages[language].map((rule, index) => (
                        <button
                          className={rulePage === index ? "active" : ""}
                          key={index}
                          onClick={() => setRulePage(index)}
                        >
                          <span>0{index + 1}</span>
                          {rule.title}
                        </button>
                      ))}
                    </nav>
                    <article className="rule-card">
                      <div className="eyebrow">
                        {rulePages[language][rulePage].subtitle}
                      </div>
                      <h2>{rulePages[language][rulePage].title}</h2>
                      <div className="rule-tiles">
                        <Tile tile="m1" language={language} />
                        <Tile tile="m2" language={language} />
                        <Tile tile="m3" language={language} />
                        <span />
                        <Tile tile="p8" language={language} />
                        <Tile tile="p8" language={language} />
                      </div>
                      <p>{rulePages[language][rulePage].text}</p>
                      <div className="rule-detail">
                        {rulePages[language][rulePage].detail}
                      </div>
                      <div className="rule-pagination">
                        <button
                          className="button secondary"
                          disabled={rulePage === 0}
                          onClick={() => setRulePage(rulePage - 1)}
                        >
                          {t("previous")}
                        </button>
                        <span>{rulePage + 1} / 5</span>
                        <button
                          className="button primary"
                          disabled={rulePage === 4}
                          onClick={() => setRulePage(rulePage + 1)}
                        >
                          {t("next")}
                          <Icon name="arrow" size={17} />
                        </button>
                      </div>
                    </article>
                  </div>
                </div>
              )}
            </main>
            <footer className="app-footer">
              <span>Mahjong Agent</span>
              <span>{t("tagline")}</span>
            </footer>
          </div>
        </div>
      )}
    </>
  );
}

function Records({
  snapshot,
  language,
}: {
  snapshot: Snapshot;
  language: Language;
}) {
  const t = (key: string) => translate(language, key);
  const date = (value: string) =>
    new Date(value).toLocaleString(language === "zh" ? "zh-CN" : "en-US", {
      month: "short",
      day: "numeric",
      year: "numeric",
      hour: "2-digit",
      minute: "2-digit",
    });
  return (
    <>
      <div className="page-heading">
        <div>
          <div className="eyebrow">{t("records")}</div>
          <h1>{t("recordsTitle")}</h1>
          <p>{t("recordsText")}</p>
        </div>
        <span className="record-total">
          {String(snapshot.records.length).padStart(2, "0")}
        </span>
      </div>
      {!snapshot.records.length ? (
        <div className="panel empty-records">
          <Icon name="records" size={45} />
          <h2>{t("noRecords")}</h2>
          <p>{t("noRecordsText")}</p>
        </div>
      ) : (
        <div className="records-list">
          {snapshot.records.map((record) => (
            <article className="panel record-card" key={record.id}>
              <div className="record-heading">
                <span className="room-id">#{record.roomId}</span>
                <span className="pill finished">{t("finished")}</span>
                <strong className="record-score">
                  {record.scores[snapshot.username] > 0 ? "+" : ""}
                  {record.scores[snapshot.username]}{" "}
                  <small>{t("points")}</small>
                </strong>
              </div>
              <div className="record-dates">
                <div>
                  <small>{t("created")}</small>
                  <span>{date(record.createdAt)}</span>
                </div>
                <div>
                  <small>{t("ended")}</small>
                  <span>{date(record.endedAt)}</span>
                </div>
                <div>
                  <small>{t("duration")}</small>
                  <span>
                    {Math.floor(record.durationSeconds / 60)}m{" "}
                    {record.durationSeconds % 60}s
                  </span>
                </div>
              </div>
              <div className="record-players">
                <small>{t("played")}</small>
                {record.players.map((name) => (
                  <span
                    key={name}
                    className={
                      record.winners.includes(name) ? "record-winner" : ""
                    }
                  >
                    {record.winners.includes(name) && (
                      <Icon name="trophy" size={14} />
                    )}
                    <strong>{name}</strong>
                    <span>
                      {record.scores[name] > 0 ? "+" : ""}
                      {record.scores[name]}
                    </span>
                  </span>
                ))}
              </div>
              <div className="record-winners">
                {t("winners")}: {record.winners.join(", ") || t("noWinners")}
              </div>
            </article>
          ))}
        </div>
      )}
    </>
  );
}
