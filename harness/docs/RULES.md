These rules govern the game server, rule-based bots, Mahjong agents, and
evaluation programs. All four must use the same ruleset version. "Supplemental
default" indicates edge-case behavior explicitly specified for engine
implementation.

**I. Basic Setup**

| Item               | Rule                                                                                                                                                                             |
| ------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Number of players  | Four players, one per seat.                                                                                                                                                      |
| Tile set           | Three suits: Characters (Wan), Dots (Tong), and Bamboo (Tiao), ranks 1–9, four copies of each tile, 108 tiles in total. No honor tiles, flower tiles, or wildcards.              |
| Seat order         | Fixed clockwise. Tile exchange and normal play use the same seat order.                                                                                                          |
| Starting score     | All four players start each hand at 0 points. Negative scores are allowed, and players are not eliminated for having a negative score. Cumulative records are stored separately. |
| Base score         | 1 point.                                                                                                                                                                         |
| Fan cap            | No cap on winning hands. Flower Pig uses a separately defined fixed penalty.                                                                                                     |
| Dealer             | **Supplemental default:** Specified by the match creation parameters for each hand; rotates clockwise during continuous demos and may be fixed during evaluation.                |
| Dealing            | The dealer receives 14 tiles, and each other player receives 13 tiles. The dealer does not draw on their first turn.                                                             |
| Bloody Battle flow | A player who wins exits subsequent play; the remaining players continue until three players have won or the wall is exhausted.                                                   |

**II. Opening: Exchange First, Then Declare Void Suit**

| Step | Phase                         | Specific Rule                                                                                                                                                                               |
| ---: | ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|    1 | Deal                          | Deal 14 tiles to the dealer and 13 tiles to each of the other three players.                                                                                                                |
|    2 | Select exchange tiles         | Each player selects three tiles of the same suit from their hand. Duplicate ranks are allowed, but the player must actually hold those tiles.                                               |
|    3 | Lock selections               | All four players submit and lock their selections independently. Players cannot see others' selections in advance or modify their selection after seeing the received tiles.                |
|    4 | Check four-way suit collision | If all four players selected three tiles of the same suit, the opening is voided and the tiles are reshuffled and redealt. **Only the suit is compared; identical ranks are not required.** |
|    5 | Execute exchange              | If four-way suit collision is not triggered, all four players simultaneously pass their three selected tiles to the next seat clockwise.                                                    |
|    6 | View new hand                 | Everyone receives their incoming tiles, forming their post-exchange hand.                                                                                                                   |
|    7 | Select void suit              | Based on their post-exchange hand, each player selects one suit among Characters, Dots, or Bamboo as their void suit.                                                                       |
|    8 | Reveal void suits             | All four players lock their choices independently; once all have submitted, all void suits are revealed simultaneously.                                                                     |
|    9 | Start play                    | The dealer takes the first action using their 14 tiles after the exchange and void-suit declaration are complete.                                                                           |

Notes on suit collision and void suit:

- A redeal is triggered only when all four players exchange Characters, all four
  exchange Dots, or all four exchange Bamboo.
- Two or three players choosing the same suit does not trigger a redeal.
- Receiving tiles identical to the ones you passed out does not by itself
  trigger a redeal.
- All four players declaring the same void suit does not trigger a redeal.
- The suit passed out during the exchange and the final declared void suit may
  differ.
- A player may declare a suit they currently hold zero tiles of as their void
  suit; once declared, the void suit cannot be changed for the rest of the hand.
- **Supplemental default:** A redeal due to four-way suit collision preserves
  the dealer and seat assignments, reshuffles all 108 tiles, and restarts from
  dealing with no score changes. If another four-way suit collision occurs,
  redeal again.

**III. Void Suit and Legal Actions**

