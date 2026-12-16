import json
import datetime
import pytest
from unittest.mock import patch, MagicMock
from fastapi.testclient import TestClient

from backend.main import app
from backend.config import API_KEY
from backend.database import get_db, Company, CompanyAlias, CompanyChannel, Job, Resume, ApplicationEvent, OperationLog
from backend.scraper import (
    check_greenhouse_application_status,
    probe_greenhouse_job_active,
    probe_job_url_active,
    probe_lever_job_active,
    probe_smartrecruiters_job_active,
)
from backend.playwright_app import (
    normalize_hirist_status,
    scan_and_sync_hirist_applications,
    sync_email_application_events
)

client = TestClient(app)

# -------------------------------------------------------------
# Unit Tests: Greenhouse Application Status & Active Probe
# -------------------------------------------------------------

@patch("backend.scraper.requests.get")
def test_check_greenhouse_application_status_active(mock_get):
    """Verifies that check_greenhouse_application_status parses candidate confirmation status pages."""
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.text = """
    <html>
      <head><title>Application Status | Datadog</title></head>
      <body>
        <div class="application-status">
          <h2>Application Status: In Review</h2>
          <div class="job-title">Staff Backend Engineer</div>
          <div class="company-name">Datadog</div>
          <span class="submitted-date">Submitted on September 12, 2026</span>
        </div>
      </body>
    </html>
    """
    mock_get.return_value = mock_resp

    res = check_greenhouse_application_status("https://boards.greenhouse.io/application_status?token=test_token_123")
    assert res["is_active"] is True
    assert "In Review" in res["status"]
    assert "Staff Backend Engineer" in res.get("job_title", "")
    assert "Datadog" in res.get("company", "")

@patch("backend.scraper.requests.get")
def test_check_greenhouse_application_status_closed(mock_get):
    """Verifies that check_greenhouse_application_status detects closed or rejected positions."""
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.text = """
    <html>
      <body>
        <div class="status-banner">
          <h1>This position is no longer accepting applications</h1>
          <p>Thank you for your interest in Airbnb.</p>
        </div>
      </body>
    </html>
    """
    mock_get.return_value = mock_resp

    res = check_greenhouse_application_status("https://boards.greenhouse.io/application_status?token=closed_token_456")
    assert res["is_active"] is False
    assert any(k in res["status"].lower() for k in ["closed", "no longer accepting", "inactive"])

@patch("backend.scraper.may_fetch", return_value=True)
@patch("backend.scraper.requests.get")
def test_probe_greenhouse_job_active_api_success(mock_get, _mock_may_fetch):
    """Verifies that probe_greenhouse_job_active confirms active requisition via Public Board API."""
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {"id": 12345, "title": "Senior Infrastructure Engineer"}
    mock_get.return_value = mock_resp

    url = "https://boards.greenhouse.io/stripe/jobs/12345"
    assert probe_greenhouse_job_active(url) is True

@patch("backend.scraper.may_fetch", return_value=True)
@patch("backend.scraper.requests.get")
def test_probe_greenhouse_job_active_api_closed(mock_get, _mock_may_fetch):
    """Verifies that probe_greenhouse_job_active flags closed requisition when API returns 404."""
    mock_resp = MagicMock()
    mock_resp.status_code = 404
    mock_get.return_value = mock_resp

    url = "https://boards.greenhouse.io/stripe/jobs/99999"
    assert probe_greenhouse_job_active(url) is False

# -------------------------------------------------------------
# Unit Tests: Hirist Candidate Applications Scraping
# -------------------------------------------------------------

def test_scan_and_sync_hirist_applications_mocked_dom():
    """Verifies that scan_and_sync_hirist_applications extracts applications and normalizes recruiter pipeline statuses."""
    mock_p = MagicMock()
    mock_context = MagicMock()
    mock_page = MagicMock()
    mock_p.chromium.launch_persistent_context.return_value = mock_context
    mock_context.new_page.return_value = mock_page
    mock_context.pages = [mock_page]

    # Mock cards on page
    card1 = MagicMock()
    card1.inner_text.return_value = "Senior Backend Engineer\nSwiggy\nBengaluru\nInterview Scheduled\nApplied on 10 Sep 2026"
    title_el1 = MagicMock()
    title_el1.inner_text.return_value = "Senior Backend Engineer"
    title_el1.get_attribute.return_value = "https://www.hirist.tech/j/swiggy-senior-backend-123.html"
    comp_el1 = MagicMock()
    comp_el1.inner_text.return_value = "Swiggy"
    status_el1 = MagicMock()
    status_el1.inner_text.return_value = "Interview Scheduled"
    loc_el1 = MagicMock()
    loc_el1.inner_text.return_value = "Bengaluru"
    card1.query_selector.side_effect = lambda sel: {
        "a[href*='/j/'], a.job-title, h2 a, a": title_el1,
        ".company-name, .employer-name, .comp-name, div[class*='company'], span[class*='company']": comp_el1,
        ".status-badge, .status-text, [class*='status'], [class*='badge'], span[class*='pipeline']": status_el1,
        ".location, .job-location, span[class*='location']": loc_el1
    }.get(sel, None)

    card2 = MagicMock()
    card2.inner_text.return_value = "Lead Platform Engineer\nRazorpay\nBengaluru\nNot Shortlisted\nApplied on 05 Sep 2026"
    title_el2 = MagicMock()
    title_el2.inner_text.return_value = "Lead Platform Engineer"
    title_el2.get_attribute.return_value = "https://www.hirist.tech/j/razorpay-lead-platform-456.html"
    comp_el2 = MagicMock()
    comp_el2.inner_text.return_value = "Razorpay"
    status_el2 = MagicMock()
    status_el2.inner_text.return_value = "Not Shortlisted"
    loc_el2 = MagicMock()
    loc_el2.inner_text.return_value = "Bengaluru"
    card2.query_selector.side_effect = lambda sel: {
        "a[href*='/j/'], a.job-title, h2 a, a": title_el2,
        ".company-name, .employer-name, .comp-name, div[class*='company'], span[class*='company']": comp_el2,
        ".status-badge, .status-text, [class*='status'], [class*='badge'], span[class*='pipeline']": status_el2,
        ".location, .job-location, span[class*='location']": loc_el2
    }.get(sel, None)

    mock_page.query_selector_all.return_value = [card1, card2]
    mock_page.query_selector.return_value = None  # No Next button to break pagination

    results = scan_and_sync_hirist_applications(mock_p, headless=True, max_pages=1, page=mock_page)
    assert len(results) == 2
    
    assert results[0]["title"] == "Senior Backend Engineer"
    assert results[0]["company"] == "Swiggy"
    assert results[0]["status"] == "Interview"
    assert "swiggy" in results[0]["url"]

    assert results[1]["title"] == "Lead Platform Engineer"
    assert results[1]["company"] == "Razorpay"
    assert results[1]["status"] == "Rejected"

# -------------------------------------------------------------
# Unit Tests: Email Status Events Sync
# -------------------------------------------------------------

@patch("backend.playwright_app.scan_gmail_for_job_alerts")
def test_sync_email_application_events(mock_scan_gmail):
    """Verifies that sync_email_application_events extracts recruiter decision events from parsed emails."""
    mock_scan_gmail.return_value = [
        {
            "sender": "no-reply@greenhouse.io",
            "subject": "Interview with Stripe for Senior Software Engineer",
            "snippet": "We would like to invite you to schedule your technical phone screen.",
            "classification": "interview",
            "date": "2026-09-18"
        },
        {
            "sender": "jobs@datadoghq.com",
            "subject": "Update regarding your application at Datadog",
            "snippet": "Unfortunately, we have decided to pursue other candidates at this time.",
            "classification": "rejection",
            "date": "2026-09-17"
        },
        {
            "sender": "alerts@google.com",
            "subject": "3 new jobs for Software Engineer",
            "snippet": "Daily digest of open jobs",
            "classification": "job_alert",
            "date": "2026-09-19"
        }
    ]

    mock_p = MagicMock()
    events = sync_email_application_events(mock_p, headless=True)
    assert len(events) == 2
    
    stripe_event = next(e for e in events if "Stripe" in e["company"])
    assert stripe_event["event_type"] == "interview"
    assert "Senior Software Engineer" in stripe_event["role"]

    datadog_event = next(e for e in events if "Datadog" in e["company"])
    assert datadog_event["event_type"] == "rejection"

