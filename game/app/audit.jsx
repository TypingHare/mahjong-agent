import { patterns } from "./tutorial";
const reasons = {
  added: ["Added kong", "补杠"],
  concealed: ["Concealed kong", "暗杠"],
  exposed: ["Exposed kong", "直杠"],
  rob: ["Robbed kong", "抢杠胡"],
  afterKong: ["Post-kong discard", "杠上炮"],
  replacement: ["Replacement draw", "杠上花"],
  discard: ["Discard win", "点炮"],
  self: ["Self-draw", "自摸"],
  missingSuit: ["Flower pig", "花猪"],
  bestWait: ["Best wait", "查大叫"],
  ...patterns,
};
export function Audit({ game, tr, tile }) {
  if (!game?.ledger) return null;
  const text = (k) => (reasons[k] ? tr(...reasons[k]) : k);
  return (
    <details className="audit">
      <summary>
        {tr("Hands and payments", "亮牌与收支")} · {game.ledger.length}
      </summary>
      {(game.results ?? game.players).map((p) => (
        <div key={p.name}>
          {(p.win || p.status) && (
            <>
              <b>{p.name}</b>{" "}
              {p.win
                ? text(p.win.pattern) +
                  " ×" +
                  p.win.base +
                  " · " +
                  tr("roots", "根") +
                  " " +
                  p.win.roots +
                  " · " +
                  text(p.win.event)
                : tr(
                    ...({
                      ready: ["Ready", "已听"],
                      unready: ["Unready", "未听"],
                      pig: ["Flower pig", "花猪"],
                    }[p.status] ?? ["Won", "已胡"]),
                  )}
              <div>
                {(p.win?.hand ?? p.hand)?.map((t, i) => tile(t, i))}{" "}
                {(p.win?.melds ?? p.melds)?.map((m, i) => (
                  <span key={i}>
                    {tile(m.tile, i)} ×{m.size}{" "}
                  </span>
                ))}
              </div>
              {p.waits?.map((w) => (
                <span key={w.tile}>
                  {tile(w.tile, w.tile)} {w.amount}{" "}
                </span>
              ))}
            </>
          )}
        </div>
      ))}
      {game.ledger.map((l) => (
        <p key={l.id}>
          #{l.id} · {tr("Event", "事件")} {l.event} · {l.from} → {l.to}{" "}
          <b>{l.amount}</b> · {text(l.reason)}{" "}
          {l.refundOf && tr("refund of", "退还") + " #" + l.refundOf}
        </p>
      ))}
    </details>
  );
}
