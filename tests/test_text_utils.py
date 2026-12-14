"""Guards for the page-source detector used by the interactive match endpoint.

A posting extractor that falls back to a container's textContent captures inline script bodies.
The text then clears the description length floor but has nothing to score, so the endpoint has to
recognise it before spending an LLM call.
"""

from backend.text_utils import looks_like_page_source

_SCRIPT = (
    "var __nspid = window.location.search.slice(1).split('&').find("
    "qp=>qp.includes('a=') ? true : false); var x = 1;"
)

_MINIFIED = (
    "!function(e){var t={};function n(r){if(t[r])return t[r].exports;"
    "var o=t[r]={i:r,l:!1,exports:{}};return e[r].call(o.exports,o,o.exports,n),"
    "o.l=!0,o.exports}n.m=e,n.c=t}([]);"
)

_STYLESHEET = (
    ".button{display:inline-flex;align-items:center;gap:8px;padding:10px 16px;"
    "border-radius:8px;color:#fff;background:#0f172a;font-weight:600}"
    ".button:hover{opacity:.9}"
)


def test_inline_script_fragment_is_page_source():
    assert looks_like_page_source(_SCRIPT)


def test_minified_bundle_is_page_source():
    assert looks_like_page_source(_MINIFIED)


def test_stylesheet_is_page_source():
    assert looks_like_page_source(_STYLESHEET)


def test_empty_text_is_not_page_source():
    assert not looks_like_page_source("")


def test_prose_job_description_is_not_page_source():
    text = (
        "We are looking for a Backend Engineer to join the platform team. You will design and "
        "ship APIs in Python, own the data model, and partner with product. Requirements: 5+ "
        "years of experience building production services; proficiency with SQL and distributed "
        "systems. Bonus: Kubernetes and Go. What you'll do: build services, review code, mentor."
    )
    assert not looks_like_page_source(text)


def test_engineering_jd_mentioning_js_constructs_is_not_page_source():
    text = (
        "This role focuses on frontend architecture. You will work with React, TypeScript and "
        "Node.js. We use arrow functions (=>) and modern ES modules. Requirements: 4+ years of "
        "experience, strong CSS skills, and a degree in a technical field. You'll own component "
        "design and performance work."
    )
    assert not looks_like_page_source(text)


def test_bulleted_jd_with_semicolons_is_not_page_source():
    text = (
        "Responsibilities: design APIs; review code; mentor engineers. Requirements: 3+ years "
        "of experience; strong SQL. Benefits: health cover; 401k; flexible hours."
    )
    assert not looks_like_page_source(text)


def test_jd_quoting_a_code_snippet_is_not_page_source():
    """A posting may quote code or mention an API without becoming page source."""
    text = (
        "We are hiring a platform engineer. You will maintain build tooling and docs. Example "
        "from our guide: const config = { retries: 3 }; and we use window.location for routing. "
        "Requirements: 4+ years of experience, strong Python. You will own CI."
    )
    assert not looks_like_page_source(text)
