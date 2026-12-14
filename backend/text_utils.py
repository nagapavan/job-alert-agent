"""Text-length constants and the truncation idiom they share.

These are code invariants rather than tunables: each value is coupled to a specific code path, and
changing one without its counterpart silently changes behaviour — an embedding sample sliced
differently at index time and at query time compares vectors built from different text. They stay
separate constants even where the numbers coincide, because the reasons do not coincide.
"""

import re

EMBED_SAMPLE_CHARS = 400    # dismissal pattern/job text; index and query must slice identically
PROMPT_CONTEXT_CHARS = 600  # JD or resume excerpt handed to the model
HEADER_PROBE_CHARS = 400    # leading resume region used for contact/name detection
PREVIEW_CHARS = 400         # raw text echoed back to the SPA
SNIPPET_CHARS = 400         # stored Gmail snippet on a review-queue row


def truncate_preview(text: str, limit: int = PREVIEW_CHARS) -> str:
    """Cut ``text`` to ``limit`` characters, marking it with an ellipsis when it was longer."""
    text = text or ""
    return text[:limit] + ("..." if len(text) > limit else "")


_PAGE_SOURCE_MARKERS = re.compile(
    r"\b(?:var|let|const)\s+[A-Za-z_$][\w$]*\s*="
    r"|\bfunction\b\s*[\w$]*\s*\("
    r"|=>"
    r"|\bwindow\.[A-Za-z_$]"
    r"|\bdocument\.[A-Za-z_$]"
    r"|\.location\."
    r"|\.slice\s*\("
    r"|\.split\s*\("
    r"|\.find\s*\("
    r"|\bconsole\."
    r"|addEventListener\s*\("
    r"|getElementById\s*\("
    r"|\bthis\.[A-Za-z_$]"
    r"|__[A-Za-z][\w$]*\s*=",
)
_CODE_SYMBOLS = re.compile(r"[{}()\[\];=<>|&$#@\\]")
_CSS_DECLARATION = re.compile(r"[a-z-]+\s*:\s*[^;{}]{1,60};", re.IGNORECASE)
_CSS_SELECTOR = re.compile(r"\.[a-z][\w-]*\s*\{", re.IGNORECASE)
_SENTENCE_BREAK = re.compile(r"[.!?]\s+[A-Z]")
_PROSE_WORD = re.compile(r"\b[A-Za-z]{3,}\b")


def looks_like_page_source(text: str) -> bool:
    """True when ``text`` is page source (inline script or stylesheet), not readable prose.

    A posting extractor that falls back to a container's ``textContent`` picks up inline
    ``<script>`` bodies: LinkedIn, for one, ships a ``window.location``-parsing snippet inside
    the rendered page. Such a blob is long enough to clear a length floor and has no
    requirements to extract, so it must be rejected as "not a job description" rather than
    passed to requirement extraction. Two independent signals keep prose safe:

    - unambiguous code constructs (``window.``, ``document.``, ``=>``, ``var x =`` …);
    - source-like punctuation density, which English prose never reaches.

    The thresholds mirror ``looksLikeCode`` in ``extension/content/ats-autofill.js`` so the
    extension and the API agree on what a description is.
    """
    s = (text or "")[:2000].strip()
    if not s:
        return False
    strong = len(_PAGE_SOURCE_MARKERS.findall(s))
    sentences = len(_SENTENCE_BREAK.findall(s))
    density = len(_CODE_SYMBOLS.findall(s)) / len(s)
    # Code keywords alone are not decisive: a real posting can quote a snippet or mention
    # ``window.location``. Require source-like punctuation density or no sentence structure.
    if strong >= 2 and (sentences == 0 or density > 0.04):
        return True
    if strong >= 1 and density > 0.06:
        return True
    if (
        len(_CSS_DECLARATION.findall(s)) >= 3
        and _CSS_SELECTOR.search(s)
    ):
        return True
    prose_words = len(_PROSE_WORD.findall(s))
    return density > 0.12 and sentences == 0 and prose_words < len(s) / 40
