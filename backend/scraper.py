import json
import logging
import re
import urllib.parse
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple  # noqa: UP035
from urllib import robotparser

import requests
from bs4 import BeautifulSoup

from backend.ai_helper import _clean_json_string, generate_text
from backend.config import AGENT_USER_AGENT, RESPECT_AI_USE_FILES, RESPECT_ROBOTS
from backend.header_segments import (
    classify_segment,
    parse_pipe_card,
    split_company_location,
)
from backend.matchers import check_title_match
from backend.prompts import company_intelligence_synthesis_system
from backend.title_parser import looks_like_role

logger = logging.getLogger("scraper")

HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) "
        "AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36"
    )
}

# Workday board URLs embed a locale segment (e.g. /en-US/External) that is NOT the site name.
_WORKDAY_LOCALE_RE = re.compile(r"^[a-z]{2}-[A-Za-z]{2}$")

# Self-identifying headers for HTML/index scraping (custom portals, Google for Jobs). Public ATS
# JSON APIs keep the standard browser UA defined above.
AGENT_HEADERS = {**HEADERS, "User-Agent": AGENT_USER_AGENT}

_robots_cache: Dict[str, Any] = {}


def _fetch_robots(robots_url: str, timeout: int = 5) -> str:
    """Fetches a robots.txt body. Returns "" on any failure (fail-open)."""
    try:
        res = requests.get(robots_url, headers=AGENT_HEADERS, timeout=timeout)
        if res.status_code == 200:
            return res.text or ""
    except Exception:
        pass
    return ""


def robots_allowed(url: str, user_agent: str = AGENT_USER_AGENT) -> bool:
    """
    True when the agent may fetch `url` per the host's robots.txt.

    Fail-open: any error (network, parse, non-200) is treated as allowed so a robots outage
    never blocks discovery. Only applied to HTML/index scraping — not public ATS JSON APIs.
    """
    if not RESPECT_ROBOTS:
        return True
    try:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return True
        origin = f"{parsed.scheme}://{parsed.netloc}"
        rp = _robots_cache.get(origin)
        if rp is None:
            rp = robotparser.RobotFileParser()
            rp.parse(_fetch_robots(f"{origin}/robots.txt").splitlines())
            _robots_cache[origin] = rp
        return rp.can_fetch(user_agent, url)
    except Exception as e:
        logger.debug(f"robots.txt check failed for {url}: {e}")
        return True


# Candidate machine-readable AI-use files, checked in order (first that exists wins).
_AI_USE_FILES = ("llms.txt", "ai.txt", ".well-known/ai.txt")
# Explicit deny signals in an AI-use file. These formats are NOT standardised, so this is a
# deliberately conservative, advisory check: only a clear deny blocks; anything else allows.
_AI_USE_DENY_RE = re.compile(
    r"^\s*(disallow|deny|no[-_]?ai|no[-_]?crawl|do[-_]?not[-_]?(crawl|scrape|train))",
    re.IGNORECASE | re.MULTILINE,
)
_ai_use_cache: Dict[str, Optional[bool]] = {}


def _fetch_ai_use_file(origin: str, timeout: int = 5) -> Optional[str]:
    """Returns the body of the first AI-use file present at ``origin``, else None."""
    for name in _AI_USE_FILES:
        try:
            res = requests.get(f"{origin}/{name}", headers=AGENT_HEADERS, timeout=timeout)
            if res.status_code == 200 and (res.text or "").strip():
                return res.text
        except Exception:  # noqa: BLE001 - absent/unreachable file is not an error
            continue
    return None


def ai_use_files_allowed(url: str) -> bool:
    """
    True when no AI-use file at ``url``'s origin explicitly denies crawling.

    Advisory + fail-open: absent files, unparseable content, or any error → allowed. Only an
    explicit deny directive blocks. See docs/POLITE_CRAWLING_AND_WORKDAY.md §2.3.
    """
    if not RESPECT_AI_USE_FILES:
        return True
    try:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("http", "https") or not parsed.netloc:
            return True
        origin = f"{parsed.scheme}://{parsed.netloc}"
        if origin not in _ai_use_cache:
            body = _fetch_ai_use_file(origin)
            _ai_use_cache[origin] = None if body is None else (not _AI_USE_DENY_RE.search(body))
        cached = _ai_use_cache[origin]
        return True if cached is None else cached
    except Exception as e:  # noqa: BLE001
        logger.debug(f"AI-use-file check failed for {url}: {e}")
        return True


def may_fetch(url: str, user_agent: str = AGENT_USER_AGENT) -> bool:
    """Single permission gate: robots.txt AND (advisory) AI-use files. Both fail open."""
    return robots_allowed(url, user_agent) and ai_use_files_allowed(url)


# -------------------------------------------------------------
# DuckDuckGo HTML Search Utility
# -------------------------------------------------------------


def search_ddg(query: str, max_results: int = 5) -> List[Dict[str, str]]:
    """
    Searches DuckDuckGo HTML endpoint and extracts organic search results.
    Returns list of dicts: {'title': ..., 'link': ..., 'snippet': ...}
    """
    if not query or not query.strip():
        return []

    encoded = urllib.parse.quote(query.strip())
    url = f"https://html.duckduckgo.com/html/?q={encoded}"

    try:
        res = requests.get(url, headers=HEADERS, timeout=6)
        if res.status_code != 200:
            logger.debug(f"DuckDuckGo search returned status {res.status_code}")
            return []

        soup = BeautifulSoup(res.text, "html.parser")
        results = []

        cards = soup.find_all("div", class_="result")
        for card in cards:
            if len(results) >= max_results:
                break

            title_el = card.find("a", class_="result__a")
            snippet_el = card.find("a", class_="result__snippet")

            if not title_el:
                continue

            raw_link = title_el.get("href", "")
            # Clean DDG redirect wrapper: //duckduckgo.com/l/?uddg=https%3A%2F%2F...
            if "uddg=" in raw_link:
                try:
                    parts = raw_link.split("uddg=")
                    clean_link = urllib.parse.unquote(parts[1].split("&")[0])
                except Exception:
                    clean_link = raw_link
            else:
                clean_link = raw_link

            title_text = title_el.get_text(strip=True)
            snippet_text = snippet_el.get_text(strip=True) if snippet_el else ""

            if clean_link and title_text:
                results.append(
                    {"title": title_text, "link": clean_link, "snippet": snippet_text}
                )

        return results
    except Exception as e:
        logger.debug(f"DuckDuckGo search notice for query '{query}': {e}")
        return []


# -------------------------------------------------------------
# Dynamic ATS Portal & Careers URL Extractor
# -------------------------------------------------------------


# Canonical ATS host markers, keyed by the portal id used in data/ats_portals.json.
ATS_HOST_MARKERS = {
    "greenhouse": ("greenhouse.io",),
    "lever": ("lever.co",),
    "ashby": ("ashbyhq.com",),
    "smartrecruiters": ("smartrecruiters.com",),
    "workable": ("workable.com",),
    "workday": ("myworkdayjobs.com", "workday.com"),
    "adp_workforce_now": ("workforcenow.adp.com",),
}


def ats_for_url(url: str) -> Optional[str]:
    """Returns the portal id that owns ``url``'s host, else None.

    Keeps a scan pinned to the ATS board a company actually lives on, so a careers URL is never
    reused as another portal's board slug (see docs/ATS_PORTALS.md §Risk tiers).
    """
    if not url or not isinstance(url, str) or not url.strip():
        return None
    try:
        parsed = urllib.parse.urlparse(url.strip() if "://" in url else f"https://{url.strip()}")
        host = (parsed.hostname or "").lower()
    except Exception:
        return None
    if not host:
        return None
    for portal_id, markers in ATS_HOST_MARKERS.items():
        for marker in markers:
            if host == marker or host.endswith("." + marker):
                return portal_id
    return None


def extract_slug_from_careers_url(url_or_name: str, ats: str) -> str:
    """Extracts clean board slug from career portal URL or company name.

    A URL that is not on ``ats``'s own host yields ``""`` — never the URL itself — so callers
    skip the portal instead of requesting ``/companies/https://careers.example.com/postings``.
    A plain company name still degrades to a name-derived slug for board discovery.
    """
    if not url_or_name or not url_or_name.strip():
        return ""
    val = url_or_name.strip()
    known_domains = (
        "greenhouse.io",
        "lever.co",
        "ashbyhq.com",
        "smartrecruiters.com",
        "workable.com",
    )
    looks_like_url = "://" in val or any(d in val for d in known_domains)
    if looks_like_url:
        try:
            parsed = urllib.parse.urlparse(val if "://" in val else f"https://{val}")
            path = parsed.path
            host = (parsed.hostname or "").lower()
            if ats in ATS_HOST_MARKERS and ats_for_url(val) != ats:
                return ""
            if ats == "greenhouse":
                if "for=" in val:
                    params = urllib.parse.parse_qs(parsed.query)
                    if "for" in params and params["for"]:
                        return params["for"][0].strip().lower()
                parts = [
                    p
                    for p in path.split("/")
                    if p and p not in ("v1", "boards", "embed", "jobs")
                ]
                if parts:
                    return parts[0].strip().lower()
            elif ats == "lever":
                parts = [
                    p for p in path.split("/") if p and p not in ("v0", "postings")
                ]
                if parts:
                    return parts[0].strip().lower()
            elif ats == "ashby":
                parts = [
                    p
                    for p in path.split("/")
                    if p and p not in ("posting-api", "job-board")
                ]
                if parts:
                    return parts[0].strip().lower()
            elif ats == "smartrecruiters":
                # api.smartrecruiters.com/v1/companies/{id} | careers.smartrecruiters.com/{id}
                parts = [
                    p for p in path.split("/") if p and p not in ("v1", "companies")
                ]
                if parts:
                    return parts[0].strip().lower()
            elif ats == "workable":
                # www.workable.com/api/accounts/{slug}
                if "api" in path and "accounts" in path:
                    parts = [
                        p for p in path.split("/") if p and p not in ("api", "accounts")
                    ]
                    if parts:
                        return parts[0].strip().lower()
                # {slug}.workable.com  (slug lives in the hostname)
                first_label = host.split(".")[0]
                if first_label and first_label not in ("apply", "www", "jobs"):
                    return first_label
                # apply.workable.com/{slug}/...
                parts = [p for p in path.split("/") if p]
                if parts:
                    return parts[0].strip().lower()
        except Exception:
            pass
    return val.lower().replace(" ", "")


def _register_ats_slug_resolvers() -> None:
    """Registers the config-driven engine's slug resolvers (see backend/ats/engine.py).

    Kept here so the engine reuses the exact same slug rules as the hand-written scrapers.
    """
    from backend.ats.engine import register_slug_resolver

    register_slug_resolver("careers_url")(extract_slug_from_careers_url)

    def _workday_board_resolver(url_or_name: str, ats: str) -> Dict[str, str]:
        """Returns the {tenant, shard, site, host} context for a Workday board URL, else {}.

        Tenants cannot be inferred from a company name, so a non-Workday value yields {} and the
        engine short-circuits. See docs/POLITE_CRAWLING_AND_WORKDAY.md §3.
        """
        board = _parse_workday_board(url_or_name or "")
        if not board:
            return {}
        # ``slug`` keeps the generic short-circuit working (empty → skip portal).
        return {**board, "slug": f"{board['tenant']}/{board['site']}"}

    register_slug_resolver("workday_board")(_workday_board_resolver)

    def _adp_workforce_now_resolver(url_or_name: str, ats: str) -> Dict[str, str]:
        """Returns the {cid, ccId, lang} context for an ADP WFN career-centre URL, else {}.

        ADP tenants are identified by the ``cid`` query parameter, which cannot be derived from a
        company name. Without it the resolver returns {} so the engine skips the portal instead
        of querying a guessed tenant (same rule as the Workday resolver).
        """
        url = (url_or_name or "").strip()
        if "workforcenow.adp.com" not in url.lower():
            return {}
        try:
            parsed = urllib.parse.urlparse(url if "://" in url else f"https://{url}")
            query = urllib.parse.parse_qs(parsed.query)
        except Exception:  # noqa: BLE001 - an unparsable URL is simply not an ADP board
            return {}
        cid = (query.get("cid") or [""])[0].strip()
        if not cid:
            return {}
        cc_id = (query.get("ccId") or [""])[0].strip() or "19000101_000001"
        lang = (query.get("lang") or [""])[0].strip() or "en_US"
        return {"cid": cid, "ccId": cc_id, "lang": lang, "slug": cid}

    register_slug_resolver("adp_workforce_now")(_adp_workforce_now_resolver)


