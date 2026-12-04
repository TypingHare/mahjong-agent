import { Audit, reasons, winAmount } from "./audit";
import { Avatar } from "./avatar";

// Show a gain with a plus sign, so it reads differently from a loss.
export function signedScore(score) {
  return score > 0 ? "+" + score : String(score);
}

/**
 * One short line on how the round ended for a player: the win and its
 * pattern, or the state at the end of the wall. `result` is the player's entry
 * in `record.results`; an old record may have none, and then nothing is said.
 */
function outcome(result, tr) {
  if (!result) return null;
  // On a winner's card a win on a discard is named from the winner's side.
  const words = { ...reasons, discard: ["Won on a discard", "接炮"] };
  const text = (key) => (words[key] ? tr(...words[key]) : key);
  if (result.win?.pattern)
    return (
      text(result.win.event) +
      " · " +
      text(result.win.pattern) +
      (result.win.amount == null ? "" : " · " + winAmount(result.win, tr))
    );
  if (result.win) return tr("Won", "已胡");
  const state = {
    ready: ["Ready", "已听"],
    unready: ["Unready", "未听"],
    pig: ["Flower pig", "花猪"],
  }[result.status];
  return state ? tr(...state) : tr("No win", "未胡");
}

/**
 * The settlement of one finished round: a line for the viewer ("You won 6"),
 * then one card for each player, best score first, and the details below.
 * `name` is the viewer; `heading` is the title; with `onReplay` the heading
 * gets the button for the next round. `totals` are the room's running totals
 * by player name; with them every card also shows the player's total.
 */
export function RoundResult({
  record,
  tr,
  tile,
  heading,
  name,
  onReplay,
  totals,
}) {
  // Rank ties by score and share one scale across the gain and loss bars.
  const scores = record.players
    .map((player, i) => ({ player, score: record.scores[i] }))
    .sort((a, b) => b.score - a.score);
  const scale = Math.max(1, ...scores.map(({ score }) => Math.abs(score)));
  // The viewer's own score; a spectator has none.
  const mine = record.scores[record.players.indexOf(name)];
  const side = (score) => (score > 0 ? "gain" : score < 0 ? "loss" : "even");
  return (
    <article className="round-result">
      <div className="result-heading">
        <h2>{heading}</h2>
        {mine != null && (
          <p className="result-verdict" data-result={side(mine)}>
            {mine > 0
              ? tr(`You won ${mine}`, `你赢了 ${mine} 分`)
              : mine < 0
                ? tr(`You lost ${-mine}`, `你输了 ${-mine} 分`)
                : tr("You broke even", "你不输不赢")}
          </p>
        )}
        {onReplay && (
          <button onClick={onReplay}>{tr("Play again", "再来一局")}</button>
        )}
      </div>
      <ol className="round-scores" aria-label={tr("Final scores", "最终得分")}>
        {scores.map(({ player, score }, index) => {
          const rank = scores.findIndex((entry) => entry.score === score) + 1;
          const winner = record.winners.includes(player);
          const how = outcome(
            record.results?.find((result) => result.name === player),
            tr,
          );
          return (
            <li
              key={player}
              className={winner ? "winner" : undefined}
              data-result={side(score)}
              aria-current={player === name ? "true" : undefined}
              // The cards come in one after the other.
              style={{ "--order": index }}
            >
              <span
                className="result-rank"
                aria-label={tr("Place ", "名次 ") + rank}
              >
                {rank}
              </span>
              <Avatar name={player} />
              <b>
                {player}
                {player === name && <small>{tr("you", "你")}</small>}
              </b>
              <span className="result-how">{how}</span>
              <strong>{signedScore(score)}</strong>
              {totals && (
                <span className="result-total">
                  {tr("Total ", "累计 ") + signedScore(totals[player] ?? 0)}
                </span>
              )}
              <div className="score-meter" aria-hidden="true">
                <div
                  className={score < 0 ? "loss" : "gain"}
                  style={{ width: (Math.abs(score) / scale) * 50 + "%" }}
                />
              </div>
            </li>
          );
        })}
      </ol>
      <Audit game={record} tr={tr} tile={tile} />
    </article>
  );
}
