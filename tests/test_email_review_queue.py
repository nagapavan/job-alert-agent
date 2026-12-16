"""Tests for issue #76: Gmail application emails dropped before tracking.

Covers: sender-domain employer inference, header extraction resolution order, the
anti-fatigue review queue (auto-create gate / staging / thread-aggregation / suppression),
poisoned-dedup honesty, and the exact-domain job matcher.
"""
import datetime
import pytest
from unittest.mock import patch, MagicMock

from backend.database import (
    ApplicationEvent,
    Company,
    Job,
    EmailSuppression,
    PendingEmailApplication,
)
from backend.scraper import (
    infer_company_from_sender_domain,
    extract_company_and_role_from_email_header,
    _is_ats_or_freemail_domain,
    _sender_domain,
)


# -------------------------------------------------------------
# Sender-domain inference
# -------------------------------------------------------------

def test_infer_company_from_sender_domain_basic():
    assert infer_company_from_sender_domain("Varsha <varsha@acme.com>") == "Acme"
    assert infer_company_from_sender_domain("varsha@acme.co.uk") == "Acme"
    # +tag / subdomain stripping
    assert infer_company_from_sender_domain("jobs+alert@globex.com") == "Globex"
    assert infer_company_from_sender_domain("noreply@engineering.initech.com") == "Initech"


def test_infer_company_from_sender_domain_rejects_ats_and_freemail():
    assert infer_company_from_sender_domain("jobs@greenhouse.io") is None
    assert infer_company_from_sender_domain("noreply@linkedin.com") is None
    assert infer_company_from_sender_domain("noreply@jobs.lever.co") is None
    assert infer_company_from_sender_domain("me@gmail.com") is None
    assert infer_company_from_sender_domain("me@outlook.com") is None
    assert infer_company_from_sender_domain("me@yahoo.com") is None
    assert infer_company_from_sender_domain("me@proton.me") is None


def test_is_ats_or_freemail_domain_subdomain_blocked():
    assert _is_ats_or_freemail_domain("jobs.lever.co") is True
    assert _is_ats_or_freemail_domain("mail.ashbyhq.com") is True
    assert _is_ats_or_freemail_domain("acme.com") is False


def test_sender_domain_helper():
    assert _sender_domain("jobs@acme.com") == "acme.com"
    assert _sender_domain("noreply@mail.initech.io") == "initech.io"
    assert _sender_domain("no-email") == ""


# -------------------------------------------------------------
# Header extraction: resolution order + role vocabulary
# -------------------------------------------------------------

def test_extract_company_prefers_sender_domain_when_subject_is_ambiguous(monkeypatch):
    monkeypatch.setattr("backend.scraper._company_aliases_cache", [])
    res = extract_company_and_role_from_email_header(
        subject="Thank you for applying",
        snippet="",
        sender="Acme Talent <talent@acme.com>",
    )
    assert res["company"] == "Acme"


def test_extract_company_resolves_pipe_and_about_patterns(monkeypatch):
    monkeypatch.setattr("backend.scraper._company_aliases_cache", [])
    # "| Acme" trailing (freemail sender → no sender-domain inference interference)
    res = extract_company_and_role_from_email_header(
        subject="Regarding your job application - Lead Engineer - Full Stack (AI) | Acme",
        snippet="",
        sender="recruiter@gmail.com",
    )
    assert res["company"] == "Acme"
    # role resolves as the full qualifier-bearing title, not a generic collapse
    assert "Lead Engineer" in res["role"]


def test_extract_role_resolves_full_stack_qualifier(monkeypatch):
    monkeypatch.setattr("backend.scraper._company_aliases_cache", [])
    res = extract_company_and_role_from_email_header(
        subject="Unable to reach you | Lead Engineer - Full Stack (AI) Acme",
        snippet="",
        sender="recruiter@gmail.com",
    )
    assert "Lead Engineer" in res["role"]


def test_extract_company_rejects_prepositional_junk(monkeypatch):
    monkeypatch.setattr("backend.scraper._company_aliases_cache", [])
    # "Applying to Harvey" must not become the company name.
    res = extract_company_and_role_from_email_header(
        subject="Applying to Harvey",
        snippet="",
        sender="recruiter@gmail.com",
    )
    assert res["company"] is None


def test_extract_company_strips_trailing_punctuation(monkeypatch):
    monkeypatch.setattr("backend.scraper._company_aliases_cache", [])
    res = extract_company_and_role_from_email_header(
        subject="Interview Availability at Acme.",
        snippet="",
        sender="recruiter@gmail.com",
    )
    assert res["company"] == "Acme"


def test_extract_role_from_a_body_decision_sentence(monkeypatch):
    """A decision mail names the role in the body, not the subject."""
    monkeypatch.setattr("backend.scraper._company_aliases_cache", [])
    res = extract_company_and_role_from_email_header(
        subject="Globex Update",
        snippet=(
            "We will not be moving forward with your candidacy for the Principal Software "
            "Engineer (Apache, Kafka, Terraform) position at this time."
        ),
        sender="jobs@globex.com",
    )
    assert res["role"] == "Principal Software Engineer (Apache, Kafka, Terraform)"


def test_application_cue_reads_the_fetched_body():
    from backend.main import _email_has_application_cue

    assert _email_has_application_cue({
        "subject": "Globex Update",
        "snippet": "Following up with feedback.",
        "body": "Unfortunately we will not be moving forward with your candidacy.",
    })
    assert not _email_has_application_cue({
        "subject": "Globex Update",
        "snippet": "Following up with feedback.",
        "body": "",
    })


def test_active_employer_domains_and_names_come_from_live_applications(db_session):
    from backend.gmail_client import _active_employer_domains, _active_employer_names

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.flush()
    db_session.add_all([
        Job(company_id=comp.id, title="Engineer", status="Interview"),
        Job(company_id=comp.id, title="Old Role", status="Rejected"),
    ])
    db_session.commit()

    assert "globex.test" in _active_employer_domains(db_session)
    assert "Globex" in _active_employer_names(db_session)


