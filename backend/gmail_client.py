"""
Gmail API client (BYOK OAuth, opt-in, privacy-scoped).

Design principles (see plan §/docs):
- Never enumerate the mailbox: every messages.list call carries a narrow `q` and `maxResults`.
- Fetch metadata and snippets; a message classified as a job alert may also be fetched with a
  bounded body so the posting can be read (never the whole mailbox).
- Read-only scope; refresh token stored encrypted via backend.config.
- Google API libraries are imported lazily so the app and tests run without them installed.
"""
import base64
import html
from collections import deque
import json
import logging
import math
import os
import random
import re
import threading
import time
import secrets
from datetime import date, datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional

from backend.email_shapes import EMAIL_CLASSIFIER_VERSION, cue_clause, cue_regex

logger = logging.getLogger("gmail_client")

GMAIL_SCOPES = ["https://www.googleapis.com/auth/gmail.readonly"]
GMAIL_REDIRECT_URI = "http://localhost:8000/api/gmail/oauth2callback"
PAGE_SIZE = 50
MAX_PAGES = 2

# Code-owned narrow queries, split into two passes. Label scope: no labelIds are passed to
# messages().list, so Gmail searches ALL labels (Inbox, Updates, Promotions, Social, plus any
# user labels) except Spam/Trash. The narrow q keeps this privacy-scoped (no mailbox
# enumeration).
#
# The split exists because alert digests arrive 5+ times a day and used to occupy a single
# 100-message window, starving the status/outreach mail behind them.
GMAIL_STATUS_SENDERS = (
    "from:greenhouse.io OR from:lever.co OR from:ashbyhq.com "
    "OR from:myworkdayjobs.com OR from:workday.com OR from:smartrecruiters.com "
    "OR from:workable.com OR from:icims.com OR from:taleo.net "
    # Workday's own mail domain (tenant addresses are <company>@myworkday.com); the
    # myworkdayjobs.com host in a body link is not the sender.
    "OR from:myworkday.com "
    # Scheduling / assessment vendors already recognised as relays by the classifier. Their mail
    # is status mail (a screen or a round was scheduled), but it was never listed before because
    # only the employer ATS domains were queried.
    "OR from:goodtime.io OR from:modernloop.io OR from:hirevue.com OR from:sparkhire.com "
    "OR from:karat.com OR from:karat.io OR from:vidcruiter.com OR from:paradox.ai "
    "OR from:eightfold.ai OR from:phenompeople.com OR from:successfactors.com "
    # LinkedIn *message* notifications (recruiter outreach), not the alert digests.
    "OR from:hit-reply@linkedin.com OR from:inmail-hit-reply@linkedin.com "
    "OR from:messages-noreply@linkedin.com OR from:messaging-digest-noreply@linkedin.com "
    "OR from:googlealerts-noreply@google.com"
)

GMAIL_STATUS_SUBJECT_CUES = "OR " + cue_clause()

# Strong status phrases that usually live in the body, past the Gmail snippet. Searching the body
# (no ``subject:`` prefix) is what catches "we will not be moving forward" and "technical round
# scheduled" on mail whose subject is just "<Employer> Update".
GMAIL_STATUS_BODY_CUES = (
    '"not moving forward" OR "other candidates" OR "technical round" OR "next round" '
    'OR "screening round" OR "schedule your interview" OR "interview availability" '
    'OR "keep you in mind" OR "wish you all the best" OR "thank you for meeting"'
)

# Vendors that mail *about* an interview rather than about a job digest. Only for these does a
# body-borne status classification override a general snippet.
_SCHEDULING_VENDOR_DOMAINS = {
    "goodtime.io", "modernloop.io", "hirevue.com", "sparkhire.com", "karat.com", "karat.io",
    "vidcruiter.com", "paradox.ai", "eightfold.ai", "phenompeople.com", "calendly.com",
}


def _is_scheduling_vendor(domain: str) -> bool:
    d = (domain or "").strip().lower()
    return any(d == blocked or d.endswith("." + blocked) for blocked in _SCHEDULING_VENDOR_DOMAINS)



# Alert senders never appear in the status pass, so their volume cannot push status mail out
# of the window.
GMAIL_ALERT_SENDERS = (
    "from:jobalerts-noreply@linkedin.com OR from:jobs-noreply@linkedin.com "
    "OR from:googlealerts-noreply@google.com"
)
GMAIL_STATUS_EXCLUDES = (
    "-from:jobalerts-noreply@linkedin.com -from:jobs-noreply@linkedin.com "
    "-from:googlealerts-noreply@google.com"
)

# Emails that map to an application-pipeline status change.
STATUS_EVENT_TYPES = ("interview", "rejection", "application_received", "offer", "screening")

# LinkedIn alert senders carry a card-per-posting digest rather than Google Alerts text.
LINKEDIN_ALERT_SENDERS = ("jobalerts-noreply@linkedin.com", "jobs-noreply@linkedin.com")

# LinkedIn *message* notifications relay a recruiter, not an employer decision.
LINKEDIN_MESSAGE_SENDERS = (
    "hit-reply@linkedin.com",
    "inmail-hit-reply@linkedin.com",
    "messages-noreply@linkedin.com",
    "messaging-digest-noreply@linkedin.com",
)

# One digest can list 30+ postings. Cap what a single mail may contribute; the rest is left
# for the operator to triage manually rather than flooding the feed.
ALERT_DIGEST_MAX_JOBS = 5

# Gmail messages.list accepts 500 per page; the cap is ours, and is per pass.
PAGE_SIZE_MAX = 500
STATUS_WINDOW_DAYS = int(os.environ.get("GMAIL_STATUS_WINDOW_DAYS", "90"))
ALERT_WINDOW_DAYS = int(os.environ.get("GMAIL_ALERT_WINDOW_DAYS", "7"))
STATUS_MAX_MESSAGES = int(os.environ.get("GMAIL_STATUS_MAX_MESSAGES", "500"))
ALERT_MAX_MESSAGES = int(os.environ.get("GMAIL_ALERT_MAX_MESSAGES", "200"))

