import assert from "node:assert/strict";
import test from "node:test";
import { ActionReceipts, validActionId } from "../lib/action-receipts.js";
import { act, deal, key } from "../lib/engine.js";
import { simpleMove } from "../../eval/benchmark-seat.mjs";
import { playerView } from "../lib/player-view.js";

test("an accepted ID restores from the game record and only matches its owner and original move", () => {
  const game = deal(["A", "B", "C", "D"], 0);
  const message = {
    ...simpleMove(playerView(game, 0), 0),
    key: key(game),
    actionId: "action-1",
  };
  const index = new ActionReceipts();
  act(game, 0, message);
  const d = game.decisions.at(-1);
  d.actionId = message.actionId;
  const receipt = index.remember(game, d);
  assert.deepEqual(index.lookup("A", "action-1", message), receipt);
  assert.equal(index.lookup("B", "action-1"), null);
  assert.throws(() =>
    index.lookup("A", "action-1", { ...message, key: "other" }),
  );
  const restarted = new ActionReceipts(),
    archived = JSON.parse(JSON.stringify(game));
  restarted.remember(archived, archived.decisions[0]);
  assert.deepEqual(restarted.lookup("A", "action-1"), receipt);
  assert.equal(validActionId("../another"), false);
});
