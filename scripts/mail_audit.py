#!/usr/bin/env python3
"""Offline Gmail audit: classify local header dumps and report where each mail dies.

Mail stays on this machine. `fetch` writes a header dump (From/Reply-To/Subject/Date/snippet)
into ``data/mail_audit/`` (gitignored); ``audit`` and ``templates`` read that dump and replay it
through the app's own classifier and header extractor, so the report describes the *current*
pipeline rather than a copy of it. Nothing is written to the database.

Usage:
    ./.venv/bin/python scripts/mail_audit.py fetch --days 7
    ./.venv/bin/python scripts/mail_audit.py audit
    ./.venv/bin/python scripts/mail_audit.py templates --status-only
"""

import argparse
import json
import re
import sqlite3
import sys
import time
from collections import Counter
from pathlib import Path
from typing import Any, Dict, Iterable, List, Optional, Tuple

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))

from backend import gmail_client as gc
from backend.playwright_app import classify_email
from backend.scraper import extract_company_and_role_from_email_header

ROOT = Path(__file__).resolve().parent.parent
AUDIT_DIR = ROOT / "data" / "mail_audit"
STATUS_CATEGORIES = ("interview", "screening", "offer", "rejection", "application_received")

# Status mails that the current classifier files as `general`. Used only to pick which subjects
# are worth templating; the verdicts in `audit` always come from the real classifier.
_STATUS_WORD_RE = re.compile(
    r"\b(interview|screening|screen|technical round|call with|availability|scheduling|"
    r"next steps|offer|regret|application|applied|assessment)\b",
    re.I,
)
_FREEMAIL = {
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com", "yahoo.com",
    "icloud.com", "me.com", "proton.me", "aol.com",
}
_BOARD_HINTS = ("linkedin", "hirist", "glassdoor", "indeed", "naukri", "instahyre", "jobgether",
                "foundit", "monster", "ziprecruiter")


def _domains(clause: str) -> List[str]:
    """Sender domains from a Gmail query fragment such as ``from:a OR from:b``."""
    return [part.split("from:", 1)[1].split()[0].split("@")[-1].lower()
            for part in clause.replace("\n", " ").split(" OR ") if part.startswith("from:")]


STATUS_SENDER_DOMAINS = _domains(gc.GMAIL_STATUS_SENDERS)
ALERT_SENDER_DOMAINS = _domains(gc.GMAIL_ALERT_SENDERS)
SUBJECT_CUES = [c.lower() for c in re.findall(r'subject:"([^"]+)"', gc.GMAIL_STATUS_SUBJECT_CUES)]
SUBJECT_CUES += [c.lower() for c in re.findall(r"subject:([A-Za-z][\w-]*)", gc.GMAIL_STATUS_SUBJECT_CUES)]


def sender_domain(sender: str) -> str:
    match = re.search(r"@([\w.-]+)", sender or "")
    return match.group(1).lower().rstrip(">.") if match else ""


def sender_class(domain: str) -> str:
    """Coarse bucket: who sent it, not who it is about."""
    if "calendar-notification" in domain:
        return "calendar-relay"
    if any(domain == d or domain.endswith("." + d) for d in ALERT_SENDER_DOMAINS):
        return "alert-sender"
    if any(domain == d or domain.endswith("." + d) for d in STATUS_SENDER_DOMAINS):
        return "ats-vendor"
    if domain in _FREEMAIL:
        return "freemail"
    if any(hint in domain for hint in _BOARD_HINTS):
        return "job-board"
    return "employer-domain"


def _listed(sender: str, subject: str) -> Tuple[bool, bool]:
    """(status-pass, alert-pass) listing, approximated from the query fragments."""
    domain = sender_domain(sender)
    lowered = (subject or "").lower()
    by_sender = [d for d in STATUS_SENDER_DOMAINS if domain == d or domain.endswith("." + d)]
    by_cue = [c for c in SUBJECT_CUES if c in lowered]
    status = bool(by_sender or by_cue)
    alert = any(domain == d or domain.endswith("." + d) for d in ALERT_SENDER_DOMAINS)
    return status, alert


