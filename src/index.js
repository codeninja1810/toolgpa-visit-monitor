import { randomUUID } from "node:crypto";
import { loadConfig } from "./config.js";
import { createRunner } from "./runner.js";

const config = loadConfig();
const runner = await createRunner(config);
const once = process.argv.includes("--once");
const countPosition = process.argv.indexOf("--count");
const batchCount = countPosition >= 0 ? Number.parseInt(process.argv[countPosition + 1], 10) : null;
if (batchCount !== null && (!Number.isInteger(batchCount) || batchCount < 1 || batchCount > 1000)) {
  throw new Error("--count must be an integer between 1 and 1000");
}
let index = 0;
let active = 0;
let stopped = false;

async function execute() {
  if (stopped || active >= config.maxConcurrency) return;
  active += 1;
  const journey = config.journeys[index++ % config.journeys.length];
  const result = await runner.run(journey, randomUUID()).catch((error) => ({
    ok: false,
    journey: journey.name,
    error: error instanceof Error ? error.message : String(error),
  }));
  active -= 1;
  console.log(JSON.stringify(result));
}

async function shutdown() {
  stopped = true;
  while (active > 0) await new Promise((resolve) => setTimeout(resolve, 100));
  await runner.close();
}

process.on("SIGINT", async () => { await shutdown(); process.exit(0); });
process.on("SIGTERM", async () => { await shutdown(); process.exit(0); });

if (batchCount !== null) {
  for (let completed = 0; completed < batchCount; completed += 1) {
    await execute();
  }
  await shutdown();
} else if (once) {
  await execute();
  await shutdown();
} else {
  const intervalMs = Math.floor(86_400_000 / config.dailyInteractions);
  console.log(JSON.stringify({
    status: "started",
    dailyInteractions: config.dailyInteractions,
    intervalMs,
    maxConcurrency: config.maxConcurrency,
    targetHost: config.target.host,
  }));
  await execute();
  setInterval(execute, intervalMs);
}
