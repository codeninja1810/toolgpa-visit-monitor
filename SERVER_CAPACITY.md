# ToolGPA visit-monitor capacity

## Target workload

- Up to 3,000 unique outbound Visit-link checks per day
- 30-second destination dwell per check
- Follow redirects, verify `utm_source=toolgpa`, render, scroll, and record evidence
- Never click controls after reaching the vendor website
- Per-domain rate limiting: no concurrent checks to the same vendor domain

## Estimated workload

- Destination dwell alone: 25 browser-hours per day
- With listing loads, redirects, rendering, and evidence: plan for 30–40 browser-hours per day
- Average continuous concurrency: 2 browsers
- Recommended operating concurrency: 3–4 browsers for headroom

## Minimum server

- Linux
- 4 vCPUs
- 8 GB RAM
- 40 GB available disk
- Modern Docker support or Node.js 24 plus Playwright dependencies
- Stable outbound HTTPS access

## Preferred production setup

- One 8-vCPU / 16-GB server, or two 4-vCPU / 8-GB servers
- 3–4 total concurrent browser workers
- Central result storage and seven-day failure screenshots
- Daily and per-domain limits
- Automatic pause when error, challenge, or block rates rise

## Current status

- Code repository: `codeninja1810/toolgpa-visit-monitor`
- Recurring schedule: disabled
- Successful vendor checks: 0
- Server deployment: not started

## Contabo capacity decision

- The observed Cloud VPS 8 hosts the production ToolGPA website and is explicitly
  excluded from browser-monitor deployment, despite having sufficient capacity.
- Cloud VPS 4 provides 4 vCPUs, 8 GB RAM and 100 GB SSD, meeting the minimum with
  less browser-concurrency headroom.
- The unnamed Cloud VPS 4 is only a candidate after confirming that it has no
  existing application or operational role.
- Existing named `rcptcheck` verifier servers should remain isolated from this job.
- Preferred deployment: a separate unused VPS or a newly provisioned Cloud VPS 4+
  dedicated to the monitor.
- No account identifiers or server IP addresses are stored in this repository.
