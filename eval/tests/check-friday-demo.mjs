import { createRequire } from "node:module";
import { readFile, copyFile, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import assert from "node:assert/strict";
import { fileURLToPath, pathToFileURL } from "node:url";
import { optionalJSON } from "../benchmark.mjs";
const require = createRequire(
  new URL("../../game/package.json", import.meta.url),
);
const { chromium } = require("playwright-core");
const browser = await chromium.launch({
  executablePath: process.env.CHROME_PATH,
  headless: true,
});
const root = new URL("../runs/friday-demo/", import.meta.url);
const dashboard = process.argv[2]
  ? pathToFileURL(resolve(process.argv[2]))
  : new URL("index.html", root);
const assets = new URL(".", dashboard);
const leaderboard = await optionalJSON(
  fileURLToPath(new URL("fixed/leaderboard.json", assets)),
);
const fixed =
  leaderboard ??
  JSON.parse(await readFile(new URL("fixed/results.json", assets), "utf8"));
const comparisons = await optionalJSON(
  fileURLToPath(new URL("agreement/models.json", assets)),
);
const modelIds = comparisons
  ? ["team-two-gpt-5-4-mini", "team-two-gpt-6-1-terra"]
  : [];
assert.equal(fixed.expectedPlayers, 5 + modelIds.length);
assert.deepEqual(fixed.players.map((p) => p.id).sort(), [
  "ebony",
  "joaquin",
  ...(leaderboard ? ["team-two"] : []),
  ...modelIds,
  "tog",
  "tog-clear-first",
]);
const variants = ["tog", "tog-clear-first"].map((id) =>
  fixed.players.find((p) => p.id === id),
);
assert.ok(
  variants.every(
    (p) =>
      p.verified === 100 &&
      [p.totalScore, p.pigRounds, p.pigPaid].every(Number.isInteger),
  ),
);
const signed = (n) => (n > 0 ? "+" + n : String(n));
const expectedCompare = [
  ...variants.map((p) => [
    signed(p.totalScore),
    String(p.pigRounds),
    String(p.pigPaid),
  ]),
  ["totalScore", "pigRounds", "pigPaid"].map((k) =>
    signed(variants[1][k] - variants[0][k]),
  ),
];
const copied = await mkdtemp(join(tmpdir(), "mahjong-offline-report-"));
try {
  await copyFile(dashboard, join(copied, "index.html"));
  for (const [type, width, height] of [
    ["desktop", 1400, 960],
    ["mobile", 390, 844],
  ]) {
    const context = await browser.newContext({
      viewport: { width, height },
      offline: true,
      acceptDownloads: true,
    });
    const page = await context.newPage();
    const bad = [];
    page.on("request", (r) => {
      if (/^https?:/.test(r.url())) bad.push(r.url());
    });
    await page.goto(pathToFileURL(join(copied, "index.html")).href);
    assert.equal(await page.locator("html").getAttribute("lang"), "en");
    assert.doesNotMatch(
      await page.locator("body").textContent(),
      /\p{Script=Han}/u,
    );
    assert.deepEqual(
      await page.locator("section").evaluateAll((els) => els.map((e) => e.id)),
      ["fixed", "agreement", "mixed"],
    );
    assert.equal(
      await page.locator("#fixed > small").textContent(),
      fixed.players.filter((p) => p.verified === 100).length +
        "/" +
        fixed.expectedPlayers +
        " players complete",
    );
    if (comparisons) {
      assert.equal(
        await page.locator("#agreement small").first().textContent(),
        "300/300 rounds verified",
      );
      const rows = await page.locator("#agreement tbody tr").allTextContents();
      assert.equal(rows.length, 3);
      for (const m of comparisons.models) {
        const cells = [
          m.summary.all,
          m.summary.bySource.fleet,
          m.summary.bySource.fixed,
        ];
        assert.ok(
          rows.includes(
            m.label +
              cells
                .map(
                  (c) =>
                    c.percent.toFixed(1) +
                    "% (" +
                    c.matches +
                    "/" +
                    c.total +
                    ")",
                )
                .join(""),
          ),
        );
      }
    } else
      assert.match(
        await page.locator("#agreement").textContent(),
        /0\/100 rounds verified.*Awaiting (the )?official/,
      );
    assert.match(await page.locator("#mixed small").textContent(), /0\/100/);
    const rows = await page
      .locator("#fixed table")
      .first()
      .locator("tbody tr")
      .allTextContents();
    assert.equal(rows.length, fixed.expectedPlayers);
    assert.ok(
      rows.some((s) =>
        s.includes("To-G · Normal100/100" + signed(variants[0].totalScore)),
      ),
    );
    assert.ok(
      rows.some((s) =>
        s.includes(
          "To-G · Clear First100/100" + signed(variants[1].totalScore),
        ),
      ),
    );
    const paid = fixed.players.find((p) => p.id === "team-two");
    assert.ok(
      rows.includes(
        paid
          ? paid.label +
              paid.verified +
              "/100" +
              (paid.totalScore === null ? "Pending" : signed(paid.totalScore))
          : "Team LLM harness0/100Pending",
      ),
    );
    if (leaderboard && !comparisons)
      assert.ok(
        await page
          .locator("#fixed")
          .textContent()
          .then((s) =>
            s.includes(
              leaderboard.teamCoverage.continuation +
                " additional verified rounds",
            ),
          ),
      );
    assert.deepEqual(
      await page
        .locator(".tog-compare tbody tr")
        .evaluateAll((els) =>
          els.map((e) =>
            [...e.querySelectorAll("td")].map((t) => t.textContent),
          ),
        ),
      expectedCompare,
    );
    assert.equal(await page.locator("#mixed tbody tr").count(), 4);
    assert.doesNotMatch(
      await page.locator("#mixed tbody").textContent(),
      /Clear First/,
    );
    assert.equal(
      await page
        .locator("#fixed img")
        .evaluate((el) => el.complete && el.naturalWidth > 0),
      true,
    );
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    if (type === "mobile") {
      assert.ok(
        (await page
          .locator("#fixed img")
          .evaluate((img) => (img.clientWidth / img.naturalWidth) * 20)) >= 14,
      );
      assert.equal(await page.locator(".pan-hint").isVisible(), true);
      assert.equal(
        await page.locator(".wide-plot").evaluate((el) => {
          el.scrollLeft = el.scrollWidth;
          const reached =
            el.scrollLeft > 0 &&
            el.scrollLeft + el.clientWidth >= el.scrollWidth - 1;
          el.scrollLeft = 0;
          return reached;
        }),
        true,
      );
    }
    const chart = await context.newPage();
    await chart.goto(await page.locator("#fixed img").getAttribute("src"));
    const plot = await chart.locator("svg").evaluate((svg) => {
      const bounds = svg.viewBox.baseVal;
      return {
        ...Object.fromEntries(
          [...svg.querySelectorAll("text")].map((t) => [t.textContent, true]),
        ),
        nodes: [...svg.querySelectorAll("text")].map((t) => {
          const b = t.getBBox();
          return {
            text: t.textContent,
            x: b.x,
            y: b.y,
            right: b.x + b.width,
            bottom: b.y + b.height,
          };
        }),
        width: bounds.width,
        height: bounds.height,
      };
    });
    const overlaps = (a, b) =>
      a.x < b.right && b.x < a.right && a.y < b.bottom && b.y < a.bottom;
    assert.ok(plot["Missing-suit penalty rounds"] && plot["Total net points"]);
    for (const p of [
      ...variants,
      ...(paid?.totalScore != null ? [paid] : []),
      ...fixed.players.filter((p) => modelIds.includes(p.id)),
    ]) {
      const label = plot.nodes.find((n) => n.text === p.label);
      const score = plot.nodes.find(
        (n) =>
          n.text === signed(p.totalScore) &&
          label &&
          Math.abs(n.y - label.y) < 10,
      );
      assert.ok(label && score && Math.abs(label.y - score.y) < 10);
      const pigs = plot.nodes.find(
        (n) =>
          n.text === String(p.pigRounds) &&
          n.x > score.right &&
          Math.abs(n.y - score.y) < 5,
      );
      assert.ok(pigs);
      for (const n of [label, score, pigs]) {
        assert.ok(
          n.x >= 0 &&
            n.right <= plot.width &&
            n.y >= 0 &&
            n.bottom <= plot.height,
        );
        assert.ok(
          !plot.nodes.some((other) => other !== n && overlaps(n, other)),
        );
      }
    }
    await chart.close();
    for (const id of ["mixed", "agreement", "fixed"]) {
      await page.locator('nav a[href="#' + id + '"]').click();
      assert.equal(new URL(page.url()).hash, "#" + id);
    }
    for (const [id, file, source] of [
      [
        "fixed",
        "fixed-points.svg",
        leaderboard ? "fixed/leaderboard.svg" : "fixed/totals.svg",
      ],
      [
        "agreement",
        comparisons
          ? "model-agreement.svg"
          : "qa-simple-eight-round-agreement.svg",
        comparisons ? "agreement/models.svg" : "qa/agreement/agreement.svg",
      ],
      ["mixed", "qa-l2-four-round-table.svg", "qa/mixed/totals.svg"],
    ]) {
      const section = page.locator("#" + id);
      if (id === "mixed" || (id === "agreement" && !comparisons)) {
        const details = section.locator("details");
        assert.equal(await details.evaluate((el) => el.open), false);
        assert.match(
          await details.locator("summary").textContent(),
          /Free example/,
        );
        await details.locator("summary").click();
        assert.equal(await details.evaluate((el) => el.open), true);
        assert.match(
          await details.locator("p").textContent(),
          /excluded from the official team LLM results/,
        );
        assert.equal(
          await section.locator("small").textContent(),
          "0/100 rounds verified",
        );
      }
      assert.equal(
        await section.locator("img").evaluate(async (img) => {
          await img.decode();
          return img.naturalWidth > 0;
        }),
        true,
      );
      const [download] = await Promise.all([
        page.waitForEvent("download"),
        section.locator("a[download]").click(),
      ]);
      assert.equal(download.suggestedFilename(), file);
      const svg = await readFile(await download.path());
      assert.deepEqual(svg, await readFile(new URL(source, assets)));
      assert.doesNotMatch(svg.toString("utf8"), /\p{Script=Han}/u);
    }
    assert.equal(
      await page.evaluate(
        () => document.documentElement.scrollWidth <= innerWidth,
      ),
      true,
    );
    await page.evaluate(() => scrollTo(0, 0));
    await page.screenshot({
      path: fileURLToPath(new URL("qa/report-" + type + ".png", root)),
      fullPage: true,
    });
    assert.deepEqual(bad, []);
    console.log(
      type,
      "both To-G 100-round rows, deltas, nonoverlapping SVG labels, original four-player mixed roster, all three offline downloads and QA examples verified",
    );
    await context.close();
  }
} finally {
  await browser.close();
  await rm(copied, { recursive: true, force: true });
}