| Item                          | Rule                                                                                                                                                  |
| ----------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------- |
| Clearing the void suit        | While a player still holds tiles of their void suit, any discard must be chosen from those void-suit tiles.                                           |
| Void-suit melds               | A player cannot peng or gang tiles of their void suit.                                                                                                |
| Winning hand restriction      | A complete winning hand cannot contain any tiles of the player's void suit, including concealed hand tiles, pengs, and gangs.                         |
| Draw                          | On a normal turn of a player who has not yet won, the player draws one tile first, then takes a legal action.                                         |
| Discard                       | Discard one tile actually held in hand while obeying the void-suit clearing restriction.                                                              |
| Chow                          | Not allowed.                                                                                                                                          |
| Peng                          | When another player discards a non-void-suit tile matching two tiles in your hand, you may peng. After a peng, you do not draw; you discard directly. |
| Direct gang                   | When another player discards a non-void-suit tile matching three tiles in your hand, you may declare a direct gang (exposed kong).                    |
| Concealed gang                | During your own draw-action phase, if you hold four identical non-void-suit tiles, you may declare a concealed gang.                                  |
| Added gang                    | During your own draw-action phase, if you already have an exposed peng and hold the fourth identical tile, you may request an added gang.             |
| Post-gang replacement draw    | After a gang succeeds, draw one replacement tile; you may then self-draw win, declare another legal gang, or discard.                                 |
| No replacement tile available | You cannot declare a gang when no tiles remain in the wall.                                                                                           |
| Declining a win               | A player may decline a legal winning opportunity; the system must not force a win on the player's behalf.                                             |
| Missed-win lock               | Not enforced. Passing on one winning opportunity does not prevent winning on the next legal winning opportunity.                                      |
| Winner exit                   | Once a player wins, they no longer draw, discard, peng, gang, or win.                                                                                 |

**Supplemental default:** Normal draws are taken from the front of the wall, and
post-gang replacement draws are taken from the back of the wall. After a peng,
the player discards directly and may not declare a concealed gang or added gang
during that post-peng discard step. A player who still holds void-suit tiles may
still peng or gang tiles of other suits, but must still clear their void suit
when discarding afterward.

**IV. Legal Winning Hands and Base Patterns**

A legal winning hand must match at least one of the following structures:

- **Standard structure:** Four sets plus one pair. Each set is a sequence, a
  triplet, or a declared gang; a gang counts as one set.
- **Seven Pairs structure:** Fourteen concealed hand tiles (with no pengs or
  gangs) forming seven pairs; four identical tiles may count as two pairs.

Evaluation includes the winning tile together with all exposed pengs and
declared gangs.

This project uses: **1 fan = ×1, 2 fan = ×2, 3 fan = ×4, and so on.**

| Base Pattern                               | Fan | Base Multiplier | Definition                                                                                                                                                                                                                                             |
| ------------------------------------------ | --: | --------------: | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Basic Hand (Ping Hu)                       |   1 |              ×1 | Four sets plus one pair.                                                                                                                                                                                                                               |
| All Triplets (Dui Dui Hu)                  |   2 |              ×2 | All four sets are triplets or gangs, plus one pair, with no sequences.                                                                                                                                                                                 |
| Pure Suit (Qing Yi Se)                     |   3 |              ×4 | All tiles in the complete winning hand belong to a single suit.                                                                                                                                                                                        |
| All Terminals (Dai Yao Jiu)                |   3 |              ×4 | **Supplemental default definition:** There exists a valid decomposition in which every set and the pair contain a terminal (1 or 9). Sequences may only be 123 or 789, triplets/gangs may only consist of 1s or 9s, and the pair may only be 11 or 99. |
| Seven Pairs (Qi Dui)                       |   3 |              ×4 | Fourteen hand tiles forming seven pairs, with no pengs or gangs.                                                                                                                                                                                       |
| Pure All Triplets (Qing Dui)               |   4 |              ×8 | Satisfies both Pure Suit and All Triplets.                                                                                                                                                                                                             |
| 2-5-8 All Triplets (Jiang Dui)             |   4 |              ×8 | All Triplets where every tile, including the pair, has rank 2, 5, or 8.                                                                                                                                                                                |
| Dragon Seven Pairs (Long Qi Dui)           |   5 |             ×16 | Seven Pairs containing at least one group of four identical tiles, with no pengs or gangs. Deducts one root when this base pattern is used.                                                                                                            |
| Pure Seven Pairs (Qing Qi Dui)             |   5 |             ×16 | Satisfies both Pure Suit and Seven Pairs.                                                                                                                                                                                                              |
| Pure Terminals (Qing Yao Jiu)              |   5 |             ×16 | Satisfies both Pure Suit and All Terminals.                                                                                                                                                                                                            |
| Heavenly Hand (Tian Hu)                    |   6 |             ×32 | After tile exchange and void-suit declaration, the dealer wins directly with their initial 14 tiles before their first discard. Winning on a post-gang replacement draw does not count as Heavenly Hand.                                               |
| Earthly Hand (Di Hu)                       |   6 |             ×32 | A non-dealer wins by self-draw on their very first draw, with no prior peng, gang, or win by any player. Winning on another player's discard does not count as Earthly Hand.                                                                           |
| Pure Dragon Seven Pairs (Qing Long Qi Dui) |   6 |             ×32 | Satisfies both Pure Suit and Dragon Seven Pairs. Deducts one root when this base pattern is used.                                                                                                                                                      |

