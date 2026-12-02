from scripts.mail_audit import classify_rows, fate, sender_class, subject_template


def test_subject_template_masks_identities_and_variables():
    tpl = subject_template(
        "Updated Invitation from an unknown sender: Globex Technical Video Interview - "
        "Ada Lovelace @ Wed Nov 25, 2026 11am - 12pm (IST)"
    )
    assert "globex" not in tpl and "ada" not in tpl
    assert "video interview" in tpl
    assert "<date>" not in tpl or "@" not in tpl  # the calendar tail is trimmed
    assert "2026" not in tpl


def test_subject_template_masks_requisition_and_repo_prefix():
    assert "<req>" in subject_template("Screen with Globex - Engineer (200061049)")
    assert "job-alert-agent" not in subject_template("[ada/job-alert-agent] PR run failed: CI")
    assert "failed" in subject_template("[ada/job-alert-agent] PR run failed: CI")


def test_sender_class_buckets():
    assert sender_class("calendar-notification.google.com") == "calendar-relay"
    assert sender_class("jobalerts-noreply.linkedin.com") == "alert-sender"
    assert sender_class("greenhouse.io") == "ats-vendor"
    assert sender_class("gmail.com") == "freemail"
    assert sender_class("glassdoor.com") == "job-board"
    assert sender_class("acme.com") == "employer-domain"


def test_fate_reports_where_a_mail_dies():
    base = {"category": "interview", "listed_status": True, "listed_alert": False,
            "company": "Acme", "role": "Engineer", "id": "m1"}
    assert fate({**base, "category": "general"}, {"acme"}, set()) == "classified-general"
    assert fate({**base, "listed_status": False}, {"acme"}, set()) == "unlisted"
    assert fate({**base, "company": ""}, {"acme"}, set()) == "no-company"
    assert fate(base, {"globex"}, set()) == "company-not-tracked"
    assert fate({**base, "role": ""}, {"acme"}, set()) == "no-role"
    assert fate(base, {"acme"}, set()) == "trackable"
    assert fate(base, {"acme"}, {"m1"}) == "already-processed"


def test_alert_sender_is_listed_even_without_a_status_cue():
    row = {"id": "m2", "subject": "Globex and 36 other jobs you may be interested in",
           "from": "LinkedIn <jobalerts-noreply@linkedin.com>", "snippet": ""}
    out = classify_rows([row])[0]
    assert out["listed_alert"] is True
    assert out["sender_class"] == "alert-sender"


def test_sender_header_alias_is_accepted():
    row = {"id": "m3", "subject": "Video interview confirmation",
           "sender": "Recruiter <recruiter@acme.com>", "snippet": "your interview"}
    assert classify_rows([row])[0]["company"]