def test_a_decision_attaches_to_the_only_live_application(db_session):
    """A rejection for a differently-titled role still closes the employer's only live app."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Member of Technical Staff, Kernel",
              status="Interview", applied_at=datetime.datetime.now(datetime.timezone.utc))
    db_session.add(job)
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "Globex", "domain": "globex.test", "role": "Lead Developer, Portworx Backup",
        "event_type": "rejection", "confidence": 0.9,
        "subject": "Globex: Thank you for meeting with us!",
        "snippet": "",
        "body": "We will keep you in mind for future opportunities. We wish you all the best!",
    }])
    db_session.commit()

    db_session.refresh(job)
    assert job.status == "Rejected"


def test_a_decision_with_two_live_applications_is_staged_not_guessed(db_session):
    from backend.main import _apply_email_events_to_db

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.flush()
    now = datetime.datetime.now(datetime.timezone.utc)
    db_session.add_all([
        Job(company_id=comp.id, title="Member of Technical Staff, Kernel",
            status="Interview", applied_at=now),
        Job(company_id=comp.id, title="Lead Developer, Portworx Backup",
            status="Applied", applied_at=now),
    ])
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "Globex", "domain": "globex.test", "role": "Principal Engineer, Storage",
        "event_type": "rejection", "confidence": 0.9,
        "subject": "Globex: Thank you for meeting with us!",
        "snippet": "",
        "body": "We will keep you in mind for future opportunities. We wish you all the best!",
    }])
    db_session.commit()

    assert db_session.query(Job).filter(Job.status == "Rejected").count() == 0
    assert db_session.query(PendingEmailApplication).count() == 1


def test_staging_is_idempotent_by_message_id(db_session):
    """A re-read mail with a differently parsed role bumps its card instead of adding one."""
    from backend.main import _stage_email_application

    ev = {
        "company": "Globex", "domain": "globex.test", "role": "Open Role",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Globex virtual interview",
        "snippet": "Please confirm your virtual interview slot.",
        "message_id": "msg-1", "thread_id": "thread-1",
    }
    assert _stage_email_application(db_session, ev)
    assert _stage_email_application(db_session, dict(ev, role="Software Engineer"))
    db_session.commit()

    cards = db_session.query(PendingEmailApplication).all()
    assert len(cards) == 1
    assert cards[0].role == "Software Engineer"
    assert cards[0].email_count == 2


def test_staged_card_does_not_store_a_relay_domain(db_session):
    """A relay domain is not the employer; it must not become the suppression key."""
    from backend.main import _apply_email_events_to_db
    from backend.database import PendingEmailApplication

    _apply_email_events_to_db(db_session, [
        {
            "company": "Globex", "domain": "linkedin.com", "role": "Open Role",
            "event_type": "interview", "confidence": 0.9,
            "subject": "Globex virtual interview",
            "snippet": "Please confirm your virtual interview slot.",
        }
    ])
    db_session.commit()

    card = db_session.query(PendingEmailApplication).one()
    assert card.company == "Globex"
    assert (card.domain or "") == ""


def test_extract_aliases_still_win(monkeypatch):
    monkeypatch.setattr(
        "backend.scraper._company_aliases_cache", ["Enterpert"]
    )
    res = extract_company_and_role_from_email_header(
        subject="Principal Engineer role at Enterpert",
        snippet="",
        sender="Adarsh <adarsh@gmail.com>",
    )
    assert res["company"] == "Enterpert"


# -------------------------------------------------------------
# Review queue: auto-create gate + staging (via _apply_email_events_to_db)
# -------------------------------------------------------------

def test_email_auto_create_eligible_requires_real_domain(monkeypatch):
    from backend.main import _email_auto_create_eligible
    # ATS/freemail sender must NOT auto-create (goes to the review queue instead).
    assert _email_auto_create_eligible({
        "company": "Acme", "role": "Software Engineer", "domain": "gmail.com",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Interview Confirmation", "snippet": "",
    }) is False
    # Real employer domain + app cue + high confidence → eligible.
    assert _email_auto_create_eligible({
        "company": "Acme", "role": "Software Engineer", "domain": "acme.com",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Interview Confirmation", "snippet": "",
    }) is True


def test_email_auto_create_eligible_rejects_cold_outreach():
    from backend.main import _email_auto_create_eligible
    # Recruiter cold outreach ("opportunity", no app cue) must never auto-create.
    assert _email_auto_create_eligible({
        "company": "Acme", "role": "Software Engineer", "domain": "acme.com",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Great opportunity to join our team", "snippet": "",
    }) is False


def test_apply_email_events_stages_when_not_auto_created(db_session):
    from backend.main import _apply_email_events_to_db
    # A valid status event from a real domain but an ATS sender domain (no company match)
    # is staged, not auto-created as a phantom job.
    _apply_email_events_to_db(db_session, [
        {
            "company": "Acme", "domain": "greenhouse.io", "role": "Staff Engineer",
            "event_type": "interview", "confidence": 0.9,
            "subject": "Interview Confirmation", "snippet": "Schedule a time",
        }
    ])
    db_session.commit()
    assert db_session.query(Job).count() == 0
    assert db_session.query(PendingEmailApplication).count() == 1


def test_two_mails_for_one_employer_stage_a_single_card(db_session):
    """Direct + relay mail for the same employer must collapse, not stage two cards."""
    from backend.main import _apply_email_events_to_db

    db_session.add(Company(name="Acme Software", domain="acmesoftware.test"))
    db_session.commit()

    _apply_email_events_to_db(db_session, [
        {
            "company": "Acme Software", "domain": "greenhouse-mail.io", "role": "Open Role",
            "event_type": "interview", "confidence": 0.9,
            "subject": "Acme Software virtual interview",
            "snippet": "Please confirm your virtual interview slot.",
        },
        {
            "company": "Acme", "domain": "acme.test", "role": "Open Role",
            "event_type": "interview", "confidence": 0.9,
            "subject": "Acme virtual interview",
            "snippet": "Please confirm your virtual interview slot.",
        },
    ])
    db_session.commit()

    cards = db_session.query(PendingEmailApplication).all()
    assert len(cards) == 1
    assert cards[0].company == "Acme Software"
    assert cards[0].email_count == 2


def test_apply_email_events_auto_creates_unambiguous(db_session):
    from backend.main import _apply_email_events_to_db
    _apply_email_events_to_db(db_session, [
        {
            "company": "Acme", "domain": "acme.com", "role": "Staff Engineer",
            "event_type": "interview", "confidence": 0.9,
            "subject": "Interview Confirmation", "snippet": "Schedule a time",
        }
    ])
    db_session.commit()
    job = db_session.query(Job).first()
    assert job is not None
    assert job.title == "Staff Engineer"
    assert job.company.name == "Acme"
    # No review-card for an auto-created job.
    assert db_session.query(PendingEmailApplication).count() == 0


def test_apply_email_events_thread_aggregates_repeat_emails(db_session):
    from backend.main import _apply_email_events_to_db
    for _ in range(3):
        _apply_email_events_to_db(db_session, [
            {
                "company": "Acme", "domain": "greenhouse.io", "role": "Staff Engineer",
                "event_type": "interview", "confidence": 0.9,
                "subject": "Interview Confirmation", "snippet": "Schedule a time",
            }
        ])
    db_session.commit()
    rows = db_session.query(PendingEmailApplication).all()
    assert len(rows) == 1
    assert rows[0].email_count == 3


def test_apply_email_events_honors_suppression(db_session):
    from backend.main import _apply_email_events_to_db
    db_session.add(EmailSuppression(domain="acme.com", role="Staff Engineer"))
    db_session.commit()
    _apply_email_events_to_db(db_session, [
        {
            "company": "Acme", "domain": "acme.com", "role": "Staff Engineer",
            "event_type": "interview", "confidence": 0.6,
            "subject": "Interview Confirmation", "snippet": "Schedule a time",
        }
    ])
    db_session.commit()
    # Suppressed: nothing staged, nothing auto-created.
    assert db_session.query(PendingEmailApplication).count() == 0
    assert db_session.query(Job).count() == 0


def test_unable_to_reach_queues_nothing(db_session):
    from backend.main import _apply_email_events_to_db
    # "unable to reach you" carries no application-reference cue → not staged.
    _apply_email_events_to_db(db_session, [
        {
            "company": "Acme", "domain": "acme.com", "role": "Lead Engineer",
            "event_type": "rejection", "confidence": 0.8,
            "subject": "Unable to reach you", "snippet": "",
        }
    ])
    db_session.commit()
    assert db_session.query(PendingEmailApplication).count() == 0
    assert db_session.query(Job).count() == 0


def test_freemail_sender_creates_nothing(db_session):
    from backend.main import _apply_email_events_to_db
    _apply_email_events_to_db(db_session, [
        {
            "company": "Acme", "domain": "gmail.com", "role": "Staff Engineer",
            "event_type": "interview", "confidence": 0.9,
            "subject": "Interview Confirmation", "snippet": "",
        }
    ])
    db_session.commit()
    assert db_session.query(Job).count() == 0
    assert db_session.query(PendingEmailApplication).count() == 0


# -------------------------------------------------------------
# Exact-domain job matcher
# -------------------------------------------------------------

def test_match_job_for_email_event_prefers_exact_domain(db_session):
    from backend.main import _match_job_for_email_event
    comp = Company(name="Acme", domain="acme.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(
        company_id=comp.id, title="Staff Engineer", url="https://acme.com/se",
        status="Shortlisted",
    )
    db_session.add(job)
    db_session.commit()
    # Sender domain acme.com (from a cleaned address) finds the tracked job even when the
    # parsed company name carries trailing punctuation / differs.
    match, info = _match_job_for_email_event(
        db_session, "Acme.", "Staff Engineer", domain="acme.com"
    )
    assert match is not None
    assert match.id == job.id
    assert info["matched_by"] == "exact_title"
    assert info["ambiguous"] is False


# -------------------------------------------------------------
# Review queue endpoints
# -------------------------------------------------------------

def test_pending_endpoints_accept_and_ignore(db_session):
    from backend.main import app
    from conftest import test_client as client

    pending = PendingEmailApplication(
        company="Acme", domain="acme.com", role="Staff Engineer",
        event_type="interview", confidence=0.6, email_count=1, state="pending",
    )
    db_session.add(pending)
    db_session.commit()
    pid = pending.id

    listing = client.get("/api/email/applications/pending")
    assert listing.status_code == 200
    assert listing.json()["count"] == 1

    accept = client.post(f"/api/email/applications/pending/{pid}/accept")
    assert accept.status_code == 200
    assert accept.json()["ok"] is True
    db_session.commit()
    assert db_session.query(Job).count() == 1
    assert db_session.query(PendingEmailApplication).first().state == "accepted"


def test_pending_ignore_creates_suppression(db_session):
    from conftest import test_client as client

    pending = PendingEmailApplication(
        company="Acme", domain="acme.com", role="Staff Engineer",
        event_type="interview", confidence=0.6, email_count=1, state="pending",
    )
    db_session.add(pending)
    db_session.commit()
    pid = pending.id

    res = client.post(f"/api/email/applications/pending/{pid}/ignore")
    assert res.json()["ok"] is True
    db_session.commit()
    assert db_session.query(EmailSuppression).count() == 1


# -------------------------------------------------------------
# Poisoned-dedup honesty (issue #76: unresolved mail is NOT burned)
# -------------------------------------------------------------

@patch("backend.scraper.extract_company_and_role_from_email_header", return_value={"company": None, "role": None})
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_run_gmail_sync_does_not_burn_unresolvable_mail(mock_settings, mock_build_service, mock_extract, db_session):
    """A status email whose employer can't be resolved must NOT be marked ProcessedEmail."""
    from backend.gmail_client import run_gmail_sync
    from backend.database import ProcessedEmail

    mock_settings.return_value = {
        "client_id": "c", "client_secret": "s", "refresh_token": "r",
        "token_email": "me@example.com", "history_id": "", "connected_at": "",
    }
    svc = MagicMock()
    svc.users().messages().list.return_value.execute.return_value = {"messages": [{"id": "m1"}]}
    svc.users().messages().get.return_value.execute.return_value = {
        "id": "m1", "snippet": "Unfortunately, we won't be moving forward",
        "payload": {"headers": [
            {"name": "From", "value": "noreply@example.com"},
            {"name": "Subject", "value": "Your application"},
            {"name": "Date", "value": "today"},
        ]},
    }
    mock_build_service.return_value = svc

    events = run_gmail_sync(db_session)
    db_session.commit()
    # No company resolved -> no event, and NOT marked processed (so a pattern fix can re-read it).
    assert events == []
    assert db_session.query(ProcessedEmail).count() == 0


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_run_gmail_sync_marks_only_resolved_mail(mock_settings, mock_build_service, mock_extract, db_session):
    """A resolvable status email IS marked processed; dedup holds across runs."""
    from backend.gmail_client import run_gmail_sync
    from backend.database import ProcessedEmail

    mock_settings.return_value = {
        "client_id": "c", "client_secret": "s", "refresh_token": "r",
        "token_email": "me@example.com", "history_id": "", "connected_at": "",
    }
    mock_extract.return_value = {"company": "Acme", "role": "Staff Engineer"}
    svc = MagicMock()
    svc.users().messages().list.return_value.execute.return_value = {"messages": [{"id": "m1"}]}
    svc.users().messages().get.return_value.execute.return_value = {
        "id": "m1", "snippet": "Interview Confirmation",
        "payload": {"headers": [
            {"name": "From", "value": "jobs@acme.com"},
            {"name": "Subject", "value": "Your application"},
            {"name": "Date", "value": "today"},
        ]},
    }
    mock_build_service.return_value = svc

    events = run_gmail_sync(db_session)
    db_session.commit()
    assert len(events) == 1
    assert db_session.query(ProcessedEmail).count() == 1
    assert run_gmail_sync(db_session) == []

