import test from "node:test";
import assert from "node:assert/strict";
import { deal, key } from "../../game/lib/engine.js";
import { seededWall } from "../baseline.mjs";
import { createCandidateClient, simpleMove } from "../benchmark-seat.mjs";
import { playRound, takeTurn } from "../benchmark-round.mjs";

const candidate = { kind: "simple", id: "simple", revision: "test" };
function opening() {
  return deal(["S0", "S1", "S2", "S3"], 0, (n) => seededWall("seat-test", n));
}

test("illegal submissions retry under the same deadline and accepted attempt joins to the archive", async () => {
  const game = opening(),
    trace = [],
    requests = [];
  await takeTurn({
    game,
    actor: 0,
    candidateSeat: 0,
    candidate,
    decisionMs: 1000,
    trace,
    client: {
      request(r) {
        requests.push(r);
        assert.equal(r.view.players[1].hand, undefined);
        assert.equal(r.view.key, key(game));
        return {
          move:
            requests.length === 1
              ? { action: "boom" }
              : simpleMove(r.view, r.seat),
        };
      },
    },
  });
  assert.equal(game.decisions.length, 1);
  assert.equal(game.decisions[0].attemptId, "2");
  assert.equal(requests[0].deadlineAt, requests[1].deadlineAt);
  assert.match(requests[1].error, /Illegal/);
  assert.deepEqual(
    trace.map((a) => a.status),
    ["rejected", "accepted"],
  );
});

test("a missing reply yields the same legal timeout move on the same opening", async () => {
  const moves = [];
  for (let i = 0; i < 2; i++) {
    const game = opening(),
      trace = [];
    let cancelled = false;
    const client = {
      request(_, { signal }) {
        signal.addEventListener("abort", () => {
          cancelled = true;
        });
        return new Promise(() => {});
      },
    };
    await takeTurn({
      game,
      actor: 0,
      candidateSeat: 0,
      client,
      candidate,
      decisionMs: 15,
      trace,
    });
    assert.equal(cancelled, true);
    assert.equal(trace[0].status, "timeout");
    assert.equal(game.decisions[0].origin, "timeout");
    moves.push(game.decisions[0].tiles);
  }
  assert.deepEqual(moves[0], moves[1]);
});

test("both worker proposals join to a single independently accepted move and its receipt", async () => {
  const game = opening(),
    trace = [],
    receipts = [];
  await takeTurn({
    game,
    actor: 0,
    candidateSeat: 0,
    candidate,
    decisionMs: 1000,
    trace,
    client: {
      request(r) {
        if (r.receipt) {
          assert.equal(game.decisions.length, 1);
          receipts.push(r.receipt);
          return {};
        }
        const move = simpleMove(r.view, r.seat);
        return {
          move,
          actionId: "fleet-1",
          workers: [
            { id: "w1", move },
            { id: "w2", move },
          ],
          controller: { source: "fleet" },
          usage: { costUsd: 0.001 },
        };
      },
    },
  });
  assert.equal(trace.length, 1);
  assert.equal(trace[0].workers.length, 2);
  assert.equal(trace[0].usage.costUsd, 0.001);
  assert.deepEqual(receipts, [trace[0].receipt]);
  assert.equal(game.decisions[0].actionId, receipts[0].actionId);
});

test("command candidate protocol distinguishes process exit and timeout, and discards stale replies", async () => {
  const script =
    "require('node:readline').createInterface({input:process.stdin}).on('line',line=>{ const r=JSON.parse(line); if(r.crash) process.exit(3); if(r.stall) return; console.log(JSON.stringify({value:r.value})); });";
  const client = createCandidateClient({
    candidate: { kind: "command", command: [process.execPath, "-e", script] },
  });
  try {
    assert.deepEqual(await client.request({ value: 1 }), { value: 1 });
    const controller = new AbortController();
    const pending = client.request(
      { stall: true },
      { signal: controller.signal },
    );
    controller.abort(Error("expired"));
    await assert.rejects(pending, /expired/);
    assert.deepEqual(await client.request({ value: 2 }), { value: 2 });
    await assert.rejects(client.request({ crash: true }), /closed/);
  } finally {
    client.close();
  }
});

test("a candidate crash prevents scoring and is explicit in the failure", async () => {
  const game = opening(),
    trace = [];
  await assert.rejects(
    takeTurn({
      game,
      actor: 0,
      candidateSeat: 0,
      candidate,
      decisionMs: 2000,
      trace,
      client: {
        request() {
          throw Error("script died");
        },
      },
    }),
    { code: "CANDIDATE_FAILURE" },
  );
  assert.equal(game.decisions.length, 0);
});

test("a real candidate round always has three Ebony opponents and a verified settlement", async () => {
  const result = await playRound({
    seed: "round-smoke",
    dealer: 1,
    seat: 2,
    candidate,
    opponentVersion: "test",
    matchIndex: 0,
    roundIndex: 2,
    suiteId: "public-smoke",
  });
  assert.deepEqual(
    result.manifest.opponents.map((p) => p.account),
    ["Ebony0", "Ebony1", "Ebony3"],
  );
  assert.deepEqual(
    result.archive.game.openings[0].wall,
    seededWall("round-smoke", 0),
  );
  assert.ok(result.report.replay.verified && result.report.ledgerVerified);
  assert.ok(result.report.decisions.length);
  assert.ok(result.report.decisions.every((d) => d.origin === "harness"));
});
