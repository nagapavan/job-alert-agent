/**
 * Hybrid Runtime Adapter (Mode A: FastAPI vs Mode B: Gemini Nano Standalone)
 * Provides a unified API interface for the Side Panel and Extension UI.
 */

// The Chrome Prompt API requires declaring supported modalities/languages for BOTH
// availability() and create() — passing the same options to each is mandatory.
const NANO_SESSION_OPTIONS = {
  expectedInputs: [{ type: "text", languages: ["en"] }],
  expectedOutputs: [{ type: "text", languages: ["en"] }]
};

// `LanguageModel.availability()` can stall indefinitely when Chrome's on-device model broker is
// unhealthy (or while the device is being assessed). The UI must never hang on it, so every probe
// is raced against this deadline.
const NANO_PROBE_TIMEOUT_MS = 10000;
const NANO_PROBE_TIMEOUT = "__nano_probe_timeout__";

// Resolves with the promise's value, or with `fallback` when the deadline is hit. Rejections are
// propagated so callers can report a real error (rather than masking it as a timeout).
function withTimeout(promise, ms, fallback) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(fallback);
    }, ms);
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      }
    );
  });
}

// Maps the current Prompt API enum ("available"|"downloadable"|"downloading"|"unavailable")
// plus the legacy enum ("readily"|"after-download"|"downloading"|"no") onto one vocabulary.
function normalizeNanoAvailability(value) {
  switch (value) {
    case "available":
    case "readily":
      return "available";
    case "downloadable":
    case "after-download":
      return "downloadable";
    case "downloading":
      return "downloading";
    default:
      return "unavailable";
  }
}

class JobAgentRuntimeAdapter {
  constructor() {
    this.backendUrl = DEFAULT_BACKEND_URL;
    this.apiKey = "";
    this.mode = "connected"; // "connected" or "standalone"
    this.isConnected = false;
    this.geminiNanoSession = null;
    this.nanoState = "unknown"; // available | downloadable | downloading | unavailable | unsupported | timeout | unknown
    this.nanoReady = Promise.resolve(); // settles once the initial on-device probe finishes
    this._initInFlight = null; // in-flight init(), awaited by cold-start analysis calls
    this._nanoListeners = [];
    this._modeListeners = [];
  }

  // Subscribe to execution-mode changes (user switch or automatic correction on load).
  onModeChange(callback) {
    if (typeof callback !== "function") return () => {};
    this._modeListeners.push(callback);
    return () => {
      this._modeListeners = this._modeListeners.filter((cb) => cb !== callback);
    };
  }

  _notifyModeChange() {
    for (const cb of this._modeListeners) {
      try {
        cb(this.mode);
      } catch (e) {
        console.warn("Mode listener failed:", e);
      }
    }
  }

  // A reachable backend serves every request when on-device AI cannot: selecting standalone mode
  // must never disable a working API.
  _backendUsable() {
    return this.isConnected && (this.mode === "connected" || !this.geminiNanoSession);
  }

  // Subscribe to `nanoState` changes (fires as the background probe progresses).
  onNanoStateChange(callback) {
    if (typeof callback !== "function") return () => {};
    this._nanoListeners.push(callback);
    return () => {
      this._nanoListeners = this._nanoListeners.filter((cb) => cb !== callback);
    };
  }

  _setNanoState(state) {
    this.nanoState = state;
    for (const cb of this._nanoListeners) {
      try {
        cb(state);
      } catch (e) {
        // A listener must never interrupt a state transition.
      }
    }
  }

  getAuthHeaders(customHeaders = {}) {
    const headers = {
      "Content-Type": "application/json",
      ...customHeaders
    };
    if (this.apiKey && this.apiKey.trim()) {
      headers["X-API-Key"] = this.apiKey.trim();
    }
    return headers;
  }

  async init() {
    this._initInFlight = this._runInit();
    return this._initInFlight;
  }

