import { useId, useState } from "react";
import { patterns } from "./tutorial";
/** The words for a kind of win, a kind of payment or a hand pattern. */
export const reasons = {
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
  const [open, setOpen] = useState(false);
  const id = useId();
  if (!game?.ledger) return null;
  const text = (k) => (reasons[k] ? tr(...reasons[k]) : k);
  return (
    <div className="audit" data-open={open}>
      <button
        type="button"
        className="audit-toggle"
        id={id + "-trigger"}
        aria-expanded={open}
        aria-controls={id}
        onClick={() => setOpen(!open)}
      >
        {tr("Hands and payments", "亮牌与收支")}
        <span aria-hidden="true" />
      </button>
      <div
        className="audit-panel"
        id={id}
        role="region"
        aria-labelledby={id + "-trigger"}
        inert={!open}
      >
        <div className="audit-content">
          <div className="audit-hands">
            {(game.results ?? game.players)
              .filter((p) => p.win || p.status)
              .map((p) => (
                <div className="audit-hand" key={p.name}>
                  <>
                    <b>{p.name}</b>{" "}
                    {/* During play the server hides another winner's pattern
                        and tiles, so such a winner only reads "Won". */}
                    {p.win?.pattern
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
                          {m.tile == null
                            ? tr("Concealed kong", "暗杠")
                            : tile(m.tile, i)}{" "}
                          ×{m.size}{" "}
                        </span>
                      ))}
                    </div>
                    {p.waits?.map((w) => (
                      <span key={w.tile}>
                        {tile(w.tile, w.tile)} {w.amount}{" "}
                      </span>
                    ))}
                  </>
                </div>
              ))}
          </div>
          {game.ledger.length > 0 && (
            <ul className="payments" aria-label={tr("Payments", "收支")}>
              {game.ledger.map((payment) => (
                <li key={payment.id}>
                  <span>
                    {payment.from} <span aria-hidden="true">→</span>
                    <span className="visually-hidden">
                      {tr(" pays ", " 支付给 ")}
                    </span>{" "}
                    {payment.to}
                  </span>
                  <small>
                    {payment.refundOf ? tr("Refund", "退税") + " · " : ""}
                    {text(payment.reason)}
                  </small>
                  <b>
                    {/* Records saved under rules version 2 could deduct less
                        than they awarded, and they store both numbers. Later
                        records store only `amount`. */}
                    {payment.debit === payment.credit ? (
                      (payment.credit ?? payment.amount)
                    ) : (
                      <span
                        aria-label={
                          tr("Debited", "扣分") +
                          " " +
                          payment.debit +
                          " · " +
                          tr("Credited", "加分") +
                          " " +
                          payment.credit
                        }
                      >
                        {payment.debit} → {payment.credit}
                      </span>
                    )}
                  </b>
                </li>
              ))}
            </ul>
          )}
        </div>
      </div>
    </div>
  );
}
