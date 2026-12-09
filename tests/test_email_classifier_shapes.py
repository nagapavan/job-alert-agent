"""Category correctness for the status-mail shapes measured in the 7-day audit.

The corpus is synthetic: every row keeps the *shape* of a real subject and masks the identities,
so these cases encode the defect without carrying mailbox data into the repo.
"""

import pytest

from backend.email_classifier import classify_email
from backend.email_shapes import QUERY_TERMS, cue_clause
from backend.gmail_client import build_status_query

SHAPES = [
    # (subject, snippet, sender, expected category, expected rule id)
    ("Application successful: Globex - Senior Backend Engineer (5 yrs)", "",
     "no-reply@jobsplatform.example", "application_received", "application.receipt"),
    ("Thank you for your application - Globex's hiring team", "",
     "recruiting@globex.com", "application_received", "application.receipt"),
    ("Your application was viewed by Globex", "",
     "no-reply@jobboard.example", "application_received", "application.receipt"),
    ("Your application for Lead Engineer was delivered", "",
     "no-reply@jobsplatform.example", "application_received", "application.receipt"),
    ("Invitation from an unknown sender: Globex Technical Video Interview - Ada L @ Wed Nov 25",
     "You have been invited to attend", "recruiting@globex.com", "interview", "interview.invite_text"),
    ("Globex in-person panel interview confirmation", "",
     "recruiting@globex.com", "interview", "interview.invite_text"),
    ("Screen with Globex - Principal Software Engineer (200061049)",
     "Screening/R1 - Coding", "recruiter@globex.com", "interview", "interview.screening_round"),
    ("Action Requested: Please confirm your screen with Globex", "",
     "recruiter@globex.com", "interview", "interview.screening_round"),
    ("Your application", "We'd like to schedule an initial screening call.",
     "jobs@acme.com", "screening", "screening.hr"),
    ("Update on your application for the Lead Software Engineer position at Globex", "",
     "recruiting@globex.com", "application_received", "application.update"),
    ("Your Globex application for Lead Engineer", "",
     "recruiting@globex.com", "application_received", "application.existing"),
    ("Your interview results have been delivered to Globex", "",
     "recruiting@globex.com", "general", ""),
    ("[ada/job-alert-agent] PR run failed: CI - week 47", "1 check(s) not successful",
     "notifications@github.com", "general", "guard.repo_notification"),
    ("Application follow up", "", "recruiter@globex.com", "general", "guard.application_followup"),
    ("Your application", "Unfortunately, we are not moving forward.",
     "jobs@greenhouse.io", "rejection", "rejection.phrase"),
]


@pytest.mark.parametrize("subject,snippet,sender,category,rule", SHAPES)
def test_shape_classifies_to_expected_category(subject, snippet, sender, category, rule):
    result = classify_email(subject, snippet, sender)
    assert result["category"] == category, (subject, result)
    if rule:
        assert any(m.startswith(rule) for m in result["matched"]), (subject, result)


def test_screening_round_beats_hr_screen_only_when_it_is_a_round():
    # An HR-only screen stays its own stage; a technical round is an interview.
    assert classify_email("Recruiter screen with Globex", "", "r@globex.com")["category"] == "screening"
    assert classify_email("Technical screen with Globex", "", "r@globex.com")["category"] == "interview"


def test_personal_calendar_invite_is_not_a_status_event():
    calendar = "Google Calendar <calendar-notification@google.com>"
    assert classify_email("Dentist appointment", "", calendar)["category"] == "general"
    assert classify_email(
        "Invitation: Globex Technical Video Interview", "", calendar
    )["category"] == "interview"


def test_finance_and_receipt_noise_never_becomes_a_decision():
    assert classify_email("Transaction successful", "Your payment was successful",
                          "alerts@bank.example")["category"] == "general"
    assert classify_email("Your order was delivered", "", "shop@example.com")["category"] == "general"


def test_application_sent_to_a_role_is_a_status_event():
    result = classify_email(
        "Your application to Staff Backend Engineer at Globex", "", "jobs@jobboard.example"
    )
    assert result["category"] == "application_received"
    assert "application.sent_to" in result["matched"]


def test_body_borne_rejection_beats_a_snippet_interview_cue():
    """The decision sentence sits past the snippet; the body must win."""
    snippet = "Thanks again for taking the time to interview with the team. Following up with feedback."
    body = (
        "We discussed your interview and assessed all applicants. Unfortunately, we will not be "
        "moving forward with your candidacy for the Senior Backend Engineer position at this time. "
        "We have decided to pursue other candidates."
    )
    assert classify_email("Globex Update", snippet, "jobs@globex.com")["category"] == "interview"
    assert classify_email("Globex Update", body, "jobs@globex.com")["category"] == "rejection"


def test_body_borne_next_round_is_an_interview():
    body = "Your HR screening round is complete. The technical round is scheduled for next week."
    assert classify_email("Update from Globex", body, "recruiter@globex.com")["category"] == "interview"


def test_round_two_calendar_invite_is_not_guarded_as_personal():
    calendar = "Google Calendar <calendar-notification@google.com>"
    assert classify_email("Invitation: Technical Round 2", "", calendar)["category"] == "interview"


def test_status_query_fetches_scheduling_vendors_and_body_cues():
    query = build_status_query()
    for sender in ("from:goodtime.io", "from:modernloop.io", "from:hirevue.com", "from:karat.com"):
        assert sender in query, sender
    for phrase in ('"not moving forward"', '"technical round"', '"screening round"'):
        assert phrase in query, phrase


