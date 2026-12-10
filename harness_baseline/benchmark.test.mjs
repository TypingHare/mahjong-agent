import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { playRound } from "../eval/benchmark-round.mjs";
import { matchSetup } from "../eval/benchmark-suite.mjs";
import { cellName } from "../eval/benchmark.mjs";
import { runTournament } from "../eval/tournament.mjs";
import { dispatchPolicy } from "./benchmark.mjs";
import { gateEvidence } from "./clear-first-pilot.mjs";
import {
  candidateId,
  cells,
  comparison,
  legacyId,
  outstandingFailures,
  rulesEvidence,
} from "./comparison.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));
const python =
  process.env.MAHJONG_HARNESS_PYTHON ??
  join(
    root,
    "harness",
    ".venv",
    process.platform === "win32" ? "Scripts/python.exe" : "bin/python",
  );
const dir = fileURLToPath(new URL("./", import.meta.url));

test("a resumed schedule reuses verified seats and continues past one timeout", async (t) => {
  const out = await mkdtemp(join(tmpdir(), "mahjong-baseline-resume-"));
  t.after(() => rm(out, { recursive: true, force: true }));
  const config = join(out, "updated.json");
  const fixed = {
    out,
    seed: "resume-fixture",
    deals: "1",
    jobs: 1,
    opponent: "simple",
    quiet: true,
  };
  const original = await runTournament("fixed", {
    ...fixed,
    player: ["simple"],
    includeCell: (c) => c.roundIndex === 0,
  });
  const reused = new Set(original.rounds.map(cellName));
  const marker = join(out, "retry");
  const source = `
    import {createInterface} from "node:readline";
    import {existsSync} from "node:fs";
    import {simpleMove} from ${JSON.stringify(new URL("../eval/benchmark-seat.mjs", import.meta.url).href)};
    for await (const line of createInterface({input:process.stdin})) {
      const {seat,view,choose} = JSON.parse(line);
      if (choose && seat === 1 && !existsSync(${JSON.stringify(marker)})) process.exit(75);
      console.log(JSON.stringify(choose ? {move:simpleMove(view,seat)} : {}));
    }`;
  await writeFile(
    config,
    JSON.stringify({
      id: candidateId,
      kind: "command",
      revision: "mock",
      command: [process.execPath, "--input-type=module", "-e", source],
    }),
  );
  const attempt = () =>
    runTournament("fixed", {
      ...fixed,
      player: [config],
      "retry-failed": true,
      ...dispatchPolicy(reused),
    });
  const partial = await attempt();
  assert.deepEqual(
    partial.rounds.filter((r) => r.id === candidateId).map((r) => r.roundIndex),
    [2, 3],
  );
  assert.equal(partial.failures.length, 1);
  await writeFile(marker, "retry");
  const retried = await attempt();
  assert.equal(retried.rounds.length, 4);
  assert.equal(new Set(retried.rounds.map(cellName)).size, 4);
  assert.equal(
    retried.rounds.find((r) => r.id === "simple").gameId,
    original.rounds[0].gameId,
  );
  assert.deepEqual(
    outstandingFailures(
      retried.rounds,
      partial.failures.map((f) => ({ ...f, id: legacyId })),
    ),
    [],
  );
  const policy = dispatchPolicy(new Set());
  const failure = { error: "Candidate seat 1: Seat process closed (75)" };
  assert.equal(policy["stop-on-failure"](failure), false);
  assert.equal(policy["stop-on-failure"](failure), true);
  assert.equal(
    policy["stop-on-failure"]({ error: "Seat process closed (1)" }),
    true,
  );
});
const fake = `import sys,json
sys.path.insert(0,sys.argv[1])
import seat
from types import SimpleNamespace
class Fake:
    calls = 0
    async def complete(self,rules,text,timeout):
        assert rules == seat.RULES
        payload = json.loads(text)
        view = payload["state"]
        assert not {"wall","seed","key","deadline"} & view.keys()
        assert all(not p.get("hand") for i,p in enumerate(view["players"]) if i != payload["seat"])
        self.calls += 1
        return SimpleNamespace(text='{"choice":0}' if self.calls%5 else 'bad',input_tokens=42,output_tokens=4)
# The fake completes synchronously. This drives the real coroutine and stdin protocol without networking.
async def verify():
    model = Fake()
    await seat.serve(lambda _:model)
try: verify().send(None)
except StopIteration: pass
`;

