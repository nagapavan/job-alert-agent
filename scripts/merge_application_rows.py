#!/usr/bin/env python3
"""Merge two tracked application rows that are the same application.

A mail whose subject names no role can only be accepted as a new row, so the tracker can end up
with two rows for one application (e.g. a discovery row under the real title and a "Software
Engineer" row created from an invitation). This moves the evidence onto the row to keep and deletes
the duplicate. Dry-run by default.

Usage:
    ./.venv/bin/python scripts/merge_application_rows.py --keep 1186 --drop 1755
    ./.venv/bin/python scripts/merge_application_rows.py --keep 1186 --drop 1755 --apply
"""

import argparse
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend.database import ApplicationEvent, EmailApplicationLink, Job, init_db

# Most advanced wins when the two rows disagree.
_STATUS_RANK = {
    "Not Interested": 0, "To Apply": 1, "Shortlisted": 2, "Applied": 3, "Screening": 4,
    "Interview Scheduling": 5, "Interview": 6, "Offered": 7, "Rejected": 8, "Withdrawn": 9,
    "Closed": 10,
}


def _later_status(keep: Job, drop: Job) -> str:
    return max((keep.status or "", drop.status or ""), key=lambda s: _STATUS_RANK.get(s, 0))


def merge(session, keep_id: int, drop_id: int, force: bool = False) -> dict:
    keep = session.query(Job).filter(Job.id == keep_id).first()
    drop = session.query(Job).filter(Job.id == drop_id).first()
    if keep is None or drop is None:
        raise SystemExit("Both --keep and --drop must name existing jobs.")
    if keep.id == drop.id:
        raise SystemExit("--keep and --drop are the same row.")
    if keep.company_id != drop.company_id and not force:
        raise SystemExit("Rows belong to different companies; pass --force if that is intended.")

    events = session.query(ApplicationEvent).filter(ApplicationEvent.job_id == drop.id).all()
    links = session.query(EmailApplicationLink).filter(EmailApplicationLink.job_id == drop.id).all()
    summary = {
        "keep": {"id": keep.id, "title": keep.title, "status": keep.status},
        "drop": {"id": drop.id, "title": drop.title, "status": drop.status},
        "events_moved": len(events),
        "links_moved": len(links),
        "status": _later_status(keep, drop),
    }

    keep.status = summary["status"]
    if drop.applied_at and (keep.applied_at is None or drop.applied_at < keep.applied_at):
        keep.applied_at = drop.applied_at
    if drop.interview_scheduled_at and keep.interview_scheduled_at is None:
        keep.interview_scheduled_at = drop.interview_scheduled_at
    if not (keep.requisition_id or "").strip() and (drop.requisition_id or "").strip():
        keep.requisition_id = drop.requisition_id
        keep.requisition_source = drop.requisition_source
    for event in events:
        event.job_id = keep.id
    for link in links:
        link.job_id = keep.id
    session.delete(drop)
    return summary


def main_cli() -> int:
    parser = argparse.ArgumentParser(description="Merge two application rows (dry-run by default)")
    parser.add_argument("--keep", type=int, required=True, help="job id to keep")
    parser.add_argument("--drop", type=int, required=True, help="duplicate job id to remove")
    parser.add_argument("--apply", action="store_true", help="write the merge")
    parser.add_argument("--force", action="store_true", help="allow different companies")
    args = parser.parse_args()

    init_db()
    # init_db() rebinds SessionLocal, so it must be imported after the call.
    from backend.database import SessionLocal

    session = SessionLocal()
    try:
        summary = merge(session, args.keep, args.drop, force=args.force)
        print(
            f"keep #{summary['keep']['id']} {summary['keep']['title']!r} "
            f"({summary['keep']['status']}) <- drop #{summary['drop']['id']} "
            f"{summary['drop']['title']!r} ({summary['drop']['status']})"
        )
        print(
            f"  status -> {summary['status']}; events moved {summary['events_moved']}; "
            f"email links moved {summary['links_moved']}"
        )
        if args.apply:
            session.commit()
            print("applied.")
        else:
            session.rollback()
            print("dry-run: nothing written (pass --apply).")
    finally:
        session.close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main_cli())
