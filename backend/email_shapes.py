"""One declarative vocabulary for mail shapes, shared by the query builder and the classifier.

Three things used to be maintained by hand and drifted apart: the Gmail ``subject:`` cues in
``gmail_client``, ``_STATUS_SUBJECT_CUE_RE`` in ``main``, and the phrase lists in
``playwright_app``. A shape that was classifiable but never listed (or the reverse) was silently
lost, which is how "Screen with <Employer>" and "your application was viewed" went untracked.

Everything is derived from this table:

* ``QUERY_TERMS`` — the ``subject:`` cues the status pass searches for.
* ``cue_regex()`` — the same words as one word-boundary regex (LinkedIn message gating).
* ``RULES`` / ``GUARDS`` — consumed by :mod:`backend.email_classifier`.
"""

import re
from dataclasses import dataclass

# Bump when a rule/guard changes what an existing message would classify as. ``ProcessedEmail``
# records the version that decided a message; a message decided by an older version is re-read
# once instead of staying deduped forever.
EMAIL_CLASSIFIER_VERSION = 4
from typing import Pattern, Sequence, Tuple


@dataclass(frozen=True)
class Rule:
    """A classifier rule: what the mail says, and which category that makes it."""

    id: str
    category: str
    pattern: str
    scope: str = "text"           # "text" (subject+snippet) or "subject"
    priority: int = 50            # higher wins; ties broken by weight
    weight: float = 1.0           # confidence contribution
    requires: Tuple[str, ...] = ()  # every regex must also match the same scope
    veto: Tuple[str, ...] = ()      # any regex match disables this rule
    query_terms: Tuple[str, ...] = ()  # subject: cues this rule contributes

    def matches(self, text: str, subject: str) -> bool:
        haystack = subject if self.scope == "subject" else text
        pattern = _compile(self.pattern)
        if not pattern.search(haystack):
            return False
        if any(not _compile(req).search(haystack) for req in self.requires):
            return False
        return not any(_compile(v).search(haystack) for v in self.veto)


@dataclass(frozen=True)
class Guard:
    """A non-job shape: the mail is never a status event, whatever words it contains."""

    id: str
    pattern: str
    scope: str = "subject"
    requires: Tuple[str, ...] = ()
    veto: Tuple[str, ...] = ()


_COMPILED: dict = {}


def _compile(pattern: str) -> Pattern:
    compiled = _COMPILED.get(pattern)
    if compiled is None:
        compiled = re.compile(pattern, re.I | re.S)
        _COMPILED[pattern] = compiled
    return compiled


# ATS / job-board domains: a decision mail from one of these is a strong signal and raises
# confidence. (Kept here so the table is the only place sender vocabulary lives.)
ATS_SENDER_DOMAINS = (
    "greenhouse.io", "greenhouse-mail.io", "lever.co", "ashbyhq.com", "myworkdayjobs.com",
    "workday.com", "smartrecruiters.com", "icims.com", "linkedin.com", "jobs.lever.co",
)


# ---------------------------------------------------------------------------
# Rules. Ordering inside this list is documentation only; `priority` decides.
# ---------------------------------------------------------------------------

