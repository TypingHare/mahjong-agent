import { test, expect } from "bun:test";
import { act, deal, key, options, automatic, view } from "../lib/engine.js";
import { evaluate } from "../lib/scoring.js";
const names = ["A", "B", "C", "D"],
  fresh = () => deal(names);
const move = (g, i, action, fields = {}) =>
  act(g, i, { action, key: key(g), ...fields });
const ready = [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 10];
test("four seats, replay-safe clockwise exchange and repeated collision", () => {
  expect(() => deal(names.slice(0, 1))).toThrow();
  const g = deal(names, 2);
  expect(g.players.map((p) => p.hand.length)).toEqual([13, 13, 14, 13]);
  for (let k = 0; k < 2; k++) {
    const token = key(g);
    g.players.forEach((p, i) => {
      p.hand.splice(0, 3, i, i, i);
      move(g, i, "exchange", { tiles: [i, i, i] });
    });
    expect(g.openings.at(-2).reason).toBe("sameExchangeSuit");
    expect(() =>
      act(g, 0, { action: "exchange", key: token, tiles: [0, 0, 0] }),
    ).toThrow();
  }
  g.players.forEach((p, i) => {
    const t = i === 3 ? 10 : i;
    p.hand.splice(0, 3, t, t, t);
    move(g, i, "exchange", { tiles: [t, t, t] });
  });
  expect(g.players[0].received).toEqual([10, 10, 10]);
  g.players.forEach((_, i) => move(g, i, "missing", { missing: 2 }));
  expect(g.turn).toBe(2);
  expect(g.wall.length).toBe(55);
});
test("highest base, root deduction, ties and meld legality", () => {
  const p = { melds: [], missing: 2 };
  expect(
    evaluate(p, [0, 0, 0, 0, 1, 1, 1, 1, 9, 9, 10, 10, 11, 11]).amount,
  ).toBe(32);
  const pure = [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5];
  expect(evaluate(p, pure, "heaven")).toMatchObject({
    pattern: "heaven",
    amount: 64,
  });
  expect(
    evaluate({ ...p, melds: [{ tile: 18, size: 3 }] }, ready.slice(0, 11)),
  ).toBeNull();
});
test("last discard pays all winners before deciding whether to settle the wall", () => {
  const g = fresh();
  g.phase = "discard";
  g.wall = [];
  g.source = "draw";
  g.players[0].hand = [10];
  g.players.slice(1).forEach((p) => {
    p.missing = 2;
    p.hand = [...ready];
  });
  move(g, 0, "discard", { tile: 10 });
  const token = key(g);
  [3, 1, 2].forEach((i) => move(g, i, "win"));
  expect(g.end).toBe("threeWins");
  expect(g.cues.map(({ kind }) => kind)).toEqual([
    "discard",
    "win",
    "win",
    "win",
  ]);
  expect(g.ledger.map((l) => l.amount)).toEqual([1, 1, 1]);
  // The discarder pays all three winners and ends below zero.
  expect(g.players.map((p) => p.score)).toEqual([-3, 1, 1, 1]);
  expect(g.players[0].river).toEqual([10]);
  expect(() => act(g, 2, { action: "win", key: token })).toThrow();
});
test("wall settlement refunds the original payer even after winning", () => {
  const g = fresh();
  g.phase = "discard";
  g.source = "draw";
  g.wall = [];
  const [a, b, c, d] = g.players;
  a.missing = 2;
  a.hand = [18, 18];
  b.hand = [...ready];
  b.missing = 2;
  c.hand = [0];
  c.missing = 2;
  d.win = {};
  d.score = -2;
  a.score = 2;
  g.ledger = [
    { id: 1, type: "kong", from: "D", to: "A", amount: 2, reason: "concealed" },
  ];
  move(g, 0, "discard", { tile: 18 });
  expect(
    g.ledger.slice(1).map((l) => [l.type, l.from, l.to, l.amount]),
  ).toEqual([
    ["refund", "A", "D", 2],
    ["pig", "A", "B", 16],
    ["pig", "A", "C", 16],
    ["ready", "C", "B", 1],
  ]);
  expect(g.ledger[1]).toMatchObject({ refundOf: 1 });
  // A returns the kong payment and pays both pig penalties. D is back at zero.
  expect(g.players.map((p) => p.score)).toEqual([-32, 17, 15, 0]);
});
test("a winner's tiles and pattern stay private until the hand ends", () => {
  const g = fresh();
  g.phase = "discard";
  g.source = "draw";
  g.players[0].hand = [10];
  const [, b] = g.players;
  // B holds three runs and a single 10, next to a concealed kong.
  b.hand = [3, 4, 5, 6, 7, 8, 11, 12, 13, 10];
  b.missing = 2;
  b.melds = [{ tile: 0, size: 4, concealed: true }];
  // C and D get tiles that cannot claim the 10. With dealt tiles one of them
  // could sometimes pung, and then B's win would wait for that answer.
  for (const other of g.players.slice(2))
    other.hand = [18, 19, 20, 21, 22, 23, 24, 25, 26, 18, 19, 20, 21];
  move(g, 0, "discard", { tile: 10 });
  move(g, 1, "win");
  expect(g.phase).not.toBe("finished");
  // Another player and a spectator see that B won, on which tile and for how
  // much, but not B's tiles, pattern or the face of the concealed kong.
  for (const viewer of [0, 2, -1]) {
    const seen = view(g, viewer, 1);
    expect(seen.win).toEqual({
      event: "discard",
      tile: 10,
      source: 0,
      eventId: b.win.eventId,
      amount: b.win.amount,
    });
    expect(seen.hand).toBeUndefined();
    expect(seen.melds).toEqual([{ size: 4, concealed: true }]);
    expect(seen.wins).toEqual([10]);
  }
  // B still sees everything about its own win.
  expect(view(g, 1, 1).win).toBe(b.win);
  expect(view(g, 1, 1).melds).toEqual(b.melds);
});
test("robbed kong preserves the pung and produces only winning payments", () => {
  const g = fresh();
  g.phase = "discard";
  g.source = "draw";
  g.players[0].hand = [10];
  g.players[0].melds = [{ tile: 10, size: 3 }];
  g.players.slice(1).forEach((p) => {
    p.hand = [...ready];
    p.missing = 2;
  });
  move(g, 0, "kong", { tile: 10 });
  move(g, 1, "win");
  move(g, 2, "pass");
  move(g, 3, "pass");
  expect(g.players[0].melds[0].size).toBe(3);
  expect(g.ledger.map((l) => l.amount)).toEqual([2]);
  expect(g.turn).toBe(2);
});
test("complete games keep the table's points at zero and match the ledger", () => {
  for (let r = 0; r < 40; r++) {
    const g = fresh();
    for (let n = 0; n < 500 && g.phase !== "finished"; n++) {
      const i = g.players.findIndex((_, i) => options(g, i).length);
      automatic(g, i);
      // Every payment takes from one player what it gives to another.
      expect(g.players.reduce((s, p) => s + p.score, 0)).toBe(0);
    }
    expect(g.end).toBe("wall");
    // A score is what the ledger gave the player minus what it took.
    for (const p of g.players) {
      const received = g.ledger.filter((l) => l.to === p.name);
      const paid = g.ledger.filter((l) => l.from === p.name);
      const total = (lines) => lines.reduce((sum, l) => sum + l.amount, 0);
      expect(p.score).toBe(total(received) - total(paid));
    }
  }
});

