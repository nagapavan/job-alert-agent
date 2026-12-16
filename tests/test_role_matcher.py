"""Role-to-application matcher: normalisation, scoring and ambiguity."""

from types import SimpleNamespace

from backend.role_matcher import match_role, normalize_role, score


def _job(job_id, title, requisition_id=None):
    return SimpleNamespace(id=job_id, title=title, requisition_id=requisition_id)


def test_normalize_role_strips_years_and_captures_requisition():
    text, req = normalize_role("Principal Software Engineer (14-20 yrs) (200061049)")
    assert "14" not in text and "yrs" not in text
    assert req == "200061049"


def test_years_suffix_does_not_block_an_exact_match():
    value, why = score("Principal Software Engineer (14-20 yrs)", "Principal Software Engineer")
    assert (value, why) == (1.0, "exact")


def test_a_distinguishing_specialisation_beats_a_generic_sibling():
    match = match_role(
        "Staff Software Engineer - NLP",
        [
            _job(1, "Staff Software Engineer - Payments"),
            _job(2, "Staff Software Engineer - NLP"),
        ],
    )
    assert match.job.id == 2
    assert match.matched_by == "exact"


def test_two_equally_fitting_titles_are_ambiguous():
    match = match_role(
        "Software Engineer",
        [_job(1, "Software Engineer"), _job(2, "Software Engineer")],
    )
    assert match.job is None
    assert match.ambiguous is True


def test_requisition_names_one_posting_even_when_titles_differ():
    match = match_role(
        "Principal Software Engineer (200061049)",
        [
            _job(1, "Principal Software Engineer", requisition_id="200061048"),
            _job(2, "Principal Engineer", requisition_id="200061049"),
        ],
    )
    assert match.job.id == 2
    assert match.matched_by == "requisition"


def test_generic_role_does_not_beat_a_distinguishing_sibling():
    # "Software Engineer" is a subset of every sibling; the exact sibling must win, not the subset.
    match = match_role(
        "Software Engineer",
        [
            _job(1, "Software Engineer"),
            _job(2, "Staff Software Engineer, Payments"),
        ],
    )
    assert match.job.id == 1
    assert match.matched_by == "exact"
