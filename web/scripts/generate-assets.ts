import { mkdirSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

// Original vector artwork. Run from web; every tile uses the same 60 × 84 face.
const destination = resolve(import.meta.dir, "../assets");
mkdirSync(destination, { recursive: true });
const numerals = ["一", "二", "三", "四", "五", "六", "七", "八", "九"];
const positions: Record<number, number[][]> = {
  1: [[30, 43]],
  2: [
    [30, 26],
    [30, 59],
  ],
  3: [
    [17, 21],
    [30, 43],
    [43, 65],
  ],
  4: [
    [17, 25],
    [43, 25],
    [17, 61],
    [43, 61],
  ],
  5: [
    [17, 22],
    [43, 22],
    [30, 43],
    [17, 64],
    [43, 64],
  ],
  6: [
    [17, 22],
    [43, 22],
    [17, 43],
    [43, 43],
    [17, 64],
    [43, 64],
  ],
  7: [
    [14, 19],
    [30, 19],
    [46, 19],
    [19, 42],
    [41, 42],
    [19, 64],
    [41, 64],
  ],
  8: [
    [18, 17],
    [42, 17],
    [18, 34],
    [42, 34],
    [18, 51],
    [42, 51],
    [18, 68],
    [42, 68],
  ],
  9: [
    [15, 21],
    [30, 21],
    [45, 21],
    [15, 43],
    [30, 43],
    [45, 43],
    [15, 65],
    [30, 65],
    [45, 65],
  ],
};
function svg(content: string, background = "#fffef8") {
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 60 84"><rect width="60" height="84" rx="5" fill="${background}"/>${content}</svg>`;
}
for (let rank = 1; rank <= 9; rank++) {
  writeFileSync(
    resolve(destination, `m${rank}.svg`),
    svg(
      `<text x="30" y="36" text-anchor="middle" font-family="KaiTi,STKaiti,serif" font-size="29" fill="#344c40">${numerals[rank - 1]}</text><text x="30" y="69" text-anchor="middle" font-family="KaiTi,STKaiti,serif" font-size="29" fill="#ad4944">萬</text>`,
    ),
  );
  const dots = positions[rank]
    .map(([x, y], i) => {
      const color =
        rank === 1 || (rank === 5 && i === 2)
          ? "#a94f46"
          : i % 3 === 0
            ? "#5b7662"
            : "#526c89";
      const radius = rank === 1 ? 18 : rank < 7 ? 7 : 5.4;
      return `<circle cx="${x}" cy="${y}" r="${radius}" fill="none" stroke="${color}" stroke-width="2.3"/><circle cx="${x}" cy="${y}" r="${radius * 0.52}" fill="none" stroke="${color}" stroke-width="1.4"/><circle cx="${x}" cy="${y}" r="${rank === 1 ? 4 : 1.8}" fill="${color}"/>`;
    })
    .join("");
  writeFileSync(resolve(destination, `p${rank}.svg`), svg(dots));
  const sticks =
    rank === 1
      ? '<path d="M29 57c-15-5-17-19-7-27 9-8 23-3 24 7-5-3-9 0-11 6-2 7-1 13-6 14Z" fill="#527e57"/><path d="m26 57-8 14m13-15 2 13m9-37 8-2-7-3M23 36c1 8 5 12 12 11M25 26l3-10" fill="none" stroke="#3d6650" stroke-width="2"/><circle cx="38" cy="32" r="2" fill="#fffef8"/><circle cx="38" cy="32" r=".8" fill="#294533"/><path d="m18 43 6 2m-4 4 7 2" stroke="#d6ddb5" stroke-width="1.5"/>'
      : positions[rank]
          .map(
            ([x, y], i) =>
              `<g stroke="${rank === 7 && i < 3 ? "#aa5045" : "#527e57"}" stroke-linecap="round" fill="none"><path d="M${x - 3} ${y - 6}v12m6-12v12" stroke-width="3.3"/><path d="M${x - 4} ${y - 4}h8m-8 8h8" stroke-width="1.8"/></g>`,
          )
          .join("");
  writeFileSync(resolve(destination, `s${rank}.svg`), svg(sticks));
}
writeFileSync(
  resolve(destination, "back.svg"),
  svg(
    '<rect x="5" y="5" width="50" height="74" rx="4" fill="#82a272" stroke="#b3c4a3"/><rect x="10" y="10" width="40" height="64" rx="3" fill="none" stroke="#9cb88c"/><path d="m30 24 12 18-12 18-12-18Z" fill="none" stroke="#adbf9c"/><path d="m30 32 6 10-6 10-6-10Z" fill="#9fb88d"/>',
    "#d6dfcb",
  ),
);
writeFileSync(
  resolve(destination, "mark.svg"),
  svg(
    '<rect x="3" y="3" width="54" height="76" rx="6" fill="#edf2e6" stroke="#afc39e"/><text x="30" y="57" text-anchor="middle" font-family="KaiTi,STKaiti,serif" font-size="39" fill="#365c3d">麻</text>',
  ),
);
console.log("Created 27 tile faces, a tile back, and the app mark in assets/.");
