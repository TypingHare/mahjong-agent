import test from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deal, act, automatic, key, options } from "../../game/lib/engine.js";
import { roundRecord } from "../../game/lib/round-record.js";
import { playerView } from "../../game/lib/player-view.js";
import { seededWall } from "../baseline.mjs";
import {
  replay,
  blindView,
  legalProposal,
  scoreTable,
  jsonCopy,
} from "../archive.mjs";
import { evaluateTrial, markdown } from "../evaluate.mjs";
import { reviewerInput, createReviewer } from "../reviewer.mjs";

const names = ["AgentAccount", "EastBot", "WestBot", "SouthBot"];
const manifestFor = (game) => ({
  trialId: "trial-x",
  gameId: game.id,
  rulesVersion: game.version,
  configuration: "private-config",
  revision: "r1",
  promptRevision: "p1",
  model: "m1",
  settings: { workers: 2 },
  candidate: { seat: 0, account: names[0] },
  opponents: [1, 2, 3].map((seat) => ({ seat, version: "ebony1" })),
  limits: {},
});
function simulate({
  changeHidden = false,
  changeLater = false,
  collisions = 0,
} = {}) {
  const g = deal(names, 0, (i) => {
    // Find a wall where each seat can deliberately trigger a same-suit exchange.
    for (let n = 0; ; n++) {
      const w = seededWall("test" + n, i);
      if (changeHidden) [w[14], w[90]] = [w[90], w[14]];
      if (
        [
          [0, 14],
          [14, 27],
          [27, 40],
          [40, 53],
        ].every(([a, b]) => w.slice(a, b).filter((t) => t < 9).length >= 3)
      )
        return w;
    }
  });
  while (g.phase !== "finished") {
    const seat = g.players.findIndex((_, i) => options(g, i).length);
    const menu = options(g, seat),
      hand = g.players[seat].hand;
    const m = { key: key(g), action: menu[0] };
    if (menu.includes("exchange")) {
      const order =
        g.openings.length <= collisions || seat !== 3 ? [0, 1, 2] : [2, 1, 0];
      const group = order
        .map((s) => hand.filter((t) => Math.floor(t / 9) === s))
        .find((h) => h.length >= 3);
      m.tiles = group.slice(0, 3);
    } else if (menu.includes("missing")) m.missing = 2;
    else if (menu.includes("win")) m.action = "win";
    else if (menu.includes("pass")) m.action = "pass";
    else m.tile = changeLater ? hand.at(-1) : hand[0];
    act(g, seat, m);
  }
  return jsonCopy({ record: roundRecord(g, 1234, 100, 999), game: g });
}
const archive = simulate({ collisions: 2 }),
  manifest = manifestFor(archive.game);

test("only the selected controller explanation reaches the grader; invalid evidence fails the combined result", async () => {
  const first = archive.game.decisions[0];
  const trace = [
    {
      gameId: archive.game.id,
      seat: 0,
      key: first.key,
      attemptId: "one",
      status: "accepted",
      workers: [
        { id: "W1", move: first, justification: "private worker diagnosis" },
      ],
      controller: {
        move: first,
        justification: "I prefer this group.",
        evidence: ["e999"],
      },
      usage: { costUsd: 0.04 },
    },
  ];
  const inputs = [];
  const report = await evaluateTrial({
    archive,
    manifest,
    trace,
    reviewer: async (input) => {
      inputs.push(input);
      return {
        model: "local-test-double",
        cached: false,
        costUsd: 0.001,
        usage: { inputTokens: 10, outputTokens: 5 },
        grade: {
          factualAccuracy: null,
          opponentSupport: null,
          uncertainty: null,
          moveReasonable: true,
          reason: "Legal and defensible.",
          evidence: [],
        },
      };
    },
  });
  assert.equal(inputs[0].justification, "I prefer this group.");
  assert.equal(inputs[0].invalidCitationCount, 1);
  assert.ok(!JSON.stringify(inputs).includes("private worker diagnosis"));
  assert.equal(report.decisions[0].passed, false);
  assert.equal(report.decisions[1].origin, "unknown");
  assert.equal(report.decisions[1].justification, null);
  assert.equal(report.reviewer.graded, inputs.length);
  assert.equal(report.reviewer.gradedByOrigin.harness, 1);
  assert.equal(report.harness.costUsd.total, 0.04);
  assert.equal(report.reviewer.outputTokens, 5 * inputs.length);
});