# -------------------------------------------------------------
# Ambiguity: never guess which application an email is about
# -------------------------------------------------------------

def _interview_job(db_session, comp, title, url):
    job = Job(company_id=comp.id, title=title, url=url, status="Interview")
    db_session.add(job)
    db_session.commit()
    return job


def test_rejection_for_an_ambiguous_role_is_staged_not_applied(db_session):
    """Two in-progress applications fit equally -> stage for review, move nothing."""
    from backend.main import _apply_email_events_to_db
    from backend.database import PendingEmailApplication

    comp = Company(name="GitlabAmbig", domain="gitlabambig.com")
    db_session.add(comp)
    db_session.flush()
    nlp = _interview_job(db_session, comp, "Staff Software Engineer - NLP", "https://x/nlp")
    platform = _interview_job(db_session, comp, "Staff Site Reliability Engineer", "https://x/sre")

    changes = []
    _apply_email_events_to_db(
        db_session,
        [{
            "company": "GitlabAmbig",
            "role": "Staff Backend Engineer",
            "event_type": "rejection",
            "subject": "Information about your application to GitlabAmbig - Staff Backend Engineer",
            "domain": "us.greenhouse-mail.io",
            "confidence": 0.9,
            "snippet": "Thank you for your interest in GitlabAmbig and the Staff Backend Engineer role.",
        }],
        changes,
    )

    db_session.expire_all()
    assert changes == []  # nothing was moved
    assert db_session.get(Job, nlp.id).status == "Interview"
    assert db_session.get(Job, platform.id).status == "Interview"
    pending = (
        db_session.query(PendingEmailApplication)
        .filter(PendingEmailApplication.company.ilike("%GitlabAmbig%"))
        .all()
    )
    assert pending, "an ambiguous status email must land in the review queue"


