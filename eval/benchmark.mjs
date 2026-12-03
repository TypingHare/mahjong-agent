import assert from "node:assert/strict";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rename,
  writeFile,
} from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import {
  cellsFor,
  createSuite,
  installedVersions,
  matchSetup,
  roundSeed,
  validateSuite,
  verifyConditions,
} from "./benchmark-suite.mjs";
import { playRound } from "./benchmark-round.mjs";
import { evaluateTrial, saveReports } from "./evaluate.mjs";
import { buildStandings, saveStandings } from "./benchmark-report.mjs";
import { writeAtomic } from "./reviewer.mjs";
import { versionsForReport } from "./replay-versions.mjs";

const json = (v) => JSON.stringify(v, null, 2) + "\n";
const readJSON = async (file) =>
  JSON.parse((await readFile(file, "utf8")).replace(/^\uFEFF/, ""));
async function optionalJSON(file) {
  try {
    return await readJSON(file);
  } catch (error) {
    if (error.code === "ENOENT") return null;
    throw error;
  }
}

/** SQLite releases this exclusive writer reservation even after a killed runner.
 * Round artifacts stay portable JSON. Different candidates can run concurrently. */
async function withLock(dir, fn) {
  await mkdir(dir, { recursive: true });
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dir, "writer.sqlite"));
  try {
    db.exec("PRAGMA busy_timeout=1500; BEGIN IMMEDIATE");
    return await fn();
  } finally {
    db.close();
  }
}

const builtinIds = ["ebony", "simple", "human", "browser-pilot"];
function validateCandidate(c) {
  assert.ok(
    typeof c?.id === "string" &&
      /^[a-z0-9][a-z0-9_-]{0,63}$/.test(c.id) &&
      !/^(con|prn|aux|nul|com\d|lpt\d)$/i.test(c.id),
    "Use a portable lowercase candidate ID",
  );
  assert.ok(
    typeof c.revision === "string" && c.revision.trim(),
    "Candidate revision required",
  );
  assert.ok(
    ["ebony", "simple", "human", "command"].includes(c.kind),
    "Unknown candidate kind",
  );
  if (c.kind === "command") {
    assert.ok(
      Array.isArray(c.command) &&
        c.command.length &&
        c.command.every((v) => typeof v === "string" && v.length),
      "Command must be an array containing an executable and its arguments",
    );
    assert.ok(
      Array.isArray(c.env ?? []) &&
        (c.env ?? []).every(
          (s) => typeof s === "string" && /^[A-Za-z_][A-Za-z0-9_]*$/.test(s),
        ),
      "env must contain environment variable names",
    );
  }
  assert.ok(
    c.settings == null ||
      (typeof c.settings === "object" && !Array.isArray(c.settings)),
    "settings must be an object",
  );
  if (c.settings?.workers != null)
    assert.ok(
      Number.isInteger(c.settings.workers) && c.settings.workers >= 0,
      "workers must be a nonnegative integer",
    );
  return c;
}

async function candidateFor(values, suite) {
  if (values.config) {
    assert.ok(!values.candidate, "Choose --config or --candidate");
    const c = validateCandidate(await readJSON(values.config));
    assert.ok(
      ["human", "command"].includes(c.kind) && !builtinIds.includes(c.id),
      "Use a distinct ID for a command or human candidate",
    );
    return c;
  }
  const id = values.candidate;
  assert.ok(
    builtinIds.includes(id),
    "Choose --candidate ebony|simple|human|browser-pilot or --config FILE",
  );
  const simulated = id === "browser-pilot";
  return {
    id,
    kind: simulated ? "human" : id,
    revision:
      id === "ebony"
        ? suite.opponentVersion
        : id === "simple"
          ? suite.runner
          : "browser-v1",
    label: simulated ? "Browser pilot" : id,
    settings: simulated ? { simulatedInput: true } : {},
  };
}

async function openSuite(out, mode, values) {
  const versions = await installedVersions();
  return withLock(out, async () => {
    const file = join(out, "suite.json");
    let suite = await optionalJSON(file);
    if (!suite) {
      assert.equal(mode, "run", "No benchmark suite at this path");
      suite = createSuite(versions, {
        smoke: values.smoke,
        decisionMs: Number(values["decision-ms"] ?? 60000),
      });
      await writeAtomic(file, json(suite));
    }
    validateSuite(suite);
    const required = versionsForReport(versions, suite, mode === "report");
    for (const [key, version] of Object.entries(required))
      assert.equal(
        suite[key],
        version,
        key +
          " changed since this suite was created; use the pinned checkout or start a new suite",
      );
    if (values.smoke)
      assert.equal(suite.profile, "smoke", "Cannot mix smoke and rated suites");
    if (values["decision-ms"])
      assert.equal(
        suite.decisionMs,
        Number(values["decision-ms"]),
        "Different decision limit",
      );
    return suite;
  });
}