_register_ats_slug_resolvers()


SHORT_DOMAINS = {
    "lnkd.in",
    "bit.ly",
    "tinyurl.com",
    "t.co",
    "ow.ly",
    "buff.ly",
    "ift.tt",
    "is.gd",
    "rebrand.ly",
    "cutt.ly",
}


# Query parameters that carry tracking data only. Posting ids (``jobId``, ``gh_jid``, ``cid``,
# ``lever-origin`` is tracking but ``lever-source`` too) must survive: stripping the whole query
# collapsed distinct postings into one URL (findings 52/54).
TRACKING_QUERY_KEYS = frozenset(
    {
        "ref", "referrer", "referer", "source", "src", "fbclid", "gclid", "msclkid",
        "mc_cid", "mc_eid", "trk", "trkinfo", "trackingid", "gh_src", "lever-source",
        "lever-origin", "originalSubdomain", "spm", "scid",
    }
)


def strip_tracking_params(url: str) -> str:
    """Removes only known tracking query params, keeping posting ids in the query."""
    if not url:
        return ""
    try:
        parsed = urllib.parse.urlparse(url)
    except Exception:  # noqa: BLE001 - an unparseable URL is returned as-is
        return url
    if not parsed.query:
        return url
    kept = [
        (key, value)
        for key, value in urllib.parse.parse_qsl(parsed.query, keep_blank_values=True)
        if not key.lower().startswith("utm_") and key.lower() not in TRACKING_QUERY_KEYS
    ]
    return urllib.parse.urlunparse(parsed._replace(query=urllib.parse.urlencode(kept)))


def normalize_job_url(url: str) -> str:
    """Comparable form of a posting URL for dedupe: no tracking params, no fragment, no trailing
    slash, lowercase scheme/host, ``www.`` dropped (finding 52)."""
    if not url:
        return ""
    try:
        parsed = urllib.parse.urlparse(url.strip())
    except Exception:  # noqa: BLE001
        return url.strip()
    scheme = (parsed.scheme or "https").lower()
    netloc = (parsed.netloc or "").lower()
    if netloc.startswith("www."):
        netloc = netloc[4:]
    path = parsed.path.rstrip("/")
    return strip_tracking_params(
        urllib.parse.urlunparse(
            parsed._replace(scheme=scheme, netloc=netloc, path=path, fragment="")
        )
    )


def unwrap_shortened_url(raw_url: str, timeout: int = 5) -> str:
    """
    Follows HTTP redirects for shortened URLs (lnkd.in, bit.ly, t.co, etc.)
    and strips common tracking query parameters.
    """
    if not raw_url or not isinstance(raw_url, str) or not raw_url.startswith("http"):
        return raw_url or ""

    clean_input = raw_url.strip()
    try:
        parsed = urllib.parse.urlparse(clean_input)
        hostname = (parsed.hostname or "").lower().replace("www.", "")

        if hostname in SHORT_DOMAINS or "lnkd.in" in clean_input:
            try:
                resp = requests.head(
                    clean_input, headers=HEADERS, allow_redirects=True, timeout=timeout
                )
                if resp.url and resp.url != clean_input:
                    clean_input = resp.url
                elif resp.status_code in (405, 403, 400):
                    with requests.get(
                        clean_input,
                        headers=HEADERS,
                        allow_redirects=True,
                        stream=True,
                        timeout=timeout,
                    ) as get_resp:
                        if get_resp.url:
                            clean_input = get_resp.url
            except Exception as e:
                logger.debug(f"Could not unwrap shortened URL {raw_url}: {e}")
    except Exception:
        pass

    try:
        parsed = urllib.parse.urlparse(clean_input)
        if "linkedin.com" not in (parsed.hostname or ""):
            query_dict = urllib.parse.parse_qs(parsed.query)
            filtered_query = {
                k: v
                for k, v in query_dict.items()
                if not k.lower().startswith("utm_")
                and k.lower()
                not in ("trk", "refid", "trackingid", "ref", "fbclid", "gclid")
            }
            new_query = urllib.parse.urlencode(filtered_query, doseq=True)
            clean_input = urllib.parse.urlunparse(parsed._replace(query=new_query))
    except Exception:
        pass

    return clean_input


def extract_portal_info_from_job_url(
    job_url: str, company_name: str = ""
) -> Optional[Dict[str, str]]:
    """
    Extracts canonical ATS apply link, career board root URL, portal type, and domain
    from a job application URL or LinkedIn externalApply redirect wrapper.
    """
    if not job_url or not job_url.strip():
        return None

    raw_url = unwrap_shortened_url(job_url.strip())

    # Unwrap LinkedIn redirect wrapper if present
    # e.g., https://www.linkedin.com/jobs/view/externalApply/12345?url=https%3A%2F%2Fboards.greenhouse.io%2Fstripe%2Fjobs%2F5892019&urlHash=abc
    if "externalApply" in raw_url and "url=" in raw_url:
        try:
            parsed = urllib.parse.urlparse(raw_url)
            params = urllib.parse.parse_qs(parsed.query)
            if "url" in params and params["url"]:
                raw_url = params["url"][0]
        except Exception:
            pass

    # Keep the query: ADP uses ?cid=&jobId=, Greenhouse ?gh_jid=. Only tracking params go.
    clean_apply_url = (
        strip_tracking_params(raw_url) if "linkedin.com" not in raw_url else raw_url
    )
    try:
        parsed = urllib.parse.urlparse(raw_url)
    except Exception:
        return None

    hostname = (parsed.hostname or "").lower()
    path = parsed.path

    careers_url = None
    portal_type = "Direct"
    domain = None

    # Greenhouse ATS
    if "greenhouse.io" in hostname:
        portal_type = "Greenhouse"
        slug = extract_slug_from_careers_url(raw_url, "greenhouse")
        if slug:
            careers_url = f"https://boards.greenhouse.io/{slug}"

    # Lever ATS
    elif "lever.co" in hostname:
        portal_type = "Lever"
        slug = extract_slug_from_careers_url(raw_url, "lever")
        if slug:
            careers_url = f"https://jobs.lever.co/{slug}"

    # Ashby ATS
    elif "ashbyhq.com" in hostname:
        portal_type = "Ashby"
        slug = extract_slug_from_careers_url(raw_url, "ashby")
        if slug:
            careers_url = f"https://jobs.ashbyhq.com/{slug}"

    # SmartRecruiters ATS
    elif "smartrecruiters.com" in hostname:
        portal_type = "SmartRecruiters"
        slug = extract_slug_from_careers_url(raw_url, "smartrecruiters")
        if slug:
            careers_url = f"https://careers.smartrecruiters.com/{slug}"

    # Workable ATS
    elif "workable.com" in hostname:
        portal_type = "Workable"
        slug = extract_slug_from_careers_url(raw_url, "workable")
        if slug:
            careers_url = f"https://apply.workable.com/{slug}/"

    # Workday ATS
    elif "myworkdayjobs.com" in hostname:
        portal_type = "Workday"
        parts = [p for p in path.split("/") if p]
        # Skip the locale segment (e.g. /en-US/) so we keep the real board/site name.
        site = next((p for p in parts if not _WORKDAY_LOCALE_RE.match(p)), None)
        if site:
            careers_url = f"{parsed.scheme}://{parsed.netloc}/{site}"
        else:
            careers_url = f"{parsed.scheme}://{parsed.netloc}"

    # General Direct Careers Portal
    elif "linkedin.com" not in hostname and hostname:
        portal_type = "Direct"
        if "careers" in path.lower() or "jobs" in path.lower():
            path_segments = [p for p in path.split("/") if p]
            if len(path_segments) > 1:
                careers_url = f"{parsed.scheme}://{parsed.netloc}/{path_segments[0]}"
            else:
                careers_url = f"{parsed.scheme}://{parsed.netloc}{path}"
        else:
            careers_url = f"{parsed.scheme}://{parsed.netloc}"
        domain = hostname.replace("www.", "")

    # No fabricated "<name>.com" fallback: the attribution matcher trusts `domain`, and inventing
    # one files mail and dedupe against a host that may belong to someone else (finding 55).
    return {
        "canonical_apply_url": clean_apply_url,
        "careers_url": careers_url,
        "portal_type": portal_type,
        "domain": domain,
    }


# -------------------------------------------------------------
# Greenhouse Careers Board Scraper
# -------------------------------------------------------------


def scrape_greenhouse_jobs(
    company_name: str,
    title_filters: Optional[List[str]] = None,
    city_filters: Optional[List[str]] = None,
    location_filters: Optional[List[str]] = None,
    work_mode: Optional[str] = None,
    max_matches: int = 35,
    careers_url: Optional[str] = None,
) -> List[Dict[str, str]]:
    """
    Fetches job listings from the Greenhouse Public Board API with early filtering.
    - Applies title, location, and work-mode filters early on lightweight payloads.
    - Fetches full HTML descriptions on-demand ONLY for candidate-matching positions (the board
      list already embeds ``content``, so the detail call fires only when that content is empty).

    Delegates to the config-driven engine (``data/ats_portals.json`` → ``paginated_json`` /
    ``greenhouse`` variant); see ``docs/ATS_GENERIC_ENGINE_PLAN.md``.
    """
    return _scrape_portal_via_engine(
        "greenhouse",
        company_name=company_name,
        title_filters=title_filters,
        city_filters=city_filters,
        location_filters=location_filters,
        work_mode=work_mode,
        max_matches=max_matches,
        careers_url=careers_url,
    )


# -------------------------------------------------------------
# Lever Careers Postings Scraper
# -------------------------------------------------------------


def scrape_lever_jobs(
    company_name: str,
    title_filters: Optional[List[str]] = None,
    city_filters: Optional[List[str]] = None,
    location_filters: Optional[List[str]] = None,
    work_mode: Optional[str] = None,
    max_matches: int = 35,
    careers_url: Optional[str] = None,
) -> List[Dict[str, str]]:
    """
    Fetches job listings from Lever Public Postings API with early filtering.

    Delegates to the config-driven engine (``data/ats_portals.json`` → ``simple_json`` shape);
    see ``docs/ATS_GENERIC_ENGINE_PLAN.md``. Endpoint: https://api.lever.co/v0/postings/{slug}?mode=json
    """
    return _scrape_portal_via_engine(
        "lever",
        company_name=company_name,
        title_filters=title_filters,
        city_filters=city_filters,
        location_filters=location_filters,
        work_mode=work_mode,
        max_matches=max_matches,
        careers_url=careers_url,
    )


def _scrape_portal_via_engine(portal_id: str, **kwargs) -> List[Dict[str, str]]:
    """Runs a portal through the config-driven engine (see backend/ats/engine.py)."""
    from backend.ats.engine import load_portal_configs, run_portal

    cfg = next((c for c in load_portal_configs() if c.id == portal_id), None)
    if cfg is None:
        return []
    return run_portal(cfg, **kwargs)


def scrape_ashby_jobs(
    company_name: str,
    title_filters: Optional[List[str]] = None,
    city_filters: Optional[List[str]] = None,
    location_filters: Optional[List[str]] = None,
    work_mode: Optional[str] = None,
    max_matches: int = 35,
    careers_url: Optional[str] = None,
) -> List[Dict[str, str]]:
    """
    Fetches job listings from Ashby Public Board API with early filtering.
    Endpoint: https://api.ashbyhq.com/posting-api/job-board/{board_slug}

    Delegates to the config-driven engine (``data/ats_portals.json`` → ``simple_json`` /
    ``ashby`` variant); see ``docs/ATS_GENERIC_ENGINE_PLAN.md``.
    """
    return _scrape_portal_via_engine(
        "ashby",
        company_name=company_name,
        title_filters=title_filters,
        city_filters=city_filters,
        location_filters=location_filters,
        work_mode=work_mode,
        max_matches=max_matches,
        careers_url=careers_url,
    )


