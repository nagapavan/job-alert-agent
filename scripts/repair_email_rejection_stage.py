#!/usr/bin/env python
"""Reclassify one mail-derived review card and its tracked application (dry-run by default).

Use when a decision lived in the mail body, past the Gmail snippet: the card was accepted with the
placeholder role and the wrong event type, so the application never left its previous stage. The
body-aware classifier fixes future reads; this reconciles the rows the old decision left behind.

The identifiers are arguments, never hard-coded, so no mailbox or employer data lives in the repo.

    ./.venv/bin/python scripts/repair_email_rejection_stage.py \
        --job-id 123 --card-id 45 --role "Senior Backend Engineer"
    ./.venv/bin/python scripts/repair_email_rejection_stage.py ... --apply
"""
from __future__ import annotations

import argparse
import datetime
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

os.environ.setdefault("JOB_ALERT_AGENT_NO_SCHEDULER", "1")

import backend.database as database  # noqa: E402
from backend.database import ApplicationEvent, Job, PendingEmailApplication, init_db  # noqa: E402

init_db()


def _reconcile(db, job_id: int, card_id: int, role: str, decision_date: str, apply: bool) -> int:
    job = db.get(Job, job_id)
    card = db.get(PendingEmailApplication, card_id)
    if job is None or card is None:
        print(f"Expected job {job_id} and card {card_id}; nothing to do.")
        return 1
    if (job.title or "").strip() != role.strip():
        print(f"Job {job_id} is {job.title!r}, not the expected role; refusing to touch it.")
        return 1

    when = datetime.datetime.fromisoformat(decision_date).replace(tzinfo=datetime.timezone.utc)
    print(f"job  {job.id}: {job.title!r} [{job.status}] rejected_at={job.rejected_at}")
    print(f"card {card.id}: company={card.company!r} role={card.role!r} "
          f"event={card.event_type!r} state={card.state}")
    print(f"plan: card role -> {role!r}, event -> 'rejection'")
    print(f"plan: job status -> 'Rejected', rejected_at -> {when.date()}")

    if not apply:
        return 0

    card.role = role
    card.event_type = "rejection"
    job.status = "Rejected"
    job.rejected_at = when
    db.add(
        ApplicationEvent(
            job_id=job.id,
            event_type="email_rejection",
            description=(
                "Interview-stage rejection. The decision was in the mail body, past the snippet, "
                "so the earlier pass filed it as an interview; reclassified with the body-aware "
                "classifier."
            ),
        )
    )
    db.commit()
    return 0


def main_cli() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--job-id", type=int, required=True)
    parser.add_argument("--card-id", type=int, required=True)
    parser.add_argument("--role", required=True, help="the role named in the mail body")
    parser.add_argument(
        "--date", default="2026-12-07", help="mail date (YYYY-MM-DD) that carried the decision"
    )
    parser.add_argument("--apply", action="store_true", help="write the reconciliation")
    args = parser.parse_args()

    db = database.SessionLocal()
    try:
        code = _reconcile(db, args.job_id, args.card_id, args.role, args.date, args.apply)
    finally:
        db.close()
    if code == 0 and not args.apply:
        print("\nDry run. Re-run with --apply to write the reconciliation.")
    elif code == 0:
        print("\nApplied.")
    return code


if __name__ == "__main__":
    raise SystemExit(main_cli())
