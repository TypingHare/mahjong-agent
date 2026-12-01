// Windows Git can check out public/tiles as the literal text "../assets".
// Repair only that exact placeholder inside the generated static export.
import { lstat, mkdir, readFile, unlink, copyFile } from "node:fs/promises";
const out = new URL("../out/tiles", import.meta.url);
const info = await lstat(out);
if (info.isFile()) {
  if ((await readFile(out, "utf8")).trim() !== "../assets")
    throw Error("Unexpected exported tiles file");
  await unlink(out);
  await mkdir(out);
}
const names = [
  ...Array.from({ length: 27 }, (_, face) => face + ".svg"),
  "points.svg",
];
for (const name of names) {
  const asset = new URL("../out/tiles/" + name, import.meta.url);
  let svg;
  try {
    svg = await readFile(asset, "utf8");
  } catch (error) {
    if (error.code !== "ENOENT" || info.isSymbolicLink()) throw error;
    await copyFile(new URL("../assets/" + name, import.meta.url), asset);
    svg = await readFile(asset, "utf8");
  }
  if (!svg.includes("<svg")) throw Error("Invalid exported tile asset " + name);
}
