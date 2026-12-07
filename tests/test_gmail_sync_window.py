"""Gmail sync window: two passes, a persisted watermark, and the outreach guard.

Mail shapes are synthetic (Acme/Globex/Initech); no real message content is used.
"""

from unittest.mock import MagicMock, patch

from datetime import date, timedelta

from backend import gmail_client
from backend.database import ProcessedEmail


def test_status_query_excludes_alert_senders():
    query = gmail_client.build_status_query()
    assert "from:greenhouse.io" in query
    assert "from:hit-reply@linkedin.com" in query
    assert "from:inmail-hit-reply@linkedin.com" in query
    assert "-from:jobalerts-noreply@linkedin.com" in query
    assert "-from:jobs-noreply@linkedin.com" in query
    # The alert senders must not appear in the positive group.
    positive = query.split("-from:jobalerts-noreply")[0]
    assert "from:jobalerts-noreply@linkedin.com" not in positive
    assert "label:" not in query


def test_alert_query_only_lists_alert_senders():
    query = gmail_client.build_alert_query()
    assert "from:jobalerts-noreply@linkedin.com" in query
    assert "from:jobs-noreply@linkedin.com" in query
    assert "from:googlealerts-noreply@google.com" in query
    assert "greenhouse" not in query
    assert "hit-reply" not in query


def test_window_uses_the_watermark_with_a_day_of_overlap():
    assert gmail_client._window_clause(None, 90) == "newer_than:90d"
    assert gmail_client._window_clause("2026-11-16", 90) == "after:2026/11/15"
    # A malformed watermark must not break the query.
    assert gmail_client._window_clause("not-a-date", 30) == "newer_than:30d"


def test_sync_state_roundtrip(tmp_path, monkeypatch):
    state_file = tmp_path / "gmail_sync_state.json"
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", state_file)
    gmail_client.save_sync_state({"status": {"after": "2026-11-16"}})
    assert gmail_client.load_sync_state()["status"]["after"] == "2026-11-16"


def test_list_message_ids_for_pages_up_to_the_cap():
    svc = MagicMock()
    svc.users().messages().list.return_value.execute.return_value = {"messages": [{"id": "m1"}]}
    ids = gmail_client.list_message_ids_for(svc, "q", 1200)
    assert ids == ["m1"]
    assert svc.users().messages().list.call_args.kwargs["maxResults"] == 500


def _service_for(subject, sender, snippet, thread_id="t1"):
    svc = MagicMock()
    svc.users().messages().list.return_value.execute.return_value = {"messages": [{"id": "m1"}]}
    svc.users().messages().get.return_value.execute.return_value = {
        "id": "m1",
        "threadId": thread_id,
        "snippet": snippet,
        "payload": {"headers": [
            {"name": "From", "value": sender},
            {"name": "Subject", "value": subject},
            {"name": "Date", "value": "today"},
        ]},
    }
    return svc


SETTINGS = {
    "client_id": "c", "client_secret": "s", "refresh_token": "r",
    "token_email": "me@example.com", "history_id": "", "connected_at": "",
}


@patch("backend.scraper.parse_google_alerts_digest", return_value=[])
@patch("backend.scraper.parse_linkedin_alert_cards", return_value=[])
@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_outreach_body_cue_does_not_become_an_interview_event(
    mock_settings, mock_build, mock_extract, _mock_cards, _mock_digest, db_session, tmp_path, monkeypatch
):
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": None, "role": None}
    mock_build.return_value = _service_for(
        "Sumithra sent you a message",
        "Recruiter <hit-reply@linkedin.com>",
        "reply here to discuss next steps",
    )

    assert gmail_client.run_gmail_sync(db_session) == []
    assert db_session.query(ProcessedEmail).count() == 0


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_outreach_with_a_subject_cue_stays_a_status_event(
    mock_settings, mock_build, mock_extract, db_session, tmp_path, monkeypatch
):
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": "Globex", "role": "Staff Software Engineer"}
    mock_build.return_value = _service_for(
        "Interview invitation for Staff Software Engineer",
        "Recruiter <hit-reply@linkedin.com>",
        "Please pick a time",
    )

    events = gmail_client.run_gmail_sync(db_session)
    assert [e["event_type"] for e in events] == ["interview"]
    assert events[0]["company"] == "Globex"


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_a_capped_pass_does_not_advance_the_watermark(
    mock_settings, mock_build, mock_extract, db_session, tmp_path, monkeypatch
):
    """A pass that hit its cap has not seen the rest of the window, so the watermark must hold."""
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    # Pin the calendar: the window floor is derived from "today", so an unpinned test would
    # start failing as soon as the wall clock moved past the date it was written on.
    monkeypatch.setattr(gmail_client, "_utc_today", lambda: date(2026, 11, 30))
    # the mocked service returns exactly one message, so a cap of 1 is "hit the cap"
    monkeypatch.setattr(gmail_client, "STATUS_MAX_MESSAGES", 1)
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": None, "role": None}
    mock_build.return_value = _service_for(
        "Thank you for applying", "Recruiter <no-reply@acme.test>", "received"
    )

    stats = {}
    state_out: dict = {}
    gmail_client.run_gmail_sync(db_session, stats=stats, state_out=state_out)

    assert stats["truncated_passes"] == ["status"]
    # The slice was too wide: the cursor stays at the slice start and the slice is halved.
    status_cursor = state_out["status"]
    assert status_cursor["after"] == "2026-09-01"
    assert status_cursor["backfill"] is True
    assert status_cursor["slice_days"] == 3
    assert gmail_client.load_sync_state() == {}


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_a_complete_pass_advances_the_watermark(
    mock_settings, mock_build, mock_extract, db_session, tmp_path, monkeypatch
):
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": None, "role": None}
    mock_build.return_value = _service_for(
        "Thank you for applying", "Recruiter <no-reply@acme.test>", "received"
    )

    stats = {}
    state_out: dict = {}
    gmail_client.run_gmail_sync(db_session, stats=stats, state_out=state_out)

    assert stats["truncated_passes"] == []
    # The caller persists after its own commit; the sync itself never writes the file.
    assert gmail_client.load_sync_state() == {}
    assert state_out["status"]["after"]
    gmail_client.save_sync_state(state_out)
    assert gmail_client.load_sync_state()["status"]["after"]


