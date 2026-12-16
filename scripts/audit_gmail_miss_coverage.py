#!/usr/bin/env python
"""Measure where status mail is lost: fetch, classification, or attribution (read-only).

The sync only fetches mail that matches a narrow Gmail query (known ATS senders or subject cue
terms), classifies on the short snippet, and can drop a status mail when the employer cannot be
resolved. A mail that disappears therefore has three different shapes, and adding vocabulary for
one does nothing for the other two.

This audit runs a deliberately broad Gmail search and diffs it against the narrow status query:

  FETCH-MISS   broad match, not in the narrow query  -> never listed by the sync
  SNIPPET-MISS fetched, snippet reads general, body reads status -> classification blind spot
  GENERAL      general on both snippet and body      -> not a status mail
  DROPPED      in the narrow query but never processed -> fetched and discarded

Output is masked: subject words outside a recruiting vocabulary become ``<x>``. Pass
``--show-subjects`` only for local inspection; never paste that output into a hosted model.

    ./.venv/bin/python scripts/audit_gmail_miss_coverage.py
    ./.venv/bin/python scripts/audit_gmail_miss_coverage.py --days 14 --inspect-limit 80
"""

from __future__ import annotations

import argparse
import os
import re
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

os.environ.setdefault("JOB_ALERT_AGENT_NO_SCHEDULER", "1")

import backend.database as database  # noqa: E402
from backend.config import get_gmail_settings  # noqa: E402
from backend.database import ProcessedEmail, init_db  # noqa: E402
from backend.email_classifier import classify_email  # noqa: E402
from backend.gmail_client import (  # noqa: E402
    STATUS_EVENT_TYPES,
    _active_employer_domains,
    _active_employer_names,
    _window_clause,
    build_service,
    build_status_query,
    fetch_message_body,
    fetch_message_metadata,
    list_message_ids,
)

init_db()

# Broad recruiting net. Gmail searches the body for bare terms (no ``subject:`` prefix), which is
# exactly the shape the narrow query cannot see.
_BROAD_TERMS = (
    'interview OR screening OR "technical round" OR "next round" OR recruiter '
    'OR "hiring team" OR application OR assessment OR "next steps" OR availability OR offer '
    'OR "phone screen" OR "panel"'
)

_KEEP = {
    "interview", "interviews", "screening", "screen", "round", "rounds", "application",
    "applications", "offer", "assessment", "recruiter", "hiring", "schedule", "scheduled",
    "availability", "next", "steps", "step", "update", "thank", "thanks", "you", "your", "for",
    "with", "at", "and", "the", "completed", "complete", "technical", "hr", "call", "confirm",
    "confirmation", "confirmed", "position", "role", "candidate", "team", "meeting", "invite",
    "invitation", "follow", "up", "action", "required", "reminder", "on", "to", "from", "new",
    "job", "opportunity", "regarding", "process", "status", "stage", "us", "our", "we", "is",
    "was", "has", "have", "been", "will", "be", "a", "an", "in", "of", "about", "re",
}


def _shape(subject: str, show: bool) -> str:
    if show:
        return subject or ""
    out = []
    for token in re.findall(r"[A-Za-z0-9'&./+-]+|[^A-Za-z0-9\s]", subject or ""):
        if not token.strip():
            continue
        if re.fullmatch(r"[^A-Za-z0-9\s]", token):
            out.append(token)
        elif token.lower() in _KEEP:
            out.append(token.lower())
        else:
            out.append("<x>")
    return " ".join(out)


def _is_status(category: str) -> bool:
    return category in STATUS_EVENT_TYPES


