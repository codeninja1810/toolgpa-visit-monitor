import fs from "node:fs/promises";
import path from "node:path";
import os from "node:os";
import { randomUUID } from "node:crypto";
import { chromium } from "playwright";

const TOOLGPA_ORIGIN = "https://toolgpa.com";
const SITEMAP_ROOT = `${TOOLGPA_ORIGIN}/sitemap.xml`;

function integer(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name] ?? String(fallback), 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

const batchCount = integer("BATCH_COUNT", 40, 1, 4000);
const batchSlot = integer("BATCH_SLOT", 0, 0, 10);
const slotsPerDay = integer("SLOTS_PER_DAY", 2, 1, 12);
const concurrency = integer("CONCURRENCY", 2, 1, 4);
const recheckDays = integer("RECHECK_DAYS", 3, 1, 365);
const maxHostLoad = integer("MAX_HOST_LOAD", 2, 1, 32);
const minFreeMemoryMb = integer("MIN_FREE_MEMORY_MB", 2048, 256, 65536);
const legacyDwellMs = integer("DWELL_MS", 30000, 5000, 120000);
const dwellMinMs = integer("DWELL_MIN_MS", legacyDwellMs, 5000, 120000);
const dwellMaxMs = integer("DWELL_MAX_MS", legacyDwellMs, 5000, 120000);
const paceMinMs = integer("PACE_MIN_MS", 0, 0, 60000);
const paceMaxMs = integer("PACE_MAX_MS", 0, 0, 60000);
const timeoutMs = integer("NAVIGATION_TIMEOUT_MS", 20000, 5000, 60000);
const checkTimeoutMs = integer("CHECK_TIMEOUT_MS", 180000, 60000, 600000);
const utmSource = process.env.UTM_SOURCE?.trim() || "toolgpa";
if (dwellMaxMs < dwellMinMs) throw new Error("DWELL_MAX_MS must be at least DWELL_MIN_MS");
if (paceMaxMs < paceMinMs) throw new Error("PACE_MAX_MS must be at least PACE_MIN_MS");

function randomInteger(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function isToolgpaAttribution(value) {
  return value === utmSource || /^toolgpa(?:\.com)?$/i.test(value ?? "");
}

async function fetchText(url) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`Sitemap returned ${response.status}: ${url}`);
  return response.text();
}

async function discoverToolPages() {
  const pages = new Set();
  const pending = [SITEMAP_ROOT];
  const seenSitemaps = new Set(pending);

  while (pending.length > 0) {
    const batch = pending.splice(0, 12);
    const documents = await Promise.allSettled(batch.map(fetchText));
    for (let index = 0; index < documents.length; index += 1) {
      const document = documents[index];
      if (document.status === "rejected") {
        console.warn(JSON.stringify({
          status: "sitemap_unavailable",
          url: batch[index],
          error: document.reason instanceof Error ? document.reason.message : String(document.reason),
        }));
        continue;
      }
      for (const match of document.value.matchAll(/<loc>([^<]+)<\/loc>/g)) {
        const normalized = match[1].replace("http://localhost:3000", TOOLGPA_ORIGIN);
        const url = new URL(normalized);
        if (url.origin !== TOOLGPA_ORIGIN) continue;
        if (/^\/tools\/[^/]+\/?$/.test(url.pathname)) {
          pages.add(`${TOOLGPA_ORIGIN}${url.pathname.replace(/\/$/, "")}`);
        } else if (url.pathname.endsWith(".xml") && !seenSitemaps.has(url.href)) {
          if (seenSitemaps.size >= 100) throw new Error("Sitemap index exceeded the 100-file safety limit");
          seenSitemaps.add(url.href);
          pending.push(url.href);
        }
      }
    }
  }
  return [...pages].sort();
}

