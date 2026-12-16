/**
 * Side Panel Controller
 * Job Alert Agent - AI Career Copilot & ATS Autofill
 */

document.addEventListener("DOMContentLoaded", async () => {
  // -------------------------------------------------------------
  // 1. Tab Navigation
  // -------------------------------------------------------------
  const tabButtons = document.querySelectorAll(".sp-tab-btn");
  const tabPanes = document.querySelectorAll(".sp-tab-pane");

  tabButtons.forEach((btn) => {
    btn.addEventListener("click", () => {
      const targetTabId = btn.getAttribute("data-tab");

      tabButtons.forEach((b) => b.classList.remove("active"));
      tabPanes.forEach((p) => p.classList.remove("active"));

      btn.classList.add("active");
      const targetPane = document.getElementById(targetTabId);
      if (targetPane) targetPane.classList.add("active");
    });
  });

  // -------------------------------------------------------------
  // 2. Initialization & Runtime Status
  // -------------------------------------------------------------
  const statusIndicator = document.getElementById("sp-connection-status");
  const statusLabel = document.getElementById("sp-status-label");

  function nanoBadgeLabel(state) {
    switch (state) {
      case "available":
        return "Standalone (Nano ready)";
      case "downloading":
        return "Standalone (Nano downloading)";
      case "downloadable":
        return "Standalone (Nano — enable)";
      case "unknown":
        return "Standalone (checking AI…)";
      default:
        return "No AI available";
    }
  }

  function renderRuntimeBadge() {
    const rt = window.jobAgentRuntime;
    if (rt.mode === "standalone") {
      // Explicit on-device mode: describe Nano regardless of backend reachability.
      statusIndicator.className = "sp-status-indicator standalone";
      statusLabel.innerText = nanoBadgeLabel(rt.nanoState);
      return;
    }
    if (rt.isConnected) {
      statusIndicator.className = "sp-status-indicator connected";
      statusLabel.innerText = "Connected (API)";
      return;
    }
    // Connected mode with the backend down: the adapter transparently falls back to on-device.
    statusIndicator.className = "sp-status-indicator standalone";
    statusLabel.innerText = rt.nanoState === "available" ? "API offline → Nano" : "API offline";
  }

  // On-device AI states in which no session can be created, so the mode can never produce a result.
  const NANO_UNAVAILABLE_STATES = ["unsupported", "unavailable", "timeout"];

  function updateModeSwitchUi() {
    const mode = window.jobAgentRuntime.mode || "connected";
    const nanoBlocked = NANO_UNAVAILABLE_STATES.includes(window.jobAgentRuntime.nanoState);
    document.querySelectorAll(".sp-mode-btn").forEach((btn) => {
      const isOnDevice = btn.dataset.mode === "standalone";
      btn.classList.toggle("active", btn.dataset.mode === mode);
      if (isOnDevice) {
        // Keep the current mode clickable so a stale persisted value can still be corrected,
        // but never let the user switch *into* a mode that cannot answer.
        btn.disabled = nanoBlocked && mode !== "standalone";
        btn.title = nanoBlocked
          ? `On-device AI unavailable (${window.jobAgentRuntime.nanoState}). Enable it in Settings, or use the Local API.`
          : "";
      }
    });
    const select = document.getElementById("cfg-mode");
    if (select) {
      select.value = mode;
      const onDeviceOption = select.querySelector('option[value="standalone"]');
      if (onDeviceOption) onDeviceOption.disabled = nanoBlocked && mode !== "standalone";
    }
  }

  async function refreshConnectionStatus() {
    // init() returns once the backend check completes; the on-device probe runs in the background
    // and updates the badge via onNanoStateChange, so a stuck model broker can never freeze the
    // header on "Checking…".
    await window.jobAgentRuntime.init();
    renderNanoStatus();
    updateModeSwitchUi();
    renderRuntimeBadge();
  }

  function renderNanoStatus() {
    const el = document.getElementById("cfg-nano-status");
    const btn = document.getElementById("btn-enable-nano");
    if (!el) return;
    const labels = {
      available: "✓ Ready — on-device Gemini Nano is active.",
      downloading: "⏳ Model is downloading…",
      downloadable: "Model not downloaded yet — enable it to use Standalone mode offline.",
      unavailable: "✗ Unavailable — this Chrome/device doesn't meet the built-in AI requirements (macOS 13+, ≥22 GB free disk, sufficient GPU/RAM) or space is low.",
      unsupported: "✗ This Chrome build doesn't expose the built-in Prompt API (Chrome 138+).",
      timeout: "✗ On-device AI did not respond. Try restarting Chrome; Connected mode still works.",
      unknown: "Checking availability…"
    };
    el.innerText = labels[window.jobAgentRuntime.nanoState] || labels.unknown;
    if (btn) {
      btn.style.display =
        window.jobAgentRuntime.nanoState === "downloadable" ||
        window.jobAgentRuntime.nanoState === "downloading"
          ? "inline-flex"
          : "none";
      btn.disabled = window.jobAgentRuntime.nanoState === "downloading";
    }
  }

  // Re-render the badge/status whenever the background on-device probe advances.
  window.jobAgentRuntime.onNanoStateChange(() => {
    renderNanoStatus();
    updateModeSwitchUi();
    renderRuntimeBadge();
  });

  // Follow execution-mode changes, including the automatic correction on load when a persisted
  // on-device mode has no session behind it.
  window.jobAgentRuntime.onModeChange(() => {
    updateModeSwitchUi();
    renderRuntimeBadge();
  });

  // Explicit switch between the local API backend and on-device Gemini Nano.
  document.querySelectorAll(".sp-mode-btn").forEach((btn) => {
    btn.addEventListener("click", async () => {
      const mode = btn.dataset.mode;
      if (!mode || mode === window.jobAgentRuntime.mode) return;
      await window.jobAgentRuntime.setMode(mode);
      updateModeSwitchUi();
      await refreshConnectionStatus();
      showToast(mode === "standalone" ? "Switched to On-Device (Nano)" : "Switched to Local API");
    });
  });

  await refreshConnectionStatus();

  // User-gesture path: Chrome only permits create() for a not-yet-downloaded model while the user
  // has actively interacted, so the download must be triggered by this explicit click.
  document.getElementById("btn-enable-nano")?.addEventListener("click", async () => {
    const btn = document.getElementById("btn-enable-nano");
    const nanoEl = document.getElementById("cfg-nano-status");
    if (btn) {
      btn.disabled = true;
      btn.innerHTML = "<span>⏳ Preparing…</span>";
    }
    const ok = await window.jobAgentRuntime.ensureNanoSession((pct) => {
      const msg = `⏳ Downloading on-device model… ${pct}%`;
      if (nanoEl) nanoEl.innerText = msg;
      if (btn) btn.innerHTML = `<span>⏳ Downloading… ${pct}%</span>`;
    });
    if (btn) btn.innerHTML = "<span>⬇️ Enable On-Device AI (Nano)</span>";
    await refreshConnectionStatus();
    showToast(ok ? "✓ On-device AI enabled" : "⚠️ On-device AI could not be enabled");
  });

  function escapeHtml(str) {
    if (!str) return "";
    const div = document.createElement("div");
    div.textContent = str;
    return div.innerHTML;
  }

  function showToast(msg) {
    const toast = document.getElementById("sp-toast");
    if (!toast) return;
    toast.innerText = msg;
    toast.classList.add("show");
    setTimeout(() => toast.classList.remove("show"), 2500);
  }

  // Returns true when we can read the tab (content script present/injectable), false when the
  // extension lacks host access (activeTab not granted and the origin is not in host_permissions).
  // activeTab is granted per toolbar-icon click, so opening the panel via the icon needs no prompt.
  async function ensureContentScriptInjected(tabId) {
    let isAlive = false;
    try {
      isAlive = await new Promise((resolve) => {
        chrome.tabs.sendMessage(tabId, { type: "PING" }, (resp) => {
          resolve(!chrome.runtime.lastError && !!resp);
        });
      });
    } catch (e) {
      isAlive = false;
    }

    if (!chrome.scripting) return isAlive;

    try {
      await chrome.scripting
        .insertCSS({ target: { tabId: tabId, allFrames: true }, files: ["content/ats-autofill.css"] })
        .catch(() => {});
      // Rejects when the extension has no host access to the tab -> our "needs permission" signal.
      await chrome.scripting.executeScript({
        target: { tabId: tabId, allFrames: true },
        files: ["content/ats-autofill.js"]
      });
      if (!isAlive) await new Promise((r) => setTimeout(r, 120));
      return true;
    } catch (err) {
      console.warn("Content script injection blocked (missing host access):", err && err.message);
      return isAlive;
    }
  }

  // Shown in the rare case the page can't be read (e.g. the user restricted the extension's
  // site access). Host access is granted at install, so no runtime permission prompt is needed.
  function renderAccessPrompt() {
    const titleEl = document.getElementById("sp-job-title");
    const companyEl = document.getElementById("sp-job-company");
    const portalEl = document.getElementById("sp-job-portal");
    const snippetEl = document.getElementById("sp-job-snippet");
    const scoreCircle = document.getElementById("sp-score-circle");
    const scoreLabel = document.getElementById("sp-score-tier-label");
    const analysisBox = document.getElementById("sp-match-analysis-text");

    if (titleEl) titleEl.innerText = "Couldn't read this page";
    if (companyEl) companyEl.innerText = "—";
    if (portalEl) portalEl.innerText = "";
    if (snippetEl) snippetEl.innerText = "Job Agent couldn't read this page.";
    if (scoreCircle) {
      scoreCircle.innerText = "--";
      scoreCircle.style.borderColor = "#f59e0b";
      scoreCircle.style.color = "#f59e0b";
    }
    if (scoreLabel) scoreLabel.innerText = "Unavailable";
    if (analysisBox) {
      analysisBox.innerHTML =
        "<p>Job Agent couldn't read this page. Check its site access " +
        "(chrome://extensions → Job Agent → Site access → On all sites), then retry.</p>";
    }
  }

  // Collect job metadata + form telemetry from EVERY frame of the tab and keep the best
  // of each. Hybrid pages (e.g. iCIMS embedded in a React shell) render the JD and the
  // application form inside a cross-origin iframe that the top frame cannot read.
  async function collectFrameData(tabId) {
    if (!chrome.scripting) return null;
    let results = [];
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: tabId, allFrames: true },
        func: async () => {
          const meta =
            typeof window.__jobAgentExtractJobInfoAsync === "function"
              ? await window.__jobAgentExtractJobInfoAsync()
              : typeof window.__jobAgentExtractJobInfo === "function"
                ? window.__jobAgentExtractJobInfo()
                : null;
          const telemetry =
            typeof window.__jobAgentInspectFormTelemetry === "function"
              ? window.__jobAgentInspectFormTelemetry()
              : null;
          return { meta, telemetry };
        }
      });
    } catch (e) {
      console.warn("Frame collection failed:", e);
      return null;
    }

    const frames = (results || [])
      .map((r) => r && r.result)
      .filter((r) => r && r.meta);
    if (!frames.length) return null;

    // A frame whose "description" is inline script/style source is not the posting. Each frame
    // has its own extractor result, so one bad frame (an ads/analytics wrapper, say) must not
    // outrank the frame that actually rendered the job description just by being longer.
    const looksLikeCode = (t) =>
      typeof window.__jobAgentLooksLikeCode === "function" && !!window.__jobAgentLooksLikeCode(t);
    const postings = frames.filter((f) => !looksLikeCode(f.meta.description));
    const candidates = postings.length ? postings : frames;
    const bestMeta = candidates.reduce((a, b) =>
      (b.meta.description || "").length > (a.meta.description || "").length ? b : a
    ).meta;
    if (looksLikeCode(bestMeta.description)) bestMeta.description = "";

    const telemetryFrames = frames
      .filter((f) => f.telemetry)
      .sort((a, b) => (b.telemetry.total_fields || 0) - (a.telemetry.total_fields || 0));

    // One-line per-frame summary, surfaced only when nothing readable was found: without it a
    // failed scan is indistinguishable from "the page has no job text" and every diagnosis is
    // a guess about which frame won.
    const frameReport = frames.map((f) => {
      const meta = f.meta || {};
      let host = "";
      try {
        host = new URL(meta.url || "").hostname;
      } catch (e) {
        host = "";
      }
      const len = (meta.description || "").length;
      return `${host || "?"} [${meta.atsType || "?"}] ${len} chars${
        looksLikeCode(meta.description) ? " (page source, rejected)" : ""
      }`;
    });

    return {
      data: bestMeta,
      telemetry: telemetryFrames.length ? telemetryFrames[0].telemetry : null,
      frameReport
    };
  }

  // -------------------------------------------------------------
  // 3. Profile & Settings Management
  // -------------------------------------------------------------
  async function loadProfile(forceSync = false) {
    const data = await chrome.storage.local.get(["candidateProfile", "backendUrl", "mode"]);
    let prof = data.candidateProfile || {};

    // Auto-sync from backend API if connected and local profile has empty fields
    if (forceSync || (!prof.fullName && !prof.email && window.jobAgentRuntime.isConnected)) {
      const syncRes = await window.jobAgentRuntime.fetchCandidateProfile();
      if (syncRes.success) {
        prof = syncRes.profile;
      }
    }

    let firstName = prof.firstName || "";
    let lastName = prof.lastName || "";
    let fullName = prof.fullName || "";

    if (!firstName && !lastName && fullName) {
      const parts = fullName.split(/\s+/);
      if (parts.length > 1) {
        firstName = parts.slice(0, parts.length - 1).join(" ");
        lastName = parts[parts.length - 1];
      } else {
        firstName = parts[0] || "";
      }
    }

    if (document.getElementById("prof-firstname")) document.getElementById("prof-firstname").value = firstName;
    if (document.getElementById("prof-lastname")) document.getElementById("prof-lastname").value = lastName;
    if (document.getElementById("prof-fullname")) document.getElementById("prof-fullname").value = fullName || `${firstName} ${lastName}`.trim();
    if (document.getElementById("prof-email")) document.getElementById("prof-email").value = prof.email || "";
    if (document.getElementById("prof-phone")) document.getElementById("prof-phone").value = prof.phone || "";
    if (document.getElementById("prof-location")) document.getElementById("prof-location").value = prof.location || "";
    if (document.getElementById("prof-linkedin")) document.getElementById("prof-linkedin").value = prof.linkedinUrl || "";
    if (document.getElementById("prof-github")) document.getElementById("prof-github").value = prof.githubUrl || "";
    if (document.getElementById("prof-portfolio")) document.getElementById("prof-portfolio").value = prof.portfolioUrl || "";
    if (document.getElementById("prof-resumelink")) document.getElementById("prof-resumelink").value = prof.resumeLink || prof.portfolioUrl || prof.linkedinUrl || "";
    if (document.getElementById("prof-company")) document.getElementById("prof-company").value = prof.currentCompany || "";
    if (document.getElementById("prof-title")) document.getElementById("prof-title").value = prof.currentTitle || "";
    if (document.getElementById("prof-experience")) document.getElementById("prof-experience").value = prof.yearsExperience || "";
    if (document.getElementById("prof-noticeperiod")) document.getElementById("prof-noticeperiod").value = prof.noticePeriod || "";
    if (document.getElementById("prof-auth")) document.getElementById("prof-auth").value = prof.workAuthorization || "";
    if (document.getElementById("prof-sponsorship")) document.getElementById("prof-sponsorship").value = prof.sponsorshipRequired || "";

    if (document.getElementById("cfg-backend-url")) document.getElementById("cfg-backend-url").value = data.backendUrl || DEFAULT_BACKEND_URL;
    if (document.getElementById("cfg-api-key")) document.getElementById("cfg-api-key").value = data.apiKey || "";
    if (document.getElementById("cfg-mode")) document.getElementById("cfg-mode").value = data.mode || "connected";
  }

  await loadProfile();

  // Sync from backend resume button
  document.getElementById("btn-sync-profile-api")?.addEventListener("click", async () => {
    const syncBtn = document.getElementById("btn-sync-profile-api");
    syncBtn.innerHTML = "<span>⏳ Syncing...</span>";
    await window.jobAgentRuntime.init();
    const res = await window.jobAgentRuntime.fetchCandidateProfile();
    if (res.success) {
      await loadProfile(true);
      await loadQACache();
      showToast("✓ Profile & Q&A Synced from Backend Resume!");
    } else {
      showToast("⚠️ Could not fetch from backend. Check FastAPI server and API Key.");
    }
    syncBtn.innerHTML = "<span>🔄 Sync from Backend</span>";
  });

  // Save profile button
  document.getElementById("btn-save-profile")?.addEventListener("click", async () => {
    const fn = document.getElementById("prof-firstname")?.value.trim() || "";
    const ln = document.getElementById("prof-lastname")?.value.trim() || "";
    let full = document.getElementById("prof-fullname")?.value.trim() || "";
    if (!full && (fn || ln)) {
      full = `${fn} ${ln}`.trim();
    }

    const currentStorage = await chrome.storage.local.get(["candidateProfile"]);
    const existing = currentStorage.candidateProfile || {};

    const profile = {
      ...existing,
      firstName: fn,
      lastName: ln,
      fullName: full,
      email: document.getElementById("prof-email")?.value.trim() || "",
      phone: document.getElementById("prof-phone")?.value.trim() || "",
      location: document.getElementById("prof-location")?.value.trim() || "",
      linkedinUrl: document.getElementById("prof-linkedin")?.value.trim() || "",
      githubUrl: document.getElementById("prof-github")?.value.trim() || "",
      portfolioUrl: document.getElementById("prof-portfolio")?.value.trim() || "",
      resumeLink: document.getElementById("prof-resumelink")?.value.trim() || "",
      currentCompany: document.getElementById("prof-company")?.value.trim() || "",
      currentTitle: document.getElementById("prof-title")?.value.trim() || "",
      yearsExperience: document.getElementById("prof-experience")?.value.trim() || "",
      noticePeriod: document.getElementById("prof-noticeperiod")?.value.trim() || "",
      workAuthorization: document.getElementById("prof-auth")?.value || "",
      sponsorshipRequired: document.getElementById("prof-sponsorship")?.value || ""
    };

    const backendUrl = document.getElementById("cfg-backend-url")?.value.trim() || DEFAULT_BACKEND_URL;
    const apiKey = document.getElementById("cfg-api-key")?.value.trim() || "";
    const mode = document.getElementById("cfg-mode")?.value || "connected";

    await chrome.storage.local.set({ candidateProfile: profile, backendUrl, apiKey, mode });
    await window.jobAgentRuntime.setBackendUrl(backendUrl);
    await window.jobAgentRuntime.setApiKey(apiKey);
    await window.jobAgentRuntime.setMode(mode);
    await refreshConnectionStatus();

    showToast("✓ Profile & Settings Saved!");
  });

  // -------------------------------------------------------------
  // 4. Tab 1: Live Job Analyzer & Auto-Fill
  // -------------------------------------------------------------
  let currentInspectedJob = null;

  async function inspectActiveTab() {
    const titleEl = document.getElementById("sp-job-title");
    const companyEl = document.getElementById("sp-job-company");
    const portalEl = document.getElementById("sp-job-portal");
    const snippetEl = document.getElementById("sp-job-snippet");
    const scoreCircle = document.getElementById("sp-score-circle");
    const scoreLabel = document.getElementById("sp-score-tier-label");
    const analysisBox = document.getElementById("sp-match-analysis-text");

    titleEl.innerText = "Inspecting active tab...";
    scoreCircle.innerText = "...";
    scoreCircle.style.borderColor = "";
    scoreCircle.style.color = "";
    scoreLabel.innerText = "";
    analysisBox.innerHTML = "<p>Analyzing requirements against candidate resume...</p>";

    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) {
        titleEl.innerText = "No active tab found";
        return;
      }

      // Inject (all frames) and collect. hasAccess=false means we lack host permission for this
      // origin (activeTab not granted) -> offer an explicit "enable access" action instead.
      const hasAccess = await ensureContentScriptInjected(tab.id);
      const frameData = await collectFrameData(tab.id);

      if ((!frameData || !frameData.data) && !hasAccess) {
        renderAccessPrompt();
        return;
      }

      const handleInspection = async (response) => {
        let jobMeta = null;
        if (response && response.data) {
          jobMeta = response.data;
        } else {
          // Fallback extraction from tab title and domain
          const tabUrl = new URL(tab.url || "https://example.com");
          const tabHref = (tab.url || "").toLowerCase();
          const tabTitle = tab.title || "";
          const looksLikeChallenge =
            /recaptcha|\/sorry\/|\/checkpoint|\/authwall|\/challenge/.test(tabHref) ||
            /recaptcha|just a moment|attention required|unusual traffic|verify you/i.test(tabTitle);
          jobMeta = {
            title: tabTitle || "Custom Job Position",
            company: tabUrl.hostname.replace(/www\.|\.com|\.io|\.co|\.org/g, "").toUpperCase(),
            description: "",
            url: tab.url,
            atsType: "custom",
            challenge: looksLikeChallenge
          };
        }

        currentInspectedJob = jobMeta;
        // Employer requisition/job id is the strongest cross-source key. Prefer an explicit field,
        // then the posting title ("(200061049)"), then the URL.
        if (!jobMeta.requisitionId) {
          const titleMatch = String(jobMeta.title || "").match(/\(([A-Za-z0-9-]{4,})\)/);
          const urlMatch = String(jobMeta.url || "").match(
            /(?:[?&](?:jobId|job_id|gh_jid|req(?:uisition)?[_-]?id)=|\/jobs\/view\/)([A-Za-z0-9-]{3,})/i
          );
          jobMeta.requisitionId = (titleMatch && titleMatch[1]) || (urlMatch && urlMatch[1]) || "";
        }

        titleEl.innerText = jobMeta.title;
        companyEl.innerText = jobMeta.company;
        portalEl.innerText = (jobMeta.atsType || "CUSTOM").toUpperCase();
        snippetEl.innerText = jobMeta.description ? jobMeta.description.slice(0, 180) + "..." : "Posting extracted.";

        // Anti-bot / verification pages (Google reCAPTCHA interstitial, LinkedIn
        // checkpoint/authwall) must never produce a fabricated score from challenge
        // text. A title or meta blurb is not a posting either: scoring it produced a
        // 100% match from the title's seniority alone, so require real prose on every host.
        const descLen = jobMeta.description ? jobMeta.description.trim().length : 0;
        const minDescLen = jobMeta.atsType === "linkedin" ? 200 : 120;
        const tooShortToScore = descLen < minDescLen;
        if (jobMeta.challenge || tooShortToScore) {
          scoreCircle.innerText = "--";
          scoreCircle.style.borderColor = "#f59e0b";
          scoreCircle.style.color = "#f59e0b";
          scoreLabel.innerText = jobMeta.challenge ? "Verification required" : "Job not detected";
          const frames = Array.isArray(response && response.frameReport) ? response.frameReport : [];
          if (frames.length) {
            console.info("[Job Agent] frames scanned:", frames.join(" | "));
          }
          const frameHint = frames.length
            ? `<div style="margin-top:8px;font-size:11px;opacity:.7;">Frames scanned: ${escapeHtml(
                frames.join(" · ")
              )}</div>`
            : "";
          analysisBox.innerHTML = jobMeta.challenge
            ? "This tab is showing a security/verification page (reCAPTCHA) instead of the job. Complete the check (or open the job in the LinkedIn tab), then click Re-process." +
              frameHint +
              '<button class="sp-btn-secondary" id="sp-reprocess-match" style="margin-top:10px;">🔄 Re-process match analysis</button>'
            : "No readable job description was found on this page. Open the actual job posting, then click Re-process." +
              frameHint +
              '<button class="sp-btn-secondary" id="sp-reprocess-match" style="margin-top:10px;">🔄 Re-process match analysis</button>';
          document.getElementById("sp-reprocess-match")?.addEventListener("click", inspectActiveTab);
          return;
        }

        // Run Match Analysis
        const profData = await chrome.storage.local.get(["candidateProfile"]);
        const resumeSummary = profData.candidateProfile ? JSON.stringify(profData.candidateProfile) : "";

        const matchResult = await window.jobAgentRuntime.analyzeJobMatch(
          jobMeta.title,
          jobMeta.company,
          jobMeta.description,
          resumeSummary,
          jobMeta
        );
        if (matchResult.job_id) {
          currentInspectedJob.job_id = matchResult.job_id;
        }

        if (matchResult.error || matchResult.matchScore == null) {
          // No reliable score: show an explicit unavailable state, never a fabricated number.
          scoreCircle.innerText = "--";
          scoreCircle.style.borderColor = "#f59e0b";
          scoreCircle.style.color = "#f59e0b";
          scoreLabel.innerText = "Analysis unavailable";
        } else {
          scoreCircle.innerText = `${matchResult.matchScore}%`;
          if (matchResult.matchScore >= 80) {
            scoreCircle.style.borderColor = "#10b981";
            scoreCircle.style.color = "#10b981";
            scoreLabel.innerText = "High Compatibility Match";
          } else if (matchResult.matchScore >= 60) {
            scoreCircle.style.borderColor = "#6366f1";
            scoreCircle.style.color = "#6366f1";
            scoreLabel.innerText = "Moderate Compatibility";
          } else {
            scoreCircle.style.borderColor = "#f59e0b";
            scoreCircle.style.color = "#f59e0b";
            scoreLabel.innerText = "Potential Skill Gaps";
          }
        }

        // Render Telemetry & Detected Questions
        const telemetryBanner = document.getElementById("sp-telemetry-banner");
        const telemetrySummary = document.getElementById("sp-telemetry-summary");
        if (response && response.telemetry) {
          const t = response.telemetry;
          if (telemetryBanner && telemetrySummary) {
            telemetrySummary.innerText = `💡 Form Analysis: ${t.recognized_count} recognized, ${t.unrecognized_count} custom fields`;
            telemetryBanner.style.display = "block";
          }
          // Forward telemetry to runtime / backend
          window.jobAgentRuntime.sendFormTelemetry(t);

          // Render detected screener questions
          renderDetectedQuestions(t.detected_questions || [], jobMeta);
        } else if (telemetryBanner) {
          telemetryBanner.style.display = "none";
        }

        if (matchResult.error) {
          analysisBox.innerHTML =
            escapeHtml(matchResult.analysis || "").replace(/\n/g, "<br/>") +
            '<button class="sp-btn-secondary" id="sp-reprocess-match" style="margin-top:10px;">🔄 Re-process match analysis</button>';
          document.getElementById("sp-reprocess-match")?.addEventListener("click", inspectActiveTab);
        } else {
          let resultHtml = escapeHtml(matchResult.analysis || "").replace(/\n/g, "<br/>");
          
          // If score came from fast classifier, show "Explain" button for detailed LLM analysis
          if (matchResult.analysis_source === "classifier" && matchResult.job_id) {
            resultHtml += '<button class="sp-btn-secondary" id="sp-explain-analysis" style="margin-top:10px;">💡 View Detailed Analysis</button>';
          }
          
          analysisBox.innerHTML = resultHtml;
          
          if (matchResult.analysis_source === "classifier" && matchResult.job_id) {
            document.getElementById("sp-explain-analysis")?.addEventListener("click", async () => {
              analysisBox.innerHTML = "<p>Loading detailed analysis...</p>";
              try {
                const detailedResp = await fetch(
                  `${window.jobAgentRuntime.backendUrl}/api/match/${matchResult.job_id}/detailed-analysis`,
                  {
                    method: "POST",
                    headers: window.jobAgentRuntime.getAuthHeaders()
                  }
                );
                if (detailedResp.ok) {
                  const detailedData = await detailedResp.json();
                  const detailedHtml = `
                    <h4>Detailed Analysis</h4>
                    <div style="margin-top: 10px;">
                      ${escapeHtml(detailedData.analysis || "").replace(/\n/g, "<br/>")}
                    </div>
                  `;
                  analysisBox.innerHTML = detailedHtml;
                } else {
                  analysisBox.innerHTML = "<p>Error loading detailed analysis.</p>";
                }
              } catch (err) {
                console.error("Failed to load detailed analysis:", err);
                analysisBox.innerHTML = "<p>Error: Could not fetch detailed analysis.</p>";
              }
            });
          }
        }
      };

      await handleInspection(frameData);
    } catch (e) {
      titleEl.innerText = "Failed to inspect tab";
      console.error("Tab inspection error:", e);
    }
  }

  function renderDetectedQuestions(questions, jobMeta) {
    const section = document.getElementById("sp-detected-questions-section");
    const listEl = document.getElementById("sp-detected-questions-list");
    const countEl = document.getElementById("sp-detected-count");
    const draftAllBtn = document.getElementById("btn-draft-all-questions");

    if (!section || !listEl) return;

    // Strict defensive filtering for screener questions
    const cleanQuestions = (questions || []).filter((q) => {
      if (!q) return false;
      const qText = String(q.question || "").trim();
      const qId = String(q.id || q.field_id || q.field_name || q.name || "").trim();
      const combined = `${qText} ${qId}`.toLowerCase();

      // 1. Skip captcha, bot, token, honeypot, security patterns
      if (/recaptcha|captcha|turnstile|hcaptcha|cf-chl|cf_chl|challenge|csrf|_token|authenticity_token|honeypot|bot.?check|arkose|threatmetrix|perimeterx/i.test(combined)) {
        return false;
      }

      // 2. Skip raw UUIDs, hex strings, or Ashby 'type h' artifacts
      if (/^[0-9a-f-]{16,}$/i.test(qText) || /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i.test(qText) || /\btype\s+h\b/i.test(qText)) {
        return false;
      }

      // 3. Skip if question text lacks alphabetic characters or is too short
      if (qText.replace(/[^a-zA-Z]/g, "").length < 3) {
        return false;
      }

      // 4. Skip if current_value is a massive token / hash
      const curVal = String(q.current_value || "").trim();
      if (curVal.length > 50 && !curVal.includes(" ") && !curVal.includes("@") && !curVal.includes("http")) {
        return false;
      }

      // 5. Skip standard basic contact fields if they slipped through
      if (/^(first.?name|last.?name|full.?name|email|phone|mobile|resume|cv|portfolio|linkedin|github)$/i.test(qText.replace(/[^a-zA-Z0-9]/g, ""))) {
        return false;
      }

      return true;
    });

    if (cleanQuestions.length === 0) {
      section.style.display = "none";
      return;
    }

    countEl.innerText = cleanQuestions.length;
    section.style.display = "block";
    listEl.innerHTML = "";

    const questionCards = [];

    cleanQuestions.forEach((q) => {
      const card = document.createElement("div");
      card.className = "sp-detected-card";

      const qText = document.createElement("div");
      qText.className = "sp-detected-q-text";
      qText.innerText = q.question || "Application Question";

      const previewBox = document.createElement("textarea");
      previewBox.className = "sp-detected-preview-box";
      previewBox.placeholder = "Click 'Generate Pitch' to draft a grounded 3-5 line answer...";
      previewBox.value = q.current_value || "";

      const actionsDiv = document.createElement("div");
      actionsDiv.className = "sp-detected-actions";

      const genBtn = document.createElement("button");
      genBtn.className = "sp-btn-secondary";
      genBtn.innerHTML = "<span>⚡ Generate Pitch</span>";

      const fillBtn = document.createElement("button");
      fillBtn.className = "sp-btn-secondary";
      fillBtn.innerHTML = "<span>✍️ Fill Field</span>";

      const triggerGenerate = async () => {
        genBtn.innerHTML = "<span>⏳ Drafting...</span>";
        genBtn.disabled = true;
        try {
          const profData = await chrome.storage.local.get(["candidateProfile"]);
          const prof = profData.candidateProfile || {};
          
          const res = await window.jobAgentRuntime.generateGroundedPitch(
            q.question,
            jobMeta ? jobMeta.company : "",
            jobMeta ? jobMeta.title : "",
            jobMeta ? jobMeta.description : "",
            prof.resumeSummary || ""
          );

          if (res && res.answer) {
            previewBox.value = res.answer;
            if (res.is_cache_hit) {
              showToast(res.similarity ? `✓ Matched saved answer (${Math.round(res.similarity * 100)}% match)!` : "✓ Reused saved answer from memory.");
            } else {
              showToast("✓ Generated grounded 3-5 line pitch!");
            }
          } else if (res && res.error) {
            showToast(`⚠️ ${res.message || "Answer generation unavailable — no answer fabricated."}`);
          } else {
            showToast("⚠️ No answer generated. Start the backend or enable Gemini Nano.");
          }
        } catch (err) {
          console.error("Grounded pitch generation error:", err);
          showToast("Failed to generate answer. Check backend connection.");
        } finally {
          genBtn.innerHTML = "<span>⚡ Generate Pitch</span>";
          genBtn.disabled = false;
        }
      };

      genBtn.addEventListener("click", triggerGenerate);

      fillBtn.addEventListener("click", async () => {
        const val = previewBox.value.trim();
        if (!val) {
          showToast("Generate or write an answer first.");
          return;
        }
        const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
        if (tab && tab.id) {
          chrome.tabs.sendMessage(
            tab.id,
            { type: "AUTOFILL_SPECIFIC_FIELD", fieldId: q.id, value: val },
            (resp) => {
              if (resp && resp.success) {
                showToast("✓ Field filled on active tab!");
              } else {
                showToast("Filled first matching textarea.");
              }
            }
          );
        }
      });

      actionsDiv.appendChild(genBtn);
      actionsDiv.appendChild(fillBtn);

      card.appendChild(qText);
      card.appendChild(previewBox);
      card.appendChild(actionsDiv);

      listEl.appendChild(card);
      questionCards.push({ q, previewBox, triggerGenerate });
    });

    if (draftAllBtn) {
      draftAllBtn.onclick = async () => {
        draftAllBtn.innerHTML = "<span>⏳ Drafting All...</span>";
        draftAllBtn.disabled = true;
        let generatedCount = 0;
        for (const item of questionCards) {
          if (!item.previewBox.value.trim()) {
            await item.triggerGenerate();
            generatedCount++;
          }
        }
        draftAllBtn.innerHTML = "<span>⚡ Draft All</span>";
        draftAllBtn.disabled = false;
        showToast(`✓ Drafted answers for ${generatedCount} question(s)!`);
      };
    }
  }

  // Autofill Mode & Overwrite Option
  const overwriteCheckbox = document.getElementById("sp-opt-overwrite");
  const modeBadge = document.getElementById("sp-autofill-mode-badge");

  function updateAutofillModeUI(isOverwrite) {
    if (!modeBadge) return;
    if (isOverwrite) {
      modeBadge.innerText = "⚠️ Overwrite Mode";
      modeBadge.style.background = "rgba(239, 68, 68, 0.15)";
      modeBadge.style.color = "#ef4444";
    } else {
      modeBadge.innerText = "🛡️ Safe Mode";
      modeBadge.style.background = "rgba(16, 185, 129, 0.15)";
      modeBadge.style.color = "#10b981";
    }
  }

  // Load saved preference
  chrome.storage.local.get(["autofillOverwritePref"], (res) => {
    const isOverwrite = Boolean(res.autofillOverwritePref);
    if (overwriteCheckbox) {
      overwriteCheckbox.checked = isOverwrite;
    }
    updateAutofillModeUI(isOverwrite);
  });

  overwriteCheckbox?.addEventListener("change", (e) => {
    const isOverwrite = e.target.checked;
    chrome.storage.local.set({ autofillOverwritePref: isOverwrite });
    updateAutofillModeUI(isOverwrite);
  });

  document.getElementById("btn-inspect-page")?.addEventListener("click", inspectActiveTab);

  // 1-Click Auto-Fill
  document.getElementById("btn-autofill-app")?.addEventListener("click", async () => {
    const btn = document.getElementById("btn-autofill-app");
    btn.innerHTML = "<span>⏳ Filling Application Form...</span>";

    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
    if (!tab || !tab.id) return;

    // Ensure content script is active on the tab (works on Markin and all custom portals)
    await ensureContentScriptInjected(tab.id);

    // Refresh profile and QA answers from storage or backend
    let profData = await chrome.storage.local.get(["candidateProfile", "localQABank", "autofillOverwritePref"]);
    let profile = profData.candidateProfile || {};
    let qaAnswers = profData.localQABank || [];
    const overwriteExisting = Boolean(document.getElementById("sp-opt-overwrite")?.checked ?? profData.autofillOverwritePref);

    if ((!profile.fullName || !profile.email) && window.jobAgentRuntime.isConnected) {
      const syncRes = await window.jobAgentRuntime.fetchCandidateProfile();
      if (syncRes.success) {
        profile = syncRes.profile;
        qaAnswers = syncRes.qaBank;
      }
    }

    chrome.tabs.sendMessage(
      tab.id,
      { type: "EXECUTE_AUTOFILL", profile, qaAnswers, overwriteExisting },
      (response) => {
        if (response && response.data) {
          btn.innerHTML = `<span>✓ Autofilled ${response.data.filledCount} Fields</span>`;
          showToast(`✓ Autofilled ${response.data.filledCount} fields!`);
          if (response.data.telemetry) {
            window.jobAgentRuntime.sendFormTelemetry(response.data.telemetry);
            renderDetectedQuestions(response.data.detectedQuestions || [], currentInspectedJob);
          }
        } else {
          btn.innerHTML = `<span>⚡ 1-Click Auto-Fill Application</span>`;
          showToast("Autofill executed on tab.");
        }
        setTimeout(() => {
          btn.innerHTML = `<span>⚡ 1-Click Auto-Fill Application</span>`;
        }, 3000);
      }
    );
  });

  // Shortlist Job — local shortlist, or a status PATCH when the posting is a saved job.
  // The old handler posted prose to /api/chat/assistant with no auth header (a guaranteed
  // 401 from a chrome-extension:// origin) and still toasted success; it also routed a
  // status change through an LLM (finding 175).
  document.getElementById("btn-shortlist-job")?.addEventListener("click", async () => {
    if (!currentInspectedJob) {
      showToast("Inspect a job posting first.");
      return;
    }
    const job = currentInspectedJob;
    let jobId = job.jobId || job.job_id;
    try {
      if (window.jobAgentRuntime.isConnected) {
        // The posting may not be tracked yet (analysis only links existing rows). Shortlisting is
        // the explicit action that creates the row, so do that first.
        if (!jobId) {
          const resolveRes = await fetch(`${window.jobAgentRuntime.backendUrl}/api/jobs/resolve`, {
            method: "POST",
            headers: window.jobAgentRuntime.getAuthHeaders(),
            body: JSON.stringify({
              title: job.title || "",
              company: job.company || "",
              url: job.url || "",
              location: job.location || "",
              description: job.description || "",
              create: true
            })
          });
          if (resolveRes.ok) {
            const resolved = await resolveRes.json();
            jobId = resolved.job_id;
            job.job_id = jobId;
          }
        }
        if (jobId) {
          const res = await fetch(`${window.jobAgentRuntime.backendUrl}/api/jobs/${jobId}/status`, {
            method: "PATCH",
            headers: window.jobAgentRuntime.getAuthHeaders(),
            body: JSON.stringify({ status: "Shortlisted" })
          });
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          showToast(`⭐ Job #${jobId} shortlisted in your pipeline.`);
          return;
        }
      }
      const stored = await chrome.storage.local.get(["shortlistedJobs"]);
      const list = Array.isArray(stored.shortlistedJobs) ? stored.shortlistedJobs : [];
      const key = `${job.title}|${job.company}|${job.url || ""}`;
      if (!list.some((item) => `${item.title}|${item.company}|${item.url || ""}` === key)) {
        list.push({ title: job.title, company: job.company, url: job.url || "", savedAt: Date.now() });
        await chrome.storage.local.set({ shortlistedJobs: list.slice(-200) });
      }
      showToast("⭐ Saved to your local shortlist.");
    } catch (e) {
      showToast("⚠️ Could not shortlist this job.");
    }
  });

  // -------------------------------------------------------------
  // 5. Tab 2: AI Career Copilot Chat
  // -------------------------------------------------------------
  const chatHistoryEl = document.getElementById("sp-chat-history");
  const chatInputEl = document.getElementById("sp-chat-input");
  const sendBtnEl = document.getElementById("sp-chat-send-btn");
  let conversationHistory = [];

  function appendChatMessage(role, text) {
    const msgDiv = document.createElement("div");
    msgDiv.className = `sp-message sp-message-${role}`;
    
    const bubble = document.createElement("div");
    bubble.className = "sp-msg-bubble";
    bubble.innerHTML = escapeHtml(text || "").replace(/\n/g, "<br/>");

    msgDiv.appendChild(bubble);
    chatHistoryEl.appendChild(msgDiv);
    chatHistoryEl.scrollTop = chatHistoryEl.scrollHeight;

    conversationHistory.push({ role, content: text });
  }

  async function handleSendChat() {
    const text = chatInputEl.value.trim();
    if (!text) return;

    appendChatMessage("user", text);
    chatInputEl.value = "";

    // Show typing bubble
    const typingDiv = document.createElement("div");
    typingDiv.className = "sp-message sp-message-assistant";
    typingDiv.innerHTML = "<div class='sp-msg-bubble'><em>Thinking...</em></div>";
    chatHistoryEl.appendChild(typingDiv);
    chatHistoryEl.scrollTop = chatHistoryEl.scrollHeight;

    const result = await window.jobAgentRuntime.sendCopilotMessage(text, conversationHistory);
    typingDiv.remove();

    appendChatMessage("assistant", result.reply);
  }

  sendBtnEl?.addEventListener("click", handleSendChat);
  chatInputEl?.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSendChat();
    }
  });

  document.querySelectorAll(".sp-prompt-chip").forEach((chip) => {
    chip.addEventListener("click", () => {
      chatInputEl.value = chip.getAttribute("data-prompt");
      handleSendChat();
    });
  });

  // -------------------------------------------------------------
  // 6. Tab 3: Q&A Memory Bank
  // -------------------------------------------------------------
  let cachedQAList = [];

  async function loadQACache() {
    const listContainer = document.getElementById("sp-qa-list-container");
    const statsCount = document.getElementById("sp-qa-stats-count");
    if (!listContainer || !statsCount) return;
    
    let qaItems = [];

    // Fetch from backend if connected
    if (window.jobAgentRuntime.isConnected) {
      try {
        const resp = await fetch(`${window.jobAgentRuntime.backendUrl}/api/memory/qa`);
        if (resp.ok) {
          qaItems = await resp.json();
        }
      } catch (e) {}
    }

    if (qaItems.length === 0) {
      const localData = await chrome.storage.local.get(["localQABank"]);
      qaItems = localData.localQABank || [];
    }

    cachedQAList = qaItems;
    renderQAList(qaItems);
  }

  function renderQAList(items) {
    const listContainer = document.getElementById("sp-qa-list-container");
    const statsCount = document.getElementById("sp-qa-stats-count");
    if (!listContainer || !statsCount) return;

    statsCount.innerText = `${items.length} Saved`;

    if (items.length === 0) {
      listContainer.innerHTML = "<div class='sp-empty-state'>No cached questions found. They will auto-learn here.</div>";
      return;
    }

    listContainer.innerHTML = "";
    items.forEach((item) => {
      const card = document.createElement("div");
      card.className = "sp-qa-item";
      const rawQuestion = item.question_text || item.question || "";
      const rawAnswer = item.answer_text || item.answer || "";
      const qText = escapeHtml(rawQuestion);
      const aText = escapeHtml(rawAnswer);
      card.innerHTML = `
        <div class="sp-qa-item-q">${qText}</div>
        <div class="sp-qa-item-a">${aText.slice(0, 140)}...</div>
        <button class="sp-btn-secondary btn-copy-qa" style="font-size: 10px; margin-top: 6px;">📋 Copy Full Answer</button>
      `;
      card.querySelector(".btn-copy-qa").addEventListener("click", () => {
        navigator.clipboard.writeText(rawAnswer);
        showToast("✓ Copied to clipboard!");
      });
      listContainer.appendChild(card);
    });
  }

  // Live search for Q&A memory
  document.getElementById("sp-qa-search-input")?.addEventListener("input", (e) => {
    const query = e.target.value.toLowerCase().trim();
    if (!query) {
      renderQAList(cachedQAList);
      return;
    }
    const filtered = cachedQAList.filter((item) => {
      const q = (item.question_text || item.question || "").toLowerCase();
      const a = (item.answer_text || item.answer || "").toLowerCase();
      return q.includes(query) || a.includes(query);
    });
    renderQAList(filtered);
  });

  loadQACache();

  // Inspect tab automatically on open
  inspectActiveTab();
});
