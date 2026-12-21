# ToolGPA Visit-Link Monitor

Checks ToolGPA's real outbound Visit links in a browser. Each check opens a ToolGPA
listing, clicks its Visit button, confirms ToolGPA UTM attribution reached the
external destination, verifies meaningful page content rendered, scrolls, waits,
and records the result. This is functional monitoring, not traffic generation or
load testing.

Tool pages are discovered recursively from ToolGPA's main sitemap index. Missing
child maps are logged and skipped, while the run continues when other valid maps
remain available.

When ToolGPA shows its evaluation/deal popup, the monitor uses the privacy-preserving
“No thanks” route and records that the gate was encountered. It never enters or
submits visitor information.

## Safety boundaries

- Only exact hosts in `ALLOWED_HOSTS` may be opened as top-level pages.
- Selectors containing advertising, affiliate, checkout, purchase, subscription,
  or payment terms are rejected.
- Do not configure Google results, advertisements, third-party sites, real payments,
  or referral impersonation.

## Setup

```bash
npm install
npx playwright install chromium
cp .env.example .env
```

Export the values from `.env` through your process manager or deployment platform,
then replace `config/journeys.example.json` with selectors for the site you own.

Run one journey while configuring:

```bash
npm run once
```

Run continuously:

```bash
npm start
```

Run a finite batch (used by cloud schedulers):

```bash
node src/index.js --count 250
```

Results are appended to `artifacts/results.jsonl`. Failed runs also receive a
screenshot under `artifacts/failures/`.

## Analytics caution

This runner deliberately adds no query-string or custom-header test markers. When
used against production, its activity may therefore appear in analytics. Prefer a
staging environment, a dedicated test account, or an authorized fixed-IP runner
that the site owner can exclude. The runner does not include stealth, referral
impersonation, or bot-detection evasion.

When `UTM_SOURCE` is configured, the runner adds that truthful attribution to each
starting URL. The supplied example uses `utm_source=toolgpa`. It does not add a
medium or campaign unless those are implemented and explicitly configured later.

## Free, laptop-independent GitHub schedule

`.github/workflows/synthetic-monitor.yml` runs two cloud-only batches of 40 unique
ToolGPA outbound Visit-link checks each day. Each check opens the listing, requires
the live Visit link to contain `utm_source=toolgpa`, clicks it, records redirects,
confirms meaningful content rendered, scrolls the destination and waits 30 seconds.
It never clicks anything on the destination website. Before enabling it:

1. Run the workflow manually with 5 links and inspect the artifact.
2. Confirm the live ToolGPA Visit links contain the expected UTM attribution.
3. Set the repository variable `ENABLE_SCHEDULE=true` only after the small
   validation succeeds. Scheduled events are skipped until that variable exists.

The workflow has a 30-minute ceiling per batch. At 80 unique links per day, the
current 7,723-tool directory completes a rotation in roughly 97 days. A 1,000-link
daily run with a 30-second dwell would require more than eight browser-hours per day
and is not compatible with the intended free runner.

## Dedicated-server deployment

`compose.yaml` runs the monitor with three browser workers and hard limits of three
CPU cores and 4 GB RAM. It schedules up to 4,000 unique listings per day, enough to
cover the current 11,863-page directory within three days with modest growth room.
It retains a persistent
three-calendar-day state file, serializes visits to the same vendor domain, and pauses when
host load or available memory crosses its safety threshold. The systemd unit and
timer in `deploy/` starts the container once daily after 00:15 UTC with a fresh
random delay of up to 90 minutes. Each worker also waits a random 2–12 seconds
between checks and observes each destination for a random 30–45 seconds.
Every check has a three-minute watchdog, while systemd restarts an abnormal run and
enforces a 23-hour ceiling so one vendor cannot block later daily schedules.
Failure screenshots are retained for 14 days, while the JSONL result log is rotated
at 100 MB. Restarts count checks already completed that UTC day, so they do not
start another full 2,700-page batch.

Always run a small manual batch first:

```bash
docker compose run --rm -e BATCH_COUNT=5 monitor
```

Review `artifacts/outbound-results.jsonl` and failure screenshots before enabling
`toolgpa-monitor.timer`.
