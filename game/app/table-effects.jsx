import { useEffect, useMemo, useRef, useState } from "react";
import { playSound, playVoice } from "./table-sound";

// What happens on the table is not sent as events: the server sends a full
// snapshot after every change. This file compares each snapshot with the one
// before it to find what just happened (a pung, a kong, a win, payments), and
// draws that on top of the table: a big word, an effect on a canvas, and the
// points each player won or lost.

/** How long the table stays on screen after the round's last move. */
const LINGER_MS = 3600;
/** Pause between two events that arrive in the same snapshot. */
const GAP_MS = 1100;
/** A win on a tile that another player gave: only that player pays. */
const CLAIMED_WINS = ["discard", "afterKong", "rob"];
const REASONS = {
  added: ["Added kong", "补杠"],
  concealed: ["Concealed kong", "暗杠"],
  exposed: ["Exposed kong", "明杠"],
  rob: ["Robbed kong", "抢杠胡"],
  afterKong: ["Post-kong discard", "杠上炮"],
  replacement: ["Replacement draw", "杠上花"],
  discard: ["Discard win", "点炮"],
  self: ["Self-draw", "自摸"],
  heaven: ["Heavenly hand", "天胡"],
  earth: ["Earthly hand", "地胡"],
};

/** The few facts about a snapshot that the next one is compared with. */
function summarize(game) {
  return {
    ledger: game.ledger.length,
    melds: game.players.map((p) => p.melds.map((m) => m.size).join("")),
    wins: game.players.map((p) => Boolean(p.win)),
  };
}

/**
 * List what happened between the summary `before` and the current players and
 * ledger. Each event has a `kind` ("pung", "wind", "rain", "win" or "settle"),
 * usually a `player` name, and the ledger lines it caused as `payments`.
 * An exposed or added kong is "wind" and a concealed one is "rain", after the
 * Sichuan names for them (刮风 and 下雨).
 */
export function tableEvents(before, players, ledger, withMelds = true) {
  const lines = ledger.slice(before.ledger);
  const used = new Set();
  const events = [];
  const take = (type, name) => {
    const found = lines.filter((l) => l.type === type && l.to === name);
    found.forEach((line) => used.add(line));
    return found;
  };
  const kongs = (sizes) => sizes.split("4").length - 1;
  players.forEach((player, i) => {
    const name = player.name;
    const sizes = withMelds
      ? player.melds.map((m) => m.size).join("")
      : before.melds[i];
    const paid = take("kong", name);
    if (paid.length)
      events.push({
        kind: paid[0].reason === "concealed" ? "rain" : "wind",
        reason: paid[0].reason,
        player: name,
        payments: paid,
      });
    else if (kongs(sizes) > kongs(before.melds[i] ?? "")) {
      // A kong that nobody had to pay for.
      const hidden = player.melds.findLast((m) => m.size === 4)?.concealed;
      events.push({
        kind: hidden ? "rain" : "wind",
        reason: hidden ? "concealed" : "exposed",
        player: name,
        payments: [],
      });
    } else if (sizes.length > (before.melds[i] ?? "").length)
      events.push({ kind: "pung", player: name, payments: [] });
    if (!before.wins[i] && player.win)
      events.push({
        kind: "win",
        self: !CLAIMED_WINS.includes(player.win.event),
        reason: player.win.event,
        player: name,
        payments: take("win", name),
      });
  });
  // What is left is the settlement at the end of a round.
  const rest = lines.filter((line) => !used.has(line));
  if (rest.length) events.push({ kind: "settle", payments: rest });
  return events;
}

/**
 * The still picture of a round that just ended: the last table that was seen,
 * with the winners and the payments from the finished round's record.
 */
function finalPicture(game, last) {
  const results = last?.results ?? [];
  const players =
    results.length === game.players.length
      ? game.players.map((player, i) => ({
          ...player,
          win: results[i].win ?? player.win,
        }))
      : game.players;
  const ledger = last?.ledger ?? game.ledger;
  return { ...game, players, ledger, options: [], claim: null };
}