Only the single base pattern with the highest multiplier is applied; base
patterns are neither added nor multiplied together. For example, Pure All
Triplets does not also score Pure Suit and All Triplets separately.

Heavenly Hand and Earthly Hand participate in the same highest-base-pattern
selection; they do not apply an extra ×32 on top of another base pattern.

**Supplemental default:** If multiple base patterns tie for the highest base
multiplier, choose the interpretation that yields the higher score after roots
are accounted for; if still tied, record only one pattern name.

**V. Roots (Gen) and Win-Event Bonuses**

| Item                                      | Condition                                                                                                                                  | Scoring                                                                      |
| ----------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------- |
| Root (Gen)                                | Every set of four identical tiles in the complete winning hand counts as one root, across concealed tiles, pengs, and gangs.               | ×2 per root.                                                                 |
| Root deduplication                        | Four identical tiles of the same kind count as at most one root; they cannot be counted twice as both a "gang" and "four identical tiles." | At most one root per tile type.                                              |
| Dragon Seven Pairs root deduction         | Dragon Seven Pairs is selected as the final base pattern.                                                                                  | Subtract 1 from the total root count; remaining roots still double as usual. |
| Pure Dragon Seven Pairs root deduction    | Pure Dragon Seven Pairs is selected as the final base pattern.                                                                             | Subtract 1 from the total root count only once (no double deduction).        |
| Win on Gang Replacement (Gang Shang Hua)  | After a successful gang, self-draw win directly using the replacement tile just drawn.                                                     | +1 fan, ×2.                                                                  |
| Win on Post-Gang Discard (Gang Shang Pao) | After a successful gang and replacement draw, the very first tile discarded immediately afterward is claimed for a win by another player.  | +1 fan, ×2 for each qualifying winner.                                       |
| Robbing the Gang (Qiang Gang Hu)          | When another player requests an added gang, win using that fourth tile.                                                                    | +1 fan, ×2; the added gang is canceled.                                      |

Supplemental defaults:

- Root deduction depends on the final base pattern selected. When Heavenly Hand
  or Earthly Hand is selected, no extra root is deducted for an unselected
  Dragon Seven Pairs pattern.
- Robbing the Gang applies only to added gangs, not to direct gangs or concealed
  gangs.
- Win on Gang Replacement, Win on Post-Gang Discard, and Robbing the Gang are
  determined by the immediate cause of the win; a single win cannot stack
  multiple of these three event bonuses.
- Consecutive gangs do not multiply the "Win on Gang Replacement" bonus by the
  number of gangs.
- A normal self-draw gives no extra fan and no extra base points.
- Unlisted bonuses are not enabled (for example, Last Tile Draw or a standalone
  Single-Wait Golden Hook bonus).

**VI. Win Payouts**

Let:

- `B`: the multiplier of the selected base pattern;
- `G`: the remaining number of roots after any root deduction;
- `E`: the applicable win-event bonus fan count, either 0 or 1.

**Win score paid by each payer: `S = B × 2^(G + E)`.**

| Win Type                        | Payout Rule                                                                                                                               |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| Win on discard (deal-in)        | Only the discarder pays `S` to the winner.                                                                                                |
| Multiple winners on one discard | The discarder pays each winner that winner's own `S`.                                                                                     |
| Self-draw                       | Every other player who has not yet won pays `S`.                                                                                          |
| Heavenly Hand, Earthly Hand     | Paid as a self-draw win.                                                                                                                  |
| Win on Gang Replacement         | Paid as a self-draw win, including the Gang Replacement event bonus.                                                                      |
| Robbing the Gang                | The player who requested the added gang pays each robbing winner their respective `S`.                                                    |
| Already-won players             | Do not participate in subsequent win payouts or gang payouts; however, they may still receive gang tax refunds for earlier gang payments. |

