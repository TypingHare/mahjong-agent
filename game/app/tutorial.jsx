"use client";
import { gameUrl } from "./url";
import { useState } from "react";
import { evaluate } from "../lib/scoring.js";
export const patterns = {
  ordinary: ["Standard hand", "平胡"],
  triplets: ["All triplets", "对对胡"],
  pure: ["One suit", "清一色"],
  terminals: ["Outside hand", "带幺九"],
  pairs: ["Seven pairs", "七对"],
  pureTriplets: ["Pure triplets", "清对"],
  258: ["2–5–8 triplets", "将对"],
  dragon: ["Dragon seven pairs", "龙七对"],
  purePairs: ["Pure seven pairs", "清七对"],
  pureTerminals: ["Pure outside hand", "清幺九"],
  heaven: ["Heavenly hand", "天胡"],
  earth: ["Earthly hand", "地胡"],
  pureDragon: ["Pure dragon seven pairs", "清龙七对"],
};
const sample = {
  ordinary: [0, 1, 2, 3, 4, 5, 6, 7, 8, 11, 12, 13, 10, 10],
  triplets: [0, 0, 0, 3, 3, 3, 6, 6, 6, 9, 9, 9, 10, 10],
  pure: [0, 1, 2, 2, 3, 4, 3, 4, 5, 6, 7, 8, 5, 5],
  terminals: [0, 1, 2, 6, 7, 8, 9, 10, 11, 15, 16, 17, 0, 0],
  pairs: [0, 0, 1, 1, 3, 3, 5, 5, 9, 9, 12, 12, 14, 14],
  pureTriplets: [0, 0, 0, 2, 2, 2, 4, 4, 4, 6, 6, 6, 1, 1],
  258: [1, 1, 1, 4, 4, 4, 7, 7, 7, 10, 10, 10, 13, 13],
  dragon: [0, 0, 0, 0, 1, 1, 1, 1, 9, 9, 10, 10, 11, 11],
  purePairs: [0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5, 6, 6],
  pureTerminals: [0, 1, 2, 0, 1, 2, 6, 7, 8, 6, 7, 8, 8, 8],
  pureDragon: [0, 0, 0, 0, 1, 1, 2, 2, 3, 3, 4, 4, 5, 5],
};
const definitions = {
  ordinary: [
    "Four sequences or triplets and a pair.",
    "四组顺子或刻子（含杠）加一对将。",
  ],
  triplets: ["All four sets are triplets or kongs.", "四组均为刻子或杠。"],
  pure: [
    "Every tile, including melds, shares one suit.",
    "全手牌及副露均为同一花色。",
  ],
  terminals: [
    "Every set and the pair contains a one or nine.",
    "每组及将牌均含一或九。",
  ],
  pairs: [
    "Seven closed pairs; a quad can supply two pairs.",
    "门清七对，四张同牌可作两对。",
  ],
  pureTriplets: ["All triplets and kongs in one suit.", "同一花色的对对胡。"],
  258: [
    "All triplets or kongs, with only ranks 2, 5 and 8, including the pair.",
    "对对胡，含将牌在内所有点数仅为二、五、八。",
  ],
  dragon: [
    "Seven closed pairs containing at least one quad. Deduct one root.",
    "门清七对且至少一组四张同牌，扣一根。",
  ],
  purePairs: ["Seven closed pairs in a single suit.", "同一花色的门清七对。"],
  pureTerminals: [
    "One suit, with a terminal in every set and the pair.",
    "清一色且每组及将牌均含幺九。",
  ],
  heaven: [
    "The dealer wins directly with the opening fourteen.",
    "庄家换牌、定缺后用起手十四张直接胡。",
  ],
  earth: [
    "A non-dealer wins on their first draw before any pung, kong or win.",
    "此前无人碰、杠或胡，非庄家首次自行摸牌自摸。",
  ],
  pureDragon: [
    "One-suit dragon seven pairs. Deduct exactly one root.",
    "同一花色的龙七对，只扣一根。",
  ],
};
const chapters = [
  [
    "Tile guide",
    "牌面图鉴",
    "The tiles are sorted by suit, then by rank from one to nine. Each face has four copies. The bird is One Bamboo.",
    "手牌先按花色、再按一至九的点数排序。每种牌面有四张，鸟图是一条。",
  ],
  [
    "Opening exchange",
    "开局换牌",
    "Two to four players play clockwise with 108 tiles: four of each rank 1–9 in three suits. No honors, flowers or wildcards. Scores start at zero and can go negative. The specified dealer takes 14 tiles, everyone else 13. Subsequent games rotate the dealer unless specified.",
    "二至四人顺时针行牌。万、条、筒各有一至九，每种四张，共108张，无字牌、花牌或百搭牌。各家从零分起，可为负分。指定庄家拿14张，其余各13张，连续对局默认轮庄。",
    "Lock three actual tiles of one suit in secret. All players pass clockwise together, skipping empty seats. At a full table, if all four send the same suit, reshuffle all 108 and redeal with the same seats and dealer. Compare suits only. Two or three matching suits, receiving identical tiles, or four identical missing suits do not cause a redeal.",
    "秘密锁定手中同花色三张，可含重复牌。所有玩家同时向顺时针下一位玩家传牌，跳过空位。满桌时若四家换出花色相同，不论点数，全副重洗，庄家座位不变，可反复重开。仅两三家同色、换入相同牌或四家定缺相同均不重开。",
  ],
  [
    "Clear a suit",
    "定缺与出牌",
    "After seeing your exchange, lock any missing suit, even an absent suit or a different suit from the exchange. Reveal all choices together. The dealer plays the opening 14 without drawing again.",
    "看过换入牌后，锁定任意缺门，可与换出花色不同，也可选手中没有的花色。所有玩家锁定后同时公开。庄家直接用14张起手牌行动。",
    "Draw from the front of the wall. You may discard any tile from your hand. Never pung or kong that suit. Other suits may still be claimed. No chow. A winning hand, including all melds, must be clear.",
    "正常从墙头摸牌。可弃手中任意牌，不可碰杠缺门，但仍可碰杠其他花色。不可吃。胡牌时手牌和副露均不能有缺门。",
  ],
  [
    "Claims and kongs",
    "响应与杠",
    "All eligible seats lock their actual choice before resolution. Every win outranks kong, then pung. Passing a win leaves future chances open. Winners exit. After all passes or wins, the next active seat clockwise from the source draws. After a successful claim, play continues from the claimant.",
    "所有有资格者锁定选择后统一裁决，胡优先于杠、杠优先于碰，一炮可多响。可放弃胡，下次仍可胡。胡后退出。全过或胡后从来源座位的下一未胡者摸牌；碰杠后由声明者行动。",
    "Pung with two matching tiles and discard immediately. An exposed kong uses three matching tiles and charges the discarder 2. After drawing, conceal four for 2 from each active opponent, or add a fourth to a pung for 1 each. Only an added kong can be robbed. Keep the pung until claims resolve. If robbed, the fourth tile is shared by all winners; no kong payment, replacement or discard.",
    "两张同牌可碰，碰后直接打，不可另杠。三张同牌可直杠，放杠者付2。摸牌阶段四张可暗杠，其余未胡者各付2；补碰成杠各付1。仅补杠可抢，裁决前保留原碰。被抢时第四张为共同来源，不收杠分、不补牌、不另打。",
    "Every successful kong is paid immediately, then draws from the tail. You may win, kong again or discard. An empty wall forbids kongs and limits discard responses to win or pass. A kong payment is independent of roots; there is no transfer on a post-kong discard.",
    "每次杠成功先逐笔收款，再从墙尾补摸，可胡、再杠或打。无牌可补不能杠，空墙弃牌只可胡或过。杠分与根独立，不呼叫转移。",
  ],
  [
    "Build a winning hand",
    "拆牌与算番",
    "Make four sets and a pair (a kong counts as one set), or seven closed pairs (four identical tiles count as two pairs). Explore each pattern below. Outside hands require a terminal in every group and the pair: only 123, 789 or terminal triplets/kongs and a terminal pair.",
    "四组加一对将，杠算一组；或门清七对，四张同牌算两对。下方可查看各番型。带幺九要求存在一种拆分，每组及将均含幺九：只允许123、789、幺九刻杠和幺九将。",
    "Choose the highest base, then the best remaining roots on a tie. A root is four physical copies across hand and melds, counted once. Dragon seven pairs and pure dragon seven pairs deduct one root only when selected. Heavenly is the dealer’s untouched opening hand; earthly is a non-dealer’s first self-draw before anyone pungs, kongs or wins. These compete for the base.",
    "基本番型取最高倍率，并列取计根后较高者。同种四张含副露只计一根。仅采用龙七对或清龙七对时扣一根。天胡为庄家起手首次出牌前直接胡，杠后不算；地胡为非庄家首次自摸且此前无人碰杠胡。天地胡也只参与基本倍率取大。",
    "Each payer owes base × 2^(remaining roots + event). Replacement-draw win, its immediate discard, or robbing an added kong doubles once. Consecutive kongs do not stack. Ordinary self-draw adds nothing. No cap, last-tile bonus or single-pair bonus. Discarder pays each winner separately; on self-draw each other active seat pays.",
    "每人支付基本倍率 × 2^(剩余根数＋事件番)。杠上花、杠上炮、抢杠胡按直接原因只翻一次，连续杠不叠加。普通自摸不加分，不封顶，无海底或金钩钓奖励。点炮者分别支付每位赢家，自摸由其他未胡者各付。",
  ],
  [
    "Settle the wall",
    "流局结算",
    "Resolve the last draw, discard and every claim first. One player remaining ends the round immediately after payments with no draw settlement. Otherwise, at exhaustion classify the remaining hands once: holding any missing-suit tile makes a flower pig; a legal one-tile completion makes a clear hand ready; other clear hands are unready.",
    "末张摸打及所有响应先结清。仅剩一人未胡即结束，不执行流局结算。否则空墙时按同一快照分类：仍持缺门即花猪；已清缺且加一张可胡为听牌；其余为未听。",
    "Test all structural waits including publicly exhausted tiles. A candidate cannot give its owner a fifth copy. Ignore opponents’ hidden hands. First reverse each kong award received by an unready player or pig and credit the original deduction to its payer, even a winner. Ready players and winners keep kong income. Win payments stay settled.",
    "遍历所有结构听牌，不看对手暗牌，牌即使全公开也可听，但本人完整牌组不可有第五张。先退税：扣回未听者和花猪的杠分，按原扣分退给付款者，付款者后来已胡仍可收回。听牌者和胡者不退，不退胡款。",
    "Then each pig pays 16 to each active non-pig. Finally each clear unready player pays each ready player their best possible score including roots, without event or opening bonuses. Pigs skip this last step. No ready players means no ready payments. Final net includes all five transfer types and sums to zero.",
    "再查花猪，每花猪向每位未胡非花猪付16；最后查大叫，非花猪未听者向每位听者付其最大成牌分，计根，不计事件或天地胡。花猪不参与查叫，无听者则不赔叫。五类收支全部完成后读取净分，总和为零。",
  ],
  [
    "What the table reveals",
    "信息与记录",
    "Only you see your hand, draws and your side of an exchange. A concealed kong reveals its count and payments; its face stays private until the round ends. Discards, other melds, actors and scores are public. A winner’s hand stays face down: everyone sees only the winning tile, the event and the payments. When the round ends, every winner’s complete hand, pattern and roots are revealed, and at exhaustion the remaining hands and settlement evidence too.",
    "仅本人可看手牌、摸牌和自己的换出换入。暗杠公开事实、张数和收支，牌面到本局结束才公开。弃牌、其他副露、行动者和分数公开。胡牌后不亮牌，只公开胡的那张牌、事件及支付；本局结束时公开所有赢家的完整成牌、番型和根，流局时还公开剩余手牌和结算依据。",
    "Only the wall count is public. The server archives each opening wall, collision reason and count, including redeals in the same evaluation sample. Every payment shows its event, reason, payer, recipient, points deducted and points awarded. Refunds reference the original payment. Read final scores after settlement, since even a winner may receive a later refund.",
    "只公开牌墙余量。服务器保存每次发牌的完整牌墙、撞牌原因和次数，重开的耗时与调用仍归原样本。每笔支付记录事件、类型、双方、金额及原因，退税关联原杠款。结清后再取最终分数，已胡者仍可能收到退款。",
  ],
];
export function Tutorial({ tr, zh }) {
  const [page, setPage] = useState(0),
    [step, S] = useState(0),
    [pattern, P] = useState("ordinary"),
    [bonus, B] = useState(false);
  const c = chapters[page],
    h = sample[pattern] ?? sample.ordinary;
  const special = ["heaven", "earth"].includes(pattern),
    score = evaluate(
      { missing: 2, melds: [] },
      h,
      special ? pattern : bonus ? "replacement" : null,
    );
  const rack = (hand) => (
    <div className="demoRack">
      {hand.map((t, i) => (
        <img
          key={i}
          src={gameUrl("/tiles/" + t + ".svg")}
          alt={
            (t % 9) +
            1 +
            " " +
            [tr("characters", "万"), tr("bamboo", "条"), tr("circles", "筒")][
              Math.floor(t / 9)
            ]
          }
        />
      ))}
    </div>
  );
  return (
    <section className="book">
      <h1>{tr("Rulebook", "规则")}</h1>
      <div className="book-layout">
        <nav className="book-lessons" aria-label={tr("Lessons", "课程")}>
          {chapters.map(([a, b], i) => (
            <button
              key={a}
              aria-current={page === i ? "page" : undefined}
              onClick={() => {
                setPage(i);
                S(0);
              }}
            >
              {tr(a, b)}
            </button>
          ))}
        </nav>
        <article
          key={page}
          className="book-content"
          tabIndex={0}
          aria-labelledby="lesson-title"
        >
          <h2 id="lesson-title">{tr(c[0], c[1])}</h2>
          <div className="lessonDemo">
            {page === 0 && (
              <div className="tile-guide">
                {[
                  [tr("Characters", "万"), 0],
                  [tr("Bamboo", "条"), 9],
                  [tr("Circles", "筒"), 18],
                ].map(([suit, first]) => (
                  <section key={first}>
                    <h3>{suit}</h3>
                    <ol>
                      {Array.from({ length: 9 }, (_, rank) => (
                        <li key={rank}>
                          <img
                            src={gameUrl("/tiles/" + (first + rank) + ".svg")}
                            alt=""
                          />
                          <span aria-label={rank + 1 + " " + suit}>
                            {rank + 1}
                          </span>
                        </li>
                      ))}
                    </ol>
                  </section>
                ))}
              </div>
            )}
            {page === 1 && (
              <>
                <div className="packetRow">
                  {(step % 2 ? [18, 0, 0, 9] : [0, 0, 9, 18]).map((t, i) => (
                    <div key={i}>
                      <b>
                        {tr("Seat", "座位")} {i + 1}
                      </b>
                      {rack([t, t + 1, t + 2])}
                    </div>
                  ))}
                </div>
                <p>
                  {step % 2
                    ? tr(
                        "Each packet has moved one seat clockwise.",
                        "每组三张已传给顺时针下家。",
                      )
                    : tr(
                        "Four seats have locked their packets.",
                        "四家均已锁定三张。",
                      )}
                </p>
                <button onClick={() => S(step + 1)}>
                  {tr("Pass the tiles", "传牌")}
                </button>
              </>
            )}
            {page === 2 && (
              <>
                {rack(step ? [0, 1, 2, 6] : [0, 1, 2, 6, 10])}
                <p>{tr("Missing suit · Bamboo", "定缺 · 条")}</p>
                <button onClick={() => S(1 - step)}>
                  {step
                    ? tr("Reset hand", "重置手牌")
                    : tr("Discard two bamboo", "打二条")}
                </button>
              </>
            )}
            {page === 3 && (
              <>
                {rack(step ? [4, 4, 4, 4] : [4, 4, 4])}
                <p>
                  {step
                    ? tr(
                        "Added kong confirmed · +1 from each active opponent",
                        "补杠成立 · 每位未胡对手付1",
                      )
                    : tr(
                        "Exposed pung · fourth tile in hand",
                        "已有碰牌 · 手牌持第四张",
                      )}
                </p>
                <button onClick={() => S(1 - step)}>
                  {step
                    ? tr("Reset", "重置")
                    : tr("Resolve unclaimed kong", "无人抢胡，完成补杠")}
                </button>
              </>
            )}
            {page === 4 && (
              <>
                <label>
                  {tr("Pattern", "番型")}{" "}
                  <select value={pattern} onChange={(e) => P(e.target.value)}>
                    {Object.entries(patterns).map(([k, v]) => (
                      <option key={k} value={k}>
                        {tr(...v)}
                      </option>
                    ))}
                  </select>
                </label>
                {rack(h)}
                <p>{tr(...definitions[pattern])}</p>
                <p>
                  {score.base} × 2
                  <sup>
                    {score.roots} + {score.extra}
                  </sup>{" "}
                  = <b>{score.amount}</b> {tr("per payer", "分／人")}
                </p>
                {!special && (
                  <button aria-pressed={bonus} onClick={() => B(!bonus)}>
                    {tr("Replacement-draw bonus", "杠上花加番")}{" "}
                    {bonus ? "✓" : "＋"}
                  </button>
                )}
              </>
            )}
            {page === 5 && (
              <>
                <p>
                  {
                    [
                      tr(
                        "A is a pig. B waits for 8. C is unready. D has won.",
                        "A花猪，B已听最大8分，C未听，D已胡。",
                      ),
                      tr(
                        "A refunds 2 each to B, C and D for its concealed kong.",
                        "A将暗杠收入分别退给B、C、D，各2分。",
                      ),
                      tr("A pays B and C 16 each.", "A向B、C各付16分。"),
                      tr(
                        "C pays B 8. D keeps the refund.",
                        "C向B付8分，D保留退税。",
                      ),
                    ][step]
                  }
                </p>
                <div className="balances">
                  {[
                    [6, -2, -2, -2],
                    [0, 0, 0, 0],
                    [-32, 16, 16, 0],
                    [-32, 24, 8, 0],
                  ][step].map((n, i) => (
                    <b key={i}>
                      {"ABCD"[i]} <strong>{n}</strong>
                    </b>
                  ))}
                </div>
                <button onClick={() => S((step + 1) % 4)}>
                  {step === 3
                    ? tr("Replay", "重播")
                    : tr("Next transfer", "下一笔")}
                </button>
              </>
            )}
            {page === 6 && (
              <>
                {step ? (
                  rack([9, 9, 9, 9])
                ) : (
                  <div
                    className="backs"
                    aria-label={tr("Four concealed tiles", "四张暗牌")}
                  >
                    ▧ ▧ ▧ ▧
                  </div>
                )}
                <button onClick={() => S(1 - step)}>
                  {step
                    ? tr("Public view", "公开视角")
                    : tr("Owner’s view", "本人视角")}
                </button>
              </>
            )}
          </div>
          {c
            .slice(2)
            .filter((_, i) => i % 2 === Number(zh))
            .map((t) => (
              <p key={t}>{t}</p>
            ))}
        </article>
      </div>
    </section>
  );
}
