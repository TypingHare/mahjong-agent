import assert from "node:assert/strict";

/**
 * A reaped process can charge only requests reserved before it ended. Count
 * every provider reservation in the padded interval against EACH worker.
 * Overlapping siblings and unrelated games therefore overestimate liability.
 * An unsettled provider row contributes its entire hold. Provider rows and
 * worker-reported usage are never edited. Retain the first bound permanently.
 */
export function boundExtensionHolds({
  fleet,
  scope,
  suiteId,
  fingerprint,
  attempts,
  requests,
  windows,
  reservationHash,
  apply,
}) {
  const table = "extension_worker_bounds";
  const existing = fleet
    .prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?")
    .get(table)
    ? fleet
        .prepare("SELECT * FROM extension_worker_bounds WHERE scope=?")
        .all(scope)
    : [];
  const known = new Set();
  const byId = new Map(attempts.map((a) => [a.id, a]));
  const inWindow = (r, w) => r.second >= w.from && r.second <= w.to;
  const liability = (r) => r.charged ?? r.held;
  for (const row of existing) {
    const a = byId.get(row.attempt_id),
      proof = JSON.parse(row.evidence);
    assert.ok(
      a &&
        a.actual === null &&
        a.reserved === proof.bound &&
        a.status === proof.status &&
        a.started === proof.started &&
        a.finished === proof.finished &&
        proof.suiteId === suiteId &&
        proof.fingerprint === fingerprint &&
        proof.original > proof.bound &&
        requests.length >= proof.providerRows &&
        reservationHash(requests.slice(0, proof.providerRows)) ===
          proof.providerHash,
      "Worker reservation or provider history differs from its recorded bound",
    );
    const hits = requests.filter((r) => inWindow(r, proof.window));
    assert.deepEqual(
      hits.map((r) => r.id),
      proof.calls.map((c) => c.id),
      "Provider history changed inside an audited worker interval",
    );
    assert.ok(
      hits.every((r, i) => liability(r) <= proof.calls[i].liability) &&
        proof.bound ===
          Math.ceil(proof.calls.reduce((n, c) => n + c.liability, 0) / 1000),
      "Audited provider liability increased",
    );
    known.add(a.id);
  }
  const updates = [];
  for (const slot of windows) {
    const a = byId.get(slot.attempt),
      w = slot.windowUtcSeconds;
    if (
      known.has(a.id) ||
      a.actual !== null ||
      !["timeout", "invalid"].includes(a.status) ||
      !Number.isSafeInteger(a.pid) ||
      a.pid <= 0 ||
      a.usage !== null ||
      w.to + 1 >= Math.floor(Date.now() / 1000)
    )
      continue;
    const detail = JSON.parse(a.detail ?? "null");
    if (
      !detail ||
      detail.id !== a.id ||
      detail.attemptId !== a.id ||
      detail.kind !== "team" ||
      detail.status !== a.status ||
      detail.usage !== null ||
      detail.respondedAt < a.started ||
      detail.respondedAt > a.finished ||
      !Number.isSafeInteger(detail.respondedAt)
    )
      continue;
    const calls = requests
      .filter((r) => inWindow(r, w))
      .map((r) => ({ id: r.id, liability: liability(r) }));
    const bound = Math.ceil(calls.reduce((n, r) => n + r.liability, 0) / 1000);
    if (bound < a.reserved)
      updates.push({
        attempt: a.id,
        job: a.job,
        original: a.reserved,
        bound,
        status: a.status,
        started: a.started,
        finished: a.finished,
        window: w,
        calls,
      });
  }
  if (apply && updates.length) {
    fleet.exec(
      "CREATE TABLE IF NOT EXISTS extension_worker_bounds(attempt_id TEXT PRIMARY KEY,scope TEXT NOT NULL,evidence TEXT NOT NULL)",
    );
    const write = fleet.prepare(
      "INSERT INTO extension_worker_bounds VALUES(?,?,?)",
    );
    const lower = fleet.prepare(
      "UPDATE attempts SET reserved=? WHERE id=? AND actual IS NULL AND reserved=?",
    );
    const providerHash = reservationHash(requests);
    for (const u of updates) {
      write.run(
        u.attempt,
        scope,
        JSON.stringify({
          ...u,
          suiteId,
          fingerprint,
          providerRows: requests.length,
          providerHash,
        }),
      );
      assert.equal(
        lower.run(u.bound, u.attempt, u.original).changes,
        1,
        "Worker reservation changed during its audit",
      );
    }
  }
  return updates;
}
