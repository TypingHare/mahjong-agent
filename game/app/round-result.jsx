import { Audit } from "./audit";

// Historical rounds and the table use the same score ordering and tie handling.
export function RoundResult({ record, tr, tile, heading }) {
  const scores = record.players
    .map((name, i) => ({ name, score: record.scores[i] }))
    .sort((a, b) => b.score - a.score);
  return (
    <article className="round-result">
      <h2>{heading}</h2>
      <ul className="round-scores" aria-label={tr("Final scores", "最终得分")}>
        {scores.map(({ name, score }) => (
          <li
            key={name}
            className={record.winners.includes(name) ? "winner" : undefined}
          >
            <b>{name}</b>
            <strong>
              {score > 0 ? "+" : ""}
              {score}
            </strong>
            {record.winners.includes(name) && (
              <span>{tr("Winner", "胜者")}</span>
            )}
          </li>
        ))}
      </ul>
      <Audit game={record} tr={tr} tile={tile} />
    </article>
  );
}
