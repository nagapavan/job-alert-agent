"""Re-process already-marked Gmail status mail that never became application evidence.

A status mail can be collected, marked processed, and then leave no trace: it was dropped by
the staging cue gate before the fix (2026-11-30), or the review card it landed on kept only one
message id. The job row therefore shows fewer stages than the mailbox actually evidences.

This replays the production classifier and the production attribution matcher on processed
messages that have no ``email_application_links`` row. It is evidence-only: it adds the
attribution link and a "no stage change" event, but never moves a status, stages a review card
or auto-creates a job. A mail that does not match an existing application is reported and
skipped, so old mail cannot mint phantom rows. Local only — classification runs in-process and
output never prints subjects or senders.

Dry-run by default; ``--apply`` writes the link + evidence event.

    ./.venv/bin/python scripts/backfill_email_evidence.py
    ./.venv/bin/python scripts/backfill_email_evidence.py --days 14 --apply
"""

import argparse
import datetime
import sys
import time
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend.config import get_gmail_settings  # noqa: E402
from backend.database import (  # noqa: E402
    ApplicationEvent,
    EmailApplicationLink,
    ProcessedEmail,
    init_db,
)
from backend.gmail_client import (  # noqa: E402
    STATUS_EVENT_TYPES,
    build_service,
    fetch_message_metadata,
)
from backend.main import (  # noqa: E402
    _match_job_for_email_event,
    _record_email_application_link,
    _record_email_evidence_event,
)
from backend.playwright_app import classify_email  # noqa: E402
from backend.requisition import extract_requisition_id  # noqa: E402
from backend.scraper import (  # noqa: E402
    _sender_domain,
    extract_company_and_role_from_email_header,
)

# Metadata reads cost ~20 quota units; this keeps a backfill well under the per-user limit.
_API_PAUSE_SECONDS = 0.1


def _build_event(meta: dict, classification: dict) -> dict:
    extracted = extract_company_and_role_from_email_header(
        meta["subject"], meta["snippet"], meta["sender"]
    )
    return {
        "company": extracted.get("company"),
        "domain": _sender_domain(meta["sender"]),
        "role": extracted.get("role"),
        "location": extracted.get("location"),
        "event_type": classification["category"],
        "confidence": classification["confidence"],
        "ats_sender": classification["ats_sender"],
        "subject": meta["subject"],
        "snippet": meta["snippet"],
        "sender": meta["sender"],
        "date": meta["date"],
        "message_id": meta.get("id") or "",
        "thread_id": meta.get("thread_id") or "",
    }


def main() -> int:
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--days", type=int, default=30, help="look back N days (default 30)")
    parser.add_argument("--limit", type=int, default=100, help="max messages to inspect")
    parser.add_argument("--apply", action="store_true", help="write links/events")
    args = parser.parse_args()

    init_db()
    # init_db rebinds the module-level SessionLocal, so it must be read after that call.
    from backend.database import SessionLocal

    settings = get_gmail_settings()
    if not (settings["client_id"] and settings["client_secret"] and settings["refresh_token"]):
        print("Gmail is not connected; nothing to replay.")
        return 1

    service = build_service(
        settings["client_id"], settings["client_secret"], settings["refresh_token"]
    )
    db = SessionLocal()
    cutoff = datetime.datetime.now(datetime.timezone.utc) - datetime.timedelta(days=args.days)
    try:
        candidates = (
            db.query(ProcessedEmail)
            .filter(ProcessedEmail.processed_at >= cutoff)
            .order_by(ProcessedEmail.processed_at.desc())
            .all()
        )
        unlinked = [
            row.message_id
            for row in candidates
            if not db.query(EmailApplicationLink)
            .filter(EmailApplicationLink.message_id == row.message_id)
            .first()
        ][: args.limit]

        print(
            f"mode={'APPLY' if args.apply else 'DRY-RUN'} window={args.days}d "
            f"processed={len(candidates)} unlinked={len(unlinked)}"
        )

        inspected = status_mail = matched = evidence = skipped = 0
        for message_id in unlinked:
            inspected += 1
            try:
                meta = fetch_message_metadata(service, message_id)
            except Exception as exc:  # noqa: BLE001 - one bad message must not stop the run
                skipped += 1
                print(f"  {message_id[:8]}… fetch-failed ({type(exc).__name__})")
                continue
            time.sleep(_API_PAUSE_SECONDS)

            classification = classify_email(meta["subject"], meta["snippet"], meta["sender"])
            if classification["category"] not in STATUS_EVENT_TYPES:
                continue
            status_mail += 1

            event = _build_event(meta, classification)
            if not event["company"]:
                skipped += 1
                print(f"  {message_id[:8]}… {event['event_type']} no-company")
                continue

            requisition_id, _source = extract_requisition_id(
                meta["subject"], meta["snippet"]
            )
            job, info = _match_job_for_email_event(
                db,
                event["company"],
                event["role"],
                event["domain"],
                requisition_id=requisition_id,
                thread_id=event["thread_id"],
            )
            if job is None:
                skipped += 1
                print(
                    f"  {message_id[:8]}… {event['event_type']} "
                    f"no-existing-application ({info.get('matched_by') or 'no-match'})"
                )
                continue
            matched += 1

            before_events = db.query(ApplicationEvent).filter_by(job_id=job.id).count()
            added = 0
            if args.apply:
                _record_email_evidence_event(db, event, job, event["subject"])
                _record_email_application_link(db, event, job, info, requisition_id)
                db.commit()
                after_events = db.query(ApplicationEvent).filter_by(job_id=job.id).count()
                added = after_events - before_events
            if added:
                evidence += 1
            print(
                f"  {message_id[:8]}… {event['event_type']} job={job.id} "
                f"{'evidence-added' if added else 'would-add-evidence' if not args.apply else 'no-new-evidence'}"
                f"{'' if args.apply else ' (dry-run)'}"
            )

        print(
            f"summary: inspected={inspected} status_mail={status_mail} matched={matched} "
            f"evidence_added={evidence} skipped={skipped}"
        )
        return 0
    finally:
        db.close()


if __name__ == "__main__":
    raise SystemExit(main())
