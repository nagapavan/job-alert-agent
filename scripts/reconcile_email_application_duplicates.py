#!/usr/bin/env python
"""Find (and optionally reconcile) duplicate employer rows and email-only application rows.

Two defects leave the tracker with one application spread over several rows:

* the same employer stored twice under a short brand and its longer form ("Acme" beside
  "Acme Software"), because a direct mail and a relay mail disagreed on the label;
* an application whose evidence (``applied_at``, stage, events) lives on a ``Gmail Application``
  row built from the mail snippet, beside the real requisition row that carries the JD. The
  snippet row cannot be scored, so the applied position shows an empty ATS score.

This script reports both, masked by default, and writes the safe reconciliations with ``--apply``.
It never guesses: an ambiguous pair is listed for the operator and left untouched.

    ./.venv/bin/python scripts/reconcile_email_application_duplicates.py            # dry run
    ./.venv/bin/python scripts/reconcile_email_application_duplicates.py --apply
"""

from __future__ import annotations

import argparse
import datetime
import hashlib
import os
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

os.environ.setdefault("JOB_ALERT_AGENT_NO_SCHEDULER", "1")

import backend.main as main  # noqa: E402 - attribution helpers
import backend.database as database  # noqa: E402
from backend.database import (  # noqa: E402
    ApplicationEvent,
    Company,
    EmailApplicationLink,
    Job,
    init_db,
)
from backend.title_parser import (  # noqa: E402
    _DESCRIPTOR_SUFFIX_WORDS,
    _norm_key,
    _strip_legal_suffix,
    _words,
    is_bucket_company,
)

init_db()

_TERMINAL = {"Rejected", "Withdrawn", "Not Interested"}
_PLACEHOLDER = {"open role", ""}


def _mask(name: str) -> str:
    return "C" + hashlib.sha1((name or "").lower().encode()).hexdigest()[:5]


def _word_prefix_extends(short: str, long: str) -> bool:
    """True when ``long`` is ``short`` plus descriptor words only."""
    sw = [w.lower().strip(".") for w in _words(_strip_legal_suffix(short))]
    lw = [w.lower().strip(".") for w in _words(_strip_legal_suffix(long))]
    if not sw or len(lw) <= len(sw) or lw[: len(sw)] != sw:
        return False
    return all(w in _DESCRIPTOR_SUFFIX_WORDS for w in lw[len(sw):])


def _same_apex(a: Company, b: Company) -> bool:
    if not a.domain or not b.domain:
        return False
    return main._registrable_domain(a.domain) == main._registrable_domain(b.domain)


def _is_junk_company(company: Company) -> bool:
    """Aggregators/buckets are never an employer, so they never take part in a merge."""
    return (
        is_bucket_company(company.name)
        or main._is_aggregator_company(company.name)
        or bool(company.domain) and main._is_ats_or_freemail_domain(company.domain)
    )


def _duplicate_company_pairs(db):
    companies = db.query(Company).all()
    pairs = []
    for i, a in enumerate(companies):
        for b in companies[i + 1:]:
            if _is_junk_company(a) or _is_junk_company(b):
                continue
            if _word_prefix_extends(a.name, b.name):
                short, long = a, b
            elif _word_prefix_extends(b.name, a.name):
                short, long = b, a
            else:
                continue
            # Only bridge when one side has no domain or both share an apex: two unrelated
            # companies with their own domains are not the same employer.
            if short.domain and long.domain and not _same_apex(short, long):
                continue
            pairs.append((short, long))
    return pairs


def _company_merge_plan(db):
    """Returns ``[(drop, keep)]`` for the duplicate employer pairs, keeping the richer row."""
    plan = []
    for short, long in _duplicate_company_pairs(db):
        keep = max((short, long), key=lambda c: (len(c.jobs), 1 if c.domain else 0, -c.id))
        drop = long if keep is short else short
        plan.append((drop, keep))
    return plan


def _merge_jobs(db, source: Job, target: Job) -> None:
    """Moves application evidence onto the surviving row and retires the snippet row."""
    src_rank = main._JOB_STATUS_RANK.get(source.status, 0)
    dst_rank = main._JOB_STATUS_RANK.get(target.status, 0)
    if src_rank > dst_rank:
        target.status = source.status
    if not target.applied_at and source.applied_at:
        target.applied_at = source.applied_at
    if not target.interview_scheduled_at and source.interview_scheduled_at:
        target.interview_scheduled_at = source.interview_scheduled_at
    if not target.url and source.url:
        target.url = source.url
    for event in list(source.events):
        event.job_id = target.id
    for link in db.query(EmailApplicationLink).filter(EmailApplicationLink.job_id == source.id):
        link.job_id = target.id
    source.status = "Not Interested"
    source.applied_at = None
    source.interview_scheduled_at = None
    db.add(
        ApplicationEvent(
            job_id=source.id,
            event_type="maintenance_repair",
            description=(
                "Retired: this row held the application evidence from a mail snippet. The "
                "evidence now lives on the employer's tracked application row."
            ),
        )
    )
    db.flush()


def _candidates(db, source: Job, canonical):
    source_company = canonical.get(source.company_id, source.company_id)
    return [
        j
        for j in db.query(Job).filter(Job.id != source.id).all()
        if j.status not in _TERMINAL
        and canonical.get(j.company_id, j.company_id) == source_company
    ]