# Where the last successful pass left off, so a run does not re-walk the whole window.
SYNC_STATE_FILE = Path(__file__).resolve().parent.parent / "data" / "gmail_sync_state.json"

# A first run walks its whole window in slices this wide, so one pass can always finish. A slice
# that hits the message cap is halved (down to one day) instead of being abandoned.
SLICE_DAYS = int(os.environ.get("GMAIL_SLICE_DAYS", "7"))


def is_linkedin_alert_sender(sender: str) -> bool:
    """True for the LinkedIn alert-digest senders (never recruiter message notifications)."""
    lowered = (sender or "").lower()
    return any(addr in lowered for addr in LINKEDIN_ALERT_SENDERS)


def is_linkedin_message_sender(sender: str) -> bool:
    """True for the LinkedIn message-notification senders (recruiter outreach)."""
    lowered = (sender or "").lower()
    return any(addr in lowered for addr in LINKEDIN_MESSAGE_SENDERS)


def is_google_alerts_sender(sender: str) -> bool:
    """True for Google Alerts digests (the only sender whose body the Google parser reads)."""
    return "googlealerts-noreply@google.com" in (sender or "").lower()


def _window_clause(after: Optional[str], window_days: int,
                   before: Optional[str] = None) -> str:
    """``after:`` (one day of overlap) and an optional ``before:`` for a backfill slice.

    Gmail's ``after:``/``before:`` are day-granular, so the previous day is re-scanned;
    ``ProcessedEmail`` dedup makes the overlap free. ``before`` closes the slice so a 90-day
    backfill can be read a week at a time instead of in one impossible pass.
    """
    clause = f"newer_than:{max(1, window_days)}d"
    if after:
        try:
            since = datetime.strptime(str(after)[:10], "%Y-%m-%d").date() - timedelta(days=1)
            clause = f"after:{since:%Y/%m/%d}"
        except ValueError:
            logger.warning(f"Gmail watermark '{after}' is not a date; using a rolling window.")
    if before:
        try:
            until = datetime.strptime(str(before)[:10], "%Y-%m-%d").date()
            clause = f"{clause} before:{until:%Y/%m/%d}"
        except ValueError:
            logger.warning(f"Gmail slice end '{before}' is not a date; ignoring it.")
    return clause


def _extra_senders_clause(extra: Optional[List[str]] = None) -> str:
    """Extra employer domains: the env list plus the operator's saved settings.

    ``GMAIL_EXTRA_SENDERS`` stays supported for scripted installs; the UI writes the same list
    into Gmail settings so a fresh install can configure it without environment variables.
    """
    raw = os.environ.get("GMAIL_EXTRA_SENDERS", "")
    domains = [d.strip() for d in raw.split(",") if d.strip()]
    for domain in extra or []:
        domain = domain.strip()
        if domain and domain not in domains:
            domains.append(domain)
    return " ".join(f"OR from:{domain}" for domain in domains)


# A user label is the operator's own filing system; one whose name reads as jobs/applications
# catches confirmations whose sender domain is an unknown employer and whose subject wording no
# cue recognises. There is no per-company onboarding: the label already exists.
_JOB_LABEL_RE = re.compile(r"job|application|career|recruit|opportunit", re.I)
_LABEL_CACHE: Dict[str, Any] = {"at": 0.0, "labels": []}
LABEL_CACHE_SECONDS = 3600


def discover_job_labels(service) -> List[str]:
    """User labels that look like application mail, cached for an hour.

    Read-only and cheap (one ``labels.list``); a failure just means the label source is absent.
    """
    now = time.time()
    if now - float(_LABEL_CACHE.get("at") or 0.0) < LABEL_CACHE_SECONDS:
        return list(_LABEL_CACHE.get("labels") or [])
    labels: List[str] = []
    try:
        response = service.users().labels().list(userId="me").execute()
        for item in (response or {}).get("labels", []):
            name = (item.get("name") or "").strip()
            if not name or item.get("type") == "system":
                continue
            if _JOB_LABEL_RE.search(name):
                labels.append(name)
    except Exception as exc:  # noqa: BLE001 - an unavailable label list is not a sync failure
        logger.debug(f"Gmail label discovery skipped: {exc}")
        labels = []
    _LABEL_CACHE.update({"at": now, "labels": labels})
    return labels


def _labels_clause(extra: Optional[List[str]] = None) -> str:
    """Gmail labels as a source: the opt-in env list plus auto-discovered job labels.

    Labels are operator-chosen; the env list stays empty unless configured, and discovery only
    contributes names that read as job/application labels.
    """
    raw = os.environ.get("GMAIL_STATUS_LABELS", "")
    labels = [label.strip() for label in raw.split(",") if label.strip()]
    for label in extra or []:
        if label.strip() and label.strip() not in labels:
            labels.append(label.strip())
    return " OR ".join(f'label:"{label}"' if " " in label or "/" in label else f"label:{label}"
                       for label in labels)


def build_status_query(after: Optional[str] = None, window_days: int = STATUS_WINDOW_DAYS,
                       before: Optional[str] = None,
                       labels: Optional[List[str]] = None,
                       extra_senders: Optional[List[str]] = None,
                       extra_subjects: Optional[List[str]] = None) -> str:
    """Narrow query for application status mail and recruiter outreach."""
    window = _window_clause(after, window_days, before)
    subject_extra = " OR ".join(
        f'subject:"{name.replace(chr(34), "")}"' for name in (extra_subjects or []) if name.strip()
    )
    sources = (f"{GMAIL_STATUS_SENDERS} {GMAIL_STATUS_SUBJECT_CUES} "
               f"OR {GMAIL_STATUS_BODY_CUES} "
               f"{_extra_senders_clause(extra_senders)} "
               f"{('OR ' + subject_extra) if subject_extra else ''}").strip()
    label_clause = _labels_clause(labels)
    if label_clause:
        sources = f"({sources}) OR {label_clause}"
    return f"{window} ({sources}) {GMAIL_STATUS_EXCLUDES}"