def scrape_smartrecruiters_jobs(
    company_name: str,
    title_filters: Optional[List[str]] = None,
    city_filters: Optional[List[str]] = None,
    location_filters: Optional[List[str]] = None,
    work_mode: Optional[str] = None,
    max_matches: int = 35,
    careers_url: Optional[str] = None,
) -> List[Dict[str, str]]:
    """
    Fetches job postings from the SmartRecruiters public Posting API.

    Endpoint: GET https://api.smartrecruiters.com/v1/companies/{companyIdentifier}/postings
    List rows omit the apply URL and description; a per-posting detail call supplies them
    (mirrors the Greenhouse detail fetch). Pagination uses the API's `limit`/`offset`
    parameters. The shared client-side title/location matchers remain authoritative so server
    behaviour can never starve the final match (see docs/ATS_PORTALS.md §3.3).

    Delegates to the config-driven engine (``data/ats_portals.json`` → ``paginated_json`` /
    ``smartrecruiters`` variant); see ``docs/ATS_GENERIC_ENGINE_PLAN.md``.
    """
    return _scrape_portal_via_engine(
        "smartrecruiters",
        company_name=company_name,
        title_filters=title_filters,
        city_filters=city_filters,
        location_filters=location_filters,
        work_mode=work_mode,
        max_matches=max_matches,
        careers_url=careers_url,
    )


def scrape_workable_jobs(
    company_name: str,
    title_filters: Optional[List[str]] = None,
    city_filters: Optional[List[str]] = None,
    location_filters: Optional[List[str]] = None,
    work_mode: Optional[str] = None,
    max_matches: int = 35,
    careers_url: Optional[str] = None,
) -> List[Dict[str, str]]:
    """
    Fetches published job postings from Workable's public widget endpoint.

    Endpoint: GET https://apply.workable.com/api/v1/widget/accounts/{slug}?details=true
    (Workable redirects www.workable.com/api/accounts/{slug} to this widget URL.) The public
    feed exposes only published roles and has no server-side filters, so the shared client-side
    title/location matchers are applied here (see docs/ATS_PORTALS.md §3.3).

    Delegates to the config-driven engine (``data/ats_portals.json`` → ``simple_json`` /
    ``workable`` variant); see ``docs/ATS_GENERIC_ENGINE_PLAN.md``.
    """
    return _scrape_portal_via_engine(
        "workable",
        company_name=company_name,
        title_filters=title_filters,
        city_filters=city_filters,
        location_filters=location_filters,
        work_mode=work_mode,
        max_matches=max_matches,
        careers_url=careers_url,
    )


def _parse_workday_board(url: str) -> Optional[Dict[str, str]]:
    """
    Parses a Workday board/job URL into {tenant, shard, site, host}.

    Workday encodes three independent values that cannot be inferred from a company name:
      https://{tenant}.{shard}.myworkdayjobs.com/{locale?}/{site}/...
    """
    if not url or "myworkdayjobs.com" not in url:
        return None
    try:
        parsed = urllib.parse.urlparse(url if "://" in url else f"https://{url}")
        host = (parsed.hostname or "").lower()
        labels = host.split(".")
        if len(labels) < 3:
            return None
        tenant, shard = labels[0], labels[1]
        parts = [p for p in parsed.path.split("/") if p]
        site = next((p for p in parts if not _WORKDAY_LOCALE_RE.match(p)), "")
        if not tenant or not shard or not site:
            return None
        return {"tenant": tenant, "shard": shard, "site": site, "host": host}
    except Exception:
        return None


def _normalize_workday_external_path(external_path: str, site: str) -> str:
    """Strips a leading locale/site from Workday's externalPath for the CXS detail call."""
    parts = [p for p in (external_path or "").split("/") if p]
    if parts and _WORKDAY_LOCALE_RE.match(parts[0]):
        parts.pop(0)
    if parts and site and parts[0] == site:
        parts.pop(0)
    return "/" + "/".join(parts) if parts else ""


def scrape_workday_jobs(
    company_name: str,
    title_filters: Optional[List[str]] = None,
    city_filters: Optional[List[str]] = None,
    location_filters: Optional[List[str]] = None,
    work_mode: Optional[str] = None,
    max_matches: int = 35,
    careers_url: Optional[str] = None,
) -> List[Dict[str, str]]:
    """
    Fetches job postings from a Workday tenant's public CXS API.

    Board URL: https://{tenant}.{shard}.myworkdayjobs.com/{locale}/{site}
    List:   POST /wday/cxs/{tenant}/{site}/jobs   (JSON body: limit/offset/searchText)
    Detail: GET  /wday/cxs/{tenant}/{site}{externalPath}

    Tenant/shard/site cannot be guessed from a bare company name, so this scraper requires a
    Workday board URL (usually Company.careers_url). The shared client-side title/location
    matchers remain authoritative (see docs/ATS_PORTALS.md §3.3).

    Delegates to the config-driven engine (``data/ats_portals.json`` → ``post_json`` /
    ``workday`` variant); see docs/POLITE_CRAWLING_AND_WORKDAY.md.
    """
    return _scrape_portal_via_engine(
        "workday",
        company_name=company_name,
        title_filters=title_filters,
        city_filters=city_filters,
        location_filters=location_filters,
        work_mode=work_mode,
        max_matches=max_matches,
        careers_url=careers_url,
    )


def scrape_adp_workforce_now_jobs(
    company_name: str,
    title_filters: Optional[List[str]] = None,
    city_filters: Optional[List[str]] = None,
    location_filters: Optional[List[str]] = None,
    work_mode: Optional[str] = None,
    max_matches: int = 35,
    careers_url: Optional[str] = None,
) -> List[Dict[str, str]]:
    """
    Fetches job postings from an ADP Workforce Now career centre's public JSON API.

    Career-centre URL: https://workforcenow.adp.com/...recruitment.html?cid={cid}&ccId={ccId}
    List:   GET .../careercenter/public/events/staffing/v1/job-requisitions  ($skip/$top)
    Detail: GET .../job-requisitions/{itemID}

    The ``cid`` tenant id cannot be guessed from a company name, so this scraper requires an ADP
    career-centre URL (usually Company.careers_url) and returns nothing without one.

    Delegates to the config-driven engine (``data/ats_portals.json`` → ``paginated_json`` /
    ``adp`` variant); see docs/ATS_PORTALS.md §Risk tiers.
    """
    return _scrape_portal_via_engine(
        "adp_workforce_now",
        company_name=company_name,
        title_filters=title_filters,
        city_filters=city_filters,
        location_filters=location_filters,
        work_mode=work_mode,
        max_matches=max_matches,
        careers_url=careers_url,
    )


def is_uber_company(name: str) -> bool:
    """True only when ``name`` is Uber itself, not an employer whose name starts with "uber"."""
    tokens = re.sub(r"[^a-z0-9 ]", " ", (name or "").lower())
    tokens = re.sub(r"\s+", " ", tokens).strip().split()
    return bool(tokens) and tokens[0] == "uber"


def scrape_uber_jobs(pacer=None) -> List[Dict[str, str]]:
    """
    Fetches live job listings from Uber's public careers search API.

    Goes through the same permission gate and pacer as everything else: this is an unofficial
    endpoint the operator opted into, not a licence to post to uber.com unpaced.
    """
    url = "https://www.uber.com/api/loadSearchJobsResults"
    if not may_fetch(url):
        logger.info("Uber careers API is disallowed by robots/AI-use policy; skipping.")
        return []
    if pacer is None:
        try:
            from backend.ats.engine import active_pacer

            pacer = active_pacer()
        except Exception:  # noqa: BLE001 - pacing is best-effort
            pacer = None
    if pacer is not None:
        try:
            if not pacer.allow(url):
                logger.info("Uber careers API skipped: host is cooling down or over its ceiling.")
                return []
            pacer.wait(url)
        except Exception:  # noqa: BLE001
            pass
    headers = {**HEADERS, "content-type": "application/json", "x-csrf-token": "x"}
    payload = {"params": {"query": "", "limit": 40}}
    try:
        res = requests.post(url, headers=headers, json=payload, timeout=15)
        if res.status_code == 200:
            data = res.json()
            results = (data.get("data") or {}).get("results", [])
            jobs = []
            for item in results:
                title = item.get("title", "").strip()
                job_id = item.get("id")
                loc_obj = item.get("location") or {}
                city = loc_obj.get("city", "")
                country = loc_obj.get("countryName", "")
                loc_str = f"{city}, {country}".strip(", ") or "Remote / Various"

                if title and job_id:
                    jobs.append(
                        {
                            "title": title,
                            "url": f"https://www.uber.com/global/en/careers/list/{job_id}/",
                            "description": item.get("description")
                            or f"Uber opening for {title} in {loc_str}.",
                            "location": loc_str,
                            "source": "Uber Careers",
                            "source_type": "Direct",
                        }
                    )
            if jobs:
                return jobs
    except Exception as e:
        logger.warning(f"Uber API scraping failed: {e}")
    return []


def scrape_custom_jobs(portal_url: str) -> List[Dict[str, str]]:
    """
    Scrapes generic career websites for open position links using heuristics.
    """
    if not portal_url or not portal_url.strip():
        return []

    if not may_fetch(portal_url):
        logger.warning(
            f"robots.txt / AI-use files disallow scraping '{portal_url}'; skipping custom portal scan."
        )
        return []

    try:
        res = requests.get(portal_url, headers=AGENT_HEADERS, timeout=15)
        if res.status_code != 200:
            return []

        soup = BeautifulSoup(res.text, "html.parser")
        jobs = []
        seen_urls = set()

        for a in soup.find_all("a", href=True):
            href = a["href"]
            text = a.get_text(strip=True)
            href_lower = href.lower()
            text_lower = text.lower()

            # Heuristics for job posting URLs
            is_job_link = any(
                k in href_lower
                for k in ["/jobs/", "/job/", "/careers/", "/opening/", "/position/"]
            ) or any(
                k in text_lower
                for k in ["apply", "view opening", "view role", "details"]
            )

            if is_job_link:
                full_url = urllib.parse.urljoin(portal_url, href)
                if full_url not in seen_urls and len(text) > 3:
                    seen_urls.add(full_url)
                    jobs.append(
                        {
                            "title": text,
                            "url": full_url,
                            "description": "Click apply to view full role details on company portal.",
                            "location": "See portal",
                            "source": "Direct Careers Page",
                            "source_type": "Direct",
                        }
                    )

        return jobs
    except Exception as e:
        logger.warning(f"Custom portal scraping failed for '{portal_url}': {e}")
        return []


# -------------------------------------------------------------
# Company Intelligence & Talent Partners
# -------------------------------------------------------------


