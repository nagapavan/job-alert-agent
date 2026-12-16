/**
 * In-DOM ATS Scraper & 1-Click Form Autofiller (Content Script)
 * Supports Greenhouse, Lever, Ashby, Workday & custom portals (declarative injection),
 * plus LinkedIn (gesture-only: injected on-demand by the side panel under activeTab).
 *
 * Safety invariants — do NOT break these:
 *   - Runs in the isolated content-script world only (never MAIN world / never page context).
 *   - Never reads cookies / session tokens and never calls platform internal APIs.
 *   - Autofill is strictly user-initiated (explicit button click or side-panel message);
 *     the SPA DOM observer only refreshes the badge, never fills or submits forms.
 */

(function () {
  // Prevent duplicate execution
  if (window.__jobAgentContentScriptInjected) return;
  window.__jobAgentContentScriptInjected = true;

  // -------------------------------------------------------------
  // 1. Context & Security Gating (OAuth, Auth & Non-Application Filters)
  // -------------------------------------------------------------

  function isBlockedContext() {
    // 1. Check window dimensions (Small popup windows for OAuth / SSO / Captcha)
    if (window.innerWidth > 0 && window.innerHeight > 0) {
      if (window.innerWidth < 640 && window.innerHeight < 600) {
        return true;
      }
    }

    // 2. Check if running inside cross-origin or auth iframe
    try {
      if (window.self !== window.top) {
        const host = window.location.hostname.toLowerCase();
        // Allow only iframes on known primary ATS domains
        if (!host.includes("greenhouse.io") && !host.includes("lever.co") && !host.includes("ashbyhq.com")) {
          return true;
        }
      }
    } catch (e) {
      return true; // Sandboxed / cross-origin iframe
    }

    // 3. Strict exclusion for OAuth, Authentication, Login, Signup & Checkpoint URLs
    const url = window.location.href.toLowerCase();
    const pathname = window.location.pathname.toLowerCase();
    const blockedKeywords = [
      "/oauth", "/checkpoint", "/uas/login", "/login", "/signup", "/sign-in",
      "/auth", "/mfa", "/challenge", "/identity", "/saml", "/sso", "/verify",
      "accounts.google", "appleid.apple", "github.com/login/oauth"
    ];
    if (blockedKeywords.some(kw => pathname.includes(kw) || url.includes(kw))) {
      return true;
    }

    // 4. LinkedIn non-job pages (Feed, Messages, Profile, Network, Notifications)
    if (window.location.hostname.includes("linkedin.com")) {
      const nonJobPaths = [
        "/feed", "/messaging", "/mynetwork", "/notifications", "/in/",
        "/company/", "/pulse", "/learning", "/settings", "/premium"
      ];
      if (nonJobPaths.some(p => pathname.startsWith(p))) {
        return true;
      }
    }

    return false;
  }

  function isJobApplicationContext() {
    if (isBlockedContext()) return false;

    const host = window.location.hostname.toLowerCase();

    // A. LinkedIn Specific Gating
    if (host.includes("linkedin.com")) {
      // ONLY inject when on an active Easy Apply modal or apply form
      const easyApplyModal = document.querySelector(
        ".jobs-easy-apply-modal, .jobs-easy-apply-content, [data-easy-apply-modal], .jobs-apply-form, .jobs-easy-apply-form"
      );
      if (easyApplyModal) {
        const inputs = easyApplyModal.querySelectorAll("input:not([type='hidden']), select, textarea");
        return inputs.length > 0;
      }
      return false;
    }

    // B. Standard ATS Forms (Greenhouse, Lever, Ashby, Workday)
    const hasAtsForm = document.querySelector(
      "#app_form, #application_form, .application-form, [data-automation-id='applicationPage'], form[action*='apply'], [class*='ashby'] form, form#job-application-form"
    );
    if (hasAtsForm) {
      const inputs = hasAtsForm.querySelectorAll("input:not([type='hidden']):not([type='search']), textarea, select");
      if (inputs.length >= 2) return true;
    }

    // C. Generic ATS / Portal Application Page Detection
    const inputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='search']):not([type='submit']), textarea"));
    let applicationFieldMatches = 0;
    for (const el of inputs) {
      const idName = `${el.id} ${el.name} ${el.placeholder || ""} ${el.getAttribute("aria-label") || ""}`.toLowerCase();
      if (/resume|cv|first.?name|last.?name|email|phone|mobile|cover.?letter|linkedin|github|portfolio|sponsorship|authorized/i.test(idName)) {
        applicationFieldMatches++;
      }
      if (el.type === "file") applicationFieldMatches += 2;
    }

    return applicationFieldMatches >= 3;
  }

  // -------------------------------------------------------------
  // 2. Page Metadata & ATS Detection
  // -------------------------------------------------------------

  function detectAtsType() {
    const host = window.location.hostname.toLowerCase();

    if (host.includes("greenhouse.io") || document.querySelector("#app_form, #application_form, .greenhouse-job-board")) {
      return "greenhouse";
    }
    if (host.includes("lever.co") || document.querySelector(".application-form, .posting-headline")) {
      return "lever";
    }
    if (host.includes("ashbyhq.com") || document.querySelector("[class*='ashby']")) {
      return "ashby";
    }
    if (host.includes("myworkdayjobs.com") || document.querySelector("[data-automation-id='applicationPage']")) {
      return "workday";
    }
    if (host.includes("icims.com") || document.querySelector(".iCIMS_MainWrapper, .iCIMS_JobContent")) {
      return "icims";
    }
    if (host.includes("linkedin.com")) {
      return "linkedin";
    }
    return "custom";
  }

  // -------------------------------------------------------------
  // Structured JD extraction helpers
  //   Tier 0: schema.org/JobPosting JSON-LD (most reliable; full description)
  //   Tier 1: known ATS containers (below)
  //   Tier 2: largest semantic content block (JS-rendered / custom portals)
  // -------------------------------------------------------------
  // Walk the light DOM AND every open shadow root, so component-rendered pages
  // (Atlassian's design system, etc.) are still readable.
  function getAllRoots() {
    const roots = [document];
    const seen = new Set();
    const queue = [document];
    while (queue.length) {
      const root = queue.shift();
      let elements = [];
      try {
        elements = root.querySelectorAll("*");
      } catch (e) {
        elements = [];
      }
      for (const el of elements) {
        if (el.shadowRoot && !seen.has(el.shadowRoot)) {
          seen.add(el.shadowRoot);
          roots.push(el.shadowRoot);
          queue.push(el.shadowRoot);
        }
      }
    }
    return roots;
  }

  function deepQueryAll(selector) {
    const out = [];
    for (const root of getAllRoots()) {
      try {
        root.querySelectorAll(selector).forEach((el) => out.push(el));
      } catch (e) {
        /* ignore invalid selector in a given root */
      }
    }
    return out;
  }

  // Text of a shadow root, walking text nodes and skipping <script>/<style>/etc. Using
  // textContent here would leak bundled JavaScript into the "description".
  function _shadowRootText(root) {
    const parts = [];
    try {
      root.querySelectorAll("*").forEach((el) => {
        const tag = (el.tagName || "").toLowerCase();
        if (tag === "script" || tag === "style" || tag === "noscript" || tag === "template" || tag === "svg") {
          return;
        }
        for (const n of el.childNodes) {
          if (n.nodeType === 3) {
            const t = (n.textContent || "").trim();
            if (t) parts.push(t);
          }
        }
      });
    } catch (e) {
      /* ignore */
    }
    return parts.join("\n");
  }

  // Text from all roots (light + shadow), used as the last-resort description source.
  function deepRootsText() {
    const parts = [];
    for (const root of getAllRoots()) {
      try {
        if (root === document) {
          parts.push(document.body ? document.body.innerText || "" : "");
        } else {
          parts.push(_shadowRootText(root));
        }
      } catch (e) {
        /* ignore */
      }
    }
    return parts.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  }

  // Heuristic: reject captured text that is actually JS/CSS source rather than prose.
  // A count-the-keywords rule missed short inline fragments (a page's analytics snippet is
  // two or three tokens of code and still 120+ chars), which then became a "job description".
  // Two independent signals guard the same defect: unambiguous code constructs, and the
  // punctuation density of bundled/minified source (prose keeps {}=>; out of it).
  function looksLikeCode(text) {
    const s = (text || "").slice(0, 2000).trim();
    if (!s) return false;
    const strong = (
      s.match(
        /\b(?:var|let|const)\s+[A-Za-z_$][\w$]*\s*=|\bfunction\b\s*[\w$]*\s*\(|=>|\bwindow\.[A-Za-z_$]|\bdocument\.[A-Za-z_$]|\.location\.|\.slice\s*\(|\.split\s*\(|\.find\s*\(|\bconsole\.|addEventListener\s*\(|getElementById\s*\(|\bthis\.[A-Za-z_$]|__[A-Za-z][\w$]*\s*=/g
      ) || []
    ).length;
    const sentences = (s.match(/[.!?]\s+[A-Z]/g) || []).length;
    // Code keywords alone are not decisive: a real posting can quote a snippet or mention
    // `window.location`. Require the text to also look like source (dense punctuation) or to
    // have no sentence structure at all.
    if (strong >= 2 && (sentences === 0 || symbolsDensity(s) > 0.04)) return true;
    const symbols = (s.match(/[{}()[\];=<>|&$#@\\]/g) || []).length;
    const density = symbols / s.length;
    if (strong >= 1 && density > 0.06) return true;
    // Stylesheet source: rule blocks with declarations. Prose never packs three of them.
    const decls = (s.match(/[a-z-]+\s*:\s*[^;{}]{1,60};/gi) || []).length;
    if (decls >= 3 && /\.[a-z][\w-]*\s*\{/i.test(s)) return true;
    const proseWords = (s.match(/\b[A-Za-z]{3,}\b/g) || []).length;
    return density > 0.12 && sentences === 0 && proseWords < s.length / 40;
  }

  function symbolsDensity(s) {
    return (s.match(/[{}()[\];=<>|&$#@\\]/g) || []).length / (s.length || 1);
  }

  // Rendered text of a container. innerText is layout-aware (it omits <script>/<style> and
  // hidden subtrees); textContent is not, so using it as a blanket fallback puts inline
  // bundle source into the description. Only fall back to textContent for a visible node
  // whose innerText is empty (e.g. a detached-but-rendered clone).
  function visibleText(el) {
    if (!el) return "";
    const rendered = (el.innerText || "").trim();
    if (rendered) return rendered;
    return isVisuallyHidden(el) ? "" : (el.textContent || "").trim();
  }

  function _htmlToText(html) {
    if (!html) return "";
    const withBreaks = String(html)
      .replace(/<\s*(script|style)[^>]*>[\s\S]*?<\s*\/\s*\1\s*>/gi, " ")
      .replace(/<\s*br\s*\/?>/gi, "\n")
      .replace(/<\/(p|div|li|h[1-6]|tr|section|article|ul|ol)>/gi, "\n");
    const tmp = document.createElement("div");
    tmp.innerHTML = withBreaks;
    return (tmp.textContent || "")
      .replace(/\u00a0/g, " ")
      .replace(/[ \t]+/g, " ")
      .replace(/\n{3,}/g, "\n\n")
      .trim();
  }

  function _jsonLdLocation(loc) {
    try {
      const l = Array.isArray(loc) ? loc[0] : loc;
      const addr = l && (l.address || l);
      if (!addr) return "";
      if (typeof addr === "string") return addr;
      return [addr.addressLocality, addr.addressRegion, addr.addressCountry]
        .filter(Boolean)
        .join(", ");
    } catch (e) {
      return "";
    }
  }

  // Location is a scoring/eligibility input, not decoration: without it the backend cannot judge
  // work-mode fit. Prefer JSON-LD, then the job-scoped location nodes, then meta.
  function extractJobLocation() {
    try {
      for (const s of document.querySelectorAll('script[type="application/ld+json"]')) {
        let obj;
        try {
          obj = JSON.parse(s.textContent || "null");
        } catch (e) {
          continue;
        }
        const nodes = Array.isArray(obj) ? obj : [obj];
        for (const n of nodes) {
          if (!n || String(n["@type"] || "").toLowerCase() !== "jobposting") continue;
          const loc = _jsonLdLocation(n.jobLocation);
          if (loc) return loc.slice(0, 120);
        }
      }
    } catch (e) {
      /* ignore */
    }
    const selectors = [
      '[data-testid*="location" i]',
      '[class*="job-location" i]',
      '[class*="jobLocation" i]',
      '[id*="job-location" i]',
      '[class*="location" i]',
    ];
    for (const sel of selectors) {
      for (const el of document.querySelectorAll(sel)) {
        if (isVisuallyHidden(el)) continue;
        const text = (el.textContent || "").replace(/\s+/g, " ").trim();
        if (text.length >= 2 && text.length <= 120 && !/^locations?$/i.test(text)) return text;
      }
    }
    const meta = document.querySelector(
      'meta[property="job:location"], meta[name="job:location"], meta[property="og:locality"]'
    );
    return meta ? (meta.getAttribute("content") || "").trim().slice(0, 120) : "";
  }

  // LinkedIn replaced its job-detail DOM: JSON-LD JobPosting is no longer emitted and the
  // old `.jobs-description__content` class is gone. The stable, job-scoped hook is the
  // `JobDetails_AboutTheJob_<jobId>` id prefix, handled in the Tier-1 selector list below.

  // LinkedIn keeps changing the class names around its description pane, so also cut the
  // description out of the rendered page text. innerText never contains <script> source, so
  // this cannot reproduce the "JS snippet as job description" defect, and the section is
  // delimited on both sides so the feed/company chrome around it stays out. Used only when
  // the container tiers found nothing.
  function extractLinkedInDescription() {
    const body = (document.body && document.body.innerText) || "";
    if (!body) return "";
    const start = body.search(
      /(?:^|\n)\s*(?:About the job|Job description|Description)\s*(?:\n|$)/i
    );
    if (start < 0) return "";
    const rest = body.slice(start);
    const end = rest.search(
      /\n\s*(?:About the company|Similar jobs|People also viewed|Jobs you may like|Set alert for similar jobs|Show more jobs|Report this job)\b/i
    );
    return (end > 0 ? rest.slice(0, end) : rest).trim().slice(0, 15000);
  }

  // Host-agnostic challenge/blocked-page detection. Only an *actual* challenge surface
  // counts: a challenge URL, a *visible* reCAPTCHA challenge iframe, or a page whose
  // visible text is dominated by bot-check language. Merely loading recaptcha/api.js,
  // having a `data-sitekey`, or an (often invisible) `.g-recaptcha` badge on a normal
  // form is NOT a challenge — that would false-positive on ordinary application pages.
  // Nor is a chat/support widget that preloads a hidden reCAPTCHA: those frames report a
  // size from getBoundingClientRect() even while collapsed, so size alone proves nothing.
  function isChallengeOrBlockedPage() {
    const href = (window.location.href || "").toLowerCase();
    const host = (window.location.hostname || "").toLowerCase();
    // 1. URL-level: challenge/blocked endpoints.
    if (/\/sorry\/|\/recaptcha\/|\/checkpoint|\/authwall|\/challenge/.test(href)) return true;
    if (host.includes("google.com") && /recaptcha|sorry/.test(href)) return true;
    // 2. DOM-level: a reCAPTCHA challenge iframe that is *actually being displayed*.
    try {
      const frames = document.querySelectorAll("iframe[src*='google.com/recaptcha']");
      for (const f of frames) {
        if (!isFrameVisiblyRendered(f)) continue;
        const r = f.getBoundingClientRect();
        // Visible, on-screen, and interstitial-sized (the badge is tiny).
        if (
          r.width >= 250 &&
          r.height >= 100 &&
          r.bottom > 0 &&
          r.right > 0 &&
          r.top < (window.innerHeight || 0) &&
          r.left < (window.innerWidth || 0)
        ) {
          return true;
        }
      }
    } catch (e) {
      /* ignore */
    }
    // 3. Text-level: the visible page must be *dominated* by verification language.
    const bodyText = (document.body && (document.body.innerText || "")) || "";
    const head = bodyText.slice(0, 600).toLowerCase();
    return /unusual activity|unusual traffic|verify you'?re a human|let'?s do a quick security check|security verification|complete the captcha|i'?m not a robot/i.test(head);
  }

  // True only when an element is genuinely displayed to the user. getBoundingClientRect()
  // still returns a non-zero box for collapsed/off-screen/hidden elements (e.g. a chat
  // widget's preloaded reCAPTCHA), so we must check computed style and ancestor visibility.
  function isFrameVisiblyRendered(el) {
    try {
      if (!el || !el.isConnected) return false;
      const style = window.getComputedStyle(el);
      if (!style) return false;
      if (
        style.display === "none" ||
        style.visibility === "hidden" ||
        style.visibility === "collapse" ||
        parseFloat(style.opacity || "1") === 0
      ) {
        return false;
      }
      // Walk ancestors: a hidden container hides the frame even if the frame itself is not.
      let node = el.parentElement;
      let hops = 0;
      while (node && hops < 8) {
        const ps = window.getComputedStyle(node);
        if (
          ps &&
          (ps.display === "none" ||
            ps.visibility === "hidden" ||
            ps.visibility === "collapse" ||
            parseFloat(ps.opacity || "1") === 0)
        ) {
          return false;
        }
        node = node.parentElement;
        hops++;
      }
      return true;
    } catch (e) {
      return false;
    }
  }

  function extractJsonLdJobPosting() {
    let scripts = [];
    try {
      scripts = deepQueryAll('script[type="application/ld+json"]');
    } catch (e) {
      return null;
    }
    for (const s of scripts) {
      let data;
      try {
        data = JSON.parse(s.textContent || "null");
      } catch (e) {
        continue;
      }
      if (!data) continue;
      const nodes = Array.isArray(data)
        ? data
        : Array.isArray(data["@graph"])
          ? data["@graph"]
          : [data];
      for (const node of nodes) {
        if (!node || typeof node !== "object") continue;
        const t = node["@type"];
        const types = Array.isArray(t) ? t : [t];
        const isJob = types.some(
          (x) => typeof x === "string" && x.toLowerCase().includes("jobposting")
        );
        if (!isJob) continue;
        const org = node.hiringOrganization;
        const companyName = typeof org === "string" ? org : (org && org.name) || "";
        const desc = _htmlToText(node.description || "");
        if (!desc) continue;
        return {
          title: (node.title || "").trim(),
          company: companyName.trim(),
          description: desc,
          location: _jsonLdLocation(node.jobLocation),
        };
      }
    }
    return null;
  }

  function extractMainContentText() {
    const selectors = [
      "main",
      "article",
      "[role='main']",
      "#content",
      ".iCIMS_JobContent",
      ".job-posting-detail",
      ".job-details",
      ".basic-layout__main",
      ".body-copy.rich-text",
      ".job-description",
      ".jobDescription",
      "[class*='job-description']",
      "[class*='jobDescription']",
      "[class*='job-posting']",
      "[class*='jobPosting']",
      "section",
    ];
    let best = "";
    for (const sel of selectors) {
      for (const el of deepQueryAll(sel)) {
        const text = visibleText(el);
        if (text.length > best.length && !looksLikeCode(text)) best = text;
      }
    }
    if (!best) {
      const roots = deepRootsText();
      if (!looksLikeCode(roots)) best = roots;
    }
    return best;
  }

  // -------------------------------------------------------------
  // workatastartup.com (Y Combinator) — dedicated job extractor
  // -------------------------------------------------------------
  // The page ships the full, clean job description in a meta tag. The rendered
  // page ALSO contains an "Other jobs at <company>" list plus Apply/Save/View
  // chrome; the generic tiers would capture all of it and pollute match scoring
  // with unrelated postings (e.g. "3+ Years View job"). Prefer the meta
  // description and skip the generic fallbacks entirely.
  function extractWorkAtAStartup() {
    const metaContent = (prop) => {
      const el =
        document.querySelector(`meta[property="${prop}"]`) ||
        document.querySelector(`meta[name="${prop}"]`);
      return el ? (el.getAttribute("content") || "").trim() : "";
    };

    let description = metaContent("description") || metaContent("og:description");
    if (!description || description.length < 200) return null;

    // The field is markdown-ish (e.g. "**PMLA**"); drop the emphasis markers.
    description = description
      .replace(/\*\*/g, "")
      .replace(/\r/g, "")
      .replace(/\n{3,}/g, "\n\n")
      .trim();

    const rawTitle =
      metaContent("title") || metaContent("og:title") || document.title || "";
    // "Principal Officer at GoSats | Y Combinator's Work at a Startup"
    const head = rawTitle.split("|")[0].trim();
    const atMatch = head.match(/^(.*?)\s+at\s+(.+)$/i);
    const title = (atMatch ? atMatch[1] : head).trim();
    let company = atMatch ? atMatch[2].trim() : "";

    if (!company) {
      // Breadcrumb "Companies / GoSats (W22) / Jobs"
      const link = Array.from(document.querySelectorAll("a[href*='/companies/']"))
        .map((a) => (a.textContent || "").trim())
        .find((t) => t && !/^companies$/i.test(t));
      if (link) company = link.replace(/\s*\([^)]*\)\s*$/, "").trim();
    }

    return {
      title: title || document.title || "",
      company: company || "",
      description: description.slice(0, 15000),
      url: window.location.href,
      location: extractJobLocation(),
      atsType: "custom",
    };
  }

  // Visually hidden (screen-reader-only) nodes are structure, never the visible job title.
  // Eightfold PCS portals (e.g. jobs.autodesk.com) ship exactly one h1 on the page and it is
  // <h1 class="screenReaderOnly-…">Single Position</h1>, so the generic h1 tier would otherwise
  // win and the real title (JSON-LD / og:title) is discarded.
  const _SR_ONLY_RE = /(^|[\s_-])(sr-only|screenreaderonly|screen-reader-only|visually-?hidden|a11y-hidden)([\s_-]|$)/i;

  function isVisuallyHidden(el) {
    try {
      const cls = typeof el.className === "string" ? el.className : "";
      if (_SR_ONLY_RE.test(`${cls} ${el.id || ""}`)) return true;
      const rect = typeof el.getBoundingClientRect === "function" ? el.getBoundingClientRect() : null;
      if (rect && rect.width <= 1 && rect.height <= 1) return true;
    } catch (e) {
      /* ignore */
    }
    return false;
  }

  // Page-level placeholders ("Job details", "Careers at Acme", "Single Position") are not job
  // titles. Anchored on purpose: a real title such as "Careers Advisor" must survive.
  function isGenericJobTitle(text) {
    const t = (text || "").trim().toLowerCase();
    if (!t || t.length < 8) return true;
    return /^(job details?|job posting|job description|job|careers?|opportunit(?:y|ies)|apply(?: now)?|position|single position|target position|target company|posting)(\s+(?:at|with|by|-)\s+.+)?$/.test(t);
  }

  function extractJobMetadata() {
    let title = "";
    let company = "";
    let description = "";

    const ats = detectAtsType();

    // workatastartup.com: use the page's clean meta description and never the
    // generic whole-page tiers (which include "Other jobs" + UI chrome).
    if ((window.location.hostname || "").toLowerCase().includes("workatastartup.com")) {
      const waas = extractWorkAtAStartup();
      if (waas) return waas;
    }

    // 1. Title Extraction
    const titleSelectors = [
      "h1.app-title",
      "h1.job-title",
      ".posting-headline h2",
      "[data-automation-id='jobTitle']",
      "h1.top-card-layout__title",
      ".job-details-jobs-unified-top-card__job-title",
      "h1.iCIMS_Header",
      "h1.default.heading",
      "section.job-posting-detail h1",
      "h1"
    ];
    for (const sel of titleSelectors) {
      const el = deepQueryAll(sel).find((n) => (n.innerText || n.textContent || "").trim() && !isVisuallyHidden(n));
      if (el) {
        title = (el.innerText || el.textContent || "").trim();
        break;
      }
    }
    if (looksLikeCode(title)) title = "";

    // 2. Company Extraction
    const isGenericCompanyName = (str) => {
      if (!str || typeof str !== "string") return true;
      const clean = str.trim().toLowerCase();
      return (
        !clean ||
        clean.length < 2 ||
        /^(job|jobs|career|careers|job boards?|boards?|greenhouse|greenhouse job board|lever|lever jobs|ashby|ashbyhq|workday|workday jobs|smartrecruiters|target company|company|posting|job posting|application|hiring|apply)$/i.test(clean)
      );
    };

    const companySelectors = [
      ".company-name",
      ".posting-category",
      "span.topcard__flavor--black-link",
      ".job-details-jobs-unified-top-card__company-name",
      "[data-automation-id='companyName']",
      "meta[property='og:site_name']"
    ];
    for (const sel of companySelectors) {
      const el = deepQueryAll(sel).find((n) => {
        if (n.tagName === "META") return (n.getAttribute("content") || "").trim();
        return (n.innerText || n.textContent || "").trim();
      });
      if (el) {
        let extracted = "";
        if (el.tagName === "META") {
          extracted = el.getAttribute("content") || "";
        } else {
          extracted = (el.innerText || el.textContent || "").trim();
        }
        if (extracted && !isGenericCompanyName(extracted)) {
          company = extracted;
          break;
        }
      }
    }

    // Fallback: derive company from ATS URL pathname or hostname
    if (!company || isGenericCompanyName(company)) {
      const host = window.location.hostname.toLowerCase();
      const pathParts = window.location.pathname.split("/").filter(Boolean);

      if ((host.includes("greenhouse.io") || host.includes("lever.co") || host.includes("ashbyhq.com") || host.includes("smartrecruiters.com")) && pathParts.length > 0) {
        // e.g. boards.greenhouse.io/yipitdata/jobs/123 -> yipitdata
        // e.g. jobs.lever.co/stripe/123 -> stripe
        // e.g. jobs.ashbyhq.com/figma/123 -> figma
        const slug = pathParts[0].replace(/[-_]+/g, " ").trim();
        if (slug && !isGenericCompanyName(slug)) {
          company = slug.charAt(0).toUpperCase() + slug.slice(1);
        }
      } else if (host.includes("myworkdayjobs.com")) {
        // e.g. nvidia.wd5.myworkdayjobs.com -> nvidia
        const sub = host.split(".")[0].replace(/[-_]+/g, " ").trim();
        if (sub && !isGenericCompanyName(sub)) {
          company = sub.charAt(0).toUpperCase() + sub.slice(1);
        }
      } else {
        const parts = host.replace(/^www\./, "").split(".");
        if (parts.length >= 2) {
          const rootDomain = parts[0].replace(/jobs|careers|-/g, " ").trim();
          if (rootDomain && !isGenericCompanyName(rootDomain)) {
            company = rootDomain.charAt(0).toUpperCase() + rootDomain.slice(1);
          }
        }
      }
    }

    // 3. Description Extraction (tiered)

    // Tier 0: schema.org/JobPosting structured data — full, clean description.
    const ld = extractJsonLdJobPosting();
    if (ld) {
      // The JSON-LD JobPosting is the canonical record for this URL, so its title outranks any
      // DOM node — a placeholder heading must never win over the real job title.
      if (ld.title && !isGenericJobTitle(ld.title)) {
        title = ld.title;
      }
      if (ld.company && (!company || isGenericCompanyName(company))) {
        company = ld.company;
      }
      if (ld.description) {
        description = ld.description;
      }
    }

    // og:title fallback ("<job title> | <company>") when no usable DOM/JSON-LD title was found.
    if (!title || isGenericJobTitle(title)) {
      const ogEl = document.querySelector("meta[property='og:title'], meta[name='og:title']");
      const ogTitle = ogEl ? (ogEl.getAttribute("content") || "").split("|")[0].trim() : "";
      if (!isGenericJobTitle(ogTitle)) title = ogTitle;
    }

    // Anti-bot / auth challenge pages (Google reCAPTCHA interstitial, LinkedIn
    // checkpoint/authwall, etc.) are hard stops for EVERY host — never extract their
    // content as a job description.
    const isLinkedIn = ats === "linkedin";
    if (isChallengeOrBlockedPage()) {
      return {
        title: title || document.title || "",
        company: company || "",
        description: "",
        url: window.location.href,
        atsType: ats,
        challenge: true,
      };
    }

    // Tier 1: known ATS containers (deep query pierces shadow DOM)
    if (!description || description.length < 200) {
      const descSelectors = [
        "#content",
        "#job-description",
        ".job-description",
        ".posting-description",
        ".section-wrapper",
        "[data-automation-id='jobPostingDescription']",
        // LinkedIn job-detail container (stable id prefix; per-job numeric suffix)
        '[id^="JobDetails_AboutTheJob_"]',
        ".jobs-description__content",
        ".jobs-box__html-content",
        ".show-more-less-html__markup",
        // iCIMS portal (e.g. globalcareers-<company>.icims.com)
        ".iCIMS_JobContent",
        ".iCIMS_MainWrapper",
        // Atlassian careers (React) job-detail section
        "section.job-posting-detail",
        ".job-posting-detail",
        // Randstad (Drupal "bluex") job detail
        ".job-details",
        ".basic-layout__main",
        ".body-copy.rich-text",
        ".collapsible__content.rich-text",
        // LinkedIn description body variants (older + current markup)
        ".jobs-description-content__text",
        ".jobs-description__container"
      ];
      let best = "";
      for (const sel of descSelectors) {
        for (const el of deepQueryAll(sel)) {
          const text = visibleText(el);
          // Skip a container carrying inline source: the whole point of the tiered
          // extractor is to fall through to a renderable description, not to keep code.
          if (text.length > best.length && !looksLikeCode(text)) best = text;
        }
      }
      if (best.length > (description || "").length) {
        description = best;
      }
    }

    // Tier 1b: LinkedIn job-detail column. The per-job description container above can be
    // missing after a markup change or when the pane has only partly rendered; the detail
    // column is still job-scoped, unlike `main` (feed, "people you may know", company posts)
    // which Tier 2 deliberately skips on LinkedIn.
    if (isLinkedIn && (!description || description.length < 200)) {
      for (const sel of [
        "#job-details",
        ".scaffold-layout__detail",
        "[data-testid='job-details']",
        ".job-view-layout",
        ".jobs-search__job-details",
      ]) {
        for (const el of deepQueryAll(sel)) {
          const text = visibleText(el);
          if (text.length > (description || "").length && !looksLikeCode(text)) {
            description = text;
          }
        }
      }
    }

    // Tier 1c: LinkedIn rendered-text section cut (markup-independent).
    if (isLinkedIn && (!description || description.length < 200)) {
      const section = extractLinkedInDescription();
      if (section.length > (description || "").length && !looksLikeCode(section)) {
        description = section;
      }
    }

    // Tier 2: largest semantic content block (JS-rendered / custom portals).
    // LinkedIn is excluded: on LinkedIn `main`/`section` contain feed, "people you may
    // know", and company-post noise, so the job-scoped Tier 1 is the only valid source.
    if (!isLinkedIn && (!description || description.length < 200)) {
      const mainText = extractMainContentText();
      if (mainText.length > (description || "").length && !looksLikeCode(mainText)) {
        description = mainText;
      }
    }

    // Tier 3: all-roots text fallback (light + shadow; raised cap; backend scopes sections).
    // Never used for LinkedIn, where whole-page text is unrelated to the job.
    if (!isLinkedIn && (!description || description.length < 200)) {
      const bodyText = deepRootsText();
      if (bodyText.length > (description || "").length && !looksLikeCode(bodyText)) {
        description = bodyText;
      }
    }

    description = (description || "").slice(0, 15000);

    // Never treat bundled JS/CSS as a job description.
    if (looksLikeCode(description)) {
      description = "";
    }

    // Last resort: the document title, minus the "| Company" suffix.
    if (!title || isGenericJobTitle(title)) {
      const docTitle = String(document.title || "").split("|")[0].trim();
      if (!isGenericJobTitle(docTitle)) title = docTitle;
    }

    return {
      title: title || document.title || "",
      company: company || "",
      description: description,
      url: window.location.href,
      location: extractJobLocation(),
      atsType: ats
    };
  }

  // -------------------------------------------------------------
  // 3. Form Autofill & Telemetry Logic
  // -------------------------------------------------------------

  function setElementValue(element, value, overwrite = false) {
    if (!element || value === undefined || value === null) return false;

    // Safe Mode: preserve pre-filled data if overwrite is false
    if (!overwrite) {
      const currentVal = (element.value || "").trim();
      if (currentVal.length > 0) {
        return false;
      }
    }

    element.focus();
    element.value = value;
    element.dispatchEvent(new Event("input", { bubbles: true }));
    element.dispatchEvent(new Event("change", { bubbles: true }));
    element.blur();

    element.classList.add("job-agent-autofilled-field");
    return true;
  }

  function isIgnoredOrHiddenField(input) {
    if (!input || !input.tagName) return true;
    
    // A. Type exclusion
    const type = (input.type || input.getAttribute("type") || "").toLowerCase();
    if (type === "hidden" || type === "submit" || type === "button" || type === "reset" || type === "image" || type === "password") {
      return true;
    }

    // B. Collect all identifying strings & attributes
    const id = String(input.id || input.getAttribute("id") || "").toLowerCase();
    const name = String(input.name || input.getAttribute("name") || "").toLowerCase();
    let cls = "";
    try {
      cls = (typeof input.className === "string" ? input.className : (input.getAttribute("class") || "")).toLowerCase();
    } catch (e) {}
    const ariaLabel = String(input.getAttribute("aria-label") || "").toLowerCase();
    const placeholder = String(input.placeholder || input.getAttribute("placeholder") || "").toLowerCase();
    const autocomplete = String(input.getAttribute("autocomplete") || "").toLowerCase();
    const combinedAttrs = `${id} ${name} ${cls} ${ariaLabel} ${placeholder} ${autocomplete}`;

    // C. Strict Captcha, Bot, Token, Honeypot, Security & Framework identifiers
    const securityRegex = /captcha|recaptcha|g-recaptcha|grecaptcha|hcaptcha|h-captcha|turnstile|cf-turnstile|cf-chl|challenge|csrf|xsrf|_token|authenticity_token|_wpnonce|honeypot|bot.?check|arkose|funcaptcha|threatmetrix|akamai|perimeterx|datadome/i;
    if (securityRegex.test(combinedAttrs)) {
      return true;
    }

    // D. Check for Captcha tokens or JWT in value (long continuous hash/token)
    const val = String(input.value || "").trim();
    if (val.length > 40 && !val.includes(" ") && !val.includes("@") && !val.includes("http")) {
      return true;
    }

    // E. Visually hidden / HTML5 hidden / aria-hidden
    if (input.hidden || input.hasAttribute("hidden") || input.getAttribute("aria-hidden") === "true") {
      return true;
    }

    // F. Container / Ancestor check
    try {
      if (input.closest("[hidden], [aria-hidden='true'], .grecaptcha-badge, .g-recaptcha, [class*='captcha'], [id*='captcha'], [class*='recaptcha'], [id*='recaptcha'], [class*='turnstile'], [id*='turnstile'], [class*='hcaptcha'], [id*='hcaptcha'], iframe[src*='recaptcha'], iframe[src*='turnstile'], iframe[src*='hcaptcha'], [style*='display: none'], [style*='display:none']")) {
        return true;
      }
    } catch (e) {}

    // G. Inline style & Computed Geometry check
    if (input.style.display === "none" || input.style.visibility === "hidden" || input.style.opacity === "0") {
      return true;
    }

    try {
      const style = window.getComputedStyle(input);
      if (
        style.display === "none" || 
        style.visibility === "hidden" || 
        style.opacity === "0" || 
        style.clip === "rect(0px, 0px, 0px, 0px)" ||
        (style.position === "absolute" && (parseInt(style.left, 10) < -1000 || parseInt(style.top, 10) < -1000))
      ) {
        return true;
      }
      
      const rect = input.getBoundingClientRect();
      if (rect.width === 0 && rect.height === 0) {
        return true;
      }
    } catch (e) {}

    return false;
  }

  function getFieldCleanLabel(input) {
    if (!input) return "";
    let labelText = "";

    // 1. Associated explicit label[for="..."]
    if (input.id) {
      try {
        const lbl = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
        if (lbl && lbl.innerText.trim()) {
          labelText = lbl.innerText.trim();
        }
      } catch (e) {}
    }

    // 2. Parent wrapping label
    if (!labelText) {
      const parentLbl = input.closest("label");
      if (parentLbl && parentLbl.innerText.trim()) {
        labelText = parentLbl.innerText.trim();
      }
    }

    // 3. Container label / legend / heading
    if (!labelText) {
      const container = input.closest(".form-group, .field, .form-field, .input-wrapper, fieldset, [data-automation-id], div");
      if (container) {
        const lblEl = container.querySelector("label, .label, .form-label, legend, h3, h4, h5, [class*='label'], [class*='question']");
        if (lblEl && lblEl !== input && !lblEl.contains(input) && lblEl.innerText.trim()) {
          labelText = lblEl.innerText.trim();
        }
      }
    }

    // 4. aria-label or placeholder
    if (!labelText) {
      const aria = (input.getAttribute("aria-label") || "").trim();
      if (aria) labelText = aria;
    }
    if (!labelText) {
      const placeholder = (input.placeholder || "").trim();
      if (placeholder && placeholder.length > 5) labelText = placeholder;
    }

    // 5. Fallback: humanize name/id only if not a system/UUID/captcha identifier
    if (!labelText) {
      const raw = (input.name || input.id || "").trim();
      if (raw && !/^(text|input|field|custom|question_\d+|[0-9a-f-]+|g-recaptcha.*|.*captcha.*)$/i.test(raw)) {
        labelText = raw.replace(/[_-]+/g, " ").replace(/([a-z])([A-Z])/g, "$1 $2").trim();
      }
    }

    // Clean asterisks, required notes, type annotations, and whitespace
    let cleaned = (labelText || "")
      .replace(/[\*\†\‡]/g, "")
      .replace(/\s*\(optional\)\s*/gi, "")
      .replace(/\s*\(required\)\s*/gi, "")
      .replace(/\s*required\s*$/gi, "")
      .replace(/\btype\s+h\b/gi, "")
      .replace(/\btype\s+hidden\b/gi, "")
      .replace(/\s+/g, " ")
      .trim();

    // Discard if cleaned label is just a raw UUID, hex string, or captcha name
    if (/^[0-9a-f-]{16,}$/i.test(cleaned) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(cleaned)) {
      return "";
    }
    if (/captcha|recaptcha|turnstile|hcaptcha|csrf|_token/i.test(cleaned)) {
      return "";
    }

    return cleaned.slice(0, 300);
  }

  function getFieldIdentifier(input) {
    if (!input) return "";
    const id = (input.id || "").toLowerCase();
    const name = (input.name || "").toLowerCase();
    const placeholder = (input.placeholder || "").toLowerCase();
    const ariaLabel = (input.getAttribute("aria-label") || "").toLowerCase();
    const dataAutomationId = (input.getAttribute("data-automation-id") || "").toLowerCase();
    const cleanLabel = (getFieldCleanLabel(input) || "").toLowerCase();
    
    return `${id} ${name} ${placeholder} ${ariaLabel} ${dataAutomationId} ${cleanLabel}`.trim();
  }

  function selectDropdownOption(selectEl, query, overwrite = false) {
    if (!selectEl || !selectEl.options || selectEl.options.length === 0 || !query) return false;

    // Safe Mode: preserve existing selected option if overwrite is false
    if (!overwrite) {
      if (selectEl.selectedIndex > 0 && selectEl.value && selectEl.value.trim() !== "") {
        return false;
      }
    }

    const q = String(query).toLowerCase().trim();
    for (let i = 0; i < selectEl.options.length; i++) {
      const opt = selectEl.options[i];
      const optText = (opt.text || "").toLowerCase().trim();
      const optVal = (opt.value || "").toLowerCase().trim();
      if (optVal === q || optText === q || optVal.includes(q) || optText.includes(q)) {
        selectEl.selectedIndex = i;
        selectEl.value = opt.value;
        selectEl.dispatchEvent(new Event("input", { bubbles: true }));
        selectEl.dispatchEvent(new Event("change", { bubbles: true }));
        selectEl.classList.add("job-agent-autofilled-field");
        return true;
      }
    }
    return false;
  }

  function extractYear(str) {
    if (!str) return "";
    const match = String(str).match(/\b(19\d\d|20\d\d)\b/);
    return match ? match[1] : "";
  }

  const MONTH_NAMES = ["january", "february", "march", "april", "may", "june", "july", "august", "september", "october", "november", "december"];
  const MONTH_ABBRS = ["jan", "feb", "mar", "apr", "may", "jun", "jul", "aug", "sep", "oct", "nov", "dec"];

  function extractMonth(str) {
    if (!str) return "";
    const s = String(str).toLowerCase();
    for (let i = 0; i < MONTH_NAMES.length; i++) {
      if (s.includes(MONTH_NAMES[i]) || s.includes(MONTH_ABBRS[i])) {
        return MONTH_NAMES[i].charAt(0).toUpperCase() + MONTH_NAMES[i].slice(1);
      }
    }
    const numMatch = s.match(/\b(0?[1-9]|1[0-2])\b/);
    if (numMatch) {
      const idx = parseInt(numMatch[1], 10) - 1;
      return MONTH_NAMES[idx].charAt(0).toUpperCase() + MONTH_NAMES[idx].slice(1);
    }
    return "";
  }

  function inspectFormTelemetry() {
    const inputs = Array.from(document.querySelectorAll("input, textarea, select"))
      .filter(input => !isIgnoredOrHiddenField(input));
    const fields = [];
    const detectedQuestions = [];

    inputs.forEach((input) => {
      const id = (input.id || "").trim();
      const name = (input.name || "").trim();
      const placeholder = (input.placeholder || "").trim();
      const fieldType = (input.tagName === "TEXTAREA" ? "textarea" : input.tagName === "SELECT" ? "select" : (input.type || "text")).toLowerCase();

      const combinedText = getFieldIdentifier(input);
      const cleanLabel = getFieldCleanLabel(input) || name || id;
      let isRecognized = false;
      let category = "unknown";

      if (/first.?name|given.?name/i.test(combinedText)) { isRecognized = true; category = "first_name"; }
      else if (/last.?name|family.?name|surname/i.test(combinedText)) { isRecognized = true; category = "last_name"; }
      else if (/full.?name|candidate.?name/i.test(combinedText)) { isRecognized = true; category = "full_name"; }
      else if (/email/i.test(combinedText)) { isRecognized = true; category = "email"; }
      else if (/phone|mobile|tel/i.test(combinedText)) { isRecognized = true; category = "phone"; }
      else if (/location|city|address|based/i.test(combinedText)) { isRecognized = true; category = "location"; }
      else if (/linkedin/i.test(combinedText)) { isRecognized = true; category = "linkedin"; }
      else if (/github/i.test(combinedText)) { isRecognized = true; category = "github"; }
      else if (/portfolio|website/i.test(combinedText)) { isRecognized = true; category = "portfolio"; }
      else if (/resume|cv/i.test(combinedText)) { isRecognized = true; category = "resume"; }
      else if (/authorized|sponsorship|visa/i.test(combinedText)) { isRecognized = true; category = "work_auth"; }
      else if (/salary|compensation/i.test(combinedText)) { isRecognized = true; category = "salary"; }
      else if (/why|fit|interest|motivation/i.test(combinedText)) { isRecognized = true; category = "why_us"; }
      else if (/about.?you|tell.?me|summary/i.test(combinedText)) { isRecognized = true; category = "about_you"; }
      else if (/company|employer/i.test(combinedText)) { isRecognized = true; category = "company"; }
      else if (/title|role|position/i.test(combinedText)) { isRecognized = true; category = "job_title"; }

      const descriptor = {
        field_name: name || id || cleanLabel.slice(0, 50),
        field_id: id || name || "",
        field_label: cleanLabel,
        field_type: fieldType,
        is_recognized: isRecognized,
        suggested_category: category
      };

      if (descriptor.field_label || descriptor.field_id || descriptor.field_name) {
        fields.push(descriptor);
      }

      // Collect essay / screener questions (long textareas or explicit subjective questions)
      if (fieldType === "textarea" || /why|fit|interest|motivation|describe|tell.?me|challenge|rank.?top|looking.?for|skill.?set/i.test(combinedText)) {
        const isStandardContact = /location|city|address|phone|email|first.?name|last.?name|linkedin|github|portfolio|resume|work_auth/i.test(combinedText);
        const isSecurityToken = /recaptcha|captcha|turnstile|hcaptcha|csrf|token|challenge|honeypot|bot/i.test(`${id} ${name} ${cleanLabel}`);
        const isRawUuid = /^[0-9a-f-]{16,}$/i.test(cleanLabel.trim()) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(cleanLabel.trim()) || /type\s+h/i.test(cleanLabel);
        const hasCaptchaValue = (input.value || "").length > 40 && !(input.value || "").includes(" ");

        if (!isStandardContact && !isSecurityToken && !isRawUuid && !hasCaptchaValue && cleanLabel && cleanLabel.replace(/[^a-zA-Z]/g, "").length >= 3) {
          detectedQuestions.push({
            id: id || name,
            question: cleanLabel,
            category: category,
            element_type: fieldType,
            current_value: input.value || ""
          });
        }
      }
    });

    return {
      domain: window.location.hostname,
      ats_type: detectAtsType(),
      url: window.location.href,
      total_fields: fields.length,
      recognized_count: fields.filter(f => f.is_recognized).length,
      unrecognized_count: fields.filter(f => !f.is_recognized).length,
      fields: fields,
      detected_questions: detectedQuestions
    };
  }

  function autofillWorkExperience(experienceList, handledElements, overwrite = false) {
    if (!Array.isArray(experienceList) || experienceList.length === 0) return 0;
    let filledCount = 0;

    // 1. Locate repeating experience block containers
    const containerSelectors = [
      '[data-automation-id*="workExperience"]',
      '[data-automation-id*="experience-"]',
      '[class*="experience-card"]',
      '[class*="experience-item"]',
      '[class*="experience-entry"]',
      '[class*="experience-section"]',
      '[class*="work-experience"]',
      '[class*="work_experience"]',
      '[class*="employment-history"]',
      '[class*="work-history"]',
      '[class*="job-history"]',
      '[class*="position-item"]',
      '[class*="job-entry"]',
      'fieldset[class*="experience"]',
      'fieldset[class*="work"]',
      'fieldset[class*="employment"]'
    ];

    let containers = Array.from(document.querySelectorAll(containerSelectors.join(", ")))
      .filter(el => el.querySelectorAll("input, textarea, select").length > 0);

    // Fallback: Group by repeating distinct ancestor containers for company inputs
    if (containers.length <= 1) {
      const allCompanyInputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button'])"))
        .filter(input => {
          const idText = getFieldIdentifier(input);
          return /(?:^|\b)(?:company|employer|organization|company.?name)(?:\b|$)/i.test(idText) && !/why|summary|current.?salary/i.test(idText);
        });

      if (allCompanyInputs.length >= 2) {
        const structuralContainers = [];
        const seen = new Set();
        for (const input of allCompanyInputs) {
          const block = input.closest("fieldset, [class*='card'], [class*='row'], [class*='section'], [class*='group'], form > div, li");
          if (block && !seen.has(block)) {
            seen.add(block);
            structuralContainers.push(block);
          }
        }
        if (structuralContainers.length >= 2) {
          containers = structuralContainers;
        }
      }
    }

    // Process each container with corresponding experience entry
    if (containers.length > 0) {
      containers.forEach((container, idx) => {
        if (idx >= experienceList.length) return;
        const exp = experienceList[idx];
        if (!exp) return;

        const inputs = Array.from(container.querySelectorAll("input, textarea, select"));
        inputs.forEach(input => {
          if (handledElements.has(input)) return;
          if (input.type === "hidden" || input.type === "submit" || input.type === "button") return;

          const idText = getFieldIdentifier(input);

          // A. Company Name
          if (/(?:^|\b)(?:company|employer|organization|company.?name|organization.?name)(?:\b|$)/i.test(idText) && !/why|summary|salary/i.test(idText)) {
            const comp = exp.company || exp.employer || exp.organization || "";
            if (comp) {
              if (setElementValue(input, comp, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          // B. Title / Role / Position
          else if (/(?:^|\b)(?:job.?title|title|role|position|designation|occupation)(?:\b|$)/i.test(idText) && !/target|applied|salary/i.test(idText)) {
            const title = exp.title || exp.role || exp.position || "";
            if (title) {
              if (setElementValue(input, title, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          // C. Start Date / Month / Year
          else if (/start.?date|from.?date|begin.?date/i.test(idText) || (/(?:start|from|begin)/i.test(idText) && /date/i.test(idText))) {
            const sDate = exp.start_date || exp.startDate || (exp.duration ? exp.duration.split(/[-–—to]/)[0].trim() : "");
            if (sDate) {
              if (setElementValue(input, sDate, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          else if (/start.?month|from.?month/i.test(idText)) {
            const sDate = exp.start_date || exp.startDate || (exp.duration ? exp.duration.split(/[-–—to]/)[0].trim() : "");
            const m = extractMonth(sDate);
            if (m) {
              if (input.tagName === "SELECT") {
                if (selectDropdownOption(input, m, overwrite)) filledCount++;
              } else {
                if (setElementValue(input, m, overwrite)) filledCount++;
              }
              handledElements.add(input);
            }
          }
          else if (/start.?year|from.?year/i.test(idText)) {
            const sDate = exp.start_date || exp.startDate || (exp.duration ? exp.duration.split(/[-–—to]/)[0].trim() : "");
            const y = extractYear(sDate);
            if (y) {
              if (input.tagName === "SELECT") {
                if (selectDropdownOption(input, y, overwrite)) filledCount++;
              } else {
                if (setElementValue(input, y, overwrite)) filledCount++;
              }
              handledElements.add(input);
            }
          }
          // D. End Date / Month / Year / "Currently working here"
          else if (/current.?role|currently.?work|present.?role|is.?current/i.test(idText) && (input.type === "checkbox" || input.type === "radio")) {
            const isCurrent = exp.is_current || /present|current/i.test(exp.end_date || exp.endDate || exp.duration || "");
            if (isCurrent) {
              if (overwrite || !input.checked) {
                input.checked = true;
                input.dispatchEvent(new Event("change", { bubbles: true }));
                filledCount++;
              }
              handledElements.add(input);
            }
          }
          else if (/end.?date|to.?date|until.?date|finish.?date/i.test(idText) || (/(?:end|to|until)/i.test(idText) && /date/i.test(idText))) {
            const eDate = exp.end_date || exp.endDate || (exp.duration && exp.duration.includes("-") ? exp.duration.split(/[-–—to]/)[1].trim() : "");
            if (eDate && !/present|current/i.test(eDate)) {
              if (setElementValue(input, eDate, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          else if (/end.?month|to.?month/i.test(idText)) {
            const eDate = exp.end_date || exp.endDate || (exp.duration && exp.duration.includes("-") ? exp.duration.split(/[-–—to]/)[1].trim() : "");
            if (eDate && !/present|current/i.test(eDate)) {
              const m = extractMonth(eDate);
              if (m) {
                if (input.tagName === "SELECT") {
                  if (selectDropdownOption(input, m, overwrite)) filledCount++;
                } else {
                  if (setElementValue(input, m, overwrite)) filledCount++;
                }
                handledElements.add(input);
              }
            }
          }
          else if (/end.?year|to.?year/i.test(idText)) {
            const eDate = exp.end_date || exp.endDate || (exp.duration && exp.duration.includes("-") ? exp.duration.split(/[-–—to]/)[1].trim() : "");
            if (eDate && !/present|current/i.test(eDate)) {
              const y = extractYear(eDate);
              if (y) {
                if (input.tagName === "SELECT") {
                  if (selectDropdownOption(input, y, overwrite)) filledCount++;
                } else {
                  if (setElementValue(input, y, overwrite)) filledCount++;
                }
                handledElements.add(input);
              }
            }
          }
          // E. Location
          else if (/(?:^|\b)(?:location|city|work.?location)(?:\b|$)/i.test(idText) && !/relocat|current.?address/i.test(idText)) {
            if (exp.location) {
              if (setElementValue(input, exp.location, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          // F. Description / Summary / Details
          else if (/(?:description|responsibilities|summary|achievements|duties|bullet|details)/i.test(idText) && (input.tagName === "TEXTAREA" || input.type === "text")) {
            const desc = exp.description || exp.details || exp.summary || (Array.isArray(exp.highlights) ? exp.highlights.join("\n") : "");
            if (desc) {
              if (setElementValue(input, desc, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          // G. Skills
          else if (/(?:skills|technologies|tools|keywords)/i.test(idText)) {
            const skl = Array.isArray(exp.skills) ? exp.skills.join(", ") : (exp.skills || "");
            if (skl) {
              if (setElementValue(input, skl, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
        });
      });
    }

    // Fallback: Sibling / Sequential mapping for remaining unhandled company and title inputs
    const unhandledCompanyInputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button'])"))
      .filter(input => {
        if (handledElements.has(input)) return false;
        const idText = getFieldIdentifier(input);
        return /(?:^|\b)(?:company|employer|organization|company.?name)(?:\b|$)/i.test(idText) && !/why|summary|current.?salary/i.test(idText);
      });

    if (unhandledCompanyInputs.length >= 2) {
      unhandledCompanyInputs.forEach((input, idx) => {
        if (idx < experienceList.length && experienceList[idx].company) {
          if (setElementValue(input, experienceList[idx].company, overwrite)) filledCount++;
          handledElements.add(input);
        }
      });
    }

    const unhandledTitleInputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button'])"))
      .filter(input => {
        if (handledElements.has(input)) return false;
        const idText = getFieldIdentifier(input);
        return /(?:^|\b)(?:job.?title|title|role|position|designation)(?:\b|$)/i.test(idText) && !/target|applied|current.?salary/i.test(idText);
      });

    if (unhandledTitleInputs.length >= 2) {
      unhandledTitleInputs.forEach((input, idx) => {
        if (idx < experienceList.length && experienceList[idx].title) {
          if (setElementValue(input, experienceList[idx].title, overwrite)) filledCount++;
          handledElements.add(input);
        }
      });
    }

    return filledCount;
  }

  function autofillEducation(educationList, handledElements, overwrite = false) {
    if (!Array.isArray(educationList) || educationList.length === 0) return 0;
    let filledCount = 0;

    const eduContainerSelectors = [
      '[data-automation-id*="education"]',
      '[class*="education-card"]',
      '[class*="education-item"]',
      '[class*="education-entry"]',
      '[class*="school-item"]',
      'fieldset[class*="education"]',
      'fieldset[class*="school"]'
    ];

    let containers = Array.from(document.querySelectorAll(eduContainerSelectors.join(", ")))
      .filter(el => el.querySelectorAll("input, textarea, select").length > 0);

    if (containers.length <= 1) {
      const allSchoolInputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button'])"))
        .filter(input => {
          if (handledElements.has(input)) return false;
          const idText = getFieldIdentifier(input);
          return /(?:^|\b)(?:school|university|institution|college)(?:\b|$)/i.test(idText);
        });

      if (allSchoolInputs.length >= 2) {
        const structuralContainers = [];
        const seen = new Set();
        for (const input of allSchoolInputs) {
          const block = input.closest("fieldset, [class*='card'], [class*='row'], [class*='section'], [class*='group'], form > div, li");
          if (block && !seen.has(block)) {
            seen.add(block);
            structuralContainers.push(block);
          }
        }
        if (structuralContainers.length >= 2) {
          containers = structuralContainers;
        }
      }
    }

    if (containers.length > 0) {
      containers.forEach((container, idx) => {
        if (idx >= educationList.length) return;
        const edu = educationList[idx];
        if (!edu) return;

        const inputs = Array.from(container.querySelectorAll("input, textarea, select"));
        inputs.forEach(input => {
          if (handledElements.has(input)) return;
          if (input.type === "hidden" || input.type === "submit" || input.type === "button") return;

          const idText = getFieldIdentifier(input);

          // A. School / University
          if (/(?:^|\b)(?:school|university|institution|college|academy)(?:\b|$)/i.test(idText)) {
            const inst = edu.institution || edu.school || edu.university || "";
            if (inst) {
              if (setElementValue(input, inst, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          // B. Degree
          else if (/(?:^|\b)(?:degree|qualification|program)(?:\b|$)/i.test(idText)) {
            const deg = edu.degree || "";
            if (deg) {
              if (input.tagName === "SELECT") {
                if (selectDropdownOption(input, deg, overwrite)) filledCount++;
              } else {
                if (setElementValue(input, deg, overwrite)) filledCount++;
              }
              handledElements.add(input);
            }
          }
          // C. Major / Field of Study
          else if (/(?:^|\b)(?:major|field.?of.?study|discipline|specialization|branch)(?:\b|$)/i.test(idText)) {
            const maj = edu.major || edu.field_of_study || edu.area || "";
            if (maj) {
              if (setElementValue(input, maj, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          // D. Graduation Year / Date
          else if (/graduat|year|end.?date|to.?date/i.test(idText)) {
            const y = edu.year || edu.graduation_date || edu.end_date || "";
            if (y) {
              const yr = extractYear(y) || y;
              if (setElementValue(input, yr, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
          // E. GPA / Grade
          else if (/gpa|grade|score/i.test(idText)) {
            if (edu.gpa) {
              if (setElementValue(input, edu.gpa, overwrite)) filledCount++;
              handledElements.add(input);
            }
          }
        });
      });
    }

    // Fallback: Sibling / Sequential mapping for school inputs
    const unhandledSchoolInputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button'])"))
      .filter(input => {
        if (handledElements.has(input)) return false;
        const idText = getFieldIdentifier(input);
        return /(?:^|\b)(?:school|university|institution|college)(?:\b|$)/i.test(idText);
      });

    if (unhandledSchoolInputs.length >= 2) {
      unhandledSchoolInputs.forEach((input, idx) => {
        if (idx < educationList.length) {
          const inst = educationList[idx].institution || educationList[idx].school || educationList[idx].university || "";
          if (inst) {
            if (setElementValue(input, inst, overwrite)) filledCount++;
            handledElements.add(input);
          }
        }
      });
    }

    return filledCount;
  }

  function autofillForm(profile, qaAnswers = [], overwrite = false) {
    if (!profile) return { filledCount: 0 };

    let filledCount = 0;
    const handledElements = new Set();

    // Stage 1: Work Experience Multi-Entry Section Fill
    const expList = Array.isArray(profile.experience) && profile.experience.length > 0
      ? profile.experience
      : (profile.currentCompany || profile.currentTitle ? [{ company: profile.currentCompany, title: profile.currentTitle }] : []);
    
    filledCount += autofillWorkExperience(expList, handledElements, overwrite);

    // Stage 2: Education Multi-Entry Section Fill
    const eduList = Array.isArray(profile.education) ? profile.education : [];
    filledCount += autofillEducation(eduList, handledElements, overwrite);

    // Count how many unhandled company and title inputs exist across the entire document
    const remainingCompanyInputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button'])"))
      .filter(input => !handledElements.has(input) && /(?:^|\b)(?:company|employer|organization)(?:\b|$)/i.test(getFieldIdentifier(input)));
    const isSingleCompanyField = remainingCompanyInputs.length <= 1;

    const remainingTitleInputs = Array.from(document.querySelectorAll("input:not([type='hidden']):not([type='submit']):not([type='button'])"))
      .filter(input => !handledElements.has(input) && /(?:^|\b)(?:title|role|position|designation)(?:\b|$)/i.test(getFieldIdentifier(input)));
    const isSingleTitleField = remainingTitleInputs.length <= 1;

    // Stage 3: General Profile Fields Pass
    const inputs = Array.from(document.querySelectorAll("input, textarea, select"));

    let firstName = (profile.firstName || "").trim();
    let lastName = (profile.lastName || "").trim();
    let fullName = (profile.fullName || "").trim();

    if (!firstName && !lastName && fullName) {
      const parts = fullName.split(/\s+/);
      if (parts.length > 1) {
        firstName = parts.slice(0, parts.length - 1).join(" ");
        lastName = parts[parts.length - 1];
      } else {
        firstName = parts[0] || "";
      }
    }
    if (!fullName && (firstName || lastName)) {
      fullName = `${firstName} ${lastName}`.trim();
    }

    inputs.forEach((input) => {
      if (handledElements.has(input)) return;
      // Ignore hidden, captcha, token, submit, or reset inputs
      if (isIgnoredOrHiddenField(input)) return;

      const fieldIdentifier = getFieldIdentifier(input);

      // A. Standard Personal Information & Link Fields
      // 1. First Name / Given Name
      if (/(?:^|\b)(?:first.?name|given.?name|fname|forename)(?:\b|$)/i.test(fieldIdentifier) && !/last|sur|family/i.test(fieldIdentifier)) {
        if (firstName) {
          if (setElementValue(input, firstName, overwrite)) filledCount++;
          handledElements.add(input);
        }
      }
      // 2. Last Name / Family Name / Surname
      else if (/(?:^|\b)(?:last.?name|family.?name|surname|lname)(?:\b|$)/i.test(fieldIdentifier) && !/first|given/i.test(fieldIdentifier)) {
        if (lastName) {
          if (setElementValue(input, lastName, overwrite)) filledCount++;
          handledElements.add(input);
        }
      }
      // 3. Full Name
      else if (fullName && /(?:^|\b)(?:full.?name|your.?name|candidate.?name)(?:\b|$)/i.test(fieldIdentifier) && !/first|last|company|school|file|resume/i.test(fieldIdentifier)) {
        if (setElementValue(input, fullName, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 4. Email Address
      else if (profile.email && /email|e-mail/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.email, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 5. Phone / Mobile
      else if (profile.phone && /phone|mobile|tel|contact/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.phone, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 6. Current Location / City / Address (e.g. Hyderabad, London, etc.)
      else if ((profile.location || profile.city) && /location|city|address|based|where are you located|residence/i.test(fieldIdentifier) && !/relocat/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.location || profile.city, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 7. Combined LinkedIn or Portfolio
      else if (/(?:linkedin.*portfolio|portfolio.*linkedin|linkedin.?or.?portfolio|social.?link)/i.test(fieldIdentifier)) {
        const val = profile.linkedinUrl || profile.portfolioUrl || profile.githubUrl;
        if (val) {
          if (setElementValue(input, val, overwrite)) filledCount++;
          handledElements.add(input);
        }
      }
      // 8. CV / Resume Link / Cloud Storage Link
      else if (/(?:resume.?link|cv.?link|resume.?url|cv.?url|drive|dropbox|link.?to.?resume|link.?to.?cv|link.?to.*resume|resume.*drive|personal.?site)/i.test(fieldIdentifier)) {
        const val = profile.resumeLink || profile.portfolioUrl || profile.linkedinUrl || profile.githubUrl;
        if (val) {
          if (setElementValue(input, val, overwrite)) filledCount++;
          handledElements.add(input);
        }
      }
      // 9. LinkedIn URL
      else if (profile.linkedinUrl && /linkedin/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.linkedinUrl, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 10. GitHub URL
      else if (profile.githubUrl && /github|git/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.githubUrl, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 11. Portfolio / Personal Website
      else if ((profile.portfolioUrl || profile.websiteUrl) && /portfolio|website|site|personal.?url|blog/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.portfolioUrl || profile.websiteUrl, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 12. Current Company / Employer (Only if explicit Current Company or single standalone company field)
      else if (profile.currentCompany && (/(?:^|\b)(?:current.?company|current.?employer|present.?company|present.?employer)(?:\b|$)/i.test(fieldIdentifier) || (isSingleCompanyField && /(?:^|\b)(?:company|employer|organization)(?:\b|$)/i.test(fieldIdentifier))) && !/why/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.currentCompany, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 13. Current Title / Role (Only if explicit Current Title or single standalone title field)
      else if ((profile.currentTitle || profile.title) && (/(?:^|\b)(?:current.?title|current.?role|current.?designation|present.?title)(?:\b|$)/i.test(fieldIdentifier) || (isSingleTitleField && /(?:^|\b)(?:job.?title|title|role|designation)(?:\b|$)/i.test(fieldIdentifier))) && !/target|applied/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.currentTitle || profile.title, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 14. Years of Experience
      else if ((profile.yearsExperience || profile.experience) && /years.?of.?experience|years.?experience|yoe|total.?experience/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.yearsExperience || profile.experience, overwrite)) filledCount++;
        handledElements.add(input);
      }
      // 15. Notice Period / Availability
      else if (profile.noticePeriod && /notice.?period|availability|how.?soon|start.?date/i.test(fieldIdentifier)) {
        if (setElementValue(input, profile.noticePeriod, overwrite)) filledCount++;
        handledElements.add(input);
      }

      // B. Work Authorization & Sponsorship Radios / Selects
      // Privacy: these are personal facts. Only fill when the candidate has explicitly
      // provided a value in their profile — never assume "Yes"/"No".
      if (/authorized|sponsorship|visa/i.test(fieldIdentifier)) {
        const desiredAuth = (profile.workAuthorization || "").trim();
        const desiredSponsorship = (profile.sponsorshipRequired || "").trim();

        if (/authorized/i.test(fieldIdentifier) && desiredAuth) {
          if (input.type === "radio") {
            const wantYes = /^yes$/i.test(desiredAuth);
            if ((wantYes ? /yes|authorized/i : /no|not authorized/i).test(fieldIdentifier)) {
              if (overwrite || !input.checked) {
                input.checked = true;
                input.dispatchEvent(new Event("change", { bubbles: true }));
                filledCount++;
              }
              handledElements.add(input);
            }
          } else if (input.tagName === "SELECT") {
            if (selectDropdownOption(input, desiredAuth, overwrite) || setElementValue(input, desiredAuth, overwrite)) filledCount++;
            handledElements.add(input);
          }
        }
        if (/sponsorship/i.test(fieldIdentifier) && desiredSponsorship) {
          if (input.type === "radio") {
            const wantNo = /^no$/i.test(desiredSponsorship);
            if ((wantNo ? /no|will not/i : /yes|require/i).test(fieldIdentifier)) {
              if (overwrite || !input.checked) {
                input.checked = true;
                input.dispatchEvent(new Event("change", { bubbles: true }));
                filledCount++;
              }
              handledElements.add(input);
            }
          } else if (input.tagName === "SELECT") {
            if (selectDropdownOption(input, desiredSponsorship, overwrite) || setElementValue(input, desiredSponsorship, overwrite)) filledCount++;
            handledElements.add(input);
          }
        }
      }

      // C. Long-form Essay / Screener Questions (Textareas)
      if (input.tagName === "TEXTAREA") {
        let textareaFilled = false;

        // 1. Check QA Memory Bank for semantic matches
        if (qaAnswers && qaAnswers.length > 0) {
          for (const qa of qaAnswers) {
            const qTokens = (qa.question || "").toLowerCase().split(" ").filter(t => t.length > 3);
            let matchCount = 0;
            for (const tok of qTokens) {
              if (fieldIdentifier.includes(tok)) matchCount++;
            }
            if (matchCount >= 2 && qa.answer) {
              const detectedComp = extractJobMetadata().company || "your team";
              const adaptedAns = qa.answer.replace(/\[Company\]/g, detectedComp);
              if (setElementValue(input, adaptedAns, overwrite)) {
                filledCount++;
              }
              handledElements.add(input);
              textareaFilled = true;
              break;
            }
          }
        }

        // 2. Subjective "Why company / Why role / About yourself" questions are intentionally NOT
        //    auto-filled here. The content script has no access to the AI backend, so any text it
        //    could inject would be fabricated. These questions are surfaced to the side panel via
        //    detected_questions, where the user triggers a real generation request
        //    (POST /api/qa/grounded-pitch) and reviews the answer before filling the field.
      }
    });

    const telemetry = inspectFormTelemetry();
    return { 
      filledCount,
      telemetry,
      detectedQuestions: telemetry.detected_questions
    };
  }

  // -------------------------------------------------------------
  // 4. Floating Quick-Action Overlay Widget (Draggable & Non-Blocking)
  // -------------------------------------------------------------

  function makeDraggable(element, handle) {
    let isDragging = false;
    let startX = 0;
    let startY = 0;
    let initialLeft = 0;
    let initialTop = 0;

    handle.addEventListener("mousedown", startDrag);
    handle.addEventListener("touchstart", startDrag, { passive: false });

    function startDrag(e) {
      if (e.target.closest("button")) return;
      isDragging = true;
      element.classList.add("is-dragging");

      const clientX = e.type.startsWith("touch") ? e.touches[0].clientX : e.clientX;
      const clientY = e.type.startsWith("touch") ? e.touches[0].clientY : e.clientY;

      const rect = element.getBoundingClientRect();
      startX = clientX;
      startY = clientY;
      initialLeft = rect.left;
      initialTop = rect.top;

      // Switch from bottom/right positioning to explicit top/left
      element.style.bottom = "auto";
      element.style.right = "auto";
      element.style.left = `${initialLeft}px`;
      element.style.top = `${initialTop}px`;

      document.addEventListener("mousemove", onDrag);
      document.addEventListener("mouseup", stopDrag);
      document.addEventListener("touchmove", onDrag, { passive: false });
      document.addEventListener("touchend", stopDrag);

      e.preventDefault();
    }

    function onDrag(e) {
      if (!isDragging) return;
      const clientX = e.type.startsWith("touch") ? e.touches[0].clientX : e.clientX;
      const clientY = e.type.startsWith("touch") ? e.touches[0].clientY : e.clientY;

      const deltaX = clientX - startX;
      const deltaY = clientY - startY;

      const maxLeft = Math.max(10, window.innerWidth - element.offsetWidth - 10);
      const maxTop = Math.max(10, window.innerHeight - element.offsetHeight - 10);

      const newLeft = Math.min(maxLeft, Math.max(10, initialLeft + deltaX));
      const newTop = Math.min(maxTop, Math.max(10, initialTop + deltaY));

      element.style.left = `${newLeft}px`;
      element.style.top = `${newTop}px`;

      if (e.cancelable) e.preventDefault();
    }

    function stopDrag() {
      if (!isDragging) return;
      isDragging = false;
      element.classList.remove("is-dragging");

      document.removeEventListener("mousemove", onDrag);
      document.removeEventListener("mouseup", stopDrag);
      document.removeEventListener("touchmove", onDrag);
      document.removeEventListener("touchend", stopDrag);

      // Persist custom user position in session
      try {
        const rect = element.getBoundingClientRect();
        sessionStorage.setItem("job_agent_badge_pos", JSON.stringify({ left: rect.left, top: rect.top }));
      } catch (e) {}
    }
  }

  function injectFloatingBadge() {
    if (!isJobApplicationContext()) return;
    if (sessionStorage.getItem("job_agent_badge_dismissed") === "true") return;

    let badge = document.querySelector(".job-agent-floating-badge");
    if (badge) return;

    badge = document.createElement("div");
    badge.className = "job-agent-floating-badge";

    const isMinimized = sessionStorage.getItem("job_agent_badge_minimized") === "true";
    if (isMinimized) {
      badge.classList.add("is-minimized");
    }

    badge.innerHTML = `
      <div class="job-agent-badge-drag-handle" title="Drag to reposition">
        <div class="job-agent-pulse-dot"></div>
        <span class="job-agent-badge-title-text">⚡ Job Agent</span>
      </div>
      <div class="job-agent-badge-actions">
        <button class="job-agent-autofill-btn" id="job-agent-quick-fill-btn" title="1-Click Auto-Fill Application Form">
          <span>Auto-Fill Form</span>
        </button>
        <button class="job-agent-minimize-btn" id="job-agent-min-badge-btn" title="Minimize / Collapse">—</button>
        <button class="job-agent-close-btn" id="job-agent-close-badge-btn" title="Dismiss for this session">✕</button>
      </div>
      <div class="job-agent-minimized-icon" title="Click to expand Job Agent">⚡</div>
    `;

    // Restore user saved position if available
    try {
      const savedPos = sessionStorage.getItem("job_agent_badge_pos");
      if (savedPos) {
        const { left, top } = JSON.parse(savedPos);
        if (left >= 0 && top >= 0 && left < window.innerWidth && top < window.innerHeight) {
          badge.style.bottom = "auto";
          badge.style.right = "auto";
          badge.style.left = `${left}px`;
          badge.style.top = `${top}px`;
        }
      }
    } catch (e) {}

    document.body.appendChild(badge);

    const dragHandle = badge.querySelector(".job-agent-badge-drag-handle");
    makeDraggable(badge, dragHandle);
    makeDraggable(badge, badge.querySelector(".job-agent-minimized-icon"));

    const fillBtn = badge.querySelector("#job-agent-quick-fill-btn");
    const minBtn = badge.querySelector("#job-agent-min-badge-btn");
    const closeBtn = badge.querySelector("#job-agent-close-badge-btn");
    const minIcon = badge.querySelector(".job-agent-minimized-icon");

    // Auto-fill button click
    fillBtn.addEventListener("click", async (e) => {
      e.stopPropagation();
      fillBtn.innerText = "Filling...";
      fillBtn.disabled = true;

      chrome.storage.local.get(["candidateProfile", "localQABank", "autofillOverwritePref"], (result) => {
        const profile = result.candidateProfile || {};
        const qaAnswers = result.localQABank || [];
        const overwrite = Boolean(result.autofillOverwritePref);
        const fillResult = autofillForm(profile, qaAnswers, overwrite);
        fillBtn.innerText = `✓ Filled ${fillResult.filledCount} fields`;
        setTimeout(() => {
          fillBtn.innerText = "Auto-Fill Form";
          fillBtn.disabled = false;
        }, 3000);
      });
    });

    // Minimize button click
    minBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      badge.classList.add("is-minimized");
      sessionStorage.setItem("job_agent_badge_minimized", "true");
    });

    // Expand when clicking minimized icon
    minIcon.addEventListener("click", () => {
      badge.classList.remove("is-minimized");
      sessionStorage.setItem("job_agent_badge_minimized", "false");
    });

    // Close button click
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      badge.remove();
      sessionStorage.setItem("job_agent_badge_dismissed", "true");
    });
  }

  function updateBadgeLifecycle() {
    const badge = document.querySelector(".job-agent-floating-badge");
    const shouldShow = isJobApplicationContext();

    if (shouldShow && !badge) {
      injectFloatingBadge();
    } else if (!shouldShow && badge) {
      badge.remove();
    }
  }

  // -------------------------------------------------------------
  // 5. Runtime Message Listener (From Side Panel & Background)
  // -------------------------------------------------------------

  chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
    if (message.type === "PING") {
      sendResponse({ status: "alive", url: window.location.href });
    } else if (message.type === "GET_PAGE_JOB_INFO") {
      const meta = extractJobMetadata();
      const telemetry = inspectFormTelemetry();
      sendResponse({ success: true, data: meta, telemetry: telemetry });
    } else if (message.type === "GET_PAGE_TELEMETRY") {
      const telemetry = inspectFormTelemetry();
      sendResponse({ success: true, data: telemetry });
    } else if (message.type === "AUTOFILL_SPECIFIC_FIELD") {
      const fieldId = message.fieldId;
      const value = message.value;
      let matchedEl = null;
      if (fieldId) {
        matchedEl = document.getElementById(fieldId) || document.querySelector(`[name="${CSS.escape(fieldId)}"]`);
      }
      if (matchedEl) {
        setElementValue(matchedEl, value, true);
        sendResponse({ success: true, fieldId });
      } else {
        // Fallback: search textarea matching text
        const textareas = Array.from(document.querySelectorAll("textarea"));
        if (textareas.length > 0) {
          setElementValue(textareas[0], value, true);
          sendResponse({ success: true, fieldId: textareas[0].id || "textarea-0" });
        } else {
          sendResponse({ success: false, error: "Field not found" });
        }
      }
    } else if (message.type === "EXECUTE_AUTOFILL") {
      const profile = message.profile || {};
      const qaAnswers = message.qaAnswers || [];
      const overwrite = Boolean(message.overwriteExisting);
      const res = autofillForm(profile, qaAnswers, overwrite);
      sendResponse({ success: true, data: res });
    }
    return true;
  });

  // -------------------------------------------------------------
  // 5b. Assisted Apply Session (opened from the dashboard)
  // -------------------------------------------------------------
  // The dashboard opens the application in this tab and hands the service worker the
  // materials. Only that flow renders the panel and auto-fills — a page the user reached
  // on their own is never auto-filled. This is the only place that calls autofillForm()
  // outside an explicit user gesture, and it is gated on apply data being present.

  function applyPanelSection(title, text) {
    if (!text) return null;
    const wrap = document.createElement("div");
    wrap.style.cssText = "margin-bottom:10px;";
    const head = document.createElement("div");
    head.style.cssText =
      "display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:4px;";
    const label = document.createElement("span");
    label.textContent = title;
    label.style.cssText = "font-size:11px;font-weight:700;letter-spacing:.04em;text-transform:uppercase;color:#a6adc8;";
    const copy = document.createElement("button");
    copy.textContent = "Copy";
    copy.style.cssText =
      "font-size:11px;padding:2px 8px;border-radius:5px;border:1px solid #45475a;background:#313244;color:#cdd6f4;cursor:pointer;";
    copy.addEventListener("click", () => {
      navigator.clipboard.writeText(text);
      copy.textContent = "Copied";
      setTimeout(() => { copy.textContent = "Copy"; }, 1500);
    });
    head.appendChild(label);
    head.appendChild(copy);
    const body = document.createElement("div");
    body.textContent = text;
    body.style.cssText =
      "font-size:12px;line-height:1.5;color:#cdd6f4;white-space:pre-wrap;max-height:180px;overflow:auto;background:#181825;border:1px solid #313244;border-radius:6px;padding:8px;";
    wrap.appendChild(head);
    wrap.appendChild(body);
    return wrap;
  }

  function renderApplyPanel(job) {
    if (document.querySelector(".job-agent-apply-panel")) return;

    const panel = document.createElement("div");
    panel.className = "job-agent-apply-panel";
    panel.style.cssText = [
      "position:fixed", "right:18px", "bottom:18px", "width:380px", "max-height:80vh",
      "overflow:auto", "z-index:2147483000", "background:#1e1e2e", "color:#cdd6f4",
      "border:1px solid #45475a", "border-radius:12px", "padding:14px",
      "box-shadow:0 12px 40px rgba(0,0,0,.45)",
      "font-family:ui-sans-serif,system-ui,-apple-system,sans-serif"
    ].join(";");

    const header = document.createElement("div");
    header.style.cssText = "display:flex;align-items:flex-start;justify-content:space-between;gap:8px;margin-bottom:10px;";
    const titleWrap = document.createElement("div");
    const title = document.createElement("div");
    title.textContent = job.title || "Application";
    title.style.cssText = "font-size:14px;font-weight:700;color:#cdd6f4;";
    const company = document.createElement("div");
    company.textContent = job.company || "";
    company.style.cssText = "font-size:12px;color:#a6adc8;";
    titleWrap.appendChild(title);
    titleWrap.appendChild(company);
    const close = document.createElement("button");
    close.textContent = "✕";
    close.style.cssText = "border:none;background:transparent;color:#6c7086;font-size:15px;cursor:pointer;";
    close.addEventListener("click", () => panel.remove());
    header.appendChild(titleWrap);
    header.appendChild(close);
    panel.appendChild(header);

    const hint = document.createElement("div");
    hint.textContent = "Form auto-filled where possible. Attach your resume file manually — the browser does not allow it to be set for you.";
    hint.style.cssText = "font-size:11px;line-height:1.45;color:#f9e2af;margin-bottom:10px;";
    panel.appendChild(hint);

    [["Cover letter", job.cover_letter],
     ["Tailored resume points", job.tailored_points],
     ["Recruiter message", job.cold_msg]].forEach(([label, text]) => {
      const section = applyPanelSection(label, text);
      if (section) panel.appendChild(section);
    });

    const footer = document.createElement("div");
    footer.style.cssText = "display:flex;gap:8px;margin-top:6px;";

    const fill = document.createElement("button");
    fill.textContent = "Auto-fill form";
    fill.style.cssText =
      "flex:1;font-size:12px;padding:7px 10px;border-radius:7px;border:1px solid #45475a;background:#313244;color:#cdd6f4;cursor:pointer;";
    fill.addEventListener("click", () => {
      chrome.storage.local.get(
        ["candidateProfile", "localQABank", "autofillOverwritePref"],
        (result) => {
          try {
            const res = autofillForm(
              result.candidateProfile || {},
              result.localQABank || [],
              Boolean(result.autofillOverwritePref)
            );
            fill.textContent = `Filled ${res.filledCount} fields`;
          } catch (e) {
            fill.textContent = "Auto-fill failed";
          }
          setTimeout(() => { fill.textContent = "Auto-fill form"; }, 2500);
        }
      );
    });

    const submitted = document.createElement("button");
    submitted.textContent = "Mark as submitted";
    submitted.style.cssText =
      "flex:1;font-size:12px;padding:7px 10px;border-radius:7px;border:none;background:#a6e3a1;color:#11111b;font-weight:700;cursor:pointer;";
    submitted.addEventListener("click", () => {
      chrome.runtime.sendMessage({ type: "APPLY_SUBMITTED", jobId: job.job_id }, (resp) => {
        const err = chrome.runtime.lastError;
        submitted.textContent = !err && resp && resp.ok ? "✓ Submitted" : "Open the dashboard to confirm";
        setTimeout(() => { submitted.textContent = "Mark as submitted"; }, 3000);
      });
    });

    footer.appendChild(fill);
    footer.appendChild(submitted);
    panel.appendChild(footer);
    document.body.appendChild(panel);
  }

  function initApplySession() {
    try {
      chrome.runtime.sendMessage({ type: "GET_APPLY_DATA" }, (resp) => {
        if (chrome.runtime.lastError) return;
        const job = resp && resp.data;
        if (!job) return;
        renderApplyPanel(job);
        chrome.storage.local.get(
          ["candidateProfile", "localQABank", "autofillOverwritePref"],
          (result) => {
            try {
              autofillForm(
                result.candidateProfile || {},
                result.localQABank || [],
                Boolean(result.autofillOverwritePref)
              );
            } catch (e) {
              /* best-effort */
            }
          }
        );
      });
    } catch (e) {
      /* extension context unavailable */
    }
  }

  // -------------------------------------------------------------
  // 6. SPA Dynamic DOM Observer
  // -------------------------------------------------------------
  // Invariant: this observer MUST only refresh the badge lifecycle. It must never call
  // autofillForm()/autofill*, so pages (incl. LinkedIn) are never auto-filled or submitted.

  let debounceTimer = null;
  const observer = new MutationObserver(() => {
    clearTimeout(debounceTimer);
    debounceTimer = setTimeout(updateBadgeLifecycle, 350);
  });

  if (document.body) {
    observer.observe(document.body, { childList: true, subtree: true });
  }

  // Initial check
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", updateBadgeLifecycle);
  } else {
    updateBadgeLifecycle();
  }

  // Assisted apply: only renders when the dashboard opened this tab with materials.
  initApplySession();

  // Async, LinkedIn-aware extraction: on LinkedIn the job container is client-rendered,
  // so wait (bounded) for it to appear before extracting. This eliminates the race that
  // previously let the extractor fall through to whole-page feed text.
  async function extractJobInfoAsync() {
    try {
      if (!isChallengeOrBlockedPage()) {
        const isLinkedIn = (window.location.hostname || "").includes("linkedin.com");
        // On LinkedIn the job container is client-rendered, so wait (bounded) for it.
        // Other hosts render server-side; a short settle wait covers late hydration.
        const deadline = Date.now() + (isLinkedIn ? 4000 : 1200);
        while (Date.now() < deadline) {
          // Any of the known LinkedIn description hooks means the pane has rendered; tying the
          // wait to a single id prefix burned the full deadline when that markup changed.
          if (
            isLinkedIn &&
            (deepQueryAll('[id^="JobDetails_"]').length > 0 ||
              deepQueryAll(
                ".jobs-description__content, .jobs-box__html-content, [class*='jobs-description']"
              ).length > 0)
          ) {
            break;
          }
          if (isChallengeOrBlockedPage()) break;
          await new Promise((r) => setTimeout(r, 200));
        }
      }
    } catch (e) {
      /* fall through to a best-effort synchronous extraction */
    }
    return extractJobMetadata();
  }

  // Expose extraction entry points on the isolated-world window so the side panel can
  // collect data from EVERY frame via chrome.scripting.executeScript (hybrid pages embed
  // the JD/form in a cross-origin iframe, which the top frame cannot read directly).
  try {
    window.__jobAgentExtractJobInfo = extractJobMetadata;
    window.__jobAgentExtractJobInfoAsync = extractJobInfoAsync;
    window.__jobAgentInspectFormTelemetry = inspectFormTelemetry;
    window.__jobAgentLooksLikeCode = looksLikeCode;
  } catch (e) {
    /* isolated world should always allow this */
  }
})();