function selectDailyBatch(pages, state) {
  const dayNumber = Math.floor(Date.now() / 86_400_000);
  const today = new Date().toISOString().slice(0, 10);
  const attemptedToday = Object.values(state)
    .filter((checkedAt) => checkedAt?.startsWith(today)).length;
  const remainingToday = Math.max(0, batchCount - attemptedToday);
  const dailyCapacity = batchCount * slotsPerDay;
  const start = (dayNumber * dailyCapacity + batchSlot * batchCount) % pages.length;
  const cutoffDay = new Date(Date.now() - recheckDays * 86_400_000)
    .toISOString().slice(0, 10);
  const selected = [];
  for (let index = 0; index < pages.length && selected.length < remainingToday; index += 1) {
    const page = pages[(start + index) % pages.length];
    if (!state[page] || state[page].slice(0, 10) <= cutoffDay) selected.push(page);
  }
  return { selected, attemptedToday, remainingToday };
}

const statePath = path.resolve("artifacts/state.json");
const runStatusPath = path.resolve("artifacts/run-status.json");
let state = {};
let stateWrite = Promise.resolve();
let statusWrite = Promise.resolve();

async function loadState() {
  try {
    state = JSON.parse(await fs.readFile(statePath, "utf8"));
  } catch (error) {
    if (error?.code !== "ENOENT") throw error;
  }
}

function markAttempted(listingUrl, checkedAt) {
  state[listingUrl] = checkedAt;
  stateWrite = stateWrite.then(async () => {
    await fs.mkdir("artifacts", { recursive: true });
    const temporary = `${statePath}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(state, null, 2)}\n`);
    await fs.rename(temporary, statePath);
  });
  return stateWrite;
}

async function appendResult(result) {
  await fs.mkdir("artifacts", { recursive: true });
  await fs.appendFile("artifacts/outbound-results.jsonl", `${JSON.stringify(result)}\n`);
}

function writeRunStatus(status) {
  status.updatedAt = new Date().toISOString();
  statusWrite = statusWrite.then(async () => {
    await fs.mkdir("artifacts", { recursive: true });
    const temporary = `${runStatusPath}.tmp`;
    await fs.writeFile(temporary, `${JSON.stringify(status, null, 2)}\n`);
    await fs.rename(temporary, runStatusPath);
  });
  return statusWrite;
}

async function captureFailure(page, runId) {
  await fs.mkdir("artifacts/failures", { recursive: true });
  const screenshot = path.resolve(`artifacts/failures/${runId}.png`);
  await page?.screenshot({ path: screenshot, fullPage: true }).catch(() => {});
  return screenshot;
}

const domainLocks = new Map();

async function acquireDomain(hostname) {
  while (domainLocks.has(hostname)) await domainLocks.get(hostname);
  let release;
  const lock = new Promise((resolve) => { release = resolve; });
  domainLocks.set(hostname, lock);
  return () => {
    domainLocks.delete(hostname);
    release();
  };
}

async function waitForCapacity() {
  while (os.loadavg()[0] > maxHostLoad || os.freemem() / 1024 / 1024 < minFreeMemoryMb) {
    console.log(JSON.stringify({
      status: "paused_for_capacity",
      load1m: os.loadavg()[0],
      freeMemoryMb: Math.round(os.freemem() / 1024 / 1024),
    }));
    await new Promise((resolve) => setTimeout(resolve, 60_000));
  }
}

function isExternalPage(page) {
  try {
    return !page.isClosed()
      && page.url() !== "about:blank"
      && new URL(page.url()).origin !== TOOLGPA_ORIGIN;
  } catch {
    return false;
  }
}

async function clickAndCaptureDestination(context, listing, control) {
  const popupPromise = context.waitForEvent("page", { timeout: 5000 }).catch(() => null);
  await control.click({ noWaitAfter: true });
  const popup = await popupPromise;
  if (popup) return popup;
  await listing.waitForTimeout(750);
  return context.pages().find(isExternalPage) ?? listing;
}