def build_alert_query(after: Optional[str] = None, window_days: int = ALERT_WINDOW_DAYS,
                      before: Optional[str] = None) -> str:
    """Narrow query for alert digests only (their own window and cap)."""
    window = _window_clause(after, window_days, before)
    return f"{window} ({GMAIL_ALERT_SENDERS})"


# Kept for callers that just want "the" query; the sync itself uses both passes.
GMAIL_QUERY = build_status_query()


def load_sync_state() -> Dict[str, Any]:
    """Reads the per-pass watermarks (``{"status": {"after": "YYYY-MM-DD"}, ...}``)."""
    try:
        if SYNC_STATE_FILE.exists():
            data = json.loads(SYNC_STATE_FILE.read_text("utf-8"))
            if isinstance(data, dict):
                return data
    except Exception as exc:  # pragma: no cover - a corrupt state file is not fatal
        logger.warning(f"Could not read Gmail sync state: {exc}")
    return {}


def save_sync_state(state: Dict[str, Any]) -> None:
    """Persists the watermarks; failure only costs a re-scan, never a missed mail."""
    try:
        SYNC_STATE_FILE.parent.mkdir(parents=True, exist_ok=True)
        SYNC_STATE_FILE.write_text(json.dumps(state, indent=2), encoding="utf-8")
    except Exception as exc:  # pragma: no cover - best effort
        logger.warning(f"Could not persist Gmail sync state: {exc}")


def list_message_ids_for(service, query: str, max_messages: int) -> List[str]:
    """Lists up to ``max_messages`` ids, paging at the API maximum."""
    cap = max(1, int(max_messages))
    page = min(PAGE_SIZE_MAX, cap)
    pages = max(1, math.ceil(cap / page))
    return list_message_ids(service, query=query, max_results=page, max_pages=pages)[:cap]


def _require_google_libs():
    """Raises an actionable error if the optional Google dependencies are missing."""
    try:
        import google_auth_oauthlib  # noqa: F401
        import googleapiclient  # noqa: F401
        import google.oauth2  # noqa: F401
    except ImportError as e:
        raise RuntimeError(
            "Gmail dependencies are not installed. Run: "
            "pip install -r requirements.txt "
            "(google-auth, google-auth-oauthlib, google-api-python-client)."
        ) from e


def _flow(client_id: str, client_secret: str, redirect_uri: str):
    _require_google_libs()
    from google_auth_oauthlib.flow import Flow

    client_config = {
        "web": {
            "client_id": client_id,
            "client_secret": client_secret,
            "auth_uri": "https://accounts.google.com/o/oauth2/auth",
            "token_uri": "https://oauth2.googleapis.com/token",
            "redirect_uris": [redirect_uri],
        }
    }
    return Flow.from_client_config(client_config, scopes=GMAIL_SCOPES, redirect_uri=redirect_uri)


def build_auth_url(client_id: str, client_secret: str, redirect_uri: str = GMAIL_REDIRECT_URI,
                   state: str = "") -> Dict[str, str]:
    """
    Builds the Google consent URL for the loopback OAuth flow.

    A random ``state`` nonce is generated unless the caller supplies one; it MUST be persisted
    with the PKCE verifier and matched on the redirect, or a cross-site navigation can force-connect
    a mailbox the operator never chose. Returns ``auth_url``, ``code_verifier`` and ``state``.
    """
    nonce = (state or "").strip() or secrets.token_urlsafe(32)
    flow = _flow(client_id, client_secret, redirect_uri)
    url, _ = flow.authorization_url(
        access_type="offline", include_granted_scopes="true", prompt="consent", state=nonce
    )
    return {
        "auth_url": url,
        "code_verifier": getattr(flow, "code_verifier", "") or "",
        "state": nonce,
    }


def exchange_code_for_tokens(code: str, client_id: str, client_secret: str,
                             redirect_uri: str = GMAIL_REDIRECT_URI,
                             code_verifier: str = "") -> Dict[str, str]:
    """Exchanges the authorization code for tokens and returns the refresh token + email."""
    flow = _flow(client_id, client_secret, redirect_uri)
    fetch_kwargs: Dict[str, str] = {"code": code}
    if code_verifier:
        fetch_kwargs["code_verifier"] = code_verifier
    flow.fetch_token(**fetch_kwargs)
    creds = flow.credentials
    email = ""
    try:
        service = _service_from_credentials(creds)
        email = get_profile_email(service)
    except Exception:
        pass
    return {"refresh_token": creds.refresh_token or "", "email": email}


def _credentials(client_id: str, client_secret: str, refresh_token: str):
    from google.oauth2.credentials import Credentials
    from google.auth.transport.requests import Request

    creds = Credentials(
        token=None,
        refresh_token=refresh_token,
        client_id=client_id,
        client_secret=client_secret,
        token_uri="https://oauth2.googleapis.com/token",
        scopes=GMAIL_SCOPES,
    )
    if not creds.valid:
        creds.refresh(Request())
    return creds


def _service_from_credentials(creds):
    from googleapiclient.discovery import build

    return build("gmail", "v1", credentials=creds, cache_discovery=False)


def _is_invalid_grant(exc: Exception) -> bool:
    msg = str(exc).lower()
    return "invalid_grant" in msg or "token has been expired or revoked" in msg