def test_status_query_can_target_live_employer_names():
    query = build_status_query(extra_subjects=["Globex", 'Ac"me'])
    assert 'subject:"Globex"' in query
    # Quotes are stripped so a name cannot break the query.
    assert 'subject:"Acme"' in query


def test_weak_receipt_stays_below_the_mutation_threshold():
    # "your <brand> application" alone says an application exists, not that it was received:
    # it must land under EMAIL_STATUS_MIN_CONFIDENCE so it is staged, never applied.
    weak = classify_email("Your Globex application for Lead Engineer", "", "r@globex.com")
    assert weak["confidence"] < 0.6
    strong = classify_email("Thank you for your application", "", "r@globex.com")
    assert strong["confidence"] >= 0.6


def test_every_rule_is_searchable_by_the_status_query():
    query = build_status_query()
    for term in QUERY_TERMS:
        assert term in query, term
    for cue in ('subject:screen', 'subject:"screen with"', 'subject:"was viewed"'):
        assert cue in query, cue


def test_query_and_classifier_share_one_vocabulary():
    # The cue clause is generated from the rule table, so adding a shape cannot leave the query
    # behind (or the reverse) without this failing.
    clause = cue_clause()
    for cue in ('subject:interview', 'subject:"your application"', 'subject:application'):
        assert cue in clause, cue


def test_digest_wording_variants_are_job_alerts():
    """Phrase matching missed the common digest shapes; both terms are present now."""
    for subject, sender in (
        ("IND Senior Staff Software Engineer, AI at Acme and 7 more jobs in Hyderabad for you. Apply Now.",
         "Glassdoor Jobs <noreply@glassdoor.com>"),
        ("IT/Tech Jobs that match your experience", "hirist.com <noreply@hirist.com>"),
    ):
        assert classify_email(subject, "", sender)["category"] == "job_alert", subject


def test_the_query_carries_composite_cues_for_digest_wording():
    query = build_status_query()
    assert "(subject:jobs subject:for)" in query
    assert "(subject:jobs subject:match)" in query


def test_opt_in_labels_and_senders_widen_the_query(monkeypatch):
    monkeypatch.setenv("GMAIL_STATUS_LABELS", "Jobs/Alerts")
    monkeypatch.setenv("GMAIL_EXTRA_SENDERS", "acme.com")
    query = build_status_query()
    assert 'label:"Jobs/Alerts"' in query
    assert "from:acme.com" in query


def test_the_query_is_unchanged_without_opt_ins(monkeypatch):
    monkeypatch.delenv("GMAIL_STATUS_LABELS", raising=False)
    monkeypatch.delenv("GMAIL_EXTRA_SENDERS", raising=False)
    assert "label:" not in build_status_query()


def test_a_posting_closure_notice_is_a_rejection_that_names_an_application():
    """The subject says "unpublished", the snippet says "your application": it is an outcome."""
    out = classify_email(
        "Unpublished Job Notification - Acme - Product Developer III - Backend Engineering",
        "This is regarding your application for the posting - Acme - Product Developer III",
        "hirist.tech <info@hirist.tech>",
    )
    assert out["category"] == "rejection"
    assert "rejection.closure" in out["matched"]


def test_a_bare_removed_posting_notice_without_an_application_is_not_an_outcome():
    out = classify_email(
        "Job posting removed - Acme - Product Developer III", "", "hirist.tech <info@hirist.tech>"
    )
    assert out["category"] != "rejection"


def test_the_closure_subject_is_recognised_as_a_posting_closure():
    from backend.main import _email_reports_posting_closure

    assert _email_reports_posting_closure({
        "subject": "Unpublished Job Notification - Acme - Product Developer III",
        "snippet": "",
    })


def test_confirmation_wording_variants_are_application_receipts():
    """Job boards and Workday tenants phrase the receipt differently from the original list."""
    for subject, sender in (
        ("Thanks for applying to Acme! - Hi Candidate! Thanks for applying to Principal "
         "Software Engineer - Data at Acme", "Acme Hiring Team <careers@acme.test>"),
        ("Great News! We've Received Your Application for the Software Engineering PMTS "
         "(NodeJs, Javascript, Distributed Systems) Position", "acme@myworkday.com"),
    ):
        out = classify_email(subject, "", sender)
        assert out["category"] == "application_received", subject
        assert "application.receipt" in out["matched"]


def test_the_status_query_searches_for_receipt_wording():
    query = build_status_query()
    assert 'subject:"thanks for applying"' in query
    assert 'subject:"received your application"' in query


def test_auto_discovered_labels_widen_the_query(monkeypatch):
    from backend import gmail_client

    monkeypatch.setattr(gmail_client, "_LABEL_CACHE", {"at": 0.0, "labels": []})
    query = build_status_query(labels=["Jobs/Applications"])
    assert 'label:"Jobs/Applications"' in query


def test_label_discovery_keeps_job_labels_and_skips_system_labels(monkeypatch):
    from backend import gmail_client

    class _Labels:
        def list(self, userId):
            assert userId == "me"
            return self

        def execute(self):
            return {"labels": [
                {"name": "Jobs/Applications", "type": "user"},
                {"name": "CATEGORY_UPDATES", "type": "system"},
                {"name": "Receipts", "type": "user"},
            ]}

    class _Users:
        def labels(self):
            return _Labels()

    class _Service:
        def users(self):
            return _Users()

    monkeypatch.setattr(gmail_client, "_LABEL_CACHE", {"at": 0.0, "labels": []})
    assert gmail_client.discover_job_labels(_Service()) == ["Jobs/Applications"]


def test_saved_extra_senders_join_the_query():
    query = build_status_query(extra_senders=["acme.com", "globex.test"])
    assert "from:acme.com" in query
    assert "from:globex.test" in query
