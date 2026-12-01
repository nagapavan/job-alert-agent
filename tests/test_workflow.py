import datetime
from types import SimpleNamespace

from backend import main
from backend.workflow import (
    ALL_STATUSES,
    PIPELINE_STAGES,
    TERMINAL_STATUSES,
    build_workflow,
    parse_status_transition,
)
from conftest import test_client as client


def _event(event_id, event_type, description, day):
    return SimpleNamespace(
        id=event_id,
        event_type=event_type,
        description=description,
        timestamp=datetime.datetime(2026, 11, day, tzinfo=datetime.timezone.utc),
    )


def test_workflow_vocabulary_matches_job_statuses():
    assert set(ALL_STATUSES) == set(main.JOB_STATUSES)
    assert set(TERMINAL_STATUSES) == set(main.TERMINAL_JOB_STATUSES)


def test_parse_manual_transition():
    assert parse_status_transition(
        "Status updated from 'Shortlisted' to 'Applied'. Note: via portal"
    ) == ("Shortlisted", "Applied")


def test_parse_email_transition_including_multiword_status():
    assert parse_status_transition(
        "Mail 2026-11-26 from <source>: Shortlisted → Interview Scheduling — '<subject>'"
    ) == ("Shortlisted", "Interview Scheduling")


def test_parse_email_transition_with_unknown_source():
    assert parse_status_transition(
        "Mail 2026-11-26 from <source>: unknown → Applied — '<subject>'"
    ) == (None, "Applied")


def test_parse_ignores_non_transition_events():
    assert parse_status_transition("Recruiter viewed the profile") is None
    assert parse_status_transition("") is None
    assert parse_status_transition(None) is None


def test_build_workflow_marks_current_and_done_stages():
    job = SimpleNamespace(
        status="Applied",
        created_at=datetime.datetime(2026, 11, 1, tzinfo=datetime.timezone.utc),
    )
    events = [
        _event(1, "status_change", "Status updated from 'To Apply' to 'Shortlisted'", 2),
        _event(2, "email_application_received",
               "Mail 2026-11-03 from <source>: Shortlisted → Applied — '<subject>'", 3),
    ]

    workflow = build_workflow(job, events)

    states = {stage["name"]: stage["state"] for stage in workflow["stages"]}
    assert states["To Apply"] == "done"
    assert states["Shortlisted"] == "done"
    assert states["Applied"] == "current"
    assert states["Screening"] == "upcoming"
    # Newest transition first for the accordion.
    assert [row["to"] for row in workflow["transitions"]] == ["Applied", "Shortlisted"]
    assert workflow["transitions"][0]["source"] == "Email"


def test_build_workflow_keeps_reached_stages_after_terminal_status():
    job = SimpleNamespace(
        status="Rejected",
        created_at=datetime.datetime(2026, 11, 1, tzinfo=datetime.timezone.utc),
        applied_at=datetime.datetime(2026, 11, 2, tzinfo=datetime.timezone.utc),
        interview_scheduled_at=None,
    )
    events = [
        _event(1, "status_change", "Status updated from 'Applied' to 'Rejected'", 4),
    ]

    workflow = build_workflow(job, events)

    states = {stage["name"]: stage["state"] for stage in workflow["stages"]}
    assert workflow["is_terminal"] is True
    assert states["Applied"] == "done"
    assert states["Screening"] == "skipped"
    assert states["Offered"] == "skipped"


def test_build_workflow_marks_unevidenced_jumped_stages_as_skipped():
    applied_at = datetime.datetime(2026, 11, 2, tzinfo=datetime.timezone.utc)
    job = SimpleNamespace(
        status="Interview",
        created_at=datetime.datetime(2026, 11, 1, tzinfo=datetime.timezone.utc),
        applied_at=applied_at,
        interview_scheduled_at=applied_at,
    )
    events = [
        _event(1, "email_interview",
               "Mail 2026-11-02 from <source>: To Apply → Interview — '<subject>'", 2),
    ]

    workflow = build_workflow(job, events)

    stages = {stage["name"]: stage for stage in workflow["stages"]}
    assert stages["To Apply"]["state"] == "done"
    assert stages["Shortlisted"]["state"] == "skipped"
    assert stages["Applied"]["state"] == "done"
    assert stages["Applied"]["reached_at"] is not None
    assert stages["Screening"]["state"] == "skipped"
    assert stages["Interview"]["state"] == "current"


def test_workflow_endpoint_returns_stage_rail():
    company = client.post("/api/companies", json={"name": "Workflow Acme"}).json()
    job = client.post(
        "/api/jobs",
        json={"company_id": company["id"], "title": "Platform Engineer"},
    ).json()

    client.patch(f"/api/jobs/{job['id']}/status", json={"status": "Shortlisted"})
    client.patch(f"/api/jobs/{job['id']}/status", json={"status": "Applied"})

    res = client.get(f"/api/jobs/{job['id']}/workflow")
    assert res.status_code == 200
    data = res.json()
    assert data["current_status"] == "Applied"
    assert data["is_terminal"] is False
    assert [stage["name"] for stage in data["stages"]] == PIPELINE_STAGES
    assert data["transitions"][0]["from"] == "Shortlisted"
    assert data["transitions"][0]["to"] == "Applied"

    client.delete(f"/api/companies/{company['id']}")


def test_workflow_endpoint_404_for_missing_job():
    res = client.get("/api/jobs/999999/workflow")
    assert res.status_code == 404
