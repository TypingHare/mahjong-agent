import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtemp, readFile, writeFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { lineupFor, pigSettlement, runTournament } from "../tournament.mjs";

const read = async (path) => JSON.parse(await readFile(path, "utf8"));
const allocate = async (t) => {
  const path = await mkdtemp(join(tmpdir(), "mahjong-tournament-test-"));
  t.after(() => rm(path, { recursive: true, force: true }));
  return path;
};

test("all four policies get every physical seat and every dealer-relative role across rotations", () => {
  const players = ["a", "b", "c", "d"].map((id) => ({ id }));
  for (let deal = 0; deal < 25; deal++) {
    const seats = players.map(() => new Set()),
      roles = players.map(() => new Set());
    for (let r = 0; r < 4; r++) {
      const { participants, dealer } = lineupFor(
        "mixed",
        players,
        null,
        deal,
        r,
      );
      for (const [i, p] of players.entries()) {
        const seat = participants.indexOf(p);
        seats[i].add(seat);
        roles[i].add((seat - dealer + 4) % 4);
      }
    }
    assert.ok(seats.concat(roles).every((s) => s.size === 4));
  }
});

test("a missing-suit penalty round counts once with multiple payees or no payment", () => {
  const game = {
    players: [
      { name: "A", status: "pig" },
      { name: "B", status: "ready" },
      { name: "C", status: "unready" },
      { name: "D", status: "won" },
    ],
    ledger: [
      { type: "pig", from: "A", to: "B", amount: 16 },
      { type: "pig", from: "A", to: "C", amount: 16 },
      { type: "refund", from: "A", to: "B", amount: 2 },
    ],
  };
  assert.deepEqual(pigSettlement(game), {
    pigRounds: [1, 0, 0, 0],
    pigPaid: [32, 0, 0, 0],
  });
  const allPig = {
    players: game.players.map((p) => ({ ...p, status: "pig" })),
    ledger: [],
  };
  assert.deepEqual(pigSettlement(allPig), {
    pigRounds: [1, 1, 1, 1],
    pigPaid: [0, 0, 0, 0],
  });
});

test("fixed competition verifies all seats, shares walls, survives resume and rejects a different opponent", async (t) => {
  const out = await allocate(t);
  const v = {
    out,
    player: ["simple"],
    opponent: "simple",
    seed: "same",
    deals: "1",
    jobs: "2",
  };
  const first = await runTournament("fixed", v);
  assert.equal(first.players[0].totalScore, 0); // Four identical policies on the same four openings.
  assert.equal(first.players[0].dealerRounds, 1);
  const openings = [];
  for (const r of first.rounds) {
    const dir = join(out, r.path);
    const archive = await read(join(dir, "archive.json"));
    const manifest = await read(join(dir, "manifest.json"));
    const trace = await read(join(dir, "trace.json"));
    assert.ok(trace.length && trace.every((a) => a.seat === r.seat));
    assert.equal(manifest.participants.length, 4);
    assert.equal(
      r.scores.reduce((a, b) => a + b, 0),
      0,
    );
    assert.deepEqual(
      r.pigRounds,
      archive.game.players.map((p) => Number(p.status === "pig")),
    );
    assert.deepEqual(
      r.pigPaid,
      archive.game.players.map((p) =>
        archive.game.ledger
          .filter((l) => l.type === "pig" && l.from === p.name)
          .reduce((s, l) => s + l.amount, 0),
      ),
    );
    openings.push(archive.game.openings[0].wall);
  }
  assert.ok(
    openings.every((w) => JSON.stringify(w) === JSON.stringify(openings[0])),
  );
  // A pre-upgrade report lacks these fields. Resume must use the original archives.
  const legacy = structuredClone(first);
  for (const row of [...legacy.players, ...legacy.rounds]) {
    delete row.pigRounds;
    delete row.pigPaid;
  }
  await writeFile(join(out, "results.json"), JSON.stringify(legacy));
  const again = await runTournament("fixed", v);
  assert.deepEqual(again, first);
  assert.match(
    await readFile(join(out, "results.md"), "utf8"),
    /Missing-suit penalty rounds \| Penalty points paid/,
  );
  assert.match(
    await readFile(join(out, "totals.svg"), "utf8"),
    /Missing-suit penalty rounds/,
  );
  assert.match(
    await readFile(join(out, "totals.svg"), "utf8"),
    /1\/4 planned entrants/,
  );
  await assert.rejects(
    runTournament("fixed", { ...v, opponent: "ebony" }),
    /settings, lineup or pinned sources changed/,
  );
  const path = join(out, first.rounds[0].path, "manifest.json");
  const manifest = await read(path);
  manifest.participants[0].revision = "wrong";
  await writeFile(path, JSON.stringify(manifest));
  await assert.rejects(
    runTournament("fixed", v),
    /Wrong policies or seat order/,
  );
});

