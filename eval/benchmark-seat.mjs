import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { fileURLToPath } from "node:url";

const ebonyPath = fileURLToPath(new URL("./ebony_seat.py", import.meta.url));
const zeroUsage = Object.freeze({
  inputTokens: 0,
  outputTokens: 0,
  costUsd: 0,
});

/** This reference policy takes wins, clears its missing suit first, and passes claims. */
export function simpleMove(view, seat, takeWin = true) {
  const { options, legalDiscards } = view;
  const player = view.players[seat];
  const suits = [0, 1, 2]
    .map((suit) => ({
      suit,
      tiles: player.hand.filter((tile) => Math.floor(tile / 9) === suit),
    }))
    .sort((a, b) => a.tiles.length - b.tiles.length || a.suit - b.suit);
  if (options.includes("exchange"))
    return {
      action: "exchange",
      tiles: suits.find((s) => s.tiles.length >= 3).tiles.slice(0, 3),
    };
  if (options.includes("missing"))
    return { action: "missing", missing: suits[0].suit };
  if (takeWin && options.includes("win")) return { action: "win" };
  if (options.includes("pass")) return { action: "pass" };
  const clearing = legalDiscards.filter(
    (tile) => Math.floor(tile / 9) === player.missing,
  );
  return {
    action: "discard",
    tile: Math.min(...(clearing.length ? clearing : legalDiscards)),
  };
}

/** One ordered response per request. A timed-out process is discarded so a late
 * reply can never be consumed for a newer decision. */
function jsonProcess(command, envNames) {
  const fleetSeat =
    command.some((arg) => /(?:^|[\\/])team_seat\.py$/.test(arg)) &&
    ["team-one", "team-two", "claude", "local-one", "local-two"].includes(
      command.at(-1),
    );
  const allowed = new Set([
    "PATH",
    "SYSTEMROOT",
    "WINDIR",
    "TEMP",
    "TMP",
    "LANG",
    "LC_ALL",
    ...envNames.map((n) => n.toUpperCase()),
  ]);
  const env = Object.fromEntries(
    Object.entries(process.env).filter(([key]) =>
      allowed.has(key.toUpperCase()),
    ),
  );
  const worker = spawn(command[0], command.slice(1), {
    env,
    stdio: ["pipe", "pipe", "inherit"],
    windowsHide: true,
  });
  const lines = createInterface({ input: worker.stdout });
  let pending, failure;
  function fail(error) {
    failure ??= error;
    pending?.reject(failure);
  }
  worker.on("error", fail);
  worker.stdin.on("error", fail);
  worker.on("close", (code, signal) =>
    fail(new Error("Seat process closed (" + (signal ?? code) + ")")),
  );
  lines.on("line", (line) => {
    if (!pending || pending.received)
      return fail(new Error("Unexpected stdout from seat process"));
    pending.received = true;
    try {
      const reply = JSON.parse(line);
      if (!reply || typeof reply !== "object" || Array.isArray(reply))
        throw Error("Expected a JSON object");
      pending.resolve(reply);
    } catch (error) {
      fail(new Error("Invalid seat response: " + error.message));
    }
  });
  return {
    async request(request, signal) {
      if (failure) throw failure;
      if (pending) throw Error("Seat process already has a pending request");
      signal?.throwIfAborted();
      const abort = () => fail(signal.reason);
      signal?.addEventListener("abort", abort, { once: true });
      try {
        return await new Promise((resolve, reject) => {
          pending = { resolve, reject };
          worker.stdin.write(JSON.stringify(request) + "\n");
        });
      } finally {
        pending = null;
        signal?.removeEventListener("abort", abort);
      }
    },
    close() {
      fail(new Error("Seat closed"));
      lines.close();
      worker.stdin.destroy();
      if (worker.exitCode !== null || worker.signalCode !== null || !worker.pid)
        return;
      if (!fleetSeat) {
        worker.kill("SIGKILL");
      } else if (process.platform === "win32") {
        // The Python seat can own independent workers and a provider CLI.
        // Terminating the seat alone would leave those children billing.
        const killer = spawn(
          "taskkill",
          ["/PID", String(worker.pid), "/T", "/F"],
          {
            stdio: "ignore",
            windowsHide: true,
          },
        );
        const fallback = () => {
          if (worker.exitCode === null && worker.signalCode === null)
            worker.kill("SIGKILL");
        };
        killer.on("error", fallback);
        killer.on("exit", (code) => {
          if (code) fallback();
        });
      } else {
        // The fleet seat handles TERM by cancelling its current decision.
        // The controller then reaps each worker's process group.
        worker.kill("SIGTERM");
        const timer = setTimeout(() => {
          if (worker.exitCode === null && worker.signalCode === null)
            worker.kill("SIGKILL");
        }, 5000);
        timer.unref();
        worker.once("exit", () => clearTimeout(timer));
      }
    },
  };
}

/** Each round gets a fresh client. Benchmark commands use the arena observation
 * protocol and only inherit environment variables explicitly granted to them. */
export function createCandidateClient({
  candidate,
  python = "python",
  humanClient,
}) {
  if (candidate.kind === "human") {
    if (!humanClient)
      throw Error("A browser client is required for the human seat");
    return { request: (...args) => humanClient.request(...args), close() {} };
  }
  if (candidate.kind === "simple")
    return {
      request: ({ seat, view, choose }) =>
        choose ? { move: simpleMove(view, seat), usage: zeroUsage } : {},
      close() {},
    };
  const isEbony = candidate.kind === "ebony";
  if (!isEbony && candidate.kind !== "command")
    throw Error("Unknown candidate kind " + candidate.kind);
  const command = isEbony ? [python, ebonyPath] : candidate.command;
  if (
    !Array.isArray(command) ||
    !command.length ||
    !command.every((s) => typeof s === "string") ||
    !command[0]
  )
    throw Error(
      "A command candidate requires an executable and optional arguments",
    );
  let child;
  return {
    async request(request, { signal } = {}) {
      if (!child) {
        child = jsonProcess(command, isEbony ? [] : (candidate.env ?? []));
      }
      try {
        const response = await child.request(request, signal);
        if (isEbony && request.choose) response.usage = zeroUsage;
        return response;
      } catch (error) {
        child.close();
        child = null;
        throw error;
      }
    },
    close() {
      child?.close();
      child = null;
    },
  };
}
