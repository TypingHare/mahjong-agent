// A stand-in for an AI player, for `ai-seats.test.js`. The server starts it
// like the real ones. It connects with the session it was given and then only
// stays connected: the server's time limit plays its moves. It writes a small
// file so that the test can see that it ran, with which values, and whether
// it is still alive.
import { writeFileSync } from "node:fs";
import { WebSocket } from "ws";

const { MAHJONG_AI_URL, MAHJONG_AI_COOKIE, MAHJONG_AI_NAME, AI_TEST_DIR } =
  process.env;
writeFileSync(
  `${AI_TEST_DIR}/${MAHJONG_AI_NAME}.json`,
  JSON.stringify({
    pid: process.pid,
    room: process.env.MAHJONG_AI_ROOM,
    seat: process.env.MAHJONG_AI_SEAT,
    // The server must not hand its signing secret to the process.
    secret: "JWT_SECRET" in process.env,
  }),
);
const ws = new WebSocket(MAHJONG_AI_URL.replace("http", "ws") + "/ws", {
  headers: { Cookie: MAHJONG_AI_COOKIE },
});
ws.on("close", () => process.exit(0));
ws.on("error", () => process.exit(1));
