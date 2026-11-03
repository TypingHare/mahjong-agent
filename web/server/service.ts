import { randomInt, randomUUID } from "node:crypto";
import { act, createGame, GameError, legalActions } from "../lib/engine";
import type {
  Action,
  GameView,
  Room,
  RoomSummary,
  Snapshot,
  User,
} from "../lib/types";
import { Store } from "./store";

export const COOKIE = "mahjong-agent-session-id";
export function validUsername(value: unknown): string {
  if (
    typeof value !== "string" ||
    !/^[\p{L}\p{N}_-]{2,24}$/u.test(value.trim())
  )
    throw new GameError("invalidUsername");
  return value.trim().normalize("NFC");
}
export class Service {
  online = new Set<string>();
  reservations = new Map<string, number>();
  constructor(public store: Store) {}
  user(token: unknown) {
    return this.store.data.users.find(
      (u) => typeof token === "string" && u.sessionId === token,
    );
  }
  memberRoom(username: string) {
    return this.store.data.rooms.find((r) => r.members.includes(username));
  }
  busy(username: string) {
    return (
      this.online.has(username) ||
      (this.reservations.get(username) ?? 0) > Date.now()
    );
  }
  login(input: unknown) {
    const username = validUsername(input);
    const existing = this.store.data.users.find(
      (u) => u.username.toLocaleLowerCase() === username.toLocaleLowerCase(),
    );
    if (existing?.kind === "agent") throw new GameError("agentUsername");
    if (this.busy(existing?.username ?? username))
      throw new GameError("usernameInUse");
    const user =
      existing ??
      this.store.transaction(() => {
        const newUser: User = {
          username,
          sessionId: randomUUID(),
          kind: "human",
        };
        this.store.data.users.push(newUser);
        return newUser;
      });
    // Reserve between HTTP login and WebSocket hello to close the duplicate-login race.
    this.reservations.set(user.username, Date.now() + 5000);
    return user;
  }
  connect(token: unknown) {
    const user = this.user(token);
    if (!user) throw new GameError("invalidSession");
    if (this.online.has(user.username)) throw new GameError("usernameInUse");
    this.online.add(user.username);
    this.reservations.delete(user.username);
    return user;
  }
  agentJoin(input: Record<string, unknown>) {
    const username = validUsername(input.username);
    let user = this.store.data.users.find(
      (u) => u.username.toLocaleLowerCase() === username.toLocaleLowerCase(),
    );
    if (user && (user.kind !== "agent" || user.sessionId !== input.sessionId))
      throw new GameError("invalidSession");
    if (this.online.has(user?.username ?? username))
      throw new GameError("usernameInUse");
    this.store.transaction(() => {
      if (!user) {
        user = { username, sessionId: randomUUID(), kind: "agent" };
        this.store.data.users.push(user);
      }
      const current = this.memberRoom(user.username);
      if (current) {
        if (current.id !== input.roomId) throw new GameError("alreadyInRoom");
      } else this.join(user, String(input.roomId), true);
    });
    this.online.add(user!.username);
    return user!;
  }
  summaries(): RoomSummary[] {
    return this.store.data.rooms.map((r) => ({
      id: r.id,
      owner: r.owner,
      createdAt: r.createdAt,
      occupied: r.seats.filter(Boolean).length,
      spectators: r.members.length - r.seats.filter(Boolean).length,
      status: !r.game
        ? "waiting"
        : r.game.phase === "finished"
          ? "finished"
          : "playing",
    }));
  }
  private join(user: User, roomId: string, agent = false) {
    if (this.memberRoom(user.username)) throw new GameError("alreadyInRoom");
    const room = this.store.data.rooms.find((r) => r.id === roomId);
    if (!room) throw new GameError("roomNotFound");
    if (room.game) throw new GameError("gameStarted");
    const seat = room.seats.indexOf(null);
    if (agent && seat < 0) throw new GameError("roomFull");
    room.members.push(user.username);
    if (seat >= 0) room.seats[seat] = user.username;
    if (
      user.kind === "human" &&
      !this.store.data.users.some(
        (u) => u.username === room.owner && u.kind === "human",
      )
    )
      room.owner = user.username;
  }
  command(user: User, input: Record<string, unknown>) {
    this.store.transaction(() => {
      const room = this.memberRoom(user.username);
      if (input.type === "room.create") {
        if (user.kind !== "human") throw new GameError("humanOnly");
        if (room) throw new GameError("alreadyInRoom");
        if (this.store.data.rooms.length >= 9000)
          throw new GameError("roomLimit");
        let id: string;
        do {
          id = String(randomInt(1000, 10000));
        } while (this.store.data.rooms.some((r) => r.id === id));
        this.store.data.rooms.push({
          id,
          owner: user.username,
          createdAt: new Date().toISOString(),
          seats: [user.username, null, null, null],
          members: [user.username],
          game: null,
        });
        return;
      }
      if (input.type === "room.join") {
        this.join(user, String(input.roomId), user.kind === "agent");
        return;
      }
      if (!room) throw new GameError("notInRoom");
      const playing = room.game && room.game.phase !== "finished";
      if (input.type === "room.leave") {
        if (playing && room.seats.includes(user.username))
          throw new GameError("cannotLeave");
        room.seats = room.seats.map((n) => (n === user.username ? null : n));
        room.members = room.members.filter((n) => n !== user.username);
        if (!room.members.length)
          this.store.data.rooms = this.store.data.rooms.filter(
            (r) => r !== room,
          );
        else if (room.owner === user.username)
          room.owner =
            room.members.find((n) =>
              this.store.data.users.some(
                (u) => u.username === n && u.kind === "human",
              ),
            ) ?? room.members[0];
      } else if (input.type === "room.seat") {
        if (room.game) throw new GameError("gameStarted");
        if (input.seat === null)
          room.seats = room.seats.map((n) => (n === user.username ? null : n));
        else {
          const seat = input.seat;
          if (
            typeof seat !== "number" ||
            !Number.isInteger(seat) ||
            seat < 0 ||
            seat > 3 ||
            room.seats[seat]
          )
            throw new GameError("seatTaken");
          room.seats = room.seats.map((n) => (n === user.username ? null : n));
          room.seats[seat] = user.username;
        }
      } else if (input.type === "game.start") {
        if (room.owner !== user.username || user.kind !== "human")
          throw new GameError("ownerOnly");
        if (room.game) throw new GameError("gameStarted");
        if (room.seats.filter(Boolean).some((n) => !this.online.has(n!)))
          throw new GameError("playersOffline");
        room.game = createGame(room.seats);
      } else if (input.type === "game.action") {
        if (!room.game) throw new GameError("noGame");
        if (input.revision !== room.game.revision)
          throw new GameError("staleAction");
        if (!input.action || typeof input.action !== "object")
          throw new GameError("invalidMessage");
        act(room.game, user.username, input.action as Action);
        this.record(room);
      } else throw new GameError("invalidMessage");
    });
  }
  private record(room: Room) {
    const game = room.game!;
    if (!game.endedAt || this.store.data.records.some((r) => r.id === game.id))
      return;
    this.store.data.records.push({
      id: game.id,
      roomId: room.id,
      createdAt: room.createdAt,
      startedAt: game.startedAt,
      endedAt: game.endedAt,
      durationSeconds: Math.round(
        (Date.parse(game.endedAt) - Date.parse(game.startedAt)) / 1000,
      ),
      players: game.players.map((p) => p.username),
      winners: game.wins.map((w) => w.username),
      scores: Object.fromEntries(
        game.players.map((p) => [p.username, p.score]),
      ),
      reason: game.endReason!,
    });
  }
  /** Build each recipient's view explicitly: never broadcast the private game object. */
  snapshot(user: User): Snapshot {
    const room = this.memberRoom(user.username);
    let game: GameView | null = null;
    if (room?.game) {
      const source = room.game;
      const allVisible =
        !room.seats.includes(user.username) || source.phase === "finished";
      game = {
        id: source.id,
        phase: source.phase,
        startedAt: source.startedAt,
        endedAt: source.endedAt,
        remaining: source.wall.length,
        turn: source.players[source.turn].username,
        players: source.players.map((p) => {
          const visible = allVisible || p.username === user.username || p.won;
          return {
            username: p.username,
            seat: p.seat,
            hand: visible ? [...p.hand] : null,
            handCount: p.hand.length,
            online: this.online.has(p.username),
            score: p.score,
            won: p.won,
            missingSuit:
              source.phase === "selecting" &&
              p.username !== user.username &&
              !allVisible
                ? null
                : p.missingSuit,
            lastDraw: visible ? p.lastDraw : null,
            melds: p.melds.map((m) => ({
              ...m,
              tile: m.concealed && !visible ? null : m.tile,
            })),
          };
        }),
        discards: source.discards,
        reaction: source.reaction
          ? {
              tile: source.reaction.tile,
              from: source.reaction.from,
              kind: source.reaction.kind,
            }
          : null,
        wins: source.wins,
        events: source.events.slice(-80),
        revision: source.revision,
        endReason: source.endReason,
        actions: legalActions(source, user.username),
      };
    }
    return {
      type: "state",
      username: user.username,
      kind: user.kind,
      rooms: this.summaries(),
      room: room
        ? {
            id: room.id,
            owner: room.owner,
            createdAt: room.createdAt,
            seats: room.seats,
            members: room.members.map((username) => ({
              username,
              online: this.online.has(username),
              kind: this.store.data.users.find((u) => u.username === username)!
                .kind,
            })),
            game,
          }
        : null,
      records: this.store.data.records
        .filter((r) => r.players.includes(user.username))
        .toReversed(),
      onlineCount: this.online.size,
    };
  }
}