def load_known(db_path: Optional[Path] = None) -> Tuple[set, set]:
    """Company names and already-processed ids, read without touching the live schema."""
    path = Path(db_path or ROOT / "job_alert_agent.db")
    if not path.exists():
        return set(), set()
    conn = sqlite3.connect(f"file:{path}?mode=ro", uri=True)
    try:
        known = {row[0].lower() for row in conn.execute("select name from companies")}
        processed = {row[0] for row in conn.execute("select message_id from processed_emails")}
    finally:
        conn.close()
    return known, processed


def classify_rows(rows: Iterable[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Replays each header row through the production classifier and extractor."""
    out = []
    for row in rows:
        if row.get("error"):
            continue
        subject = row.get("subject", "")
        # `fetch_message_metadata` calls it "sender"; a raw dump may carry the "from" header.
        sender = row.get("from") or row.get("sender") or ""
        snippet = row.get("snippet", "")
        cls = classify_email(subject, snippet, sender)
        extracted = extract_company_and_role_from_email_header(subject, snippet, sender)
        status_listed, alert_listed = _listed(sender, subject)
        domain = sender_domain(sender)
        out.append({
            "id": row.get("id", ""),
            "date": row.get("date", ""),
            "domain": domain,
            "sender_class": sender_class(domain),
            "subject": subject,
            "category": cls["category"],
            "confidence": cls["confidence"],
            "company": (extracted.get("company") or "").strip(),
            "role": (extracted.get("role") or "").strip(),
            "listed_status": status_listed,
            "listed_alert": alert_listed,
        })
    return out


def fate(row: Dict[str, Any], known_companies: set, processed_ids: set) -> str:
    """Where this mail ends in `run_gmail_sync` + `_apply_email_events_to_db`."""
    if row["category"] == "general":
        return "classified-general"
    if not (row["listed_status"] or row["listed_alert"]):
        return "unlisted"
    if not row["company"]:
        return "no-company"
    if known_companies and row["company"].lower() not in known_companies:
        return "company-not-tracked"
    if not row["role"]:
        return "no-role"
    if row["id"] in processed_ids:
        return "already-processed"
    return "trackable"


_TAIL_RE = re.compile(r"\s+[@-]\s+.*$")
_TIME_RE = re.compile(r"\b\d{1,2}(?::\d{2})?\s*(?:am|pm)\b", re.I)
_DATE_RE = re.compile(
    r"\b(?:\d{1,2}[/-]\d{1,2}(?:[/-]\d{2,4})?|"
    r"(?:mon|tue|wed|thu|fri|sat|sun)[a-z]*[,]?\s+\d{1,2}|"
    r"(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]*\s+\d{1,2})\b",
    re.I,
)
_REQ_RE = re.compile(r"\b(?:no\.?|number|req(?:uisition)?|job\s*id)?\s*[:#]?\s*\(?\d{5,}\)?")
_PREFIX_RE = re.compile(r"^\s*(?:(?:re|fw|fwd|updated invitation|invitation|new|reminder)\s*:\s*)+", re.I)

# Words that carry the *shape* of a status subject; everything else that is capitalised is
# treated as a name/employer and masked, so printed templates never carry real identities.
_SHAPE_WORDS = set("""
interview interviews interview. screening screen screens video phone panel technical
round rounds call calls chat conversation onsite in-person assessment test coding
application applications applied applicant your you our we the a an for at with from by
to of and or on in position role job jobs opportunity offer offers offer. regret
unfortunately update updated action requested please confirm confirmation confirmed
schedule scheduled scheduling availability reminder next steps follow up
successful successfully received viewed delivered results feedback thank thanks
manager engineer engineering developer senior staff principal lead director head
specialist consultant architect analyst scientist designer intern associate
remote hybrid onsite contract full-time part-time
new early access alert alerts digest matches matching matched recommended top
unknown sender notification message email mail careers career hiring recruiter
ml ai data cloud platform backend frontend full-stack fullstack stack software
systems security devops sre qa test automation infrastructure product project program
""".split())


def _mask_capitalised(text: str) -> str:
    """Replace capitalised name-like runs with a placeholder, keeping shape words."""
    def _sub(match: re.Match) -> str:
        token = match.group(0)
        if token.lower() in _SHAPE_WORDS:
            return token
        return "<x>"

    text = re.sub(r"\[[^\]/]+/[^\]]+\]", "<repo>", text)
    text = re.sub(r"\b[A-Z][\w&.+-]*\b|\b[A-Z]{2,}\b", _sub, text)
    text = re.sub(r"(?:<x>\s*){2,}", "<x> ", text)
    return text


def subject_template(subject: str, companies: Iterable[str] = ()) -> str:
    """Masks the variable parts of a subject so equal *shapes* group together."""
    text = _PREFIX_RE.sub("", subject or "")
    text = re.sub(r"\bhttps?://\S+", "<url>", text)
    text = _REQ_RE.sub(" <req> ", text)
    text = _DATE_RE.sub("<date>", text)
    text = _TIME_RE.sub("<time>", text)
    for name in sorted({c for c in companies if c and len(c) > 3}, key=len, reverse=True):
        text = re.sub(r"\b" + re.escape(name) + r"\b", "<x>", text, flags=re.I)
    text = re.sub(r"</?(?:a|b|i|u|p|br|span|div|h[1-6]|table|tr|td|em|strong|font)\b[^>]*>", " ", text)
    text = re.sub(r"\s+@\s+.*$", "", text)  # calendar tail only
    text = re.sub(r"\b[A-Z][\w.+-]*@[\w.-]+", "<email>", text)
    text = _mask_capitalised(text)
    text = re.sub(r"\s{2,}", " ", text).strip(" -|:")
    return text.lower() or "(empty)"


def _latest_dump() -> Optional[Path]:
    dumps = sorted(AUDIT_DIR.glob("scan-*.json"))
    return dumps[-1] if dumps else None


def _read_dump(path: Path) -> List[Dict[str, Any]]:
    data = json.loads(Path(path).read_text("utf-8"))
    if not isinstance(data, list):
        raise SystemExit(f"{path} is not a JSON list of message rows")
    return data


def cmd_fetch(args: argparse.Namespace) -> int:
    from backend.config import get_gmail_settings

    settings = get_gmail_settings()
    if not (settings["client_id"] and settings["client_secret"] and settings["refresh_token"]):
        print("Gmail is not connected.")
        return 1
    service = gc._service_from_credentials(gc._credentials(
        settings["client_id"], settings["client_secret"], settings["refresh_token"]
    ))
    queries = {
        "status": (
            f"newer_than:{args.days}d (subject:interview OR subject:screening OR subject:screen "
            'OR subject:"video interview" OR subject:"call with" OR subject:availability '
            'OR subject:scheduling OR subject:"next steps" OR subject:offer OR subject:regret '
            "OR subject:application OR subject:assessment)"
        ),
        "digests": (
            f"newer_than:{args.days}d (from:jobalerts-noreply@linkedin.com "
            "OR from:googlealerts-noreply@google.com OR subject:\"job alert\" "
            'OR subject:"new jobs" OR subject:"jobs for you" OR subject:"match your search")'
        ),
        "outreach": (
            f'newer_than:{args.days}d (from:hit-reply@linkedin.com '
            'OR from:inmail-hit-reply@linkedin.com OR subject:opportunity '
            'OR subject:"job description")'
        ),
        "calendar": f"newer_than:{args.days}d from:calendar-notification@google.com",
    }
    ids: Dict[str, set] = {}
    for name, query in queries.items():
        for mid in gc.list_message_ids(service, query=query, max_results=100, max_pages=2):
            ids.setdefault(mid, set()).add(name)
    print(f"{len(ids)} message(s) match the audit queries")
    rows: List[Dict[str, Any]] = []
    for mid in list(ids)[: args.cap]:
        for attempt in range(4):
            try:
                meta = gc.fetch_message_metadata(service, mid)
                break
            except Exception as exc:  # noqa: BLE001 - quota errors are transient
                if "rateLimit" in str(exc) or "403" in str(exc):
                    time.sleep(20 * (attempt + 1))
                    continue
                meta = None
                break
        if not meta:
            rows.append({"id": mid, "error": "fetch failed"})
            continue
        meta["queries"] = sorted(ids[mid])
        rows.append(meta)
        time.sleep(args.pause)  # 20 units per metadata get; stay inside 6,000/min
    AUDIT_DIR.mkdir(parents=True, exist_ok=True)
    out = AUDIT_DIR / f"scan-{args.out or __import__('datetime').date.today().isoformat()}.json"
    out.write_text(json.dumps(rows, indent=1), encoding="utf-8")
    print(f"wrote {len(rows)} rows to {out}")
    return 0


def cmd_audit(args: argparse.Namespace) -> int:
    path = Path(args.input) if args.input else _latest_dump()
    if not path or not path.exists():
        print("No dump found. Run: scripts/mail_audit.py fetch --days 7")
        return 1
    rows = classify_rows(_read_dump(path))
    known, processed = load_known()
    fates = Counter(fate(r, known, processed) if args.use_db else fate(r, set(), set()) for r in rows)
    categories = Counter(r["category"] for r in rows)
    classes = Counter(r["sender_class"] for r in rows)
    report = Path(args.report) if args.report else AUDIT_DIR / f"report-{path.stem}.txt"
    with report.open("w", encoding="utf-8") as handle:
        handle.write("date | domain | class | category | conf | company? | role? | listed | "
                     "alert | fate | subject\n")
        for row in rows:
            handle.write(" | ".join(str(x) for x in (
                row["date"][:22], row["domain"], row["sender_class"], row["category"],
                row["confidence"], bool(row["company"]), bool(row["role"]),
                row["listed_status"], row["listed_alert"],
                fate(row, known, processed) if args.use_db else fate(row, set(), set()),
                row["subject"][:70],
            )) + "\n")
    print(f"analysed: {len(rows)}  ({path.name})")
    print("classification:", dict(categories))
    print("sender classes:", dict(classes))
    print("fate:")
    for name, count in fates.most_common():
        print(f"  {name:22} {count}")
    print(f"detail written to {report} (local only)")
    return 0


def cmd_templates(args: argparse.Namespace) -> int:
    path = Path(args.input) if args.input else _latest_dump()
    if not path or not path.exists():
        print("No dump found. Run: scripts/mail_audit.py fetch --days 7")
        return 1
    rows = classify_rows(_read_dump(path))
    known, _ = load_known()
    shapes: Counter = Counter()
    for row in rows:
        statusish = row["category"] in STATUS_CATEGORIES or _STATUS_WORD_RE.search(row["subject"])
        if args.status_only and not statusish:
            continue
        template = subject_template(row["subject"], known)
        shapes[(row["category"], template)] += 1
    for (category, template), count in shapes.most_common(args.limit):
        print(f"{count:3}  {category:20} {template}")
    print(f"\n{len(shapes)} distinct shape(s) across {sum(shapes.values())} mail(s)")
    return 0


def build_parser() -> argparse.ArgumentParser:
    parser = argparse.ArgumentParser(description="Offline Gmail header audit (local only)")
    subs = parser.add_subparsers(dest="command")

    fetch = subs.add_parser("fetch", help="pull headers for the last N days into data/mail_audit/")
    fetch.add_argument("--days", type=int, default=7)
    fetch.add_argument("--cap", type=int, default=200, help="max metadata fetches")
    fetch.add_argument("--pause", type=float, default=0.26, help="seconds between fetches")
    fetch.add_argument("--out", default="", help="dump date suffix")
    fetch.set_defaults(func=cmd_fetch)

    audit = subs.add_parser("audit", help="classify a dump and report where each mail dies")
    audit.add_argument("--input", default="", help="dump path (default: newest in data/mail_audit)")
    audit.add_argument("--report", default="", help="report path")
    audit.add_argument("--no-db", dest="use_db", action="store_false",
                       help="skip the company/processed lookups")
    audit.set_defaults(func=cmd_audit, use_db=True)

    templates = subs.add_parser("templates", help="group status-shaped subjects into templates")
    templates.add_argument("--input", default="")
    templates.add_argument("--status-only", action="store_true", default=True)
    templates.add_argument("--limit", type=int, default=25)
    templates.set_defaults(func=cmd_templates)
    return parser


if __name__ == "__main__":
    parsed = build_parser().parse_args()
    if not getattr(parsed, "func", None):
        build_parser().print_help()
        raise SystemExit(1)
    raise SystemExit(parsed.func(parsed))