def build_service(client_id: str, client_secret: str, refresh_token: str):
    """Builds an authenticated Gmail service (refreshing the access token as needed).

    On ``invalid_grant`` (expired/revoked refresh token) the dead token is cleared so the app
    stops retrying and the UI can prompt a reconnect; the client id/secret are kept.
    """
    _require_google_libs()
    try:
        return _service_from_credentials(_credentials(client_id, client_secret, refresh_token))
    except Exception as e:
        if _is_invalid_grant(e):
            try:
                from backend.config import save_gmail_settings

                # Persist *why* the connection is unusable so the UI can say
                # "Needs reconnect (expired <date>)" instead of "not connected".
                save_gmail_settings(
                    refresh_token="",
                    token_expired_at=datetime.now(timezone.utc).isoformat(),
                    last_error=(
                        "Google rejected the stored refresh token (invalid_grant). "
                        "Reconnect Gmail in Settings."
                    ),
                )
            except Exception:
                pass
            logger.warning("Gmail refresh token is expired/revoked; cleared it (reconnect required).")
            raise RuntimeError(
                "Gmail authorization expired or was revoked (invalid_grant). "
                "Reconnect Gmail in Settings. If this recurs roughly every 7 days, publish the "
                "Google OAuth consent screen to 'In production' — Testing-mode refresh tokens "
                "expire after 7 days."
            ) from e
        raise




# --- per-user quota pacing ---------------------------------------------------------------
# Gmail's per-user budget is 6,000 units/minute; a metadata get is 20, a full body 60, a list 5.
# Retrying at the wall is what produced the 20s/40s/60s ladder, so stay under a budget instead.
_UNIT_LEDGER: deque = deque()      # (monotonic timestamp, units)
_LEDGER_LOCK = threading.Lock()


def _units_per_minute() -> int:
    return int(os.environ.get("GMAIL_UNITS_PER_MINUTE", "5000"))


def _pace(units: int) -> None:
    """Blocks until spending ``units`` keeps the rolling minute inside the budget."""
    budget = _units_per_minute()
    while True:
        now = time.monotonic()
        with _LEDGER_LOCK:
            while _UNIT_LEDGER and now - _UNIT_LEDGER[0][0] >= 60:
                _UNIT_LEDGER.popleft()
            spent = sum(entry[1] for entry in _UNIT_LEDGER)
            if not _UNIT_LEDGER or spent + units <= budget:
                _UNIT_LEDGER.append((now, units))
                return
            wait = 60 - (now - _UNIT_LEDGER[0][0]) + 0.05
        time.sleep(max(0.05, min(wait, 5.0)))


def _reset_ledger() -> None:
    """Test helper: forget everything the ledger has spent."""
    with _LEDGER_LOCK:
        _UNIT_LEDGER.clear()


def _is_quota_error(exc: Exception) -> bool:
    """True for the transient per-minute quota rejection, not for a permission/quota-limit error.

    Gmail returns 403 with ``reason: rateLimitExceeded`` (or 429) when the per-user per-minute
    budget is spent; retrying after a pause succeeds. ``dailyLimitExceeded`` is a real ceiling and
    is left to fail.
    """
    text = str(exc).lower()
    if "dailylimitexceeded" in text or "quotaexceeded" in text and "per user" not in text:
        return False
    return any(marker in text for marker in ("ratelimitexceeded", "userratelimitexceeded",
                                              "429", "too many requests"))

def _execute_api(request, retries: int = 3, units: int = 20):
    """Executes a Google API request, retrying the transient per-minute quota rejection.

    One run can spend the per-user budget (6,000 units/minute; a metadata ``get`` is 20). Without
    this, the first 403 aborted the whole pass; the library's own retry path never engages because
    ``execute()`` defaults to ``num_retries=0``.
    """
    backoff = float(os.environ.get("GMAIL_QUOTA_BACKOFF_SECONDS", "20"))
    for attempt in range(retries + 1):
        _pace(units)
        try:
            return request.execute()
        except Exception as exc:  # noqa: BLE001 - re-raised unless it is the quota rejection
            if attempt >= retries or not _is_quota_error(exc):
                raise
            delay = backoff * (2 ** attempt) + random.uniform(0, 1)
            logger.warning(f"Gmail quota rejection; retrying in {delay:.1f}s "
                           f"(attempt {attempt + 1}/{retries}).")
            time.sleep(delay)

def get_profile_email(service) -> str:
    profile = _execute_api(service.users().getProfile(userId="me"), units=1)
    return profile.get("emailAddress", "")


def list_message_ids(service, query: str = GMAIL_QUERY, max_results: int = PAGE_SIZE,
                     max_pages: int = MAX_PAGES) -> List[str]:
    """Lists message ids for the narrow query only, bounded by pages."""
    ids: List[str] = []
    token: Optional[str] = None
    for _ in range(max(1, max_pages)):
        resp = _execute_api(service.users().messages().list(
            userId="me", q=query, maxResults=max_results, pageToken=token,
            fields="messages/id,nextPageToken",
        ), units=5)
        ids.extend(m.get("id") for m in (resp.get("messages") or []) if m.get("id"))
        token = resp.get("nextPageToken")
        if not token:
            break
    return ids


def fetch_message_metadata(service, message_id: str) -> Dict[str, str]:
    """Fetches only headers + snippet (metadata format) for a message."""
    msg = _execute_api(service.users().messages().get(
        userId="me", id=message_id, format="metadata",
        metadataHeaders=["From", "Subject", "Date"],
        fields="id,threadId,snippet,payload/headers",
    ), units=20)
    headers = {h.get("name", "").lower(): h.get("value", "")
               for h in (msg.get("payload", {}) or {}).get("headers", [])}
    return {
        "id": msg.get("id", message_id),
        "thread_id": msg.get("threadId", ""),
        "sender": headers.get("from", ""),
        "subject": headers.get("subject", ""),
        "date": headers.get("date", ""),
        "snippet": msg.get("snippet", ""),
    }


