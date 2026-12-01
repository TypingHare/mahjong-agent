import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve, join } from "node:path";
import { parseArgs } from "node:util";
import { fileURLToPath, pathToFileURL } from "node:url";
import { playRound } from "./benchmark-round.mjs";
import { saveReports } from "./evaluate.mjs";
export { seededWall } from "./seeded-wall.mjs";

/** Keep the original single-round CLI and artifacts backed by the benchmark's
 * private wall, seat adapter, move validation, and replay implementation. */
export async function runBaseline({ out, seed, seat, dealer, python }) {
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    encoding: "utf8",
  }).trim();
  const adapterDigest = createHash("sha256")
    .update(await readFile(new URL("../bot/policy.py", import.meta.url)))
    .digest("hex");
  const version =
    "ebony72@2d46ffa0ba84f486c336935d8f3e105f4e39e5a2 + adapter SHA-256 " +
    adapterDigest;
  const { archive, manifest, trace, report } = await playRound({
    seed,
    seat,
    dealer,
    python,
    legacyBaseline: true,
    opponentVersion: version,
    candidate: {
      id: "four-Ebony baseline",
      kind: "ebony",
      revision,
      settings: { workers: 0, policyVersion: version },
    },
  });
  const directory = join(out, manifest.trialId);
  await mkdir(directory, { recursive: true });
  for (const [name, data] of Object.entries({ archive, manifest, trace }))
    await writeFile(
      join(directory, name + ".json"),
      JSON.stringify(data, null, 2) + "\n",
    );
  await saveReports(directory, report);
  return directory;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  try {
    const { values: v } = parseArgs({
      options: {
        out: { type: "string", default: "eval/runs" },
        seed: { type: "string", default: "smoke" },
        seat: { type: "string", default: "0" },
        dealer: { type: "string", default: "0" },
        python: { type: "string", default: "python" },
      },
    });
    console.log(
      await runBaseline({
        ...v,
        seat: Number(v.seat),
        dealer: Number(v.dealer),
      }),
    );
  } catch (err) {
    console.error(err.message);
    process.exitCode = 1;
  }
}