/**
 * Follow a room's snapshots. Returns the game to draw (`shown`), whether it is
 * only a still picture of a round that just ended (`frozen`), and the newest
 * batch of events as `{ id, list }`.
 *
 * When a round ends the server stops sending the game, so the last move could
 * never be seen. This hook keeps the last table on screen for a moment and
 * reads the final events from the finished round's record.
 */
export function useTable(room) {
  const game = room?.game ?? null;
  const last = room?.last ?? null;
  const memory = useRef(null);
  // The last live game of this room. It is remembered while rendering (not in
  // an effect), so the table never leaves the screen between the last
  // snapshot of a round and its still picture.
  const [kept, setKept] = useState(null);
  const [events, setEvents] = useState({ id: 0, list: [] });
  if (game && kept?.game !== game) setKept({ room: room.id, game });
  if (kept && room?.id !== kept.room) setKept(null);
  const ended = !game && kept && kept.room === room?.id ? kept.game : null;
  const picture = useMemo(
    () => ended && finalPicture(ended, last),
    [ended, last],
  );
  useEffect(() => {
    const before = memory.current;
    let list = [];
    if (game) {
      const round = game.key.split("/")[0];
      // The first snapshot of a round (or after a reload, or after a redeal)
      // is only a starting point: what it shows happened earlier.
      if (
        before?.round === round &&
        game.ledger.length >= before.summary.ledger
      )
        list = tableEvents(before.summary, game.players, game.ledger);
      memory.current = { round, summary: summarize(game), game };
    } else if (before) {
      memory.current = null;
      const final = finalPicture(before.game, last);
      list = tableEvents(before.summary, final.players, final.ledger, false);
    }
    if (list.length) setEvents((old) => ({ id: old.id + 1, list }));
  }, [game?.key, Boolean(game), last?.end]);
  useEffect(() => {
    if (!ended) return;
    const timer = setTimeout(() => setKept(null), LINGER_MS);
    return () => clearTimeout(timer);
  }, [ended]);
  return { shown: game ?? picture, frozen: !game && Boolean(picture), events };
}

const between = (low, high) => low + Math.random() * (high - low);

/**
 * A small particle system on one canvas. A particle is an object with
 * `wait` (seconds before it starts), `step(dt)` (move; return false when done)
 * and `draw(ctx)`. The loop runs only while particles exist.
 */
function createStage(canvas) {
  const ctx = canvas.getContext("2d");
  const stage = { width: 1, height: 1, particles: [], running: false };
  let lastTime = 0;
  function fit() {
    const box = canvas.getBoundingClientRect();
    const scale = window.devicePixelRatio || 1;
    stage.width = box.width;
    stage.height = box.height;
    canvas.width = box.width * scale;
    canvas.height = box.height * scale;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
  }
  function frame(now) {
    if (!stage.running) return;
    const dt = Math.min(0.05, (now - lastTime) / 1000);
    lastTime = now;
    ctx.clearRect(0, 0, stage.width, stage.height);
    stage.particles = stage.particles.filter((particle) => {
      if (particle.wait > 0) {
        particle.wait -= dt;
        return true;
      }
      const alive = particle.step(dt);
      if (alive) particle.draw(ctx);
      return alive;
    });
    if (stage.particles.length) requestAnimationFrame(frame);
    else stage.running = false;
  }
  stage.add = (particle) => {
    stage.particles.push(particle);
    if (!stage.running) {
      stage.running = true;
      lastTime = performance.now();
      requestAnimationFrame(frame);
    }
  };
  stage.stop = () => {
    stage.running = false;
    stage.particles = [];
    observer.disconnect();
  };
  const observer = new ResizeObserver(fit);
  observer.observe(canvas);
  fit();
  return stage;
}

/** A circle that grows and fades: the shock of a pung, a raindrop's splash. */
function ring(stage, x, y, color, size, wait = 0) {
  let t = 0;
  stage.add({
    wait,
    step: (dt) => (t += dt) < 0.5,
    draw(ctx) {
      const k = t / 0.5;
      ctx.strokeStyle = color;
      ctx.globalAlpha = 1 - k;
      ctx.lineWidth = 3 * (1 - k) + 1;
      ctx.beginPath();
      ctx.arc(x, y, size * k, 0, 7);
      ctx.stroke();
      ctx.globalAlpha = 1;
    },
  });
}

