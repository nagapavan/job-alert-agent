"""The cursor may only advance once the run's rows are durable.

Writing ``data/gmail_sync_state.json`` from inside the sync meant an aborted pass (a quota 403 in
the second pass) rolled back its ``ProcessedEmail`` marks but kept the advanced ``after:`` date, so
those messages fell outside every later window and were lost. These tests pin the contract:
``run_gmail_sync`` fills ``state_out`` and never writes, and the caller saves only after a commit.
"""

from unittest.mock import MagicMock, patch

import pytest

from backend import gmail_client
from backend.database import ProcessedEmail
from backend.main import _execute_gmail_sync


SETTINGS = {
    "client_id": "c", "client_secret": "s", "refresh_token": "r",
    "token_email": "me@example.com", "history_id": "", "connected_at": "",
}


@pytest.fixture(autouse=True)
def no_retry_sleep(monkeypatch):
    monkeypatch.setenv("GMAIL_QUOTA_BACKOFF_SECONDS", "0")


def _service(subject="Video interview confirmation", sender="Recruiter <r@acme.test>"):
    svc = MagicMock()
    svc.users.return_value.messages.return_value.get.return_value.execute.return_value = {
        "id": "m1", "threadId": "t1", "snippet": "your interview",
        "payload": {"headers": [
            {"name": "From", "value": sender},
            {"name": "Subject", "value": subject},
            {"name": "Date", "value": "today"},
        ]},
    }
    return svc


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_a_second_pass_failure_leaves_the_cursor_untouched(
    mock_settings, mock_build, mock_extract, db_session, tmp_path, monkeypatch
):
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": "Acme", "role": "Engineer"}
    mock_build.return_value = _service()

    calls = {"n": 0}

    def _list(*_args, **_kwargs):
        calls["n"] += 1
        if calls["n"] == 1:
            return ["m1"]          # status pass completes
        raise RuntimeError("403 rateLimitExceeded: Quota exceeded for quota metric")

    monkeypatch.setattr(gmail_client, "list_message_ids_for", _list)
    stats: dict = {}
    state_out: dict = {}

    with pytest.raises(RuntimeError):
        gmail_client.run_gmail_sync(db_session, stats=stats, state_out=state_out)

    assert state_out == {}                                    # nothing to persist
    assert gmail_client.load_sync_state() == {}               # file untouched
    assert stats["messages_matched"] == 1                     # the run still reports what it read
    db_session.flush()
    assert db_session.query(ProcessedEmail).count() == 1      # dedup marks exist only in-session


@patch("backend.scraper.extract_company_and_role_from_email_header")
@patch("backend.gmail_client.build_service")
@patch("backend.config.get_gmail_settings")
def test_state_out_is_filled_only_by_a_complete_run(
    mock_settings, mock_build, mock_extract, db_session, tmp_path, monkeypatch
):
    monkeypatch.setattr(gmail_client, "SYNC_STATE_FILE", tmp_path / "state.json")
    monkeypatch.setattr(gmail_client, "list_message_ids_for", lambda *_a, **_k: [])
    mock_settings.return_value = dict(SETTINGS)
    mock_extract.return_value = {"company": None, "role": None}
    mock_build.return_value = _service()

    state_out: dict = {}
    gmail_client.run_gmail_sync(db_session, state_out=state_out)

    assert set(state_out) == {"status", "alerts"}
    assert gmail_client.load_sync_state() == {}


def test_execute_gmail_sync_persists_after_the_commit(db_session):
    state = {"status": {"after": "2026-11-26"}, "alerts": {"after": "2026-11-26"}}

    def _fake_sync(_db, stats=None, state_out=None):
        if state_out is not None:
            state_out.update(state)
        return []

    with patch("backend.main.gmail_client.run_gmail_sync", _fake_sync), \
         patch("backend.main.gmail_client.save_sync_state") as saved:
        _execute_gmail_sync(db_session)
    assert saved.call_args[0][0] == state


def test_execute_gmail_sync_skips_the_save_when_the_run_fails(db_session):
    def _boom(_db, stats=None, state_out=None):
        if state_out is not None:
            state_out.update({"status": {"after": "2026-11-26"}})
        raise RuntimeError("boom")

    with patch("backend.main.gmail_client.run_gmail_sync", _boom), \
         patch("backend.main.gmail_client.save_sync_state") as saved:
        result = _execute_gmail_sync(db_session)
    assert result["error"]
    saved.assert_not_called()


def test_quota_rejection_is_retried_then_succeeds():
    request = MagicMock()
    request.execute.side_effect = [
        RuntimeError('403 rateLimitExceeded: Quota exceeded for quota metric'),
        {"ok": True},
    ]
    assert gmail_client._execute_api(request) == {"ok": True}
    assert request.execute.call_count == 2


def test_daily_limit_is_not_retried():
    request = MagicMock()
    request.execute.side_effect = RuntimeError(
        '403 dailyLimitExceeded: Daily Limit Exceeded'
    )
    with pytest.raises(RuntimeError):
        gmail_client._execute_api(request)
    assert request.execute.call_count == 1


def test_a_second_sync_is_skipped_not_run():
    """Two triggers must not overlap: they double the quota spend and stage the same cards."""
    from backend.gmail_client import GmailSyncBusy, _SYNC_GATE, run_gmail_sync

    assert _SYNC_GATE.acquire(blocking=False)
    try:
        with pytest.raises(GmailSyncBusy):
            run_gmail_sync(MagicMock())
    finally:
        _SYNC_GATE.release()


def test_busy_sync_is_recorded_as_skipped(db_session):
    from backend.gmail_client import GmailSyncBusy
    from backend.main import _execute_gmail_sync

    def _busy(_db, stats=None, state_out=None):
        raise GmailSyncBusy("A Gmail sync is already running; this run was skipped.")

    with patch("backend.main.gmail_client.run_gmail_sync", _busy):
        result = _execute_gmail_sync(db_session)

    assert result["error"] is None
    assert result["status"] == "success"
    assert "skipped" in result["message"]


def test_the_ledger_blocks_before_the_minute_budget_is_spent(monkeypatch):
    from backend import gmail_client

    monkeypatch.setenv("GMAIL_UNITS_PER_MINUTE", "100")
    clock = {"t": 1000.0}
    monkeypatch.setattr(gmail_client.time, "monotonic", lambda: clock["t"])
    monkeypatch.setattr(gmail_client.time, "sleep", lambda secs: clock.__setitem__("t", clock["t"] + secs))
    gmail_client._reset_ledger()

    gmail_client._pace(60)
    gmail_client._pace(40)          # exactly at the budget: recorded immediately
    started = clock["t"]
    gmail_client._pace(20)          # over budget -> waits for the rolling window

    assert clock["t"] - started >= 55  # it waited for the first entries to age out