def test_first_run_walks_the_window_in_slices():
    """A 90-day first run starts at the window floor and closes each slice with `before:`."""
    from backend.gmail_client import build_status_query

    query = build_status_query(after="2026-09-01", before="2026-09-08")
    assert "after:2026/08/31" in query      # one day of overlap
    assert "before:2026/09/08" in query


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_a_complete_slice_advances_to_the_next_slice(
    mock_settings, mock_build, mock_extract, db_session, tmp_path, monkeypatch
):
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    gmail_client.save_sync_state({"status": {"after": "2026-09-01", "backfill": True, "slice_days": 7}})
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": None, "role": None}
    mock_build.return_value = _service_for("Thank you for applying", "Recruiter <no-reply@acme.test>", "received")

    state_out: dict = {}
    gmail_client.run_gmail_sync(db_session, state_out=state_out)

    assert state_out["status"]["after"] == "2026-09-08"
    assert state_out["status"]["backfill"] is True


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_the_last_slice_switches_to_the_steady_watermark(
    mock_settings, mock_build, mock_extract, db_session, tmp_path, monkeypatch
):
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    # Pin the calendar and derive the start from it. A literal start date expires as soon as
    # the wall clock moves past it: the 7-day slice no longer reaches "today", so the pass
    # correctly advances instead of switching to the steady watermark.
    today = date(2026, 12, 7)
    monkeypatch.setattr(gmail_client, "_utc_today", lambda: today)
    slice_days = 7
    start = (today - timedelta(days=slice_days)).isoformat()
    gmail_client.save_sync_state(
        {"status": {"after": start, "backfill": True, "slice_days": slice_days}}
    )
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": None, "role": None}
    mock_build.return_value = _service_for("Thank you for applying", "Recruiter <no-reply@acme.test>", "received")

    state_out: dict = {}
    gmail_client.run_gmail_sync(db_session, state_out=state_out)

    assert "backfill" not in state_out["status"]
    assert state_out["status"]["after"] == today.isoformat()


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_a_message_decided_by_an_older_classifier_is_re_evaluated(
    mock_settings, mock_build, mock_extract, db_session, tmp_path, monkeypatch
):
    """A vocabulary fix must reach mail the old rules already deduped as processed."""
    from backend.email_shapes import EMAIL_CLASSIFIER_VERSION

    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": "Acme", "role": "Staff Engineer"}
    mock_build.return_value = _service_for(
        "Thanks for applying to Acme!", "Acme <careers@acme.test>", ""
    )
    db_session.add(ProcessedEmail(message_id="m1", classifier_version=0))
    db_session.commit()

    events = gmail_client.run_gmail_sync(db_session)
    assert [e["event_type"] for e in events] == ["application_received"]
    assert db_session.query(ProcessedEmail).one().classifier_version == EMAIL_CLASSIFIER_VERSION


@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_a_message_at_the_current_version_is_not_re_read(
    mock_settings, mock_build, db_session, tmp_path, monkeypatch
):
    from backend.email_shapes import EMAIL_CLASSIFIER_VERSION

    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    mock_settings.return_value = dict(SETTINGS)
    svc = _service_for("Thanks for applying to Acme!", "Acme <careers@acme.test>", "")
    mock_build.return_value = svc
    db_session.add(ProcessedEmail(message_id="m1", classifier_version=EMAIL_CLASSIFIER_VERSION))
    db_session.commit()

    assert gmail_client.run_gmail_sync(db_session) == []
    svc.users().messages().get.assert_not_called()