test("one offline arena round verifies submitted choices, malformed replies and receipts", async () => {
  const candidate = {
    id: "fixture",
    kind: "command",
    revision: "fixture",
    command: [python, "-B", "-c", fake, dir],
  };
  const simple = { id: "simple", kind: "simple", revision: "fixture" };
  const { archive, trace, report } = await playRound({
    candidate,
    seat: 0,
    dealer: 1,
    seed: "rules-only-test",
    matchIndex: 0,
    roundIndex: 0,
    suiteId: "fixture",
    opponentVersion: "fixture",
    participants: [candidate, simple, simple, simple],
  });
  const evidence = rulesEvidence(archive.game, 0, trace);
  assert.ok(report.ledgerVerified && report.replay.verified);
  assert.ok(evidence.decisions >= 5);
  assert.equal(evidence.fallbacks, Math.floor(evidence.decisions / 5));
  assert.equal(evidence.timeouts, 0);
  assert.throws(() => rulesEvidence(archive.game, 0, []));
});

test("clear-first replays verify all eligible discards and preserve nano on every other decision", async () => {
  // The test substitutes the provider with a counted responder and uses the production plugin.
  const source = fake
    .replace("import seat\n", "import seat, clear_first_seat\n")
    .replace(
      "await seat.serve(lambda _:model)",
      `async def logged(request, client):
        before = model.calls
        reply = await clear_first_seat.choose(request, client)
        assert model.calls-before == (0 if reply["controller"]["source"]=="fixed" else 1)
        return reply
    await clear_first_seat.serve(lambda _:model, logged)`,
    );
  const candidate = {
    id: "fixture-clear",
    kind: "command",
    revision: "fixture",
    command: [python, "-B", "-c", source, dir],
  };
  const simple = { id: "simple", kind: "simple", revision: "fixture" };
  const { archive, trace } = await playRound({
    candidate,
    seat: 0,
    dealer: 1,
    seed: "rules-only-test",
    matchIndex: 0,
    roundIndex: 0,
    suiteId: "fixture",
    opponentVersion: "fixture",
    participants: [candidate, simple, simple, simple],
  });
  const evidence = gateEvidence(archive, 0, trace);
  assert.ok(
    evidence.forcedMissingDiscards > 0 &&
      evidence.decisions > evidence.forcedMissingDiscards,
  );
  const altered = structuredClone(trace);
  altered.find((t) => t.controller?.source === "fixed").usage.inputTokens = 1;
  assert.throws(() => gateEvidence(archive, 0, altered));
});

test("matched totals use all four seats and incomplete schedules have no 100-game delta", () => {
  const full = cells.map((c) => ({
    ...c,
    ...matchSetup(c.matchIndex, c.roundIndex),
    score: 3,
    pigRounds: 0,
    fallbacks: 0,
    timeouts: 0,
    gameId: "full-" + c.matchIndex + "-" + c.roundIndex,
  }));
  const baseline = full.map((r) => ({
    ...r,
    score: 1,
    gameId: "baseline-" + r.gameId,
  }));
  const result = comparison(full, baseline, "seed");
  assert.equal(result.fullMinusBaseline, 200);
  assert.equal(result.paired.meanDifference, 2);
  assert.deepEqual(result.paired.confidence95, [2, 2]);
  const partial = comparison(full, baseline.slice(0, 99), "seed");
  assert.equal(partial.fullMinusBaseline, null);
  assert.equal(partial.paired.pairedRounds, 96);
  assert.equal(partial.players[1].totalScore, null);
  assert.throws(() => comparison(full, [baseline[1], baseline[1]], "seed"));
  assert.throws(() => comparison(full, [{ ...baseline[0], seat: 2 }], "seed"));
});