# -------------------------------------------------------------
# Integration Tests: External Applications Sync API Endpoint
# -------------------------------------------------------------

from conftest import test_client as client, TestingSessionLocal

@patch("backend.main.sync_playwright")
@patch("backend.main.sync_email_application_events")
@patch("backend.main.scan_and_sync_hirist_applications")
@patch("backend.main.probe_greenhouse_job_active")
def test_api_sync_external_applications_lifecycle(mock_probe_gh, mock_scan_hirist, mock_sync_email, mock_sync_pw):
    """Verifies end-to-end POST /api/applications/sync-external endpoint lifecycle and DB updates."""
    mock_p_ctx = MagicMock()
    mock_sync_pw.return_value.__enter__.return_value = mock_p_ctx
    # Setup test DB entities
    db = TestingSessionLocal()
    comp = None
    job = None
    razorpay_job = None
    try:
        # Create test company and applied job
        comp = Company(name="Swiggy", domain="swiggy.com", careers_url="https://careers.swiggy.com")
        db.add(comp)
        db.flush()

        job = Job(
            company_id=comp.id,
            title="Senior Backend Engineer",
            description="Swiggy backend opening",
            url="https://www.hirist.tech/j/swiggy-senior-backend-123.html",
            location="Bengaluru",
            source="Direct",
            source_type="Hirist",
            status="Applied",
            match_score=85.0
        )
        db.add(job)
        db.commit()

        # Mock Hirist returning updated status for Swiggy, plus a new job for Razorpay
        mock_scan_hirist.return_value = [
            {
                "title": "Senior Backend Engineer",
                "company": "Swiggy",
                "status": "Interview",
                "raw_status": "Interview Scheduled",
                "applied_date": "2026-09-10",
                "url": "https://www.hirist.tech/j/swiggy-senior-backend-123.html",
                "location": "Bengaluru"
            },
            {
                "title": "Staff Platform Engineer",
                "company": "Razorpay",
                "status": "Applied",
                "raw_status": "Applied",
                "applied_date": "2026-09-14",
                "url": "https://www.hirist.tech/j/razorpay-staff-platform-999.html",
                "location": "Bengaluru"
            }
        ]

        # Mock email events
        mock_sync_email.return_value = []
        mock_probe_gh.return_value = True

        headers = {
            "X-API-Key": API_KEY,
            "Origin": "chrome-extension://abcdefghijklmnopqrstuvwxyz"
        }
        payload = {
            "sources": ["hirist", "greenhouse", "gmail"],
            "max_pages": 5,
            "headless": True
        }

        res = client.post("/api/applications/sync-external", json=payload, headers=headers)
        assert res.status_code == 200
        data = res.json()
        assert data["hirist_checked"] == 2
        assert data["hirist_updated"] >= 1
        assert data["hirist_ingested"] >= 1

        # Verify DB status update on existing Swiggy job
        db.refresh(job)
        assert job.status == "Interview"
        
        # Verify ApplicationEvent log exists
        events = db.query(ApplicationEvent).filter(ApplicationEvent.job_id == job.id).all()
        assert any("Hirist" in e.description for e in events)

        # Verify Razorpay job was newly ingested
        razorpay_job = db.query(Job).filter(Job.title.ilike("%Staff Platform Engineer%")).first()
        assert razorpay_job is not None
        assert razorpay_job.status == "Applied"
        assert razorpay_job.source_type == "Hirist"

    finally:
        # Cleanup
        job_ids = []
        if job and job.id:
            job_ids.append(job.id)
        if razorpay_job and razorpay_job.id:
            job_ids.append(razorpay_job.id)

        if job_ids:
            db.query(ApplicationEvent).filter(ApplicationEvent.job_id.in_(job_ids)).delete(synchronize_session=False)
            db.query(Job).filter(Job.id.in_(job_ids)).delete(synchronize_session=False)

        db.query(Company).filter(Company.name.in_(["Swiggy", "Razorpay"])).delete(synchronize_session=False)
        db.commit()

@patch("backend.main.sync_playwright")
@patch("backend.main.sync_email_application_events")
def test_gmail_sync_is_opt_in(mock_sync_email, mock_sync_pw):
    """Gmail inbox scanning only runs when explicitly requested AND the opt-in flag is enabled."""
    mock_sync_pw.return_value.__enter__.return_value = MagicMock()
    mock_sync_email.return_value = []

    # Default: requested but flag disabled -> never scans Gmail
    res = client.post("/api/applications/sync-external", json={"sources": ["gmail"]})
    assert res.status_code == 200
    mock_sync_email.assert_not_called()

    # Enable the opt-in feature -> Gmail scan runs
    client.put("/api/preferences", json={"features": {"gmail_sync": True}})
    res = client.post("/api/applications/sync-external", json={"sources": ["gmail"]})
    assert res.status_code == 200
    mock_sync_email.assert_called_once()


def test_gmail_query_is_narrow():
    from backend.gmail_client import GMAIL_QUERY
    assert "newer_than:90d" in GMAIL_QUERY
    assert "from:greenhouse.io" in GMAIL_QUERY
    assert "subject:interview" in GMAIL_QUERY
    # Recruiter outreach (LinkedIn message notifications) is in scope; the alert digests are
    # not — they have their own pass so they cannot starve the status window.
    assert "from:hit-reply@linkedin.com" in GMAIL_QUERY
    assert "-from:jobalerts-noreply@linkedin.com" in GMAIL_QUERY
    # All-mail widening: the window covers the full application lifecycle and the
    # major ATS sender domains are included alongside the subject keywords.
    assert "from:workday.com" in GMAIL_QUERY
    assert "from:icims.com" in GMAIL_QUERY
    assert "from:taleo.net" in GMAIL_QUERY
    assert "from:workable.com" in GMAIL_QUERY
    # The query must stay narrow (sender/subject terms only) — no label-less sweep.
    assert "label:" not in GMAIL_QUERY


def test_gmail_list_message_ids_uses_narrow_query_and_caps_pages():
    from backend.gmail_client import list_message_ids, GMAIL_QUERY
    svc = MagicMock()
    svc.users().messages().list.return_value.execute.return_value = {"messages": [{"id": "m1"}, {"id": "m2"}]}
    ids = list_message_ids(svc, max_pages=2)
    assert ids == ["m1", "m2"]
    kwargs = svc.users().messages().list.call_args.kwargs
    assert kwargs["q"] == GMAIL_QUERY
    assert kwargs["maxResults"] > 0


def test_gmail_fetch_metadata_is_metadata_format():
    from backend.gmail_client import fetch_message_metadata
    svc = MagicMock()
    svc.users().messages().get.return_value.execute.return_value = {
        "id": "m1", "snippet": "Unfortunately, we won't be moving forward",
        "payload": {"headers": [
            {"name": "From", "value": "Stripe <jobs@stripe.com>"},
            {"name": "Subject", "value": "Your application"},
            {"name": "Date", "value": "Mon, 1 Sep"},
        ]},
    }
    meta = fetch_message_metadata(svc, "m1")
    assert meta["subject"] == "Your application"
    assert "stripe.com" in meta["sender"]
    assert svc.users().messages().get.call_args.kwargs["format"] == "metadata"


