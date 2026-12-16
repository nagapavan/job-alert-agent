"""Work-mode preference gating.

Postings frequently carry only a city in the location field and state the mode in the body
(LinkedIn especially). The gate must read that statement, and must not treat an incidental
mention ("remote teams", "hybrid cloud") as one.
"""

from backend.preference_filter import (
    PreferenceCriteria,
    PreferenceFilter,
    check_workmode_match,
    detect_work_mode,
)


def _filter(work_mode: str) -> PreferenceFilter:
    return PreferenceFilter(PreferenceCriteria(work_mode=work_mode))


def test_remote_accepts_body_statement_when_location_is_a_city():
    pf = _filter("remote")
    assert (
        pf.rejection_reason(
            "Principal Engineer",
            "Bengaluru, Karnataka, India",
            "We are a fully remote team. Work from anywhere in India.",
        )
        is None
    )


def test_remote_still_accepts_a_remote_location_field():
    pf = _filter("remote")
    assert pf.rejection_reason("Principal Engineer", "India (Remote)", "") is None


def test_remote_rejects_onsite_body_statement():
    pf = _filter("remote")
    assert (
        pf.rejection_reason(
            "Principal Engineer",
            "Bengaluru, India",
            "On-site role in our Bengaluru office.",
        )
        == "work_mode"
    )


def test_remote_rejects_posting_that_states_no_mode():
    pf = _filter("remote")
    assert (
        pf.rejection_reason("Principal Engineer", "Bengaluru, India", "Build services.")
        == "work_mode"
    )


def test_remote_rejects_negated_remote_statement():
    pf = _filter("remote")
    assert (
        pf.rejection_reason(
            "Principal Engineer",
            "Bengaluru, India",
            "This is not a remote position.",
        )
        == "work_mode"
    )


def test_hybrid_accepts_remote_and_hybrid_statements():
    pf = _filter("hybrid")
    assert (
        pf.rejection_reason("Engineer", "Bengaluru, India", "Fully remote role.") is None
    )
    assert (
        pf.rejection_reason(
            "Engineer", "Bengaluru, India", "Hybrid role: 2 days in office."
        )
        is None
    )


def test_onsite_rejects_a_hybrid_statement():
    pf = _filter("onsite")
    assert (
        pf.rejection_reason(
            "Engineer", "Bengaluru, India", "Hybrid role: 2 days in office."
        )
        == "work_mode"
    )


def test_all_mode_ignores_work_mode_entirely():
    pf = _filter("all")
    assert pf.rejection_reason("Engineer", "Bengaluru, India", "On-site role.") is None


def test_detect_work_mode_reads_strong_statements():
    assert detect_work_mode("We are a fully remote team.") == "remote"
    assert detect_work_mode("Remote-first culture with async standups.") == "remote"
    assert detect_work_mode("This is a hybrid role: 3 days in office.") == "hybrid"
    assert detect_work_mode("On-site role in our Bengaluru office.") == "onsite"


def test_detect_work_mode_ignores_incidental_mentions():
    assert detect_work_mode("You will collaborate with remote teams.") == ""
    assert detect_work_mode("We run hybrid cloud infrastructure on AWS.") == ""
    assert detect_work_mode("This is not a remote position.") == ""
    assert detect_work_mode("Competitive salary and health cover.") == ""


def test_workmode_without_a_description_stays_backward_compatible():
    assert check_workmode_match("Engineer", "India (Remote)", "remote")
    assert check_workmode_match("Engineer", "Bengaluru, India", "hybrid") is False
    assert not check_workmode_match("Engineer", "Bengaluru, India", "remote")
    assert check_workmode_match("Engineer", "Bengaluru, India", "onsite")


def test_work_mode_detail_names_the_postings_mode():
    pf = _filter("remote")
    desc = "Hybrid role: 2 days in office."
    reason = pf.rejection_reason("Engineer", "Bengaluru, India", desc)
    assert reason == "work_mode"
    assert pf.rejection_detail(reason, "Engineer", "Bengaluru, India", desc) == (
        "your preference is Remote, but this posting is Hybrid"
    )


def test_work_mode_detail_says_when_the_posting_is_silent():
    pf = _filter("remote")
    assert pf.rejection_detail("work_mode", "Engineer", "Bengaluru, India", "Build services.") == (
        "your preference is Remote, but this posting does not state a work mode"
    )


def test_work_mode_detail_uses_the_location_when_it_states_the_mode():
    pf = _filter("onsite")
    assert pf.rejection_detail("work_mode", "Engineer", "India (Remote)", "") == (
        "your preference is On-site, but this posting is Remote"
    )


def test_no_detail_for_other_rules():
    pf = _filter("remote")
    assert pf.rejection_detail("title", "Sales", "Bengaluru, India", "desc") is None
