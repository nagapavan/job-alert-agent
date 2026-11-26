"""Rule-scored email classifier.

Replaces the first-phrase-wins scan that made the category depend on list order: a delivery
receipt was read as an interview because "next steps" is an interview phrase, and a CI notice was
read as a rejection because its status line contains "not successful". Rules now carry a scope,
priority, weight and vetoes, and a short guard list rejects non-job mail before any rule runs.

The production entry point is :func:`classify_email`; ``playwright_app.classify_email`` delegates
to it so every caller shares one vocabulary.
"""

from typing import Any, Dict, List

from backend.email_shapes import (
    ATS_SENDER_DOMAINS,
    GUARDS,
    RULES,
    Rule,
    guard_regex_matches,
    is_calendar_relay,
)


def _normalise(sender: str, subject: str, snippet: str) -> str:
    # The sender stays in the matched text: digest vocabularies live in the display name
    # ("LinkedIn Job Alerts", "Google Alerts"), exactly as they did before.
    text = f"{sender or ''} {subject or ''} {snippet or ''}"
    text = text.replace("\u2019", "'").replace("\u2013", "-").replace("\u2014", "-")
    return " ".join(text.lower().split())


def _is_ats_sender(sender: str) -> bool:
    lowered = (sender or "").lower()
    return any(domain in lowered for domain in ATS_SENDER_DOMAINS)


def _guard_hit(sender: str, subject: str, text: str) -> str:
    """Returns the guard id that disqualifies this mail, or an empty string."""
    for guard in GUARDS:
        # Only calendar-relay mail is subject to the personal-calendar guard.
        if guard.id == "guard.personal_calendar" and not is_calendar_relay(sender):
            continue
        if guard_regex_matches(guard, subject, text):
            return guard.id
    return ""


def _hits(text: str, subject: str) -> List[Rule]:
    return [rule for rule in RULES if rule.matches(text, subject)]


def _score(rules: List[Rule]) -> tuple:
    return (max(rule.priority for rule in rules), sum(rule.weight for rule in rules))


def classify_email(subject: str, snippet: str = "", sender: str = "") -> Dict[str, Any]:
    """Classifies an email header + snippet into a pipeline category.

    Returns ``category``, ``confidence``, ``matched`` (rule ids, or the guard id), ``ats_sender``
    and, for guarded mail, ``guard``. Confidence keeps the previous scale so the ``0.6`` (mutate a
    row) and ``0.75`` (auto-create a row) gates in ``backend.main`` behave unchanged.
    """
    subject = subject or ""
    text = _normalise(sender, subject, snippet)
    lowered_subject = " ".join(subject.lower().split())
    ats_sender = _is_ats_sender(sender)

    guard = _guard_hit(sender, lowered_subject, text)
    if guard:
        return {
            "category": "general",
            "confidence": 0.0,
            "matched": [guard],
            "ats_sender": ats_sender,
            "guard": guard,
        }

    hits = _hits(text, lowered_subject)
    if not hits:
        return {"category": "general", "confidence": 0.0, "matched": [], "ats_sender": ats_sender}

    by_category: Dict[str, List[Rule]] = {}
    for rule in hits:
        by_category.setdefault(rule.category, []).append(rule)
    category = max(by_category, key=lambda name: _score(by_category[name]))
    winners = by_category[category]

    confidence = min(0.95, 0.35 + 0.30 * max(rule.weight for rule in winners)
                     + 0.10 * (len(winners) - 1))
    if ats_sender:
        confidence = min(0.98, confidence + 0.25)
    return {
        "category": category,
        "confidence": round(confidence, 2),
        "matched": [rule.id for rule in winners],
        "ats_sender": ats_sender,
    }
