// AI players that the owner of a room can add to a free seat.
//
// An AI player is an ordinary client: the server starts one process for the
// seat, and that process connects to the WebSocket like a person's browser
// does. It sees only its own player view. Two kinds exist:
//
// - "ebony": the rule-based Ebony bot from the `bot` workspace. It costs
//   nothing.
// - "agent": the team's LLM agent from the `harness` workspace. It spends API
//   money, and it adjusts its strength between rounds.
//
// A kind is offered only when its command is set in `.env`. The command is
// split at spaces and run without a shell, from the game's directory.
//
// An AI player has no account and no password. Its name contains a hyphen
// or Chinese characters, which an account name cannot, so the two never
// collide. The server gives
// the process a session token in its environment, and `version(name)` lets
// the server check that token later.

/** The kinds of AI player, with the first part of their names. */
export const AI_KINDS = { ebony: "Ebony", agent: "Agent" };

/**
 * Names for our agent: nicknames as people in Sichuan use them. Each new
 * agent gets one at random that no other AI seat on the server has. An
 * account name has only Latin letters, digits and "_", so none of these can
 * collide with one.
 */
export const AGENT_NAMES = [
  "张孃孃",
  "李幺妹",
  "刘老汉",
  "陈二娃",
  "赵幺爸",
  "周老表",
  "杨三哥",
  "黄大姐",
  "吴老幺",
  "何幺舅",
  "罗二嫂",
  "唐眼镜",
  "邓师傅",
  "蒲大爷",
  "冉幺姑",
  "谭耙耳朵",
];

/** After this long a process that stopped by itself is started again. */
const RESTART_MS = 3000;
/** A process that stopped by itself this often is not started again. */
const MAX_RESTARTS = 5;

/**
 * Read the commands of the AI kinds from the environment.
 * Returns a Map from kind to the command as a list of words. A kind without a
 * command is left out.
 */
export function readAICommands(env) {
  const commands = new Map();
  for (const kind of Object.keys(AI_KINDS)) {
    const words = (env[`AI_${kind.toUpperCase()}_COMMAND`] ?? "")
      .split(/\s+/)
      .filter(Boolean);
    if (words.length) commands.set(kind, words);
  }
  return commands;
}

/** The members of a room that are people, in joining order. */
export function people(room) {
  return room.members.filter((name) => !room.ai?.[name]);
}

/**
 * Create the keeper of all AI seats of the server.
 *
 * - `commands`: the Map from `readAICommands`.
 * - `limit`: the most AI seats at one time, over all rooms.
 * - `url`: the server's own address for the processes, with its prefix.
 * - `token(name, version)`: returns a promise of the session token for a seat.
 * - `spawn(command, args, options)`: `spawn` of `node:child_process`; tests
 *   pass a stand-in.
 * - `restartMs`: tests shorten the pause before a restart.
 * - `random`: picks the nickname of a new agent; tests pass a fixed one.
 */
export function createAISeats({
  commands,
  limit,
  url,
  token,
  spawn,
  restartMs = RESTART_MS,
  random = Math.random,
}) {
  // name -> { kind, room, seat, version, child, restarts }
  const seats = new Map();

  /**
   * A free name for a new seat. Our agent gets a nickname at random; when all
   * of them are taken, and for the other kinds, it is the first free numbered
   * name, such as "Ebony-1".
   */
  function freeName(kind) {
    if (kind === "agent") {
      const free = AGENT_NAMES.filter((name) => !seats.has(name));
      if (free.length) return free[Math.floor(random() * free.length)];
    }
    for (let number = 1; ; number++) {
      const name = `${AI_KINDS[kind]}-${number}`;
      if (!seats.has(name)) return name;
    }
  }

  /** Start the process of a seat. The seat must be in `seats`. */
  async function launch(name) {
    const entry = seats.get(name);
    const session = await token(name, entry.version);
    // The seat may have been removed while the token was signed.
    if (seats.get(name) !== entry) return;
    const [command, ...args] = commands.get(entry.kind);
    // The process gets the server's environment without its signing secret.
    const { JWT_SECRET: _secret, ...environment } = process.env;
    const child = spawn(command, args, {
      // Its own process group, so that `stop` reaches helper processes too.
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
      env: {
        ...environment,
        MAHJONG_AI_URL: url,
        MAHJONG_AI_COOKIE: "session=" + session,
        MAHJONG_AI_ROOM: String(entry.room),
        MAHJONG_AI_SEAT: String(entry.seat),
        MAHJONG_AI_NAME: name,
      },
    });
    entry.child = child;
    child.on("error", (error) =>
      console.error(`AI seat ${name} could not start: ${error.message}`),
    );
    child.on("exit", () => {
      // Stopped on purpose, or replaced by a newer process: nothing to do.
      if (seats.get(name) !== entry || entry.child !== child) return;
      entry.child = null;
      if (++entry.restarts > MAX_RESTARTS) {
        console.error(`AI seat ${name} keeps stopping and stays stopped`);
        return;
      }
      setTimeout(() => {
        if (seats.get(name) === entry) launch(name).catch(report);
      }, restartMs);
    });
  }
  function report(error) {
    console.error("AI seat failed", error.message);
  }

  /** Stop the process of a seat and forget the seat. */
  function stop(name) {
    const child = seats.get(name)?.child;
    seats.delete(name);
    if (!child) return;
    try {
      // A negative number means the whole process group.
      process.kill(-child.pid, "SIGTERM");
    } catch {
      child.kill();
    }
  }

  /** Register a seat with a new session version and start its process. */
  function start(room, name, kind) {
    seats.set(name, {
      kind,
      room: room.id,
      seat: room.seats.indexOf(name),
      version: crypto.randomUUID(),
      child: null,
      restarts: 0,
    });
    launch(name).catch(report);
  }

  return {
    /** The kinds the owner of a room may add. */
    kinds: [...commands.keys()],
    /** The session version of an AI player, or undefined for any other name. */
    version: (name) => seats.get(name)?.version,
    /** True while one more AI seat may be added. */
    hasRoom: () => seats.size < limit,
    /**
     * Put a new AI player into a free seat of a room and start its process.
     * The caller has checked the seat, the kind and `hasRoom()`.
     */
    add(room, seat, kind) {
      const name = freeName(kind);
      room.members.push(name);
      room.seats[seat] = name;
      room.ai = { ...room.ai, [name]: kind };
      start(room, name, kind);
      return name;
    },
    /** Take an AI player out of a room and stop its process. */
    remove(room, name) {
      const { [name]: _kind, ...rest } = room.ai ?? {};
      room.ai = rest;
      room.members = room.members.filter((member) => member !== name);
      room.seats = room.seats.map((seated) =>
        seated === name ? null : seated,
      );
      stop(name);
    },
    /**
     * After a restart of the server: start the processes of the AI players
     * that a saved room still holds.
     */
    restore(room) {
      for (const [name, kind] of Object.entries(room.ai ?? {})) {
        if (commands.has(kind)) start(room, name, kind);
        // The kind was switched off meanwhile. A seat in a running round
        // stays, and the server's time limit plays for it.
        else if (!room.game) this.remove(room, name);
      }
    },
    /** Stop every process, when the server shuts down. */
    stopAll() {
      for (const name of [...seats.keys()]) stop(name);
    },
  };
}