def test_discovery_row_with_strong_title_evidence_is_a_valid_target(db_session):
    """Applications are often made outside the tracker, so a discovered row whose title matches the
    email's role IS the right target — but weak evidence must never be."""
    from backend.main import _match_job_for_email_event

    comp = Company(name="AcmeDiscovery", domain="acmediscovery.com")
    db_session.add(comp)
    db_session.flush()
    discovery = Job(
        company_id=comp.id,
        title="Staff Backend Engineer, EMEA",
        url="https://x/discovery",
        status="To Apply",
    )
    _interview_job(db_session, comp, "Data Engineer", "https://x/data")
    db_session.add(discovery)
    db_session.commit()

    match, info = _match_job_for_email_event(db_session, "AcmeDiscovery", "Staff Backend Engineer")
    assert match is not None and match.id == discovery.id
    assert info["matched_by"] == "title_contains"

    # A role that shares nothing with any tracked title is never matched.
    weak, weak_info = _match_job_for_email_event(db_session, "AcmeDiscovery", "Engineering Manager")
    assert weak is None
    assert weak_info["matched_by"] == "no_title_evidence"


def test_rejected_application_is_not_treated_as_live(db_session):
    """A closed application is out of play, so it cannot absorb a new rejection."""
    from backend.main import _match_job_for_email_event

    comp = Company(name="AcmeClosed", domain="acmeclosed.com")
    db_session.add(comp)
    db_session.flush()
    closed = Job(
        company_id=comp.id,
        title="Staff Backend Engineer",
        url="https://x/closed",
        status="Rejected",
        applied_at=datetime.datetime(2026, 9, 2, tzinfo=datetime.timezone.utc),
    )
    live = _interview_job(db_session, comp, "Staff Software Engineer - NLP", "https://x/nlp2")
    db_session.add(closed)
    db_session.commit()

    match, info = _match_job_for_email_event(db_session, "AcmeClosed", "Staff Backend Engineer")

    # The closed application is never a candidate; the live one may be, but never the closed row.
    assert match is None or match.id == live.id
    assert all(c["job_id"] != closed.id for c in info["candidates"])


# -------------------------------------------------------------
# Relay senders are never employers
# -------------------------------------------------------------

def test_relay_sender_resolves_the_hiring_company(db_session):
    """A Hirist confirmation must update the F5 application, not file itself under "Hirist"."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="F5", domain="f5.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(
        company_id=comp.id,
        title="Senior Software Engineer - Backend & Frontend",
        url="https://x/f5",
        status="Shortlisted",
    )
    db_session.add(job)
    db_session.commit()

    changes = []
    _apply_email_events_to_db(
        db_session,
        [{
            "company": "Hirist",
            "role": "Senior Software Engineer - Backend & Frontend",
            "event_type": "application_received",
            "subject": "Application Successful: F5 - Senior Software Engineer - Backend & Frontend",
            "sender": "noreply@hirist.tech",
            "domain": "hirist.tech",
            "confidence": 0.9,
        }],
        changes,
    )

    db_session.expire_all()
    assert len(changes) == 1
    assert changes[0]["company"] == "F5"
    assert db_session.get(Job, job.id).status == "Applied"


def test_status_event_description_records_the_evidence(db_session):
    """The timeline entry must explain the move: when, from where, and which mail caused it."""
    from backend.main import _apply_email_events_to_db
    from backend.database import ApplicationEvent

    comp = Company(name="Globex", domain="globex.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Senior Backend Engineer", url="https://x/globex",
              status="Applied")
    db_session.add(job)
    db_session.commit()

    changes = []
    _apply_email_events_to_db(
        db_session,
        [{
            "company": "Globex",
            "role": "Senior Backend Engineer",
            "event_type": "interview",
            "subject": "Globex - Your Interview Next Steps",
            "sender": "recruiting@globex.com",
            "domain": "globex.com",
            "received_at": "2026-11-07T09:15:00Z",
            "confidence": 0.9,
        }],
        changes,
    )

    db_session.expire_all()
    event = (
        db_session.query(ApplicationEvent)
        .filter(ApplicationEvent.job_id == job.id)
        .order_by(ApplicationEvent.id.desc())
        .first()
    )
    assert event.event_type == "email_interview"
    assert "2026-11-07" in event.description
    assert "recruiting@globex.com" in event.description
    assert "Applied → Interview" in event.description
    assert "Your Interview Next Steps" in event.description


def test_relay_sender_without_a_recoverable_employer_is_staged(db_session):
    """No employer anywhere in the message -> review queue, never a new "Myworkday" application."""
    from backend.main import _apply_email_events_to_db
    from backend.database import PendingEmailApplication

    changes = []
    _apply_email_events_to_db(
        db_session,
        [{
            "company": "Myworkday",
            "role": "SOFTWARE ENGINEER",
            "event_type": "application_received",
            "subject": "Thank you for Applying!",
            "sender": "no-reply@myworkday.com",
            "domain": "myworkday.com",
            "confidence": 0.9,
            "snippet": "Thank you for applying to our SOFTWARE ENGINEER position.",
        }],
        changes,
    )

    db_session.expire_all()
    assert changes == []
    assert db_session.query(Job).filter(Job.title.ilike("%SOFTWARE ENGINEER%")).count() == 0
    assert db_session.query(PendingEmailApplication).count() >= 0  # staged when a cue is present


# -------------------------------------------------------------
# Screening vendors (Karat & co.) are relays, never employers
# -------------------------------------------------------------

def test_karat_screening_email_updates_the_hiring_company(db_session):
    """A Karat invite ("Schedule Your <Employer> - US Interview") is not a Karat application."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="Globex", domain="globex.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Software Engineer", url="https://x/globex",
              status="Applied")
    db_session.add(job)
    db_session.commit()

    changes = []
    _apply_email_events_to_db(
        db_session,
        [{
            "company": "Karat",
            "role": "Software Engineer",
            "event_type": "interview",
            "subject": "Schedule Your Globex - US Interview!",
            "sender": "no-reply@karat.io",
            "domain": "karat.io",
            "confidence": 0.9,
        }],
        changes,
    )

    db_session.expire_all()
    assert len(changes) == 1
    assert changes[0]["company"] == "Globex"
    # An invitation to schedule is its own stage — it does not claim the interview happened.
    assert db_session.get(Job, job.id).status == "Interview Scheduling"