RULES: Sequence[Rule] = (
    # --- rejection / offer: decision mail, evaluated above everything but guards -------------
    Rule(
        "rejection.phrase", "rejection",
        r"\b(?:not moving forward|other candidates|unfortunately|decided to pursue|regret to "
        r"inform|not selected|won'?t be moving forward|position has been filled|wish you all the "
        r"luck|keep your resume on file|no longer under consideration|will not be proceeding|not "
        r"be proceeding|decided to go in a different direction|move in a different direction|not "
        r"successful|unsuccessful|we regret to inform|decided not to proceed|pursue other "
        r"candidates|not a match|gone with another candidate|will not be extending an offer|no "
        r"longer being considered|wish you the best|wish you all the best|keep you in mind|"
        r"decided to move forward with other|move forward with other candidates)\b",
        priority=80, weight=1.0,
        query_terms=("regret", "not moving forward"),
    ),
    Rule(
        # The posting was withdrawn/unpublished, not a rejection of the candidate: the app maps
        # this to "Closed" when the mail says so. An application cue is required, because a bare
        # "posting removed" notice about a saved job is not an outcome.
        "rejection.closure", "rejection",
        r"\b(?:unpublished job notification|position has been closed|posting has been closed|"
        r"closed via other channel|removed the job posting|job posting (?:has|was) (?:closed|removed)|"
        r"no longer accepting applications)\b",
        priority=82, weight=0.9,
        requires=(r"your application|application for the posting|you applied|application status",),
        query_terms=("unpublished", "closed"),
    ),
    Rule(
        "offer.phrase", "offer",
        r"\b(?:offer letter|job offer|offer of employment|pleased to offer|delighted to offer|"
        r"would like to offer|we are offering|verbal offer|compensation package|offer for the "
        r"position|extend an offer)\b",
        priority=80, weight=1.0,
        query_terms=("offer",),
    ),

    # --- application received: receipts, acks, "viewed", "update on your application" --------
    Rule(
        "application.receipt", "application_received",
        r"(?:application successful|thank(?:s| you) for (?:your )?application|"
        r"thank(?:s| you) for applying|"
        r"your application\b.{0,80}?\b(?:was|has been|is)\s+(?:received|submitted|delivered|"
        r"viewed|sent)|submit(?:ted)? your application|"
        r"we(?:'ve| have) received your application|received your application for|"
        r"application (?:received|submitted))",
        # A receipt names the employer and the role, so it clears the auto-create gate even when
        # the sender is an unknown employer domain rather than an ATS.
        priority=70, weight=1.5,
        veto=(r"application follow\s?up", r"application manager", r"application/m?l\b"),
        query_terms=("application", "your application", "thank you for your application",
                     "thanks for applying", "received your application"),
    ),

    Rule(
        "application.existing", "application_received",
        r"\byour [\w&.'-]{2,30} application\b",
        priority=65, weight=0.5,
        veto=(r"application follow\s?up",),
        query_terms=(),
    ),
    Rule(
        "application.update", "application_received",
        r"\bupdate (?:on|regarding) your (?:[\w&.'-]+ ){0,5}application\b",
        priority=65, weight=0.5,
        query_terms=(),
    ),
    Rule(
        # "Your application to <role> at <company>": a sent/acknowledged notification from a job
        # board. The role is in the middle, so the "your <word> application" form never matches.
        "application.sent_to", "application_received",
        r"\byour application (?:to|for) (?:the )?[\w&.'’/+-]+(?: [\w&.'’/+-]+){0,8} at [\w&.'’/+-]+",
        priority=64, weight=1.0,
        veto=(r"application follow\s?up", r"application (?:was )?(?:received|submitted)"),
        query_terms=("your application to",),
    ),

    # --- interview ---------------------------------------------------------------------------
    Rule(
        "interview.invite_text", "interview",
        r"\binterview(?:s|ing)?\b",
        priority=60, weight=1.0,
        veto=(r"interview (?:results|experience|feedback)", r"results have been delivered",
              r"share your feedback", r"how did we do", r"thanks? (?:you )?for interviewing",
              r"post[- ]interview", r"interview survey"),
        query_terms=("interview",),
    ),
    Rule(
        "interview.screening_round", "interview",
        r"\bscreen(?:ing)?\b",
        priority=62, weight=1.0,
        requires=(r"\b(?:technical|phone|coding|live coding|round|r1|confirm|with|scheduled)\b",),
        veto=(r"\b(?:hr|recruiter|talent|initial|intro)\s+screen(?:ing)?\b",),
        query_terms=("screen", "screen with"),
    ),
    Rule(
        "interview.scheduling", "interview",
        r"\b(?:schedule (?:a|your) (?:time|interview)|interview availability|self-?schedule|"
        r"pick a time|select a time slot|choose a time slot|technical discussion|technical round|"
        r"next round|round [0-9]|final round|panel|hiring manager (?:round|interview)|"
        r"screening (?:round )?(?:completed|done))\b",
        priority=60, weight=0.8,
        query_terms=("scheduling", "availability", "next steps", "technical round", "next round",
                     "hiring manager", "screening completed"),
    ),

    # --- screening: HR-only screens stay their own stage -------------------------------------
    Rule(
        "screening.hr", "screening",
        r"\b(?:hr|recruiter|talent|initial|intro)\s+(?:screen(?:ing)?|call)\b|"
        r"\b(?:screening call|screening round call|introductory call|initial call|"
        r"initial screening|recruiter screening)\b",
        priority=55, weight=1.0,
        query_terms=("screening",),
    ),

    # --- digests / outreach: lowest priority so a decision mail always wins -------------------
    Rule(
        "digest.alert", "job_alert",
        r"\b(?:google alerts?|job alerts?|new jobs?|open roles?|matching jobs?|"
        r"recommended for you|positions? open|careers? at|openings? at|job recommendations?|"
        r"new opportunities?|jobs matching|jobs/alert|roles? at|opportunities? at|"
        r"opportunities? with|opportunities? for|job opportunit(?:y|ies)|jd for|"
        r"job descriptions?|please find below|greetings from|hiring for|we are hiring|"
        r"positions? with|roles? with|on behalf of|new jobs posted|new job match|"
        r"match your search|jobs for you|top jobs|open positions|career opportunities|"
        r"recommended jobs|is hiring|jobs? (?:that )?match your|jobs?\b.{0,40}?\bfor you|"
        r"match your experience)\b",
        priority=20, weight=1.0,
        query_terms=("job alert", "job alerts", "new job", "new jobs", "match your search",
                     "jobs for you", "top jobs", "open positions", "career opportunities",
                     "job opportunity", "job match"),
    ),
)