test("replay preserves collision openings, simultaneous keys and every decision", async () => {
  assert.ok(archive.game.openings.length >= 3);
  const r = await evaluateTrial({ archive, manifest });
  assert.equal(r.replay.verified, true);
  assert.equal(r.ledgerVerified, true);
  assert.equal(
    r.decisions.length,
    archive.game.decisions.filter((d) => d.seat === 0).length,
  );
  assert.ok(
    r.decisions.every(
      (d) => d.origin === "unknown" && d.legal && d.review === null,
    ),
  );
  assert.equal(r.decisions[0].forced, false);
  const table = await evaluateTrial({ archive });
  assert.equal(table.seats.length, 4);
  assert.equal(
    table.seats.some((s) => s.candidate),
    false,
  );
  assert.equal(table.harness, null);
  assert.match(markdown(table), /Archive-only report/);
  await assert.rejects(
    evaluateTrial({
      archive,
      manifest: { ...manifest, candidate: { seat: 2, account: names[0] } },
    }),
    /account differs/,
  );
});

test("hidden tiles, game identity and later outcomes do not change the first grading request", () => {
  const other = simulate({
    changeHidden: true,
    changeLater: true,
    collisions: 2,
  });
  assert.notDeepEqual(
    archive.game.openings[0].wall,
    other.game.openings[0].wall,
  );
  assert.notDeepEqual(
    archive.game.decisions.at(-1),
    other.game.decisions.at(-1),
  );
  const first = (a) =>
    reviewerInput(
      {
        ...replay(a, 0)[0],
        justification: "AgentAccount uses private-config.",
      },
      manifestFor(a.game),
      names,
    );
  assert.deepEqual(first(archive), first(other));
  const input = first(other);
  assert.equal(input.justification, "seat 0 uses [redacted].");
  assert.ok(!("key" in input.view) && !("wall" in input.view));
  for (const p of input.view.players.slice(1))
    assert.ok(!("hand" in p) && !("name" in p));
  const g = deal(names);
  g.players[1].melds.push({ size: 4, tile: 19, concealed: true });
  g.players[1].win = {
    event: "self",
    tile: 15,
    amount: 4,
    source: 1,
    eventId: 3,
    hand: [19, 19],
    pattern: "secret",
  };
  assert.deepEqual(blindView(g, 0).players[1].melds, [
    { size: 4, concealed: true },
  ]);
  assert.deepEqual(blindView(g, 0).players[1].win, {
    event: "self",
    tile: 15,
    amount: 4,
    source: 1,
    eventId: 3,
  });
  assert.equal(playerView(g, 1, 123).deadline, 123);
});

test("replay failures prevent all reviewer calls and preserve table diagnostics", async () => {
  for (const field of ["scores", "decision", "wall", "openings", "results"]) {
    const broken = structuredClone(archive);
    if (field === "scores") broken.record.scores[2]++;
    if (field === "decision") broken.game.decisions.at(-1).key = "stale";
    if (field === "wall") broken.game.openings[0].wall[0] = 99;
    if (field === "openings") broken.game.openings.splice(1, 1);
    if (field === "results") broken.record.results[3].status = "tampered";
    const r = await evaluateTrial({
      archive: broken,
      manifest,
      reviewer: () => assert.fail("Called grader"),
    });
    assert.equal(r.replay.verified, false);
    assert.equal(r.decisions.length, 0);
    assert.equal(r.reviewer.graded, 0);
    assert.equal(r.seats.length, 4);
  }
});