def gather_company_intelligence(
    company_name: str, job_title: str = "", provider: Optional[str] = None
) -> Dict[str, str]:
    """
    Gathers and synthesizes company news, products, salary ranges, and hiring processes.
    Uses DuckDuckGo searches + LLM summarization.
    """
    if not company_name or not company_name.strip():
        return {
            "description": "Company name not provided.",
            "recent_news": "",
            "salary_insights": "",
            "hiring_process": "",
            "market_position": "",
            "talking_points": "",
        }

    # 1. Search recent news & products
    news_results = search_ddg(
        f"{company_name} recent news products services 2026", max_results=3
    )
    news_ctx = "\n".join([f"- {r['title']}: {r['snippet']}" for r in news_results])

    # 2. Search salary ranges & levels
    salary_query = (
        f"{company_name} {job_title} salary range levels.fyi glassdoor"
        if job_title
        else f"{company_name} engineering salary ranges"
    )
    salary_results = search_ddg(salary_query, max_results=3)
    salary_ctx = "\n".join([f"- {r['title']}: {r['snippet']}" for r in salary_results])

    # 3. Search interview & hiring process
    interview_results = search_ddg(
        f"{company_name} interview process technical screening steps", max_results=3
    )
    interview_ctx = "\n".join(
        [f"- {r['title']}: {r['snippet']}" for r in interview_results]
    )

    # 4. Search company background, size, HQ & competitors
    market_results = search_ddg(
        f"{company_name} company size employees founded headquarters competitors",
        max_results=3,
    )
    market_ctx = "\n".join([f"- {r['title']}: {r['snippet']}" for r in market_results])

    system_prompt = company_intelligence_synthesis_system()

    user_prompt = (
        f"Target Company: {company_name}\nTarget Role: {job_title}\n\n"
        f"--- RAW NEWS / PRODUCTS DATA ---\n{news_ctx or 'No news results found.'}\n\n"
        f"--- RAW SALARY DATA ---\n{salary_ctx or 'No specific salary results found.'}\n\n"
        f"--- RAW HIRING PROCESS DATA ---\n{interview_ctx or 'No hiring process results found.'}\n\n"
        f"--- RAW BACKGROUND / MARKET DATA ---\n{market_ctx or 'No company background results found.'}"
    )

    try:
        raw_output = generate_text(
            system_prompt=system_prompt,
            user_prompt=user_prompt,
            json_mode=True,
            provider=provider,
            temperature=0.2,
            task_name=f"Intel-{company_name}",
        )
        cleaned = _clean_json_string(raw_output)
        parsed = json.loads(cleaned)

        return {
            "description": str(
                parsed.get("description", f"{company_name} is a technology company.")
            ),
            "recent_news": str(parsed.get("recent_news", "No recent news available.")),
            "salary_insights": str(
                parsed.get("salary_insights", "Compensation data unavailable.")
            ),
            "hiring_process": str(
                parsed.get("hiring_process", "Standard technical interview process.")
            ),
            "market_position": str(
                parsed.get("market_position", "Not found in sources.")
            ),
            "talking_points": str(
                parsed.get("talking_points", "Not found in sources.")
            ),
        }
    except Exception as e:
        logger.warning(f"Failed to synthesize company intelligence: {e}")
        return {
            "description": f"{company_name} is an active technology organization.",
            "recent_news": news_ctx[:300] if news_ctx else "No news available.",
            "salary_insights": salary_ctx[:300]
            if salary_ctx
            else "Competitive salary.",
            "hiring_process": interview_ctx[:300]
            if interview_ctx
            else "Standard screening process.",
            "market_position": market_ctx[:300]
            if market_ctx
            else "Not found in sources.",
            "talking_points": "Not found in sources.",
        }


def find_talent_partners(
    company_name: str, job_title: str = ""
) -> List[Dict[str, str]]:
    """
    Searches for technical recruiters or hiring managers for the target company on LinkedIn.
    """
    if not company_name or not company_name.strip():
        return []

    query = f"{company_name} recruiter OR talent partner {job_title} linkedin.com/in/"
    results = search_ddg(query, max_results=6)
    contacts = []

    for r in results:
        link = r.get("link", "")
        if "linkedin.com/in/" in link:
            # Clean name from title (e.g. "Jane Doe - Senior Recruiter - Acme | LinkedIn")
            raw_title = r.get("title", "")
            name_part = raw_title.split("-")[0].split("|")[0].split("–")[0].strip()

            contacts.append(
                {
                    "name": name_part or "Talent Partner",
                    "headline": r.get("snippet", "Recruiter / Talent Partner"),
                    "profile_url": link,
                }
            )

    return contacts


# -------------------------------------------------------------
# Due Diligence & Ghost Job Detection
# -------------------------------------------------------------


def evaluate_job_due_diligence(
    job_title: str,
    source_type: str,
    portal_jobs: List[Dict[str, str]],
    repost_count: int = 0,
) -> Dict[str, any]:
    """
    Performs due diligence on a job opportunity:
    1. If LinkedIn Job Alert: Checks if position actively exists on the direct company portal.
    2. Flags repeated reposts (repost_count >= 3) or phantom listings as a Probable Ghost Job.
    3. Returns {'is_ghost_job': bool, 'status_label': str, 'reason': str}
    """
    title_lower = job_title.lower()

    # Check if job title roughly matches any open job on direct portal
    found_on_portal = any(
        title_lower in (j.get("title", "").lower())
        or (j.get("title", "").lower()) in title_lower
        for j in portal_jobs
    )

    if source_type == "LinkedIn" and not found_on_portal and len(portal_jobs) > 0:
        return {
            "is_ghost_job": True,
            "status_label": "Probable Ghost Job",
            "reason": "Listed on LinkedIn alert, but not found on the active company careers portal.",
        }

    if repost_count >= 3:
        return {
            "is_ghost_job": True,
            "status_label": "Probable Ghost Job (Repeated Repost)",
            "reason": f"Position has been reposted {repost_count} times without being filled.",
        }

    if source_type == "Direct" or found_on_portal:
        return {
            "is_ghost_job": False,
            "status_label": "Genuine Opportunity",
            "reason": "Verified on direct company careers portal.",
        }

    return {
        "is_ghost_job": False,
        "status_label": "Unverified Listing",
        "reason": "Direct portal listings could not be independently queried.",
    }


# -------------------------------------------------------------
# Google for Jobs & Google Alerts Ingestion Engine
# -------------------------------------------------------------


def unwrap_google_redirect_url(url: str) -> str:
    """Unwraps Google redirect tracking links (google.com/url?...) to return the canonical destination URL."""
    if not url:
        return ""
    if "google.com/url" in url:
        try:
            parsed = urllib.parse.urlparse(url)
            params = urllib.parse.parse_qs(parsed.query)
            target = params.get("url") or params.get("q")
            if target and target[0]:
                return target[0]
        except Exception:
            pass
    return url


_GOOGLE_ALERT_ROLE_WORDS = (
    "engineer", "developer", "manager", "analyst", "designer", "scientist", "architect",
    "lead", "intern", "consultant", "administrator", "recruiter", "specialist", "director",
    "programmer", "devops", "sre", "qa", "tester",
)

_GOOGLE_ALERT_SPLIT_RE = re.compile(r"\s+[-–—|·]\s+|\s+at\s+", re.I)
_GOOGLE_ALERT_BLOCK_RE = re.compile(r"[\n•·]+")


def _clean_alert_segment(value: str) -> str:
    cleaned = re.sub(r"\s+", " ", value or "").strip(" \t-–—•|·,;")
    # Drop Google search operators / connector words that leak into snippet text.
    return re.sub(r"^(site:\S+|for|and)\s+", "", cleaned, flags=re.I)


def _parse_google_alert_text(text: str, email_subject: str = "") -> List[Dict[str, Any]]:
    """Extracts opportunity candidates from a plain-text Google Alerts snippet.

    Gmail is read metadata+snippet only (never the message body), so an alert's tracking links are
    not available on this path: candidates carry a title/company but no URL. Kept deliberately
    conservative — a block must contain a role word and a short, role-free company segment to
    become an opportunity, because snippet text is lossy and a false positive costs a real row.
    """
    body = re.sub(r"^\s*Google\s+Alert\s*[-–—:]\s*", "", text or "", flags=re.I)
    body = re.sub(r"^.*?\d+\s+new\s+results?\s+for\s+", "", body, flags=re.I)
    query_match = re.match(r"^\s*Google\s+Alert\s*[-–—:]\s*(.+)$", email_subject or "", re.I)
    if query_match:
        query = query_match.group(1).strip()
        if query:
            stripped = re.sub(r"^\s*" + re.escape(query) + r"\s*", "", body, flags=re.I)
            # Only drop the echoed query when a real posting survives it; otherwise the query is
            # itself the title ("Google Alert - software engineer" + "Software Engineer - Acme").
            if stripped != body and any(
                word in stripped.lower() for word in _GOOGLE_ALERT_ROLE_WORDS
            ):
                body = stripped

    jobs: List[Dict[str, Any]] = []
    for block in _GOOGLE_ALERT_BLOCK_RE.split(body):
        parts = [_clean_alert_segment(p) for p in _GOOGLE_ALERT_SPLIT_RE.split(block or "")]
        parts = [p for p in parts if p]
        if not parts:
            continue
        role_idx = next(
            (
                i
                for i, part in enumerate(parts)
                if any(word in part.lower() for word in _GOOGLE_ALERT_ROLE_WORDS)
            ),
            None,
        )
        if role_idx is None:
            continue
        title = parts[role_idx]
        if not 3 <= len(title) <= 120:
            continue
        company = ""
        for candidate in parts[role_idx + 1: role_idx + 2] + parts[max(0, role_idx - 1): role_idx]:
            if (
                candidate
                and candidate != title
                and 2 <= len(candidate) <= 40
                and len(candidate.split()) <= 4
                and not any(word in candidate.lower() for word in _GOOGLE_ALERT_ROLE_WORDS)
            ):
                company = candidate
                break
        if not company:
            continue
        jobs.append(
            {
                "title": title,
                "company": company,
                "location": "Remote / Various",
                "salary_range": "Competitive",
                "description": f"Discovered via Google Alert: {email_subject}".strip(),
                "url": "",
                "posted_at": "Recently Discovered",
                "source": "Google Alerts",
                "source_type": "Google",
            }
        )
        if len(jobs) >= 5:
            break

    seen = set()
    unique_jobs = []
    for job in jobs:
        key = (job["title"].lower(), job["company"].lower())
        if key in seen:
            continue
        seen.add(key)
        unique_jobs.append(job)
    return unique_jobs


# LinkedIn alert digests render one card per posting:
#     <title>
#     <company>
#     <location>
#     Top applicant            (badge, optional)
#     View job: https://www.linkedin.com/comm/jobs/view/...
# separated by a dashed rule. The plain-text body carries all of it.
_LINKEDIN_DIGEST_RULE_RE = re.compile(r"(?m)^\s*-{5,}\s*$")
_LINKEDIN_VIEW_JOB_RE = re.compile(r"(?im)^\s*view\s+job\s*:\s*(\S+)")
_LINKEDIN_DIGEST_BADGES = frozenset(
    {
        "top applicant", "easy apply", "be an early applicant", "actively recruiting",
        "promoted", "viewed", "new", "applied", "just posted", "job expired",
        "no longer accepting applications", "apply now", "see more jobs",
        "apply with resume & profile", "your job alert",
        "new jobs match your preferences",
    }
)


def _linkedin_badge(line: str) -> bool:
    lowered = (line or "").strip().lower().rstrip(".")
    if lowered in _LINKEDIN_DIGEST_BADGES:
        return True
    # Footer CTAs ("View all jobs: https://…") are not card lines; treating one as a title
    # created a job called "View all jobs: https://www.linkedin.com/comm/".
    if "://" in lowered or re.match(r"^(?:view|see|show|browse|apply)\b", lowered):
        return True
    return bool(re.match(r"^\d+\+?\s+new\s+jobs?\b", lowered)) or bool(
        re.match(r"^your\s+job\s+alert\b", lowered)
    )