def test_build_service_clears_token_on_invalid_grant():
    from backend import gmail_client

    class _RefreshError(Exception):
        pass

    with patch.object(gmail_client, "_require_google_libs"), \
         patch.object(
             gmail_client,
             "_credentials",
             side_effect=_RefreshError("invalid_grant: Token has been expired or revoked."),
         ), \
         patch("backend.config.save_gmail_settings") as mock_save:
        with pytest.raises(RuntimeError, match="invalid_grant"):
            gmail_client.build_service("cid", "secret", "dead-token")
    mock_save.assert_called_once()
    kwargs = mock_save.call_args.kwargs
    assert kwargs["refresh_token"] == ""
    # The reason must be persisted so the UI can say "needs reconnect (expired <date>)"
    # instead of a bare "not connected".
    assert kwargs["token_expired_at"]
    assert "invalid_grant" in kwargs["last_error"]


def test_build_service_reraises_non_invalid_grant():
    from backend import gmail_client

    with patch.object(gmail_client, "_require_google_libs"), \
         patch.object(gmail_client, "_credentials", side_effect=RuntimeError("network down")), \
         patch("backend.config.save_gmail_settings") as mock_save:
        with pytest.raises(RuntimeError, match="network down"):
            gmail_client.build_service("cid", "secret", "tok")
    mock_save.assert_not_called()


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_run_gmail_sync_classifies_and_dedups(mock_settings, mock_build_service, mock_extract, db_session):
    from backend.gmail_client import run_gmail_sync
    from backend.database import ProcessedEmail

    mock_settings.return_value = {
        "client_id": "c", "client_secret": "s", "refresh_token": "r",
        "token_email": "me@example.com", "history_id": "", "connected_at": "",
    }
    mock_extract.return_value = {"company": "Stripe", "role": "Staff Engineer"}

    svc = MagicMock()
    svc.users().messages().list.return_value.execute.return_value = {"messages": [{"id": "m1"}]}
    svc.users().messages().get.return_value.execute.return_value = {
        "id": "m1", "snippet": "Unfortunately, we won't be moving forward",
        "payload": {"headers": [
            {"name": "From", "value": "Stripe <jobs@stripe.com>"},
            {"name": "Subject", "value": "Your application"},
            {"name": "Date", "value": "today"},
        ]},
    }
    mock_build_service.return_value = svc

    events = run_gmail_sync(db_session)
    db_session.commit()
    assert len(events) == 1
    assert events[0]["event_type"] == "rejection"
    assert events[0]["company"] == "Stripe"
    assert db_session.query(ProcessedEmail).count() == 1

    # Second run must dedup (message already processed)
    assert run_gmail_sync(db_session) == []


def test_api_sync_external_unauthorized():
    """Verifies that unauthorized requests without an API key are rejected with 401."""
    headers = {
        "Origin": "https://unauthorized-domain.com",
        "Sec-Fetch-Site": "cross-site"
    }
    payload = {"sources": ["hirist"]}
    res = client.post("/api/applications/sync-external", json=payload, headers=headers)
    assert res.status_code == 401


# -------------------------------------------------------------
# Unit Tests: Gmail opportunities + full application status mapping
# -------------------------------------------------------------

@patch("backend.scraper.parse_google_alerts_digest", return_value=[])
@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_run_gmail_sync_returns_opportunities(mock_settings, mock_build_service, mock_extract, mock_digest, db_session):
    """Job-alert emails without an application must surface as 'opportunity' events."""
    from backend.gmail_client import run_gmail_sync

    mock_settings.return_value = {
        "client_id": "c", "client_secret": "s", "refresh_token": "r",
        "token_email": "me@example.com", "history_id": "", "connected_at": "",
    }
    mock_extract.return_value = {"company": "Google", "role": "Staff Software Engineer"}

    svc = MagicMock()
    svc.users().messages().list.return_value.execute.return_value = {"messages": [{"id": "m1"}]}
    svc.users().messages().get.return_value.execute.return_value = {
        "id": "m1", "snippet": "3 new jobs matching your profile at Google.",
        "payload": {"headers": [
            {"name": "From", "value": "Google Alerts <googlealerts-noreply@google.com>"},
            {"name": "Subject", "value": "Daily Job Alert"},
            {"name": "Date", "value": "today"},
        ]},
    }
    mock_build_service.return_value = svc

    events = run_gmail_sync(db_session)
    assert len(events) == 1
    assert events[0]["event_type"] == "opportunity"
    assert events[0]["company"] == "Google"
    assert events[0]["role"] == "Staff Software Engineer"


def test_apply_email_events_updates_all_application_statuses(db_session):
    """application_received/screening/offer/rejection must map to the pipeline, role-aware."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="AcmeStatusTest", domain="acmestatustest.com")
    db_session.add(comp)
    db_session.flush()
    backend_job = Job(company_id=comp.id, title="Senior Backend Engineer", url="https://x/se", status="Shortlisted")
    other_job = Job(company_id=comp.id, title="Product Designer", url="https://x/pd", status="Shortlisted")
    db_session.add_all([backend_job, other_job])
    db_session.commit()

    _apply_email_events_to_db(db_session, [
        {"company": "AcmeStatusTest", "role": "Senior Backend Engineer",
         "event_type": "application_received", "subject": "Thanks for applying"}
    ])
    db_session.refresh(backend_job)
    db_session.refresh(other_job)
    assert backend_job.status == "Applied"
    assert other_job.status == "Shortlisted"  # role-aware: the other role is untouched

    _apply_email_events_to_db(db_session, [
        {"company": "AcmeStatusTest", "role": "Senior Backend Engineer",
         "event_type": "screening", "subject": "Initial screening"}
    ])
    db_session.refresh(backend_job)
    assert backend_job.status == "Screening"

    _apply_email_events_to_db(db_session, [
        {"company": "AcmeStatusTest", "role": "Senior Backend Engineer",
         "event_type": "offer", "subject": "Your offer"}
    ])
    db_session.refresh(backend_job)
    assert backend_job.status == "Offered"

    _apply_email_events_to_db(db_session, [
        {"company": "AcmeStatusTest", "role": "Senior Backend Engineer",
         "event_type": "rejection", "subject": "Update"}
    ])
    db_session.refresh(backend_job)
    assert backend_job.status == "Rejected"


def test_email_posting_closure_is_closed_not_rejected(db_session):
    """A mail that reports the posting closed must not count as an employer rejection."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="InitechClosure", domain="initechclosure.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Staff Backend Engineer", url="https://x/close",
              status="Applied")
    db_session.add(job)
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "InitechClosure", "role": "Staff Backend Engineer",
        "event_type": "rejection", "confidence": 0.95,
        "subject": "Update on your application",
        "snippet": "This position has been closed and we are no longer accepting applications.",
    }])
    db_session.refresh(job)
    assert job.status == "Closed"
    assert job.rejected_at is None

    _apply_email_events_to_db(db_session, [{
        "company": "InitechClosure", "role": "Staff Backend Engineer",
        "event_type": "rejection", "confidence": 0.95,
        "subject": "Update on your application",
        "snippet": "Unfortunately we have decided to pursue other candidates.",
    }])
    db_session.refresh(job)
    assert job.status == "Rejected"
    assert job.rejected_at is not None