async function inspectVisitGate(listing, result) {
  const declineOffer = listing.getByRole("button", {
    name: /no thanks|figure it out myself|continue without/i,
  }).first();
  if (await declineOffer.isVisible().catch(() => false)) {
    result.visitGate = {
      detected: true,
      mode: "declined_information_offer",
      fields: [],
    };
    return declineOffer;
  }

  const gate = listing.locator('[role="dialog"]:visible, dialog[open]').first();
  if (!await gate.isVisible().catch(() => false)) return null;

  const text = (await gate.innerText().catch(() => "")).trim().slice(0, 2000);
  if (!/(visit|continue|proceed|email|information|details|consent)/i.test(text)) return null;

  const fields = await gate.locator("input, select, textarea").evaluateAll((elements) => (
    elements
      .filter((element) => element.getAttribute("type") !== "hidden")
      .map((element) => ({
        tag: element.tagName.toLowerCase(),
        type: element.getAttribute("type") || null,
        name: element.getAttribute("name") || null,
        label: element.getAttribute("aria-label") || element.getAttribute("placeholder") || null,
        required: element.hasAttribute("required"),
      }))
  ));

  result.visitGate = { detected: true, text, fields };
  const requestsInformation = fields.some((field) => (
    field.required
    || /^(email|tel|text|number|date)$/i.test(field.type ?? "")
    || /(name|email|phone|company|role|information|details|consent)/i.test(`${field.name ?? ""} ${field.label ?? ""}`)
  ));
  if (requestsInformation || fields.length > 0) {
    throw new Error("ToolGPA Visit gate requires user information or consent");
  }

  const continueControl = gate.getByRole("button", { name: /continue|visit|proceed|open/i }).first()
    .or(gate.getByRole("link", { name: /continue|visit|proceed|open/i }).first());
  if (!await continueControl.isVisible().catch(() => false)) {
    throw new Error("ToolGPA Visit gate has no usable continue control");
  }
  return continueControl;
}

async function verifyOne(browser, listingUrl) {
  const runId = randomUUID();
  const result = {
    runId,
    listingUrl,
    startedAt: new Date().toISOString(),
    ok: false,
    dwellMs: randomInteger(dwellMinMs, dwellMaxMs),
  };
  const context = await browser.newContext();
  let watchdogExpired = false;
  const watchdog = setTimeout(() => {
    watchdogExpired = true;
    context.close().catch(() => {});
  }, checkTimeoutMs);
  const listing = await context.newPage();
  listing.setDefaultTimeout(timeoutMs);
  let destination = listing;
  let releaseDomain = null;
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
    result.originalUtmSource = outbound.searchParams.get("utm_source");
    result.utmWasPresent = isToolgpaAttribution(result.originalUtmSource);
    if (!result.utmWasPresent) outbound.searchParams.set("utm_source", utmSource);
    result.clickedUrl = outbound.href;
    await visit.evaluate((element, href) => { element.href = href; }, outbound.href);
    releaseDomain = await acquireDomain(outbound.hostname);

    destination = await clickAndCaptureDestination(context, listing, visit);
    if (!isExternalPage(destination)) {
      const continueControl = await inspectVisitGate(listing, result);
      if (continueControl) {
        destination = await clickAndCaptureDestination(context, listing, continueControl);
      }
    }
    await destination.waitForLoadState("domcontentloaded", { timeout: timeoutMs });
    await destination.waitForTimeout(1500);

    result.finalUrl = destination.url();
    result.redirectChain = documentRequests;
    if (new URL(result.finalUrl).origin === TOOLGPA_ORIGIN) {
      throw new Error("Visit click did not leave the ToolGPA listing");
    }
    result.utmCarried = documentRequests.some((requestUrl) => {
      try {
        const request = new URL(requestUrl);
        return request.origin !== TOOLGPA_ORIGIN
          && isToolgpaAttribution(request.searchParams.get("utm_source"));
      } catch {
        return false;
      }
    });
    if (!result.utmCarried) throw new Error("ToolGPA UTM attribution was not carried to the destination");
    result.title = await destination.title();
    result.bodyCharacters = await destination.locator("body").innerText().then((text) => text.trim().length);
    if (result.bodyCharacters < 100) throw new Error("Destination rendered too little visible content");

    const visibleText = (await destination.locator("body").innerText()).slice(0, 5000);
    const errorTitle = /^\s*(404|403|not found|access denied|error)\b/i.test(result.title);
    const parkedPage = /\b(domain (?:is )?for sale|buy this domain|parked domain)\b/i.test(visibleText);
    result.suspiciousContent = errorTitle || parkedPage;
    if (result.suspiciousContent) throw new Error("Destination appears to show an error or parked page");

    const firstPause = Math.floor(result.dwellMs * (0.4 + Math.random() * 0.2));
    await destination.evaluate(() => window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }));
    await destination.waitForTimeout(firstPause);
    await destination.evaluate(() => window.scrollTo({ top: 0, behavior: "smooth" }));
    await destination.waitForTimeout(result.dwellMs - firstPause);
    result.ok = true;
  } catch (error) {
    result.error = watchdogExpired
      ? `Check exceeded the ${checkTimeoutMs}ms safety limit`
      : (error instanceof Error ? error.message : String(error));
    result.screenshot = await captureFailure(destination, runId);
  } finally {
    clearTimeout(watchdog);
    result.finishedAt = new Date().toISOString();
    await appendResult(result);
    await markAttempted(listingUrl, result.finishedAt);
    releaseDomain?.();
    await Promise.race([
      context.close().catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, 5000)),
    ]);
  }
  return result;
}