/** A burst of small squares that fly out and fall: sparks, firecracker paper. */
function sparks(stage, x, y, colors, count, power, wait = 0) {
  for (let i = 0; i < count; i++) {
    const angle = between(0, 6.283);
    const speed = between(0.3, 1) * power;
    const life = between(0.5, 1);
    const color = colors[i % colors.length];
    let px = x,
      py = y,
      vx = Math.cos(angle) * speed,
      vy = Math.sin(angle) * speed,
      t = 0;
    stage.add({
      wait,
      step(dt) {
        t += dt;
        vy += power * 1.4 * dt;
        px += vx * dt;
        py += vy * dt;
        return t < life;
      },
      draw(ctx) {
        ctx.globalAlpha = 1 - t / life;
        ctx.fillStyle = color;
        ctx.fillRect(px - 2, py - 2, 4, 4);
        ctx.globalAlpha = 1;
      },
    });
  }
}

/** Rain over the whole table. Each drop ends in a small splash. */
function rain(stage) {
  const { width, height } = stage;
  const fall = height * 1.5;
  const slant = -width * 0.18;
  for (let i = 0; i < 150; i++) {
    const land = between(height * 0.12, height * 0.98);
    const length = between(0.05, 0.1) * height;
    let x = between(0, width * 1.2),
      y = -length - between(0, height * 0.3);
    stage.add({
      wait: between(0, 1.5),
      step(dt) {
        y += fall * dt;
        x += slant * dt;
        if (y < land) return true;
        ring(stage, x, land, "#cfe9ff", width * 0.02);
        return false;
      },
      draw(ctx) {
        ctx.strokeStyle = "#cfe9ff";
        ctx.globalAlpha = 0.55;
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(x, y);
        ctx.lineTo(x - (slant / fall) * length, y - length);
        ctx.stroke();
        ctx.globalAlpha = 1;
      },
    });
  }
}

/** Wind across the table: wavy streaks, and a few bamboo leaves. */
function wind(stage) {
  const { width, height } = stage;
  for (let i = 0; i < 46; i++) {
    const leaf = i < 16;
    const baseline = between(height * 0.08, height * 0.92);
    const speed = between(0.9, 1.5) * width;
    const sway = between(0.01, 0.04) * height;
    const phase = between(0, 6.3);
    const tail = between(0.08, 0.2) * width;
    const yAt = (x) => baseline + Math.sin((x / width) * 9 + phase) * sway;
    let x = -tail - between(0, width * 0.2),
      t = 0;
    stage.add({
      wait: between(0, 1.1),
      step(dt) {
        t += dt;
        x += speed * dt;
        return x < width + tail;
      },
      draw(ctx) {
        if (leaf) {
          ctx.save();
          ctx.translate(x, yAt(x));
          ctx.rotate(t * 7 + phase);
          ctx.fillStyle = "#9be7c0";
          ctx.globalAlpha = 0.9;
          ctx.beginPath();
          ctx.ellipse(0, 0, width * 0.012, width * 0.0035, 0, 0, 7);
          ctx.fill();
          ctx.restore();
          return;
        }
        ctx.strokeStyle = "#e6fff2";
        ctx.lineWidth = 1.4;
        ctx.globalAlpha = 0.4;
        ctx.beginPath();
        for (let k = 0; k <= 8; k++) {
          const xx = x - (tail * k) / 8;
          if (k) ctx.lineTo(xx, yAt(xx));
          else ctx.moveTo(xx, yAt(xx));
        }
        ctx.stroke();
        ctx.globalAlpha = 1;
      },
    });
  }
}

