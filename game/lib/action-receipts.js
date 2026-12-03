/** Only index confirmed gameplay actions. Receipts belong to the account that
 * played the action and survive both room cleanup and process restart via the
 * active/archived game decision records. */
export function validActionId(id) {
  return typeof id === "string" && /^[A-Za-z0-9_.:-]{1,128}$/.test(id);
}

function fingerprint(m) {
  return JSON.stringify([m.key, m.action, m.tile, m.tiles, m.missing]);
}

export class ActionReceipts {
  #entries = new Map();

  remember(game, decision) {
    if (!validActionId(decision?.actionId)) return;
    const account = game.players[decision.seat].name;
    const receipt = {
      actionId: decision.actionId,
      gameId: game.id,
      key: decision.key,
      seat: decision.seat,
      status: "accepted",
    };
    this.#entries.set(JSON.stringify([account, decision.actionId]), {
      receipt,
      fingerprint: fingerprint(decision),
    });
    return receipt;
  }

  lookup(account, id, move) {
    const found = this.#entries.get(JSON.stringify([account, id]));
    if (found && move && found.fingerprint !== fingerprint(move))
      throw Error("actionIdConflict");
    return found?.receipt ?? null;
  }
}
