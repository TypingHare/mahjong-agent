import { createHash } from "node:crypto";

/** Independent streams per opening keep collision redeals stable across configurations. */
export function seededWall(seed, opening) {
  const wall = Array.from({ length: 108 }, (_, i) => Math.floor(i / 4));
  let block,
    offset = 32,
    counter = 0;
  for (let i = wall.length - 1; i > 0; i--) {
    const span = i + 1,
      limit = 256 - (256 % span);
    let byte;
    do {
      if (offset === 32) {
        block = createHash("sha256")
          .update(JSON.stringify([seed, opening, counter++]))
          .digest();
        offset = 0;
      }
      byte = block[offset++];
    } while (byte >= limit);
    const j = byte % span;
    [wall[i], wall[j]] = [wall[j], wall[i]];
  }
  return wall;
}
