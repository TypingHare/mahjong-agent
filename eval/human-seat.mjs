import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { legalProposal, moveOf } from "./archive.mjs";

/** Serve one seat over loopback. Only the seat-scoped view crosses this boundary. */
export async function createHumanClient({
  onUrl,
  simulatedInput = false,
} = {}) {
  const prefix = "/" + randomBytes(24).toString("hex") + "/";
  const html = await readFile(new URL("./human-seat.html", import.meta.url));
  const script = await readFile(new URL("./human-seat-ui.js", import.meta.url));
  let origin,
    pending,
    revision = 0;
  let state = { revision, simulatedInput };

  function finish(response, error) {
    if (!pending) return;
    const old = pending;
    pending = null;
    old.signal?.removeEventListener("abort", old.onAbort);
    state = { ...state, revision: ++revision, choose: false };
    if (error) old.reject(error);
    else old.resolve(response);
  }

  const server = createServer(async (req, res) => {
    const send = (status, type, body) => {
      res.writeHead(status, {
        "Content-Type": type,
        "Cache-Control": "no-store",
        "Referrer-Policy": "no-referrer",
        "X-Content-Type-Options": "nosniff",
        "Content-Security-Policy":
          "default-src 'self'; style-src 'self' 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      });
      res.end(body);
    };
    try {
      if (
        req.headers.host !== new URL(origin).host ||
        !req.url.startsWith(prefix)
      )
        return send(404, "text/plain", "Unknown seat");
      const route = req.url.slice(prefix.length);
      if (req.method === "GET") {
        if (!route) return send(200, "text/html; charset=utf-8", html);
        if (route === "ui.js") return send(200, "text/javascript", script);
        if (route === "state")
          return send(200, "application/json", JSON.stringify(state));
        if (/^tiles\/(?:[0-9]|1[0-9]|2[0-6])\.svg$/.test(route)) {
          const tile = await readFile(
            new URL("../game/assets/" + route.slice(6), import.meta.url),
          );
          return send(200, "image/svg+xml", tile);
        }
      }
      if (req.method !== "POST" || !["move", "withdraw"].includes(route))
        return send(404, "text/plain", "Unknown route");
      if (
        req.headers.origin !== origin ||
        req.headers["content-type"] !== "application/json"
      )
        return send(403, "text/plain", "Invalid origin or media type");
      let body = "";
      for await (const chunk of req) {
        body += chunk;
        if (body.length > 4096)
          return send(413, "text/plain", "Move too large");
      }
      const { revision: submitted, move } = JSON.parse(body);
      if (route === "withdraw") {
        state = {
          ...state,
          withdrawn: true,
          choose: false,
          revision: ++revision,
        };
        send(200, "application/json", "{}");
        finish(null, Error("Human participant ended the session"));
        return;
      }
      if (!pending || submitted !== revision || Date.now() >= state.deadlineAt)
        return send(409, "text/plain", "This decision has ended.");
      if (!legalProposal(move, state.view, state.seat))
        return send(
          422,
          "text/plain",
          "That move is unavailable. Choose again.",
        );
      finish({
        move: moveOf(move, state.view.phase),
        human: !simulatedInput,
        simulatedInput,
      });
      return send(200, "application/json", "{}");
    } catch {
      send(400, "text/plain", "Invalid request");
    }
  });
  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  origin = "http://127.0.0.1:" + server.address().port;
  const url = origin + prefix;
  (onUrl ?? ((value) => console.error("Open the Mahjong seat at " + value)))(
    url,
  );

  return {
    url,
    get withdrawn() {
      return state.withdrawn === true;
    },
    request({ seat, view, choose, deadlineAt, error }, { signal } = {}) {
      if (state.withdrawn)
        return Promise.reject(Error("Human participant ended the session"));
      finish({});
      // Snapshot before the engine mutates the next game state.
      state = {
        revision: ++revision,
        seat,
        choose,
        view: structuredClone(view),
        deadlineAt: deadlineAt ?? view.deadline ?? Date.now() + 60000,
        error: error || null,
        simulatedInput,
      };
      if (!choose || signal?.aborted) {
        state.choose = false;
        return Promise.resolve({});
      }
      return new Promise((resolve, reject) => {
        const onAbort = () => finish({});
        pending = { resolve, reject, signal, onAbort };
        signal?.addEventListener("abort", onAbort, { once: true });
      });
    },
    async close() {
      finish({});
      await new Promise((resolve) => {
        server.close(resolve);
        server.closeAllConnections();
      });
    },
  };
}