/** Slow golden rays that turn around a self-drawn win. */
function rays(stage, x, y) {
  const reach = Math.hypot(stage.width, stage.height);
  let t = 0;
  stage.add({
    wait: 0,
    step: (dt) => (t += dt) < 1.5,
    draw(ctx) {
      ctx.save();
      ctx.translate(x, y);
      ctx.rotate(t * 0.6);
      ctx.globalAlpha = 0.22 * Math.sin((Math.PI * t) / 1.5);
      ctx.fillStyle = "#ffe08a";
      for (let k = 0; k < 14; k++) {
        ctx.rotate(6.283 / 14);
        ctx.beginPath();
        ctx.moveTo(0, 0);
        ctx.lineTo(reach, -reach * 0.06);
        ctx.lineTo(reach, reach * 0.06);
        ctx.fill();
      }
      ctx.restore();
    },
  });
}

/** Coins that fly from the payer to the receiver, more for a larger payment. */
function coins(stage, from, to, amount) {
  const { width, height } = stage;
  const count = Math.min(10, 3 + amount * 2);
  for (let i = 0; i < count; i++) {
    const bend = between(-0.18, 0.18) * width;
    const seconds = between(0.55, 0.8);
    let t = 0;
    stage.add({
      wait: 0.45 + i * 0.045,
      step: (dt) => (t += dt) < seconds,
      draw(ctx) {
        const k = t / seconds;
        const eased = k * k * (3 - 2 * k);
        const arc = Math.sin(Math.PI * k);
        const x = from.x + (to.x - from.x) * eased + arc * bend;
        const y = from.y + (to.y - from.y) * eased - arc * height * 0.08;
        ctx.fillStyle = "#f4c95a";
        ctx.beginPath();
        ctx.arc(x, y, width * 0.008, 0, 7);
        ctx.fill();
        ctx.fillStyle = "#fff3c4";
        ctx.beginPath();
        ctx.arc(x - width * 0.002, y - width * 0.002, width * 0.003, 0, 7);
        ctx.fill();
      },
    });
  }
}

/**
 * The layer above the table that shows the newest events. It draws nothing of
 * its own between events, and it never changes the game.
 */