**VII. Wind and Rain: Direct Gang Scoring**

Gang payouts and roots at win time are two independent scoring mechanisms. A
single legal gang can earn a gang payout immediately and later contribute one
root upon winning.

| Gang Type      | Who Pays                               | Amount per Payer | Collection Timing                                                                                 |
| -------------- | -------------------------------------- | ---------------: | ------------------------------------------------------------------------------------------------- |
| Direct gang    | Only the player who discarded the tile |         2 points | Once response resolution finishes, no player wins on the discard, and the direct gang succeeds.   |
| Added gang     | Every other player who has not yet won |          1 point | Once all Robbing the Gang responses finish, no player robs the gang, and the added gang succeeds. |
| Concealed gang | Every other player who has not yet won |         2 points | When the concealed gang succeeds.                                                                 |

Specific handling:

- Record the gang payout immediately upon gang success, before drawing the
  replacement tile.
- If an added gang is robbed, the gang does not succeed: no gang payout is
  collected and no replacement tile is drawn.
- Each legal gang is scored separately and its payment ledger entries are
  recorded individually.
- Already-won players do not pay for newly occurring gangs.
- Gang payouts are not doubled by win fan or roots.
- **Supplemental default:** "Call Transfer" is not enabled, and gang payouts are
  not immediately reversed on a Win on Post-Gang Discard. Win on Post-Gang
  Discard is paid according to win rules; whether gang payouts are refunded is
  determined solely by the exhaustive-draw gang tax refund rules.

**VIII. Multi-Player Responses and Turn Order**

| Scenario                           | Handling                                                                                                                                                                              |
| ---------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Post-discard responses             | Collect choices from all eligible responding players before resolving together; do not determine the outcome by message arrival order.                                                |
| Priority                           | Win > Gang > Peng. Resolve based on the actions players actually submitted; do not automatically choose Win on a player's behalf.                                                     |
| Multiple Win declarations          | All legal Win declarations succeed and are scored individually.                                                                                                                       |
| Conflict between Win and Peng/Gang | Process all legal Wins and cancel any Peng/Gang on the same tile.                                                                                                                     |
| All players pass                   | Continue drawing from the next non-won seat clockwise after the discarder.                                                                                                            |
| Successful Peng or Direct Gang     | The successful claimant continues play, after which clockwise turn order resumes.                                                                                                     |
| After a win on discard             | **Supplemental default:** Continue drawing from the next non-won seat clockwise after the discarder.                                                                                  |
| After a self-draw win              | Continue drawing from the next non-won seat clockwise after the winner.                                                                                                               |
| Added gang request                 | The existing peng remains intact temporarily while the fourth tile awaits Robbing the Gang responses; do not draw the replacement tile or collect the gang payout early.              |
| Added gang not robbed              | Complete the added gang, collect the gang payout, then draw the replacement tile.                                                                                                     |
| Added gang robbed                  | The existing peng remains intact; the fourth tile is removed from the requester's hand as the winning tile. The requester neither draws a replacement tile nor discards another tile. |
| After Robbing the Gang             | **Supplemental default:** Continue drawing from the next non-won seat clockwise after the player who requested the added gang.                                                        |

Multiple winners on one discard and multiple players robbing the same added gang
all share the same physical tile. The engine must not create a new copy of the
tile for each winner or inflate the count of publicly visible tiles.

**IX. End Conditions and Exhaustive Draw Settlement**

| Item                          | Rule                                                                                                                                                           |
| ----------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Three players win             | The hand ends after all wins and payouts for the current event are completed. Exhaustive draw checks (Not-Ready, Flower Pig, and Gang Tax Refund) are not run. |
| Wall exhausted                | After the final action and all responses complete, if at least two players have still not won, enter exhaustive draw settlement.                               |
| Self-draw on the last tile    | Score the win and payouts normally, then determine how the hand ends.                                                                                          |
| No self-draw on the last tile | The drawing player discards, and other players may still declare a win on that discard. After responses complete, determine how the hand ends.                 |
| When the wall is empty        | **Supplemental default:** Responses to a discard allow only Win or Pass; Peng and Gang are no longer allowed.                                                  |
| Next hand                     | A new hand may be created only after all win payouts, gang payouts, and exhaustive draw settlements for the current hand are complete and saved.               |