def _main(days: int, inspect_limit: int, show_subjects: bool, contains: str = "") -> int:
    settings = get_gmail_settings()
    if not (settings["client_id"] and settings["client_secret"] and settings["refresh_token"]):
        print("Gmail is not connected; nothing to audit.")
        return 1
    service = build_service(
        settings["client_id"], settings["client_secret"], settings["refresh_token"]
    )

    db = database.SessionLocal()
    try:
        processed = {row[0] for row in db.query(ProcessedEmail.message_id).all()}
        active_senders = _active_employer_domains(db)
        active_subjects = _active_employer_names(db)
    finally:
        db.close()

    window = _window_clause(None, days)
    narrow_query = build_status_query(
        window_days=days, extra_senders=active_senders, extra_subjects=active_subjects
    )
    if contains:
        # Targeted run: keep the narrow side to the same employer so the two lists are comparable.
        narrow_query = f"{narrow_query} {contains}"
    broad_query = f"{window} ({_BROAD_TERMS})"
    if contains:
        # Target one employer/thread without widening the noise: Gmail searches the body for a
        # bare term, so this finds the mail even when neither sender nor subject names it.
        broad_query = f"{window} ({_BROAD_TERMS}) {contains}"

    narrow = list_message_ids(service, narrow_query, max_results=100, max_pages=10)
    broad = list_message_ids(service, broad_query, max_results=100, max_pages=10)
    narrow_set = set(narrow)

    print(f"window={days}d  narrow={len(narrow)}  broad={len(broad)}")
    print(f"narrow-but-unprocessed: {len([m for m in narrow if m not in processed])}")

    broad_only = [m for m in broad if m not in narrow_set]
    print(f"broad-only (not listed by the status query): {len(broad_only)}\n")

    def _inspect(mid):
        meta = fetch_message_metadata(service, mid)
        snippet_cls = classify_email(meta["subject"], meta["snippet"], meta["sender"])
        body = fetch_message_body(service, mid, max_chars=6000)
        body_cls = classify_email(meta["subject"], body or meta["snippet"], meta["sender"])
        sender_domain = (meta["sender"].split("@")[-1].split(">")[0] or "").strip().lower()
        return {
            "id": mid,
            "domain": sender_domain,
            "subject": _shape(meta["subject"], show_subjects),
            "snippet_cat": snippet_cls["category"],
            "body_cat": body_cls["category"],
            "matched": body_cls.get("matched") or [],
            "processed": mid in processed,
        }

    buckets = {"fetch_miss": [], "snippet_miss": [], "dropped": [], "general": [], "error": []}
    for mid in broad_only[: max(0, inspect_limit)]:
        try:
            record = _inspect(mid)
        except Exception as exc:  # noqa: BLE001 - one bad message must not stop the audit
            buckets["error"].append((mid, str(exc)[:60]))
            continue
        if _is_status(record["snippet_cat"]):
            buckets["fetch_miss"].append(record)
        elif _is_status(record["body_cat"]):
            buckets["snippet_miss"].append(record)
        else:
            buckets["general"].append(record)

    # Messages the narrow query DID list but that never became events. These are the silent drops
    # (no employer resolved, cue gate failed, or the snippet read general). Inspect a bounded sample.
    narrow_unprocessed = [m for m in narrow if m not in processed]
    for mid in narrow_unprocessed[: max(0, inspect_limit)]:
        try:
            record = _inspect(mid)
        except Exception as exc:  # noqa: BLE001
            buckets["error"].append((mid, str(exc)[:60]))
            continue
        if _is_status(record["snippet_cat"]):
            buckets["dropped"].append(record)
        elif _is_status(record["body_cat"]):
            buckets["snippet_miss"].append(record)

    labels = {
        "fetch_miss": "FETCH-MISS  (status mail the narrow query never listed)",
        "snippet_miss": "SNIPPET-MISS (snippet general, body status)",
        "dropped": "DROPPED     (status snippet, listed but never processed)",
        "general": "GENERAL     (not a status mail)",
        "error": "ERROR",
    }
    for key in ("fetch_miss", "snippet_miss", "dropped", "general"):
        rows = buckets[key]
        print(f"== {labels[key]}: {len(rows)} ==")
        for r in rows[:20]:
            print(
                f"  {r['domain'] or '-':32} [{r['snippet_cat']}->{r['body_cat']}] "
                f"{r['subject']}"
            )
        if len(rows) > 20:
            print(f"  ... {len(rows) - 20} more")
        print()

    if buckets["error"]:
        print(f"== errors: {len(buckets['error'])} ==")
        for mid, err in buckets["error"][:5]:
            print(f"  {mid} {err}")

    inspected = min(len(broad_only), max(0, inspect_limit))
    inspected_dropped = min(len(narrow_unprocessed), max(0, inspect_limit))
    print(
        f"inspected broad-only {inspected}/{len(broad_only)}, "
        f"narrow-unprocessed {inspected_dropped}/{len(narrow_unprocessed)}; "
        f"fetch_miss={len(buckets['fetch_miss'])} "
        f"snippet_miss={len(buckets['snippet_miss'])} "
        f"dropped={len(buckets['dropped'])} general={len(buckets['general'])}"
    )
    return 0


def main_cli() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--days", type=int, default=30, help="window in days; default 30")
    parser.add_argument(
        "--inspect-limit", type=int, default=60, help="broad-only messages to fetch; default 60"
    )
    parser.add_argument(
        "--show-subjects", action="store_true", help="print real subjects (local use only)"
    )
    parser.add_argument(
        "--contains", default="", help="extra free-text term to target one employer/thread"
    )
    args = parser.parse_args()
    return _main(args.days, args.inspect_limit, args.show_subjects, args.contains)


if __name__ == "__main__":
    raise SystemExit(main_cli())