def parse_linkedin_alert_cards(
    email_text: str, email_subject: str = "", max_jobs: int = 5
) -> List[Dict[str, Any]]:
    """Parses a LinkedIn job-alert digest body into opportunity candidates.

    Each card is typed rather than sliced positionally: the first role-looking line is the
    title, the next company-looking line the employer, the next place-looking line the
    location. Badge/CTA lines are ignored, and a card whose employer cannot be typed is
    dropped (a digest is not worth a junk company row).

    ``max_jobs`` caps how many postings one digest contributes — a digest can carry 30+.
    """
    text = (email_text or "").strip()
    if not text or "view job" not in text.lower():
        return []

    jobs: List[Dict[str, Any]] = []
    seen_urls = set()
    for block in _LINKEDIN_DIGEST_RULE_RE.split(text):
        view = _LINKEDIN_VIEW_JOB_RE.search(block)
        if not view:
            continue
        url = view.group(1).strip().rstrip(".,)")
        lines = [
            line.strip()
            for line in block[: view.start()].splitlines()
            if line.strip() and not _linkedin_badge(line)
        ]
        kinds = [classify_segment(line) for line in lines]
        title = company = location = ""
        for index, (kind, value) in enumerate(kinds):
            if kind != "title":
                continue
            for later in range(index + 1, len(kinds)):
                later_kind, later_value = kinds[later]
                if not company and later_kind == "company":
                    company = later_value
                    continue
                if company and not location and later_kind in ("location", "work_mode"):
                    location = later_value
                    break
            if company:
                title = value
                break
        if not (title and company) or "://" in title or not _digest_company_is_plausible(company):
            continue
        if url in seen_urls:
            continue
        seen_urls.add(url)
        jobs.append(
            {
                "title": title,
                "company": company,
                "location": location or "Remote / Various",
                "description": f"Discovered via LinkedIn alert: {email_subject}".strip(),
                "url": url,
                "source": "LinkedIn Job Alert",
                "source_type": "LinkedIn",
            }
        )
        if len(jobs) >= max(1, max_jobs):
            break
    return jobs


def parse_google_alerts_digest(
    email_html_or_text: str, email_subject: str = ""
) -> List[Dict[str, Any]]:
    """
    Parses Google Alerts digest emails (from googlealerts-noreply@google.com).
    Decodes tracking redirects and extracts job title, source employer/site, and snippet.

    Accepts HTML (real message body: links decoded into ``url``) or the plain-text snippet that
    the Gmail scan paths can actually read — see ``_parse_google_alert_text``.
    """
    if not email_html_or_text or not email_html_or_text.strip():
        return []

    if "<" not in email_html_or_text:
        return _parse_google_alert_text(email_html_or_text, email_subject)

    jobs = []
    soup = BeautifulSoup(email_html_or_text, "html.parser")

    # Try finding structured link blocks inside the email
    links = soup.find_all("a", href=True)
    for a in links:
        href = a["href"]
        text = a.get_text(strip=True)
        if not text or len(text) < 4:
            continue

        # Skip Google footer/settings links
        if any(
            skip in href.lower()
            for skip in [
                "google.com/alerts/manage",
                "google.com/alerts/remove",
                "support.google.com",
                "policies.google.com",
            ]
        ):
            continue

        canonical_url = unwrap_google_redirect_url(href)
        if not canonical_url or "google.com" in canonical_url:
            continue

        # Find surrounding snippet / parent container
        parent = a.find_parent(["td", "div", "li", "p", "tr"])
        snippet = ""
        company = "Discovered Employer"
        if parent:
            snippet = parent.get_text(" ", strip=True)
            # Try to identify company or site from URL
            try:
                domain = urllib.parse.urlparse(canonical_url).netloc.replace("www.", "")
                company = domain.split(".")[0].capitalize()
            except Exception:
                company = "Discovered via Google Alert"

        jobs.append(
            {
                "title": text,
                "company": company,
                "location": "Remote / Various",
                "salary_range": "Competitive",
                "description": snippet
                or f"Discovered via Google Alert: {email_subject}",
                "url": canonical_url,
                "posted_at": "Recently Discovered",
                "source": "Google Alerts",
                "source_type": "Google",
            }
        )

    # Deduplicate by URL
    seen_urls = set()
    unique_jobs = []
    for j in jobs:
        if j["url"] not in seen_urls:
            seen_urls.add(j["url"])
            unique_jobs.append(j)

    return unique_jobs


# Optional user-supplied employer aliases used to recognise an employer inside an email
# header. Ships empty; the heuristic regex below is the default path, so no real employer
# names are hardcoded in source.
_COMPANY_ALIASES_FILE = (
    Path(__file__).resolve().parent.parent / "data" / "company_aliases.json"
)
_company_aliases_cache: Optional[List[str]] = None


def _load_company_aliases() -> List[str]:
    """Loads the optional employer-alias list from data/company_aliases.json (a JSON array)."""
    global _company_aliases_cache
    if _company_aliases_cache is not None:
        return _company_aliases_cache
    aliases: List[str] = []
    try:
        if _COMPANY_ALIASES_FILE.exists():
            with open(_COMPANY_ALIASES_FILE, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, list):
                aliases = [str(x).strip() for x in data if str(x).strip()]
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning(f"Could not load company aliases: {exc}")
    _company_aliases_cache = aliases
    return aliases


# Freemail / personal-mail providers whose SLD must never become an employer name.
_FREEMAIL_DOMAINS = {
    "gmail.com", "googlemail.com", "outlook.com", "hotmail.com", "live.com",
    "yahoo.com", "ymail.com", "icloud.com", "me.com", "proton.me", "protonmail.com",
    "aol.com", "msn.com", "zoho.com", "fastmail.com", "gmx.com", "mail.com",
}

# ATS / aggregator / job-board sender domains whose SLD is a vendor, not the hiring company.
_EMAIL_ATS_DOMAINS = {
    "greenhouse.io", "greenhouse-mail.io", "lever.co", "jobs.lever.co", "ashbyhq.com",
    "myworkdayjobs.com", "myworkday.com", "workday.com", "smartrecruiters.com",
    "jobs.smartrecruiters.com", "hirist.tech", "kekamail.com", "karat.com", "karat.io",
    "recruiterflow.com", "recruiterflowmail.com", "jobgether.com",
    "workable.com", "icims.com", "taleo.net", "linkedin.com", "googlealerts-noreply.google.com",
    "indeed.com", "glassdoor.com", "ziprecruiter.com", "naukri.com", "wellfound.com",
    "angel.co", "monster.com", "builtin.com", "hirist.com", "foundit.com",
    # Interview scheduling / assessment vendors: they mail *on behalf of* the employer, so
    # their name is never the employer (a "Goodtime" application row was created this way).
    "goodtime.io", "modernloop.io", "calendly.com", "hirevue.com", "sparkhire.com",
    "vidcruiter.com", "paradox.ai", "eightfold.ai", "phenompeople.com",
    # E-signature notifications ("<Vendor> - <Employer> Offer Letter"): the signing vendor is
    # never the employer, and its own brand appears in the subject (a DocuSign envelope was
    # filed as a DocuSign application). Only the e-sign domain, not the employer's own domain.
    "docusign.net",
    # Enterprise recruiting clouds: <tenant>.cloud.oracle.com is an Oracle Recruiting tenant,
    # so the vendor would otherwise be filed as the employer (a JPMorgan mail became "Oracle").
    "cloud.oracle.com", "successfactors.com",
}


def _is_ats_or_freemail_domain(domain: str) -> bool:
    """True when a sender domain belongs to a job vendor or a personal-mail provider.

    Any subdomain of a blocked apex is also blocked (e.g. ``jobs.lever.co``), so we never
    infer an employer from a mailing relay that hides the hiring company.
    """
    d = (domain or "").strip().lower().lstrip("@")
    if not d:
        return True
    for blocked in _EMAIL_ATS_DOMAINS | _FREEMAIL_DOMAINS:
        if d == blocked or d.endswith("." + blocked):
            return True
    return False


def _is_freemail_domain(domain: str) -> bool:
    """True only for personal-mail providers (gmail/outlook/yahoo/…), not ATS vendors."""
    d = (domain or "").strip().lower().lstrip("@")
    if not d:
        return False
    for blocked in _FREEMAIL_DOMAINS:
        if d == blocked or d.endswith("." + blocked):
            return True
    return False


# Multi-part public suffixes (country/regional) so the SLD isn't mistaken for the brand:
# acme.co.uk -> brand "Acme", acme.com.au -> "Acme".
_MULTI_PART_TLDS = {
    "co.uk", "org.uk", "ac.uk", "gov.uk", "com.au", "com.br", "com.cn", "co.in",
    "co.jp", "com.mx", "com.sg", "co.nz", "com.hk", "com.my",
}


def _registrable_domain(domain: str) -> str:
    """Returns the registrable (apex) domain, honouring multi-part public suffixes."""
    labels = [lb for lb in (domain or "").lower().split(".") if lb]
    if len(labels) < 2:
        return domain or ""
    if len(labels) >= 3 and ".".join(labels[-2:]) in _MULTI_PART_TLDS:
        return ".".join(labels)
    return ".".join(labels[-2:])


def _sender_domain(sender: str) -> str:
    """Returns the registrable sender domain (e.g. ``acme.com`` from ``jobs@acme.com``)."""
    if not sender:
        return ""
    m = re.search(r"[\w.+-]+@([A-Za-z0-9.-]+)", sender)
    if not m:
        return ""
    return _registrable_domain(m.group(1).strip().lower().rstrip("."))


def infer_company_from_sender_domain(sender: str) -> Optional[str]:
    """Derives an employer name from the sender's email domain.

    ``"Varsha <varsha@acme.com>"`` -> ``"Acme"``. Strips ``+tag``/subdomains, takes the
    registrable apex, and title-cases the SLD. Returns ``None`` for ATS/aggregator/freemail
    senders so the tool never invents a company from ``noreply@linkedin.com`` or a personal box.
    """
    if not sender:
        return None
    m = re.search(r"[\w.+-]+@([A-Za-z0-9.-]+)", sender)
    if not m:
        return None
    domain = m.group(1).strip().lower().rstrip(".")
    if _is_ats_or_freemail_domain(domain):
        return None
    if _registrable_domain(domain) != domain:
        domain = _registrable_domain(domain)
    labels = [lb for lb in domain.split(".") if lb]
    if len(labels) < 2:
        return None
    # For a multi-part suffix (acme.co.uk) the brand label is the one before the suffix.
    if len(labels) >= 3 and ".".join(labels[-2:]) in _MULTI_PART_TLDS:
        sld = labels[-3]
    else:
        sld = labels[-2]
    if not sld or len(sld) < 2:
        return None
    return sld[:1].upper() + sld[1:]


# Company-name candidates that are phrase fragments, not real employers.
_COMPANY_BAD_TOKENS = {
    "your", "the", "our", "an", "interview", "interviews", "application", "process",
    "next", "role", "position", "job", "opportunity", "applying", "applied",
    "application", "submitted", "harvey", "was", "for", "at", "with", "and", "or",
}

# Trailing punctuation that would otherwise poison ilike matching / domain construction.
_COMPANY_TRAILING_PUNCT_RE = re.compile(r"[.|,|;|:|>]+$")


def _candidate_is_junk(candidate: str) -> bool:
    """Rejects prepositional-junk captures like 'Applying to Harvey' / '… was submitted'."""
    lowered = (candidate or "").strip().lower()
    if not lowered:
        return True
    if re.search(r"(?:applying\s+to\s+|applied\s+for\s+|was\s+submitted)", lowered):
        return True
    return any(tok in lowered.split() for tok in _COMPANY_BAD_TOKENS)


# Standard engineering-role ladder, loaded from data/role_titles.json (tracked, editable).
# Data-driven rather than hardcoded in source — mirrors data/skill_taxonomy.json.
_ROLE_TITLES_FILE = (
    Path(__file__).resolve().parent.parent / "data" / "role_titles.json"
)
_role_titles_cache: Optional[List[str]] = None


def _load_role_titles() -> List[str]:
    """Loads the optional role-title ladder from data/role_titles.json (a JSON array)."""
    global _role_titles_cache
    if _role_titles_cache is not None:
        return _role_titles_cache
    titles: List[str] = []
    try:
        if _ROLE_TITLES_FILE.exists():
            with open(_ROLE_TITLES_FILE, "r", encoding="utf-8") as fh:
                data = json.load(fh)
            if isinstance(data, list):
                titles = [str(x).strip() for x in data if str(x).strip()]
    except Exception as exc:  # pragma: no cover - defensive
        logger.warning(f"Could not load role titles: {exc}")
    _role_titles_cache = titles
    return titles