test("a fifth fixed entrant uses the existing suite ID, rotations and walls", async (t) => {
  const out = await allocate(t);
  const first = await runTournament("fixed", {
    out,
    player: ["simple"],
    opponent: "simple",
    seed: "original",
    deals: "1",
  });
  const frozen = await readFile(join(out, "suite.json"), "utf8");
  const refs = [];
  for (let i = 2; i <= 5; i++) {
    const path = join(out, "policy" + i + ".json");
    await writeFile(
      path,
      JSON.stringify({ id: "policy" + i, kind: "simple", revision: "test" }),
    );
    refs.push(path);
  }
  const planned = await runTournament("fixed", {
    out,
    player: refs.slice(0, 3),
    "report-only": true,
    "expected-players": "5",
  });
  assert.equal(planned.players.length, 4);
  assert.equal(planned.expectedPlayers, 5);
  const ordinaryReport = await runTournament("report", { out });
  assert.deepEqual(ordinaryReport, planned);
  const resumed = await runTournament("fixed", { out, player: ["simple"] });
  assert.deepEqual(resumed, planned);
  assert.match(await readFile(join(out, "results.md"), "utf8"), /4\/5 planned/);
  const expanded = await runTournament("fixed", { out, player: [refs[3]] });
  assert.equal(expanded.expectedPlayers, 5);
  assert.equal(expanded.players.length, 5);
  assert.equal(expanded.suiteId, first.suiteId);
  assert.equal(await readFile(join(out, "suite.json"), "utf8"), frozen);
  assert.deepEqual(
    expanded.rounds.filter((r) => r.id === "simple"),
    first.rounds,
  );
  const fifth = expanded.rounds.filter((r) => r.id === "policy5");
  assert.equal(fifth.length, 4);
  for (let i = 0; i < 4; i++) {
    assert.equal(fifth[i].seat, first.rounds[i].seat);
    const opening = async (r) =>
      (await read(join(out, r.path, "archive.json"))).game.openings.map(
        (o) => o.wall,
      );
    assert.deepEqual(await opening(fifth[i]), await opening(first.rounds[i]));
  }
  const refreshed = await runTournament("report", {
    out,
    "expected-players": "3",
  });
  assert.deepEqual(refreshed, expanded);
});

test("four-way results total each policy's signed scores from its varying seat", async (t) => {
  const out = await allocate(t);
  // Synthetic fixtures exercise policy/seat attribution without four external processes.
  const refs = [];
  for (const i of [0, 1, 2, 3]) {
    const file = join(out, "test-player-" + i + ".json");
    await writeFile(
      file,
      JSON.stringify({
        id: "test-player-" + i,
        kind: "simple",
        revision: "fixture-" + i,
      }),
    );
    refs.push(file);
  }
  const v = { out, player: refs, deals: "1", seed: "mixed-fixture", jobs: "2" };
  const result = await runTournament("mixed", v);
  assert.equal(result.rounds.length, 4);
  for (const player of result.players) {
    const expected = result.rounds.reduce(
      (sum, r) => sum + r.scores[r.playerIds.indexOf(player.id)],
      0,
    );
    assert.equal(player.totalScore, expected);
    for (const metric of ["pigPaid", "pigRounds"])
      assert.equal(
        player[metric],
        result.rounds.reduce(
          (sum, r) => sum + r[metric][r.playerIds.indexOf(player.id)],
          0,
        ),
      );
    assert.equal(player.verified, 4);
    assert.equal(player.dealerRounds, 1);
  }
  assert.equal(
    result.players.reduce((s, r) => s + r.totalScore, 0),
    0,
  );
  const trace = await read(
    join(out, result.rounds[0].path, "table-trace.json"),
  );
  assert.equal(new Set(trace.map((a) => a.seat)).size, 4);
  await assert.rejects(
    runTournament("mixed", { ...v, player: [...refs].reverse() }),
    /settings, lineup or pinned sources changed/,
  );
  await assert.rejects(
    runTournament("mixed", { ...v, player: refs.slice(0, 3) }),
    /four distinct/,
  );
  await assert.rejects(
    runTournament("mixed", { ...v, "expected-players": "5" }),
    /Invalid --expected-players/,
  );
});

test("stop-on-failure publishes partial coverage and resumes only after an explicit retry", async (t) => {
  const out = await allocate(t);
  const config = join(out, "fixture.json");
  const launches = join(out, "launches.txt");
  const recovered = join(out, "recovered");
  const policyUrl = new URL("../benchmark-seat.mjs", import.meta.url).href;
  // The first round completes; the second subprocess exits. A marker simulates
  // resolution of the external failure, without contacting a model provider.
  const source = `
    import { simpleMove } from ${JSON.stringify(policyUrl)};
    import { appendFileSync, existsSync } from 'node:fs';
    import { createInterface } from 'node:readline';
    const previous = existsSync(${JSON.stringify(launches)});
    appendFileSync(${JSON.stringify(launches)}, "started\\n");
    if (previous && !existsSync(${JSON.stringify(recovered)})) process.exit(1);
    const lines = createInterface({ input: process.stdin });
    for await (const line of lines) {
      const { seat, view, choose } = JSON.parse(line);
      console.log(JSON.stringify(choose ? {move: simpleMove(view, seat)} : {}));
    }`;
  await writeFile(
    config,
    JSON.stringify({
      id: "recovery-test",
      kind: "command",
      revision: "fixture",
      command: [process.execPath, "--input-type=module", "--eval", source],
    }),
  );
  const v = {
    out,
    player: [config],
    opponent: "simple",
    seed: "recover",
    deals: "1",
    jobs: "1",
    "stop-on-failure": true,
  };
  const attempts = async () =>
    (await readFile(launches, "utf8")).trim().split("\n").length;
  const initial = await runTournament("fixed", v);
  assert.equal(await attempts(), 2);
  assert.equal(initial.rounds.length, 1);
  assert.equal(initial.failures.length, 1);
  assert.equal(initial.players[0].totalScore, null);
  assert.equal((await read(join(out, "results.json"))).players[0].verified, 1);
  await writeFile(recovered, "recovered");
  const unchanged = await runTournament("fixed", v);
  assert.equal(await attempts(), 2);
  assert.equal(unchanged.failures.length, 1);
  const resumed = await runTournament("fixed", { ...v, "retry-failed": true });
  assert.equal(await attempts(), 5);
  assert.equal(resumed.rounds[0].gameId, initial.rounds[0].gameId);
  assert.equal(resumed.rounds.length, 4);
  assert.equal(resumed.failures.length, 0);
  assert.equal(resumed.players[0].totalScore, 0);
});
