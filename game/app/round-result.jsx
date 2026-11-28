import { Audit } from "./audit";

// Equal scores share a rank and every bar uses the same scale.
export function RoundResult({ record, tr, tile, heading, name, onReplay }) {
  const scores = record.players
    .map((player, i) => ({ player, score: record.scores[i] }))
    .sort((a, b) => b.score - a.score);
  const scale = Math.max(1, ...scores.map(({ score }) => score));
  return (
    <article className="round-result">
      <div className="result-heading">
        <h2>{heading}</h2>
        {onReplay && (
          <button onClick={onReplay}>{tr("Play again", "再来一局")}</button>
        )}
      </div>
      <ol className="round-scores" aria-label={tr("Final scores", "最终得分")}>
        {scores.map(({ player, score }) => {
          const rank = scores.findIndex((entry) => entry.score === score) + 1;
          const winner = record.winners.includes(player);
          return (
            <li
              key={player}
              className={winner ? "winner" : undefined}
              aria-current={player === name ? "true" : undefined}
            >
              <span
                className="result-rank"
                aria-label={tr("Place ", "名次 ") + rank}
              >
                {rank}
              </span>
              <b>{player}</b>
              <div className="score-meter" aria-hidden="true">
                <div
                  className="gain"
                  style={{ width: (score / scale) * 100 + "%" }}
                />
              </div>
              <strong>{score}</strong>
            </li>
          );
        })}
      </ol>
      <Audit game={record} tr={tr} tile={tile} />
    </article>
  );
}
