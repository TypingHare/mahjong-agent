# Play Sichuan Blood Battle with Ebony bots

Launch one, two, or three bots in a room with you, your friends, or your Mahjong
agent. The arena can start a round with two to four seated players. Each bot
runs the advanced Python policy from
[ebony72/Mahjong](https://github.com/ebony72/Mahjong/tree/2d46ffa0ba84f486c336935d8f3e105f4e39e5a2),
logs in with its own arena account, and receives its own player view over
WebSocket.

## Play online

1. From the repository root, set up Python 3.10 or newer. On Windows PowerShell,
   run:

    ```powershell
    python -m venv bot/.venv
    .\bot\.venv\Scripts\python.exe -m pip install -r bot/requirements.txt
    ```

    On macOS or Linux, use `python3 -m venv bot/.venv` and
    `bot/.venv/bin/python` as the interpreter.

2. Create a room on the arena, or have your agent create one. The owner starts
   in seat 0. Share the room number with anyone joining you.

3. Run one of these commands with your room number. Supply one account name per
   bot. The default server is
   [the team's online arena](https://app.jameschen.life/mahjong/).

    ```powershell
    .\bot\.venv\Scripts\python.exe bot/play.py --room 1234 --names TeamEbony1
    .\bot\.venv\Scripts\python.exe bot/play.py --room 1234 --names TeamEbony1 TeamEbony2
    .\bot\.venv\Scripts\python.exe bot/play.py --room 1234 --names TeamEbony1 TeamEbony2 TeamEbony3
    ```

    Omit `--names` to launch `Ebony1`, `Ebony2`, and `Ebony3`. The launcher
    reads one shared password from `bot/password.local` and signs in each bot
    automatically. On a new checkout, create this file with the bot password on
    a single line. Git ignores the file. Add `--signup` for new accounts.
    Existing accounts need their current password.

    If a bot uses a different password, set `MAHJONG_BOT_PASSWORD_1` for the
    first name, `MAHJONG_BOT_PASSWORD_2` for the second, or
    `MAHJONG_BOT_PASSWORD_3` for the third. Each override takes priority over
    the file. The launcher prompts only when neither source supplies a password.

4. Once everyone is seated, start the round as the room owner. After each round,
   each bot prints its score and action counts and stays online in the same
   seat. Start the next round from the room whenever you are ready. Press
   **Ctrl+C** in the launcher's terminal to stop all the bots. For a fixed
   number of rounds, add `--rounds 1` or another positive number.

The launcher reserves seat 0 for you or your agent. Use `--agent-seat` to
reserve a different seat (0–3). Bots keep their seats when reconnecting. Newly
seated bots take open seats in name order, skipping the reserved seat and anyone
already sitting down. To use a local server, add `--url http://127.0.0.1:3000`.
Include the URL prefix if the server uses one.

## Policy and attribution

The upstream revision is `2d46ffa0ba84f486c336935d8f3e105f4e39e5a2`. The
vendored Python modules and [MIT license](vendor/ebony72/license.md) are under
`vendor/ebony72/`. The adapter supports the current arena rules,
`sichuan-blood-battle-3`, and the earlier `sichuan-blood-battle-2` and
`sichuan-blood-battle-1`. Record the bot revision and the round's rules version
when comparing results.

Under v2 and v3, any tile in hand can be discarded. Ebony still prefers to clear
its own missing suit so it can win, and allows for opponents to keep theirs.
Under v3, scores start at zero and can go below zero, and the players' final
scores add up to zero. A winner's hand stays face down until the round ends; the
bot can still see the winning tile. Under v2, deductions stopped at zero, so a
payment could credit more than it deducted. Read each player's final score
directly from the completed record.

- The adapter uses upstream `daquex` after the exchange and `strategyz0614` for
  discards, pungs, and all three kinds of kong. It translates the arena's
  integer tiles into upstream suit/rank pairs.
- For the arena's clockwise exchange, it sends three tiles from the shortest
  eligible suit, preferring to keep duplicates and connected tiles. After a
  four-way collision it responds to the new exchange opportunity.
- This baseline accepts every legal win, including robbing an added kong. That
  avoids using upstream's win-decline calculation, which assumes different
  payouts. The arena decides legality and computes every payment.
- Each bot estimates opponents' suit counts from declared missing suits, visible
  discards and hand sizes. For its count of unseen tiles it also uses visible
  melds and revealed winning hands. A shared winning tile is counted once. The
  optional oracle comparison in the upstream discard function was removed.
- The client attaches the current game key to each move and ignores repeated
  snapshots of the same opportunity. If upstream fails to select a legal move,
  the adapter records a warning and passes or uses a legal discard. Final action
  counts describe client submissions. Use the server archive to verify accepted
  moves.

## Verify against the game server

Install Bun and run `bun install --frozen-lockfile` in `game/`. From the repo
root, run:

```powershell
.\bot\.venv\Scripts\python.exe -m unittest discover -s bot/tests -v
```

The integration tests start the repository's game server with temporary accounts
and play with each bot count. They also play two rounds in the same room with a
single launch and check each bot's actions and score against each round's
record. Set `BUN_BIN` if Bun is outside your PATH.
