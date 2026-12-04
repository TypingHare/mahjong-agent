// Mirrors the team controller's pre-worker discard gate. A seat may also have
// a legal kong on its own turn while holding tiles from its declared missing suit.
export function canClearMissingSuit(view, seat) {
  const missing = view.players[seat].missing;
  return (
    view.phase === "discard" &&
    view.turn === seat &&
    view.options.includes("discard") &&
    Number.isInteger(missing) &&
    view.legalDiscards.some((tile) => Math.floor(tile / 9) === missing)
  );
}

/** Identify an unpaid rule decision using only the acting seat's view and trace. */
export function isClearFirstAttempt(view, seat, attempt) {
  const move = attempt.controller?.move;
  return (
    attempt.controller?.source === "fixed" &&
    attempt.controller.justification ===
      "rule: discard the missing suit first" &&
    attempt.fallback === false &&
    attempt.workers?.length === 0 &&
    ["inputTokens", "outputTokens", "costUsd"].every(
      (k) => attempt.usage?.[k] === 0,
    ) &&
    canClearMissingSuit(view, seat) &&
    (view.options.length > 1 || new Set(view.legalDiscards).size > 1) &&
    move?.action === "discard" &&
    view.legalDiscards.includes(move.tile) &&
    Math.floor(move.tile / 9) === view.players[seat].missing
  );
}