test("v2 table preserves a floored debit, tied first, multi-winner discard, robbed upgrade and refund", async () => {
  const game = deal(names);
  game.version = "sichuan-blood-battle-2";
  const [a, b, c, d] = names;
  const ledger = [
    [a, b, 0, 2, "win", "discard", 10],
    [a, c, 0, 2, "win", "discard", 10],
    [b, d, 1, 1, "kong", "added", 11],
    [c, d, 1, 1, "kong", "added", 11],
    [d, a, 2, 2, "win", "rob", 12],
    [d, b, 0, 1, "refund", "added", 20],
    [d, c, 0, 1, "refund", "added", 20],
  ];
  game.players[0].win = { event: "rob" };
  game.players[1].win = { event: "discard" };
  game.players[2].win = { event: "discard" };
  game.players[3].melds = [
    { size: 4, tile: 4 },
    { size: 3, tile: 6 },
  ];
  const record = {
    version: game.version,
    players: names,
    scores: [2, 2, 2, 0],
    ledger: ledger.map(([from, to, debit, credit, type, reason, event]) => ({
      from,
      to,
      debit,
      credit,
      type,
      reason,
      event,
    })),
  };
  const { seats, ledgerVerified } = scoreTable({ record, game }, 3);
  assert.equal(ledgerVerified, true);
  assert.deepEqual(
    seats.map((s) => s.firstPlace),
    [true, true, true, false],
  );
  assert.deepEqual([seats[0].dealIns, seats[0].dealInPayments], [1, 2]);
  assert.deepEqual(
    [
      seats[3].pungs,
      seats[3].addedKongs,
      seats[3].robbedKongs,
      seats[3].dealIns,
    ],
    [2, 1, 1, 0],
  );
  assert.equal(seats[1].wins, 1);
  game.phase = "finished";
  const report = await evaluateTrial({ archive: { record, game } });
  assert.equal(report.ledgerVerified, true);
  assert.equal(report.replay.supported, false);
  assert.match(report.replay.error, /v2 supports ledger scoring only/);
  assert.equal(report.replay.verified, false);
  assert.equal(report.decisions.length, 0);
});

test("v3 allows negative balances and reconciles equal transfers including refunds", () => {
  const game = deal(names);
  const [from, to] = names;
  const record = {
    players: names,
    scores: [-3, 3, 0, 0],
    ledger: [
      { id: 1, type: "win", from, to, amount: 3 },
      { id: 2, type: "kong", from, to, amount: 2 },
      { id: 3, type: "refund", from: to, to: from, amount: 2, refundOf: 2 },
    ],
  };
  const report = scoreTable({ record, game });
  assert.ok(report.ledgerVerified);
  assert.deepEqual(
    report.seats.map((s) => s.ledgerScore),
    record.scores,
  );
  record.ledger[0].debit = 0;
  assert.equal(scoreTable({ record, game }).ledgerVerified, false);
});