  async _runInit() {
    const data = await chrome.storage.local.get(["backendUrl", "apiKey", "mode"]);
    if (data.backendUrl) this.backendUrl = data.backendUrl;
    if (data.apiKey) this.apiKey = data.apiKey;
    if (data.mode) this.mode = data.mode;

    // Check backend health
    await this.checkBackendStatus();

    // Probe on-device AI WITHOUT blocking init(): availability() can stall on a stuck model
    // broker, and that must never freeze the status badge (it previously left the panel stuck on
    // "Checking…"). State changes are broadcast via onNanoStateChange; `nanoReady` is kept so
    // callers that need the session can await the bounded probe.
    this.nanoReady = this.initGeminiNano().then(() => {
      // A persisted on-device mode is only valid while a session actually exists. Leaving it
      // selected with no session dead-ends every analysis while a healthy backend sits unused.
      if (this.mode === "standalone" && !this.geminiNanoSession) {
        this.mode = "connected";
        chrome.storage.local.set({ mode: this.mode });
        this._notifyModeChange();
      }
      return this.nanoState;
    });
    return this.isConnected;
  }

  async checkBackendStatus() {
    try {
      const resp = await fetch(`${this.backendUrl}/api/health`, {
        method: "GET",
        headers: this.getAuthHeaders()
      });
      if (resp.ok) {
        const data = await resp.json();
        this.isConnected = data.status === "ok";
      } else {
        this.isConnected = false;
      }
    } catch (e) {
      this.isConnected = false;
    }
    return this.isConnected;
  }

  async initGeminiNano() {
    try {
      // Chrome's built-in Prompt API is exposed as a global `LanguageModel`. The old
      // `window.ai.languageModel` namespace (with `.capabilities()` / `"readily"`) was removed
      // from Chrome, so probing it silently disabled on-device AI entirely.
      const LM = typeof globalThis !== "undefined" ? globalThis.LanguageModel : null;
      if (!LM) {
        this._setNanoState("unsupported");
        console.log("Chrome built-in Prompt API (LanguageModel) is not available in this Chrome build.");
        return this.nanoState;
      }
      const availability = await withTimeout(
        LM.availability(NANO_SESSION_OPTIONS),
        NANO_PROBE_TIMEOUT_MS,
        NANO_PROBE_TIMEOUT
      );
      if (availability === NANO_PROBE_TIMEOUT) {
        this._setNanoState("timeout");
        console.warn("LanguageModel.availability() did not respond in time; skipping on-device AI.");
        return this.nanoState;
      }
      this._setNanoState(normalizeNanoAvailability(availability));
      if (this.nanoState === "available") {
        const session = await withTimeout(LM.create(NANO_SESSION_OPTIONS), NANO_PROBE_TIMEOUT_MS, null);
        if (session) {
          this.geminiNanoSession = session;
        } else {
          this._setNanoState("timeout");
          console.warn("LanguageModel.create() did not respond in time; on-device AI is unavailable.");
        }
      }
    } catch (e) {
      this._setNanoState("unavailable");
      console.log("Gemini Nano availability check failed:", e && e.message);
    }
    return this.nanoState;
  }

  // Creates the on-device session, downloading the model if needed. MUST be invoked from a user
  // gesture: Chrome only lets a page call create() for a not-yet-downloaded model while the user
  // has actively interacted (sticky activation).
  async ensureNanoSession(onProgress) {
    if (this.geminiNanoSession) return true;
    const LM = typeof globalThis !== "undefined" ? globalThis.LanguageModel : null;
    if (!LM) {
      this._setNanoState("unsupported");
      return false;
    }
    try {
      const availability = await withTimeout(
        LM.availability(NANO_SESSION_OPTIONS),
        NANO_PROBE_TIMEOUT_MS,
        NANO_PROBE_TIMEOUT
      );
      if (availability === NANO_PROBE_TIMEOUT) {
        this._setNanoState("timeout");
        return false;
      }
      this._setNanoState(normalizeNanoAvailability(availability));
      if (this.nanoState === "unavailable") return false;
      // No deadline here: the initial model download legitimately takes minutes.
      this.geminiNanoSession = await LM.create({
        ...NANO_SESSION_OPTIONS,
        monitor(m) {
          m.addEventListener("downloadprogress", (e) => {
            if (typeof onProgress === "function") {
              onProgress(Math.round((e.loaded || 0) * 100));
            }
          });
        }
      });
      this._setNanoState("available");
      return !!this.geminiNanoSession;
    } catch (e) {
      console.warn("Enabling on-device Gemini Nano failed:", e && e.message);
      this._setNanoState("unavailable");
      return false;
    }
  }

