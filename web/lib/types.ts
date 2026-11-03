export type Language = "en" | "zh";
export type Suit = "m" | "p" | "s";
export type Tile = `${Suit}${number}`;
export type PlayerKind = "human" | "agent";
export type ActionType =
  "chooseSuit" | "discard" | "pong" | "kong" | "hu" | "pass";
export interface Action {
  type: ActionType;
  tile?: Tile;
  suit?: Suit;
}
export interface LegalAction {
  type: ActionType;
  tiles?: Tile[];
  suits?: Suit[];
}
export interface Meld {
  type: "pong" | "kong";
  tile: Tile;
  concealed: boolean;
  from?: string;
}
export interface Discard {
  tile: Tile;
  username: string;
  claimed: string[];
}
export interface GameEvent {
  id: number;
  type: string;
  actor?: string;
  tile?: Tile;
  points?: number;
  target?: string;
}
export interface Win {
  username: string;
  from?: string;
  tile: Tile;
  fan: number;
  points: number;
  patterns: string[];
}
export interface PlayerState {
  username: string;
  seat: number;
  hand: Tile[];
  melds: Meld[];
  missingSuit: Suit | null;
  won: boolean;
  score: number;
  passedHu: boolean;
  lastDraw: Tile | null;
  afterKong: boolean;
}
export interface Reaction {
  kind: "discard" | "addedKong";
  tile: Tile;
  from: string;
  eligible: Record<string, ActionType[]>;
  replies: Record<string, ActionType>;
  afterKong: boolean;
}
export interface KongPayment {
  to: string;
  from: string;
  points: number;
  refunded: boolean;
  group: number;
}
export interface Game {
  id: string;
  startedAt: string;
  endedAt: string | null;
  phase: "selecting" | "discard" | "reaction" | "finished";
  players: PlayerState[];
  wall: Tile[];
  turn: number;
  discards: Discard[];
  reaction: Reaction | null;
  wins: Win[];
  events: GameEvent[];
  revision: number;
  payments: KongPayment[];
  endReason: "bloodBattle" | "wall" | null;
}
export interface Room {
  id: string;
  owner: string;
  createdAt: string;
  seats: (string | null)[];
  members: string[];
  game: Game | null;
}
export interface User {
  username: string;
  sessionId: string;
  kind: PlayerKind;
}
export interface GameRecord {
  id: string;
  roomId: string;
  createdAt: string;
  startedAt: string;
  endedAt: string;
  durationSeconds: number;
  players: string[];
  winners: string[];
  scores: Record<string, number>;
  reason: "bloodBattle" | "wall";
}
export interface Database {
  version: 1;
  users: User[];
  rooms: Room[];
  records: GameRecord[];
}
export interface RoomSummary {
  id: string;
  owner: string;
  createdAt: string;
  occupied: number;
  spectators: number;
  status: "waiting" | "playing" | "finished";
}
export interface PlayerView extends Omit<
  PlayerState,
  "hand" | "melds" | "passedHu" | "lastDraw" | "afterKong"
> {
  hand: Tile[] | null;
  handCount: number;
  online: boolean;
  melds: (Omit<Meld, "tile"> & { tile: Tile | null })[];
  lastDraw: Tile | null;
}
export interface GameView {
  id: string;
  phase: Game["phase"];
  startedAt: string;
  endedAt: string | null;
  remaining: number;
  turn: string;
  players: PlayerView[];
  discards: Discard[];
  reaction: { tile: Tile; from: string; kind: Reaction["kind"] } | null;
  wins: Win[];
  events: GameEvent[];
  revision: number;
  endReason: Game["endReason"];
  actions: LegalAction[];
}
export interface RoomView extends Omit<Room, "game" | "members"> {
  members: { username: string; kind: PlayerKind; online: boolean }[];
  game: GameView | null;
}
export interface Snapshot {
  type: "state";
  username: string;
  kind: PlayerKind;
  rooms: RoomSummary[];
  room: RoomView | null;
  records: GameRecord[];
  onlineCount: number;
}
export type ServerMessage =
  | Snapshot
  | { type: "welcome"; username: string; sessionId: string }
  | { type: "error"; code: string; message: string }
  | { type: "ping" }
  | { type: "pong" };