# Interview-scheduling mail states the role inside a sentence: "… for Software Engineering
# PMTS (Apache, Kafka, Terraform):" / "Invitation from an unknown sender: <role> with <Employer>".
# The generic role phrases below would collapse those to "Software Engineer", which then fails
# to match the tracked title. Only used when the subject is about an interview.
_RELAY_INTERVIEW_ROLE_RES = (
    re.compile(r"\binterview\s+for\s+([^:\n]{2,90}?)\s*:", re.I),
    re.compile(r"\bfor\s+([^:\n]{2,90}?)\s*:", re.I),
    re.compile(r"unknown\s+sender\s*:\s*([^:\n]{2,90}?)(?:\s+with\s+.+)?$", re.I),
)


# Invitation subjects often carry the recruiter's greeting after the role:
# "Interview Invite - <Employer> - Principal Software Architect-Hyderabad - Hi <Name> We are pleased"
_GREETING_TAIL_RE = re.compile(
    r"\s*[-\u2013\u2014]\s*(?:hi|hello|dear|greetings|good\s+(?:morning|afternoon|evening))\b.*$",
    re.I,
)


_DASH_SEGMENT_RE = re.compile(r"\s+[-–—]\s+")


def _typed_dash_segments(text: str):
    """``(company, role)`` from a dash-separated relay header.

    Job boards write ``<notice> - <Company> - <Role> - <Team>``. Segments must *type* as a
    company and a title before either is trusted, so ordinary prose with dashes is left alone.
    """
    segments = [s.strip() for s in _DASH_SEGMENT_RE.split(text or "") if s.strip()]
    if len(segments) < 3:
        return None, None
    kinds = [classify_segment(segment) for segment in segments]
    title_index = next((i for i, (kind, _) in enumerate(kinds) if kind == "title"), None)
    if title_index is None:
        return None, None
    # The employer is the last company-typed segment *before* the title; a leading notice
    # ("Interview invitation", "Application update") types as a company often enough that it
    # must not win.
    company_index = None
    for index in range(title_index - 1, -1, -1):
        kind, value = kinds[index]
        if kind != "company":
            continue
        if re.search(r"\b(?:notification|invitation|application|interview|update|alert|status|"
                     r"unpublished|reminder|thanks|applying|great news|received)\b", value, re.I):
            continue
        company_index = index
        break
    if company_index is None:
        return None, None
    titles = []
    for kind, value in kinds[title_index:]:
        if kind != "title":
            continue
        # A greeting or exclamation marks prose ("Hi Candidate! Thanks for applying to …"), not
        # a title segment, however many role words it happens to contain.
        if "!" in value or re.match(r"^(?:hi|hello|hey|thanks|thank you|great news|we(?:'ve| have))\b",
                                    value, re.I):
            break
        titles.append(value)
    if not titles:
        return None, None
    return kinds[company_index][1], " - ".join(titles)


def _resolve_role_from_email(subject: str, snippet: str = "") -> str:
    """Resolves a role title from an email, preferring the broad opportunity phrase regex.

    ``_OPPORTUNITY_ROLE_PHRASE_RE`` captures ``Software Engineer``-style roles; the
    seniority-only regex below catches ``Lead Engineer`` / ``Staff Engineer`` (no area word)
    and keeps any trailing qualifier (`` - Full Stack (AI)``), so real tracked titles stay
    matchable instead of collapsing to ``Software Engineer``. Falls back to the standard ladder.
    """
    lowered_subject = (subject or "").lower()
    if any(word in lowered_subject for word in ("interview", "invitation", "unknown sender")):
        for pattern in _RELAY_INTERVIEW_ROLE_RES:
            match = pattern.search(subject)
            if match:
                title = _GREETING_TAIL_RE.sub("", match.group(1).strip().strip(" .,-–—")).strip()
                # The capture is a sentence fragment unless it actually names a role
                # ("for your interviews with Microsoft" is not a title).
                if 3 <= len(title) <= 90 and looks_like_role(title):
                    return title

    # "Thanks for applying to <Role> at <Company>" and "We've received your application for the
    # <Role> Position" name the role in prose; the generic regex below would collapse both to a
    # role noun ("Software Engineer") and lose the specialisation. The body carries the same
    # phrasing on decision mail ("…your candidacy for the <Role> position"), so scan both.
    for source in (subject, snippet):
        for pattern in (
            r".*(?:applying|applied)\s+(?:to|for)\s+(?:the\s+)?(.+?)\s+at\s+",
            r".*(?:application|applied|candidacy)\s+for\s+(?:the\s+)?(.{3,120}?)\s+"
            r"(?:position|role|opening)\b",
            r".*\bfor\s+the\s+(.{3,120}?)\s+(?:position|role|opening)\b",
        ):
            # Greedy prefix: "Thanks for applying to Lyric! - Hi X! Thanks for applying to <Role>
            # at Lyric" repeats the phrase, and only the last occurrence names the role.
            match = re.search(pattern, source or "", re.I)
            if match:
                title = match.group(1).strip(" .,-–—")
                if 3 <= len(title) <= 110 and looks_like_role(title):
                    return title

    _dash_company, dash_role = _typed_dash_segments(subject)
    if dash_role and looks_like_role(dash_role):
        return dash_role

    for source in (subject, snippet):
        if not source:
            continue
        m = _OPPORTUNITY_ROLE_PHRASE_RE.search(source)
        if not m:
            m = _EMAIL_SENIORITY_ROLE_RE.search(source)
        if not m:
            continue
        title = m.group(1).strip()
        # Never read across a pipe: "Engineer || Sprinto || Remote" is a card, not a qualifier.
        qualifier = re.match(r"(\s*[(\-,\/][^:.\n|]{1,50})", source[m.end():])
        if qualifier:
            title = f"{title}{qualifier.group(1).rstrip(' ,')}".strip()
        title = _GREETING_TAIL_RE.sub("", title).strip()
        return title or None
    for r in _load_role_titles():
        if re.search(r"\b" + re.escape(r) + r"\b", subject, re.IGNORECASE):
            return r
    return None


# Work-mode tokens that read as a location suffix ("Principal Engineer - Remote").
_WORK_MODE_TOKENS = {"remote", "hybrid", "onsite", "on-site", "on site", "anywhere", "remote-first"}


def _looks_like_location(text: str) -> bool:
    """True when a trailing segment is a city or a work-mode token, not a role qualifier."""
    seg = (text or "").strip()
    if not seg or len(seg) > 40:
        return False
    if seg.lower() in _WORK_MODE_TOKENS:
        return True
    try:
        from backend.geo import is_place_name

        # Curated aliases + primary city names only: gazetteer alternate names are too noisy
        # ("NLP" is an alternate for Mbombela, ZA) and stripping them silently renames the role.
        return is_place_name(seg)
    except Exception:
        return False


def _split_role_location(role: str) -> tuple:
    """Splits a trailing location off a role title: ``Principal Engineer - Hyderabad`` ->
    (``Principal Engineer``, ``Hyderabad``). A real role qualifier (`` - Full Stack (AI)``) is
    kept intact because it is neither a city nor a work-mode token."""
    role = (role or "").strip()
    m = re.match(r"^(.*?)\s*[-|,]\s*([^-,|()]{2,40})$", role)
    if m and _looks_like_location(m.group(2)):
        return m.group(1).strip(), m.group(2).strip()
    return role, None


_ROLE_LEAD_IN_RE = re.compile(
    r"^(?:position\s+of|position\s*[:#-]\s*|application\s+for|your\s+application\s+for"
    r"|update\s+on|regarding|interview\s+for|offer\s+for|re\s*:\s*|fw[d]?\s*:\s*)\s*",
    re.IGNORECASE,
)
# A subject keeps talking after the role: a requisition number, a sentence, a pipe card's next
# segment. None of that is part of the title.
_ROLE_CUT_RE = re.compile(r",\s*\d{5,12}\b|\s[.!?]\s|\s*[|;]\s*")
_MAX_ROLE_CHARS = 110


def _clean_role_candidate(role: str) -> str:
    """Trims a role lifted out of a mail subject back to the title inside it.

    "position of Principal Software Engineer, 200012345. We appreciate your interest in a career"
    is one subject with a role in it, not a job title. Whitespace-separated dashes are left
    alone on purpose: "Senior Engineer - Platform" is a real title.
    """
    text = (role or "").strip()
    for _ in range(2):
        text = _ROLE_LEAD_IN_RE.sub("", text).strip()
    cut = _ROLE_CUT_RE.search(text)
    if cut:
        text = text[: cut.start()].strip()
    text = text.strip(" .,-–—:;")
    return text[:_MAX_ROLE_CHARS].strip()


def _resolve_role_and_location(subject: str, snippet: str = "") -> tuple:
    """Resolves the role and peels a trailing location into a separate field."""
    role = _resolve_role_from_email(subject, snippet)
    if not role:
        return None, None
    return _split_role_location(role)


def _employer_from_subject(subject: str) -> Optional[str]:
    """Extracts the real employer named in the subject (agency-relayed JDs).

    Order: typed pipe card -> ``with|at|from|for|by|about|to|on behalf of X`` regex.
    A candidate that is a work mode, a place, a bucket placeholder or a role phrase is never
    an employer ("Remote" used to be stored as the company), and a trailing parenthetical is
    peeled off as the location.
    """
    subject = subject or ""
    card = parse_pipe_card(subject)
    if card and card.get("company"):
        return card["company"]

    dash_company, _dash_role = _typed_dash_segments(subject)
    if dash_company:
        return dash_company

    # "<title> | <employer>" headers: the right-most segment that *types* as a company wins.
    # Typing is what stops "… | Remote" from being stored as an employer.
    if "|" in subject:
        for segment in reversed([s.strip() for s in re.split(r"\|\|?", subject)]):
            kind, value = classify_segment(segment)
            if kind == "company":
                return value

    comp_match = re.search(
        r"(?:on\s+behalf\s+of|with|at|from|for|by|about|to)\s+([A-Z][A-Za-z0-9\.\s]{2,25}?)"
        r"(?:\s*[:|\-,]|\(|\s+for|\s+regarding|\s+team|\s*$)",
        subject,
    )
    if comp_match:
        candidate, _location = split_company_location(comp_match.group(1))
        candidate = _COMPANY_TRAILING_PUNCT_RE.sub("", candidate).strip()
        if (
            not _candidate_is_junk(candidate)
            and _digest_company_is_plausible(candidate)
            and not looks_like_role(candidate)
        ):
            return candidate
    return None


def extract_company_and_role_from_email_header(
    subject: str, snippet: str = "", sender: str = ""
) -> Dict[str, Optional[str]]:
    """
    Extracts the employer, agency, role, and location from a recruiter/interview email.

    ``agency`` is derived from the sender domain (e.g. ``recruise.in`` -> "Recruise").
    ``employer`` is derived from the subject/snippet (aliases -> ``with|at|…|on behalf of X``
    -> pipe segment). ``company`` resolves to the employer when present, else the agency, so an
    agency relaying a JD for a real employer is tracked under the *employer* (dedup with a direct
    posting) while the agency is preserved separately for context.
    """
    # Alert bodies sometimes arrive as text/plain that still carries markup ("</u></a></h5>").
    snippet = re.sub(r"<[^>]{1,200}>", " ", snippet or "")
    snippet = re.sub(r"[ \t]{2,}", " ", snippet).strip()
    full_text = f"{subject} {snippet}".strip()

    # Agency = the sender's organisation (None for ATS/aggregator/freemail senders).
    agency = infer_company_from_sender_domain(sender)

    # A typed pipe card ("<subject> || <Title> || <Company> || <Location>") is structured:
    # read it positionally instead of guessing from the prose.
    card = parse_pipe_card(subject)
    if card and card.get("company"):
        return {
            "company": card["company"],
            "employer": card["company"],
            "agency": agency,
            "role": card["title"],
            "location": card.get("location"),
        }

    # Employer = the real hiring company named in the subject/body, if any.
    employer = None
    for comp in _load_company_aliases():
        pattern = r"\b" + re.escape(comp) + r"\b"
        if re.search(pattern, full_text, re.IGNORECASE):
            employer = comp
            break

    if not employer:
        employer = _employer_from_subject(subject)

    company = employer or agency

    role, location = _resolve_role_and_location(subject, snippet)
    if role:
        role = _clean_role_candidate(role)
    if not location:
        # "Principal Engineer: ... at Globex (Remote, India)" — the parenthetical is the place.
        _head, parenthetical = split_company_location(subject)
        if parenthetical:
            location = parenthetical

    return {
        "company": company,
        "employer": employer,
        "agency": agency,
        "role": role,
        "location": location,
    }