  async setMode(mode) {
    this.mode = mode;
    await chrome.storage.local.set({ mode });
    this._notifyModeChange();
  }

  async setApiKey(apiKey) {
    this.apiKey = apiKey || "";
    await chrome.storage.local.set({ apiKey: this.apiKey });
    await this.checkBackendStatus();
  }

  async setBackendUrl(url) {
    this.backendUrl = url;
    await chrome.storage.local.set({ backendUrl: url });
    await this.checkBackendStatus();
  }

  // -------------------------------------------------------------
  // Profile & Q&A Memory Synchronization
  // -------------------------------------------------------------
  async fetchCandidateProfile() {
    if (this._backendUsable()) {
      try {
        const resp = await fetch(`${this.backendUrl}/api/candidate/profile`, {
          method: "GET",
          headers: this.getAuthHeaders()
        });
        if (resp.ok) {
          const prof = await resp.json();
          // Fetch QA Memory Bank
          let qaBank = [];
          try {
            const qaResp = await fetch(`${this.backendUrl}/api/memory/qa`, {
              method: "GET",
              headers: this.getAuthHeaders()
            });
            if (qaResp.ok) {
              const rawQa = await qaResp.json();
              qaBank = rawQa.map((q) => ({
                question: q.question_text,
                answer: q.answer_text,
                category: q.category || "general"
              }));
            }
          } catch (qaErr) {
            console.debug("Could not fetch QA memory:", qaErr);
          }

          await chrome.storage.local.set({ candidateProfile: prof, localQABank: qaBank });
          return { success: true, profile: prof, qaBank };
        }
      } catch (e) {
        console.warn("Failed to fetch candidate profile from backend:", e);
      }
    }
    const data = await chrome.storage.local.get(["candidateProfile", "localQABank"]);
    return { success: false, profile: data.candidateProfile || {}, qaBank: data.localQABank || [] };
  }

