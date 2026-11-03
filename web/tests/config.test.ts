import { expect, test } from "bun:test";
import { loadConfig } from "../server/config";

test("rejects malformed environment values instead of silently choosing a port", () => {
  const previous = {
    PORT: process.env.PORT,
    DEBUG: process.env.DEBUG,
    DATA_DIR: process.env.DATA_DIR,
  };
  try {
    process.env.DEBUG = "0";
    process.env.DATA_DIR = ".cache/config-test";
    for (const value of ["", "0", "65536", "3.5", "-1", "3000oops", " 3000 "]) {
      process.env.PORT = value;
      expect(() => loadConfig()).toThrow("PORT");
    }
    process.env.PORT = "3000";
    process.env.DEBUG = "true";
    expect(() => loadConfig()).toThrow("DEBUG");
    process.env.DEBUG = "0";
    process.env.DATA_DIR = "../outside";
    expect(() => loadConfig()).toThrow("DATA_DIR");
    process.env.DATA_DIR = ".cache/config-test";
    expect(loadConfig().port).toBe(3000);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});