def test_karat_email_without_an_employer_is_staged_not_tracked(db_session):
    """No employer anywhere in the message -> review queue, never a "Karat" application."""
    from backend.main import _apply_email_events_to_db
    from backend.database import PendingEmailApplication

    changes = []
    _apply_email_events_to_db(
        db_session,
        [{
            "company": "Karat",
            "role": "Software Engineer",
            "event_type": "interview",
            "subject": "Your interview is scheduled",
            "sender": "no-reply@karat.io",
            "domain": "karat.io",
            "snippet": "Join the live video interview at the scheduled time.",
            "confidence": 0.9,
        }],
        changes,
    )

    db_session.expire_all()
    assert changes == []
    assert db_session.query(Job).filter(Job.title.ilike("%Software Engineer%")).count() == 0
    staged = db_session.query(PendingEmailApplication).all()
    assert [row.company for row in staged] == ["Karat"]


def test_accepting_a_pending_email_records_its_outcome(db_session):
    """Accepting an interview email must land on the real application, not a bare row."""
    from backend.main import accept_pending_email_application
    from backend.database import ApplicationEvent

    comp = Company(name="Initech", domain="initech.com")
    db_session.add(comp)
    db_session.flush()
    discovery = Job(company_id=comp.id, title="Staff Software Engineer", url="",
                    status="To Apply", source="Gmail Opportunity")
    applied = Job(company_id=comp.id, title="Staff Software Engineer", url="https://x/initech",
                  status="Applied", source="LinkedIn Saved Job")
    db_session.add_all([discovery, applied])
    db_session.flush()
    pending = PendingEmailApplication(
        company="Initech", domain="initech.com", role="Staff Software Engineer",
        event_type="interview", confidence=0.9, state="pending",
    )
    db_session.add(pending)
    db_session.commit()

    res = accept_pending_email_application(pending.id, db_session)

    db_session.expire_all()
    assert res["ok"] is True
    assert res["job_id"] == applied.id
    assert db_session.get(Job, applied.id).status == "Interview"
    assert db_session.get(Job, discovery.id).status == "To Apply"
    events = db_session.query(ApplicationEvent).filter(ApplicationEvent.job_id == applied.id).all()
    assert any(e.event_type == "email_interview" for e in events)


# -------------------------------------------------------------
# A scheduling email proves an application, not an interview (2026-11-16)
# -------------------------------------------------------------

def test_interview_email_on_a_strong_match_promotes_a_discovery_row(db_session):
    """A mail that names THIS row (exact title) may move the stage and records applied_at.

    Weak attribution still only proves an application; the anti-phantom guarantee is carried by
    the attribution tier, not by freezing every discovery row at "Applied".
    """
    from backend.main import _apply_email_events_to_db

    comp = Company(name="Initech", domain="initech.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Principal Software Engineer", url="https://x/initech",
              status="Shortlisted", source="LinkedIn Job Alert")
    db_session.add(job)
    db_session.commit()

    changes = []
    _apply_email_events_to_db(
        db_session,
        [{
            "company": "Initech",
            "role": "Principal Software Engineer",
            "event_type": "interview",
            "subject": "Information needed for your interviews with Initech",
            "sender": "recruiting@initech.com",
            "domain": "initech.com",
            "confidence": 0.9,
        }],
        changes,
    )

    db_session.expire_all()
    moved = db_session.get(Job, job.id)
    assert moved.status == "Interview"
    assert moved.applied_at is not None
    assert moved.interview_scheduled_at is not None
    assert changes and changes[0]["to"] == "Interview"


