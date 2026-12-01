// Run after building, with CHROME_PATH pointing to a Chromium executable.
import { chromium } from "playwright-core";
import {
  mkdtempSync,
  symlinkSync,
  rmSync,
  mkdirSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";
import assert from "node:assert/strict";
const dir = mkdtempSync(resolve(".browser-test-"));
symlinkSync(
  resolve("out"),
  dir + "/out",
  process.platform === "win32" ? "junction" : "dir",
);
// Cover the same result component that appears after live settlement.
mkdirSync(dir + "/.data/games", { recursive: true });
writeFileSync(
  dir + "/.data/games/20261127-120000_1234.json",
  JSON.stringify({
    record: {
      id: 1234,
      start: Date.UTC(2026, 10, 27, 12),
      end: Date.UTC(2026, 10, 27, 12, 1),
      players: ["Dealer", "Guest", "North"],
      scores: [2, 2, -4],
      winners: ["Dealer", "Guest"],
      ledger: [],
      results: [],
    },
  }),
);
// This round started first but finished last and reuses the same room ID.
writeFileSync(
  dir + "/.data/games/20261126-120000_1234.json",
  JSON.stringify({
    record: {
      id: 1234,
      start: Date.UTC(2026, 10, 26, 12),
      end: Date.UTC(2026, 10, 27, 13),
      players: ["Dealer", "Guest"],
      scores: [4, -4],
      winners: ["Dealer"],
      ledger: [],
      results: [],
    },
  }),
);
const basePath = process.env.BASE_PATH ?? "";
const port = 20000 + Math.floor(Math.random() * 30000);
const proc = Bun.spawn(["bun", resolve("server.js")], {
  cwd: dir,
  env: {
    ...process.env,
    PORT: String(port),
    JWT_SECRET: "browser-test-only".repeat(3),
    SECURE_COOKIE: "0",
    PUBLIC_ORIGIN: "",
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
    await page.addInitScript(() => {
      window.playedAudio = [];
      const start = AudioBufferSourceNode.prototype.start;
      AudioBufferSourceNode.prototype.start = function (...args) {
        window.playedAudio.push(this.buffer.duration);
        return start.apply(this, args);
      };
    });
    page.on("pageerror", (e) => errors.push(e.message));
    await page.goto("http://127.0.0.1:" + port + basePath + "/");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByLabel("Username").fill(name);
    await page.getByLabel("Password").fill("table123");
    await page.getByRole("button", { name: "Create account" }).click();
    await page.getByRole("heading", { name: "Sichuan Blood Battle" }).waitFor();
    return page;
  }
  const a = await account("Dealer"),
    b = await account("Guest");
  await a.getByRole("button", { name: "Records" }).click();
  const results = a.locator(".round-result");
  await results.nth(1).waitFor();
  assert.match(await results.first().locator("h2").textContent(), /^#1 /);
  assert.match(await results.nth(1).locator("h2").textContent(), /^#2 /);
  const result = results.first();
  await result.waitFor();
  await a.locator(".rail").waitFor();
  assert.equal(await result.locator("li[data-result]").count(), 3);
  assert.deepEqual(
    await result.locator(".round-scores strong").allTextContents(),
    ["+2", "+2", "-4"],
  );
  assert.equal(await result.locator(".winner").count(), 2);
  assert.deepEqual(await result.locator(".result-rank").allTextContents(), [
    "1",
    "1",
    "3",
  ]);
  assert.equal(
    await result.locator(".result-verdict").textContent(),
    "You won 2",
  );
  assert.match(
    await result.locator("time").textContent(),
    /Nov \d{1,2}, \d{4} \| \d{1,2}:\d{2} [ap]\.m\./,
  );
  const accordion = result.getByRole("button", { name: "Hands and payments" });
  assert.equal(await accordion.getAttribute("aria-expanded"), "false");
  await accordion.press("Enter");
  await result.getByRole("region", { name: "Hands and payments" }).waitFor();
  assert.equal(await accordion.getAttribute("aria-expanded"), "true");
  await accordion.press("Enter");
  assert.equal(await accordion.getAttribute("aria-expanded"), "false");
  await a.getByRole("button", { name: "Rulebook" }).click();
  const tileGuide = a.locator(".tile-guide");
  await tileGuide.waitFor();
  assert.equal(await tileGuide.locator("li").count(), 27);
  assert.deepEqual(
    await tileGuide
      .locator("img")
      .evaluateAll((images) =>
        images.map((img) => Number(img.src.match(/(\d+)\.svg$/)[1])),
      ),
    Array.from({ length: 27 }, (_, index) => index),
  );
  await a.getByRole("button", { name: "Opening exchange" }).click();
  const lesson = a.locator(".lessonDemo");
  await lesson.getByRole("button", { name: "Pass the tiles" }).click();
  const viewport = a.viewportSize();
  for (const size of [
    { width: 400, height: 600 },
    { width: 1100, height: 700 },
  ]) {
    await a.setViewportSize(size);
    const nav = a.locator(".rail nav");
    const bounds = await nav.boundingBox();
    assert.ok(
      bounds && bounds.x >= 0 && bounds.x + bounds.width <= size.width + 1,
    );
    assert.equal(
      await nav
        .getByRole("button", { name: "Rulebook" })
        .getAttribute("aria-current"),
      "page",
    );
    assert.equal(
      await a.evaluate(
        () => document.documentElement.scrollHeight <= innerHeight,
      ),
      true,
    );
    assert.equal(
      await a
        .locator(".book-content")
        .evaluate((node) => node.scrollHeight > node.clientHeight),
      true,
    );
  }
  await a.setViewportSize(viewport);
  const selectedLesson = a.locator(".book-lessons button[aria-current]");
  await selectedLesson.hover();
  assert.equal(
    await selectedLesson.evaluate((node) => getComputedStyle(node).color),
    "rgb(255, 251, 229)",
  );
  await a.getByRole("button", { name: "Build a winning hand" }).click();
  const select = lesson.getByRole("combobox");
  const patterns = await select
    .locator("option")
    .evaluateAll((opts) => opts.map((o) => o.value));
  for (const pattern of patterns) {
    await select.selectOption(pattern);
    assert.equal(await lesson.locator("img").count(), 14);
    assert.ok(Number(await lesson.locator("p b").textContent()) > 0);
  }
  await a.getByRole("button", { name: "Settle the wall" }).click();
  for (let i = 0; i < 3; i++)
    await lesson.getByRole("button", { name: "Next transfer" }).click();
  assert.deepEqual(await lesson.locator(".balances strong").allTextContents(), [
    "-32",
    "24",
    "8",
    "0",
  ]);
  await a.getByRole("button", { name: "Dealer", exact: true }).click();
  await a.getByRole("button", { name: /Language/ }).hover();
  await a.getByRole("button", { name: "简体中文" }).click();
  await a.getByRole("heading", { name: "流局结算" }).waitFor();
  await a.getByRole("button", { name: "Dealer", exact: true }).click();
  await a.getByRole("button", { name: /语言/ }).hover();
  await a.getByRole("button", { name: "English" }).click();
  await a.getByRole("button", { name: "Rooms", exact: true }).click();
  await a.getByRole("button", { name: "Create room" }).click();
  await a.getByText("Mahjong · Blood Battle", { exact: true }).waitFor();
  await a.getByText("Waiting for players...", { exact: true }).waitFor();
  assert.equal(await a.locator(".table-spectators").count(), 0);
  await a.getByRole("status", { name: "Your round points 0" }).waitFor();
  await a
    .locator(".table-details")
    .getByText("Dealer", { exact: true })
    .waitFor();
  assert.equal(
    await a.getByRole("button", { name: "Start game" }).isDisabled(),
    true,
  );
  assert.equal(
    await a
      .locator(".table-buttons")
      .getByRole("button", { name: "Give up seat" })
      .count(),
    1,
  );
  assert.equal(
    await a
      .locator(".table-buttons")
      .getByRole("button", { name: "Leave room" })
      .count(),
    1,
  );
  const pages = [a, b, await account("North"), await account("South")];
  for (const [i, p] of pages.slice(1).entries()) {
    const card = p.locator(".room-card").filter({ hasText: "Dealer's table" });
    await card
      .getByRole("img", { name: i + 1 + " of 4 seats taken" })
      .waitFor();
    await card.getByRole("button", { name: "Join", exact: true }).click();
    await p.getByRole("button", { name: "Sit here" }).first().click();
  }
  await a.getByRole("button", { name: "Start game" }).click();
  do {
    for (const page of pages) {
      await page.locator(".rack .tile").first().waitFor();
      const buttons = page.locator(".rack .tile");
      const names = await buttons.evaluateAll((nodes) =>
        nodes.map((n) => n.title.split(" ")[1]),
      );
      const suit = (page === pages[3] ? names.toReversed() : names).find(
        (s) => names.filter((x) => x === s).length >= 3,
      );
      for (const i of names
        .map((s, i) => (s === suit ? i : -1))
        .filter((i) => i >= 0)
        .slice(0, 3))
        await buttons.nth(i).click();
      await page.getByRole("button", { name: "Exchange three" }).click();
    }
    await a.waitForTimeout(150);
  } while (await a.getByRole("button", { name: "Exchange three" }).count());
  for (const page of pages)
    await page.getByRole("button", { name: "Characters", exact: true }).click();
  // A quick line and the targeted toss appear in another player's chat.
  await a.getByRole("button", { name: "Nicely played!" }).click();
  const guestChat = b.getByRole("group", { name: "Chat" });
  await guestChat
    .locator(".chat-lines p")
    .filter({ hasText: "Nicely played!" })
    .waitFor();
  await a.waitForTimeout(700);
  await a.locator(".table-zone.east button.plate-avatar").click();
  await a.getByRole("button", { name: "Throw a tomato" }).click();
  await b.locator(".table-zone.south .plate-avatar.hit-tomato").waitFor();
  await guestChat
    .locator(".chat-note")
    .filter({ hasText: "Dealer → Guest" })
    .waitFor();
  const aHand = a.locator(".rack .tile");
  const bHand = b.locator(".rack .tile");
  const opponentFaces = await bHand.evaluateAll((tiles) =>
    tiles.map((tile) => tile.title),
  );
  const sharedIndex = await aHand.evaluateAll(
    (tiles, faces) => tiles.findIndex((tile) => faces.includes(tile.title)),
    opponentFaces,
  );
  const discardIndex = Math.max(0, sharedIndex);
  const discardedFace = await aHand.nth(discardIndex).getAttribute("title");
  await b.getByRole("button", { name: "Sound", exact: true }).click();
  await b.waitForFunction(() =>
    window.playedAudio.some((duration) => duration > 20),
  );
  await aHand.nth(discardIndex).click();
  await a.getByRole("button", { name: "Discard", exact: true }).click();
  await a.locator(".table-river .tile").first().waitFor();
  await Promise.all(
    pages.slice(1).map(async (page) => {
      const pass = page.getByRole("button", { name: "Pass", exact: true });
      if (
        await pass.waitFor({ timeout: 1500 }).then(
          () => true,
          () => false,
        )
      )
        await pass.click();
    }),
  );
  const drawn = b.locator(".rack .drawn-tile");
  await drawn.waitFor();
  assert.equal(
    await drawn
      .getAttribute("aria-label")
      .then((label) => label.startsWith("Just drawn")),
    true,
  );
  assert.equal(await a.locator(".rack .drawn-tile").count(), 0);
  const playedHand = await b
    .locator(".rack .tile")
    .evaluateAll((nodes) =>
      nodes.map((node) =>
        Number(node.querySelector("img").src.match(/\/(\d+)\.svg$/)[1]),
      ),
    );
  assert.deepEqual(
    playedHand,
    playedHand.toSorted((x, y) => x - y),
  );
  const selected = b.locator('.rack button[aria-pressed="true"]');
  await selected.waitFor();
  const expectedSuit = playedHand.some((face) => face < 9);
  if (expectedSuit)
    assert.ok((await selected.getAttribute("title")).includes("Characters"));
  else assert.equal(await drawn.getAttribute("aria-pressed"), "true");
  const board = b.locator(".game-board");
  // Every player has a name plate on the table, with the round's points.
  assert.deepEqual(
    (
      await board
        .locator(".table-plate")
        .evaluateAll((plates) => plates.map((plate) => plate.dataset.player))
    ).toSorted(),
    ["Dealer", "Guest", "North", "South"],
  );
  assert.deepEqual(await board.locator(".plate-points").allTextContents(), [
    "0",
    "0",
    "0",
    "0",
  ]);
  assert.equal(await board.locator(".table-zone").count(), 4);
  assert.equal(
    await board.locator(".table-zone.north .table-back").count(),
    13,
  );
  // The action buttons sit on the table, in the viewer's own zone.
  assert.equal(
    await board.locator(".table-zone.south .table-actions").count(),
    1,
  );
  const styles = await drawn.evaluate((node) => ({
    draw: getComputedStyle(node).borderColor,
    selection: getComputedStyle(node).getPropertyValue("--selected").trim(),
  }));
  assert.equal(styles.draw, "rgb(230, 166, 62)");
  assert.equal(styles.selection, "#138dbf");
  const dimensions = await board.evaluate((node) => [
    node.offsetWidth,
    node.offsetHeight,
  ]);
  // The table is seen from above: wider than tall, and it fits the window.
  assert.ok(dimensions[0] > dimensions[1]);
  assert.ok(dimensions[1] <= b.viewportSize().height);
  await b.waitForFunction(
    () => window.playedAudio.filter((duration) => duration < 2).length >= 2,
  );
  // Tile faces are images. Match the rank and suit through their accessible label.
  const candidate = b
    .locator(".rack")
    .getByRole("button", { name: new RegExp(discardedFace + "$") })
    .first();
  // Fresh hands occasionally share no tile; selection still exercises the live discard above.
  if (await candidate.count()) {
    if ((await candidate.getAttribute("aria-pressed")) === "false")
      await candidate.click();
    await board.locator(".table-river .tile-match").waitFor();
  }
  // A screenshot can look nearly correct with a broken points icon or tile face.
  await b.waitForFunction(() =>
    [...document.querySelectorAll(".player-points img, .rack img")].every(
      (img) => img.complete && img.naturalWidth > 0,
    ),
  );
  if (process.env.BOARD_SCREENSHOT)
    await b.screenshot({ path: process.env.BOARD_SCREENSHOT, fullPage: true });

  // Verify that typed markup is inserted literally, with no HTML in the bubble.
  await a.locator(".talk-form input").fill("<i>hello</i>");
  await a.getByRole("button", { name: "Send", exact: true }).click();
  const bubble = b.locator(".table-bubble").filter({ hasText: "<i>hello</i>" });
  await bubble.waitFor();
  assert.equal(await bubble.textContent(), "<i>hello</i>");
  assert.equal(await bubble.locator("*").count(), 0);
  await b.reload();
  await b.locator(".rack .tile").first().waitFor();
  await b.getByRole("button", { name: "Guest", exact: true }).click();
  await b.getByRole("button", { name: /Language/ }).hover();
  await b.getByRole("button", { name: "简体中文" }).click();
  await b.getByRole("heading", { name: /牌桌/ }).waitFor();
  assert.deepEqual(errors, []);
  console.log(
    "Four browser contexts passed sign-up, seating, exchange, missing suit, discard, reload and language switching.",
  );
} finally {
  await browser?.close();
  proc.kill();
  await proc.exited;
  rmSync(dir, { force: true, recursive: true });
}