function cellName({ matchIndex, roundIndex }) {
  return (
    "deal-" +
    String(matchIndex + 1).padStart(2, "0") +
    "-rotation-" +
    roundIndex
  );
}

async function readVerified(directory, context) {
  const [archive, manifest, trace] = await Promise.all([
    readJSON(join(directory, "archive.json")),
    readJSON(join(directory, "manifest.json")),
    optionalJSON(join(directory, "trace.json")),
  ]);
  verifyConditions({ ...context, archive, manifest });
  const report = await evaluateTrial({ archive, manifest, trace });
  assert.ok(
    report.ledgerVerified && report.replay.verified,
    report.replay.error ?? "Ledger failed",
  );
  return report;
}

async function saveRound(dir, name, result) {
  // Rename publishes a complete directory. Interrupted staging directories are never scored.
  const staging = await mkdtemp(join(dir, ".partial-"));
  await Promise.all(
    [
      "archive",
      "manifest",
      "trace",
      ...(result.tableTrace ? ["table-trace"] : []),
    ].map((field) =>
      writeFile(
        join(staging, field + ".json"),
        json(field === "table-trace" ? result.tableTrace : result[field]),
      ),
    ),
  );
  await saveReports(staging, result.report);
  await rename(staging, join(dir, name));
}

// Shared by the fixed-field and four-way tournament CLI; all formats still use
// the same atomic round publication and candidate validation.
export {
  cellName,
  optionalJSON,
  readJSON,
  saveRound,
  validateCandidate,
  withLock,
};

async function runCandidate(out, suite, candidate, mode, python) {
  const dir = join(out, "candidates", candidate.id);
  return withLock(dir, async () => {
    const configPath = join(dir, "candidate.json");
    const previous = await optionalJSON(configPath);
    if (previous) {
      assert.equal(mode, "resume", "Candidate already registered; use resume");
      assert.deepEqual(
        candidate,
        previous,
        "Candidate configuration differs; use a new ID",
      );
    } else {
      assert.equal(mode, "run", "No previous candidate run to resume");
      await writeAtomic(configPath, json(candidate));
    }
    const names = new Set(await readdir(dir));
    if (names.has("withdrawal.json")) {
      console.error(
        candidate.id +
          " ended this session. Its completed rounds remain available in the report.",
      );
      return false;
    }
    let humanClient,
      failed = 0,
      verified = 0;
    try {
      for (const cell of cellsFor(suite, candidate)) {
        const { matchIndex, roundIndex } = cell;
        const name = cellName(cell);
        const context = { suite, candidate, ...cell };
        if (names.has(name)) {
          await readVerified(join(dir, name), context);
          verified++;
          continue;
        }
        const failureFile = join(dir, name + ".failure.json");
        const previousFailure = await optionalJSON(failureFile);
        if (previousFailure?.code === "CANDIDATE_FAILURE") {
          failed++;
          continue;
        }
        if (candidate.kind === "human" && !humanClient) {
          humanClient =
            candidate.id === "browser-pilot"
              ? await (await import("./browser-pilot.mjs")).createBrowserPilot()
              : await (await import("./human-seat.mjs")).createHumanClient();
        }
        const { seat, dealer } = matchSetup(matchIndex, roundIndex);
        try {
          const result = await playRound({
            ...cell,
            suiteId: suite.suiteId,
            seed: roundSeed(suite, matchIndex),
            dealer,
            seat,
            candidate,
            python,
            opponentVersion: suite.opponentVersion,
            decisionMs: suite.decisionMs,
            humanClient,
          });
          verifyConditions({ ...context, ...result });
          await saveRound(dir, name, result);
          verified++;
          if (verified % 10 === 0)
            console.log(candidate.id + " · " + verified + " rounds verified");
        } catch (error) {
          if (humanClient?.withdrawn) {
            await writeAtomic(
              join(dir, "withdrawal.json"),
              json({
                ...cell,
                code: "WITHDRAWN",
                error: "Participant ended the session",
              }),
            );
            console.error(
              candidate.id +
                " withdrew after " +
                verified +
                " completed rounds.",
            );
            return false;
          }
          const code =
            error.code === "CANDIDATE_FAILURE"
              ? error.code
              : "INFRASTRUCTURE_FAILURE";
          await writeAtomic(
            failureFile,
            json({
              ...cell,
              code,
              error: error.message,
              attempts: (previousFailure?.attempts ?? 0) + 1,
            }),
          );
          failed++;
          if (code !== "CANDIDATE_FAILURE") throw error;
          console.error(name + ": " + error.message);
        }
      }
    } finally {
      await humanClient?.close();
    }
    console.log(
      candidate.id + ": " + verified + " verified, " + failed + " failed.",
    );
    return failed === 0;
  });
}

