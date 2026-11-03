import type { Suit, Tile } from "./types";

export const SUITS: Suit[] = ["m", "p", "s"];
export const TILES = SUITS.flatMap((suit) =>
  Array.from({ length: 9 }, (_, i) => `${suit}${i + 1}` as Tile),
);
export const suitOf = (tile: Tile): Suit => tile[0] as Suit;
export const tileIndex = (tile: Tile) =>
  SUITS.indexOf(suitOf(tile)) * 9 + Number(tile[1]) - 1;
export const sortTiles = (tiles: Tile[]) =>
  [...tiles].sort((a, b) => tileIndex(a) - tileIndex(b));
export const tileName = (tile: Tile, language: "en" | "zh" = "en") => {
  const names =
    language === "zh"
      ? { m: "万", p: "筒", s: "条" }
      : { m: "Characters", p: "Dots", s: "Bamboo" };
  return `${tile[1]} ${names[suitOf(tile)]}`;
};
export const isTile = (value: unknown): value is Tile =>
  typeof value === "string" && /^[mps][1-9]$/.test(value);
