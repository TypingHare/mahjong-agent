// Run the server's evaluate() on cases from standard input.
//
// Used by the differential test T14 and by tools/make_fixtures.py.
//
// Usage: node tools/evaluate_cases.mjs <path to game/lib/scoring.js>
// Input: one JSON object on each line: { "p": {melds, missing}, "hand": [...], "event": ... }
// Output: one line for each input line: the result of evaluate() as JSON, or null.
import { createInterface } from "node:readline";
import { pathToFileURL } from "node:url";

const { evaluate } = await import(pathToFileURL(process.argv[2]).href);
const lines = createInterface({ input: process.stdin });
const output = [];
for await (const line of lines) {
  if (!line.trim()) continue;
  const { p, hand, event } = JSON.parse(line);
  output.push(JSON.stringify(evaluate(p, hand, event) ?? null));
}
process.stdout.write(output.join("\n") + "\n");