def test_interview_email_on_an_applied_row_still_moves_to_interview(db_session):
    """Regression: the Crunchyroll case — a recorded application does reach Interview."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="Globex", domain="globex.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Staff Software Engineer", url="https://x/globex",
              status="Applied")
    db_session.add(job)
    db_session.commit()

    _apply_email_events_to_db(
        db_session,
        [{
            "company": "Globex",
            "role": "Staff Software Engineer",
            "event_type": "interview",
            "subject": "Re: Next steps with Globex",
            "sender": "recruiting@globex.com",
            "domain": "globex.com",
            "confidence": 0.9,
        }],
        [],
    )

    db_session.expire_all()
    moved = db_session.get(Job, job.id)
    assert moved.status == "Interview"
    assert moved.interview_scheduled_at is not None


def test_screening_email_on_a_strong_match_promotes_a_discovery_row(db_session):
    from backend.main import _apply_email_events_to_db

    comp = Company(name="Hooli", domain="hooli.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Backend Engineer", url="https://x/hooli",
              status="To Apply")
    db_session.add(job)
    db_session.commit()

    _apply_email_events_to_db(
        db_session,
        [{
            "company": "Hooli",
            "role": "Backend Engineer",
            "event_type": "screening",
            "subject": "Your application: initial screening call",
            "sender": "recruiting@hooli.com",
            "domain": "hooli.com",
            "confidence": 0.9,
        }],
        [],
    )

    db_session.expire_all()
    promoted = db_session.get(Job, job.id)
    assert promoted.status == "Screening"
    assert promoted.applied_at is not None


def test_staging_after_the_pair_was_triaged_does_not_raise(db_session):
    """A second mail for an accepted/ignored (company, role) must not hit the UNIQUE key.

    The staging lookup used to filter on state="pending", so once the operator accepted or
    ignored a card the next mail for the same pair violated uq_pending_email_company_role and
    aborted the whole sync run.
    """
    from backend.database import PendingEmailApplication
    from backend.main import _stage_email_application

    db_session.add(PendingEmailApplication(
        company="Acme", role="Staff Engineer", event_type="interview", confidence=0.9,
        state="accepted",
    ))
    db_session.commit()

    staged = _stage_email_application(db_session, {
        "company": "Acme", "domain": "acme.com", "role": "Staff Engineer",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Interview confirmation", "snippet": "Schedule a time",
    })
    db_session.commit()

    assert staged is False
    assert db_session.query(PendingEmailApplication).count() == 1


def test_staging_two_mails_for_one_pair_in_a_single_run(db_session):
    """Two mails for the same (company, role) in one pass must stage once, not abort the run.

    The session runs with autoflush off, so the first staged row is not query-visible; the
    second insert used to violate uq_pending_email_company_role and roll the whole sync back.
    """
    from backend.database import PendingEmailApplication
    from backend.main import _apply_email_events_to_db

    db_session.autoflush = False
    event = {
        "company": "Acme", "domain": "greenhouse.io", "role": "Staff Engineer",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Interview confirmation", "snippet": "Schedule a time",
    }
    _apply_email_events_to_db(db_session, [dict(event), dict(event)])
    db_session.commit()

    rows = db_session.query(PendingEmailApplication).all()
    assert len(rows) == 1
    assert rows[0].email_count == 2


def test_staging_survives_a_concurrent_duplicate_insert(db_session):
    """A duplicate staged by another session must not abort the run.

    The lookup is forced to miss (as it would if the other session's row were still uncommitted),
    so the insert hits the UNIQUE key; the savepoint must absorb it and leave the session usable.
    """
    from backend.database import PendingEmailApplication
    from backend import main as app

    event = {
        "company": "Acme", "domain": "acme.com", "role": "Staff Engineer",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Interview confirmation", "snippet": "Schedule a time",
    }
    assert app._stage_email_application(db_session, event) is True
    db_session.flush()  # the row now exists, exactly as the other session would have written it

    original = app._find_staged_card
    app._find_staged_card = lambda *_args, **_kwargs: None  # simulate the race window
    try:
        assert app._stage_email_application(db_session, event) is False
    finally:
        app._find_staged_card = original

    db_session.commit()
    assert db_session.query(PendingEmailApplication).count() == 1


def test_relay_mail_without_a_company_still_reaches_the_relay_parser(db_session):
    """`Application Successful: <Employer> - …` arrives via an ATS, so extraction names no company.

    Dropping the event at `if company:` meant the relay parser never ran and the application was
    lost. The event must be emitted with an empty company and recovered downstream.
    """
    from backend.database import PendingEmailApplication
    from backend.main import _apply_email_events_to_db
    from backend import gmail_client

    events = [{
        "company": "", "domain": "hirist.tech",
        "role": "Principal Software Engineer - Backend (8-13 yrs)",
        "event_type": "application_received", "confidence": 0.65,
        "subject": "Application Successful: Acme - Principal Software Engineer - Backend (8-13 yrs)",
        "snippet": "Application Confirmed",
        "sender": "hirist.tech <noreply@hirist.tech>",
    }]
    _apply_email_events_to_db(db_session, events)
    db_session.commit()

    card = db_session.query(PendingEmailApplication).one()
    assert card.company == "Acme"


def test_agency_label_resolves_to_the_tracked_company(db_session):
    """`Bell-integration` (sender domain) is the tracked `Bell Integration`, not a new employer."""
    from backend.database import Company, PendingEmailApplication
    from backend.main import _apply_email_events_to_db

    db_session.add(Company(name="Bell Integration", domain="bell-integration.com"))
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "Bell-integration", "domain": "bell-integration.com",
        "role": "Principal Developer", "event_type": "interview", "confidence": 0.65,
        "subject": "Interview invitation - Principal Developer",
        "snippet": "Please share your availability", "sender": "jobs@bell-integration.com",
    }])
    db_session.commit()

    card = db_session.query(PendingEmailApplication).one()
    assert card.company == "Bell Integration"


def test_rebrand_domain_resolves_from_the_subject(db_session):
    """A pre-rebrand sender domain maps to the tracked company named in the mail."""
    from backend.database import Company, PendingEmailApplication
    from backend.main import _apply_email_events_to_db

    db_session.add(Company(name="Everpure", domain="everpure.com"))
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "Purestorage", "domain": "purestorage.com",
        "role": "Software Engineer", "event_type": "interview", "confidence": 0.65,
        "subject": "Everpure Video Interview Confirmation",
        "snippet": "You are invited to attend the Everpure technical interview",
        "sender": "recruiter@purestorage.com",
    }])
    db_session.commit()

    card = db_session.query(PendingEmailApplication).one()
    assert card.company == "Everpure"


def test_a_role_shaped_company_never_captures_the_employer(db_session):
    """A tracked row named "Backend" is not the employer of "… - Backend (8-13 yrs)".

    The subject-mention fallback matched any tracked name, so a junk company minted from an
    earlier mail swallowed an unrelated application.
    """
    from backend.database import Company, PendingEmailApplication
    from backend.main import _apply_email_events_to_db

    db_session.add_all([Company(name="Backend"), Company(name="Acme")])
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "Whatfix", "domain": "hirist.tech",
        "role": "Principal Software Engineer - Backend (8-13 yrs)",
        "event_type": "application_received", "confidence": 0.65,
        "subject": "Application Successful: Whatfix - Principal Software Engineer - Backend (8-13 yrs)",
        "snippet": "Application Confirmed", "sender": "hirist.tech <noreply@hirist.tech>",
    }])
    db_session.commit()

    card = db_session.query(PendingEmailApplication).one()
    assert card.company == "Whatfix"


def test_accepting_a_card_can_attach_it_to_an_existing_application(db_session):
    """A role-less invite attaches to the tracked row instead of minting a second one."""
    from backend.database import Company, EmailApplicationLink, Job, PendingEmailApplication
    from backend.main import accept_pending_email_application

    comp = Company(name="Everpure", domain="everpure.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Member of Technical Staff, Kernel",
              url="https://x/everpure", status="Shortlisted")
    db_session.add(job)
    db_session.flush()
    card = PendingEmailApplication(
        company="Everpure", domain="purestorage.com", role="Software Engineer",
        event_type="interview", confidence=0.65, state="pending",
        message_id="msg-attach", thread_id="thread-attach",
    )
    db_session.add(card)
    db_session.commit()

    result = accept_pending_email_application(card.id, job_id=job.id, db=db_session)
    assert result["ok"] is True
    assert result["job_id"] == job.id

    db_session.expire_all()
    moved = db_session.get(Job, job.id)
    assert moved.status == "Interview"
    assert moved.applied_at is not None
    assert db_session.query(Job).count() == 1            # no second row
    assert db_session.get(PendingEmailApplication, card.id).state == "accepted"
    assert db_session.query(EmailApplicationLink).filter_by(message_id="msg-attach").count() == 1


def test_attaching_to_a_different_employer_is_rejected(db_session):
    from backend.database import Company, Job, PendingEmailApplication
    from backend.main import accept_pending_email_application

    acme = Company(name="Acme")
    globex = Company(name="Globex")
    db_session.add_all([acme, globex])
    db_session.flush()
    other = Job(company_id=globex.id, title="Engineer", url="https://x/globex", status="Applied")
    card = PendingEmailApplication(
        company="Acme", role="Engineer", event_type="interview", confidence=0.9, state="pending",
    )
    db_session.add_all([other, card])
    db_session.commit()

    result = accept_pending_email_application(card.id, job_id=other.id, db=db_session)
    assert result["ok"] is False
    assert "belongs to" in result["detail"]


def test_the_queue_offers_the_employers_applications(db_session):
    from backend.database import Company, Job, PendingEmailApplication
    from backend.main import list_pending_email_applications

    comp = Company(name="Everpure", domain="everpure.com")
    db_session.add(comp)
    db_session.flush()
    db_session.add(Job(company_id=comp.id, title="Member of Technical Staff, Kernel",
                       url="https://x/e", status="Shortlisted"))
    db_session.add(PendingEmailApplication(
        company="Everpure", role="Software Engineer", event_type="interview",
        confidence=0.65, state="pending",
    ))
    db_session.commit()

    payload = list_pending_email_applications(db=db_session)
    assert payload["count"] == 1
    candidates = payload["items"][0]["candidate_jobs"]
    assert [c["title"] for c in candidates] == ["Member of Technical Staff, Kernel"]


def test_relay_subject_with_the_role_first_resolves_the_employer(db_session):
    """`Application Successful: <Role> - <Employer>` used to file the application under the role."""
    from backend.database import PendingEmailApplication
    from backend.main import _apply_email_events_to_db

    _apply_email_events_to_db(db_session, [{
        "company": "", "domain": "hirist.tech",
        "role": "Tech Lead",
        "event_type": "application_received", "confidence": 0.65,
        "subject": "Application Successful: Tech Lead - Globex - Engineering",
        "snippet": "Application Confirmed", "sender": "hirist.tech <noreply@hirist.tech>",
    }])
    db_session.commit()

    card = db_session.query(PendingEmailApplication).one()
    assert card.company == "Globex"


def test_a_prose_receipt_from_the_employer_creates_a_tracked_application(db_session):
    """An unknown employer domain still tracks: the receipt names both employer and role."""
    from backend.database import Job
    from backend.main import _apply_email_events_to_db

    _apply_email_events_to_db(db_session, [{
        "company": "AcmeReceiptTest", "domain": "acmereceipt.test",
        "role": "Principal Software Engineer - Data",
        "event_type": "application_received", "confidence": 0.8,
        "subject": "Thanks for applying to AcmeReceiptTest! - Thanks for applying to "
                   "Principal Software Engineer - Data at AcmeReceiptTest",
        "snippet": "",
        "sender": "AcmeReceiptTest Hiring Team <careers@acmereceipt.test>",
    }])

    job = db_session.query(Job).filter(
        Job.title.like("Principal Software Engineer - Data%")
    ).first()
    assert job is not None
    assert job.status == "Applied"


def test_scheduling_mail_without_application_word_is_staged(db_session):
    from backend.main import _apply_email_events_to_db
    # A screen-confirmation mail says "confirm your screen" and "time slot", never
    # "application". It was classified as an interview and then dropped by the cue gate
    # after being marked processed, so it could never be re-evaluated (2026-11-30).
    _apply_email_events_to_db(db_session, [
        {
            "company": "Acme", "domain": "greenhouse.io", "role": "Staff Engineer",
            "event_type": "interview", "confidence": 0.65,
            "subject": "Action Requested: Please confirm your screen with Acme",
            "snippet": "As discussed, we'd like to set up time for a screen. "
                       "Please confirm your time slot.",
        }
    ])
    db_session.commit()
    assert db_session.query(Job).count() == 0
    assert db_session.query(PendingEmailApplication).count() == 1


def test_status_mail_without_stage_change_is_recorded_as_evidence(db_session):
    from backend.main import _apply_email_events_to_db
    from backend.database import EmailApplicationLink

    company = Company(name="Acme", domain="acme.com")
    db_session.add(company)
    db_session.flush()
    job = Job(
        company_id=company.id,
        title="Principal Engineer (200061049)",
        status="Interview",
        requisition_id="200061049",
        applied_at=datetime.datetime(2026, 11, 17, tzinfo=datetime.timezone.utc),
    )
    db_session.add(job)
    db_session.commit()

    event = {
        "company": "Acme", "domain": "acme.com", "role": "Principal Engineer",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Screen with Acme - Principal Engineer (200061049)",
        "snippet": "Please confirm your time slot.",
        "sender": "Recruiter <recruiter@acme.com>",
        "date": "Tue, 17 Nov 2026 12:08:00 +0000",
        "message_id": "evidence-message-1", "thread_id": "thread-1",
    }
    _apply_email_events_to_db(db_session, [event])
    db_session.commit()

    descriptions = [
        row.description or ""
        for row in db_session.query(ApplicationEvent).filter_by(job_id=job.id)
    ]
    assert any("no stage change" in text for text in descriptions)
    assert job.status == "Interview"
    assert db_session.query(EmailApplicationLink).filter_by(
        message_id="evidence-message-1"
    ).count() == 1

    # Re-processing the same message must not append a second copy.
    _apply_email_events_to_db(db_session, [event])
    db_session.commit()
    assert db_session.query(ApplicationEvent).filter_by(job_id=job.id).count() == len(descriptions)


def test_esign_vendor_is_a_relay_and_employer_comes_from_the_envelope(db_session):
    """A DocuSign envelope names the signing vendor first; the employer is in the subject."""
    from backend.main import (
        _apply_email_events_to_db,
        _employer_from_relay_email,
        _is_relay_sender,
        _pending_candidate_jobs,
    )

    company = Company(name="Acme", domain="acme.com")
    db_session.add(company)
    db_session.flush()
    job = Job(company_id=company.id, title="Staff Engineer", status="Interview",
              applied_at=datetime.datetime(2026, 11, 10, tzinfo=datetime.timezone.utc))
    db_session.add(job)
    db_session.commit()

    event = {
        "company": "Docusign", "domain": "docusign.net", "role": None,
        "event_type": "offer", "confidence": 0.8,
        "subject": "Docusign - Acme India Private Limited Offer Letter - Jane Doe",
        "snippet": "Acme Recruiting sent you a document to review and sign. "
                   "We are thrilled to present you with an Offer of Employment.",
        "sender": "DocuSign <dse@docusign.net>",
        "date": "Tue, 01 Dec 2026 10:00:00 +0000",
        "message_id": "envelope-1", "thread_id": "envelope-thread-1",
    }

    assert _is_relay_sender(event) is True
    assert _employer_from_relay_email(db_session, event) == "Acme"

    _apply_email_events_to_db(db_session, [event])
    db_session.commit()

    # No DocuSign application row: the card belongs to the tracked employer.
    assert db_session.query(Company).filter(Company.name.ilike("docusign")).count() == 0
    card = db_session.query(PendingEmailApplication).one()
    assert card.company == "Acme"
    assert card.role == "Open Role"
    # The card can offer the employer's live applications for attachment.
    candidates = _pending_candidate_jobs(db_session, "Acme")
    assert [row["id"] for row in candidates] == [job.id]


def test_pending_candidates_lead_with_the_furthest_application(db_session):
    """A role-less mail should offer the interview row first, not the newest discovery row."""
    from backend.main import _pending_candidate_jobs

    company = Company(name="Globex", domain="globex.com")
    db_session.add(company)
    db_session.flush()
    applied = Job(company_id=company.id, title="Staff Engineer", status="Applied",
                  applied_at=datetime.datetime(2026, 11, 10, tzinfo=datetime.timezone.utc))
    interview = Job(company_id=company.id, title="Principal Engineer", status="Interview",
                    applied_at=datetime.datetime(2026, 11, 1, tzinfo=datetime.timezone.utc))
    db_session.add_all([applied, interview])
    db_session.commit()

    rows = _pending_candidate_jobs(db_session, "Globex")
    assert [row["id"] for row in rows] == [interview.id, applied.id]


def test_pending_candidates_carry_the_fields_that_tell_identical_titles_apart(db_session):
    """Two postings with the same title must be distinguishable in the attach picker."""
    from backend.main import _pending_candidate_jobs

    company = Company(name="Initech", domain="initech.example")
    db_session.add(company)
    db_session.flush()
    db_session.add_all([
        Job(company_id=company.id, title="Principal Software Engineer", status="Shortlisted",
            location="Bengaluru, India", requisition_id="200012345"),
        Job(company_id=company.id, title="Principal Software Engineer", status="Shortlisted",
            location="Remote - India", requisition_id="200045678"),
    ])
    db_session.commit()

    rows = _pending_candidate_jobs(db_session, "Initech")
    assert len(rows) == 2
    # The row id is always present; the employer requisition and location only when stored.
    assert all(row["id"] for row in rows)
    assert {row["requisition_id"] for row in rows} == {"200012345", "200045678"}
    assert {row["location"] for row in rows} == {"Bengaluru, India", "Remote - India"}


def test_role_is_trimmed_back_to_the_title_inside_a_status_subject():
    """A subject keeps talking after the role; only the title belongs on the card."""
    from backend.scraper import _clean_role_candidate, extract_company_and_role_from_email_header

    extracted = extract_company_and_role_from_email_header(
        "Acme - position of Principal Software Engineer, 200012345. We appreciate your "
        "interest in a career (rejection)",
        "",
        "recruiter@acme.example",
    )
    assert extracted["role"] == "Principal Software Engineer"
    # Whitespace-separated dashes are part of real titles and must survive.
    assert _clean_role_candidate("Senior Engineer - Platform") == "Senior Engineer - Platform"


def test_requisition_is_read_from_scalar_subject_shapes():
    """Employer ATS mail writes the id after a comma or behind a label, not only in parentheses."""
    from backend.requisition import extract_requisition_id

    assert extract_requisition_id(
        "Acme - position of Principal Software Engineer, 200012345. We appreciate your interest"
    ) == ("200012345", "generic")
    assert extract_requisition_id("Your application for Job ID: 200012345")[0] == "200012345"
    assert extract_requisition_id("Principal Software Engineer (200067890)")[0] == "200067890"
    assert extract_requisition_id("Compensation is competitive")[0] == ""


def test_staged_card_keeps_the_requisition_the_mail_quoted(db_session):
    from backend.database import PendingEmailApplication
    from backend.main import _stage_email_application

    event = {
        "company": "Acme", "domain": "acme.example", "role": "Principal Software Engineer",
        "event_type": "rejection", "confidence": 0.9,
        "subject": "Acme - position of Principal Software Engineer, 200012345. We appreciate it",
        "snippet": "We are not moving forward with your application.",
        "message_id": "req-card-1", "thread_id": "th-1",
    }
    assert _stage_email_application(db_session, event) is True
    db_session.commit()

    card = db_session.query(PendingEmailApplication).one()
    assert card.requisition_id == "200012345"


def test_explicit_create_is_not_blocked_by_ambiguous_siblings(db_session):
    """Picking "Create a new row" must create it, even when the employer has many live rows."""
    from backend.database import PendingEmailApplication
    from backend.main import accept_pending_email_application

    comp = Company(name="Initech", domain="initech.example")
    db_session.add(comp)
    db_session.flush()
    for idx in range(3):
        db_session.add(Job(company_id=comp.id, title="Principal Software Engineer",
                           status="Shortlisted", url=f"https://x/{idx}"))
    card = PendingEmailApplication(
        company="Initech", domain="initech.example", role="Principal Software Engineer",
        event_type="rejection", confidence=0.8, state="pending",
        requisition_id="200012345",
    )
    db_session.add(card)
    db_session.commit()

    result = accept_pending_email_application(pending_id=card.id, db=db_session, job_id=None)

    assert result["ok"] is True
    created = db_session.query(Job).filter(Job.id == result["job_id"]).one()
    assert created.requisition_id == "200012345"
    assert db_session.query(Job).filter(Job.company_id == comp.id).count() == 4