  // -------------------------------------------------------------
  // 1. Job Match Analysis
  // -------------------------------------------------------------
  async analyzeJobMatch(jobTitle, company, jobDescription, resumeText, jobMeta = {}) {
    let backendError = null;
    const location = String(jobMeta.location || "").trim();
    const pageUrl = String(jobMeta.url || "").trim();
    const requisitionId = String(jobMeta.requisitionId || "").trim();
    let resolvedJobId = jobMeta.jobId || null;
    // Standalone mode is only meaningful once the on-device probe has settled: on a cold panel
    // "not probed yet" used to be indistinguishable from "unavailable" and failed without trying.
    if (!this.geminiNanoSession) {
      try {
        if (this._initInFlight) await this._initInFlight;
        await this.nanoReady;
      } catch (e) {
        console.warn("On-device AI probe failed:", e);
      }
    }
    // A reachable backend wins over a missing on-device session: an unavailable Nano must never
    // dead-end an analysis the API can serve.
    const useBackend = this._backendUsable();
    // Mode A: Connected FastAPI — structured JSON match analysis (single source of truth)
    if (useBackend) {
      try {
        // Only forward genuine resume text; ignore a JSON candidate-profile blob so the
        // backend uses its authoritative active resume instead.
        const rawResume = typeof resumeText === "string" ? resumeText.trim() : "";
        const looksLikeResume = rawResume.length > 200 && !rawResume.startsWith("{");

        // Link the live posting to its tracked row first. Inspection never creates a row;
        // the explicit Shortlist action does that.
        if (!resolvedJobId && (pageUrl || requisitionId)) {
          try {
            const resolveResp = await fetch(`${this.backendUrl}/api/jobs/resolve`, {
              method: "POST",
              headers: this.getAuthHeaders(),
              body: JSON.stringify({
                title: String(jobTitle || "").slice(0, 500),
                company: String(company || "").slice(0, 255),
                url: pageUrl.slice(0, 512),
                requisition_id: requisitionId.slice(0, 64),
                location: location.slice(0, 255),
                description: String(jobDescription || "").slice(0, 15000),
                create: false,
              }),
            });
            if (resolveResp.ok) {
              const resolved = await resolveResp.json();
              resolvedJobId = resolved.job_id || null;
            }
          } catch (e) {
            console.warn("Job resolve failed; analysis stays unlinked:", e);
          }
        }

        const resp = await fetch(`${this.backendUrl}/api/match/analyze`, {
          method: "POST",
          headers: this.getAuthHeaders(),
          body: JSON.stringify({
            job_title: String(jobTitle || "").slice(0, 500),
            company: String(company || "").slice(0, 255),
            job_description: String(jobDescription || "").slice(0, 15000),
            location: location.slice(0, 255),
            resume_text: looksLikeResume ? rawResume.slice(0, 50000) : null,
            job_id: resolvedJobId || null,
            url: pageUrl.slice(0, 512),
            requisition_id: requisitionId.slice(0, 64),
            persist: true,
          })
        });
        if (resp.ok) {
          const res = await resp.json();
          if (res.insufficient_evidence || res.analysis_source === "insufficient") {
            // A thin extraction is not an error and must not fall through to the on-device
            // model, which would invent a score from the same short text.
            return {
              matchScore: null,
              analysis: res.feedback || "Not enough requirements could be extracted from this posting to score it.",
              analysis_source: "insufficient",
              job_id: res.job_id || resolvedJobId || null,
              error: "insufficient_evidence",
              mode: "connected"
            };
          }
          if (res.match_score == null || res.analysis_source === "error") {
            backendError = res.error || "The backend could not produce a score for this posting.";
            console.warn("Backend could not produce a match score:", backendError);
          } else {
            const score = this._normalizeScore(res.match_score);
            return {
              matchScore: score,
              analysis: this._formatMatchAnalysis(score, res),
              analysis_source: res.analysis_source || "llm",
              job_id: res.job_id || resolvedJobId || null,
              mode: "connected"
            };
          }
        } else if (resp.status === 401) {
          backendError = "Backend rejected the request (401). Add the API key from .api_key in the extension settings, then re-process.";
          console.warn("Backend match analysis rejected the API key (401).");
        } else {
          backendError = `Backend returned HTTP ${resp.status}.`;
          console.warn(`Backend match analysis returned ${resp.status}; trying on-device.`);
        }
      } catch (e) {
        backendError = e && e.message ? e.message : "Could not reach the backend.";
        console.warn("Backend match analysis failed, trying on-device:", e);
      }
    }

    // Mode B: On-Device Gemini Nano — request structured JSON so score and narrative agree
    if (this.geminiNanoSession) {
      try {
        const prompt = `You are an ATS resume match evaluator. Compare the candidate resume against the job and return ONLY minified JSON with this exact shape: {"match_score": <integer 0-100>, "strengths": ["...", "..."], "gaps": ["...", "..."], "feedback": "one sentence recommendation"}. Do not include markdown fences or any text outside the JSON. Job title: "${jobTitle}" at ${company}. Job description: ${jobDescription.slice(0, 800)}. Candidate resume: ${resumeText.slice(0, 500)}`;
        const result = await this.geminiNanoSession.prompt(prompt);
        const parsed = this._parseNanoMatchResult(result);
        if (parsed) {
          const score = this._normalizeScore(parsed.match_score);
          return {
            matchScore: score,
            analysis: this._formatMatchAnalysis(score, parsed),
            mode: "standalone_nano"
          };
        }
        // Could not parse JSON — reuse the percentage the model itself stated (still genuine).
        const pctMatch = String(result).match(/(\d{1,3})\s*%/);
        if (pctMatch) {
          const score = this._normalizeScore(pctMatch[1]);
          return { matchScore: score, analysis: String(result), mode: "standalone_nano" };
        }
        console.warn("Gemini Nano match response could not be parsed.");
      } catch (e) {
        console.warn("Gemini Nano prompt failed:", e);
      }
    }

    // Never fabricate a score. Surface an explicit, retryable failure that names the cause.
    const reason =
      backendError ||
      (this.isConnected
        ? "The backend is connected but could not score this posting, and on-device AI is not available. Re-process, or enable on-device AI in Settings."
        : "The backend is unreachable and on-device AI is not available. Start the backend or enable on-device AI, then re-process.");
    return this._matchUnavailableResult(reason);
  }

