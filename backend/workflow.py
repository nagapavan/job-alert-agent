"""Application pipeline view derived from the recorded events.

The dossier shows raw timeline entries, but a status transition reads as prose
("Mail <date> from <source>: Shortlisted → Interview — '<subject>'"). This module
turns those entries back into the two statuses they moved between, so the SPA can
render a stage-by-stage workflow instead of asking the operator to parse prose.
"""

import re
from typing import Any, Dict, Iterable, List, Optional, Tuple

# Ordered happy path. Kept separate from main.JOB_STATUSES because this is the
# *visual* order; tests assert the two vocabularies agree.
PIPELINE_STAGES = [
    "To Apply",
    "Shortlisted",
    "Applied",
    "Screening",
    "Interview Scheduling",
    "Interview",
    "Offered",
]

TERMINAL_STATUSES = ["Rejected", "Closed", "Withdrawn", "Not Interested"]

ALL_STATUSES = PIPELINE_STAGES + TERMINAL_STATUSES

_STATUS_ALT = "|".join(
    re.escape(status) for status in sorted(ALL_STATUSES, key=len, reverse=True)
)

# Manual updates: "Status updated from 'Shortlisted' to 'Applied'. Note: ..."
_MANUAL_RE = re.compile(r"Status updated from '(?P<src>[^']+)' to '(?P<dst>[^']+)'")

# Email-driven updates: "Mail <date> from <source>: <src> → <dst> — '<subject>'"
_EMAIL_RE = re.compile(
    rf":\s*(?P<src>{_STATUS_ALT}|unknown)\s*→\s*(?P<dst>{_STATUS_ALT})\b"
)


def _canonical_status(value: Optional[str]) -> Optional[str]:
    if not value:
        return None
    needle = value.strip().lower()
    for status in ALL_STATUSES:
        if status.lower() == needle:
            return status
    return None


def parse_status_transition(description: Optional[str]) -> Optional[Tuple[Optional[str], str]]:
    """Return ``(from_status, to_status)`` for a transition-shaped description.

    ``from_status`` is ``None`` when the source is unknown. Anything that is not a
    status transition (a note, a scan, an interview event) returns ``None``.
    """
    if not description:
        return None

    match = _MANUAL_RE.search(description)
    if match:
        destination = _canonical_status(match.group("dst"))
        if destination:
            return _canonical_status(match.group("src")), destination

    match = _EMAIL_RE.search(description)
    if match:
        destination = _canonical_status(match.group("dst"))
        if destination:
            return _canonical_status(match.group("src")), destination

    return None


def _event_source(event_type: str) -> str:
    return "Email" if str(event_type or "").startswith("email_") else "Manual"


def _iso(value: Any) -> Optional[str]:
    return value.isoformat() if hasattr(value, "isoformat") else (value or None)


def build_workflow(job: Any, events: Iterable[Any]) -> Dict[str, Any]:
    """Build the stage view and the transition list for one job.

    ``job`` needs ``status`` and ``created_at``; each event needs ``id``,
    ``event_type``, ``description`` and ``timestamp``.
    """
    current_status = getattr(job, "status", None) or "To Apply"
    created_at = getattr(job, "created_at", None)

    transitions: List[Dict[str, Any]] = []
    for event in events:
        parsed = parse_status_transition(getattr(event, "description", None))
        if not parsed:
            continue
        source_status, destination_status = parsed
        transitions.append(
            {
                "id": getattr(event, "id", None),
                "timestamp": _iso(getattr(event, "timestamp", None)),
                "from": source_status,
                "to": destination_status,
                "event_type": getattr(event, "event_type", None),
                "source": _event_source(getattr(event, "event_type", "")),
                "description": getattr(event, "description", None) or "",
            }
        )

    # Oldest first, so "first reached" is the earliest arrival at that stage.
    transitions.sort(key=lambda row: row.get("timestamp") or "")

    first_reached: Dict[str, str] = {}
    for row in transitions:
        first_reached.setdefault(row["to"], row["timestamp"] or "")

    # The job row itself records when the application and the interview were established.
    # A mail that advanced two stages at once leaves only one transition, so these timestamps
    # are the evidence that the intermediate stage was actually reached.
    for stage, attribute in (("Applied", "applied_at"), ("Interview", "interview_scheduled_at")):
        if stage not in first_reached:
            stamp = _iso(getattr(job, attribute, None))
            if stamp:
                first_reached[stage] = stamp

    current_index = (
        PIPELINE_STAGES.index(current_status) if current_status in PIPELINE_STAGES else None
    )

    stages: List[Dict[str, Any]] = []
    for index, stage in enumerate(PIPELINE_STAGES):
        reached_at = first_reached.get(stage)
        if stage == "To Apply" and not reached_at:
            reached_at = _iso(created_at)
        if current_index is not None and index == current_index:
            state = "current"
        elif reached_at:
            state = "done"
        elif (current_index is not None and index < current_index) or current_index is None:
            # The pipeline moved past this stage without any record of it: the application
            # jumped it (e.g. one mail moved To Apply -> Interview), or the application ended
            # before reaching it. Showing "done" would claim a step that never happened, so
            # it is reported as skipped.
            state = "skipped"
        else:
            state = "upcoming"
        stages.append({"name": stage, "state": state, "reached_at": reached_at})

    transitions.reverse()  # newest first for the accordion
    return {
        "current_status": current_status,
        "is_terminal": current_status in TERMINAL_STATUSES,
        "stages": stages,
        "transitions": transitions,
    }