export function TableEffects({ events, tr }) {
  const layer = useRef(null);
  const canvas = useRef(null);
  const stage = useRef(null);
  const timers = useRef(new Set());
  // A batch that arrived before this table was on screen is not replayed.
  const handled = useRef(events.id);

  useEffect(() => {
    stage.current = createStage(canvas.current);
    const pending = timers.current;
    return () => {
      stage.current.stop();
      pending.forEach(clearTimeout);
    };
  }, []);

  useEffect(() => {
    if (events.id === handled.current) return;
    handled.current = events.id;
    events.list.forEach((event, i) => later(() => show(event), i * GAP_MS));
  }, [events.id]);

  function later(run, ms) {
    const timer = setTimeout(() => {
      timers.current.delete(timer);
      if (layer.current) run();
    }, ms);
    timers.current.add(timer);
  }
  const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;

  /** The middle of an element, measured inside the table. */
  function spot(element) {
    const a = element.getBoundingClientRect();
    const b = layer.current.getBoundingClientRect();
    return {
      x: a.left + a.width / 2 - b.left,
      y: a.top + a.height / 2 - b.top,
    };
  }
  function plateOf(name) {
    const board = layer.current.parentElement;
    return [...board.querySelectorAll(".table-plate")].find(
      (plate) => plate.dataset.player === name,
    );
  }
  /** Add an element to the layer and remove it when its animation ends. */
  function flash(className, html, style = "") {
    const element = document.createElement("div");
    element.className = className;
    element.style.cssText = style;
    element.innerHTML = html;
    element.addEventListener("animationend", () => element.remove());
    layer.current.appendChild(element);
  }
  const escape = (text) =>
    String(text).replace(/[&<>"]/g, (c) => "&#" + c.charCodeAt(0) + ";");
  function callout(kind, word, line) {
    flash(
      "table-callout " + kind,
      `<b>${escape(word)}</b>` + (line ? `<span>${escape(line)}</span>` : ""),
    );
  }

  /** Who pays how much, in one short line. */
  function describe(payments) {
    if (!payments.length) return "";
    const payers = [...new Set(payments.map((line) => line.from))];
    const each = payments[0].amount;
    return payers.length === 1
      ? tr(`${payers[0]} pays ${each}`, `${payers[0]} 付 ${each} 分`)
      : tr(
          `${payers.length} players pay ${each} each`,
          `${payers.length} 家各付 ${each} 分`,
        );
  }

  /** Coins fly, then each player's total gain or loss floats over their name. */
  function pay(payments) {
    if (!payments.length) return;
    const net = {};
    for (const line of payments) {
      net[line.from] = (net[line.from] ?? 0) - line.amount;
      net[line.to] = (net[line.to] ?? 0) + line.amount;
      const from = plateOf(line.from),
        to = plateOf(line.to);
      if (from && to && !still())
        coins(stage.current, spot(from), spot(to), line.amount);
    }
    playSound("coins", 0.45);
    later(
      () => {
        const height = layer.current.getBoundingClientRect().height;
        for (const [name, points] of Object.entries(net)) {
          const plate = plateOf(name);
          if (!plate || !points) continue;
          const at = spot(plate);
          flash(
            "table-delta " +
              (points > 0 ? "gain" : "loss") +
              (at.y < height * 0.25 ? " sink" : ""),
            (points > 0 ? "+" : "−") + Math.abs(points),
            `left:${at.x}px;top:${at.y}px`,
          );
        }
      },
      still() ? 0 : 500,
    );
  }

  function show(event) {
    const board = layer.current.parentElement;
    const { width, height } = stage.current;
    const plate = event.player && plateOf(event.player);
    const at = plate ? spot(plate) : { x: width / 2, y: height / 2 };
    const reason = REASONS[event.reason] ? tr(...REASONS[event.reason]) : "";
    const line = [reason, describe(event.payments)].filter(Boolean).join(" · ");
    const weather = (name, ms) => {
      board.classList.add(name);
      later(() => board.classList.remove(name), ms);
    };
    if (event.kind === "pung") {
      const melds = plate
        ?.closest(".table-zone")
        ?.querySelector(".table-melds");
      const hit = melds?.lastElementChild ? spot(melds.lastElementChild) : at;
      if (!still()) {
        ring(stage.current, hit.x, hit.y, "#f4c95a", width * 0.09);
        ring(stage.current, hit.x, hit.y, "#fff3c4", width * 0.05, 0.08);
        sparks(
          stage.current,
          hit.x,
          hit.y,
          ["#f4c95a", "#fff3c4"],
          14,
          width * 0.35,
        );
      }
      playVoice("pung");
      callout("pung", tr("Pung", "碰"), event.player);
    } else if (event.kind === "wind") {
      weather("is-windy", 2000);
      if (!still()) wind(stage.current);
      playSound("wind");
      playVoice("kong");
      callout("wind", tr("Wind", "刮风"), line);
    } else if (event.kind === "rain") {
      weather("is-wet", 2400);
      if (!still()) rain(stage.current);
      playSound("rain");
      playVoice("kong");
      callout("rain", tr("Rain", "下雨"), line);
    } else if (event.kind === "win") {
      if (event.self) {
        if (!still()) {
          rays(stage.current, at.x, at.y);
          sparks(
            stage.current,
            at.x,
            at.y,
            ["#ffe08a", "#fff3c4"],
            40,
            width * 0.5,
          );
        }
        playVoice("self");
        callout("win", tr("Self-draw", "自摸"), line);
      } else {
        // Firecrackers go off in the middle, where the winning tile lies.
        const colors = ["#ff5a36", "#ffcf5a", "#fff3c4"];
        if (!still())
          for (let k = 0; k < 4; k++)
            sparks(
              stage.current,
              width * between(0.42, 0.58),
              height * between(0.4, 0.56),
              colors,
              22,
              width * 0.4,
              k * 0.16,
            );
        playSound("firecrackers");
        playVoice("win");
        callout("win", tr("Win", "胡"), line);
      }
    } else if (event.kind === "settle")
      callout("settle", tr("Settlement", "结算"), "");
    pay(event.payments);
  }

  return (
    <div className="table-effects" ref={layer} aria-hidden="true">
      <canvas ref={canvas} />
    </div>
  );
}
