import { WebSocket } from "ws";
import type { Snapshot, Suit } from "../lib/types";

// Usage: bun run agent <room-id> <unique-name> [ws://host:port/ws] [session-id]
// A deliberately simple example agent. Replace chooseAction with your own policy.
const [roomId, username, address = "ws://localhost:3000/ws", sessionId] =
  process.argv.slice(2);
if (!/^\d{4}$/.test(roomId ?? "") || !username)
  throw new Error(
    "Usage: bun run agent <room-id> <username> [ws-url] [session-id]",
  );
const socket = new WebSocket(address);
let lastRevision = -1;
socket.on("open", () =>
  socket.send(
    JSON.stringify({ type: "agent.join", username, roomId, sessionId }),
  ),
);
socket.on("message", (raw) => {
  const message = JSON.parse(raw.toString());
  if (message.type === "ping") {
    socket.send(JSON.stringify({ type: "pong" }));
    return;
  }
  if (message.type === "welcome") {
    console.log(
      `Connected as ${message.username}. Reconnect session ID: ${message.sessionId}`,
    );
    return;
  }
  if (message.type === "error") {
    console.error(message.code);
    return;
  }
  if (message.type !== "state") return;
  const state = message as Snapshot;
  const game = state.room?.game;
  if (!game || game.revision === lastRevision || !game.actions.length) return;
  lastRevision = game.revision;
  const action = chooseAction(state);
  if (action)
    socket.send(
      JSON.stringify({ type: "game.action", revision: game.revision, action }),
    );
});
socket.on("close", () =>
  console.log(
    "Disconnected. Re-run with the session ID above to restore this agent.",
  ),
);
socket.on("error", (error) => console.error(error.message));
function chooseAction(state: Snapshot) {
  const game = state.room!.game!;
  const hand = game.players.find((p) => p.username === state.username)!.hand!;
  const available = game.actions;
  if (available.some((a) => a.type === "chooseSuit")) {
    const suit = (["m", "p", "s"] as Suit[]).sort(
      (a, b) =>
        hand.filter((t) => t[0] === a).length -
        hand.filter((t) => t[0] === b).length,
    )[0];
    return { type: "chooseSuit", suit };
  }
  if (available.some((a) => a.type === "hu")) return { type: "hu" };
  const kong = available.find((a) => a.type === "kong");
  if (kong) return { type: "kong", tile: kong.tiles?.[0] };
  if (available.some((a) => a.type === "pong")) return { type: "pong" };
  if (available.some((a) => a.type === "pass")) return { type: "pass" };
  const discard = available.find((a) => a.type === "discard");
  if (discard) {
    // Prefer isolated tiles over pairs; this is only a protocol example, not a strong AI.
    const tile = [...discard.tiles!].sort(
      (a, b) =>
        hand.filter((t) => t === a).length - hand.filter((t) => t === b).length,
    )[0];
    return { type: "discard", tile };
  }
}
