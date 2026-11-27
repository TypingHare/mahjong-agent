// Pattern multipliers are alternatives. First maximize the base, then the roots.
export const suit = (t) => Math.floor(t / 9);
export const tiles = Array.from({ length: 27 }, (_, i) => i);
export const count = (hand, t) => hand.filter((x) => x === t).length;
const terminal = (t) => [0, 8].includes(t % 9);
function sets(counts, terminals) {
  const t = counts.findIndex((n) => n > 0);
  if (t < 0) return true;
  if (counts[t] >= 3 && (!terminals || terminal(t))) {
    counts[t] -= 3;
    const ok = sets(counts, terminals);
    counts[t] += 3;
    if (ok) return true;
  }
  if (
    t % 9 < 7 &&
    counts[t + 1] &&
    counts[t + 2] &&
    (!terminals || [0, 6].includes(t % 9))
  ) {
    const rest = counts.slice();
    for (let i = t; i <= t + 2; i++) rest[i]--;
    return sets(rest, terminals);
  }
  return false;
}
function standard(counts, terminals = false) {
  return tiles.some((t) => {
    if (counts[t] < 2 || (terminals && !terminal(t))) return false;
    const rest = counts.slice();
    rest[t] -= 2;
    return sets(rest, terminals);
  });
}
/** Evaluate a complete concealed hand plus its declared sets. No event is
 * assumed when testing structural waits during settlement. */
export function evaluate(p, hand, event = null) {
  if (hand.length !== 14 - 3 * p.melds.length) return null;
  const full = [...hand, ...p.melds.flatMap((m) => Array(m.size).fill(m.tile))];
  if (full.some((t) => suit(t) === p.missing)) return null;
  const totals = tiles.map((t) => count(full, t));
  if (totals.some((n) => n > 4)) return null;
  const counts = tiles.map((t) => count(hand, t)),
    pairs = hand.length === 14 && counts.every((n) => n % 2 === 0);
  if (!pairs && !standard(counts)) return null;
  const pure = full.every((t) => suit(t) === suit(full[0])),
    roots = totals.filter((n) => n === 4).length;
  const triplets =
    counts.filter((n) => n === 2).length === 1 &&
    counts.every((n) => [0, 2, 3].includes(n));
  const ends = p.melds.every((m) => terminal(m.tile)) && standard(counts, true);
  const candidates = [];
  function add(ok, pattern, base, deduct = 0) {
    if (ok) candidates.push({ pattern, base, roots: roots - deduct });
  }
  add(true, "ordinary", 1);
  add(triplets, "triplets", 2);
  add(pure, "pure", 4);
  add(ends, "terminals", 4);
  add(pairs, "pairs", 4);
  add(pure && triplets, "pureTriplets", 8);
  add(triplets && full.every((t) => [1, 4, 7].includes(t % 9)), "258", 8);
  add(pairs && roots, "dragon", 16, 1);
  add(pure && pairs, "purePairs", 16);
  add(pure && ends, "pureTerminals", 16);
  add(pure && pairs && roots, "pureDragon", 32, 1);
  add(event === "heaven" || event === "earth", event, 32);
  const best = candidates.sort(
    (a, b) => b.base - a.base || b.roots - a.roots,
  )[0];
  const extra = ["replacement", "afterKong", "rob"].includes(event) ? 1 : 0;
  return {
    ...best,
    event,
    extra,
    amount: best.base * 2 ** (best.roots + extra),
  };
}