def _b64url_decode(data: str) -> str:
    """Decodes a Gmail base64url body part to text (best-effort)."""
    if not data:
        return ""
    try:
        padded = data + "=" * (-len(data) % 4)
        return base64.urlsafe_b64decode(padded.encode("utf-8")).decode("utf-8", "replace")
    except Exception:
        return ""


def _html_to_text(raw_html: str) -> str:
    """Cheap HTML→text: drop script/style, strip tags, unescape entities."""
    if not raw_html:
        return ""
    cleaned = re.sub(r"(?is)<(script|style).*?</\1>", " ", raw_html)
    cleaned = re.sub(r"(?i)<br\s*/?>", "\n", cleaned)
    cleaned = re.sub(r"(?i)</p>", "\n", cleaned)
    cleaned = re.sub(r"(?s)<[^>]+>", " ", cleaned)
    return html.unescape(cleaned)


def _extract_payload_text(payload: dict) -> str:
    """Walks a Gmail message payload, preferring text/plain, then calendar text, then HTML."""
    plain_parts: List[str] = []
    html_parts: List[str] = []
    calendar_parts: List[str] = []

    def _walk(part: dict) -> None:
        if not part:
            return
        mime = (part.get("mimeType") or "").lower()
        body = part.get("body", {}) or {}
        data = body.get("data")
        if data:
            decoded = _b64url_decode(data)
            if mime == "text/plain":
                plain_parts.append(decoded)
            elif mime == "text/html":
                html_parts.append(decoded)
            elif mime == "text/calendar":
                calendar_parts.append(decoded)
        for child in part.get("parts", []) or []:
            _walk(child)

    _walk(payload)
    if plain_parts:
        return "\n".join(p for p in plain_parts if p).strip()
    if calendar_parts:
        # An invite is often calendar-only: pull the human fields so the subject/role parser has
        # something to read. Unfold RFC 5545 continuation lines first.
        fields: List[str] = []
        for raw in calendar_parts:
            unfolded = re.sub(r"\r?\n[ \t]", "", raw or "")
            for line in unfolded.splitlines():
                if re.match(r"(?i)^(summary|description|location)\s*[:;]", line):
                    fields.append(line.split(":", 1)[-1].strip())
        if fields:
            return "\n".join(fields)
    if html_parts:
        return _html_to_text("\n".join(html_parts)).strip()
    return ""


def fetch_message_body(service, message_id: str, max_chars: int = 6000) -> str:
    """Fetches the full decoded text body of a message (plain preferred, HTML fallback).

    Used only for opportunity-classified mail (issue #82) so a recruiter's JD can be scored
    against the resume. Bounded to ``max_chars`` and never stores raw HTML.
    """
    msg = _execute_api(service.users().messages().get(
        userId="me", id=message_id, format="full", fields="payload",
    ), units=60)
    text = _extract_payload_text(msg.get("payload", {}) or {})
    # Collapse the trailing quoted reply history / signature clutter where cheaply possible.
    text = re.split(r"(?i)\n(?:on .{0,120}wrote:|-----original message-----|from:\s)", text)[0]
    return text[:max_chars].strip()


_STATUS_SUBJECT_CUE_RE = cue_regex()


def _thread_is_linked(db, thread_id: str) -> bool:
    """True when this thread already names a tracked application."""
    if not thread_id:
        return False
    try:
        from backend.database import EmailApplicationLink

        return (
            db.query(EmailApplicationLink)
            .filter(EmailApplicationLink.thread_id == thread_id)
            .first()
            is not None
        )
    except Exception:  # pragma: no cover - never let attribution break the sync
        return False



# One sync at a time. Two overlapping runs each spend the per-user quota and each stage the same
# review cards, so the second one fails at commit and doubles the API cost.
_SYNC_GATE = threading.Lock()


class GmailSyncBusy(RuntimeError):
    """Raised when a Gmail sync is already running; the caller should skip, not fail."""


