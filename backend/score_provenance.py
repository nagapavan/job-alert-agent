"""Provenance helpers for stored match scores.

A score is only comparable when it was computed from the same JD text, the same resume version
and the same scoring engine. ``score_input_hash`` captures all three so the UI can mark a stored
score stale when any of them changes.
"""

import hashlib
import re

SCORING_VERSION = "classifier_v1"

_JD_STRUCTURE_CUES = (
    "responsibilit",
    "requirement",
    "qualification",
    "what you'll do",
    "what you will do",
    "you will",
    "experience",
    "skills",
)

_EMAIL_BODY_CUES = (
    "please find",
    "let me know",
    "your application",
    "thank you for applying",
    "thanks for applying",
    "we received your",
    "screening",
    "interview",
    "time slot",
    "confirm your",
)


def _normalise(text: str) -> str:
    return re.sub(r"\s+", " ", (text or "").strip())


def score_input_hash(description: str, resume_fingerprint: str) -> str:
    """Hash the inputs that determine a score: JD text, resume version, scoring engine."""
    digest = hashlib.sha256()
    digest.update(SCORING_VERSION.encode("utf-8"))
    digest.update(b"\x00")
    digest.update((resume_fingerprint or "").encode("utf-8"))
    digest.update(b"\x00")
    digest.update(_normalise(description).encode("utf-8"))
    return digest.hexdigest()


def looks_like_real_jd(text: str) -> bool:
    """Distinguish a posting's JD from an application-status email body.

    Email-tracked rows historically stored the mail snippet as ``description``; scoring that text
    produced a number that looked comparable to a real JD score.
    """
    body = _normalise(text)
    if len(body) < 300:
        return False
    low = body.lower()
    if any(cue in low for cue in _EMAIL_BODY_CUES) and not any(
        cue in low for cue in _JD_STRUCTURE_CUES
    ):
        return False
    if any(cue in low for cue in _JD_STRUCTURE_CUES):
        return True
    return len(body) >= 800