# Non-job shapes. A guard drops the mail to `general` before any rule is considered.
GUARDS: Sequence[Guard] = (
    # Repo / CI notifications: "[owner/repo] PR run failed …" matched the rejection phrase
    # "not successful" in a CI status line and became a phantom rejection.
    Guard("guard.repo_notification", r"^\s*\[[^\]]+/[^\]]+\]"),
    Guard("guard.ci_status",
          r"\b(?:ci|build|pipeline|workflow|pull request|pr)\b[^.]{0,60}\b(?:failed|failure)\b"),
    # Personal calendar invites carry no recruiting anchor.
    Guard("guard.personal_calendar", r".*", scope="subject",
          veto=(r"\b(?:interview|screen(?:ing)?|panel|technical|candidate|recruit|assessment|"
                r"offer|role|engineer|developer|designer|analyst|manager|round|hiring)\b",)),
    # Candidate-side follow-ups are not employer decisions.
    Guard("guard.application_followup", r"\bapplication follow\s?up\b"),
    # Bank / utility noise that happens to contain "successful".
    Guard("guard.finance",
          r"\b(?:otp|statement|transaction|debited|credited|invoice|credit card)\b",
          veto=(r"\b(?:your application|interview|screen(?:ing)?|offer|assessment)\b",)),
)


# Gmail `subject:` cues. Quoted when the term has a space, mirroring the previous query text.
QUERY_TERMS: Tuple[str, ...] = tuple(
    dict.fromkeys(term for rule in RULES for term in rule.query_terms)
) + (
    # Kept for the alert/digest pass and for subjects that are status-shaped but have no rule of
    # their own (availability, "was viewed", "applying").
    "availability", "was viewed", "applying", "assessment", "job opportunity", "career opportunities",
    # Follow-up mail after an interview often has no decision word in the subject.
    "thank you for meeting", "meeting with us", "thank you for your time",
)


def quote_term(term: str) -> str:
    """``subject:"new jobs"`` for a phrase, ``subject:offer`` for a single word."""
    return f'subject:"{term}"' if " " in term else f"subject:{term}"


# Shapes a single phrase cannot express: "…jobs in <city> for you" is not the literal
# "jobs for you", but both terms live in the subject. Gmail ANDs terms within one clause.
COMPOUND_CUES: Tuple[str, ...] = (
    "(subject:jobs subject:for)",
    "(subject:jobs subject:match)",
    "(subject:job subject:match)",
    "(subject:openings subject:for)",
)


def cue_clause() -> str:
    """The OR-joined ``subject:`` clause used by the status query."""
    terms = " OR ".join(quote_term(term) for term in dict.fromkeys(QUERY_TERMS))
    return terms + " OR " + " OR ".join(COMPOUND_CUES)


def cue_regex() -> Pattern:
    """The same vocabulary as one word-boundary regex (LinkedIn message gating)."""
    words = sorted({term for term in QUERY_TERMS if len(term) > 2}, key=len, reverse=True)
    return re.compile(r"\b(?:" + "|".join(re.escape(w) for w in words) + r")\b", re.I)


def guard_regex_matches(guard: Guard, subject: str, text: str) -> bool:
    """True when a guard applies to this mail."""
    haystack = subject if guard.scope == "subject" else text
    if not _compile(guard.pattern).search(haystack):
        return False
    if any(not _compile(req).search(haystack) for req in guard.requires):
        return False
    return not any(_compile(v).search(haystack) for v in guard.veto)


def is_calendar_relay(sender: str) -> bool:
    return "calendar-notification" in (sender or "").lower()


