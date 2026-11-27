import { test, expect } from "bun:test";
import { deal, act, automatic, value, options } from "../lib/engine.js";
test("two through four seats reach settlement on timeouts and conserve points", () => {
  for (let n = 2; n <= 4; n++)
    for (let round = 0; round < 20; round++) {
      const g = deal(["East", "South", "West", "North"].slice(0, n));
      expect(g.wall.length).toBe(108 - 13 * n);
      for (let steps = 0; g.phase !== "finished" && steps < 500; steps++) {
        const i = g.players.findIndex((_, i) => options(g, i).length);
        expect(i).toBeGreaterThanOrEqual(0);
        automatic(g, i);
      }
      expect(g.phase).toBe("finished");
      expect(g.players.reduce((s, p) => s + p.score, 0)).toBe(0);
    }
});
test("invalid exchange leaves hand intact", () => {
  const g = deal(["a", "b"]);
  expect(() => act(g, 0, { action: "exchange", tiles: [0, 9, 18] })).toThrow();
  expect(g.players[0].hand.length).toBe(13);
});
test("seven pairs, missing suit and simultaneous repeat wins", () => {
  const g = deal(["a", "b", "c"]);
  g.phase = "discard";
  g.turn = 0;
  g.drawn = 2;
  g.players[0].hand = [2];
  for (const p of g.players.slice(1)) {
    p.missing = 2;
    p.hand = [0, 0, 1, 1, 2, 3, 3, 4, 4, 5, 5, 6, 6];
    expect(value(p, 2)).toBe(16);
    expect(value({ ...p, missing: 0 }, 2)).toBe(0);
    p.wins = [2];
  }
  act(g, 0, { action: "discard", tile: 2 });
  act(g, 2, { action: "win" });
  act(g, 1, { action: "win" });
  expect(g.players.map((p) => p.score)).toEqual([-32, 16, 16]);
  expect(g.players[1].wins).toEqual([2, 2]);
});
