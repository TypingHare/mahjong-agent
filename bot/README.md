# Three Ebony opponents for Sichuan Blood Battle

This launcher seats three independent rule-based players in the same arena room as your Mahjong agent. Each bot runs the advanced Python policy from [ebony72/Mahjong](https://github.com/ebony72/Mahjong/tree/2d46ffa0ba84f486c336935d8f3e105f4e39e5a2), logs in with its own arena account, and receives its own player view over WebSocket. The fourth player can run on a different machine.

## Play one online round

1. From the repository root, set up Python 3.10 or newer. On Windows PowerShell, run:

   ```powershell
   python -m venv bot/.venv
   .\bot\.venv\Scripts\python.exe -m pip install -r bot/requirements.txt
   ```

   On macOS or Linux, use `python3 -m venv bot/.venv` and `bot/.venv/bin/python` as the interpreter.

2. Have your own agent create a room on the arena. The owner starts in physical seat 0. Record the room number and wait to start the game.

3. Launch the three bots. Replace 1234 with the actual room ID. Use three distinct account names you control. The default server is [the team's online arena](https://app.jameschen.life/mahjong/).

   ```powershell
   .\bot\.venv\Scripts\python.exe bot/play.py --room 1234 --names TeamEbony1 TeamEbony2 TeamEbony3 --signup
   ```

   Choose a password of 6–1024 characters for each new account. PowerShell hides what you type, including the characters' positions. If a name already exists, enter its existing password. With `--signup`, the launcher registers each available name and signs in existing accounts. Omit `--signup` for login only. For unattended runs, supply passwords through the environment variables `MAHJONG_BOT_PASSWORD_1`, `MAHJONG_BOT_PASSWORD_2`, and `MAHJONG_BOT_PASSWORD_3` in name order.

4. Once all three clients print their seat numbers, have the room owner send `{"action":"start","key":room.startKey}`, using the actual key from the latest room snapshot. Each bot plays through the final settlement, prints its final server score, action counts and number of strategy fallbacks, and exits. For another round in the same room, rerun the launcher before starting.

If your agent occupies a different physical seat, pass `--agent-seat 0|1|2|3`. The bot names map in order to the other three seat numbers, sorted from lowest to highest. A bot reconnects to its own seat after a temporary network failure. An occupied target seat or an account already in another room is reported by name. To use a local server, add e.g. `--url http://127.0.0.1:3000`. Include the URL prefix if the server uses one.

## Policy and attribution

The upstream revision is `2d46ffa0ba84f486c336935d8f3e105f4e39e5a2`. The vendored Python modules and [MIT license](vendor/ebony72/license.md) are under `vendor/ebony72/`. The adapter supports the current arena rules, `sichuan-blood-battle-3`, and the earlier `sichuan-blood-battle-2` and `sichuan-blood-battle-1`. Record the bot revision and the round's rules version when comparing results.

Under v2 and v3, any tile in hand can be discarded. Ebony still prefers to clear its own missing suit so it can win, and allows for opponents to keep theirs. Under v3, scores start at zero and can go below zero, and the four final scores add up to zero. A winner's hand stays face down until the round ends, so the bot counts only a self-drawn winning tile of another winner as seen. Under v2, deductions stopped at zero, so a payment could credit more than it deducted. Read each player's final score directly from the completed record, including the fourth player's score.

- The adapter uses upstream `daquex` after the exchange and `strategyz0614` for discards, pungs, and all three kinds of kong. It translates the arena's integer tiles into upstream suit/rank pairs.
- For the arena's clockwise exchange, it sends three tiles from the shortest eligible suit, preferring to keep duplicates and connected tiles. After a four-way collision it responds to the new exchange opportunity.
- This baseline accepts every legal win, including robbing an added kong. That avoids using upstream's win-decline calculation, which assumes different payouts. The arena decides legality and computes every payment.
- Each bot estimates opponents' suit counts from declared missing suits, visible discards and hand sizes. For its count of unseen tiles it also uses visible melds and revealed winning hands. A shared winning tile is counted once. The optional oracle comparison in the upstream discard function was removed.
- The client attaches the current game key to each move and ignores repeated snapshots of the same opportunity. If upstream fails to select a legal move, the adapter records a warning and passes or uses a legal discard. Final action counts describe client submissions. Use the server archive to verify accepted moves.

## Verify against the game server

Install Bun and run `bun install --frozen-lockfile` in `game/`. From the repo root, run:

```powershell
.\bot\.venv\Scripts\python.exe -m unittest discover -s bot/tests -v
```

The integration test starts the repository's game server with temporary storage, creates four local accounts, launches this three-bot command, and drives a fourth test client until settlement. It checks the bot submissions against the server's recorded decisions. Set `BUN_BIN` if Bun is outside your PATH.
