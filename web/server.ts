import {
  createServer,
  type IncomingMessage,
  type ServerResponse,
} from "node:http";
import { readFileSync } from "node:fs";
import { networkInterfaces } from "node:os";
import { resolve } from "node:path";
import next from "next";
import { WebSocket, WebSocketServer } from "ws";
import { GameError } from "./lib/engine";
import type { User } from "./lib/types";
import { loadConfig } from "./server/config";
import { COOKIE, Service } from "./server/service";
import { Store } from "./server/store";

const root = process.cwd();
const settings = loadConfig(root);
const service = new Service(new Store(settings.dataDirectory));
const development = !process.argv.includes("--production");
const clients = new Map<WebSocket, { user: User | null; alive: boolean }>();
const wss = new WebSocketServer({ noServer: true, maxPayload: 16 * 1024 });

function log(direction: string, username: string, payload: unknown) {
  if (settings.debug)
    console.log(`[WS ${direction}] ${username}`, JSON.stringify(payload));
}
function send(ws: WebSocket, payload: unknown) {
  if (ws.readyState !== WebSocket.OPEN) return;
  log(
    "server → client",
    clients.get(ws)?.user?.username ?? "(unauthenticated)",
    payload,
  );
  ws.send(JSON.stringify(payload));
}
function broadcast() {
  for (const [ws, client] of clients)
    if (client.user) send(ws, service.snapshot(client.user));
}
function errorPayload(error: unknown) {
  const code = error instanceof GameError ? error.code : "serverError";
  if (!(error instanceof GameError)) console.error(error);
  return { type: "error", code, message: code };
}
function json(response: ServerResponse, status: number, body: unknown) {
  response.writeHead(status, {
    "Content-Type": "application/json",
    "Cache-Control": "no-store",
  });
  response.end(JSON.stringify(body));
}
async function body(request: IncomingMessage) {
  let text = "";
  for await (const chunk of request) {
    text += chunk;
    if (text.length > 4096) throw new GameError("invalidMessage");
  }
  try {
    return JSON.parse(text) as Record<string, unknown>;
  } catch {
    throw new GameError("invalidMessage");
  }
}

const server = createServer(async (request, response) => {
  const path = new URL(request.url ?? "/", "http://localhost").pathname;
  try {
    if (path === "/api/health") {
      json(response, 200, { ok: true });
      return;
    }
    if (path === "/api/session" && request.method === "POST") {
      const input = await body(request);
      const user = service.login(input.username);
      // No Expires/Max-Age: this is a browser-session cookie, shared across tabs.
      response.setHeader(
        "Set-Cookie",
        `${COOKIE}=${user.sessionId}; Path=/; SameSite=Lax`,
      );
      json(response, 200, {
        sessionId: user.sessionId,
        username: user.username,
      });
      return;
    }
    if (path.startsWith("/assets/")) {
      const filename = path.slice("/assets/".length);
      if (!/^(?:[mps][1-9]|back|mark)\.svg$/.test(filename)) {
        response.writeHead(404).end();
        return;
      }
      response.writeHead(200, {
        "Content-Type": "image/svg+xml",
        "Cache-Control": "public, max-age=86400",
      });
      response.end(readFileSync(resolve(root, "assets", filename)));
      return;
    }
    await app.getRequestHandler()(request, response);
  } catch (error) {
    if (!response.headersSent)
      json(
        response,
        error instanceof GameError ? 409 : 500,
        errorPayload(error),
      );
  }
});
const app = next({
  dev: development,
  dir: root,
  hostname: "0.0.0.0",
  port: settings.port,
  httpServer: server,
});
await app.prepare();
server.on("upgrade", (request, socket, head) => {
  if (new URL(request.url ?? "/", "http://localhost").pathname === "/ws") {
    wss.handleUpgrade(request, socket, head, (ws) =>
      wss.emit("connection", ws, request),
    );
  } else app.getUpgradeHandler()(request, socket, head);
});
wss.on("connection", (ws) => {
  const client = { user: null as User | null, alive: true };
  clients.set(ws, client);
  const authDeadline = setTimeout(() => {
    if (!client.user) ws.close(4401, "Authentication required");
  }, 10000);
  ws.on("pong", () => {
    client.alive = true;
  });
  ws.on("error", (error) => console.error("WebSocket:", error.message));
  ws.on("message", (raw) => {
    try {
      const input = JSON.parse(raw.toString()) as Record<string, unknown>;
      if (!input || typeof input !== "object" || Array.isArray(input))
        throw new GameError("invalidMessage");
      log(
        "client → server",
        client.user?.username ??
          service.user(input.sessionId)?.username ??
          String(input.username ?? "(unauthenticated)"),
        input,
      );
      client.alive = true;
      if (input.type === "pong") return;
      if (input.type === "ping") {
        send(ws, { type: "pong" });
        return;
      }
      if (!client.user) {
        if (input.type === "hello")
          client.user = service.connect(input.sessionId);
        else if (input.type === "agent.join")
          client.user = service.agentJoin(input);
        else throw new GameError("invalidSession");
        clearTimeout(authDeadline);
        send(ws, {
          type: "welcome",
          username: client.user.username,
          sessionId: client.user.sessionId,
        });
      } else if (input.type === "sync") {
        send(ws, service.snapshot(client.user));
        return;
      } else service.command(client.user, input);
      broadcast();
    } catch (error) {
      send(ws, errorPayload(error));
      if (!client.user)
        ws.close(
          error instanceof GameError && error.code === "usernameInUse"
            ? 4409
            : 4401,
        );
      else send(ws, service.snapshot(client.user));
    }
  });
  ws.on("close", () => {
    clearTimeout(authDeadline);
    clients.delete(ws);
    if (client.user) service.online.delete(client.user.username);
    broadcast();
  });
});
const heartbeat = setInterval(() => {
  for (const [ws, client] of clients) {
    if (!client.alive) {
      ws.terminate();
      continue;
    }
    client.alive = false;
    ws.ping();
    send(ws, { type: "ping" });
  }
}, 15000);

server.listen(settings.port, "0.0.0.0", () => {
  console.log(
    `\nMahjong Agent · ${development ? "development" : "production"}`,
  );
  console.log(`Local: http://localhost:${settings.port}`);
  for (const entries of Object.values(networkInterfaces()))
    for (const entry of entries ?? []) {
      if (entry.family === "IPv4" && !entry.internal)
        console.log(`LAN:   http://${entry.address}:${settings.port}`);
    }
  console.log(`Agents: ws://<server-ip>:${settings.port}/ws\n`);
});
server.on("error", (error) => {
  console.error(error);
  process.exit(1);
});
async function shutdown() {
  clearInterval(heartbeat);
  for (const ws of clients.keys()) ws.close(1001, "Server stopping");
  wss.close();
  server.close();
  await app.close();
  process.exit(0);
}
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
