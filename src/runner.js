import fs from "node:fs/promises";
import path from "node:path";
import { chromium } from "playwright";

const blockedFragments = [
  "doubleclick", "googlesyndication", "googleadservices", "adservice",
  "affiliate", "checkout", "purchase", "subscribe", "payment",
];

function assertSafeSelector(selector) {
  const lower = selector.toLowerCase();
  if (blockedFragments.some((part) => lower.includes(part))) {
    throw new Error(`Unsafe click selector rejected: ${selector}`);
  }
}

function safeUrl(config, pathname) {
  const url = new URL(pathname || "/", config.target);
  if (!config.allowedHosts.has(url.host.toLowerCase())) {
    throw new Error(`Journey attempted a non-allowlisted host: ${url.host}`);
  }
  if (config.utmSource) url.searchParams.set("utm_source", config.utmSource);
  return url;
}

async function appendResult(result) {
  await fs.mkdir("artifacts", { recursive: true });
  await fs.appendFile("artifacts/results.jsonl", `${JSON.stringify(result)}\n`);
}

export async function createRunner(config) {
  const browser = await chromium.launch({ headless: true });

  return {
    async run(journey, runId) {
      const startedAt = new Date().toISOString();
      const context = await browser.newContext();
      const page = await context.newPage();
      page.setDefaultTimeout(config.timeoutMs);

      await page.route("**/*", async (route) => {
        const requestUrl = new URL(route.request().url());
        if (!["http:", "https:", "data:", "blob:"].includes(requestUrl.protocol)) {
          return route.abort("blockedbyclient");
        }
        if (["http:", "https:"].includes(requestUrl.protocol)) {
          const isDocument = route.request().resourceType() === "document";
          if (isDocument && !config.allowedHosts.has(requestUrl.host.toLowerCase())) {
            return route.abort("blockedbyclient");
          }
        }
        return route.continue();
      });

      const result = { runId, journey: journey.name, startedAt, ok: false };
      try {
        assertSafeSelector(journey.click);
        await page.goto(safeUrl(config, journey.path).href, { waitUntil: "domcontentloaded" });

        const target = page.locator(journey.click).first();
        await target.waitFor({ state: "visible" });
        const href = await target.getAttribute("href");
        if (href) safeUrl(config, href);
        await target.click();

        if (journey.expect?.urlContains) {
          await page.waitForURL((url) => url.href.includes(journey.expect.urlContains));
        }
        if (journey.expect?.visible) {
          await page.locator(journey.expect.visible).first().waitFor({ state: "visible" });
        }
        result.ok = true;
      } catch (error) {
        result.error = error instanceof Error ? error.message : String(error);
        await fs.mkdir("artifacts/failures", { recursive: true });
        const shot = path.resolve(`artifacts/failures/${runId}.png`);
        await page.screenshot({ path: shot, fullPage: true }).catch(() => {});
        result.screenshot = shot;
      } finally {
        result.finishedAt = new Date().toISOString();
        await appendResult(result);
        await context.close();
      }
      return result;
    },
    async close() {
      await browser.close();
    },
  };
}
