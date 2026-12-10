#!/usr/bin/env python3
import collections
import datetime
import hmac
import json
import os
import pathlib
import subprocess
import time
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from urllib.parse import urlparse
from zoneinfo import ZoneInfo

ARTIFACTS = pathlib.Path("/opt/toolgpa-visit-monitor/artifacts")
RESULTS = ARTIFACTS / "outbound-results.jsonl"
RUN_STATUS = ARTIFACTS / "run-status.json"
TOKEN = os.environ["TOOLGPA_DASHBOARD_TOKEN"]
TIMEZONE = ZoneInfo("Asia/Kolkata")
CACHE_SECONDS = 20
_cache = {"at": 0.0, "payload": None}


def service_state(unit):
    return subprocess.run(
        ["systemctl", "is-active", unit], capture_output=True, text=True, check=False
    ).stdout.strip()


def local_day(timestamp):
    try:
        return datetime.datetime.fromisoformat(timestamp.replace("Z", "+00:00")).astimezone(TIMEZONE).date().isoformat()
    except (AttributeError, ValueError):
        return "unknown"


def classify(row):
    if row.get("ok"):
        return "passed"
    error = row.get("error", "")
    title = (row.get("title") or "").strip().lower()
    body = row.get("bodyCharacters") or 0
    if error == "Destination appears to show an error or parked page" and body >= 100:
        actual_error_title = title.startswith(("404", "403", "not found", "access denied", "error"))
        if not actual_error_title:
            return "legacy_false_alarm"
    if "too little visible content" in error:
        return "empty_or_blocked"
    if "Visit gate requires" in error or "Visit gate has no usable" in error:
        return "visit_gate"
    if "Timeout" in error or "timeout" in error:
        return "timeout"
    if "did not leave" in error:
        return "click_did_not_leave"
    if "Listing failed" in error or "listing" in error.lower():
        return "toolgpa_listing"
    return "other"


ACTIONS = {
    "legacy_false_alarm": "No action. The detection rule was corrected after the first run.",
    "empty_or_blocked": "Open the saved screenshot and verify whether the vendor is broken, blocking automation, or rendering only after consent.",
    "visit_gate": "Review the ToolGPA-owned gate. Configure an approved QA identity before testing submission; never use invented visitor information.",
    "timeout": "Retry once. If it repeats, inspect the vendor manually and consider a longer per-site timeout.",
    "click_did_not_leave": "Check the ToolGPA Visit link and popup/redirect behavior; update the listing if it returns to ToolGPA.",
    "toolgpa_listing": "Check the ToolGPA listing page itself and repair or remove the listing.",
    "other": "Review the screenshot and redirect chain, then retry or correct the ToolGPA link.",
}


def build_payload():
    rows = []
    if RESULTS.exists():
        with RESULTS.open() as handle:
            for line in handle:
                if line.strip():
                    try:
                        rows.append(json.loads(line))
                    except json.JSONDecodeError:
                        continue

    run = {}
    if RUN_STATUS.exists():
        try:
            run = json.loads(RUN_STATUS.read_text())
        except (json.JSONDecodeError, OSError):
            pass

    days = {}
    for row in rows:
        day = local_day(row.get("startedAt"))
        bucket = days.setdefault(day, {"date": day, "checked": 0, "passed": 0, "failed": 0, "legacyFalseAlarms": 0})
        bucket["checked"] += 1
        category = classify(row)
        if category == "passed":
            bucket["passed"] += 1
        else:
            bucket["failed"] += 1
            if category == "legacy_false_alarm":
                bucket["legacyFalseAlarms"] += 1

    failures = []
    categories = collections.Counter()
    for row in reversed(rows):
        category = classify(row)
        if category == "passed":
            continue
        categories[category] += 1
        if len(failures) < 150:
            failures.append({
                "listingUrl": row.get("listingUrl"),
                "outboundUrl": row.get("outboundUrl"),
                "finalUrl": row.get("finalUrl"),
                "title": row.get("title"),
                "startedAt": row.get("startedAt"),
                "error": row.get("error", "Unknown error"),
                "category": category,
                "action": ACTIONS.get(category, ACTIONS["other"]),
                "screenshot": pathlib.Path(row.get("screenshot", "")).name or None,
            })

    today = datetime.datetime.now(TIMEZONE).date().isoformat()
    today_stats = days.get(today, {"date": today, "checked": 0, "passed": 0, "failed": 0, "legacyFalseAlarms": 0})
    today_stats["actionableFailures"] = today_stats["failed"] - today_stats["legacyFalseAlarms"]
    daily = sorted(days.values(), key=lambda item: item["date"], reverse=True)[:14]

    timer_state = service_state("toolgpa-monitor.timer") or "active"
    runner_state = service_state("toolgpa-monitor.service")
    if not runner_state:
        runner_state = "active" if run.get("state") == "running" else "inactive"

    return {
        "generatedAt": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        "timezone": "Asia/Kolkata",
        "services": {
            "timer": timer_state,
            "runner": runner_state,
        },
        "today": today_stats,
        "run": run,
        "directory": {
            "pages": run.get("discovered", 8060),
            "dailyTarget": run.get("dailyTarget", 2700),
            "cycleDays": 3,
        },
        "totalRecorded": len(rows),
        "daily": daily,
        "failureCategories": dict(categories),
        "failures": failures,
    }


def payload():
    now = time.monotonic()
    if _cache["payload"] is None or now - _cache["at"] > CACHE_SECONDS:
        _cache["payload"] = build_payload()
        _cache["at"] = now
    return _cache["payload"]


class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        if urlparse(self.path).path != "/v1/status":
            self.send_error(404)
            return
        supplied = self.headers.get("Authorization", "")
        expected = f"Bearer {TOKEN}"
        if not hmac.compare_digest(supplied, expected):
            self.send_error(401)
            return
        body = json.dumps(payload(), separators=(",", ":")).encode()
        self.send_response(200)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Cache-Control", "private, no-store")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def log_message(self, format, *args):
        return


ThreadingHTTPServer(("127.0.0.1", 8790), Handler).serve_forever()
