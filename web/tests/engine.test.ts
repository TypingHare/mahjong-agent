import { describe, expect, test } from "bun:test";
import {
  act,
  canWin,
  createGame,
  legalActions,
  scoreHand,
} from "../lib/engine";
import type { Game, PlayerState, Tile } from "../lib/types";

const tiles = (text: string) => text.split(" ") as Tile[];
function player(text: string, username = "A"): PlayerState {
  return {
    username,
    seat: 0,
    hand: tiles(text),
    melds: [],
    missingSuit: "s",
    won: false,
    score: 0,
    passedHu: false,
    lastDraw: null,
    afterKong: false,
  };
}
function fixture(names = ["A", "B", "C", "D"]): Game {
  const game = createGame(names);
  for (const p of game.players) {
    p.missingSuit = "s";
    p.hand = tiles("m1 m2 m4 m5 m7 m8 p1 p2 p4 p5 p7 p8 s1");
  }
  game.phase = "discard";
  game.turn = 0;
  game.wall = tiles("p9 p8 p7 p6");
  return game;
}

describe("Sichuan hand rules", () => {
  test("deals a 108-tile wall, thirteen per player, and waits for all missing suits", () => {
    const game = createGame(["A", null, "B", null]);
    expect(game.wall.length).toBe(82);
    expect(game.players.map((p) => p.hand.length)).toEqual([13, 13]);
    act(game, "A", { type: "chooseSuit", suit: "m" });
    expect(game.phase).toBe("selecting");
    act(game, "B", { type: "chooseSuit", suit: "p" });
    expect(game.players[0].hand.length).toBe(14);
    expect(game.wall.length).toBe(81);
    expect(
      game.events.filter((e) => e.type === "draw").every((e) => !e.tile),
    ).toBe(true);
  });
  test("recognizes standard hands and seven pairs, without sequence wrap or the missing suit", () => {
    expect(canWin(player("m1 m2 m3 m4 m5 m6 p1 p2 p3 p7 p8 p9 m9 m9"))).toBe(
      true,
    );
    expect(canWin(player("m1 m1 m2 m2 m3 m3 p1 p1 p2 p2 p3 p3 p4 p4"))).toBe(
      true,
    );
    expect(canWin(player("m1 m2 m3 m4 m5 m6 p1 p2 p3 s7 s8 s9 m9 m9"))).toBe(
      false,
    );
    expect(canWin(player("m8 m9 p1 m4 m5 m6 p1 p2 p3 p7 p8 p9 m9 m9"))).toBe(
      false,
    );
    expect(canWin(player("m1 m1"))).toBe(false);
  });
  test("forces the missing suit and rejects spectators, wrong turns and chow", () => {
    const game = fixture();
    game.players[0].hand.push("m9");
    expect(legalActions(game, "A")[0].tiles).toEqual(["s1"]);
    expect(() => act(game, "A", { type: "discard", tile: "m9" })).toThrow();
    expect(() => act(game, "spectator", { type: "hu" })).toThrow();
    expect(() => act(game, "B", { type: "discard", tile: "s1" })).toThrow();
    expect(legalActions(game, "A").map((a) => a.type)).toEqual(["discard"]);
  });
  test("scores seven pairs, full flush and roots with a three-fan cap", () => {
    const p = player("m1 m1 m1 m1 m2 m2 m3 m3 m4 m4 m5 m5 m6 m6");
    const score = scoreHand(p, p.hand);
    expect(score.fan).toBe(3);
    expect(score.points).toBe(8);
    expect(score.patterns).toContain("sevenPairs");
    expect(score.patterns).toContain("root");
  });
});
describe("claims and blood battle", () => {
  test("treats JavaScript property names as ordinary usernames, including after JSON restore", () => {
    let game = fixture(["constructor", "__proto__", "toString"]);
    game.players[0].hand = tiles("p9 m1 m2 m3 m4 m5 m6 m7 m8 p1 p2 p3 p4 p5");
    game.players[1].hand = tiles("m1 m2 m3 m4 m5 m6 p1 p2 p3 p6 p7 p8 p9");
    act(game, "constructor", { type: "discard", tile: "p9" });
    game = JSON.parse(JSON.stringify(game));
    expect(legalActions(game, "toString")).toEqual([]);
    expect(legalActions(game, "__proto__").map((a) => a.type)).toContain("hu");
    act(game, "__proto__", { type: "hu" });
    expect(game.wins[0].username).toBe("__proto__");
  });
  test("pong takes the turn without drawing and marks the discard as claimed", () => {
    const game = fixture();
    game.players[0].hand.push("p9");
    game.players[1].hand = tiles("p9 p9 m1 m2 m4 m5 m7 m8 p2 p3 p4 p5 p6");
    act(game, "A", { type: "discard", tile: "s1" });
    // Set up a legal next turn with a clean discarder.
    game.phase = "discard";
    game.turn = 0;
    game.players[0].hand = tiles("p9 m1 m2 m3 m4 m5 m6 m7 m8 p1 p2 p3 p4 p5");
    const wallLength = game.wall.length;
    act(game, "A", { type: "discard", tile: "p9" });
    expect(legalActions(game, "B").map((a) => a.type)).toContain("pong");
    act(game, "B", { type: "pong" });
    expect(game.turn).toBe(1);
    expect(game.wall.length).toBe(wallLength);
    expect(game.players[1].melds[0].type).toBe("pong");
    expect(game.discards.at(-1)!.claimed).toEqual(["B"]);
  });
  test("collects simultaneous wins before lower-priority pong and continues past winners", () => {
    const game = fixture();
    game.players[0].hand = tiles("p9 m1 m2 m3 m4 m5 m6 m7 m8 p1 p2 p3 p4 p5");
    for (const p of [game.players[1], game.players[2]])
      p.hand = tiles("m1 m2 m3 m4 m5 m6 p1 p2 p3 p6 p7 p8 p9");
    game.players[3].hand = tiles("p9 p9 m1 m2 m4 m5 m7 m8 p2 p3 p4 p5 p6");
    act(game, "A", { type: "discard", tile: "p9" });
    act(game, "D", { type: "pong" });
    expect(game.phase).toBe("reaction");
    act(game, "B", { type: "hu" });
    expect(game.phase).toBe("reaction");
    act(game, "C", { type: "hu" });
    expect(game.wins.map((w) => w.username)).toEqual(["B", "C"]);
    expect(game.players[3].melds.length).toBe(0);
    expect(game.turn).toBe(3);
    expect(game.players.reduce((n, p) => n + p.score, 0)).toBe(0);
  });
  test("allows robbing an added kong without paying for that kong", () => {
    const game = fixture(["A", "B"]);
    game.players[0].hand = tiles("p9 m1 m2 m3 m4 m5 m6 m7 m8 p1 p1");
    game.players[0].lastDraw = "p9";
    game.players[0].melds = [
      { type: "pong", tile: "p9", concealed: false, from: "B" },
    ];
    game.players[1].hand = tiles("m1 m2 m3 m4 m5 m6 p1 p2 p3 p6 p7 p8 p9");
    act(game, "A", { type: "kong", tile: "p9" });
    expect(game.reaction?.kind).toBe("addedKong");
    act(game, "B", { type: "hu" });
    expect(game.phase).toBe("finished");
    expect(game.payments.length).toBe(0);
    expect(game.players[0].melds[0].type).toBe("pong");
    expect(game.wins[0].patterns).toContain("robbingKong");
  });
  test("concealed kong hides its identity in events, pays active opponents, and draws a replacement", () => {
    const game = fixture(["A", "B"]);
    game.players[0].hand = tiles("m1 m1 m1 m1 m4 m5 m6 m7 m8 p1 p2 p3 p4 p5");
    act(game, "A", { type: "kong", tile: "m1" });
    expect(game.players[0].melds[0].concealed).toBe(true);
    expect(game.players[0].hand.length).toBe(11);
    expect(game.players[0].score).toBe(2);
    expect(
      game.events.find((e) => e.type === "concealedKong")?.tile,
    ).toBeUndefined();
  });
  test("passing a win is remembered until the next draw", () => {
    const game = fixture(["A", "B", "C"]);
    game.players[0].hand = tiles("p9 m1 m2 m3 m4 m5 m6 m7 m8 p1 p2 p3 p4 p5");
    game.players[2].hand = tiles("m1 m2 m3 m4 m5 m6 p1 p2 p3 p6 p7 p8 p9");
    act(game, "A", { type: "discard", tile: "p9" });
    act(game, "C", { type: "pass" });
    expect(game.players[2].passedHu).toBe(true);
    act(game, "B", { type: "discard", tile: "s1" });
    expect(game.players[2].passedHu).toBe(false);
  });
  test("wall exhaustion settles missing-suit and ready-hand payments without inventing a winner", () => {
    const game = fixture(["A", "B"]);
    game.wall = [];
    game.players[0].hand = tiles("m1 m2 m4 m5 m7 m8 p1 p2 p4 p5 p7 p8 s1 s2");
    game.players[1].hand = tiles("m1 m2 m3 m4 m5 m6 p1 p2 p3 p6 p7 p8 p9");
    act(game, "A", { type: "discard", tile: "s1" });
    expect(game.phase).toBe("finished");
    expect(game.endReason).toBe("wall");
    expect(game.wins).toEqual([]);
    expect(game.players[0].score).toBe(-8);
    expect(game.players[1].score).toBe(8);
  });
});