test("all three kong types collect exact payments and replace from the tail", () => {
  for (const type of ["exposed", "concealed", "added"]) {
    const g = fresh();
    g.phase = "discard";
    g.source = "draw";
    g.wall = [25, 26];
    const [a, b, c, d] = g.players;
    for (const p of g.players) {
      p.missing = 2;
      p.hand = [];
    }
    b.win = {};
    if (type === "exposed") {
      a.hand = [4];
      c.hand = [4, 4, 4];
      move(g, 0, "discard", { tile: 4 });
      move(g, 2, "kong");
    } else {
      a.hand = type === "added" ? [4] : [4, 4, 4, 4];
      if (type === "added") a.melds = [{ tile: 4, size: 3 }];
      move(g, 0, "kong", { tile: 4 });
    }
    expect(g.drawn).toBe(26);
    expect(g.cues.slice(-2)).toMatchObject([
      { kind: "kong" },
      { kind: "draw" },
    ]);
    expect(g.wall).toEqual([25]);
    expect(b.score).toBe(0);
    expect(g.ledger.map((l) => [l.from, l.to, l.amount])).toEqual(
      type === "exposed"
        ? [["A", "C", 2]]
        : [
            ["C", "A", type === "added" ? 1 : 2],
            ["D", "A", type === "added" ? 1 : 2],
          ],
    );
  }
});
test("any held tile can be discarded, but winning still requires clearing the missing suit", () => {
  const g = fresh();
  g.phase = "discard";
  g.source = "dealer";
  const p = g.players[0];
  p.hand = [...ready, 10];
  p.missing = 2;
  expect(options(g, 0)).toContain("win");
  p.hand[0] = 18;
  expect(options(g, 0)).not.toContain("win");
  expect(() => move(g, 0, "discard", { tile: 26 })).toThrow();
  const before = g.decisions.length;
  move(g, 0, "discard", { tile: 10 });
  expect(p.hand).toContain(18);
  expect(g.decisions.length).toBe(before + 1);
});
test("heaven and earth are bases; a replacement doubles its structural score", () => {
  for (const [source, seat, event, amount] of [
    ["dealer", 0, "heaven", 32],
    ["draw", 1, "earth", 32],
    ["replacement", 1, "replacement", 2],
  ]) {
    const g = fresh();
    g.phase = "discard";
    g.source = source;
    g.turn = seat;
    g.drawn = source === "dealer" ? null : 10;
    const p = g.players[seat];
    p.hand = [...ready, 10];
    p.draws = 1;
    p.missing = 2;
    move(g, seat, "win");
    expect(p.win).toMatchObject({ event, amount });
    expect(g.ledger.map((l) => l.amount)).toEqual([amount, amount, amount]);
  }
});

test("short tables exchange clockwise and stop with one active player", () => {
  for (const size of [2, 3]) {
    const g = deal(names.slice(0, size), size - 1);
    expect(g.wall.length).toBe(108 - 13 * size - 1);
    for (const [i, p] of g.players.entries()) {
      p.hand.splice(0, 3, i, i, i);
      move(g, i, "exchange", { tiles: [i, i, i] });
    }
    expect(g.openings.length).toBe(1);
    expect(g.players[0].received).toEqual(Array(3).fill(size - 1));
    for (const [i, p] of g.players.entries()) {
      move(g, i, "missing", { missing: 2 });
      p.hand = i === size - 1 ? [10] : [...ready];
    }
    move(g, size - 1, "discard", { tile: 10 });
    for (let i = 0; i < size - 1; i++) move(g, i, "win");
    expect(g.end).toBe("lastPlayer");
    expect(g.ledger).toHaveLength(size - 1);
  }
});
