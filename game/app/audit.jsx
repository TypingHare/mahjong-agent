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
/** The win events where every player who has not won yet pays the winner. */
const PAID_BY_ALL = ["self", "replacement", "heaven", "earth"];
/**
 * What one payer pays for a win, as words: "4 each" when every player who has
 * not won yet pays (a self-draw), "4" when one player pays (a discard).
 */
export function winAmount(win, tr) {
  return PAID_BY_ALL.includes(win.event)
    ? tr(`${win.amount} each`, `每家 ${win.amount} 分`)
    : tr(`${win.amount}`, `${win.amount} 分`);
}
/**
 * How the amount of a win is made (RULES.zh.md, section 6): the pattern's
 * multiplier, ×2 for every root, ×2 for a kong event, with a base of 1 point.
 * For example "对对胡 ×2 · 根 1 ×2 · 自摸 = 每家 4 分".
 */
function winLine(win, text, tr) {
  const parts = [text(win.pattern) + " ×" + win.base];
  if (win.roots > 0)
    parts.push(tr("roots", "根") + " " + win.roots + " ×" + 2 ** win.roots);
  parts.push(text(win.event) + (win.extra ? " ×2" : ""));
  const line = parts.join(" · ");
  return win.amount == null ? line : line + " = " + winAmount(win, tr);
}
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
                      ? winLine(p.win, text, tr)
                      : tr(
                          ...({
                            ready: ["Ready", "已听"],
                            unready: ["Unready", "未听"],
                            pig: ["Flower pig", "花猪"],
                          }[p.status] ?? ["Won", "已胡"]),
                        )}
                    <div>
                      {(p.win?.hand ?? p.hand)?.map((t, i) => tile(t, i))}{" "}
                      {/* Every tile of a pung or kong is laid out. Another
                          player's concealed kong has no tile to show. */}
                      {(p.win?.melds ?? p.melds)?.map((m, i) => (
                        <span className="audit-meld" key={i}>
                          {m.tile == null
                            ? tr("Concealed kong", "暗杠")
                            : Array.from({ length: m.size }, (_, k) =>
                                tile(m.tile, k),
                              )}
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
