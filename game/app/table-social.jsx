import { useEffect, useRef, useState } from "react";
import { playSound } from "./table-sound";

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
/** Lines a player can say with one tap, in English and Chinese. */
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

/**
 * The viewer's own talk button, next to their name plate. It opens a small
 * panel with the quick lines and a field for a line of their own.
 */
export function TalkBox({ onSay, tr }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const say = (line) => {
    if (line.trim()) onSay(line.trim());
    setText("");
    setOpen(false);
  };
  return (
    <div
      className="table-talk"
      onKeyDown={(e) => e.key === "Escape" && setOpen(false)}
    >
      <button
        type="button"
        className="talk-toggle"
        aria-expanded={open}
        aria-label={tr("Say something", "说句话")}
        title={tr("Say something", "说句话")}
        onClick={() => setOpen(!open)}
      >
        💬
      </button>
      {open && (
        <div className="talk-panel">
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
              autoFocus
              aria-label={tr("Your line", "想说的话")}
              placeholder={tr("Say something…", "说点什么…")}
              onChange={(e) => setText(e.target.value)}
            />
            <button className="primary">{tr("Send", "发送")}</button>
          </form>
        </div>
      )}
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