# Role phrases commonly embedded as the header of a job-alert snippet. Aggregators such as
# LinkedIn render their alert cards as "<Employer> <Role>: <blurb>", which lets us recover
# the real employer/title that the sender header alone cannot provide.
_OPPORTUNITY_ROLE_PHRASE_RE = re.compile(
    r"\b((?:(?:Principal|Staff|Senior|Sr\.?|Lead|Junior|Associate|Chief)\s+)?"
    r"(?:Software|Backend|Back[- ]?end|Frontend|Front[- ]?end|Full[- ]?Stack|Fullstack|"
    r"Data|Machine\s+Learning|ML|AI|Platform|Cloud|DevOps|Security|Mobile|Android|iOS|"
    r"QA|Test|Site\s+Reliability|SRE|Systems?|Embedded|Product|Project|Program|Engineering)"
    r"\s+(?:Engineer|Developer|Architect|Manager|Lead|Scientist|Analyst|Designer))",
    re.IGNORECASE,
)

# Email role phrases WITHOUT an area word: "Lead Engineer", "Staff Engineer", "Principal
# Engineer". _OPPORTUNITY_ROLE_PHRASE_RE requires an area token, so these would otherwise
# collapse to a generic title. Used as a fallback in _resolve_role_from_email.
_EMAIL_SENIORITY_ROLE_RE = re.compile(
    r"\b((?:Principal|Staff|Senior|Sr\.?|Lead|Junior|Associate|Chief)\s+"
    r"(?:Engineer|Developer|Architect|Manager|Scientist|Analyst|Designer))",
    re.IGNORECASE,
)

# Leading words that betray a blurb/sentence prefix rather than an employer name.
_OPPORTUNITY_COMPANY_STOPWORDS = {
    "we",
    "our",
    "the",
    "this",
    "these",
    "those",
    "join",
    "looking",
    "seeking",
    "hiring",
    "come",
    "are",
    "is",
    "a",
    "an",
    "new",
    "great",
    "exciting",
    "position",
    "role",
    "job",
    "opportunity",
    "apply",
    "now",
    "click",
    "see",
    "find",
    "your",
    "about",
    "at",
    "for",
    "with",
    "and",
    "or",
    "to",
    "be",
    "you",
    "they",
    "it",
}


# A LinkedIn alert digest renders one card as three lines directly above its "View job:" link:
#     <role>
#     <company>
#     <location>
#     [Top applicant | Apply with resume & profile | Be an early applicant]
#     View job: https://www.linkedin.com/comm/jobs/view/...
# Reading that block is structural, so it cannot mistake a department ("AI CoE", "FDE", "Ads") or a
# location ("Remote", "Singapore") for the employer the way the free-text heuristic can.

# Section labels that sit where an employer would be in a digest block.
_NOT_AN_EMPLOYER = {
    "fde times",
    "edge",
    "fast growing",
    "1 connection",
}


def parse_linkedin_alert_digest(text: str):
    """Return (role, company, location) from the first LinkedIn alert card, else None."""
    cards = parse_linkedin_alert_cards(text, max_jobs=1)
    if not cards:
        return None
    card = cards[0]
    return card["title"], card["company"], card.get("location")


def _digest_company_is_plausible(company: str) -> bool:
    name = (company or "").strip()
    if not name or len(name) > 60 or len(name.split()) > 5:
        return False
    if name.lower() in _NOT_AN_EMPLOYER or name.lower() in _OPPORTUNITY_COMPANY_STOPWORDS:
        return False
    if name.lower() in _WORK_MODE_TOKENS:
        return False  # "Remote" is a location, not an employer
    try:
        from backend.geo import is_place_name

        if is_place_name(name):
            return False  # a location is not an employer
    except Exception:
        pass
    return True


def extract_opportunity_company_and_title(
    snippet: str,
    subject: str = "",
    fallback_company: str = "",
    fallback_role: str = "",
) -> tuple:
    """
    Recovers the *real* employer and role from a job-alert snippet body.

    Aggregator senders (LinkedIn, Indeed, ...) put their own name in the email header, so
    `extract_company_and_role_from_email_header` yields the aggregator as the company and a
    generic role. Their alert cards, however, render as "<Employer> <Role>: <blurb>". This
    parses that leading header so distinct roles at different employers stay
    distinguishable. Falls back to the supplied values when no trustworthy header is found.
    """
    fallback_company = (fallback_company or "").strip()
    fallback_role = (fallback_role or "").strip()

    text = (snippet or "").strip()
    if not text:
        return fallback_company, fallback_role

    digest = parse_linkedin_alert_digest(text)
    if digest:
        role, company, _location = digest
        if _digest_company_is_plausible(company):
            return company.strip(), (role or fallback_role).strip()
        # A digest we cannot read is not a licence to guess: keep the supplied values.
        return fallback_company, fallback_role

    match = _OPPORTUNITY_ROLE_PHRASE_RE.search(text)
    if not match:
        return fallback_company, fallback_role

    company = text[: match.start()].strip(" \t\r\n-\u2013\u2014:|•·[]()")
    # Reject sentence fragments / blurb-like prefixes so we never invent an employer.
    words = company.split()
    if (
        not company
        or len(company) > 60
        or len(words) > 4
        or any(ch in company for ch in ".!?\n")
        or words[0].lower().strip("'\"") in _OPPORTUNITY_COMPANY_STOPWORDS
    ):
        return fallback_company, fallback_role

    title = match.group(1).strip()
    # Keep an immediately-following qualifier (" (Integrations)", " - AI Platform",
    # ", AI Email App", "/ Architect- AI") but stop at the blurb delimiter.
    qualifier = re.match(r"(\s*[(\-,\/][^:.\n]{1,50})", text[match.end() :])
    if qualifier:
        title = f"{title}{qualifier.group(1).rstrip(' ,')}".strip()

    return company, title or fallback_role


def fetch_google_jobs(
    query: str, location: Optional[str] = None, max_results: int = 15
) -> List[Dict[str, Any]]:
    """
    Direct HTTP scraper for Google for Jobs (ibp=htl;jobs) and SERP Schema.org JobPosting JSON-LD.
    Extracts high-signal job postings with title, company, location, salary, and direct URLs.
    """
    if not query or not query.strip():
        return []

    search_terms = query.strip()
    if location and location.strip():
        search_terms = f"{search_terms} in {location.strip()}"

    encoded_query = urllib.parse.quote(search_terms)
    # Primary URL with Google for Jobs intent
    url = f"https://www.google.com/search?q={encoded_query}&ibp=htl;jobs"

    if not may_fetch(url):
        logger.warning(
            "robots.txt / AI-use files disallow Google search scraping; skipping direct Google Jobs fetch."
        )
        return []

    jobs = []
    try:
        res = requests.get(url, headers=AGENT_HEADERS, timeout=8)
        if res.status_code == 200:
            soup = BeautifulSoup(res.text, "html.parser")

            # 1. Parse Schema.org JobPosting JSON-LD script blocks
            json_scripts = soup.find_all("script", type="application/ld+json")
            for script in json_scripts:
                try:
                    data = json.loads(script.string or "{}")
                    items = []
                    if isinstance(data, list):
                        items = data
                    elif isinstance(data, dict):
                        if data.get("@type") == "JobPosting":
                            items = [data]
                        elif "@graph" in data:
                            items = [
                                g
                                for g in data["@graph"]
                                if g.get("@type") == "JobPosting"
                            ]

                    for item in items:
                        if len(jobs) >= max_results:
                            break

                        org = item.get("hiringOrganization")
                        company_name = (
                            org.get("name")
                            if isinstance(org, dict)
                            else (str(org) if org else "Google Jobs Partner")
                        )

                        loc = item.get("jobLocation", {})
                        loc_str = "Remote / Various"
                        if isinstance(loc, dict):
                            addr = loc.get("address", {})
                            if isinstance(addr, dict):
                                loc_parts = [
                                    addr.get("addressLocality"),
                                    addr.get("addressRegion"),
                                    addr.get("addressCountry"),
                                ]
                                loc_str = (
                                    ", ".join(p for p in loc_parts if p) or loc_str
                                )
                        elif isinstance(loc, str):
                            loc_str = loc

                        salary_info = "Competitive"
                        sal = item.get("baseSalary")
                        if isinstance(sal, dict):
                            val = sal.get("value", {})
                            if isinstance(val, dict) and val.get("value"):
                                salary_info = (
                                    f"${val.get('value')} {sal.get('currency', 'USD')}"
                                )

                        apply_url = item.get("url") or item.get("sameAs") or url

                        jobs.append(
                            {
                                "title": item.get("title", "Open Opportunity"),
                                "company": company_name,
                                "location": loc_str,
                                "salary_range": salary_info,
                                "description": item.get("description", ""),
                                "url": unwrap_google_redirect_url(apply_url),
                                "posted_at": item.get("datePosted", "Recently posted"),
                                "source": "Google Jobs",
                                "source_type": "Google",
                            }
                        )
                except Exception as e:
                    logger.debug(f"JSON-LD parse error: {e}")

            # 2. Fallback / supplementary DOM parsing for standard Google Job cards
            if len(jobs) < max_results:
                # Target Google Jobs card containers
                cards = soup.find_all(
                    ["div", "li"],
                    class_=lambda c: (
                        c
                        and any(
                            k in str(c)
                            for k in [
                                "PwjeAc",
                                "gWSBe",
                                "iFjolb",
                                "pE8eif",
                                "sp-c",
                                "KLsYvd",
                                "BjJfJf",
                            ]
                        )
                    ),
                )
                for card in cards:
                    if len(jobs) >= max_results:
                        break

                    # Extract title
                    title_el = card.find(
                        ["div", "h2", "a", "span"],
                        class_=lambda c: (
                            c
                            and any(
                                k in str(c)
                                for k in [
                                    "BjJfJf",
                                    "PUpOsf",
                                    "title",
                                    "heading",
                                    "t-bold",
                                ]
                            )
                        ),
                    )
                    title = title_el.get_text(strip=True) if title_el else ""
                    if (
                        not title
                        or len(title) < 3
                        or any(j["title"].lower() == title.lower() for j in jobs)
                    ):
                        continue

                    # Extract company
                    company_el = card.find(
                        ["div", "span"],
                        class_=lambda c: (
                            c
                            and any(
                                k in str(c)
                                for k in ["vNEEBe", "wvy6fc", "company", "employer"]
                            )
                        ),
                    )
                    company = (
                        company_el.get_text(strip=True)
                        if company_el
                        else "Target Employer"
                    )

                    # Extract location
                    loc_el = card.find(
                        ["div", "span"],
                        class_=lambda c: (
                            c
                            and any(
                                k in str(c) for k in ["Qk80nd", "oc1tfd", "location"]
                            )
                        ),
                    )
                    location_str = (
                        loc_el.get_text(strip=True) if loc_el else "Remote / Various"
                    )

                    # Extract link
                    link_el = card.find("a", href=True)
                    job_url = (
                        unwrap_google_redirect_url(link_el["href"])
                        if link_el
                        else f"https://www.google.com/search?q={encoded_query}&ibp=htl;jobs"
                    )

                    # Extract snippet / description
                    snippet_el = card.find(
                        ["div", "span"],
                        class_=lambda c: (
                            c
                            and any(
                                k in str(c)
                                for k in ["HBvxfe", "WbZuDe", "Yflw0c", "snippet"]
                            )
                        ),
                    )
                    snippet = (
                        snippet_el.get_text(" ", strip=True)
                        if snippet_el
                        else f"Opening for {title} at {company}."
                    )

                    jobs.append(
                        {
                            "title": title,
                            "company": company,
                            "location": location_str,
                            "salary_range": "Competitive",
                            "description": snippet,
                            "url": job_url,
                            "posted_at": "Discovered via Google Jobs",
                            "source": "Google Jobs",
                            "source_type": "Google",
                        }
                    )

    except Exception as e:
        logger.warning(f"Direct Google Jobs HTTP scrape encountered: {e}")

    # 3. If Google anti-bot / HTML blocks returned 0 results, query DuckDuckGo
    if not jobs:
        try:
            ddg_query = f"{search_terms} jobs apply site:greenhouse.io OR site:lever.co OR site:ashbyhq.com OR site:workday.com OR careers"
            ddg_results = search_ddg(ddg_query, max_results=max_results)
            for r in ddg_results:
                raw_title = r.get("title", "").strip()
                title_clean = raw_title.split(" - ")[0].split(" | ")[0].strip()
                company_guess = "Direct Employer"
                if " - " in raw_title:
                    company_guess = raw_title.split(" - ")[-1].strip()
                elif " | " in raw_title:
                    company_guess = raw_title.split(" | ")[-1].strip()

                if title_clean and len(title_clean) > 3:
                    jobs.append(
                        {
                            "title": title_clean,
                            "company": company_guess,
                            "location": location or "Remote / Various",
                            "salary_range": "Competitive",
                            "description": r.get(
                                "snippet",
                                f"Opportunity for {title_clean} at {company_guess}",
                            ),
                            "url": r.get("link", ""),
                            "posted_at": "Recently Discovered",
                            "source": "Google Jobs",
                            "source_type": "Google",
                        }
                    )
        except Exception as ddg_err:
            logger.debug(f"DDG fallback for Google Jobs search notice: {ddg_err}")

    # Deduplicate by title + company
    seen = set()
    deduped = []
    for j in jobs:
        key = (j["title"].lower().strip(), j["company"].lower().strip())
        if key not in seen:
            seen.add(key)
            deduped.append(j)

    return deduped[:max_results]


