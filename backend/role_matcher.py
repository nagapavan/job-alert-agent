"""Role-to-application matching.

A mail names a role in its own words: "Senior Backend Engineer (8-13 yrs)", "Software Engineering
PMTS (Apache, Kafka, Terraform) position", "Staff Engineer - Payments". The same application is
tracked under a title the job board or portal chose. String equality fails on the years suffix,
the parenthetical specialisation and seniority synonyms, so this module normalises both sides and
scores how well a mail's role identifies one application among the employer's siblings.

The scorer is deliberately conservative: a role made only of generic words ("Software Engineer")
matches many siblings weakly and is reported as ambiguous rather than guessed.
"""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Iterable, List, Optional, Tuple

# Seniority/word synonyms so "Sr. Engineer" and "Senior Engineer" compare equal.
_TOKEN_SYNONYMS = {
    "sr": "senior",
    "jr": "junior",
    "snr": "senior",
    "eng": "engineer",
    "dev": "developer",
    "swe": "engineer",
    "ml": "machine",
    "ai": "machine",
    "front": "frontend",
    "back": "backend",
    "fullstack": "stack",
    "full-stack": "stack",
    "platforms": "platform",
    "systems": "system",
    "technologies": "technology",
    "applications": "application",
}

_NOISE = {"the", "and", "for", "with", "role", "position", "opening", "job", "a", "an", "of", "in"}

# Words that describe a level or a generic family but do not identify a requisition.
GENERIC_TOKENS = {
    "engineer", "developer", "programmer", "software", "sre", "devops", "architect",
    "manager", "analyst", "scientist", "designer", "specialist", "consultant", "director",
    "lead", "senior", "staff", "principal", "junior", "associate", "intern", "head",
    "officer", "technical", "technology", "it", "member", "generalist", "ic", "machine",
}

_YEARS = re.compile(r"\(?\b\d{1,2}\s*[-–—]\s*\d{1,2}\s*(?:yrs?|years?)?\b\)?", re.I)
_REQUISITION = re.compile(r"\(?\b(\d{5,})\b\)?")
_PAREN_NOISE = re.compile(r"\((?:remote|hybrid|onsite|on-site|full[- ]time|contract|india|us|uk)\)", re.I)


def normalize_role(role: str) -> Tuple[str, Optional[str]]:
    """Returns ``(normalised_text, requisition_id)`` for a role string.

    Years ranges and a bare requisition number are removed from the text but the requisition is
    returned, because it names exactly one posting and outranks any title similarity.
    """
    text = _PAREN_NOISE.sub(" ", role or "")
    requisition = None
    req_match = _REQUISITION.search(text)
    if req_match:
        requisition = req_match.group(1)
        text = _REQUISITION.sub(" ", text)
    text = _YEARS.sub(" ", text)
    return " ".join(text.lower().split()), requisition


def role_tokens(role: str) -> set:
    text, _req = normalize_role(role)
    return {
        _TOKEN_SYNONYMS.get(token, token)
        for token in re.split(r"[^a-z0-9+#]+", text)
        if token and token not in _NOISE and not token.isdigit()
    }


def score(role: str, title: str) -> Tuple[float, str]:
    """Score how specifically ``title`` names the same role as ``role`` (0..1)."""
    wanted = role_tokens(role)
    have = role_tokens(title)
    if not wanted or not have:
        return 0.0, "none"
    if wanted == have:
        return 1.0, "exact"
    shared = wanted & have
    distinguishing = shared - GENERIC_TOKENS
    if wanted <= have or have <= wanted:
        return (0.85, "contains") if distinguishing else (0.5, "generic_contains")
    if distinguishing:
        ratio = len(distinguishing) / max(1, len(wanted - GENERIC_TOKENS))
        return round(0.55 + 0.30 * ratio, 3), "overlap"
    return 0.2, "generic"


@dataclass
class RoleMatch:
    job: Optional[object]
    score: float = 0.0
    matched_by: str = "none"
    ambiguous: bool = False
    candidates: List[object] = field(default_factory=list)


def match_role(role: str, jobs: Iterable, *, ambiguity_margin: float = 0.05) -> RoleMatch:
    """Matches one mail role against an employer's job rows.

    Requisition first (an exact identifier), then the best normalised score. Two candidates within
    ``ambiguity_margin`` of the best are an ambiguity, not a winner.
    """
    jobs = [job for job in jobs if job is not None]
    if not jobs:
        return RoleMatch(None)

    _text, requisition = normalize_role(role)
    if requisition:
        named = [j for j in jobs if (getattr(j, "requisition_id", None) or "").strip() == requisition]
        if len(named) == 1:
            return RoleMatch(named[0], 1.0, "requisition", False, named)

    scored = [(score(role, getattr(j, "title", "") or ""), j) for j in jobs]
    scored = [((value, why), j) for ((value, why), j) in scored if value > 0]
    if not scored:
        return RoleMatch(None)

    best_value = max(value for ((value, _why), _j) in scored)
    tied = [((value, why), j) for ((value, why), j) in scored if best_value - value <= ambiguity_margin]
    if len(tied) > 1 and best_value >= 0.5:
        return RoleMatch(
            None,
            round(best_value, 3),
            "ambiguous",
            True,
            [j for _pair, j in tied],
        )

    ((value, why), job) = max(scored, key=lambda pair: pair[0][0])
    return RoleMatch(job, round(value, 3), why, False, [j for _pair, j in tied])