On an exhaustive draw, first classify all players who have not won into three
categories based on their final hands:

| Category             | Determination                                                                                                                      |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------- |
| Flower Pig (Hua Zhu) | The hand still contains tiles of the player's declared void suit; even if only two suits remain, the player is still a Flower Pig. |
| Ready (Ting)         | The void suit is cleared, and adding a single candidate tile would form a legal winning hand.                                      |
| Not Ready (Not Ting) | The void suit is cleared, but no such legal winning candidate tile exists.                                                         |

**Supplemental default for readiness check:** Structural readiness is used—no
prior declaration of readiness is required. Adding the candidate tile must not
cause the player's own complete hand (including melds) to contain more than four
copies of the same tile. Even if all copies of that candidate tile are already
publicly visible, structural readiness is not disqualified. Opponents' concealed
tiles are never used to alter the result.

Exhaustive draw settlement uses a single snapshot of the final hands and
executes in order: Gang Tax Refund, Flower Pig Check, and Not-Ready Check. Score
transfers cannot change already-determined categories.

**A. Gang Tax Refund**

| Item                      | Rule                                                                                                                   |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------- |
| Who refunds               | Players who have not won and are not ready, including Flower Pigs.                                                     |
| What is refunded          | All gang payouts that player received during the hand from direct gangs, added gangs, and concealed gangs.             |
| Refunded to whom          | Returned item-by-item to each original payer according to the original payment ledger entries.                         |
| Original payer later won  | Still receives the refund. This is an exception to "already-won players do not participate in subsequent settlements." |
| Who does not refund       | Already-won players, and players who are ready at exhaustive draw.                                                     |
| Are win payouts refunded? | No; only original gang payouts are refunded.                                                                           |
| Duplicate refunds         | Each gang payment can be refunded at most once; a refund itself does not create new gang income.                       |

Gang tax refund only reverses gang payouts received by players who must refund;
it does not undo other players' gang records or win payouts for the hand.

**B. Flower Pig Check**

| Item                        | Rule                                                                                             |
| --------------------------- | ------------------------------------------------------------------------------------------------ |
| Payers                      | Each Flower Pig.                                                                                 |
| Recipients                  | Each player who has not won and is not a Flower Pig, including both Ready and Not-Ready players. |
| Amount                      | Each payer pays a fixed 16 points to each eligible recipient.                                    |
| Already-won players         | Do not receive Flower Pig penalties.                                                             |
| Between Flower Pigs         | Flower Pigs do not pay Flower Pig penalties to each other.                                       |
| Relation to gang tax refund | Flower Pigs must still refund gang payouts they received during the hand.                        |
| Relation to Not-Ready check | Flower Pigs do not also pay Not-Ready penalties, nor can they receive Not-Ready penalties.       |

The fixed 16-point amount is specific to Flower Pig penalties and does not act
as a score cap on winning hands.

**C. Not-Ready Check (Cha Da Jiao)**

| Item                  | Rule                                                                                                                                                                    |
| --------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Payers                | Players who have not won, are not Flower Pigs, and are Not Ready.                                                                                                       |
| Recipients            | Players who have not won, are not Flower Pigs, and are Ready.                                                                                                           |
| Amount                | Each payer pays each recipient the highest winning-hand score that recipient could legally achieve.                                                                     |
| Max score calculation | Iterate over all legal winning candidate tiles for the recipient, compute the base pattern and root count after adding each candidate tile, and take the maximum score. |
| Event bonuses         | Event-triggered bonuses such as Heavenly Hand, Earthly Hand, Win on Gang Replacement, Win on Post-Gang Discard, and Robbing the Gang are not counted.                   |
| Already-won players   | Neither pay nor receive Not-Ready penalties.                                                                                                                            |
| No Ready players      | No Not-Ready payouts occur, though required gang tax refunds are still executed.                                                                                        |

For example, if a player has two legal waits that yield winning hands worth 2
points and 8 points respectively, each eligible Not-Ready player pays them 8
points.

**X. Information Visibility and Logging**