# -------------------------------------------------------------
# Greenhouse Application Status & Active Probe
# -------------------------------------------------------------


def check_greenhouse_application_status(status_url: str) -> Dict[str, Any]:
    """
    Checks the status of an application via Greenhouse tokenized status URLs.
    Extracts status (e.g. In Review, Closed, Interviewing), submission date, job title, and company.
    """
    if not status_url or not status_url.strip():
        return {
            "status": "Unknown",
            "is_active": False,
            "submitted_date": "",
            "job_title": "",
            "company": "",
            "raw_details": "No status URL provided.",
        }

    try:
        res = requests.get(status_url, headers=HEADERS, timeout=12)
        if res.status_code != 200:
            return {
                "status": "Inactive / Not Found",
                "is_active": False,
                "submitted_date": "",
                "job_title": "",
                "company": "",
                "raw_details": f"HTTP {res.status_code}",
            }

        soup = BeautifulSoup(res.text, "html.parser")
        full_text = soup.get_text(" ", strip=True)

        is_closed = any(
            k in full_text.lower()
            for k in [
                "no longer accepting applications",
                "position has been filled",
                "position is closed",
                "job has been closed",
                "application closed",
                "unsuccessful",
                "not moving forward",
            ]
        )

        status_text = "In Review"
        if is_closed:
            status_text = "Closed / Not Selected"
        elif "interview" in full_text.lower():
            status_text = "Interviewing"
        elif "offer" in full_text.lower():
            status_text = "Offer Stage"

        # Extract title from h1, h2, or page title
        job_title = ""
        company = ""

        title_el = soup.find(
            ["h1", "h2", "div", "span"],
            class_=lambda c: (
                c
                and any(
                    k in str(c).lower()
                    for k in ["job-title", "title", "role", "heading"]
                )
            ),
        )
        if title_el:
            job_title = title_el.get_text(strip=True)

        comp_el = soup.find(
            ["div", "span", "h3"],
            class_=lambda c: (
                c
                and any(
                    k in str(c).lower() for k in ["company", "employer", "organization"]
                )
            ),
        )
        if comp_el:
            company = comp_el.get_text(strip=True)

        if not company and soup.title:
            title_parts = soup.title.get_text(strip=True).split("|")
            if len(title_parts) > 1:
                company = title_parts[-1].strip()

        submitted_date = ""
        date_match = re.search(
            r"submitted on\s+([A-Za-z]+\s+\d{1,2},?\s+\d{4})", full_text, re.IGNORECASE
        )
        if date_match:
            submitted_date = date_match.group(1).strip()

        return {
            "status": status_text,
            "is_active": not is_closed,
            "submitted_date": submitted_date,
            "job_title": job_title,
            "company": company,
            "raw_details": full_text[:400],
        }
    except Exception as e:
        logger.warning(f"Error checking Greenhouse application status: {e}")
        return {
            "status": "Error Checking Status",
            "is_active": False,
            "submitted_date": "",
            "job_title": "",
            "company": "",
            "raw_details": str(e),
        }


# Closing phrases used by the generic HTTP probe. Kept lowercase for substring matching.
CLOSED_JOB_MARKERS = (
    "this job is no longer available",
    "position has been closed",
    "job posting has closed",
    "no longer accepting applications",
    "this job has expired",
    "position is closed",
)


def _probe_get(url: str, *, pacer=None, timeout: int = 10):
    """Permission-gated, paced GET shared by the requisition-liveness probes (finding 40).

    Returns the response, or None when the request may not be made right now (robots/AI-use
    deny, host cooling down, or the per-run ceiling). Callers treat None as "unknown", which
    their existing policy maps to "assume active": a refused request must never look like a
    closed requisition and auto-reject a real application.
    """
    if not may_fetch(url):
        logger.info(f"Liveness probe skipped: policy disallows {url}")
        return None
    if pacer is None:
        try:
            from backend.ats.engine import active_pacer

            pacer = active_pacer()
        except Exception:  # noqa: BLE001 - pacing is best-effort
            pacer = None
    if pacer is not None:
        try:
            if not pacer.allow(url):
                logger.info(
                    f"Liveness probe skipped: {url} is cooling down or over its run ceiling."
                )
                return None
            pacer.wait(url)
        except Exception:  # noqa: BLE001
            pass
    try:
        return requests.get(url, headers=HEADERS, timeout=timeout)
    except Exception as e:  # noqa: BLE001
        logger.debug(f"Liveness probe request failed for {url}: {e}")
        return None


def probe_job_url_active(job_url: str, timeout: int = 10, pacer=None) -> bool:
    """
    Portal-agnostic requisition probe, shared as the fallback for every ATS probe.

    Returns True when a listing still looks open and False only when it is clearly closed
    (HTTP 404/410, or a known closing phrase on an otherwise-200 page). Network/parse errors
    are treated as "assume active" so a transient failure never auto-rejects a real application.
    """
    if not job_url or not job_url.strip():
        return False
    res = _probe_get(job_url, pacer=pacer, timeout=timeout)
    if res is None:
        # Refused or unreachable: unknown, never "closed".
        return True
    if res.status_code in (404, 410):
        return False
    if res.status_code == 200:
        text = (res.text or "").lower()
        if any(marker in text for marker in CLOSED_JOB_MARKERS):
            return False
        return True
    return True


def _extract_lever_slug_and_posting_id(job_url: str) -> Tuple[str, str]:
    """Extracts (site_slug, posting_id) from a Lever job/apply or Public API URL."""
    if not job_url or not job_url.strip():
        return "", ""
    try:
        parsed = urllib.parse.urlparse(job_url.strip())
        parts = [p for p in parsed.path.split("/") if p and p.lower() != "apply"]
        slug = parts[0].strip().lower() if parts else ""
        posting_id = parts[1].strip() if len(parts) > 1 else ""
        return slug, posting_id
    except Exception:
        return "", ""


def probe_lever_job_active(job_url: str, pacer=None) -> bool:
    """
    Probes a Lever posting via the Public Postings API.

    Lever's public Postings API only exposes `published` postings, so a closed or unlisted
    requisition returns HTTP 404. Internal/closed postings are invisible to the public API by
    design. Falls back to the shared generic HTTP probe when the site slug or posting id cannot
    be parsed from the URL.
    """
    if not job_url or not job_url.strip():
        return False

    slug, posting_id = _extract_lever_slug_and_posting_id(job_url)
    if slug and posting_id:
        api_url = f"https://api.lever.co/v0/postings/{slug}/{posting_id}"
        res = _probe_get(api_url, pacer=pacer)
        if res is not None:
            if res.status_code == 200:
                return True
            if res.status_code in (404, 410):
                return False

    return probe_job_url_active(job_url, pacer=pacer)


def _extract_smartrecruiters_slug_and_posting_id(job_url: str) -> Tuple[str, str]:
    """Extracts (company_identifier, posting_id) from a SmartRecruiters job or API URL."""
    if not job_url or not job_url.strip():
        return "", ""
    slug = extract_slug_from_careers_url(job_url, "smartrecruiters")
    posting_id = ""
    try:
        parsed = urllib.parse.urlparse(
            job_url if "://" in job_url else f"https://{job_url}"
        )
        parts = [p for p in parsed.path.split("/") if p]
        if "postings" in parts:
            idx = parts.index("postings")
            if len(parts) > idx + 1:
                posting_id = parts[idx + 1]
        elif slug:
            for i, p in enumerate(parts):
                if p.lower() == slug.lower() and i + 1 < len(parts):
                    posting_id = parts[i + 1]
                    break
    except Exception:
        pass
    # Public URLs use "<numericId>-<slug>"; keep just the numeric posting id.
    m = re.match(r"^(\d+)-", posting_id)
    if m:
        posting_id = m.group(1)
    return slug, posting_id


def probe_smartrecruiters_job_active(job_url: str, pacer=None) -> bool:
    """
    Probes a SmartRecruiters posting via the public Posting API.

    The posting detail exposes an `active` boolean, so this is a direct open/closed signal
    rather than a 404 heuristic. Falls back to the shared generic HTTP probe when the company
    id or posting id cannot be parsed (or when the API requires auth for that tenant).
    """
    if not job_url or not job_url.strip():
        return False

    slug, posting_id = _extract_smartrecruiters_slug_and_posting_id(job_url)
    if slug and posting_id:
        api_url = (
            f"https://api.smartrecruiters.com/v1/companies/{slug}/postings/{posting_id}"
        )
        res = _probe_get(api_url, pacer=pacer)
        if res is not None:
            if res.status_code == 200:
                try:
                    data = res.json() or {}
                except Exception:  # noqa: BLE001 - a bad body is not a closed posting
                    data = {}
                active = data.get("active")
                return True if active is None else bool(active)
            if res.status_code in (404, 410):
                return False

    return probe_job_url_active(job_url, pacer=pacer)


def probe_greenhouse_job_active(job_url: str, pacer=None) -> bool:
    """
    Probes if a Greenhouse job requisition remains actively open via Public API or HTTP probe.
    """
    if not job_url or not job_url.strip():
        return False

    slug = extract_slug_from_careers_url(job_url, "greenhouse")

    # Try to extract job ID
    job_id = None
    id_match = re.search(r"/jobs/(\d+)", job_url)
    if not id_match:
        id_match = re.search(r"gh_jid=(\d+)", job_url)
    if id_match:
        job_id = id_match.group(1)

    if slug and job_id:
        api_url = f"https://boards-api.greenhouse.io/v1/boards/{slug}/jobs/{job_id}"
        res = _probe_get(api_url, pacer=pacer)
        if res is not None:
            if res.status_code == 200:
                return True
            elif res.status_code in [404, 410]:
                return False

    # Fallback to the shared, portal-agnostic HTTP probe
    return probe_job_url_active(job_url, pacer=pacer)