const pages = await discoverToolPages();
if (pages.length === 0) throw new Error("No ToolGPA tool pages were discovered");
await loadState();
const { selected, attemptedToday, remainingToday } = selectDailyBatch(pages, state);
const browser = await chromium.launch({ headless: true });
const runStatus = {
  runId: randomUUID(),
  state: "running",
  startedAt: new Date().toISOString(),
  discovered: pages.length,
  dailyTarget: batchCount,
  attemptedBeforeRun: attemptedToday,
  selected: selected.length,
  processed: 0,
  passed: 0,
  failed: 0,
  concurrency,
  dwellMinMs,
  dwellMaxMs,
  paceMinMs,
  paceMaxMs,
  checkTimeoutMs,
};
await writeRunStatus(runStatus);

console.log(JSON.stringify({
  discovered: pages.length,
  attemptedToday,
  remainingToday,
  selected: selected.length,
  batchSlot,
  dwellMinMs,
  dwellMaxMs,
  paceMinMs,
  paceMaxMs,
  checkTimeoutMs,
  concurrency,
}));
try {
  let nextIndex = 0;
  async function worker() {
    while (nextIndex < selected.length) {
      const listingUrl = selected[nextIndex++];
      const paceMs = randomInteger(paceMinMs, paceMaxMs);
      if (paceMs > 0) await new Promise((resolve) => setTimeout(resolve, paceMs));
      await waitForCapacity();
      const result = await verifyOne(browser, listingUrl);
      runStatus.processed += 1;
      runStatus[result.ok ? "passed" : "failed"] += 1;
      runStatus.lastResult = {
        listingUrl: result.listingUrl,
        ok: result.ok,
        finishedAt: result.finishedAt,
        error: result.error ?? null,
      };
      await writeRunStatus(runStatus);
      console.log(JSON.stringify(result));
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, selected.length) }, worker));
  runStatus.state = "completed";
} catch (error) {
  runStatus.state = "failed";
  runStatus.error = error instanceof Error ? error.message : String(error);
  throw error;
} finally {
  runStatus.finishedAt = new Date().toISOString();
  await writeRunStatus(runStatus);
  await stateWrite;
  await statusWrite;
  await browser.close();
}