  _matchUnavailableResult(message) {
    return {
      matchScore: null,
      error: true,
      analysis: `Match analysis unavailable\n\n${message || "The analysis could not be completed."}\n\nNo score is shown because a reliable result could not be produced.`,
      mode: "error"
    };
  }

  _normalizeScore(value) {
    const n = Math.round(Number(value));
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(100, n));
  }

  _parseNanoMatchResult(text) {
    const raw = String(text || "").trim().replace(/^```(?:json)?/i, "").replace(/```$/, "").trim();
    const start = raw.indexOf("{");
    const end = raw.lastIndexOf("}");
    if (start === -1 || end === -1 || end <= start) return null;
    try {
      const obj = JSON.parse(raw.slice(start, end + 1));
      if (obj && obj.match_score != null) return obj;
    } catch (e) {
      // fall through to null
    }
    return null;
  }

  _formatMatchAnalysis(score, data) {
    const strengths = (data.strengths || []).map(s => String(s).trim()).filter(Boolean).slice(0, 6);
    const gaps = (data.gaps || []).map(g => String(g).trim()).filter(Boolean).slice(0, 6);
    const partials = (data.partials || []).map(p => String(p).trim()).filter(Boolean).slice(0, 6);
    const feedback = String(data.feedback || data.summary || "").trim();
    const band = String(data.band || "").trim();
    const rec = String(data.apply_recommendation || "").trim();
    const missingMust = (data.requirements || [])
      .filter(r => r && r.category === "must_have" && r.status === "missing")
      .map(r => String(r.text || "").trim())
      .filter(Boolean);
    // The side panel escapes HTML and converts newlines, so emit plain text (no markdown syntax).
    const lines = [];
    if (rec) {
      const label = rec === "apply" ? "✅ Apply"
        : rec === "apply_with_caution" ? "⚠️ Apply with caution"
        : rec === "skip" ? "⛔ Skip"
        : "Unverified";
      // "(Good match)" next to "Skip" read as a contradiction: the band describes fit, the
      // label describes the decision, and a preference veto is what turned one into the other.
      lines.push(`Recommendation: ${label}${band ? ` (fit band: ${band})` : ""}`);
      lines.push("");
    }
    if (data.eligible === false && data.ineligibility_reason) {
      const codes = {
        work_mode: "work mode",
        location: "location",
        title: "title",
        skip_topic: "skip topic"
      };
      const reasons = {
        work_mode: "the posting's work mode does not match your preference",
        location: "the location is outside your target locations",
        title: "the title is outside your target titles",
        skip_topic: "the posting mentions a topic you chose to skip"
      };
      const code = String(data.ineligibility_reason).trim();
      const detail = String(data.ineligibility_detail || "").trim();
      // Prefer the backend's concrete explanation: "work mode" alone does not say whether the
      // posting is on-site, hybrid, or silent — i.e. nothing the reader can act on.
      lines.push(
        detail
          ? `⛔ Not eligible — ${codes[code] || code.replace(/_/g, " ")}: ${detail}`
          : `⛔ Not eligible: ${reasons[code] || code.replace(/_/g, " ")}`
      );
      lines.push("");
    }
    lines.push(`Match Alignment: ${score == null ? "Not scored" : `${score}%`}`, "");
    lines.push("Key Strengths Detected:");
    lines.push(strengths.length ? strengths.map(s => `• ${s}`).join("\n") : "• No direct strengths detected.");
    lines.push("");
    lines.push("Missing Keywords / Gaps:");
    if (gaps.length) {
      lines.push(gaps.map(g => `• ${g}`).join("\n"));
    } else if (partials.length) {
      // "None detected" reads as "no gaps at all" even when most must-haves are only partially
      // covered; point at the list that explains the missing coverage instead.
      lines.push("• Nothing fully missing — see Partial Coverage below.");
    } else {
      lines.push("• None detected.");
    }
    if (partials.length) {
      const partialLabel = `${partials.length} must-have${partials.length === 1 ? "" : "s"} met partially`;
      lines.push("");
      lines.push(`Partial Coverage (${partialLabel} — you have some evidence, not full):`);
      lines.push(partials.map(p => `• ${p}`).join("\n"));
    }
    if (missingMust.length) {
      lines.push("");
      lines.push("Missing Must-Haves:");
      lines.push(missingMust.slice(0, 3).map(m => `• ${m}`).join("\n"));
    }
    if (data.over_qualified) {
      lines.push("");
      lines.push("Note: you appear over-qualified for this role (advisory — your call whether to apply).");
    }
    if (feedback) {
      lines.push("");
      lines.push("Summary:");
      lines.push(feedback);
    }
    return lines.join("\n");
  }

  async generateGroundedPitch(question, company, jobTitle, jobDescription = "", resumeText = "") {
    // Load local state first — bank and prof are needed for fallback paths
    const localData = await chrome.storage.local.get(["localQABank", "candidateProfile"]);
    const bank = localData.localQABank || [];
    const prof = localData.candidateProfile || {};

    // Sanitize company name — reject generic ATS placeholders as target company
    const isGenericCompany = !company || /^(job boards?|boards?|greenhouse|lever|ashby|workday|target company|company|careers|apply)$/i.test(company.trim());
    const targetCompany = isGenericCompany ? "" : company.trim();

    // Mode A: Connected FastAPI backend (grounded anti-slop with LLM-Judge)
    if (this._backendUsable()) {
      try {
        const resp = await fetch(`${this.backendUrl}/api/qa/grounded-pitch`, {
          method: "POST",
          headers: this.getAuthHeaders(),
          body: JSON.stringify({
            question_text: question,
            company_name: targetCompany,
            job_title: jobTitle,
            job_description: jobDescription,
            auto_cache: true,
            threshold: 0.85
          })
        });
        if (resp.ok) {
          const result = await resp.json();

          // Sanity-check: if the answer incorrectly names a company other than the target,
          // log a warning but still return (LLM-Judge should have corrected it already)
          if (result.answer && targetCompany) {
            const knownPhantomCompanies = ["splunk", "cisco", "google", "meta", "amazon", "microsoft"];
            const answerLower = result.answer.toLowerCase();
            const targetLower = targetCompany.toLowerCase();
            for (const phantom of knownPhantomCompanies) {
              if (phantom !== targetLower && answerLower.includes(phantom)) {
                console.warn(`[GroundedPitch] Possible hallucinated company "${phantom}" in answer for target "${targetCompany}". LLM-Judge may not have corrected it.`);
              }
            }
          }

          return result;
        } else {
          const errText = await resp.text().catch(() => "");
          console.warn(`[GroundedPitch] Backend returned ${resp.status}: ${errText.slice(0, 200)}`);
        }
      } catch (e) {
        console.warn("[GroundedPitch] Connected backend call failed, falling back to standalone:", e);
      }
    }

    // Mode B: Local QA bank match (only returns answers the user previously saved)
    for (const item of bank) {
      const qSlice = question.toLowerCase().slice(0, 15);
      const iSlice = (item.question || "").toLowerCase().slice(0, 15);
      if (iSlice && (item.question.toLowerCase().includes(qSlice) || question.toLowerCase().includes(iSlice))) {
        // Replace any [Company] placeholder with target company
        const ans = (item.answer || "").replace(/\[Company\]/g, targetCompany || "your company");
        if (ans.trim()) {
          return {
            is_cache_hit: true,
            answer: ans,
            matched_question: item.question,
            similarity: 0.0,
            tokens_saved: 0
          };
        }
      }
    }

    // Mode C: On-Device Gemini Nano — a real model invocation
    if (this.geminiNanoSession) {
      try {
        const displayCompany = targetCompany || "your team";
        const candidateBg = resumeText || prof.resumeSummary || "Senior software engineer with backend and distributed systems experience";
        const antiSlopPrompt = `Draft a crisp, authentic, strictly 3 to 4 sentence application pitch for the ${jobTitle || "Engineer"} role at ${displayCompany}. Question: "${question}". Candidate background: ${candidateBg}. Rules: No generic praise, no conversational fluff (never use "thrilled", "passionate", "fast-paced world"). State 1 concrete observation on ${displayCompany}, 1-2 quantified past engineering achievements, and direct fit.`;
        const freshAnswer = await this.geminiNanoSession.prompt(antiSlopPrompt);
        if (freshAnswer && freshAnswer.trim()) {
          const answer = freshAnswer.trim();
          bank.push({
            question: question,
            answer: answer,
            category: "screener_pitch",
            created_at: new Date().toISOString()
          });
          await chrome.storage.local.set({ localQABank: bank });
          return {
            is_cache_hit: false,
            answer: answer,
            matched_question: question,
            similarity: 0.0,
            tokens_saved: 0
          };
        }
      } catch (e) {
        console.warn("[GroundedPitch] Gemini Nano pitch error:", e);
      }
    }

    // No backend, no Gemini Nano, and no saved answer — surface an explicit error instead of
    // fabricating a pitch (the side panel shows this to the user and offers a retry).
    return this._pitchUnavailableResult();
  }

  _pitchUnavailableResult() {
    return {
      is_cache_hit: false,
      answer: "",
      error: true,
      matched_question: "",
      similarity: 0.0,
      tokens_saved: 0,
      message: "Answer generation is unavailable. Start the local backend or enable Chrome Gemini Nano, then try again. No answer was fabricated."
    };
  }

  async resolveOrGenerateEssay(question, company, jobTitle, resumeText) {
    return this.generateGroundedPitch(question, company, jobTitle, "", resumeText);
  }

  async sendFormTelemetry(telemetryData) {
    if (!telemetryData || !telemetryData.fields) return;

    // Send to backend if connected
    if (this._backendUsable()) {
      try {
        await fetch(`${this.backendUrl}/api/forms/telemetry`, {
          method: "POST",
          headers: this.getAuthHeaders(),
          body: JSON.stringify(telemetryData)
        });
      } catch (e) {
        console.debug("Telemetry forwarding to backend failed:", e);
      }
    }

    // Also update local custom field catalog
    try {
      const stored = await chrome.storage.local.get(["customFieldsCatalog"]);
      const catalog = stored.customFieldsCatalog || {};
      const domain = telemetryData.domain || "unknown";
      if (!catalog[domain]) catalog[domain] = [];
      
      const newFields = telemetryData.fields.filter(f => !f.is_recognized);
      for (const nf of newFields) {
        if (!catalog[domain].some(existing => existing.field_id === nf.field_id)) {
          catalog[domain].push(nf);
        }
      }
      await chrome.storage.local.set({ customFieldsCatalog: catalog });
    } catch (e) {}
  }

  // -------------------------------------------------------------
  // 3. AI Career Copilot Chat
  // -------------------------------------------------------------
  async sendCopilotMessage(message, history = []) {
    if (this._backendUsable()) {
      try {
        const resp = await fetch(`${this.backendUrl}/api/chat/assistant`, {
          method: "POST",
          headers: this.getAuthHeaders(),
          body: JSON.stringify({
            message: message,
            history: history
          })
        });
        if (resp.ok) {
          const data = await resp.json();
          return {
            reply: data.reply,
            actions: data.actions_taken || [],
            jobs: data.embedded_jobs || []
          };
        }
      } catch (e) {
        console.warn("Connected copilot chat failed:", e);
      }
    }

    // Mode B: Standalone Copilot
    if (this.geminiNanoSession) {
      try {
        const prompt = `You are a Career Copilot and Job Application Strategist. Answer this candidate question concisely and helpfully:\n${message}`;
        const reply = await this.geminiNanoSession.prompt(prompt);
        return { reply, actions: [], jobs: [] };
      } catch (e) {
        console.warn("Nano copilot failed:", e);
      }
    }

    return {
      reply: `I am currently operating in **Standalone Offline Mode**. To unlock the full AI Copilot with multi-turn STAR interview coaching, dynamic model routing, and automatic database tracking, start your backend server (\`uvicorn backend.main:app\`) or ensure Chrome Gemini Nano is enabled.`,
      actions: [],
      jobs: []
    };
  }
}

// Export singleton instance
window.jobAgentRuntime = new JobAgentRuntimeAdapter();