| Information                                | Visibility Scope                                                                                                                                            |
| ------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Own hand and draws                         | Self and server only.                                                                                                                                       |
| Other players' concealed tiles             | Never sent to other players or agents.                                                                                                                      |
| Exchange tiles                             | The sender knows the tiles they sent, and the receiver knows the tiles they received; hidden from other players.                                            |
| Void suits                                 | Revealed simultaneously once tile exchange completes and all four players lock their void suits.                                                            |
| Discards, pengs, direct gangs, added gangs | Tile faces, acting player, and related score changes are public.                                                                                            |
| Concealed gangs                            | **Supplemental default:** The fact of the concealed gang, tile count, and payouts are public; the tile faces are visible only to the player and the server. |
| Wins                                       | **Supplemental default:** The winner's complete winning hand, base pattern, root count, bonuses, and payout breakdown are public.                           |
| Exhaustive draw                            | **Supplemental default:** Remaining hands and settlement bases are revealed after play ends for verification.                                               |
| Wall                                       | Remaining tile count may be public; tile order is never public.                                                                                             |
| Seed and full hidden logs                  | Accessible only to the server and evaluator.                                                                                                                |

Every payment must record: event ID, type, payer, recipient, amount, and reason.
Refunds must also reference the original gang payment being refunded.

**XI. Engine Verification Cases**

| Case                                                                                                                     | Expected Result                                                                                                           |
| ------------------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------- |
| All four players select three Dots with different ranks                                                                  | Classified as four-way suit collision; preserve dealer and seats, reshuffle, and redeal.                                  |
| Three players exchange Dots, one exchanges Bamboo                                                                        | No redeal; execute exchange normally, then declare void suits.                                                            |
| A player exchanges three Dots, then declares Characters as void suit                                                     | Legal; the exchanged suit does not constrain void-suit selection.                                                         |
| Basic Hand, 0 roots, no event bonus; A deals into B                                                                      | A −1, B +1.                                                                                                               |
| Dragon Seven Pairs with 2 actual roots, no event bonus                                                                   | After deducting 1 root, 1 root remains; each payer pays 32.                                                               |
| A declares a direct gang on B's discard                                                                                  | B pays A 2 points; the other two players pay nothing.                                                                     |
| None of the four players has won; A completes an added gang                                                              | B, C, and D each pay 1 point; A receives 3 points.                                                                        |
| B has already won; A completes a concealed gang                                                                          | C and D each pay 2 points; A receives 4 points; B pays nothing.                                                           |
| A's added gang is robbed by B                                                                                            | Added gang does not succeed; no gang payout; settle win payout under Robbing the Gang.                                    |
| A collected 2 points each from B, C, and D for a concealed gang; at exhaustive draw A is Not Ready and B has already won | A refunds 2 points each to B, C, and D, totaling 6 points refunded.                                                       |
| At exhaustive draw, A is Flower Pig, B is Ready, C is Not Ready, D has already won                                       | A pays 16 points each to B and C; pays nothing to D; A does not also pay Not-Ready, but must refund gang tax.             |
| In the case above, B's max winning score is 8                                                                            | C also pays 8 points to B; A does not participate in this Not-Ready transfer.                                             |
| After three players win, only A remains and A is Not Ready                                                               | Normal end; no exhaustive draw Not-Ready check, Flower Pig check, or gang tax refund.                                     |
| Two players legally win on the final discard                                                                             | Both wins and payouts complete first, then determine whether the hand ends normally or enters exhaustive draw settlement. |
| The same action or settlement request is sent repeatedly                                                                 | Executed only once; no duplicate dealing, drawing, transfers, or refunds.                                                 |
| After any settlement completes                                                                                           | The sum of all four players' scores for the hand remains 0.                                                               |

**XII. Evaluation Scoring Conventions**

Final net score must include:

**Win net + Gang net + Gang Tax Refund net + Flower Pig penalty net + Not-Ready
penalty net.**

The evaluator must wait until the entire hand and any exhaustive draw settlement
are completely finished before reading final scores. A player's score at the
moment they win is not necessarily their final score, because they may later
receive a refund for an earlier gang payment.

Four-way suit collision redeals must log the reason, count, and the seed or wall
for each deal. A redealt opening is neither a win nor a loss and must not be
silently omitted from logs; its elapsed time and model call cost are still
counted toward the corresponding test sample.
