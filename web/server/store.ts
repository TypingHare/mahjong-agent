import {
  existsSync,
  mkdirSync,
  readFileSync,
  renameSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import type { Database } from "../lib/types";

/** One server process owns the file. Atomic replacement avoids half-written JSON. */
export class Store {
  data: Database;
  private file: string;
  constructor(directory: string) {
    mkdirSync(directory, { recursive: true });
    this.file = join(directory, "state.json");
    this.data = existsSync(this.file)
      ? JSON.parse(readFileSync(this.file, "utf8"))
      : { version: 1, users: [], rooms: [], records: [] };
    if (
      this.data.version !== 1 ||
      !Array.isArray(this.data.users) ||
      !Array.isArray(this.data.rooms) ||
      !Array.isArray(this.data.records)
    )
      throw new Error(
        "Invalid data file. Restore a valid state.json before starting.",
      );
  }
  transaction<T>(change: () => T): T {
    const previous = structuredClone(this.data);
    try {
      const result = change();
      writeFileSync(
        `${this.file}.tmp`,
        JSON.stringify(this.data, null, 2),
        "utf8",
      );
      renameSync(`${this.file}.tmp`, this.file);
      return result;
    } catch (error) {
      this.data = previous;
      throw error;
    }
  }
}