def _can_merge_into(source: Job, target: Job) -> bool:
    """A snippet row may absorb another only when it is the more advanced of the two."""
    if target.source == "Gmail Application" and target.description_source == "email_snippet":
        return main._JOB_STATUS_RANK.get(source.status, 0) < main._JOB_STATUS_RANK.get(
            target.status, 0
        )
    return True


def _classify(source: Job, candidates):
    """Returns ``(verdict, target)`` where verdict is safe | review | none."""
    role = (source.title or "").strip().lower()
    if role in _PLACEHOLDER:
        live = [j for j in candidates if main._is_live_application(j)]
        if len(live) == 1:
            return ("safe", live[0]) if _can_merge_into(source, live[0]) else ("review", None)
        if len(live) > 1:
            return "review", None
        return "none", None

    wanted = main._title_tokens(source.title)
    exact = [j for j in candidates if wanted and main._title_tokens(j.title) == wanted]
    if len(exact) == 1:
        return ("safe", exact[0]) if _can_merge_into(source, exact[0]) else ("review", None)
    if len(exact) > 1:
        live = [j for j in exact if main._is_live_application(j)]
        if len(live) == 1 and _can_merge_into(source, live[0]):
            return "safe", live[0]
        return "review", None

    shared = [
        j
        for j in candidates
        if wanted and main._title_tokens(j.title) & wanted - main._GENERIC_ROLE_TOKENS
    ]
    if shared:
        return "review", None
    # A generic title ("Software Engineer") beside a live application at the same employer may or
    # may not be that application; surface it so the operator can decide, never guess.
    if any(main._is_live_application(j) for j in candidates):
        return "review", None
    return "none", None


def _label(name: str, show: bool) -> str:
    return name if show else _mask(name)


def _run(db, apply: bool, show_names: bool = False) -> int:
    print("== Duplicate employer rows ==")
    company_pairs = _duplicate_company_pairs(db)
    if not company_pairs:
        print("  none")
    for short, long in company_pairs:
        print(
            f"  {_label(short.name, show_names)} (jobs={len(short.jobs)}, domain={'yes' if short.domain else '-'})"
            f"  <->  {_label(long.name, show_names)} (jobs={len(long.jobs)}, "
            f"domain={'yes' if long.domain else '-'})"
        )
    plan = _company_merge_plan(db)
    canonical = {drop.id: keep.id for drop, keep in plan}
    if apply:
        # Re-point with bulk statements: deleting the Company ORM object would cascade to its
        # `jobs` relationship and delete the very rows we just moved (delete-orphan).
        for drop, keep in plan:
            db.query(Job).filter(Job.company_id == drop.id).update(
                {Job.company_id: keep.id}, synchronize_session=False
            )
            if not (keep.domain or "").strip() and (drop.domain or "").strip():
                keep.domain = drop.domain
        db.flush()
        for drop, _keep in plan:
            db.query(Company).filter(Company.id == drop.id).delete(synchronize_session=False)
        db.commit()
        canonical = {}
        print(f"  merged {len(plan)} employer pair(s)")

    print("\n== Email-snippet application rows ==")
    rows = (
        db.query(Job)
        .filter(
            Job.source == "Gmail Application",
            Job.description_source == "email_snippet",
            Job.status.notin_(tuple(_TERMINAL)),
        )
        .order_by(Job.id)
        .all()
    )
    safe, review, untouched = [], [], []
    for source in rows:
        verdict, target = _classify(source, _candidates(db, source, canonical))
        if verdict == "safe":
            safe.append((source, target))
        elif verdict == "review":
            review.append(source)
        else:
            untouched.append(source)

    for source, target in safe:
        print(
            f"  SAFE    job {source.id} {_label(source.company.name, show_names)} "
            f"{source.title!r} [{source.status}] -> job {target.id} {target.title!r} "
            f"[{target.status}]"
        )
    for source in review:
        near = [
            j
            for j in _candidates(db, source, canonical)
            if main._is_live_application(j)
            or main._title_tokens(j.title) & main._title_tokens(source.title)
        ][:4]
        brief = ", ".join(f"{j.id}:{j.title!r}[{j.status}]" for j in near)
        print(
            f"  REVIEW  job {source.id} {_label(source.company.name, show_names)} "
            f"{source.title!r} [{source.status}] candidates: {brief or '-'}"
        )
    print(
        f"\n  safe={len(safe)}  review={len(review)}  untouched={len(untouched)}  "
        f"(total snippet rows={len(rows)})"
    )

    if apply and safe:
        for source, target in safe:
            _merge_jobs(db, source, target)
        db.commit()
        print(f"  reconciled {len(safe)} row(s)")
    return 0


def main_cli() -> int:
    parser = argparse.ArgumentParser()
    parser.add_argument("--apply", action="store_true", help="write the reconciliations")
    parser.add_argument(
        "--show-names", action="store_true", help="print real employer names (local use only)"
    )
    args = parser.parse_args()

    db = database.SessionLocal()
    try:
        code = _run(db, args.apply, args.show_names)
    finally:
        db.close()
    if code == 0 and not args.apply:
        print("\nDry run. Re-run with --apply to write the safe reconciliations.")
    elif code == 0:
        print("\nApplied.")
    return code


if __name__ == "__main__":
    raise SystemExit(main_cli())
