import { useEffect, useRef, useState } from "react";
import { playSound, playVoice } from "./table-sound";

// Table talk: what players say, and what they toss at each other. None of it
// changes the game. The server sends the recent lines with every snapshot
// (`room.talk`), each with a sequence number; this file shows the lines it has
// not shown yet, as a speech bubble or as something flying across the table.

/** What can be tossed: its name on the server, its picture, and its label. */
export const TOSSES = [
  ["tomato", "🍅", "Throw a tomato", "丢番茄"],
  ["tea", "🍵", "Pour tea", "倒茶"],
  ["coffee", "☕", "Pour coffee", "倒咖啡"],
  ["flower", "🌹", "Send a flower", "送花"],
];
/**
 * Lines a player can say with one tap, in English and Chinese. Each one is
 * also spoken: line number i has the clip `line-i` (see tools/make-voice.sh,
 * which repeats the Chinese lines in this order).
 */
const QUICK_LINES = [
  ["Hurry up!", "搞快点嘛！"],
  ["No rush, take your time.", "莫慌，慢慢来。"],
  ["Nicely played!", "打得好！"],
  ["Lucky you!", "手气不错哦！"],
  ["Oops, that was my tile.", "哎呀，点炮了。"],
  ["One more round!", "再来一局！"],
];
/** The longest line the server accepts, in characters. */
const TALK_LENGTH = 40;
/** How long something tossed is in the air. */
const FLIGHT_MS = 650;
/** Pause between two lines that arrive in the same snapshot. */
const GAP_MS = 250;

/** How many lines the chat panel keeps. The server sends only the newest. */
const CHAT_KEPT = 60;

/**
 * The chat panel beside the table: what was said and tossed, the quick lines,
 * and a field for a line of one's own. `talk` is `room.talk`; the panel adds
 * the lines it has not seen yet to its own, longer list. `name` is the viewer.
 * Only a seated player gets `onSay(text)`; without it the panel is read-only.
 * Each line also appears as a bubble next to its player (see `TableSocial`).
 */
export function ChatPanel({ talk, name, onSay, tr }) {
  const [lines, setLines] = useState([]);
  const [text, setText] = useState("");
  const list = useRef(null);
  const newest = talk.at(-1)?.sequence ?? 0;

  useEffect(() => {
    setLines((old) => {
      const last = old.at(-1)?.sequence ?? 0;
      // A smaller number means the server started again: start again too.
      if (newest < last) return talk;
      const fresh = talk.filter((line) => line.sequence > last);
      return fresh.length ? [...old, ...fresh].slice(-CHAT_KEPT) : old;
    });
  }, [newest]);
  // Keep the newest line in view.
  useEffect(() => {
    if (list.current) list.current.scrollTop = list.current.scrollHeight;
  }, [lines]);

  const say = (line) => {
    if (line.trim()) onSay(line.trim());
    setText("");
  };
  return (
    <div className="chat-panel" role="group" aria-label={tr("Chat", "聊天")}>
      <div className="chat-inner">
        <h2>{tr("Chat", "聊天")}</h2>
        <ul className="chat-lines" ref={list} aria-live="polite">
          {!lines.length && (
            <li className="chat-empty">
              {tr("Nobody has said anything yet.", "还没有人说话。")}
            </li>
          )}
          {lines.map((line) => {
            if (line.kind === "toss") {
              const toss = TOSSES.find(([item]) => item === line.item);
              return (
                <li key={line.sequence} className="chat-note">
                  {tr(
                    `${line.from} → ${line.to}: ${toss?.[2] ?? line.item}`,
                    `${line.from} 向 ${line.to}${toss?.[3] ?? line.item}`,
                  )}{" "}
                  {toss?.[1]}
                </li>
              );
            }
            return (
              <li
                key={line.sequence}
                className={line.from === name ? "chat-mine" : undefined}
              >
                <small>{line.from}</small>
                <p>{line.text}</p>
              </li>
            );
          })}
        </ul>
        {onSay ? (
          <>
            <div className="talk-lines">
              {QUICK_LINES.map((line) => (
                <button
                  key={line[0]}
                  type="button"
                  onClick={() => say(tr(...line))}
                >
                  {tr(...line)}
                </button>
              ))}
            </div>
            <form
              className="talk-form"
              onSubmit={(e) => {
                e.preventDefault();
                say(text);
              }}
            >
              <input
                value={text}
                maxLength={TALK_LENGTH}
                aria-label={tr("Your line", "想说的话")}
                placeholder={tr("Say something…", "说点什么…")}
                onChange={(e) => setText(e.target.value)}
              />
              <button className="primary">{tr("Send", "发送")}</button>
            </form>
          </>
        ) : (
          <p className="chat-closed">
            {tr(
              "Only seated players can talk during a round.",
              "只有在座的玩家能在对局中发言。",
            )}
          </p>
        )}
      </div>
    </div>
  );
}

