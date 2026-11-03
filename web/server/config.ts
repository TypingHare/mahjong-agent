import { config } from "dotenv";
import { resolve, relative, isAbsolute } from "node:path";

/** Fail early rather than quietly serving on a different port than the LAN URL. */
export function loadConfig(root = process.cwd()) {
  const loaded = config({ path: resolve(root, ".env"), quiet: true });
  if (loaded.error)
    throw new Error(
      "Create web/.env from .env.example before starting the server.",
    );
  const portText = process.env.PORT ?? "";
  if (
    !/^\d+$/.test(portText) ||
    Number(portText) < 1 ||
    Number(portText) > 65535
  )
    throw new Error("PORT must be an integer between 1 and 65535.");
  const debug = process.env.DEBUG ?? "0";
  if (!["0", "1"].includes(debug)) throw new Error("DEBUG must be 0 or 1.");
  const dataDirectory = resolve(root, process.env.DATA_DIR ?? ".data");
  const dataRelative = relative(root, dataDirectory);
  if (
    !dataRelative ||
    dataRelative.startsWith("..") ||
    isAbsolute(dataRelative)
  )
    throw new Error("DATA_DIR must be a nonempty subdirectory inside web.");
  return { port: Number(portText), debug: debug === "1", dataDirectory };
}