def test_interview_invite_on_a_live_application_lands_in_scheduling(db_session):
    """An invitation to schedule is recorded as its own stage, not as the interview itself."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="GlobexScheduling", domain="globexscheduling.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Staff Software Engineer", url="https://x/sched",
              status="Applied")
    db_session.add(job)
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "GlobexScheduling", "role": "Staff Software Engineer",
        "event_type": "interview", "confidence": 0.9,
        "subject": "Invitation to interview — please select a time",
    }])
    db_session.refresh(job)
    assert job.status == "Interview Scheduling"


def test_normalize_hirist_status_separates_closed_from_rejected():
    assert normalize_hirist_status("Position closed") == "Closed"
    assert normalize_hirist_status("Expired") == "Closed"
    assert normalize_hirist_status("Not Shortlisted") == "Rejected"


def test_status_vocabulary_accepts_the_expanded_states():
    comp = client.post("/api/companies", json={"name": "UmbrellaStatusCo"}).json()
    job = client.post(
        "/api/jobs",
        json={
            "company_id": comp["id"],
            "title": "Platform Engineer",
            "url": "https://x/umbrella-status",
            "status": "To Apply",
        },
    ).json()
    for status in ("Interview Scheduling", "Closed", "Withdrawn"):
        res = client.patch(f"/api/jobs/{job['id']}/status", json={"status": status})
        assert res.status_code == 200
        assert res.json()["status"] == status


def test_apply_email_events_creates_untracked_application(db_session):
    """An unambiguous application email for a role we never discovered creates a tracked job.

    Auto-create now requires a real sender domain (issue #76), so this carries one to stay
    on the unambiguous path; a domain-less event is staged instead.
    """
    from backend.main import _apply_email_events_to_db

    n = _apply_email_events_to_db(db_session, [{
        "company": "UntrackedCoTest", "role": "Principal Engineer", "domain": "untrackedco.com",
        "event_type": "application_received", "subject": "Thanks for applying",
    }])
    assert n == 1
    job = db_session.query(Job).filter(
        Job.company.has(Company.name.ilike("UntrackedCoTest")),
        Job.title == "Principal Engineer",
    ).first()
    assert job is not None
    assert job.status == "Applied"
    assert job.source_type == "Email"


def test_apply_email_events_stages_domainless_untracked_application(db_session):
    """A domain-less application email can't be auto-created → staged for the operator."""
    from backend.main import _apply_email_events_to_db, PendingEmailApplication

    n = _apply_email_events_to_db(db_session, [{
        "company": "NoDomainCo", "role": "Principal Engineer",
        "event_type": "application_received", "subject": "Thanks for applying",
    }])
    assert n == 0
    assert db_session.query(Job).count() == 0
    assert db_session.query(PendingEmailApplication).count() == 1


def test_low_confidence_email_events_are_guarded(db_session):
    """A weak keyword signal must not create a phantom job or mutate state."""
    from backend.main import _apply_email_events_to_db, _ingest_email_opportunities_to_db

    # Low-confidence rejection for an untracked role -> no job created
    n = _apply_email_events_to_db(db_session, [{
        "company": "LowConfCoTest", "role": "Data Scientist",
        "event_type": "rejection", "confidence": 0.3, "subject": "Weekly newsletter",
    }])
    assert n == 0
    assert db_session.query(Job).filter(Job.company.has(Company.name.ilike("LowConfCoTest"))).count() == 0

    # Low-confidence opportunity -> not ingested
    assert _ingest_email_opportunities_to_db(db_session, [{
        "company": "WeakOppCoTest", "role": "ML Engineer",
        "event_type": "opportunity", "confidence": 0.2,
    }]) == 0


def test_confidence_gate_blocks_weak_update_but_allows_strong(db_session):
    """Existing jobs are only mutated by sufficiently confident email events."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="GateCoTest", domain="gateco.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Backend Engineer", url="https://x/gate", status="Shortlisted")
    db_session.add(job)
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "GateCoTest", "role": "Backend Engineer",
        "event_type": "rejection", "confidence": 0.2, "subject": "weak",
    }])
    db_session.refresh(job)
    assert job.status == "Shortlisted"

    _apply_email_events_to_db(db_session, [{
        "company": "GateCoTest", "role": "Backend Engineer",
        "event_type": "rejection", "confidence": 0.95, "subject": "strong",
    }])
    db_session.refresh(job)
    assert job.status == "Rejected"


def test_ingest_email_opportunities_creates_and_dedups(db_session):
    """Opportunities from Gmail are tracked as 'To Apply' jobs and deduplicated."""
    from backend.main import _ingest_email_opportunities_to_db

    events = [{
        "company": "OpportunityCoTest", "role": "Staff Platform Engineer",
        "event_type": "opportunity", "subject": "Job alert",
        "snippet": "A great role", "url": "https://example.com/job/1",
    }]
    assert _ingest_email_opportunities_to_db(db_session, events) == 1
    job = db_session.query(Job).filter(
        Job.company.has(Company.name.ilike("OpportunityCoTest")),
        Job.title == "Staff Platform Engineer",
    ).first()
    assert job is not None
    assert job.status == "To Apply"
    assert job.source_type == "Email"
    assert job.source == "Gmail Opportunity"
    # No scorer ran, so the row must not carry a constant score/band (finding 85).
    assert job.match_score is None

    # Same opportunity again -> deduped
    assert _ingest_email_opportunities_to_db(db_session, events) == 0


class TestOpportunityIdentityParsing:
    """Aggregator alert snippets must resolve to the real employer + specific role."""

    def test_extract_parses_linkedin_alert_header(self):
        from backend.scraper import extract_opportunity_company_and_title

        cases = [
            (
                "Avalara APAC Principal Software Engineer/ Architect- AI: What You'll DoAvalara...",
                ("Avalara APAC", "Principal Software Engineer/ Architect- AI"),
            ),
            (
                "Columbia Sportswear Company Principal Software Engineer (Integrations): About...",
                ("Columbia Sportswear Company", "Principal Software Engineer (Integrations)"),
            ),
            (
                "Marks and Spencer Principal Software Engineer - International: All the details...",
                ("Marks and Spencer", "Principal Software Engineer - International"),
            ),
            (
                "GP Principal Software Engineer - AI Platform: About UsOur leading SaaS...",
                ("GP", "Principal Software Engineer - AI Platform"),
            ),
            (
                "BJAK Principal Software Engineer: The RoleBJAK builds technology products...",
                ("BJAK", "Principal Software Engineer"),
            ),
            (
                "ActAI Principal Software Engineer, AI Email App: About the RoleThere are...",
                ("ActAI", "Principal Software Engineer, AI Email App"),
            ),
        ]
        for snippet, expected in cases:
            assert extract_opportunity_company_and_title(snippet) == expected

    def test_extract_falls_back_when_header_is_untrustworthy(self):
        from backend.scraper import extract_opportunity_company_and_title

        # A blurb-like prefix must not be mistaken for an employer.
        assert extract_opportunity_company_and_title(
            "We are hiring for a Software Engineer role. Join our team!",
            fallback_company="LinkedIn",
            fallback_role="Software Engineer",
        ) == ("LinkedIn", "Software Engineer")
        # No role phrase at all -> untouched fallback.
        assert extract_opportunity_company_and_title(
            "3 new jobs matching your profile.",
            fallback_company="Google",
            fallback_role="Staff Software Engineer",
        ) == ("Google", "Staff Software Engineer")


def test_ingest_opportunities_splits_distinct_roles_and_dedups_batch(db_session):
    """
    Regression for the 'six identical Principal Software Engineer cards' bug:
    aggregator alert digests must resolve to their real employers, and same-batch
    duplicate roles must be collapsed (autoflush=False previously let them slip through).
    """
    from backend.main import _ingest_email_opportunities_to_db

    events = [
        {"company": "LinkedIn", "role": "Principal Software Engineer", "event_type": "opportunity",
         "subject": "Job alert", "snippet": "Avalara APAC Principal Software Engineer: What You'll Do", "url": ""},
        {"company": "LinkedIn", "role": "Principal Software Engineer", "event_type": "opportunity",
         "subject": "Job alert", "snippet": "BJAK Principal Software Engineer: The RoleBJAK builds", "url": ""},
        # Same underlying BJAK role again in the SAME batch -> must collapse.
        {"company": "LinkedIn", "role": "Principal Software Engineer", "event_type": "opportunity",
         "subject": "Job alert", "snippet": "BJAK Principal Software Engineer: The RoleBJAK builds", "url": ""},
    ]
    assert _ingest_email_opportunities_to_db(db_session, events) == 2

    companies = {
        j.company.name for j in db_session.query(Job).filter(Job.source == "Gmail Opportunity").all()
    }
    assert companies == {"Avalara APAC", "BJAK"}
    assert db_session.query(Job).filter(
        Job.source == "Gmail Opportunity", Job.company.has(Company.name == "BJAK")
    ).count() == 1


def test_dedupe_gmail_opportunity_jobs_merges_and_preserves_status(db_session):
    """Legacy duplicate rows are merged, keeping the most advanced row + its events."""
    from backend.main import dedupe_gmail_opportunity_jobs

    comp = Company(name="LinkedIn", domain="linkedin.com")
    db_session.add(comp)
    db_session.flush()

    def add_legacy(status, desc):
        j = Job(company_id=comp.id, title="Principal Software Engineer", description=desc,
                location="Remote / Various", source="Gmail Opportunity", source_type="Email",
                status=status)
        db_session.add(j)
        db_session.flush()
        return j

    gp_a = add_legacy("To Apply", "GP Principal Software Engineer - AI Platform: About Us")
    gp_b = add_legacy("To Apply", "GP Principal Software Engineer - AI Platform: About Us")
    bjak_apply = add_legacy("To Apply", "BJAK Principal Software Engineer: The RoleBJAK builds")
    bjak_short = add_legacy("Shortlisted", "BJAK Principal Software Engineer: The RoleBJAK builds")
    distinct = add_legacy("To Apply", "ActAI Principal Software Engineer, AI Email App: About")
    db_session.add(ApplicationEvent(job_id=bjak_short.id, event_type="status_change",
                                    description="Shortlisted"))
    db_session.commit()

    removed = dedupe_gmail_opportunity_jobs(db_session)
    db_session.commit()

    assert removed == 2  # gp_b and one BJAK row

    remaining_ids = {j.id for j in db_session.query(Job).filter(
        Job.source == "Gmail Opportunity"
    ).all()}
    assert gp_b.id not in remaining_ids
    assert distinct.id in remaining_ids

    kept_bjak = db_session.query(Job).filter(Job.id == bjak_short.id).first()
    assert kept_bjak is not None and kept_bjak.status == "Shortlisted"
    assert db_session.query(ApplicationEvent).filter(
        ApplicationEvent.job_id == bjak_short.id
    ).count() == 1

    # Idempotent: a second pass removes nothing.
    assert dedupe_gmail_opportunity_jobs(db_session) == 0


def test_task_events_sse_asyncio_is_available():
    """Regression: the module owning the SSE endpoint must import asyncio."""
    import backend.routers.tasks as tasks_router
    assert hasattr(tasks_router, "asyncio")


def test_task_events_sse_route_precedes_dynamic_task_route():
    """Regression: GET /api/tasks/events must be matched by the SSE handler, not
    /api/tasks/{task_id} (which would swallow 'events' and return 404)."""
    from backend.main import app
    from conftest import route_paths

    paths = route_paths(app)
    assert "/api/tasks/events" in paths
    assert "/api/tasks/{task_id}" in paths
    assert paths.index("/api/tasks/events") < paths.index("/api/tasks/{task_id}")



# -------------------------------------------------------------
# Unit Tests: Shared & Lever Requisition-Active Probes
# -------------------------------------------------------------

@patch("backend.scraper.requests.get")
def test_probe_job_url_active_closed_marker(mock_get):
    """A 200 page carrying a known closing phrase must be flagged inactive."""
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.text = "<html><body>This position has been closed.</body></html>"
    mock_get.return_value = mock_resp
    assert probe_job_url_active("https://example.com/jobs/1") is False


@patch("backend.scraper.requests.get")
def test_probe_job_url_active_missing_returns_false(mock_get):
    mock_resp = MagicMock()
    mock_resp.status_code = 404
    mock_get.return_value = mock_resp
    assert probe_job_url_active("https://example.com/jobs/1") is False


@patch("backend.scraper.requests.get")
def test_probe_job_url_active_error_assumes_active(mock_get):
    """Transient network errors must never auto-reject a real application."""
    mock_get.side_effect = RuntimeError("network down")
    assert probe_job_url_active("https://example.com/jobs/1") is True


@patch("backend.scraper.requests.get")
def test_probe_lever_job_active_uses_public_posting_api(mock_get):
    """Lever probe must hit the single-posting endpoint with the extracted slug + id."""
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_get.return_value = mock_resp

    assert probe_lever_job_active("https://jobs.lever.co/stripe/abc-123-def/apply") is True
    called_url = mock_get.call_args[0][0]
    assert called_url == "https://api.lever.co/v0/postings/stripe/abc-123-def"


@patch("backend.scraper.requests.get")
def test_probe_lever_job_active_closed_returns_false(mock_get):
    """A 404 from the public Postings API means the requisition is closed/unlisted."""
    mock_resp = MagicMock()
    mock_resp.status_code = 404
    mock_get.return_value = mock_resp
    assert probe_lever_job_active("https://jobs.lever.co/stripe/abc-123-def") is False


@patch("backend.scraper.requests.get")
def test_probe_lever_job_active_falls_back_when_url_unparseable(mock_get):
    """Without a posting id the probe falls back to a generic HTTP check on the raw URL."""
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.text = "Open role"
    mock_get.return_value = mock_resp
    assert probe_lever_job_active("https://jobs.lever.co/stripe") is True
    assert mock_get.call_args[0][0] == "https://jobs.lever.co/stripe"


# -------------------------------------------------------------
# Integration: Lever requisition probing in the external sync endpoint
# -------------------------------------------------------------

@patch("backend.scraper.requests.get")
def test_probe_smartrecruiters_job_active_flag(mock_get):
    """The SmartRecruiters detail endpoint exposes a direct `active` boolean."""
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {"active": True}
    mock_get.return_value = mock_resp

    assert probe_smartrecruiters_job_active(
        "https://jobs.smartrecruiters.com/Acme/744000000000001-staff-engineer"
    ) is True
    assert mock_get.call_args[0][0] == (
        "https://api.smartrecruiters.com/v1/companies/acme/postings/744000000000001"
    )


@patch("backend.scraper.requests.get")
def test_probe_smartrecruiters_job_closed_flag(mock_get):
    mock_resp = MagicMock()
    mock_resp.status_code = 200
    mock_resp.json.return_value = {"active": False}
    mock_get.return_value = mock_resp
    assert probe_smartrecruiters_job_active(
        "https://jobs.smartrecruiters.com/Acme/744000000000001-staff-engineer"
    ) is False


@patch("backend.scraper.requests.get")
def test_probe_smartrecruiters_job_missing_returns_false(mock_get):
    mock_resp = MagicMock()
    mock_resp.status_code = 404
    mock_get.return_value = mock_resp
    assert probe_smartrecruiters_job_active(
        "https://jobs.smartrecruiters.com/Acme/744000000000001-staff-engineer"
    ) is False


@patch("backend.main.probe_smartrecruiters_job_active")
def test_api_sync_external_smartrecruiters_probe_closes_closed_posting(mock_probe_sr):
    """Applied/Shortlisted SmartRecruiters jobs are auto-rejected when `active` is false."""
    mock_probe_sr.return_value = False
    db = TestingSessionLocal()
    comp = None
    job = None
    try:
        comp = Company(name="SRCoTest", domain="srcotest.com")
        db.add(comp)
        db.flush()
        job = Job(
            company_id=comp.id,
            title="Staff Engineer",
            description="SmartRecruiters test posting",
            url="https://jobs.smartrecruiters.com/SRCoTest/744000000000001-staff-engineer",
            location="Bengaluru",
            source="SmartRecruiters Portal",
            source_type="Direct",
            status="Applied",
        )
        db.add(job)
        db.commit()

        # SmartRecruiters probing is opt-in with consent; enable + acknowledge it before syncing.
        client.put(
            "/api/preferences",
            json={
                "features": {"ats_smartrecruiters": True},
                "consents": {"ats_smartrecruiters": {"ack": True}},
            },
        )
        res = client.post("/api/applications/sync-external", json={"sources": ["smartrecruiters"]})
        assert res.status_code == 200
        data = res.json()
        assert data["status_updates"] >= 1
        assert any("SmartRecruiters" in d for d in data["details"])

        db.refresh(job)
        # A vanished requisition is a closure, not an employer rejection.
        assert job.status == "Closed"
        assert job.rejected_at is None
        events = db.query(ApplicationEvent).filter(ApplicationEvent.job_id == job.id).all()
        assert any(e.event_type == "requisition_closed" for e in events)
    finally:
        if job and job.id:
            db.query(ApplicationEvent).filter(ApplicationEvent.job_id == job.id).delete(synchronize_session=False)
            db.query(Job).filter(Job.id == job.id).delete(synchronize_session=False)
        if comp and comp.id:
            db.query(Company).filter(Company.id == comp.id).delete(synchronize_session=False)
        db.commit()


@patch("backend.main.probe_lever_job_active")
def test_api_sync_external_lever_probe_closes_closed_requisition(mock_probe_lever):
    """Applied/Shortlisted Lever jobs are marked Closed when the public API reports closed."""
    mock_probe_lever.return_value = False
    db = TestingSessionLocal()
    comp = None
    job = None
    try:
        comp = Company(name="LeverCoTest", domain="levercotest.com")
        db.add(comp)
        db.flush()

        job = Job(
            company_id=comp.id,
            title="Staff Backend Engineer",
            description="Lever test posting",
            url="https://jobs.lever.co/levercotest/abc-123-def",
            location="Bengaluru",
            source="Lever Portal",
            source_type="Direct",
            status="Shortlisted",
        )
        db.add(job)
        db.commit()

        res = client.post("/api/applications/sync-external", json={"sources": ["lever"]})
        assert res.status_code == 200
        data = res.json()
        assert data["status_updates"] >= 1
        assert any("Lever" in d for d in data["details"])

        db.refresh(job)
        assert job.status == "Closed"
        assert job.rejected_at is None

        events = db.query(ApplicationEvent).filter(ApplicationEvent.job_id == job.id).all()
        assert any(e.event_type == "requisition_closed" for e in events)
    finally:
        if job and job.id:
            db.query(ApplicationEvent).filter(ApplicationEvent.job_id == job.id).delete(synchronize_session=False)
            db.query(Job).filter(Job.id == job.id).delete(synchronize_session=False)
        if comp and comp.id:
            db.query(Company).filter(Company.id == comp.id).delete(synchronize_session=False)
        db.commit()


def test_external_sync_log_names_each_status_change(db_session):
    """The Operations log must name WHICH application moved, not just how many (log readability)."""
    import json
    from backend.main import _execute_external_sync, ExternalSyncRequest
    from backend.database import OperationLog

    comp = Company(name="GlobexReadability", domain="globexreadability.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(
        company_id=comp.id,
        title="Staff Platform Engineer",
        url="https://x/spe",
        status="Shortlisted",
    )
    db_session.add(job)
    db_session.commit()

    changes = []
    from backend.main import _apply_email_events_to_db

    _apply_email_events_to_db(
        db_session,
        [
            {
                "company": "GlobexReadability",
                "role": "Staff Platform Engineer",
                "event_type": "interview",
                "subject": "Interview invitation for Staff Platform Engineer",
            }
        ],
        changes,
    )

    assert len(changes) == 1
    change = changes[0]
    assert change["job_id"] == job.id
    assert change["title"] == "Staff Platform Engineer"
    assert change["company"] == "GlobexReadability"
    assert change["from"] == "Shortlisted"
    # A scheduling email proves an application, not an interview for this requisition
    # (2026-11-16: rows the operator never applied to were reaching the Interview stage).
    assert change["to"] == "Interview"
    assert "Interview invitation" in change["subject"]


def test_external_sync_operation_log_carries_structured_changes(db_session, monkeypatch):
    """details_json must carry the per-job change records the modal renders."""
    import json
    from backend.main import _execute_external_sync, ExternalSyncRequest
    from backend.database import OperationLog

    comp = Company(name="InitechReadability", domain="initechreadability.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(
        company_id=comp.id, title="Backend Engineer", url="https://x/be", status="Applied"
    )
    db_session.add(job)
    db_session.commit()

    events = [
        {
            "company": "InitechReadability",
            "role": "Backend Engineer",
            "event_type": "rejection",
            "subject": "Update on your application",
        }
    ]
    monkeypatch.setattr("backend.main.is_gmail_configured", lambda: True)
    monkeypatch.setattr("backend.main.is_feature_enabled", lambda db, flag: True)

    def _fake_sync(db, stats=None, state_out=None):
        if stats is not None:
            stats.update({
                "messages_matched": 1,
                "alert_messages_matched": 1,
                "alerts_had_watermark": True,
            })
        return events

    monkeypatch.setattr("backend.main.gmail_client.run_gmail_sync", _fake_sync)

    _execute_external_sync(
        ExternalSyncRequest(sources=["gmail"], max_pages=1, headless=True), db_session
    )

    log = (
        db_session.query(OperationLog)
        .filter(OperationLog.operation_type == "external_application_sync")
        .order_by(OperationLog.id.desc())
        .first()
    )
    assert log is not None
    payload = json.loads(log.details_json)
    assert payload["status_changes"][0]["job_id"] == job.id
    assert payload["status_changes"][0]["to"] == "Rejected"
    assert any("Backend Engineer" in d for d in payload["details"])


# -------------------------------------------------------------
# Liveness probes go through the permission gate and pacer (finding 40)
# -------------------------------------------------------------

def test_probe_is_skipped_when_policy_disallows_the_host():
    """A refused request must read as "unknown", never as a closed requisition."""
    with patch("backend.scraper.may_fetch", return_value=False), patch(
        "backend.scraper.requests.get"
    ) as get:
        assert probe_greenhouse_job_active(
            "https://boards.greenhouse.io/acme/jobs/1"
        ) is True
        assert probe_job_url_active("https://acme.example/jobs/1") is True

    get.assert_not_called()


def test_probe_honours_the_pacer_refusal_and_does_not_request():
    class RefusingPacer:
        def __init__(self):
            self.asked = []

        def allow(self, url):
            self.asked.append(url)
            return False

        def wait(self, url):
            raise AssertionError("wait must not run when allow() refuses")

    pacer = RefusingPacer()
    with patch("backend.scraper.may_fetch", return_value=True), patch(
        "backend.scraper.requests.get"
    ) as get:
        assert probe_lever_job_active("https://jobs.lever.co/acme/1", pacer=pacer) is True

    assert pacer.asked
    get.assert_not_called()


def test_probe_waits_before_requesting_when_the_pacer_allows():
    class AllowingPacer:
        def __init__(self):
            self.events = []

        def allow(self, url):
            self.events.append(("allow", url))
            return True

        def wait(self, url):
            self.events.append(("wait", url))

    pacer = AllowingPacer()
    resp = MagicMock()
    resp.status_code = 404
    with patch("backend.scraper.may_fetch", return_value=True), patch(
        "backend.scraper.requests.get", return_value=resp
    ):
        assert probe_greenhouse_job_active(
            "https://boards.greenhouse.io/acme/jobs/1", pacer=pacer
        ) is False

    urls = [url for kind, url in pacer.events]
    assert all("boards-api.greenhouse.io" in url or "boards.greenhouse.io" in url for url in urls)
    assert ("wait", pacer.events[0][1]) in pacer.events


def test_relay_uses_the_employer_the_header_extractor_typed(db_session):
    """A dash-separated relay header names the employer before the relay patterns run."""
    from backend.main import _employer_from_relay_email

    ev = {
        "company": "Acme",
        "domain": "hirist.tech",
        "sender": "hirist.tech <info@hirist.tech>",
        "subject": "Unpublished Job Notification - Acme - Product Developer III",
        "snippet": "",
    }
    assert _employer_from_relay_email(db_session, ev) == "Acme"


def test_a_relay_name_is_not_trusted_as_the_employer(db_session):
    from backend.main import _employer_from_relay_email

    ev = {
        "company": "Hirist",
        "domain": "hirist.tech",
        "sender": "hirist.tech <info@hirist.tech>",
        "subject": "Application update",
        "snippet": "",
    }
    assert _employer_from_relay_email(db_session, ev) != "Hirist"


def test_an_unpublished_posting_notice_closes_the_tracked_application(db_session):
    """The subject alone carries the closure cue; snippet truncation drops the body sentence."""
    from backend.main import _apply_email_events_to_db

    comp = Company(name="GlobexClosure", domain="globexclosure.com")
    db_session.add(comp)
    db_session.flush()
    job = Job(company_id=comp.id, title="Product Developer III - Backend Engineering",
              url="https://x/unpublished", status="Applied")
    db_session.add(job)
    db_session.commit()

    _apply_email_events_to_db(db_session, [{
        "company": "GlobexClosure",
        "role": "Product Developer III - Backend Engineering",
        "event_type": "rejection", "confidence": 0.62,
        "subject": "Unpublished Job Notification - GlobexClosure - Product Developer III - Backend Engineering",
        "snippet": "This is regarding your application for the posting.",
    }])
    db_session.refresh(job)
    assert job.status == "Closed"
    assert job.rejected_at is None


def test_a_cross_source_reply_attaches_to_the_existing_application(db_session):
    """The same role reaches the tracker with different word order from another source."""
    from backend.main import _ensure_tracked_job_for_email_event

    comp = Company(name="AcmeCrossSource", domain="acmecross.test")
    db_session.add(comp)
    db_session.flush()
    existing = Job(company_id=comp.id, title="Principal Engineer, Data",
                   status="Applied", url="https://x/a")
    db_session.add(existing)
    db_session.commit()

    job = _ensure_tracked_job_for_email_event(db_session, {
        "company": "AcmeCrossSource",
        "role": "Principal Data Engineer",
        "subject": "Interview invitation - Principal Data Engineer",
        "snippet": "Please pick a time.",
        "domain": "acmecross.test",
    })
    db_session.commit()

    assert job.id == existing.id
    assert db_session.query(Job).filter(Job.company_id == comp.id).count() == 1


def test_a_short_brand_mail_lands_on_the_tracked_longer_employer(db_session):
    """A direct mail labelled "Acme" must not mint a second row beside "Acme Software"."""
    from backend.main import _ensure_tracked_job_for_email_event

    tracked = Company(name="Acme Software", domain="acmesoftware.test")
    db_session.add(tracked)
    db_session.flush()
    existing = Job(company_id=tracked.id, title="Open Role", status="Interview",
                   applied_at=datetime.datetime.now(datetime.timezone.utc))
    db_session.add(existing)
    db_session.commit()

    job = _ensure_tracked_job_for_email_event(db_session, {
        "company": "Acme",
        "role": "Open Role",
        "subject": "Acme virtual interview",
        "snippet": "Please confirm the slot.",
        "domain": "acme.test",
    })
    db_session.commit()

    assert job.id == existing.id
    assert db_session.query(Company).filter(Company.name.ilike("Acme")).count() == 0
    assert db_session.query(Job).filter(Job.company_id == tracked.id).count() == 1


def test_a_domain_less_short_brand_row_does_not_absorb_the_mail(db_session):
    """A legacy domain-less "Acme" row must not keep a mail that belongs to "Acme Software"."""
    from backend.main import _resolve_company_for_event

    long = Company(name="Acme Software", domain="acmesoftware.test")
    short = Company(name="Acme", domain=None)
    db_session.add_all([long, short])
    db_session.commit()

    resolved = _resolve_company_for_event(
        db_session, "Acme", {"subject": "Acme virtual interview", "snippet": "", "domain": "acme.test"}
    )

    assert resolved == "Acme Software"


def test_a_tracked_short_brand_with_its_own_domain_is_kept(db_session):
    """When the short brand is a real employer with a domain, do not fold it into a longer name."""
    from backend.main import _resolve_company_for_event

    db_session.add_all([
        Company(name="Acme", domain="acme.test"),
        Company(name="Acme Software", domain="acmesoftware.test"),
    ])
    db_session.commit()

    resolved = _resolve_company_for_event(
        db_session, "Acme", {"subject": "Acme virtual interview", "snippet": "", "domain": "acme.test"}
    )

    assert resolved == "Acme"


def test_company_resolution_ignores_the_senders_own_address(db_session):
    """A signature address must not keep the sender label when the body names a tracked employer."""
    from backend.main import _resolve_company_for_event

    db_session.add(Company(name="Globex", domain="globex.test"))
    db_session.commit()

    resolved = _resolve_company_for_event(
        db_session,
        "Initech",
        {
            "subject": "Update on your application",
            "snippet": "",
            "body": "Thanks for meeting with Globex. Regards, ap@initech.test",
            "domain": "initech.test",
        },
    )

    assert resolved == "Globex"


def test_a_former_brand_resolves_to_the_tracked_company(db_session):
    """A mail that only uses the old brand still lands on the current company row."""
    from backend.main import _resolve_company_for_event

    comp = Company(name="Everpure", domain="everpure.test")
    db_session.add(comp)
    db_session.flush()
    db_session.add(CompanyAlias(company_id=comp.id, alias="purestorage", kind="name"))
    db_session.commit()

    resolved = _resolve_company_for_event(
        db_session, "Pure Storage", {"subject": "Update", "snippet": "", "body": "", "domain": ""}
    )
    assert resolved == "Everpure"


def test_a_former_domain_resolves_to_the_tracked_company(db_session):
    from backend.main import _resolve_company_for_event

    comp = Company(name="Everpure", domain="everpure.test")
    db_session.add(comp)
    db_session.flush()
    db_session.add(CompanyAlias(company_id=comp.id, alias="purestorage.test", kind="domain"))
    db_session.commit()

    resolved = _resolve_company_for_event(
        db_session, "Purestorage",
        {"subject": "Update", "snippet": "", "body": "", "domain": "purestorage.test"},
    )
    assert resolved == "Everpure"


def test_formerly_pattern_learns_name_and_domain_aliases(db_session):
    from backend.main import _learn_company_aliases

    comp = Company(name="Everpure", domain="everpure.test")
    db_session.add(comp)
    db_session.commit()

    _learn_company_aliases(
        db_session,
        {
            "subject": "Everpure (formerly Pure Storage): Thank you for meeting with us!",
            "snippet": "",
            "body": "",
            "domain": "purestorage.test",
        },
        "Everpure",
    )
    db_session.commit()

    aliases = {row.alias: row.kind for row in db_session.query(CompanyAlias).all()}
    assert aliases.get("purestorage") == "name"
    assert aliases.get("purestorage.test") == "domain"


def test_learns_employer_domain_as_a_verified_channel(db_session):
    from backend.main import _learn_company_channels

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.commit()

    _learn_company_channels(
        db_session,
        {"subject": "Update", "domain": "globex.test", "sender": "jobs@globex.test"},
        "Globex",
    )
    db_session.commit()

    channel = db_session.query(CompanyChannel).one()
    assert (channel.kind, channel.value, channel.verified) == ("domain", "globex.test", True)


def test_learns_ats_tenant_and_skips_shared_vendor(db_session):
    from backend.main import _learn_company_channels

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.commit()

    _learn_company_channels(
        db_session,
        {"subject": "Update", "domain": "myworkday.com", "sender": "globex@myworkday.com"},
        "Globex",
    )
    # A scheduling vendor is shared across clients and must never become a company channel.
    _learn_company_channels(
        db_session,
        {"subject": "Update", "domain": "goodtime.io", "sender": "no-reply@goodtime.io"},
        "Globex",
    )
    db_session.commit()

    channels = {(c.kind, c.value): c.verified for c in db_session.query(CompanyChannel).all()}
    assert channels == {("ats_tenant", "globex@myworkday.com"): True}


def test_learned_agency_domain_stays_unverified(db_session):
    from backend.main import _learn_company_channels

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.commit()

    _learn_company_channels(
        db_session,
        {"subject": "Update", "domain": "agency.test", "sender": "recruiter@agency.test"},
        "Globex",
    )
    db_session.commit()

    channel = db_session.query(CompanyChannel).one()
    assert (channel.kind, channel.verified) == ("sender_domain", False)


def test_a_known_channel_resolves_the_company(db_session):
    from backend.main import _channel_company_lookup

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.flush()
    db_session.add_all([
        CompanyChannel(company_id=comp.id, kind="domain", value="oldglobex.test", verified=True),
        CompanyChannel(company_id=comp.id, kind="ats_tenant",
                       value="globex@myworkday.com", verified=True),
    ])
    db_session.commit()

    assert _channel_company_lookup(db_session, domain="oldglobex.test") == "Globex"
    assert _channel_company_lookup(
        db_session, domain="myworkday.com", sender="globex@myworkday.com"
    ) == "Globex"


def test_only_verified_channels_of_live_applications_expand_the_query(db_session):
    from backend.gmail_client import _active_company_channel_senders

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.flush()
    db_session.add_all([
        CompanyChannel(company_id=comp.id, kind="domain", value="globex.test", verified=True),
        CompanyChannel(company_id=comp.id, kind="sender_domain",
                       value="agency.test", verified=False),
        Job(company_id=comp.id, title="Engineer", status="Interview",
            applied_at=datetime.datetime.now(datetime.timezone.utc)),
    ])
    db_session.commit()

    senders = _active_company_channel_senders(db_session)
    assert "globex.test" in senders
    assert "agency.test" not in senders


def test_company_detail_exposes_channels(db_session):
    from backend.main import CompanyDetailOut

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.flush()
    db_session.add(CompanyChannel(company_id=comp.id, kind="domain",
                                  value="globex.test", verified=True))
    db_session.commit()

    out = CompanyDetailOut.model_validate(comp)
    assert [(c.kind, c.value, c.verified) for c in out.channels] == [
        ("domain", "globex.test", True)
    ]


def test_two_companies_claiming_one_channel_is_not_guessed(db_session):
    from backend.main import _channel_company_lookup

    a = Company(name="Globex", domain="globex.test")
    b = Company(name="Initech", domain="initech.test")
    db_session.add_all([a, b])
    db_session.flush()
    db_session.add_all([
        CompanyChannel(company_id=a.id, kind="domain", value="shared.test", verified=True),
        CompanyChannel(company_id=b.id, kind="sender_domain", value="shared.test", verified=False),
    ])
    db_session.commit()

    assert _channel_company_lookup(db_session, domain="shared.test") == ""


def test_company_resolution_reads_the_fetched_body(db_session):
    """An agency label must resolve to the tracked employer named only in the body."""
    from backend.main import _resolve_company_for_event

    db_session.add(Company(name="Globex", domain="globex.test"))
    db_session.commit()

    resolved = _resolve_company_for_event(
        db_session,
        "TalentBridge",
        {
            "subject": "Update on your application",
            "snippet": "",
            "body": "Thanks for interviewing with Globex. We will be in touch.",
            "domain": "talentbridge.test",
        },
    )

    assert resolved == "Globex"


def test_placeholder_role_attaches_to_the_only_live_application(db_session):
    """A title-less mail cannot name a requisition; one live application is unambiguous."""
    from backend.main import _ensure_tracked_job_for_email_event

    comp = Company(name="Globex", domain="globex.test")
    db_session.add(comp)
    db_session.flush()
    applied = Job(company_id=comp.id, title="Principal Software Engineer", status="Applied",
                  applied_at=datetime.datetime.now(datetime.timezone.utc))
    discovery = Job(company_id=comp.id, title="Staff Software Engineer", status="To Apply")
    db_session.add_all([applied, discovery])
    db_session.commit()

    job = _ensure_tracked_job_for_email_event(db_session, {
        "company": "Globex",
        "role": "Open Role",
        "subject": "Globex interview confirmation",
        "snippet": "Your interview is confirmed.",
        "domain": "globex.test",
    })
    db_session.commit()

    assert job.id == applied.id
    assert db_session.query(Job).filter(Job.company_id == comp.id).count() == 2


def test_placeholder_role_refuses_to_guess_between_live_applications(db_session):
    """Two live applications at one employer: a title-less mail must not create a third row."""
    from backend.main import _ensure_tracked_job_for_email_event

    comp = Company(name="Initech", domain="initech.test")
    db_session.add(comp)
    db_session.flush()
    now = datetime.datetime.now(datetime.timezone.utc)
    db_session.add_all([
        Job(company_id=comp.id, title="Staff Software Engineer", status="Applied", applied_at=now),
        Job(company_id=comp.id, title="Principal Engineer", status="Interview", applied_at=now),
    ])
    db_session.commit()

    job = _ensure_tracked_job_for_email_event(db_session, {
        "company": "Initech",
        "role": "Open Role",
        "subject": "Initech interview confirmation",
        "snippet": "Your interview is confirmed.",
        "domain": "initech.test",
    })
    db_session.commit()

    assert job is None
    assert db_session.query(Job).filter(Job.company_id == comp.id).count() == 2


def test_email_created_company_remembers_the_employer_domain(db_session):
    """The sender domain is stored so the next mail from that employer matches by domain."""
    from backend.main import _ensure_tracked_job_for_email_event

    job = _ensure_tracked_job_for_email_event(db_session, {
        "company": "Umbrella",
        "role": "Platform Engineer",
        "subject": "Umbrella application received",
        "snippet": "Thanks for applying.",
        "domain": "umbrella.test",
    })
    db_session.commit()

    assert job is not None
    comp = db_session.query(Company).filter(Company.name == "Umbrella").one()
    assert comp.domain == "umbrella.test"


def test_a_status_phrase_is_never_materialised_as_the_employer(db_session):
    """A rejection mail's process phrase ("Next Steps") must not become a tracked company."""
    from backend.main import _ensure_tracked_job_for_email_event

    job = _ensure_tracked_job_for_email_event(db_session, {
        "company": "Next Steps",
        "role": "Principal Software Engineer",
        "subject": "Next Steps | Principal Software Engineer",
        "snippet": "We would like to move your application forward.",
        "domain": "relay.example",
    })
    db_session.commit()

    assert job is None
    assert db_session.query(Job).filter(Job.title == "Principal Software Engineer").count() == 0
    assert db_session.query(Company).filter(Company.name == "Next Steps").count() == 0
