#!/usr/bin/env python
"""Re-read already-accepted review cards and correct what the old classifier got wrong.

`EMAIL_CLASSIFIER_VERSION` makes the sync re-read processed mail, but a card already accepted by
the operator is never re-opened: a decision that was read as an interview stays an interview.
This walks accepted cards that carry a message id, re-fetches the mail, classifies it with the
current body-aware rules, and reports (or applies) the corrected event and matching application.

Dry run by default; only cards whose category and/or role changed are reported.

    ./.venv/bin/python scripts/reconcile_accepted_email_cards.py
    ./.venv/bin/python scripts/reconcile_accepted_email_cards.py --apply
"""
from __future__ import annotations

import argparse
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

os.environ.setdefault("JOB_ALERT_AGENT_NO_SCHEDULER", "1")

import backend.database as database  # noqa: E402
import backend.main as main  # noqa: E402
from backend.config import get_gmail_settings  # noqa: E402
from backend.database import Job, PendingEmailApplication, init_db  # noqa: E402
from backend.email_classifier import classify_email  # noqa: E402
from backend.gmail_client import (  # noqa: E402
    STATUS_EVENT_TYPES,
    build_service,
    fetch_message_body,
    fetch_message_metadata,
)
from backend.scraper import extract_company_and_role_from_email_header  # noqa: E402

init_db()


def _reconcile(db, service, limit: int, apply: bool) -> int:
    cards = (
        db.query(PendingEmailApplication)
        .filter(
            PendingEmailApplication.state == "accepted",
            PendingEmailApplication.message_id.isnot(None),
        )
        .order_by(PendingEmailApplication.last_seen.desc())
        .limit(limit)
        .all()
    )
    changed = 0
    for card in cards:
        mid = (card.message_id or "").strip()
        if not mid:
            continue
        try:
            meta = fetch_message_metadata(service, mid)
            body = fetch_message_body(service, mid)
        except Exception as exc:  # noqa: BLE001 - one bad message must not stop the run
            print(f"  card {card.id}: fetch failed ({str(exc)[:60]})")
            continue
        cls = classify_email(meta["subject"], body or meta["snippet"], meta["sender"])
        category = cls["category"]
        if category not in STATUS_EVENT_TYPES or category == card.event_type:
            continue

        extracted = extract_company_and_role_from_email_header(
            meta["subject"], body or meta["snippet"], meta["sender"]
        )
        ev = {
            "company": (extracted.get("company") or card.company or "").strip(),
            "domain": (card.domain or "").strip(),
            "role": (extracted.get("role") or card.role or "").strip(),
            "event_type": category,
            "confidence": cls["confidence"],
            "subject": meta["subject"],
            "snippet": meta["snippet"],
            "body": body[:4000],
            "sender": meta["sender"],
            "message_id": mid,
            "thread_id": meta.get("thread_id") or card.thread_id or "",
        }
        ev["company"] = main._resolve_company_for_event(db, ev["company"], ev)
        comp = (
            db.query(database.Company)
            .filter(database.Company.name.ilike(ev["company"]))
            .first()
        )
        job, info = (None, {"matched_by": "no_company"})
        if comp is not None:
            job, info = main._match_job_for_email_event(
                db,
                ev["company"],
                ev["role"],
                ev["domain"],
                requisition_id=main.extract_requisition_id(
                    meta["subject"], body or meta["snippet"]
                )[0],
                thread_id=ev["thread_id"],
            )
        print(
            f"  card {card.id} [{card.event_type}->{category}] "
            f"{card.company!r} {card.role!r} -> {info.get('matched_by')} "
            f"job={getattr(job, 'id', None)}"
        )
        changed += 1
        if not apply:
            continue
        card.event_type = category
        card.role = ev["role"]
        if job is not None and info.get("matched_by") in main._STRONG_MATCH_SOURCES:
            ev["target_job_id"] = job.id
            main._apply_email_events_to_db(db, [ev], [])
        db.commit()

    print(f"\ncards with a corrected decision: {changed}")
    if apply and changed:
        print("applied")
    return 0


def main_cli() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--limit", type=int, default=60, help="accepted cards to inspect")
    parser.add_argument("--apply", action="store_true", help="write the corrections")
    args = parser.parse_args()

    settings = get_gmail_settings()
    if not (settings["client_id"] and settings["client_secret"] and settings["refresh_token"]):
        print("Gmail is not connected; nothing to reconcile.")
        return 1
    service = build_service(
        settings["client_id"], settings["client_secret"], settings["refresh_token"]
    )
    db = database.SessionLocal()
    try:
        code = _reconcile(db, service, args.limit, args.apply)
    finally:
        db.close()
    if code == 0 and not args.apply:
        print("\nDry run. Re-run with --apply to write the corrections.")
    return code


if __name__ == "__main__":
    raise SystemExit(main_cli())