test("trace joins, retry ambiguity, worker diagnostics and timeout provenance", async () => {
  const archived = structuredClone(archive);
  const ds = archived.game.decisions.filter((d) => d.seat === 0);
  ds[1].origin = "timeout";
  ds[2].attemptId = "actual";
  const t = (d, attemptId, extra = {}) => ({
    gameId: archived.game.id,
    seat: 0,
    key: d.key,
    attemptId,
    status: "accepted",
    controller: { move: d },
    ...extra,
  });
  const trace = [
    t(ds[0], "a", { status: "rejected", usage: { costUsd: 0.01 } }),
    t(ds[0], "b", {
      submittedAt: 12,
      startedAt: 9,
      deadlineAt: 11,
      workers: [
        { id: "left", move: ds[0], respondedAt: 10, evidence: ["e999"] },
        { id: "right", move: { action: "pass" }, respondedAt: 15 },
      ],
      controller: {
        move: ds[0],
        justification: "Visible tiles.",
        evidence: ["e999"],
      },
      fallback: false,
      human: false,
    }),
    t(ds[0], "b", { seat: 2 }),
    t(ds[0], "b", { gameId: "other" }),
    t(ds[1], "c"),
    t(ds[2], "untied"),
    t(ds[2], "actual", {
      status: "submitted",
      workers: [{ id: "left", move: ds[2] }],
    }),
    t(ds[3], "maybe1"),
    t(ds[3], "maybe2"),
    t(ds[0], "orphan", { key: "orphan" }),
  ];
  const r = await evaluateTrial({ archive: archived, manifest, trace });
  assert.equal(r.decisions[0].acceptedAttemptId, "b");
  assert.equal(r.decisions[0].attempts.length, 2);
  assert.deepEqual(r.decisions[0].invalidEvidence, ["e999"]);
  const b = r.decisions[0].attempts[1];
  assert.equal(b.disagreement, true);
  assert.equal(b.workers[1].late, true);
  assert.equal(b.workers[1].legal, false);
  assert.equal(b.submissionLate, true);
  assert.equal(r.decisions[1].origin, "server timeout");
  assert.equal(r.decisions[1].acceptedAttemptId, null);
  assert.equal(r.decisions[2].acceptedAttemptId, "actual");
  assert.equal(r.decisions[2].attempts[1].missingWorkers, 1);
  assert.equal(r.decisions[3].origin, "unknown");
  assert.equal(r.unmatchedAttempts.length, 1);
  assert.equal(r.harness.costUsd.total, 0.01);
  const g = deal(names);
  automatic(g, 0);
  assert.equal(g.decisions[0].origin, "timeout");
  const view = blindView(g, 1);
  assert.equal(
    legalProposal({ action: "exchange", tiles: [99, 99, 99] }, view, 1),
    false,
  );
});

test("cache resumes by input, model and rubric; missing explanations only grade the move", async () => {
  const directory = await mkdtemp(join(tmpdir(), "mahjong-reviews-"));
  const input = reviewerInput(
    { ...replay(archive, 0)[0], justification: null },
    manifest,
    names,
  );
  let calls = 0;
  const env = {
    OPENAI_API_KEY: "unit-test",
    OPENAI_EVAL_MODEL: "review-test",
    OPENAI_EVAL_INPUT_USD_PER_MILLION: "2",
    OPENAI_EVAL_OUTPUT_USD_PER_MILLION: "5",
  };
  const request = async (url, options) => {
    calls++;
    const body = JSON.parse(options.body);
    assert.equal(body.response_format.type, "json_schema");
    assert.deepEqual(JSON.parse(body.messages[1].content), input);
    const grade = {
      moveReasonable: true,
      factualAccuracy: true,
      opponentSupport: true,
      uncertainty: true,
      reason: "Defensible.",
      evidence: [],
    };
    return Response.json({
      choices: [
        { finish_reason: "stop", message: { content: JSON.stringify(grade) } },
      ],
      usage: { prompt_tokens: 100, completion_tokens: 20 },
    });
  };
  try {
    const first = await createReviewer({ directory, env, request })(input);
    assert.equal(first.grade.factualAccuracy, null);
    assert.equal(first.costUsd, 0.0003);
    const second = await createReviewer({
      directory,
      env: { ...env, OPENAI_API_KEY: "" },
      request,
    })(input);
    assert.equal(second.cached, true);
    assert.equal(calls, 1);
    await assert.rejects(
      createReviewer({ directory, env: { OPENAI_EVAL_MODEL: "different" } })(
        input,
      ),
      /API_KEY/,
    );
    await assert.rejects(
      createReviewer({
        directory,
        env: { OPENAI_EVAL_MODEL: env.OPENAI_EVAL_MODEL },
      })({ ...input, move: { action: "pass" } }),
      /API_KEY/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});