export async function reportSuite(out, suite) {
  const folder = join(out, "candidates");
  const directories = await readdir(folder, { withFileTypes: true });
  const entries = [],
    games = new Set();
  for (const item of directories.filter((d) => d.isDirectory())) {
    const dir = join(folder, item.name);
    const candidate = await optionalJSON(join(dir, "candidate.json"));
    if (!candidate) continue;
    validateCandidate(candidate);
    assert.equal(candidate.id, item.name, "Misplaced candidate configuration");
    const cells = cellsFor(suite, candidate);
    const entry = {
      candidate,
      cells,
      matchIndices: [...new Set(cells.map((c) => c.matchIndex))],
      rounds: [],
      failures: [],
    };
    const names = new Set(await readdir(dir));
    const withdrawal = await optionalJSON(join(dir, "withdrawal.json"));
    if (withdrawal) entry.failures.push(withdrawal);
    for (const cell of cells) {
      const name = cellName(cell);
      if (!names.has(name)) {
        const failure = await optionalJSON(join(dir, name + ".failure.json"));
        if (failure) entry.failures.push(failure);
        continue;
      }
      try {
        const report = await readVerified(join(dir, name), {
          suite,
          candidate,
          ...cell,
        });
        assert.ok(!games.has(report.gameId), "Duplicate game ID");
        games.add(report.gameId);
        // Release full seat histories after validation. Standings use just the decision count.
        const compact = {
          completed: report.completed,
          ledgerVerified: report.ledgerVerified,
          replay: report.replay,
          seats: report.seats,
          harness: report.harness,
          decisionCount: report.decisions.length,
        };
        entry.rounds.push({
          ...cell,
          ...matchSetup(cell.matchIndex, cell.roundIndex),
          report: compact,
          path: ["candidates", item.name, name].join("/"),
        });
      } catch (error) {
        entry.failures.push({
          ...cell,
          code: "VERIFICATION_FAILURE",
          error: error.message,
        });
      }
    }
    entries.push(entry);
  }
  const standings = buildStandings({ ...suite, entries });
  await saveStandings(out, standings);
  return standings;
}

async function main() {
  const [, , mode, ...args] = process.argv;
  assert.ok(
    ["run", "resume", "report"].includes(mode),
    "Usage: node eval/benchmark.mjs run|resume|report --out DIR [--candidate ID | --config FILE]",
  );
  const { values } = parseArgs({
    args,
    options: {
      out: { type: "string", default: "eval/runs/benchmark-v3" },
      candidate: { type: "string" },
      config: { type: "string" },
      python: { type: "string", default: "python" },
      smoke: { type: "boolean" },
      "decision-ms": { type: "string" },
    },
  });
  const out = resolve(values.out);
  if (values["decision-ms"] !== undefined) {
    const limit = Number(values["decision-ms"]);
    assert.ok(
      Number.isSafeInteger(limit) && limit > 0 && limit <= 2147483647,
      "--decision-ms must be 1 through 2147483647",
    );
  }
  const suite = await openSuite(out, mode, values);
  if (mode === "report") {
    const standings = await reportSuite(out, suite);
    console.log(join(out, "standings.md"));
    if (standings.candidates.some((c) => c.failures.length))
      process.exitCode = 1;
  } else {
    const candidate = await candidateFor(values, suite);
    if (!(await runCandidate(out, suite, candidate, mode, values.python)))
      process.exitCode = 1;
  }
}
if (
  process.argv[1] &&
  pathToFileURL(resolve(process.argv[1])).href === import.meta.url
)
  main().catch((error) => {
    console.error(error.message);
    process.exitCode = 1;
  });
