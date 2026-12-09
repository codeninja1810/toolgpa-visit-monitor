import fs from "node:fs";
import path from "node:path";

function integer(name, fallback, min, max) {
  const value = Number.parseInt(process.env[name] ?? String(fallback), 10);
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new Error(`${name} must be an integer between ${min} and ${max}`);
  }
  return value;
}

export function loadConfig() {
  const target = new URL(process.env.TARGET_URL ?? "https://example.com/");
  if (!/^https?:$/.test(target.protocol)) throw new Error("TARGET_URL must use http or https");

  const allowedHosts = new Set(
    (process.env.ALLOWED_HOSTS ?? target.host)
      .split(",")
      .map((host) => host.trim().toLowerCase())
      .filter(Boolean),
  );
  if (!allowedHosts.has(target.host.toLowerCase())) {
    throw new Error("TARGET_URL host must be present in ALLOWED_HOSTS");
  }

  const journeysFile = path.resolve(process.env.JOURNEYS_FILE ?? "config/journeys.example.json");
  const journeys = JSON.parse(fs.readFileSync(journeysFile, "utf8"));
  if (!Array.isArray(journeys) || journeys.length === 0) {
    throw new Error("JOURNEYS_FILE must contain at least one journey");
  }

  return {
    target,
    allowedHosts,
    journeys,
    dailyInteractions: integer("DAILY_INTERACTIONS", 1000, 1, 10000),
    maxConcurrency: integer("MAX_CONCURRENCY", 2, 1, 5),
    timeoutMs: integer("NAVIGATION_TIMEOUT_MS", 30000, 1000, 120000),
    utmSource: process.env.UTM_SOURCE?.trim() || null,
  };
}
