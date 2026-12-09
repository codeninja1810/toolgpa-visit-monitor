import fs from "node:fs/promises";
import path from "node:path";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";

const TOOLGPA_ORIGIN = "https://toolgpa.com";
const SITEMAPS = [
  `${TOOLGPA_ORIGIN}/sitemap.xml`,
  `${TOOLGPA_ORIGIN}/sitemaps/compare/sitemap.xml`,
  `${TOOLGPA_ORIGIN}/sitemaps/sales/sitemap.xml`,
];

function integer(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name] ?? String(fallback), 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

const batchCount = integer("BATCH_COUNT", 40, 1, 100);
const batchSlot = integer("BATCH_SLOT", 0, 0, 10);
const slotsPerDay = integer("SLOTS_PER_DAY", 2, 1, 12);
const dwellMs = integer("DWELL_MS", 30000, 5000, 120000);
const timeoutMs = integer("NAVIGATION_TIMEOUT_MS", 20000, 5000, 60000);
const utmSource = process.env.UTM_SOURCE?.trim() || "toolgpa";

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Sitemap returned ${response.status}: ${url}`);
  return response.text();
}

async function discoverToolPages() {
  const xmlDocuments = await Promise.all(SITEMAPS.map(fetchText));
  const pages = new Set();
  for (const xml of xmlDocuments) {
    for (const match of xml.matchAll(/<loc>([^<]+)<\/loc>/g)) {
      const normalized = match[1].replace("http://localhost:3000", TOOLGPA_ORIGIN);
      const url = new URL(normalized);
      if (url.origin === TOOLGPA_ORIGIN && /^\/tools\/[^/]+\/?$/.test(url.pathname)) {
        pages.add(`${TOOLGPA_ORIGIN}${url.pathname.replace(/\/$/, "")}`);
      }
    }
  }
  return [...pages].sort();
}

function selectDailyBatch(pages) {
  const dayNumber = Math.floor(Date.now() / 86_400_000);
  const dailyCapacity = batchCount * slotsPerDay;
  const start = (dayNumber * dailyCapacity + batchSlot * batchCount) % pages.length;
  return Array.from({ length: Math.min(batchCount, pages.length) }, (_, index) => {
    return pages[(start + index) % pages.length];
  });
}

async function appendResult(result) {
  await fs.mkdir("artifacts", { recursive: true });
  await fs.appendFile("artifacts/outbound-results.jsonl", `${JSON.stringify(result)}\n`);
}

async function captureFailure(page, runId) {
  await fs.mkdir("artifacts/failures", { recursive: true });
  const screenshot = path.resolve(`artifacts/failures/${runId}.png`);
  await page?.screenshot({ path: screenshot, fullPage: true }).catch(() => {});
  return screenshot;
}

async function verifyOne(browser, listingUrl) {
  const runId = randomUUID();
  const result = { runId, listingUrl, startedAt: new Date().toISOString(), ok: false };
  const context = await browser.newContext();
  const listing = await context.newPage();
  listing.setDefaultTimeout(timeoutMs);
  let destination = listing;
  const documentRequests = [];

  context.on("request", (request) => {
    if (request.resourceType() === "document") documentRequests.push(request.url());
  });

  try {
    const listingResponse = await listing.goto(listingUrl, { waitUntil: "domcontentloaded" });
    if (!listingResponse || listingResponse.status() >= 400) {
      throw new Error(`Listing failed with status ${listingResponse?.status() ?? "unknown"}`);
    }

    const visit = listing.getByRole("link", { name: /^Visit\s+/i }).first();
    await visit.waitFor({ state: "visible" });
    const rawHref = await visit.getAttribute("href");
    if (!rawHref) throw new Error("Visit link has no href");

    const outbound = new URL(rawHref, listingUrl);
    result.outboundUrl = outbound.href;
    if (outbound.origin === TOOLGPA_ORIGIN) throw new Error("Visit link is not external");
    if (outbound.searchParams.get("utm_source") !== utmSource) {
      throw new Error(`Visit link is missing utm_source=${utmSource}`);
    }

    const popupPromise = context.waitForEvent("page", { timeout: 5000 }).catch(() => null);
    await visit.click();
    const popup = await popupPromise;
    if (popup) destination = popup;
    await destination.waitForLoadState("domcontentloaded", { timeout: timeoutMs });
    await destination.waitForTimeout(1500);

    result.finalUrl = destination.url();
    result.redirectChain = documentRequests;
    result.title = await destination.title();
    result.bodyCharacters = await destination.locator("body").innerText().then((text) => text.trim().length);
    if (result.bodyCharacters < 100) throw new Error("Destination rendered too little visible content");

    const visibleText = (await destination.locator("body").innerText()).slice(0, 5000);
    result.suspiciousContent = /\b(404|not found|access denied|domain for sale|parked domain)\b/i.test(visibleText);
    if (result.suspiciousContent) throw new Error("Destination appears to show an error or parked page");

    await destination.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }));
    await destination.waitForTimeout(Math.floor(dwellMs / 2));
    await destination.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
    await destination.waitForTimeout(Math.ceil(dwellMs / 2));
    result.ok = true;
  } catch (error) {
    result.error = error instanceof Error ? error.message : String(error);
    result.screenshot = await captureFailure(destination, runId);
  } finally {
    result.finishedAt = new Date().toISOString();
    await appendResult(result);
    await context.close();
  }
  return result;
}

const pages = await discoverToolPages();
if (pages.length === 0) throw new Error("No ToolGPA tool pages were discovered");
const selected = selectDailyBatch(pages);
const browser = await chromium.launch({ headless: true });

console.log(JSON.stringify({ discovered: pages.length, selected: selected.length, batchSlot, dwellMs }));
try {
  for (const listingUrl of selected) {
    const result = await verifyOne(browser, listingUrl);
    console.log(JSON.stringify(result));
  }
} finally {
  await browser.close();
}
