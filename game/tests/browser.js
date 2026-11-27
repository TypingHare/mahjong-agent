// Run after building, with CHROME_PATH pointing to a Chromium executable.
import { chromium } from "playwright-core";
import { mkdtempSync, symlinkSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const dir = mkdtempSync(resolve(".browser-test-"));
symlinkSync(resolve("out"), dir + "/out");
const port = 20000 + Math.floor(Math.random() * 30000);
const proc = Bun.spawn(["bun", resolve("server.js")], {
  cwd: dir,
  env: {
    ...process.env,
    PORT: String(port),
    JWT_SECRET: "browser-test-only".repeat(3),
    SECURE_COOKIE: "0",
    DEBUG: "0",
    TURN_SECONDS: "60",
    CLAIM_SECONDS: "20",
  },
  stdout: "pipe",
  stderr: "inherit",
});
let browser;
try {
  await proc.stdout.getReader().read();
  browser = await chromium.launch({ executablePath: process.env.CHROME_PATH });
  const errors = [];
  async function account(name) {
    const page = await browser.newPage();
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("http://127.0.0.1:" + port);
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByLabel("Username").fill(name);
    await page.getByLabel("Password").fill("table123");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByRole("heading", { name: "Room list" }).waitFor();
    return page;
  }
  const a = await account("Dealer"),
    b = await account("Guest");
  await a.getByRole("button", { name: "Create room" }).click();
  await b.getByRole("button", { name: "Join", exact: true }).click();
  await b.getByRole("button", { name: "Sit here" }).first().click();
  await a.getByRole("button", { name: "Start game" }).click();
  for (const page of [a, b]) {
    await page.locator(".rack .tile").first().waitFor();
    const buttons = page.locator(".rack .tile");
    const names = await buttons.evaluateAll((nodes) =>
      nodes.map((n) => n.title.split(" ")[1]),
    );
    const suit = names.find((s) => names.filter((x) => x === s).length >= 3);
    for (const i of names
      .map((s, i) => (s === suit ? i : -1))
      .filter((i) => i >= 0)
      .slice(0, 3))
      await buttons.nth(i).click();
    await page.getByRole("button", { name: "Exchange three" }).click();
  }
  for (const page of [a, b])
    await page.getByRole("button", { name: "Characters", exact: true }).click();
  await a.locator(".rack .tile").first().click();
  await a.getByRole("button", { name: "Discard", exact: true }).click();
  await a.locator("article .tile").first().waitFor();
  await b.reload();
  await b.locator(".rack .tile").first().waitFor();
  await b.getByRole("button", { name: "简体中文" }).click();
  await b.getByRole("heading", { name: /牌桌/ }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "Two browser contexts passed sign-up, seating, exchange, missing suit, discard, reload and language switching.",
  );
} finally {
  await browser?.close();
  proc.kill();
  await proc.exited;
  rmSync(dir, { force: true, recursive: true });
}