/**
 * The layer on top of the table that shows table talk. `talk` is `room.talk`:
 * the recent lines, each `{ sequence, from, kind, text | item, to }`.
 */
export function TableSocial({ talk }) {
  const layer = useRef(null);
  const timers = useRef(new Set());
  // The newest sequence number that was handled; null before the first look.
  const seen = useRef(null);
  const newest = talk.at(-1)?.sequence ?? 0;

  useEffect(() => {
    const pending = timers.current;
    return () => pending.forEach(clearTimeout);
  }, []);

  useEffect(() => {
    const before = seen.current;
    seen.current = newest;
    // The first look is only a starting point: those lines are old. A smaller
    // number means the server started again, which is a new starting point.
    if (before == null || newest < before) return;
    talk
      .filter((line) => line.sequence > before)
      .forEach((line, i) => later(() => show(line), i * GAP_MS));
  }, [newest]);

  function later(run, ms) {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      if (layer.current) run();
    }, ms);
    timers.current.add(timer);
  }
  const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  function plateOf(name) {
    const board = layer.current.parentElement;
    return [...board.querySelectorAll(".table-plate")].find(
      (plate) => plate.dataset.player === name,
    );
  }
  /** The middle of a player's portrait, measured inside the table. */
  function spot(plate) {
    const a = (
      plate.querySelector(".plate-avatar") ?? plate
    ).getBoundingClientRect();
    const b = layer.current.getBoundingClientRect();
    return {
      x: a.left + a.width / 2 - b.left,
      y: a.top + a.height / 2 - b.top,
    };
  }
  /** Put an element on the layer at a point. `text` is shown as plain text. */
  function place(className, at, text = "") {
    const element = document.createElement("div");
    element.className = className;
    element.textContent = text;
    element.style.left = at.x + "px";
    element.style.top = at.y + "px";
    layer.current.appendChild(element);
    return element;
  }
  /** The same, for an element whose own animation ends its life. */
  function flash(className, at, text) {
    const element = place(className, at, text);
    element.addEventListener("animationend", (e) => {
      if (e.target === element) element.remove();
    });
  }

  function show(line) {
    const from = plateOf(line.from);
    if (!from) return;
    if (line.kind === "say") {
      // The bubble opens towards the middle of the table.
      const side = ["south", "north", "east", "west"].find((name) =>
        from.closest(".table-zone")?.classList.contains(name),
      );
      flash("table-bubble " + side, spot(from), line.text);
      playSound("pop");
      // A quick line is also spoken, whichever language it was sent in.
      const quick = QUICK_LINES.findIndex((pair) => pair.includes(line.text));
      if (quick !== -1) playVoice("line-" + quick, 0.15);
    } else if (line.kind === "toss") {
      const to = plateOf(line.to);
      const picture = TOSSES.find(([item]) => item === line.item)?.[1];
      if (!to || !picture) return;
      const start = spot(from);
      const end = spot(to);
      if (still()) return land(line.item, picture, to, end);
      // Fly in an arc: up in the middle of the way, spinning.
      const flying = place("table-toss", start, picture);
      const dx = end.x - start.x;
      const dy = end.y - start.y;
      const lift = Math.max(40, Math.hypot(dx, dy) * 0.3);
      playSound("whoosh");
      flying.animate(
        [
          { transform: "translate(0, 0) scale(0.6) rotate(0deg)" },
          {
            transform: `translate(${dx / 2}px, ${dy / 2 - lift}px) scale(1.4) rotate(200deg)`,
          },
          { transform: `translate(${dx}px, ${dy}px) scale(1) rotate(360deg)` },
        ],
        { duration: FLIGHT_MS, easing: "ease-in-out" },
      ).onfinish = () => {
        flying.remove();
        if (layer.current) land(line.item, picture, to, end);
      };
    }
  }

  /** What happens where the tossed thing arrives. */
  function land(item, picture, plate, at) {
    const portrait = plate.querySelector(".plate-avatar");
    if (portrait) {
      portrait.classList.add("hit-" + item);
      later(() => portrait.classList.remove("hit-" + item), 1200);
    }
    if (item === "flower") {
      flash("table-landing", at, picture);
      [-1, 0, 1].forEach((k) =>
        later(
          () => flash("table-heart", { x: at.x + k * 14, y: at.y }, "💗"),
          120 + (k + 1) * 140,
        ),
      );
      playSound("chime");
    } else {
      // A tomato bursts; a cup spills a little of what is in it.
      flash("table-splat " + item, at);
      flash("table-landing", at, picture);
      playSound(item === "tomato" ? "splat" : "pour");
    }
  }

  return <div className="table-social" ref={layer} aria-hidden="true" />;
}
