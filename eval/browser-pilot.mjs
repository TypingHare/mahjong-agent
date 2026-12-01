import { existsSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import { createHumanClient } from "./human-seat.mjs";

/** Exercise the real seat UI with simulated clicks. This adapter produces no human observations. */
export async function createBrowserPilot({ onUrl } = {}) {
  const requireFromGame = createRequire(
    new URL("../game/package.json", import.meta.url),
  );
  const { chromium } = requireFromGame("playwright-core");
  const candidates = [
    process.env.CHROME_PATH,
    chromium.executablePath(),
    process.env.ProgramFiles &&
      join(process.env.ProgramFiles, "Google/Chrome/Application/chrome.exe"),
    process.env["ProgramFiles(x86)"] &&
      join(
        process.env["ProgramFiles(x86)"],
        "Microsoft/Edge/Application/msedge.exe",
      ),
    "/usr/bin/chromium",
    "/usr/bin/google-chrome",
    "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  ];
  const executablePath = candidates.find((path) => path && existsSync(path));
  if (!executablePath)
    throw Error(
      "Set CHROME_PATH to an installed Chromium executable for the browser pilot.",
    );
  const browser = await chromium.launch({ executablePath, headless: true });
  let client;
  try {
    client = await createHumanClient({
      onUrl: onUrl ?? (() => {}),
      simulatedInput: true,
    });
    const page = await browser.newPage();
    await page.goto(client.url);
    return {
      url: client.url,
      async request(input, context) {
        const response = client.request(input, context);
        if (input.choose) {
          const timeout = Math.max(
            1,
            (input.deadlineAt ?? input.view.deadline ?? Date.now() + 60000) -
              Date.now(),
          );
          await page.waitForFunction(
            (key) => document.body.dataset.decision === key,
            input.view.key,
            { timeout },
          );
          // All choices use the rendered, enabled controls available to the human.
          const rack = page.locator("#hand");
          const exchange = page.locator(
            '#actions button[data-action="exchange"]',
          );
          if (await exchange.count()) {
            const suits = await rack
              .locator("button")
              .evaluateAll((buttons) => buttons.map((b) => b.dataset.suit));
            const suit = suits.find(
              (s) => suits.filter((v) => v === s).length >= 3,
            );
            for (let i = 0; i < 3; i++)
              await rack
                .locator(
                  'button[data-suit="' +
                    suit +
                    '"][aria-pressed="false"]:enabled',
                )
                .first()
                .click({ timeout });
            await exchange.click({ timeout });
          } else {
            const options = [
              '[data-action="win"]',
              '[data-action="missing"]',
              '[data-action="pass"]',
              '[data-action="discard"]',
            ];
            let clicked = false;
            for (const selector of options) {
              const button = page
                .locator("button" + selector + ":enabled")
                .first();
              if (await button.count()) {
                await button.click({ timeout });
                clicked = true;
                break;
              }
            }
            if (!clicked) throw Error("Pilot could not find an enabled move.");
          }
        }
        return response;
      },
      async close() {
        try {
          await browser.close();
        } finally {
          await client.close();
        }
      },
    };
  } catch (err) {
    try {
      await browser.close();
    } finally {
      await client?.close();
    }
    throw err;
  }
}