def run_gmail_sync(db, stats: Optional[Dict[str, Any]] = None,
                   state_out: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    """Runs one Gmail sync, or raises :class:`GmailSyncBusy` if one is already in flight.

    The body lives in ``_run_gmail_sync``; this wrapper only owns the single-flight gate so two
    triggers (the sync-all stage and the background task) cannot overlap.
    """
    if not _SYNC_GATE.acquire(blocking=False):
        raise GmailSyncBusy("A Gmail sync is already running; this run was skipped.")
    try:
        return _run_gmail_sync(db, stats=stats, state_out=state_out)
    finally:
        _SYNC_GATE.release()


def _utc_today():
    """Seam for the backfill-window arithmetic so date-dependent tests can pin the calendar."""
    return datetime.now(timezone.utc).date()


def _active_company_channel_senders(db, limit: int = 80) -> List[str]:
    """Verified channels of employers with an application in play, for the status query.

    A channel is a concrete sender endpoint: an employer domain or an ATS tenant address. Only
    verified channels expand the query; a learned agency domain stays out until confirmed.
    """
    if db is None:
        return []
    from backend.database import Company, CompanyChannel, Job

    live = ("Applied", "Screening", "Interview Scheduling", "Interview", "Offered")
    try:
        rows = (
            db.query(CompanyChannel.value)
            .join(Company, Company.id == CompanyChannel.company_id)
            .join(Job, Job.company_id == Company.id)
            .filter(CompanyChannel.verified.is_(True), Job.status.in_(live))
            .distinct()
            .all()
        )
    except Exception:  # noqa: BLE001 - a query convenience must never break the sync
        return []
    out: List[str] = []
    for (value,) in rows:
        v = (value or "").strip().lower()
        if v and v not in out:
            out.append(v)
    return out[:limit]


def _active_employer_domains(db, limit: int = 60) -> List[str]:
    """Domains of employers with an application still in play, for the status query.

    The query otherwise knows only ATS senders and subject cues, so a TA follow-up from the
    employer's own domain with a generic subject ("Thank you for meeting with us!") is never
    listed. Live applications are a small, bounded set, so this cannot drown the pass.
    """
    if db is None:
        return []
    from backend.database import Company, Job
    from backend.scraper import _is_ats_or_freemail_domain

    live = ("Applied", "Screening", "Interview Scheduling", "Interview", "Offered")
    try:
        rows = (
            db.query(Company.domain)
            .join(Job, Job.company_id == Company.id)
            .filter(Company.domain.isnot(None), Job.status.in_(live))
            .distinct()
            .all()
        )
    except Exception:  # noqa: BLE001 - an audit convenience must never break the sync
        return []
    out: List[str] = []
    for (domain,) in rows:
        d = (domain or "").strip().lower()
        if d and not _is_ats_or_freemail_domain(d) and d not in out:
            out.append(d)
    return out[:limit]


def _active_employer_names(db, limit: int = 60) -> List[str]:
    """Employer names with an application still in play, for subject-cue matching.

    A mail from an employer's former domain (or a recruiter's own domain) still usually names the
    employer in the subject. Searching the live employers' names is bounded and catches that case
    without adding every tracked company to the query.
    """
    if db is None:
        return []
    from backend.database import Company, Job

    live = ("Applied", "Screening", "Interview Scheduling", "Interview", "Offered")
    try:
        rows = (
            db.query(Company.name)
            .join(Job, Job.company_id == Company.id)
            .filter(Company.name.isnot(None), Job.status.in_(live))
            .distinct()
            .all()
        )
    except Exception:  # noqa: BLE001
        return []
    out: List[str] = []
    for (name,) in rows:
        n = (name or "").strip()
        if len(n) >= 4 and n not in out:
            out.append(n)
    return out[:limit]


def _run_gmail_sync(db, stats: Optional[Dict[str, Any]] = None,
                    state_out: Optional[Dict[str, Any]] = None) -> List[Dict[str, Any]]:
    """
    Runs the opt-in Gmail API sync in two passes (status/outreach, then alert digests).
    Returns classified application events (interview/rejection/application_received plus
    opportunity) for the caller to map to the DB. Marks each processed message id to
    guarantee dedup.

    ``stats`` (optional) is filled with ``messages_matched`` / ``new_processed`` (and the
    per-pass counts) so the caller can persist an honest operation record instead of
    guessing from the event count.

    ``state_out`` (optional) receives the advanced per-pass cursors. This function never writes
    the sync-state file itself: the caller persists it **after** its own ``db.commit()``. Writing
    the cursor before the commit meant an aborted run (a quota 403 in the second pass) rolled back
    its ``ProcessedEmail`` marks but kept the advanced ``after:`` date, so those messages fell
    outside every later window and were lost.
    """
    from backend.config import get_gmail_settings
    from backend.database import ProcessedEmail
    from backend.playwright_app import classify_email
    from backend.scraper import (
        extract_company_and_role_from_email_header,
        parse_google_alerts_digest,
        parse_linkedin_alert_cards,
        _is_ats_or_freemail_domain,
        _is_freemail_domain,
        _sender_domain,
    )

    settings = get_gmail_settings()
    if not (settings["client_id"] and settings["client_secret"] and settings["refresh_token"]):
        raise RuntimeError("Gmail is not connected. Add your OAuth client and connect first.")

    service = build_service(settings["client_id"], settings["client_secret"], settings["refresh_token"])

    events: List[Dict[str, Any]] = []
    new_count = 0
    unattributed = 0
    seen_ids: set = set()

    def process(mid: str) -> None:
        nonlocal new_count, unattributed
        # A message can match both passes; pending rows are not query-visible with
        # autoflush off, so dedupe within the run as well as against ProcessedEmail.
        if mid in seen_ids:
            return
        seen_ids.add(mid)
        seen = db.query(ProcessedEmail).filter(ProcessedEmail.message_id == mid).first()
        if seen is not None and int(seen.classifier_version or 0) >= EMAIL_CLASSIFIER_VERSION:
            return
        meta = fetch_message_metadata(service, mid)
        cls = classify_email(meta["subject"], meta["snippet"], meta["sender"])
        classification = cls["category"]
        # The decisive sentence often sits past the Gmail snippet ("we will not be moving
        # forward", "technical round scheduled"). Fetch the (bounded, quote-stripped) body for
        # candidate status mail and let a body-borne status read win over a general snippet.
        relay_domain = _sender_domain(meta["sender"])
        body = ""
        body_candidate = (
            classification in STATUS_EVENT_TYPES
            or classification == "general"
            or _is_scheduling_vendor(relay_domain)
        )
        if body_candidate:
            body = fetch_message_body(service, mid)
            if body:
                body_cls = classify_email(meta["subject"], body, meta["sender"])
                if body_cls["category"] in STATUS_EVENT_TYPES:
                    cls = body_cls
                    classification = body_cls["category"]
        # A LinkedIn *message* notification relays a recruiter: a body-borne "next steps" must
        # not become an interview event. Require the cue in the subject, or an existing link.
        if (
            classification in STATUS_EVENT_TYPES
            and is_linkedin_message_sender(meta["sender"])
            and not _STATUS_SUBJECT_CUE_RE.search(meta["subject"] or "")
            and not _thread_is_linked(db, meta.get("thread_id") or "")
        ):
            classification = "job_alert"
        # A status event only becomes actionable once we can attach an employer. If no company
        # resolves (or it's not a status/job-alert email at all), do NOT mark it processed: a
        # later pattern fix should be able to re-evaluate it (issue #76 poisoned-dedup fix).
        processed = False
        if classification in STATUS_EVENT_TYPES:
            extracted = extract_company_and_role_from_email_header(
                meta["subject"], body or meta["snippet"], meta["sender"]
            )
            company = extracted.get("company")
            # A relay hides the employer, so "no company" here is not "not an application":
            # emit the event and let the relay parser name the employer. Dropping it before
            # that step is why "Application Successful: <Employer> - …" mails vanished.
            relay_sender = bool(relay_domain) and _is_ats_or_freemail_domain(relay_domain) \
                and not _is_freemail_domain(relay_domain)
            if company or relay_sender:
                events.append({
                    "company": company,
                    "domain": relay_domain,
                    "role": extracted.get("role"),
                    "location": extracted.get("location"),
                    "event_type": classification,
                    "confidence": cls["confidence"],
                    "ats_sender": cls["ats_sender"],
                    "subject": meta["subject"],
                    "snippet": meta["snippet"],
                    # The body is classification/extraction input, not a stored JD. Downstream
                    # cue checks read it; the description stays the short snippet.
                    "body": body[:4000],
                    "sender": meta["sender"],
                    "date": meta["date"],
                    # Attribution keys: the message id makes the decision a record, and the
                    # thread id lets a follow-up inherit this application.
                    "message_id": meta.get("id") or mid,
                    "thread_id": meta.get("thread_id") or "",
                })
                processed = True
        elif classification == "job_alert":
            # Opportunities from alerts/recruiter digests — tracked even without an application.
            # Recruiter/JD outreach is body-borne, so fetch the full body (bounded) to score it.
            body = fetch_message_body(service, mid)
            opportunities = []
            if is_linkedin_alert_sender(meta["sender"]):
                opportunities = parse_linkedin_alert_cards(
                    body or meta["snippet"], meta["subject"], max_jobs=ALERT_DIGEST_MAX_JOBS
                )
            # The Google Alerts text parser only understands Google's own block format. Running
            # it on an employer digest ("New jobs posted from careers.ey.com") invents rows from
            # prose, so it is gated to the sender it was written for.
            if not opportunities and is_google_alerts_sender(meta["sender"]):
                opportunities = parse_google_alerts_digest(
                    body or meta["snippet"], meta["subject"]
                )
            if not opportunities:
                extracted = extract_company_and_role_from_email_header(
                    meta["subject"], body or meta["snippet"], meta["sender"]
                )
                if extracted.get("company"):
                    opportunities = [{
                        "title": extracted.get("role") or "Open Role",
                        "company": extracted["company"],
                        "employer": extracted.get("employer"),
                        "agency": extracted.get("agency"),
                        "location": extracted.get("location"),
                        "url": "",
                    }]
            for oj in opportunities:
                title = (oj.get("title") or "").strip()
                company = (oj.get("company") or "").strip()
                if not (title and company):
                    continue
                events.append({
                    "company": company,
                    "employer": oj.get("employer"),
                    "agency": oj.get("agency"),
                    "location": oj.get("location"),
                    "role": title,
                    "event_type": "opportunity",
                    "confidence": cls["confidence"],
                    "ats_sender": cls["ats_sender"],
                    "url": oj.get("url", ""),
                    "subject": meta["subject"],
                    "snippet": (body or meta["snippet"])[:4000],
                    "sender": meta["sender"],
                    "date": meta["date"],
                    # Attribution keys: the message id makes the decision a record, and the
                    # thread id lets a follow-up inherit this application.
                    "message_id": meta.get("id") or mid,
                    "thread_id": meta.get("thread_id") or "",
                })
                processed = True
        if not processed and _STATUS_SUBJECT_CUE_RE.search(meta["subject"] or ""):
            # Silence here is how a real interview invitation disappears: record why.
            unattributed += 1
            reason = ("no-company" if classification in STATUS_EVENT_TYPES
                      else "classified-general")
            logger.info(
                "Gmail status mail produced no event (%s): '%s'",
                reason, (meta["subject"] or "")[:60],
            )
        if processed:
            if seen is not None:
                # A message decided by an older vocabulary was re-read and still produced an
                # event; stamp it so the next run dedupes it again.
                seen.classifier_version = EMAIL_CLASSIFIER_VERSION
            else:
                db.add(ProcessedEmail(
                    message_id=mid, classifier_version=EMAIL_CLASSIFIER_VERSION
                ))
            new_count += 1

    state = load_sync_state()
    truncated_passes: List[str] = []
    alerts_had_watermark = bool((state.get("alerts") or {}).get("after"))
    matched = 0
    per_pass: Dict[str, int] = {}
    backfill_passes: Dict[str, bool] = {}
    today = _utc_today()
    # The operator's own job/application labels, if any: a sender domain the allowlist cannot
    # know (an unknown employer) still reaches the classifier.
    configured_labels = [label.strip() for label in
                         (settings.get("status_labels") or "").split(",") if label.strip()]
    job_labels = list(dict.fromkeys(discover_job_labels(service) + configured_labels))
    extra_senders = [domain.strip() for domain in
                     (settings.get("extra_senders") or "").split(",") if domain.strip()]
    # Employer domains of live applications: TA/HR follow-ups from the employer's own domain
    # often carry no subject cue, so the status pass must know those domains explicitly.
    extra_senders = list(dict.fromkeys(extra_senders + _active_employer_domains(db)))
    extra_senders = list(dict.fromkeys(extra_senders + _active_company_channel_senders(db)))
    extra_subjects = _active_employer_names(db)

    def _window(pass_name: str, window_days: int) -> Dict[str, Any]:
        """Resolves this pass's window: a backfill slice, or the steady-state watermark.

        First run: start at the window floor and walk forward in ``SLICE_DAYS`` slices, so the
        pass always finishes. Once the last slice reaches today, the cursor collapses to the
        open-ended watermark the steady state uses.
        """
        entry = dict(state.get(pass_name) or {})
        slice_days = max(1, int(entry.get("slice_days") or SLICE_DAYS))
        if entry.get("backfill"):
            after = str(entry.get("after") or (today - timedelta(days=window_days)).isoformat())
            before = min(datetime.strptime(after[:10], "%Y-%m-%d").date() + timedelta(days=slice_days),
                         today).isoformat()
            return {"after": after, "before": before, "backfill": True, "slice_days": slice_days}
        if entry.get("after"):
            return {"after": str(entry["after"]), "before": None, "backfill": False,
                    "slice_days": slice_days}
        floor = (today - timedelta(days=window_days)).isoformat()
        return {"after": floor,
                "before": min(today - timedelta(days=window_days) + timedelta(days=slice_days),
                              today).isoformat(),
                "backfill": True, "slice_days": slice_days}

    try:
        for pass_name, window_days, cap, build in (
            ("status", STATUS_WINDOW_DAYS, STATUS_MAX_MESSAGES, build_status_query),
            ("alerts", ALERT_WINDOW_DAYS, ALERT_MAX_MESSAGES, build_alert_query),
        ):
            window = _window(pass_name, window_days)
            backfill_passes[pass_name] = bool(window["backfill"])
            kwargs: Dict[str, Any] = {"window_days": window_days, "before": window["before"]}
            if pass_name == "status":
                kwargs["labels"] = job_labels
                kwargs["extra_senders"] = extra_senders
                kwargs["extra_subjects"] = extra_subjects
            query = build(window["after"], **kwargs)
            ids = list_message_ids_for(service, query, cap)
            per_pass[pass_name] = len(ids)
            matched += len(ids)
            for mid in ids:
                process(mid)
            now = datetime.now(timezone.utc)
            if len(ids) >= cap:
                # The slice was too wide to finish: halve it and keep the same start. At one day
                # there is nothing left to halve, so the cursor holds and the next run re-reads.
                narrowed = dict(window)
                narrowed["slice_days"] = max(1, window["slice_days"] // 2)
                state[pass_name] = {**narrowed, "synced_at": now.isoformat()}
                logger.warning(
                    f"Gmail {pass_name} pass hit its cap ({cap}); "
                    f"{'narrowing the slice to %d day(s)' % narrowed['slice_days'] if window['backfill'] else 'keeping the previous cursor'}."
                )
                truncated_passes.append(pass_name)
                continue
            if window["backfill"] and window["before"] and window["before"] < today.isoformat():
                # Slice done, more of the window remains: advance to its end.
                state[pass_name] = {
                    "after": window["before"], "backfill": True,
                    "slice_days": window["slice_days"], "synced_at": now.isoformat(),
                }
            else:
                state[pass_name] = {"after": today.isoformat(), "synced_at": now.isoformat()}
        db.flush()
    finally:
        # The counts are the run's record even when a later pass fails, so "0 messages matched"
        # can never again describe a run that read hundreds.
        if stats is not None:
            stats["messages_matched"] = matched
            stats["new_processed"] = new_count
            stats["status_messages_matched"] = per_pass.get("status", 0)
            stats["alert_messages_matched"] = per_pass.get("alerts", 0)
            # A first run that matches no alert mail means the query/scope is wrong, not that
            # the mailbox is quiet: the caller uses this to decide on the browser fallback.
            stats["alerts_had_watermark"] = alerts_had_watermark
            # Passes that hit their cap: the caller can tell a complete window from a partial one.
            stats["truncated_passes"] = truncated_passes
            stats["backfill_passes"] = backfill_passes
            stats["unattributed"] = unattributed
    if state_out is not None:
        # Reached only when every pass ran to completion; a raise above leaves it untouched so
        # the caller persists nothing.
        state_out.clear()
        state_out.update(state)
    logger.info(
        f"Gmail API sync: {matched} messages matched "
        f"({per_pass.get('status', 0)} status/outreach, {per_pass.get('alerts', 0)} alerts), "
        f"{new_count} new processed, {len(events)} events."
    )
    return events


def get_status() -> Dict[str, Any]:
    """Returns masked Gmail connection status (never secrets)."""
    from backend.config import get_gmail_settings, is_gmail_configured

    s = get_gmail_settings()
    secret = s["client_secret"] or ""
    # Common paste mistake: the client ID (or a *.apps.googleusercontent.com URL) stored as the
    # secret. Surfacing it turns a later opaque `invalid_client` into an actionable message.
    secret_looks_invalid = bool(secret) and (
        secret == s["client_id"] or secret.endswith(".apps.googleusercontent.com")
    )
    return {
        "client_id": s["client_id"] or "",
        "client_id_set": bool(s["client_id"]),
        "client_secret_set": bool(secret),
        "secret_looks_invalid": secret_looks_invalid,
        "connected": bool(s["client_id"] and s["client_secret"] and s["refresh_token"]),
        "configured": is_gmail_configured(),
        "email": s["token_email"] or "",
        "connected_at": s["connected_at"] or "",
        "token_expired_at": s["token_expired_at"] or "",
        "last_error": s["last_error"] or "",
        # True when credentials exist but Google rejected the token: the operator must
        # reconnect. Distinguishes "expired" from "never configured".
        "needs_reconnect": bool(
            s["client_id"] and s["client_secret"] and not s["refresh_token"]
            and s["token_expired_at"]
        ),
        "scopes": GMAIL_SCOPES,
        "redirect_uri": GMAIL_REDIRECT_URI,
        # User-configured sources (non-secret): shown in Settings → Gmail.
        "status_labels": s["status_labels"] or "",
        "extra_senders": s["extra_senders"] or "",
    }
