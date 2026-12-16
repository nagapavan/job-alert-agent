// -------------------------------------------------------------
// Job Alert Agent - Single Page Application Engine
// -------------------------------------------------------------

const API_BASE = window.location.origin;

// Application Tracker stage filter: one multi-select chip per canonical status. The list mirrors
// backend JOB_STATUSES (backend/main.py); a new status only needs to be added here.
const TRACKER_STATUSES = [
    "To Apply", "Shortlisted", "Applied", "Screening", "Interview Scheduling", "Interview",
    "Offered", "Rejected", "Closed", "Withdrawn", "Not Interested"
];
const TRACKER_DEFAULT_STATUSES = ["Applied", "Screening", "Interview Scheduling", "Interview"];
const TRACKER_STATUS_ALIASES = {
    "Saved": "Shortlisted",
    "Ignored": "Not Interested",
    "Interviewing": "Interview",
    "Expired": "Closed",
    "Filled": "Closed",
};
const TRACKER_STATUSES_STORAGE_KEY = "job_agent_tracker_statuses";
const DOCK_PIN_KEY = "job_agent_dock_pinned";

function normalizeTrackerStatus(status) {
    const value = (status || "To Apply").trim();
    return TRACKER_STATUS_ALIASES[value] || value;
}

function loadTrackerStatuses() {
    try {
        const raw = JSON.parse(localStorage.getItem(TRACKER_STATUSES_STORAGE_KEY) || "null");
        if (Array.isArray(raw) && raw.length) return raw.map(normalizeTrackerStatus);
    } catch (e) {
        // Corrupt value: fall back to the default selection.
    }
    return [...TRACKER_DEFAULT_STATUSES];
}

let state = {
    activeSection: "dashboard",
    dockPinned: loadDockPinned(),
    companies: [],
    catalog: [],
    jobs: [],
    selectedJobIds: new Set(),
    rescoreAttempted: new Set(), // job ids already lazy re-scored this session (never loop)
    rescoreErrors: new Map(), // job id -> last re-score failure message, shown in the modal
    resume: null,
    resumes: [],
    activeJobModal: null,
    activeLLM: null,
    feedTab: "all",
    sourceFilter: "all", // 'all', 'linkedin', 'direct', 'email'
    reviewBatchId: null, // when set, feed is scoped to that sync batch ("view N new")
    lastSync: null, // latest LinkedIn sync summary from /api/linkedin/last-sync
    trackerStatuses: loadTrackerStatuses(), // selected tracker stage chips
    companyFilter: "all", // 'all', 'direct', 'network'
    companySearchQuery: "",
    companyLayout: localStorage.getItem("job_agent_company_layout") || "grid", // 'grid', 'list'
    targetRoles: JSON.parse(localStorage.getItem("job_agent_target_roles") || '["Software Engineer", "Backend", "Full Stack"]'),
    targetCities: JSON.parse(localStorage.getItem("job_agent_target_cities") || '["Bengaluru", "Hyderabad"]'),
    targetCountry: localStorage.getItem("job_agent_target_country") || "India",
    targetWorkMode: localStorage.getItem("job_agent_target_workmode") || "all",
    userTimezone: localStorage.getItem("job_agent_timezone") || (Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC"),
    criteriaFilterActive: localStorage.getItem("job_agent_criteria_filter_active") !== "false",
    trackerDraggingId: null,
    trackerDragEndedAt: 0,
    trackerVisibleColumns: loadTrackerColumns(),
    trackerJobs: null,
    trackerCounts: null,
    trackerCountsError: false
};

// Inline-SVG icon markup. The sprite lives in index.html so glyphs never depend on device emoji fonts.
function svgIcon(name, cls = "icon") {
    return `<svg class="${cls}" aria-hidden="true"><use href="#i-${name}"></use></svg>`;
}

function toggleFeedFilters() {
    const panel = document.getElementById("feed-filter-panel");
    const btn = document.getElementById("btn-feed-filters");
    if (!panel) return;
    const open = panel.classList.toggle("hidden") === false;
    if (btn) btn.setAttribute("aria-expanded", String(open));
}

function switchResumeTab(name) {
    const target = name === "memory" ? "memory" : "resume";
    document.querySelectorAll("#resume-section [data-resume-tab]").forEach(btn => {
        btn.classList.toggle("active", btn.getAttribute("data-resume-tab") === target);
    });
    const resumePanel = document.getElementById("resume-tab-resume");
    const memoryPanel = document.getElementById("resume-tab-memory");
    if (resumePanel) resumePanel.classList.toggle("hidden", target !== "resume");
    if (memoryPanel) memoryPanel.classList.toggle("hidden", target !== "memory");
    try {
        localStorage.setItem("job_agent_resume_tab", target);
    } catch (e) {
        // Session-only when storage is unavailable.
    }
}

function markSettingsDirty() {
    const hint = document.getElementById("settings-dirty-hint");
    if (hint) hint.classList.remove("hidden");
}

function clearSettingsDirty() {
    const hint = document.getElementById("settings-dirty-hint");
    if (hint) hint.classList.add("hidden");
}

let configuredGoogleQueries = [];

document.addEventListener("DOMContentLoaded", () => {
    initNavigation();
    initEventListeners();
    initModal();
    initCardActivation();
    initTargetPreferences();
    initConsentGate();
    loadPreferencesFromServer();
    // Channel health is dashboard-visible (degraded banner + engine badge), not settings-only.
    loadGmailSection();
    // Email review queue (anti-fatigue staged applications) surfaces in the banner slot.
    loadEmailReviewQueue();
    fetchInitialData();
});

// -------------------------------------------------------------
// Navigation & Section Toggling
// -------------------------------------------------------------
const NAV_TITLES = {
    dashboard: { title: "Job Feed", sub: "Discovery and triage — save, dismiss, or apply. Stages are managed in the Tracker." },
    tracker: { title: "Application Tracker", sub: "The single source of truth for every application stage." },
    companies: { title: "Target Companies & Portals", sub: "Configure and manage organizations monitored for opportunities." },
    resume: { title: "Applicant Resume & Profile", sub: "Encrypted profile storage and AI ATS extraction breakdown." },
    tasks: { title: "Background Tasks, Queue & Scheduled Automations", sub: "Track asynchronous discovery scans, LLM queue depth, and hands-free cron schedules." },
    settings: { title: "Settings", sub: "Discovery preferences, opt-in features, BYOK cloud models, and Gmail API." }
};
const NAV_SECTIONS = new Set(Object.keys(NAV_TITLES));

// Hash router: "#/tracker" survives a refresh and Back/Forward, so the app no longer
// drops the operator back on the job feed every reload.
function sectionFromHash() {
    const raw = (window.location.hash || "").replace(/^#\/?/, "").trim().toLowerCase();
    return NAV_SECTIONS.has(raw) ? raw : null;
}

function activateSection(name, { updateHash = true } = {}) {
    const target = NAV_SECTIONS.has(name) ? name : "dashboard";

    document.querySelectorAll(".nav-item").forEach(item => {
        item.classList.toggle("active", item.getAttribute("data-section") === target);
    });
    document.querySelectorAll(".content-section").forEach(sec => {
        sec.classList.toggle("hidden", sec.id !== `${target}-section`);
    });

    const meta = NAV_TITLES[target];
    if (meta) {
        document.getElementById("page-title").innerText = meta.title;
        document.getElementById("page-subtitle").innerText = meta.sub;
    }

    // The dossier dock only belongs beside a job list.
    state.activeSection = target;
    if (!DOCK_SECTIONS.has(target) && state.activeJobModal) closeJobDetails();
    updateDockMode();

    if (target === "tracker") {
        refreshTrackerIfVisible();
    } else if (target === "companies") {
        fetchCompanyCatalog();
        fetchCompanies();
    } else if (target === "resume") {
        switchResumeTab(localStorage.getItem("job_agent_resume_tab") || "resume");
    } else if (target === "tasks") {
        fetchTasksStatus(true);
    } else if (target === "settings") {
        populateSettingsPanel();
    }

    if (updateHash && sectionFromHash() !== target) {
        window.location.hash = `#/${target}`;
    }
}

function initNavigation() {
    document.querySelectorAll(".nav-item").forEach(item => {
        item.addEventListener("click", () => {
            const target = item.getAttribute("data-section");
            // Setting the hash drives the same path as Back/Forward (hashchange).
            if (sectionFromHash() === target) activateSection(target, { updateHash: false });
            else window.location.hash = `#/${target}`;
        });
    });
    window.addEventListener("hashchange", () => {
        activateSection(sectionFromHash() || "dashboard", { updateHash: false });
    });
    // The URL wins over the default section, so a refresh restores the current page.
    activateSection(sectionFromHash() || "dashboard", { updateHash: false });
}

// -------------------------------------------------------------
// Event Listeners Initialization
// -------------------------------------------------------------
function initEventListeners() {
    // 1. Scan & Scrape Button
    const scrapeBtn = document.getElementById("trigger-scrape-btn");
    if (scrapeBtn) {
        scrapeBtn.addEventListener("click", triggerScrape);
    }

    // 1b. LinkedIn Sync Button
    const linkedinSyncBtn = document.getElementById("trigger-linkedin-sync-btn");
    if (linkedinSyncBtn) {
        linkedinSyncBtn.addEventListener("click", triggerLinkedInSync);
    }

    // 2. Add Company Form & File Import
    const companyForm = document.getElementById("add-company-form");
    if (companyForm) {
        companyForm.addEventListener("submit", handleAddCompany);
    }
    const companyFileInput = document.getElementById("company-file-input");
    if (companyFileInput) {
        companyFileInput.addEventListener("change", handleCompanyFileImport);
    }
    const editCompanyForm = document.getElementById("edit-company-form");
    if (editCompanyForm) {
        editCompanyForm.addEventListener("submit", saveCompanyEdit);
    }

    // 3. Resume File Upload
    const uploadZone = document.getElementById("upload-zone");
    const fileInput = document.getElementById("resume-file-input");
    if (uploadZone && fileInput) {
        uploadZone.addEventListener("click", () => fileInput.click());
        fileInput.addEventListener("change", handleResumeUpload);

        uploadZone.addEventListener("dragover", (e) => {
            e.preventDefault();
            uploadZone.style.borderColor = "var(--primary)";
        });
        uploadZone.addEventListener("dragleave", () => {
            uploadZone.style.borderColor = "var(--border-color)";
        });
        uploadZone.addEventListener("drop", (e) => {
            e.preventDefault();
            uploadZone.style.borderColor = "var(--border-color)";
            if (e.dataTransfer.files.length) {
                fileInput.files = e.dataTransfer.files;
                handleResumeUpload({ target: fileInput });
            }
        });
    }

    const uploadAnotherBtn = document.getElementById("btn-upload-another-resume");
    if (uploadAnotherBtn && fileInput) {
        uploadAnotherBtn.addEventListener("click", () => fileInput.click());
    }

    const deleteResumeBtn = document.getElementById("btn-delete-active-resume");
    if (deleteResumeBtn) {
        deleteResumeBtn.addEventListener("click", deleteActiveResume);
    }

    const resumeDropdown = document.getElementById("resume-select-dropdown");
    if (resumeDropdown) {
        resumeDropdown.addEventListener("change", (e) => {
            if (e.target.value) activateResume(parseInt(e.target.value));
        });
    }

    // 4. Search, Preference and Filter Controls
    const searchInput = document.getElementById("job-search-input");
    const scoreFilter = document.getElementById("score-filter");

    const savedTitles = localStorage.getItem("job_target_titles");
    if (savedTitles !== null && document.getElementById("target-titles-input")) {
        document.getElementById("target-titles-input").value = savedTitles;
    }
    const savedCountry = localStorage.getItem("job_target_country");
    if (savedCountry !== null && document.getElementById("target-country-select")) {
        document.getElementById("target-country-select").value = savedCountry;
    }

    const targetTitlesInput = document.getElementById("target-titles-input");
    if (targetTitlesInput) {
        targetTitlesInput.addEventListener("input", () => {
            localStorage.setItem("job_target_titles", targetTitlesInput.value);
            applyJobFilters();
        });
    }

    const targetCountrySelect = document.getElementById("target-country-select");
    if (targetCountrySelect) {
        targetCountrySelect.addEventListener("change", () => {
            localStorage.setItem("job_target_country", targetCountrySelect.value);
            applyJobFilters();
        });
    }

    if (searchInput) searchInput.addEventListener("input", applyJobFilters);
    if (scoreFilter) scoreFilter.addEventListener("change", applyJobFilters);

    // 5. Tracker board: drag a card between stage columns to change its status.
    const trackerBoard = document.getElementById("tracker-list");
    if (trackerBoard) {
        trackerBoard.addEventListener("dragstart", (event) => {
            const card = event.target.closest(".tracker-card");
            if (!card) return;
            state.trackerDraggingId = Number(card.dataset.jobId);
            card.classList.add("dragging");
            if (event.dataTransfer) {
                event.dataTransfer.effectAllowed = "move";
                event.dataTransfer.setData("text/plain", card.dataset.jobId);
            }
        });
        trackerBoard.addEventListener("dragend", (event) => {
            const card = event.target.closest(".tracker-card");
            if (card) card.classList.remove("dragging");
            state.trackerDraggingId = null;
            trackerBoard.querySelectorAll(".tracker-column.drag-over")
                .forEach(col => col.classList.remove("drag-over"));
        });
        trackerBoard.addEventListener("dragover", (event) => {
            const col = event.target.closest(".tracker-column");
            if (!col) return;
            event.preventDefault();
            if (event.dataTransfer) event.dataTransfer.dropEffect = "move";
            trackerBoard.querySelectorAll(".tracker-column.drag-over").forEach(other => {
                if (other !== col) other.classList.remove("drag-over");
            });
            col.classList.add("drag-over");
        });
        trackerBoard.addEventListener("dragleave", (event) => {
            const col = event.target.closest(".tracker-column");
            if (col && !col.contains(event.relatedTarget)) col.classList.remove("drag-over");
        });
        trackerBoard.addEventListener("drop", (event) => {
            const col = event.target.closest(".tracker-column");
            if (!col) return;
            event.preventDefault();
            col.classList.remove("drag-over");
            const jobId = Number((event.dataTransfer && event.dataTransfer.getData("text/plain")) || state.trackerDraggingId);
            const newStatus = col.getAttribute("data-drop-status");
            if (!jobId || !newStatus) return;
            state.trackerDragEndedAt = Date.now();
            updateJobStatus(jobId, newStatus, null);
        });
    }

    // 6. Modal Drawer Clipboard Buttons
    const copyCoverBtn = document.getElementById("copy-cover-letter-btn");
    if (copyCoverBtn) {
        copyCoverBtn.addEventListener("click", () => {
            const text = document.getElementById("modal-cover-letter-text")?.value || "";
            copyToClipboard(text, "Cover letter copied to clipboard!");
        });
    }

    const copyColdBtn = document.getElementById("copy-cold-msg-btn");
    if (copyColdBtn) {
        copyColdBtn.addEventListener("click", () => {
            const text = document.getElementById("modal-cold-msg-text")?.value || "";
            copyToClipboard(text, "Outreach note copied to clipboard!");
        });
    }

    // 7. Modal Interview Chat Form
    const chatForm = document.getElementById("chat-input-form");
    if (chatForm) {
        chatForm.addEventListener("submit", handleChatSubmit);
    }

    // 8. Modal Launch Apply Button
    const modalApplyBtn = document.getElementById("modal-apply-browser-btn");
    if (modalApplyBtn) {
        modalApplyBtn.addEventListener("click", () => {
            if (state.activeJobModal) {
                launchApply(state.activeJobModal.id);
            }
        });
    }

    // Close any open disclosure menu when clicking elsewhere on the page.
    document.addEventListener("click", (event) => {
        document.querySelectorAll("details.header-menu[open], details.card-menu[open]").forEach(menu => {
            if (!menu.contains(event.target)) menu.open = false;
        });
    });

    // Settings: surface unsaved edits until the next successful save.
    const settingsSection = document.getElementById("settings-section");
    if (settingsSection) {
        settingsSection.addEventListener("input", markSettingsDirty);
        settingsSection.addEventListener("change", markSettingsDirty);
    }
}

// -------------------------------------------------------------
// Modal & Slide-Over Drawer
// -------------------------------------------------------------
// -------------------------------------------------------------
// Job dossier dock: pinned on wide screens, slide-over on narrow ones
// -------------------------------------------------------------
const DOCK_MIN_WIDTH = 1500;
const DOCK_SECTIONS = new Set(["dashboard", "tracker"]);

function loadDockPinned() {
    try {
        return localStorage.getItem(DOCK_PIN_KEY) === "1";
    } catch (e) {
        return false;
    }
}

function dockIsWide() {
    return window.innerWidth >= DOCK_MIN_WIDTH && DOCK_SECTIONS.has(state.activeSection || "dashboard");
}

function updateDockMode() {
    const modal = document.getElementById("details-modal");
    if (!modal) return;
    const wide = dockIsWide();
    // Gmail-style: collapsed by default, expanded only while a job is open — or always when
    // pinned. Collapsed means no column at all, so a fresh load keeps the full-width feed.
    const expanded = wide && (!!state.activeJobModal || state.dockPinned);
    document.body.classList.toggle("dock-wide", expanded);
    if (expanded || (!wide && state.activeJobModal)) modal.classList.remove("hidden");
    else modal.classList.add("hidden");

    const pinBtn = document.getElementById("modal-pin-btn");
    if (pinBtn) {
        pinBtn.style.display = wide ? "" : "none";
        pinBtn.setAttribute("aria-pressed", state.dockPinned ? "true" : "false");
        pinBtn.classList.toggle("is-pinned", !!state.dockPinned);
    }
}

function closeJobDetails() {
    const modal = document.getElementById("details-modal");
    const drawer = modal ? modal.querySelector(".modal-drawer") : null;
    state.activeJobModal = null;
    if (drawer) drawer.classList.remove("dock-filled");
    markActiveCard(null);
    const titleEl = document.getElementById("modal-job-title");
    if (titleEl) titleEl.innerText = "No job selected";
    updateDockMode();
}

function markActiveCard(jobId) {
    document.querySelectorAll(".job-card.is-active").forEach(card => card.classList.remove("is-active"));
    if (jobId == null) return;
    const card = document.querySelector(`.job-card[data-job-id="${jobId}"]`);
    if (card) card.classList.add("is-active");
}

// A row is the thing you select, not its "Intel & Prep" button: clicking anywhere on a card
// (outside its own controls) opens the dossier. Enter does the same for keyboard users.
function initCardActivation() {
    ["job-feed"].forEach(containerId => {
        const container = document.getElementById(containerId);
        if (!container) return;
        const interactive = (target) => target.closest("button, a, select, input, textarea, label, summary, details");
        container.addEventListener("click", (event) => {
            if (interactive(event.target)) return;
            const card = event.target.closest(".job-card[data-job-id]");
            if (card) openJobDetailsModal(Number(card.dataset.jobId));
        });
        container.addEventListener("keydown", (event) => {
            if (event.key !== "Enter" || interactive(event.target)) return;
            const card = event.target.closest(".job-card[data-job-id]");
            if (card) {
                event.preventDefault();
                openJobDetailsModal(Number(card.dataset.jobId));
            }
        });
    });
}

function initModal() {
    const modal = document.getElementById("details-modal");
    const closeBtn = document.getElementById("modal-close-btn");
    const tabBtns = document.querySelectorAll(".modal-tab-btn");
    const tabContents = document.querySelectorAll(".modal-tab-content");

    if (closeBtn && modal) {
        closeBtn.addEventListener("click", closeJobDetails);
    }
    const pinBtn = document.getElementById("modal-pin-btn");
    if (pinBtn) {
        pinBtn.addEventListener("click", () => {
            state.dockPinned = !state.dockPinned;
            try {
                localStorage.setItem(DOCK_PIN_KEY, state.dockPinned ? "1" : "0");
            } catch (e) {
                // Storage unavailable: the pin still holds for this session.
            }
            updateDockMode();
        });
    }
    if (modal) {
        modal.addEventListener("click", (e) => {
            // Only the slide-over has a backdrop to click; the dock has no overlay element.
            if (e.target === modal && !dockIsWide()) closeJobDetails();
        });
    }
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape" && state.activeJobModal) closeJobDetails();
    });
    let dockResizeTimer = null;
    window.addEventListener("resize", () => {
        clearTimeout(dockResizeTimer);
        dockResizeTimer = setTimeout(updateDockMode, 150);
    });
    updateDockMode();

    const editModal = document.getElementById("edit-company-modal");
    if (editModal) {
        editModal.addEventListener("click", (e) => {
            if (e.target === editModal) closeEditCompanyModal();
        });
    }

    tabBtns.forEach(btn => {
        btn.addEventListener("click", () => {
            tabBtns.forEach(b => b.classList.remove("active"));
            tabContents.forEach(c => c.classList.remove("active"));

            btn.classList.add("active");
            const target = btn.getAttribute("data-tab");
            document.getElementById(`tab-${target}`).classList.add("active");
        });
    });
}

// -------------------------------------------------------------
// Initial Data Fetching & Onboarding Triage
// -------------------------------------------------------------
async function fetchInitialData() {
    try {
        await Promise.all([
            fetchHealthAndLLMStatus(),
            fetchCompanyCatalog(),
            fetchCompanies(),
            fetchJobs(),
            fetchResume(),
            fetchQAMemory(),
            fetchDismissedPatterns(),
            fetchGoogleJobQueries()
        ]);

        if (!state.resume || state.resumes.length === 0) {
            activateOnboardingWizard();
        } else {
            showToast("System ready & synchronized.");
        }
    } catch (e) {
        console.error("Failed to load initial data", e);
    }
}

// -------------------------------------------------------------
// Global Countries & Tech Hubs Catalog (Deterministic, Zero-Token)
// -------------------------------------------------------------
// Country -> {name, flag, hubs} suggestions, served with GET /api/preferences.
// Empty until the preferences fetch lands; the renderers below no-op until then.
let COUNTRIES_HUBS_DATA = {};

// Safe lookup: the map is empty until GET /api/preferences lands, and a boot-time render runs
// before that, so callers must never dereference a missing entry.
const EMPTY_COUNTRY_ENTRY = { flag: "🌍", name: "Global", hubs: [] };

function countryHubEntry(key) {
    return COUNTRIES_HUBS_DATA[key] || COUNTRIES_HUBS_DATA.all || EMPTY_COUNTRY_ENTRY;
}


// -------------------------------------------------------------
// Target Location Helpers (country scoping & legacy remote cleanup)
// -------------------------------------------------------------
// Resolves a city to its owning country entry, or null if unknown.
function countryInfoForCity(city) {
    if (!city) return null;
    const needle = city.trim().toLowerCase();
    if (!needle) return null;
    for (const key of Object.keys(COUNTRIES_HUBS_DATA)) {
        if (key === "all") continue;
        const entry = COUNTRIES_HUBS_DATA[key];
        if ((entry.hubs || []).some(h => h.toLowerCase() === needle)) {
            return { key, name: entry.name, flag: entry.flag };
        }
    }
    return null;
}

// Legacy cleanup: "Remote" used to be stored as a global pseudo-city. Remote eligibility
// is now owned by Work Mode, so drop it from any persisted city list.
function sanitizeTargetCities() {
    const cleaned = state.targetCities.filter(c => c && c.toLowerCase().trim() !== "remote");
    if (cleaned.length !== state.targetCities.length) {
        state.targetCities = cleaned;
        localStorage.setItem("job_agent_target_cities", JSON.stringify(state.targetCities));
        return true;
    }
    return false;
}

// Cities currently selected that do not belong to the active country selection.
function foreignSelectedCities(countryKey) {
    if (!countryKey || countryKey === "all") return [];
    return state.targetCities.filter(city => {
        const info = countryInfoForCity(city);
        return info && info.key !== countryKey;
    });
}

// -------------------------------------------------------------
// Target Preference & Role Keywords Multi-Select Handlers
// -------------------------------------------------------------
function populateCountrySelects() {
    if (!Object.keys(COUNTRIES_HUBS_DATA).length) return;
    const countryEl = document.getElementById("target-country-select");
    const obCountryEl = document.getElementById("onboarding-target-country");

    const optionsHtml = Object.keys(COUNTRIES_HUBS_DATA).map(key => {
        const item = COUNTRIES_HUBS_DATA[key];
        return `<option value="${escapeHTML(key)}">${item.flag} ${escapeHTML(item.name)}</option>`;
    }).join("");

    if (countryEl) countryEl.innerHTML = optionsHtml;
    if (obCountryEl) obCountryEl.innerHTML = optionsHtml;
}

function renderDynamicCityPills(countryKey) {
    if (!Object.keys(COUNTRIES_HUBS_DATA).length) return;
    const mainPills = document.getElementById("quick-cities-pills");
    const obPills = document.getElementById("onboarding-quick-cities-pills");

    const selectedData = countryHubEntry(countryKey);
    const hubs = selectedData.hubs;
    const selected = new Set(state.targetCities.map(c => c.toLowerCase()));

    const pillsHtml = `
        <span class="pills-label">Quick Add ${escapeHTML(selectedData.name)} Hubs:</span>
        ${hubs.map(hub => {
            const active = selected.has(hub.toLowerCase());
            const cls = active ? "city-pill active" : "city-pill";
            const label = active ? `✓ ${escapeHTML(hub)}` : `+ ${escapeHTML(hub)}`;
            return `<button type="button" class="${cls}" data-action="add-city" data-city="${escapeHTML(hub)}"${active ? ' title="Already selected"' : ''}>${label}</button>`;
        }).join(" ")}
    `;

    if (mainPills) mainPills.innerHTML = pillsHtml;
    if (obPills) obPills.innerHTML = pillsHtml;
}

function updateCityDatalist(countryKey) {
    const datalist = document.getElementById("city-suggestions-list");
    if (!datalist) return;

    const hubs = countryHubEntry(countryKey).hubs;

    datalist.innerHTML = hubs.map(hub => `<option value="${escapeHTML(hub)}">${escapeHTML(hub)}</option>`).join("");
}

function handleCountrySelectChange(countryVal) {
    state.targetCountry = countryVal;
    localStorage.setItem("job_agent_target_country", state.targetCountry);

    const countryEl = document.getElementById("target-country-select");
    const obCountryEl = document.getElementById("onboarding-target-country");
    if (countryEl && countryEl.value !== countryVal) countryEl.value = countryVal;
    if (obCountryEl && obCountryEl.value !== countryVal) obCountryEl.value = countryVal;

    renderDynamicCityPills(countryVal);
    updateCityDatalist(countryVal);
    renderTargetCitiesChips();
    updateCriteriaSummaryBar();
    schedulePreferencesPersist();
    applyJobFilters();
}

function initTargetPreferences() {
    sanitizeTargetCities();
    populateCountrySelects();

    const countryEl = document.getElementById("target-country-select");
    const workModeEl = document.getElementById("target-workmode-select");
    const obCountryEl = document.getElementById("onboarding-target-country");
    const obWorkModeEl = document.getElementById("onboarding-work-mode");

    if (countryEl) countryEl.value = state.targetCountry;
    if (workModeEl) workModeEl.value = state.targetWorkMode;
    if (obCountryEl) obCountryEl.value = state.targetCountry;
    if (obWorkModeEl) obWorkModeEl.value = state.targetWorkMode;

    renderTargetRolesChips();
    renderTargetCitiesChips();
    renderDynamicCityPills(state.targetCountry);
    updateCityDatalist(state.targetCountry);
    updateCriteriaSummaryBar();
}

function updateCriteriaSummaryBar() {
    const summaryContainer = document.getElementById("criteria-summary-tags");
    const toggleBtn = document.getElementById("btn-toggle-criteria-filter");
    const toggleText = document.getElementById("criteria-filter-btn-text");

    if (toggleBtn && toggleText) {
        if (state.criteriaFilterActive) {
            toggleBtn.className = "btn btn-sm criteria-btn active-filter";
            toggleText.innerText = "Filter: Active";
        } else {
            toggleBtn.className = "btn btn-sm criteria-btn inactive-filter";
            toggleText.innerText = "Show All Jobs";
        }
    }

    if (!summaryContainer) return;

    const rolesStr = state.targetRoles.length > 0 
        ? state.targetRoles.slice(0, 3).join(", ") + (state.targetRoles.length > 3 ? ` +${state.targetRoles.length - 3}` : '')
        : "All Roles";
        
    const countryData = countryHubEntry(state.targetCountry);
    const citiesStr = state.targetCities.length > 0
        ? state.targetCities.slice(0, 2).join(", ") + (state.targetCities.length > 2 ? ` +${state.targetCities.length - 2}` : '')
        : (state.targetCountry === "all" || !state.targetCountry ? "Global" : `${countryData.flag} ${countryData.name}`);

    const modeStr = (!state.targetWorkMode || state.targetWorkMode === "all")
        ? "Any Mode"
        : (state.targetWorkMode.charAt(0).toUpperCase() + state.targetWorkMode.slice(1));

    summaryContainer.innerHTML = `
        <span class="criteria-tag"><strong>Roles:</strong> ${escapeHTML(rolesStr)}</span>
        <span class="criteria-tag"><strong>Location:</strong> ${escapeHTML(citiesStr)}</span>
        <span class="criteria-tag"><strong>Mode:</strong> ${escapeHTML(modeStr)}</span>
    `;
}

function toggleCriteriaFilter() {
    state.criteriaFilterActive = !state.criteriaFilterActive;
    localStorage.setItem("job_agent_criteria_filter_active", state.criteriaFilterActive);
    updateCriteriaSummaryBar();
    applyJobFilters();
    showToast(state.criteriaFilterActive ? "🎯 Filter active: Showing jobs matching your target preferences." : "🌐 Showing all ingested opportunities across the feed.");
}

function navigateToSection(sectionId) {
    const navBtn = document.querySelector(`.nav-item[data-section="${sectionId}"]`);
    if (navBtn) {
        navBtn.click();
    }
}

function renderTargetRolesChips() {
    const mainContainer = document.getElementById("target-roles-chips");
    const onboardingContainer = document.getElementById("onboarding-roles-chips");
    const countBadge = document.getElementById("badge-roles-count");

    if (countBadge) {
        countBadge.innerText = `${state.targetRoles.length} Active`;
    }

    const chipsHtml = state.targetRoles.length === 0
        ? `<span style="font-size:12px; color:var(--text-dim); font-style:italic;">No roles selected yet. Add keywords or click quick pills below.</span>`
        : state.targetRoles.map((role, idx) => `
            <span class="role-chip">
                <span>${escapeHTML(role)}</span>
                <span class="role-chip-remove" onclick="removeRoleKeyword(${idx})" title="Remove role">✕</span>
            </span>
        `).join("");

    if (mainContainer) mainContainer.innerHTML = chipsHtml;
    if (onboardingContainer) onboardingContainer.innerHTML = chipsHtml;
    updateCriteriaSummaryBar();
}

function renderTargetCitiesChips() {
    const mainContainer = document.getElementById("target-cities-chips");
    const onboardingContainer = document.getElementById("onboarding-cities-chips");
    const countBadge = document.getElementById("badge-cities-count");

    if (countBadge) {
        countBadge.innerText = `${state.targetCities.length} Cities`;
    }

    const chipsHtml = state.targetCities.length === 0
        ? `<span style="font-size:12px; color:var(--text-dim); font-style:italic;">No cities specified (filtering by country/global). Add cities or click quick pills below.</span>`
        : state.targetCities.map((city, idx) => {
            const info = countryInfoForCity(city);
            const flag = info ? `${info.flag} ` : "";
            const countryTitle = info ? ` title="${escapeHTML(info.name)}"` : "";
            return `
            <span class="city-chip"${countryTitle}>
                <span>${flag}${escapeHTML(city)}</span>
                <span class="city-chip-remove" onclick="removeCityKeyword(${idx})" title="Remove city">✕</span>
            </span>
        `;
        }).join("");

    if (mainContainer) mainContainer.innerHTML = chipsHtml;
    if (onboardingContainer) onboardingContainer.innerHTML = chipsHtml;
    renderForeignCitiesNotice();
    updateCriteriaSummaryBar();
}

// Shows a non-destructive nudge when selected cities fall outside the active country.
function renderForeignCitiesNotice() {
    const foreign = foreignSelectedCities(state.targetCountry);
    const html = foreign.length === 0 ? "" : `
        <span class="foreign-cities-text">⚠️ <strong>${foreign.length}</strong> selected ${foreign.length === 1 ? "city is" : "cities are"} outside <strong>${escapeHTML(state.targetCountry)}</strong>: ${foreign.map(c => escapeHTML(c)).join(", ")}</span>
        <button type="button" class="btn btn-sm btn-outline" onclick="clearForeignCities()">Clear these</button>
    `;
    ["foreign-cities-notice", "onboarding-foreign-cities-notice"].forEach(id => {
        const el = document.getElementById(id);
        if (el) {
            el.innerHTML = html;
            el.style.display = foreign.length === 0 ? "none" : "";
        }
    });
}

function clearForeignCities() {
    const foreignSet = new Set(foreignSelectedCities(state.targetCountry).map(c => c.toLowerCase()));
    if (foreignSet.size === 0) return;
    state.targetCities = state.targetCities.filter(c => !foreignSet.has(c.toLowerCase()));
    localStorage.setItem("job_agent_target_cities", JSON.stringify(state.targetCities));
    schedulePreferencesPersist();
    renderTargetCitiesChips();
    applyJobFilters();
    showToast(`🧹 Removed ${foreignSet.size} city(ies) outside ${state.targetCountry}.`);
}

function clearAllCities() {
    if (state.targetCities.length === 0) return;
    if (!confirm("Remove all selected cities? Filtering will fall back to your country/region.")) return;
    state.targetCities = [];
    localStorage.setItem("job_agent_target_cities", JSON.stringify(state.targetCities));
    schedulePreferencesPersist();
    renderTargetCitiesChips();
    applyJobFilters();
    showToast("🧹 Cleared all target cities.");
}

let roleSuggestions = [];

async function suggestRelatedRoles() {
    const container = document.getElementById("role-suggestions");
    if (!container) return;
    if (!state.targetRoles.length) {
        showToast("⚠️ Add at least one target role first.");
        return;
    }
    container.innerHTML = `<span class="pills-label">✨ Finding related titles…</span>`;
    try {
        const res = await fetch(`${API_BASE}/api/roles/enrich`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ titles: state.targetRoles })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Failed to suggest roles");
        roleSuggestions = data.suggestions || [];
        if (!roleSuggestions.length) {
            container.innerHTML = `<span class="pills-label">Your target roles already cover the common variants.</span>`;
            return;
        }
        container.innerHTML = `<span class="pills-label">Suggested related titles (click to add):</span>` +
            roleSuggestions.map((s, i) =>
                `<button type="button" class="role-pill" data-idx="${i}" title="${escapeHTML(s.reason)}" onclick="addSuggestedRole(${i})">+ ${escapeHTML(s.title)}</button>`
            ).join(" ");
    } catch (err) {
        container.innerHTML = "";
        showToast(`⚠️ Could not suggest roles: ${err.message}`);
    }
}

function addSuggestedRole(index) {
    const s = roleSuggestions[index];
    if (!s) return;
    addRoleKeyword(s.title);
    const btn = document.querySelector(`#role-suggestions button[data-idx="${index}"]`);
    if (btn) btn.remove();
}

function addRoleKeyword(role) {
    if (!role) return;
    const clean = role.trim();
    if (!clean) return;
    
    if (!state.targetRoles.some(r => r.toLowerCase() === clean.toLowerCase())) {
        state.targetRoles.push(clean);
        localStorage.setItem("job_agent_target_roles", JSON.stringify(state.targetRoles));
        schedulePreferencesPersist();
        renderTargetRolesChips();
        applyJobFilters();
    }
}

function removeRoleKeyword(index) {
    if (index >= 0 && index < state.targetRoles.length) {
        state.targetRoles.splice(index, 1);
        localStorage.setItem("job_agent_target_roles", JSON.stringify(state.targetRoles));
        schedulePreferencesPersist();
        renderTargetRolesChips();
        applyJobFilters();
    }
}

function addCityKeyword(city) {
    if (!city) return;
    const clean = city.trim();
    if (!clean) return;

    // "Remote" is not a location: remote eligibility is owned by the Work Mode selector.
    if (clean.toLowerCase() === "remote") {
        showToast("🌐 Remote is set via the Work Mode dropdown, not as a city.");
        return;
    }

    if (!state.targetCities.some(c => c.toLowerCase() === clean.toLowerCase())) {
        state.targetCities.push(clean);
        localStorage.setItem("job_agent_target_cities", JSON.stringify(state.targetCities));
        schedulePreferencesPersist();
        renderTargetCitiesChips();
        renderDynamicCityPills(state.targetCountry);
        applyJobFilters();
    }
}

function removeCityKeyword(index) {
    if (index >= 0 && index < state.targetCities.length) {
        state.targetCities.splice(index, 1);
        localStorage.setItem("job_agent_target_cities", JSON.stringify(state.targetCities));
        schedulePreferencesPersist();
        renderTargetCitiesChips();
        renderDynamicCityPills(state.targetCountry);
        applyJobFilters();
    }
}

function handleAddRoleFromInput() {
    const input = document.getElementById("add-role-input");
    if (!input) return;
    const val = input.value.trim();
    if (val) {
        val.split(",").forEach(t => addRoleKeyword(t.trim()));
        input.value = "";
    }
}

function handleAddRoleFromOnboardingInput() {
    const input = document.getElementById("onboarding-role-input");
    if (!input) return;
    const val = input.value.trim();
    if (val) {
        val.split(",").forEach(t => addRoleKeyword(t.trim()));
        input.value = "";
    }
}

function handleAddCityFromInput() {
    const input = document.getElementById("add-city-input");
    if (!input) return;
    const val = input.value.trim();
    if (val) {
        val.split(",").forEach(t => addCityKeyword(t.trim()));
        input.value = "";
    }
}

function handleAddCityFromOnboardingInput() {
    const input = document.getElementById("onboarding-city-input");
    if (!input) return;
    const val = input.value.trim();
    if (val) {
        val.split(",").forEach(t => addCityKeyword(t.trim()));
        input.value = "";
    }
}

function handleTargetPrefChange() {
    const countryEl = document.getElementById("target-country-select");
    const workModeEl = document.getElementById("target-workmode-select");
    
    if (countryEl) {
        state.targetCountry = countryEl.value;
        localStorage.setItem("job_agent_target_country", state.targetCountry);
    }
    if (workModeEl) {
        state.targetWorkMode = workModeEl.value;
        localStorage.setItem("job_agent_target_workmode", state.targetWorkMode);
    }
    schedulePreferencesPersist();
    applyJobFilters();
}

// -------------------------------------------------------------
// Guided Onboarding Wizard
// -------------------------------------------------------------
let onboardingState = {
    step: 1,
    skills: [],
    candidateName: "",
    email: "",
    experience: "",
    selectedCompanies: new Set()
};

function activateOnboardingWizard() {
    state.activeSection = "onboarding";
    if (state.activeJobModal) closeJobDetails();
    updateDockMode();
    document.querySelectorAll(".content-section").forEach(sec => sec.classList.add("hidden"));
    const obSec = document.getElementById("onboarding-section");
    if (obSec) obSec.classList.remove("hidden");

    document.getElementById("page-title").innerText = "Candidate Profile Setup";
    document.getElementById("page-subtitle").innerText = "Step-by-step profile confirmation, career preferences, and targeted setup.";

    initOnboardingDropZone();
    renderOnboardingCompanies();
    goToOnboardingStep(1);
}

function initOnboardingDropZone() {
    const zone = document.getElementById("onboarding-upload-zone");
    const input = document.getElementById("onboarding-resume-input");
    if (!zone || !input) return;

    zone.addEventListener("dragover", (e) => {
        e.preventDefault();
        zone.classList.add("dragover");
    });
    zone.addEventListener("dragleave", () => zone.classList.remove("dragover"));
    zone.addEventListener("drop", (e) => {
        e.preventDefault();
        zone.classList.remove("dragover");
        if (e.dataTransfer.files.length) {
            handleOnboardingFileUpload(e.dataTransfer.files[0]);
        }
    });

    input.addEventListener("change", (e) => {
        if (e.target.files.length) {
            handleOnboardingFileUpload(e.target.files[0]);
        }
    });
}

async function handleOnboardingFileUpload(file) {
    const loading = document.getElementById("onboarding-resume-loading");
    const preview = document.getElementById("onboarding-resume-preview");
    const zone = document.getElementById("onboarding-upload-zone");
    const nextBtn = document.getElementById("btn-onboarding-step1-next");

    if (loading) loading.classList.remove("hidden");
    if (zone) zone.classList.add("hidden");

    const formData = new FormData();
    formData.append("file", file);

    try {
        const res = await fetch(`${API_BASE}/api/resume/upload`, {
            method: "POST",
            body: formData
        });
        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.detail || "Upload failed");
        }
        const data = await res.json();
        state.resume = data;
        if (!state.resumes.some(r => r.id === data.id)) state.resumes.push(data);

        document.getElementById("onboarding-resume-filename").innerText = data.filename;

        const parsed = data.parsed_json || {};
        onboardingState.candidateName = parsed.name || "";
        onboardingState.email = parsed.email || "";
        onboardingState.experience = parsed.summary || parsed.experience_years || "";
        onboardingState.skills = Array.isArray(parsed.skills) ? [...parsed.skills] : [];

        document.getElementById("onboarding-candidate-name").value = onboardingState.candidateName;
        document.getElementById("onboarding-candidate-email").value = onboardingState.email;
        document.getElementById("onboarding-candidate-exp").value = onboardingState.experience;

        renderOnboardingSkillChips();

        if (preview) preview.classList.remove("hidden");
        if (nextBtn) nextBtn.disabled = false;
        showToast("Resume parsed! Please confirm your profile details.");
    } catch (e) {
        alert("Failed to parse resume: " + e.message);
        if (zone) zone.classList.remove("hidden");
    } finally {
        if (loading) loading.classList.add("hidden");
    }
}

function renderOnboardingSkillChips() {
    const container = document.getElementById("onboarding-skill-chips");
    if (!container) return;

    if (onboardingState.skills.length === 0) {
        container.innerHTML = `<span style="font-size: 12.5px; color: var(--text-dim);">No skills extracted yet. Add key tools below.</span>`;
        return;
    }

    container.innerHTML = onboardingState.skills.map((skill, idx) => `
        <span class="skill-chip-removable">
            ${escapeHTML(skill)}
            <span class="chip-remove" onclick="removeOnboardingSkill(${idx})" title="Remove skill">&times;</span>
        </span>
    `).join("");
}

function removeOnboardingSkill(idx) {
    onboardingState.skills.splice(idx, 1);
    renderOnboardingSkillChips();
}

function addOnboardingSkill() {
    const input = document.getElementById("onboarding-new-skill-input");
    if (!input) return;
    const val = input.value.trim();
    if (val && !onboardingState.skills.includes(val)) {
        onboardingState.skills.push(val);
        input.value = "";
        renderOnboardingSkillChips();
    }
}

function goToOnboardingStep(stepNumber) {
    onboardingState.step = stepNumber;

    [1, 2, 3].forEach(s => {
        const pane = document.getElementById(`onboarding-step-${s}`);
        const node = document.getElementById(`step-node-${s}`);
        const line = document.getElementById(`step-line-${s}`);

        if (pane) {
            if (s === stepNumber) pane.classList.remove("hidden");
            else pane.classList.add("hidden");
        }

        if (node) {
            node.classList.remove("active", "completed");
            if (s < stepNumber) node.classList.add("completed");
            else if (s === stepNumber) node.classList.add("active");
        }

        if (line) {
            line.classList.toggle("active", s < stepNumber);
        }
    });
}

async function proceedToOnboardingStep2() {
    if (!state.resume) {
        alert("Please upload a resume first.");
        return;
    }

    // Save updated name/email/skills to backend
    onboardingState.candidateName = document.getElementById("onboarding-candidate-name")?.value.trim() || "";
    onboardingState.email = document.getElementById("onboarding-candidate-email")?.value.trim() || "";
    onboardingState.experience = document.getElementById("onboarding-candidate-exp")?.value.trim() || "";

    try {
        await fetch(`${API_BASE}/api/resume/${state.resume.id}/skills`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                skills: onboardingState.skills,
                candidate_name: onboardingState.candidateName,
                email: onboardingState.email,
                experience_years: onboardingState.experience
            })
        });
    } catch (e) {
        console.warn("Failed to persist skill edits", e);
    }

    goToOnboardingStep(2);
}

function proceedToOnboardingStep3() {
    const country = document.getElementById("onboarding-target-country")?.value || "India";
    const workMode = document.getElementById("onboarding-work-mode")?.value || "all";

    state.targetCountry = country;
    state.targetWorkMode = workMode;

    localStorage.setItem("job_agent_target_country", country);
    localStorage.setItem("job_agent_target_workmode", workMode);
    localStorage.setItem("job_agent_target_roles", JSON.stringify(state.targetRoles));
    // Persist onboarding choices to the server so scheduled scans honor them.
    persistPreferencesToServer();

    const countrySelect = document.getElementById("target-country-select");
    const workModeSelect = document.getElementById("target-workmode-select");
    if (countrySelect) countrySelect.value = country;
    if (workModeSelect) workModeSelect.value = workMode;

    renderTargetRolesChips();
    goToOnboardingStep(3);
}

function renderOnboardingCompanies() {
    const container = document.getElementById("onboarding-companies-list");
    if (!container) return;

    const catalog = state.catalog || [];
    const catalogNames = new Set(catalog.map(c => c.name));
    const extraSelected = [...onboardingState.selectedCompanies]
        .filter(name => !catalogNames.has(name))
        .map(name => ({ name, domain: "" }));
    const items = [...catalog, ...extraSelected];

    if (!items.length) {
        container.innerHTML = `<p class="onboarding-empty-hint">Add your 3&ndash;5 target companies below. You can add or import more anytime from the Target Companies tab.</p>`;
        return;
    }

    container.innerHTML = items.map(c => {
        const isChecked = onboardingState.selectedCompanies.has(c.name);
        return `
            <label class="onboarding-company-item">
                <input type="checkbox" ${isChecked ? 'checked' : ''} onchange="toggleOnboardingCompany('${escapeHTML(c.name)}', this.checked)">
                <span><strong>${escapeHTML(c.name)}</strong> <small style="color:var(--text-dim);">(${escapeHTML(c.domain || '')})</small></span>
            </label>
        `;
    }).join("");
}

function toggleOnboardingCompany(name, isChecked) {
    if (isChecked) onboardingState.selectedCompanies.add(name);
    else onboardingState.selectedCompanies.delete(name);
}

function addOnboardingCompanyFromInput() {
    const input = document.getElementById("onboarding-company-input");
    if (!input) return;
    const name = (input.value || "").trim();
    if (!name) return;
    onboardingState.selectedCompanies.add(name);
    input.value = "";
    renderOnboardingCompanies();
}

async function completeOnboardingAndLaunch() {
    const cleanSlate = document.getElementById("onboarding-clean-slate-chk")?.checked;
    showToast("🚀 Initializing your targeted discovery pipeline...");

    // 1. Clean old generic cache if requested
    if (cleanSlate) {
        try {
            await fetch(`${API_BASE}/api/system/clean-cache`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ clean_unapplied_jobs: true })
            });
        } catch (e) {
            console.warn("Failed to clean cache", e);
        }
    }

    // 2. Track selected organizations
    for (const compName of onboardingState.selectedCompanies) {
        try {
            await fetch(`${API_BASE}/api/companies`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ name: compName })
            });
        } catch (e) {}
    }

    await Promise.all([fetchCompanies(), fetchCompanyCatalog()]);

    // 3. Transition to Dashboard
    document.getElementById("onboarding-section")?.classList.add("hidden");
    document.getElementById("dashboard-section")?.classList.remove("hidden");
    document.querySelector(".nav-item[data-section='dashboard']")?.classList.add("active");
    document.getElementById("page-title").innerText = "Job Feed";
    document.getElementById("page-subtitle").innerText = "Discovery and triage — save, dismiss, or apply. Stages are managed in the Tracker.";

    // 4. Launch targeted discovery
    await triggerScrape();
}

const finishOnboardingAndScan = completeOnboardingAndLaunch;

async function cleanSystemFeedCache() {
    if (!confirm("Purge unapplied generic jobs from your feed and start with a clean slate?")) {
        return;
    }

    showToast("🧹 Purging cached generic jobs...");
    try {
        const res = await fetch(`${API_BASE}/api/system/clean-cache`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ clean_unapplied_jobs: true })
        });
        const data = await res.json();
        showToast(data.message);
        await fetchJobs();
    } catch (e) {
        alert("Failed to clean cache: " + e.message);
    }
}

async function fetchCompanyCatalog() {
    try {
        const res = await fetch(`${API_BASE}/api/companies/catalog`);
        if (res.ok) {
            state.catalog = await res.json();
            renderTrendingChips();
            renderOnboardingCompanies();
        } else {
            fallbackCatalog();
        }
    } catch (e) {
        console.warn("Failed to fetch catalog from API, using fallback", e);
        fallbackCatalog();
    }
}

function fallbackCatalog() {
    // No hardcoded company names: when the API is unreachable the catalog stays empty and
    // the user adds their own target organizations.
    state.catalog = [];
    renderTrendingChips();
    renderOnboardingCompanies();
}

let queuePollTimer = null;
let activeOperationsCount = 0;

function startFastQueuePolling() {
    activeOperationsCount++;
    fetchQueueStatus();
}

function stopFastQueuePolling() {
    activeOperationsCount = Math.max(0, activeOperationsCount - 1);
    fetchTokenUsage();
    fetchQueueStatus();
}

async function fetchQueueStatus() {
    if (queuePollTimer) {
        clearTimeout(queuePollTimer);
        queuePollTimer = null;
    }

    try {
        const res = await fetch(`${API_BASE}/api/llm/queue-status`);
        if (!res.ok) {
            queuePollTimer = setTimeout(fetchQueueStatus, 60000);
            return;
        }
        const data = await res.json();
        const qBadge = document.getElementById("llm-queue-badge");
        const hasActiveTasks = (data.queue_depth > 0) || Boolean(data.active_task);

        if (qBadge) {
            if (hasActiveTasks) {
                qBadge.style.display = "inline-block";
                const modeSuffix = data.mode === "cloud" ? ` (Cloud: ${data.max_concurrency}x parallel)` : ` (Local: 1x)`;
                const activeCount = data.active_workers || (data.active_task ? 1 : 0);

                if (activeCount > 1) {
                    qBadge.innerText = `⚡ ${activeCount} tasks parallel | +${data.queue_depth} queued${modeSuffix}`;
                } else if (data.active_task && data.queue_depth === 0) {
                    const elapsed = Math.round(data.active_task_elapsed_seconds || 0);
                    qBadge.innerText = `⚡ ${data.active_task} (${elapsed}s)${modeSuffix}`;
                } else if (data.active_task && data.queue_depth > 0) {
                    qBadge.innerText = `⚡ ${data.active_task} | +${data.queue_depth} queued${modeSuffix}`;
                } else if (data.queue_depth > 0) {
                    qBadge.innerText = `Queue: ${data.queue_depth} tasks (${data.estimated_wait_seconds || 0}s est.)${modeSuffix}`;
                }
                qBadge.style.background = data.is_backpressure_high ? "rgba(239, 68, 68, 0.2)" : "rgba(137, 180, 250, 0.15)";
                qBadge.style.color = data.is_backpressure_high ? "#f87171" : "#89b4fa";
            } else {
                qBadge.style.display = "none";
            }
        }

        // Adaptive polling schedule:
        // When active operations or queued tasks are present, poll frequently (2.5s).
        // When completely idle, poll with relaxed long heartbeat (60s).
        if (hasActiveTasks || activeOperationsCount > 0) {
            queuePollTimer = setTimeout(fetchQueueStatus, 2500);
        } else {
            queuePollTimer = setTimeout(fetchQueueStatus, 60000);
        }
    } catch (e) {
        queuePollTimer = setTimeout(fetchQueueStatus, 60000);
    }
}

async function fetchHealthAndLLMStatus() {
    try {
        const res = await fetch(`${API_BASE}/api/health`);
        const data = await res.json();
        // /api/health is a liveness check and deliberately never probes LLM providers, so the
        // badge asks the diagnostics route (memoised 30s) for the live answer instead.
        let llm = data.active_llm;
        try {
            const llmRes = await fetch(`${API_BASE}/api/llm/status`);
            if (llmRes.ok) llm = await llmRes.json();
        } catch (e) {
            console.warn("Could not retrieve LLM status", e);
        }
        if (llm) {
            state.activeLLM = llm;
            const badge = document.getElementById("llm-status-badge");
            if (badge) {
                if (llm.status === "online") {
                    badge.innerText = `AI: ${llm.provider} (${llm.model})`;
                    badge.className = "badge active";
                } else if (llm.status === "configured") {
                    badge.innerText = `AI: ${llm.provider}`;
                    badge.className = "badge verified";
                } else {
                    badge.innerText = `AI: Offline / Heuristics`;
                    badge.className = "badge warning";
                }
            }
        }
        await fetchQueueStatus();
    } catch (e) {
        console.warn("Could not retrieve LLM status", e);
    }
}

async function fetchTokenUsage(showToastFeedback = false) {
    try {
        const res = await fetch(`${API_BASE}/api/llm/token-usage`);
        if (res.ok) {
            const data = await res.json();
            updateTokenSidebar(data);
            if (showToastFeedback) {
                showToast(`⚡ Refreshed token counts: ${(data.total_tokens || 0).toLocaleString()} tokens used.`);
            }
        }
    } catch (e) {
        console.debug("Could not retrieve token usage", e);
    }
}

function updateTokenSidebar(data) {
    const tokenEl = document.getElementById("sidebar-token-count");
    const savingsEl = document.getElementById("sidebar-savings-usd");
    if (tokenEl) {
        const total = data.total_tokens || 0;
        const totalFormatted = total >= 1000 ? `${(total / 1000).toFixed(1)}k` : total.toLocaleString();
        const calls = data.total_inferences || data.call_count || 0;
        tokenEl.innerText = `${totalFormatted} (${calls} req${calls === 1 ? '' : 's'})`;
    }
    if (savingsEl) {
        const savings = data.total_savings_usd || 0;
        savingsEl.innerText = `+$${savings.toFixed(2)} saved`;
    }
}

async function openTokenAnalyticsModal(showToastFeedback = false) {
    const modal = document.getElementById("token-analytics-modal");
    if (!modal) return;
    modal.classList.remove("hidden");

    try {
        const res = await fetch(`${API_BASE}/api/llm/token-usage`);
        if (res.ok) {
            const data = await res.json();
            renderTokenAnalytics(data);
            updateTokenSidebar(data);
            if (showToastFeedback) {
                showToast("⚡ Token analytics refreshed.");
            }
        }
    } catch (e) {
        showToast("⚠️ Failed to load token analytics: " + e.message);
    }
}

function closeTokenAnalyticsModal() {
    const modal = document.getElementById("token-analytics-modal");
    if (modal) modal.classList.add("hidden");
}

function renderTokenAnalytics(data) {
    const totalTokensEl = document.getElementById("analytics-total-tokens");
    const splitEl = document.getElementById("analytics-token-split");
    const totalCallsEl = document.getElementById("analytics-total-calls");
    const savingsEl = document.getElementById("analytics-total-savings");

    const total = data.total_tokens || 0;
    const calls = data.total_inferences || 0;
    const savings = data.total_savings_usd || 0;

    if (totalTokensEl) totalTokensEl.innerText = total.toLocaleString();
    if (splitEl) splitEl.innerText = `${(data.prompt_tokens || 0).toLocaleString()} in / ${(data.completion_tokens || 0).toLocaleString()} out`;
    if (totalCallsEl) totalCallsEl.innerText = calls.toLocaleString();
    if (savingsEl) savingsEl.innerText = `+$${savings.toFixed(2)}`;

    const costs = data.estimated_cloud_costs_usd || {};

    const gpt4oEl = document.getElementById("cost-gpt4o");
    const gpt4oMiniEl = document.getElementById("cost-gpt4o-mini");
    const claudeEl = document.getElementById("cost-claude");
    const deepseekEl = document.getElementById("cost-deepseek");
    const geminiEl = document.getElementById("cost-gemini");

    if (gpt4oEl) gpt4oEl.innerText = `$${(costs.gpt_4o || 0).toFixed(4)}`;
    if (gpt4oMiniEl) gpt4oMiniEl.innerText = `$${(costs.gpt_4o_mini || 0).toFixed(4)}`;
    if (claudeEl) claudeEl.innerText = `$${(costs.claude_3_5_sonnet || 0).toFixed(4)}`;
    if (deepseekEl) deepseekEl.innerText = `$${(costs.deepseek_v3 || 0).toFixed(4)}`;
    if (geminiEl) geminiEl.innerText = `$${(costs.gemini_2_0_flash ?? costs.gemini_1_5_flash ?? 0).toFixed(4)}`;

    // Populate Trade-off Insight Callout
    const insightCallsEl = document.getElementById("insight-calls-count");
    const insightSavedEl = document.getElementById("insight-saved");
    const insightFlashCostEl = document.getElementById("insight-flash-cost");

    const flashCost = costs.gemini_2_0_flash ?? costs.gemini_1_5_flash ?? 0;

    if (insightCallsEl) insightCallsEl.innerText = calls.toLocaleString();
    if (insightSavedEl) insightSavedEl.innerText = `+$${savings.toFixed(2)}`;
    if (insightFlashCostEl) insightFlashCostEl.innerText = `$${flashCost.toFixed(4)}`;
    if (insightLocalTimeEl) insightLocalTimeEl.innerText = `~${localTimeMin} min`;
    if (insightCloudTimeEl) {
        if (flashTimeMin < 1.0) {
            const seconds = Math.max(1, Math.round(flashTimeMin * 60));
            insightCloudTimeEl.innerText = `~${seconds}s`;
        } else {
            insightCloudTimeEl.innerText = `~${flashTimeMin} min`;
        }
    }
}

async function resetTokenCounter() {
    if (!confirm("Reset the token usage counter back to zero for this session?")) return;
    try {
        const res = await fetch(`${API_BASE}/api/llm/token-usage`, { method: "DELETE" });
        const data = await res.json();
        showToast(data.message || "Token usage reset.");
        await openTokenAnalyticsModal();
        await fetchTokenUsage();
    } catch (e) {
        showToast("⚠️ Reset failed: " + e.message);
    }
}

// Initial fetch on page load
fetchQueueStatus();
fetchTokenUsage();

async function fetchCompanies() {
    try {
        const res = await fetch(`${API_BASE}/api/companies`);
        state.companies = await res.json();
        renderCompanies();
    } catch (e) {
        console.error("Failed to fetch companies", e);
    }
}

async function fetchJobs() {
    try {
        const res = await fetch(`${API_BASE}/api/jobs`);
        state.jobs = await res.json();
        updateKPIStats();
        applyJobFilters();
        // The tracker reads state.jobs directly, so refresh it when it is the visible section.
        const trackerSection = document.getElementById("tracker-section");
        if (trackerSection && !trackerSection.classList.contains("hidden")) {
            refreshTrackerIfVisible();
        }
    } catch (e) {
        console.error("Failed to fetch jobs", e);
    }
    fetchLastLinkedInSync();
}

async function fetchLastLinkedInSync() {
    try {
        const res = await fetch(`${API_BASE}/api/linkedin/last-sync`);
        if (res.ok) {
            state.lastSync = await res.json();
            renderSyncBanner();
        }
    } catch (e) {
        console.error("Failed to fetch last LinkedIn sync", e);
    }
}

// Show/hide the "N new from sync" review banner and wire its View/Dismiss actions.
function renderSyncBanner() {
    const banner = document.getElementById("sync-review-banner");
    if (!banner) return;
    const info = state.lastSync;
    if (!info || !info.has_sync || !info.sync_batch_id || info.pending_review <= 0) {
        banner.classList.add("hidden");
        banner.innerHTML = "";
        return;
    }
    banner.classList.remove("hidden");
    banner.innerHTML = `
        <span class="sync-banner-icon">📥</span>
        <span class="sync-banner-text">
            <strong>${info.pending_review}</strong> job(s) from your last LinkedIn sync still need review
            <span class="sync-banner-meta">(${info.total_added} added: ${info.saved_jobs_added} saved, ${info.recommendations_added} recommended)</span>
        </span>
        <span class="sync-banner-actions">
            <button class="btn btn-sm btn-primary" onclick="viewSyncBatch()">View them</button>
            <button class="btn btn-sm btn-outline" onclick="dismissSyncBanner()" title="Hide this banner">✕</button>
        </span>
    `;
}

function viewSyncBatch() {
    if (state.lastSync && state.lastSync.sync_batch_id) {
        state.reviewBatchId = state.lastSync.sync_batch_id;
        applyJobFilters();
        const feed = document.getElementById("job-feed");
        if (feed && feed.scrollIntoView) feed.scrollIntoView({ behavior: "smooth", block: "start", inline: "nearest" });
    }
}

function dismissSyncBanner() {
    const banner = document.getElementById("sync-review-banner");
    if (banner) banner.classList.add("hidden");
}

// Toggle the "showing batch N new" chip that appears while a sync batch filter is active.
function renderReviewBatchChip() {
    let chip = document.getElementById("review-batch-chip");
    const active = !!state.reviewBatchId;
    if (!active && !chip) return;
    if (!active && chip) { chip.remove(); return; }
    if (active && !chip) {
        const container = document.getElementById("feed-tabs-container");
        if (!container) return;
        chip = document.createElement("span");
        chip.id = "review-batch-chip";
        chip.className = "review-batch-chip";
        container.prepend(chip);
    }
    const pending = (state.jobs || []).filter(j => j.sync_batch_id === state.reviewBatchId).length;
    chip.innerHTML = `📥 Reviewing last sync (${pending}) <button onclick="clearReviewBatch()" title="Clear filter">✕</button>`;
}

function clearReviewBatch() {
    state.reviewBatchId = null;
    renderReviewBatchChip();
    applyJobFilters();
}

async function fetchResume() {
    try {
        const resAll = await fetch(`${API_BASE}/api/resumes`);
        if (resAll.ok) {
            state.resumes = await resAll.json();
        } else {
            state.resumes = [];
        }

        const resActive = await fetch(`${API_BASE}/api/resume`);
        if (resActive.ok) {
            state.resume = await resActive.json();
        } else {
            state.resume = null;
        }
        renderResumeDetails();
    } catch (e) {
        console.log("No active resume yet.");
        state.resume = null;
        renderResumeDetails();
    }
}

// -------------------------------------------------------------
// KPI Stats Calculation
// -------------------------------------------------------------
function updateKPIStats(filteredJobs) {
    const list = Array.isArray(filteredJobs) ? filteredJobs : state.jobs;
    const active = list.filter(j => ["To Apply", "Applied", "Screening", "Interview Scheduling", "Interview", "Offered"].includes(j.status)).length;
    const highMatches = list.filter(j => (j.match_score || 0) >= 70).length;
    const ghost = list.filter(j => j.is_ghost_job).length;
    const genuine = list.filter(j => !j.is_ghost_job).length;

    const elActive = document.getElementById("stat-active");
    const elHigh = document.getElementById("stat-high-match");
    const elGhost = document.getElementById("stat-ghost");
    const elGen = document.getElementById("stat-genuine");

    if (elActive) elActive.innerText = active;
    if (elHigh) elHigh.innerText = highMatches;
    if (elGhost) elGhost.innerText = ghost;
    if (elGen) elGen.innerText = genuine;
    updateSkillsInsights();
}

// -------------------------------------------------------------
// Skills Insights: ranked resume gaps across scored jobs
// -------------------------------------------------------------
let skillsInsightsFetchedAt = 0;

async function updateSkillsInsights(force = false) {
    const gapsEl = document.getElementById("skills-insights-gaps");
    const metaEl = document.getElementById("skills-insights-meta");
    if (!gapsEl) return;
    const now = Date.now();
    if (!force && now - skillsInsightsFetchedAt < 60000) return; // max once per minute
    try {
        const res = await fetch(`${API_BASE}/api/insights/skills`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        skillsInsightsFetchedAt = now;
        if (metaEl) {
            metaEl.innerText = `${data.total_scored} AI-scored jobs · ${data.rows_with_gaps} with gap data`;
        }
        if (!data.gaps || data.gaps.length === 0) {
            gapsEl.innerHTML = `<span class="insights-empty">No gap data yet — score jobs with full descriptions first.</span>`;
            return;
        }
        gapsEl.innerHTML = data.gaps.map(g => {
            const pct = Math.round((g.share || 0) * 100);
            const alpha = (0.08 + (g.share || 0) * 0.45).toFixed(2);
            const border = Math.min(0.9, 0.08 + (g.share || 0) * 0.45 + 0.15).toFixed(2);
            const sample = (g.sample_job_ids && g.sample_job_ids[0]) || '';
            return `<span class="insight-pill" style="background:rgba(99,102,241,${alpha});border-color:rgba(99,102,241,${border})" title="${pct}% of scored jobs · ${g.count} job${g.count === 1 ? '' : 's'}${sample ? ` · sample job #${sample}` : ''}">${escapeHTML(g.skill)}<span class="insight-pill-count">${g.count}</span></span>`;
        }).join("");
    } catch {
        if (gapsEl) gapsEl.innerHTML = `<span class="insights-empty">Skills insights unavailable.</span>`;
    }
}

// -------------------------------------------------------------
// Target Role & Title Semantic Expansion Matching
// -------------------------------------------------------------
const ROLE_EXPANSIONS = {
    'principal engineer': ['principal software engineer', 'principal engineer', 'principal architect', 'principal staff engineer', 'principal systems engineer', 'principal backend engineer', 'principal sde', 'principal member of technical staff', 'principal mts', 'principal solutions architect', 'principal cloud engineer'],
    'staff software engineer': ['staff software engineer', 'staff engineer', 'staff backend engineer', 'staff systems engineer', 'staff infra engineer', 'staff developer', 'staff sde', 'senior staff engineer', 'senior staff software engineer', 'staff member of technical staff', 'staff mts', 'staff architect', 'staff platform engineer'],
    'senior staff software engineer': ['senior staff software engineer', 'senior staff engineer', 'senior staff developer', 'senior staff sde', 'senior staff architect'],
    'staff engineer': ['staff engineer', 'staff software engineer', 'staff backend engineer', 'staff systems engineer', 'senior staff engineer', 'staff platform engineer', 'staff infra'],
    'software engineer': ['software engineer', 'software development engineer', 'sde', 'developer', 'engineer', 'backend engineer', 'full stack engineer', 'frontend engineer', 'systems engineer', 'mts', 'member of technical staff'],
    'backend engineer': ['backend engineer', 'back-end engineer', 'backend developer', 'server engineer', 'systems engineer', 'software engineer, backend', 'backend software engineer', 'platform engineer', 'distributed systems'],
    'full stack': ['full stack', 'fullstack', 'full-stack', 'full stack engineer', 'full stack developer'],
    'lead engineer': ['lead engineer', 'lead software engineer', 'tech lead', 'technical lead', 'lead backend engineer', 'team lead', 'lead architect'],
    'technical lead': ['technical lead', 'tech lead', 'lead engineer', 'lead software engineer', 'lead developer', 'team lead']
};

function normalizeRoleText(text) {
    return (text || '').toLowerCase().replace(/[^a-z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
}

function matchesTargetRole(jobTitle, jobDescription, targetRoles) {
    if (!targetRoles || targetRoles.length === 0) return true;
    
    const normTitle = normalizeRoleText(jobTitle);
    const normDesc = normalizeRoleText(jobDescription || '');
    const titleWords = new Set(normTitle.split(' '));

    for (const rawTarget of targetRoles) {
        const normTarget = normalizeRoleText(rawTarget);
        if (!normTarget) continue;

        // 1. Direct exact substring match
        if (normTitle.includes(normTarget)) return true;

        // 2. Synonyms / Role expansion match
        const expansions = ROLE_EXPANSIONS[normTarget] || [];
        for (const exp of expansions) {
            if (normTitle.includes(exp)) return true;
        }

        // 3. Token-based word set matching (all non-stop words present in title)
        const targetWords = normTarget.split(' ').filter(w => !['and', 'or', 'the', 'in', 'at', 'of', 'for'].includes(w));
        if (targetWords.length > 0 && targetWords.every(w => titleWords.has(w) || normTitle.includes(w))) {
            return true;
        }

        // 4. Role Level + Technical Discipline Match
        const levels = ['principal', 'senior staff', 'staff', 'lead', 'architect', 'director', 'head', 'vp', 'vice president', 'distinguished'];
        const disciplines = ['engineer', 'software', 'backend', 'developer', 'architect', 'systems', 'platform', 'infra', 'infrastructure', 'ai', 'ml', 'cloud', 'sre', 'devops'];

        const targetHasLevel = levels.find(lvl => normTarget.includes(lvl));
        const titleHasLevel = levels.find(lvl => normTitle.includes(lvl));

        if (targetHasLevel && titleHasLevel) {
            const levelMatches = (targetHasLevel === titleHasLevel) || 
                (targetHasLevel.includes('staff') && titleHasLevel.includes('staff')) ||
                (targetHasLevel.includes('principal') && titleHasLevel.includes('principal'));
            if (levelMatches) {
                const targetHasDisc = disciplines.some(fn => normTarget.includes(fn));
                const titleHasDisc = disciplines.some(fn => normTitle.includes(fn));
                if (!targetHasDisc || titleHasDisc) {
                    return true;
                }
            }
        }

        // 5. Description excerpt check
        if (normDesc && normDesc.includes(normTarget)) {
            return true;
        }
    }

    return false;
}

// -------------------------------------------------------------
// Job Feed & Filter Rendering
// -------------------------------------------------------------
function updateFeedTabCounts() {
    const newCountEl = document.getElementById("feed-count-new");
    const savedCountEl = document.getElementById("feed-count-shortlisted");
    const appliedCountEl = document.getElementById("feed-count-applied");
    const dismissedCountEl = document.getElementById("feed-count-dismissed");

    let cNew = 0, cSaved = 0, cApplied = 0, cDismissed = 0;

    const query = (document.getElementById("job-search-input")?.value || "").toLowerCase();
    const minScore = parseFloat(document.getElementById("score-filter")?.value || "0");
    const targetRoles = state.targetRoles.map(t => t.toLowerCase().trim()).filter(Boolean);
    const targetCountry = (state.targetCountry || "all").toLowerCase().trim();
    const targetWorkMode = (state.targetWorkMode || "all").toLowerCase().trim();

    state.jobs.forEach(j => {
        const s = j.status || "To Apply";

        const matchesQuery = !query || 
            j.title.toLowerCase().includes(query) || 
            (j.company_name && j.company_name.toLowerCase().includes(query)) ||
            (j.description && j.description.toLowerCase().includes(query));

        const matchesScore = (j.match_score || 0) >= minScore;
        const matchesTitles = !state.criteriaFilterActive || matchesTargetRole(j.title, j.description, targetRoles);
        const matchesLocation = !state.criteriaFilterActive || isJobLocationMatch(j.location, j.title, targetCountry, state.targetCities, targetWorkMode);

        let matchesWorkMode = true;
        if (state.criteriaFilterActive && targetWorkMode !== "all") {
            const jLoc = (j.location || "").toLowerCase();
            const jTitle = j.title.toLowerCase();
            if (targetWorkMode === "remote") {
                matchesWorkMode = jLoc.includes("remote") || jTitle.includes("remote");
            } else if (targetWorkMode === "hybrid") {
                matchesWorkMode = jLoc.includes("hybrid");
            } else if (targetWorkMode === "onsite") {
                matchesWorkMode = !jLoc.includes("remote");
            }
        }

        if (matchesQuery && matchesScore && matchesTitles && matchesLocation && matchesWorkMode) {
            if (s === "Not Interested" || s === "Ignored") {
                cDismissed++;
            } else if (s === "Shortlisted" || s === "Saved") {
                cSaved++;
            } else if (s === "To Apply") {
                cNew++;
            } else if (["Applied", "Screening", "Interview Scheduling", "Interview", "Offered"].includes(s)) {
                cApplied++;
            }
        }
    });

    if (newCountEl) newCountEl.innerText = cNew;
    if (savedCountEl) savedCountEl.innerText = cSaved;
    if (appliedCountEl) appliedCountEl.innerText = cApplied;
    if (dismissedCountEl) dismissedCountEl.innerText = cDismissed;
}

function setFeedTab(tabName) {
    state.feedTab = tabName;
    document.querySelectorAll(".feed-tab-btn").forEach(btn => {
        btn.classList.toggle("active", btn.getAttribute("data-feed-tab") === tabName);
    });
    applyJobFilters();
}

function setSourceFilter(value) {
    state.sourceFilter = value || "all";
    // Scoping to a batch is more specific, so it takes precedence; drop it when re-filtering by source.
    state.reviewBatchId = null;
    renderReviewBatchChip();
    applyJobFilters();
}

function isJobLocationMatch(jLoc, jTitle, targetCountry, targetCities, targetWorkMode) {
    const loc = (jLoc || "").toLowerCase().trim();
    const title = (jTitle || "").toLowerCase().trim();
    const combined = `${title} ${loc}`;

    const cities = (targetCities || []).map(c => c.toLowerCase().trim()).filter(Boolean);
    const countryKey = (targetCountry || "all").toLowerCase().trim();

    // 1. Direct city & regional tech hub check
    if (cities.length > 0) {
        for (const c of cities) {
            if (c === "remote") continue;
            if (loc.includes(c)) return true;
            if ((c === "bengaluru" || c === "bangalore") && (loc.includes("bengaluru") || loc.includes("bangalore") || loc.includes("karnataka") || loc.includes("blr"))) return true;
            if ((c === "hyderabad" || c === "hyd") && (loc.includes("hyderabad") || loc.includes("telangana") || loc.includes("hyd"))) return true;
            if ((c === "pune") && (loc.includes("pune") || loc.includes("maharashtra"))) return true;
            if ((c === "delhi ncr" || c === "delhi") && (loc.includes("delhi") || loc.includes("noida") || loc.includes("gurgaon") || loc.includes("gurugram") || loc.includes("ncr"))) return true;
            if ((c === "mumbai") && (loc.includes("mumbai") || loc.includes("maharashtra") || loc.includes("bombay"))) return true;
            if ((c === "chennai") && (loc.includes("chennai") || loc.includes("tamil nadu") || loc.includes("madras"))) return true;
            if ((c === "san francisco" || c === "sf") && (loc.includes("san francisco") || loc.includes("sf") || loc.includes("bay area") || loc.includes("california") || loc.includes("ca"))) return true;
            if ((c === "new york" || c === "nyc") && (loc.includes("new york") || loc.includes("nyc") || loc.includes("ny"))) return true;
            if ((c === "seattle") && (loc.includes("seattle") || loc.includes("washington") || loc.includes("wa"))) return true;
            if ((c === "austin") && (loc.includes("austin") || loc.includes("texas") || loc.includes("tx"))) return true;
            if ((c === "london") && (loc.includes("london") || loc.includes("uk") || loc.includes("united kingdom"))) return true;
        }
    }

    // 2. Direct country check
    if (countryKey && countryKey !== "all") {
        const countryEntry = COUNTRIES_HUBS_DATA[targetCountry] || COUNTRIES_HUBS_DATA[countryKey];
        const countryName = countryEntry ? countryEntry.name.toLowerCase() : countryKey;
        const hubs = countryEntry ? countryEntry.hubs.map(h => h.toLowerCase()) : [];

        if (loc.includes(countryName) || hubs.some(h => loc.includes(h))) {
            return true;
        }
        if (countryKey === "india" && (loc.includes("apac") || loc.includes("south asia") || loc.includes("india"))) {
            return true;
        }
    }

    // 3. Remote Handling
    const isRemote = combined.includes("remote") || combined.includes("worldwide") || combined.includes("global") || combined.includes("anywhere") || combined.includes("distributed") || combined.includes("all-remote");
    if (isRemote) {
        if (targetWorkMode === "onsite") return false;

        const isTrulyGlobal = combined.includes("worldwide") || combined.includes("global") || combined.includes("anywhere") || combined.includes("all-remote");

        // Foreign restriction check if country is set
        if (countryKey && countryKey !== "all") {
            const foreignIndicators = [
                { key: "united states", matches: ["united states", "usa", "amer", "north america", "san francisco", "seattle", "new york", "austin", "boston", "chicago", "los angeles", "california"] },
                { key: "canada", matches: ["canada", "toronto", "vancouver", "montreal", "ottawa", "calgary", "waterloo"] },
                { key: "united kingdom", matches: ["united kingdom", "uk", "u.k.", "london", "manchester", "scotland", "edinburgh"] },
                { key: "poland", matches: ["poland", "polska", "warsaw", "krakow", "wroclaw"] },
                { key: "germany", matches: ["germany", "deutschland", "berlin", "munich", "frankfurt"] },
                { key: "europe", matches: ["europe", "emea", "eu"] }
            ];

            let hasForeignRestriction = false;
            for (const item of foreignIndicators) {
                if (countryKey !== item.key && !countryKey.includes(item.key) && !item.key.includes(countryKey)) {
                    for (const m of item.matches) {
                        if (loc.includes(` ${m} `) || loc.includes(`, ${m}`) || loc.includes(`,${m}`) || loc.includes(`${m},`) || loc.includes(`(${m})`) || loc.includes(`- ${m}`) || loc.includes(`remote, ${m}`) || loc.startsWith(`${m} `) || loc.endsWith(` ${m}`)) {
                            hasForeignRestriction = true;
                            break;
                        }
                    }
                    if (hasForeignRestriction) break;
                }
            }

            if (hasForeignRestriction) {
                return false;
            }
        }

        const wantsRemote = (targetWorkMode === "remote" || targetWorkMode === "all" || !targetWorkMode) || cities.includes("remote");
        if (wantsRemote || isTrulyGlobal) {
            return true;
        }
    }

    if (cities.length === 0 && (countryKey === "all" || !countryKey)) {
        return true;
    }

    return false;
}

function applyJobFilters() {
    updateFeedTabCounts();
    renderReviewBatchChip();

    const query = (document.getElementById("job-search-input")?.value || "").toLowerCase();
    const minScore = parseFloat(document.getElementById("score-filter")?.value || "0");
    const sourceVal = (state.sourceFilter || "all").toLowerCase();

    const targetRoles = state.targetRoles.map(t => t.toLowerCase().trim()).filter(Boolean);
    const targetCountry = (state.targetCountry || "all").toLowerCase().trim();
    const targetWorkMode = (state.targetWorkMode || "all").toLowerCase().trim();

    const filtered = state.jobs.filter(j => {
        const jStatus = j.status || "To Apply";

        // Sync batch review scope (narrowest, wins over tabs)
        if (state.reviewBatchId) {
            return j.sync_batch_id === state.reviewBatchId;
        }

        // Source filter (LinkedIn / Direct / Email)
        let matchesSource = true;
        if (sourceVal !== "all") {
            const st = (j.source_type || "Direct").toLowerCase();
            if (sourceVal === "linkedin") matchesSource = st === "linkedin";
            else if (sourceVal === "email") matchesSource = st === "email";
            else if (sourceVal === "direct") matchesSource = st === "direct";
        }
        if (!matchesSource) return false;

        // Tab buckets: New = unactioned, Saved = shortlist, Applied = live pipeline, Dismissed.
        let matchesTab = true;
        if (state.feedTab === "all") {
            matchesTab = jStatus === "To Apply";
        } else if (state.feedTab === "Shortlisted") {
            matchesTab = jStatus === "Shortlisted" || jStatus === "Saved";
        } else if (state.feedTab === "Applied") {
            matchesTab = ["Applied", "Screening", "Interview Scheduling", "Interview", "Offered"].includes(jStatus);
        } else if (state.feedTab === "Not Interested") {
            matchesTab = jStatus === "Not Interested" || jStatus === "Ignored";
        }

        const matchesQuery = !query || 
            j.title.toLowerCase().includes(query) || 
            (j.company_name && j.company_name.toLowerCase().includes(query)) ||
            (j.description && j.description.toLowerCase().includes(query));

        const matchesScore = (j.match_score || 0) >= minScore;

        // Target Preferences (Roles, Location, Work Mode)
        const matchesTitles = !state.criteriaFilterActive || matchesTargetRole(j.title, j.description, targetRoles);
        const matchesLocation = !state.criteriaFilterActive || isJobLocationMatch(j.location, j.title, state.targetCountry, state.targetCities, targetWorkMode);

        let matchesWorkMode = true;
        if (state.criteriaFilterActive && targetWorkMode !== "all") {
            const jLoc = (j.location || "").toLowerCase();
            const jTitle = j.title.toLowerCase();
            if (targetWorkMode === "remote") {
                matchesWorkMode = jLoc.includes("remote") || jTitle.includes("remote");
            } else if (targetWorkMode === "hybrid") {
                matchesWorkMode = jLoc.includes("hybrid");
            } else if (targetWorkMode === "onsite") {
                matchesWorkMode = !jLoc.includes("remote");
            }
        }

        return matchesTab && matchesQuery && matchesScore && matchesTitles && matchesLocation && matchesWorkMode;
    });

    updateKPIStats(state.jobs);
    renderJobFeed(filtered);
}

function renderJobFeed(jobs) {
    const feed = document.getElementById("job-feed");
    if (!jobs || jobs.length === 0) {
        feed.innerHTML = `
            <div class="empty-state">
                <div class="empty-icon">🔍</div>
                <p>No matching jobs found in this view. Click "⚡ Scan Feed" or switch filter tabs to see more opportunities.</p>
            </div>
        `;
        return;
    }

    feed.innerHTML = jobs.map(job => {
        // A numeric score is only meaningful when a real analysis produced it. Unscored rows carry
        // match_score=0 as a baseline sentinel, which must not render as "0% Match".
        const hasScore = job.match_scored === true
            && job.match_score !== null && job.match_score !== undefined;
        const score = hasScore ? Math.round(job.match_score) : null;
        let scoreClass = "low";
        if (score !== null && score >= 80) scoreClass = "high";
        else if (score !== null && score >= 60) scoreClass = "medium";
        const scoreTitle = !hasScore
            ? "Not yet analyzed"
            : "AI match score";

        const recMap = {
            apply: { label: "Apply", cls: "rec-apply" },
            apply_with_caution: { label: "Caution", cls: "rec-caution" },
            skip: { label: "Skip", cls: "rec-skip" },
        };
        const rec = recMap[job.apply_recommendation];
        const recBadge = rec
            ? `<span class="rec-badge ${rec.cls}" title="Requirement-coverage recommendation${job.match_band ? ` — ${job.match_band} match` : ''}">${rec.label}${job.match_band ? ` · ${job.match_band}` : ''}</span>`
            : '';

        const compName = job.company_name || 'Direct';
        const initial = compName.trim().charAt(0).toUpperCase();

        const ghostBadge = job.is_ghost_job 
            ? `<span class="badge ghost" title="Flagged as potential ghost listing">${svgIcon("alert", "icon icon-sm")} Ghost risk</span>`
            : `<span class="badge verified" title="Verified active direct posting">${svgIcon("shield", "icon icon-sm")} Genuine</span>`;

        const tailoredBadge = (job.cover_letter_draft && job.cover_letter_draft.length > 20)
            ? `<span class="tailored-badge" title="AI tailored cover letter and resume points ready">${svgIcon("spark", "icon icon-sm")} Tailored</span>`
            : '';

        const syncBadge = job.sync_batch_id
            ? `<span class="sync-new-badge" title="New from your last LinkedIn sync — not yet reviewed">${svgIcon("download", "icon icon-sm")} New from sync</span>`
            : '';

        const isChecked = state.selectedJobIds.has(job.id);
        const postedDate = job.created_at ? formatDate(job.created_at) : 'Recently';
        const statusSlug = (job.status || 'To Apply').toLowerCase().replace(/\s+/g, '-');
        const isShortlisted = job.status === "Shortlisted" || job.status === "Saved";
        const isDismissed = job.status === "Not Interested" || job.status === "Ignored";
        const isApplied = ["Applied", "Screening", "Interview Scheduling", "Interview", "Offered", "Rejected", "Closed", "Withdrawn"].includes(job.status);

        const statusLabels = {
            Shortlisted: "Shortlisted", Saved: "Shortlisted", Applied: "Applied",
            Screening: "Screening", "Interview Scheduling": "Scheduling", Interview: "Interview",
            Offered: "Offer", Rejected: "Rejected", Closed: "Closed", Withdrawn: "Withdrawn",
            "Not Interested": "Dismissed", Ignored: "Dismissed"
        };
        const statusPill = statusLabels[job.status]
            ? `<span class="status-pill status-${statusSlug}">${statusLabels[job.status]}</span>`
            : '';
        const provenanceBadge = job.description_source === "email_snippet"
            ? `<span class="badge warning" title="Tracked from an application email; the stored score is not based on a full job description.">No JD</span>`
            : (job.score_input_stale
                ? `<span class="badge warning" title="Stored score predates the current JD, resume version, or scoring engine.">Score stale</span>`
                : '');
        // One secondary badge only: provenance first, then sync, recommendation, tailoring.
        const extraBadge = provenanceBadge
            || (job.sync_batch_id ? syncBadge : (recBadge || tailoredBadge));

        return `
            <div class="job-card ${isChecked ? 'selected' : ''} ${isShortlisted ? 'shortlisted' : ''} ${isDismissed ? 'not-interested' : ''}" data-job-id="${job.id}" tabindex="0">
                <div class="job-card-select-wrapper">
                    <input type="checkbox" class="job-select-chk" ${isChecked ? 'checked' : ''} onchange="toggleJobSelection(${job.id}, this.checked)">
                </div>
                <div class="company-avatar-badge">${initial}</div>
                <div class="job-info-main">
                    <div class="job-title-row">
                        <h4>${escapeHTML(job.title)}</h4>
                        <span class="company-name-pill">${escapeHTML(compName)}</span>
                        ${statusPill}
                        ${ghostBadge}
                        ${extraBadge}
                    </div>
                    <div class="job-meta-row">
                        <span class="job-meta-item">${svgIcon("pin")} ${escapeHTML(job.location || 'Remote / Various')}</span>
                        <span class="job-meta-item">${svgIcon("cash")} ${escapeHTML(job.salary_range || 'Competitive')}</span>
                        <span class="job-meta-item">${svgIcon("calendar")} ${postedDate}</span>
                        <span class="job-meta-item">${svgIcon("link")} ${escapeHTML(job.source || 'Direct Portal')}</span>
                    </div>
                </div>

                <div class="job-actions-right">
                    <div class="match-pill ${scoreClass}" title="${scoreTitle}">
                        ${hasScore ? `${score}%` : '—'}
                    </div>
                    ${isDismissed ? `
                        <button class="btn btn-outline btn-sm" onclick="restoreJob(${job.id}, event)" title="Restore to the New bucket">
                            ${svgIcon("sync")} Restore
                        </button>
                    ` : `
                        <button class="btn btn-outline btn-sm" onclick="toggleShortlistJob(${job.id}, event)" title="${isShortlisted ? 'Remove from Saved' : 'Save to Shortlist'}">
                            ${svgIcon("star")} ${isShortlisted ? 'Saved' : 'Save'}
                        </button>
                        <button class="btn ${isApplied ? 'btn-outline' : 'btn-primary'} btn-sm" onclick="launchApply(${job.id})" title="${isApplied ? 'Re-open application portal' : 'Apply in your browser'}">
                            ${isApplied ? 'Reopen' : 'Apply'} ${svgIcon("external")}
                        </button>
                    `}
                    <details class="card-menu">
                        <summary class="icon-btn" title="More actions" aria-label="More actions">${svgIcon("more")}</summary>
                        <div class="menu-pop">
                            <button type="button" onclick="tailorJobDirect(${job.id})">${svgIcon("spark")} Tailor with AI</button>
                            <button type="button" onclick="openJobDetailsModal(${job.id})">${svgIcon("doc")} Intel &amp; prep</button>
                            ${isDismissed
                                ? `<button type="button" onclick="restoreJob(${job.id}, event)">${svgIcon("sync")} Restore</button>`
                                : `<button type="button" onclick="dismissJob(${job.id}, event)">${svgIcon("ban")} Dismiss</button>`}
                        </div>
                    </details>
                </div>
            </div>
        `;
    }).join("");

    updateBatchBar();
}

function toggleJobSelection(jobId, isChecked) {
    if (isChecked) {
        state.selectedJobIds.add(jobId);
    } else {
        state.selectedJobIds.delete(jobId);
    }
    updateBatchBar();
}

function clearJobSelection() {
    state.selectedJobIds.clear();
    const chks = document.querySelectorAll(".job-select-chk, #select-all-jobs-chk");
    chks.forEach(c => c.checked = false);
    updateBatchBar();
}

const clearBatchSelection = clearJobSelection;

function updateBatchBar() {
    const bar = document.getElementById("batch-action-bar");
    const countEl = document.getElementById("batch-selected-count");
    const masterChk = document.getElementById("select-all-jobs-chk");
    if (!bar) return;

    const count = state.selectedJobIds.size;
    if (count > 0) {
        bar.classList.remove("hidden");
        if (countEl) countEl.innerHTML = `<strong>${count}</strong> selected`;
    } else {
        bar.classList.add("hidden");
        if (masterChk) masterChk.checked = false;
    }
}

async function bulkTailorSelectedJobs() {
    const ids = Array.from(state.selectedJobIds);
    if (ids.length === 0) {
        showToast("Please select at least one job first.");
        return;
    }

    const optResume = document.getElementById("batch-opt-resume")?.checked ?? true;
    const optCover = document.getElementById("batch-opt-cover")?.checked ?? true;

    showToast(`⚡ Generating custom application materials for ${ids.length} job(s)...`);
    try {
        const res = await fetch(`${API_BASE}/api/jobs/bulk-tailor`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ 
                job_ids: ids,
                include_resume_tailoring: optResume,
                include_cover_letter: optCover,
                include_cold_message: true
            })
        });
        if (!res.ok) throw new Error("Batch tailoring failed");
        const data = await res.json();
        showToast(data.message || "Jobs tailored successfully!");
        await fetchJobs();
        clearJobSelection();
    } catch (e) {
        alert("Failed to tailor selected jobs: " + e.message);
    }
}

async function tailorCurrentModalJob() {
    if (!state.activeJobModal) return;
    const btn = document.getElementById("modal-tailor-btn");
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner" style="width:12px;height:12px;display:inline-block;"></span> Generating...`;
    }

    const optResume = document.getElementById("modal-opt-resume")?.checked ?? true;
    const optCover = document.getElementById("modal-opt-cover")?.checked ?? true;
    const optOutreach = document.getElementById("modal-opt-outreach")?.checked ?? true;

    startFastQueuePolling();
    try {
        const res = await fetch(`${API_BASE}/api/jobs/${state.activeJobModal.id}/tailor`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                include_resume_tailoring: optResume,
                include_cover_letter: optCover,
                include_cold_message: optOutreach
            })
        });
        if (!res.ok) {
            let detail = "Failed to generate application package";
            try { detail = (await res.json()).detail || detail; } catch (_) {}
            throw new Error(detail);
        }
        const updatedJob = await res.json();
        state.activeJobModal = updatedJob;
        
        // Update state.jobs list
        const idx = state.jobs.findIndex(j => j.id === updatedJob.id);
        if (idx !== -1) state.jobs[idx] = updatedJob;

        // Refresh modal content
        openJobModal(updatedJob);
        showToast("Application materials tailored successfully!");
        applyJobFilters();
    } catch (e) {
        alert("Tailoring failed: " + e.message);
    } finally {
        stopFastQueuePolling();
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `⚡ Generate Materials`;
        }
    }
}

async function bulkApplySelectedJobs() {
    const ids = Array.from(state.selectedJobIds);
    if (ids.length === 0) {
        showToast("Please select at least one job to apply.");
        return;
    }

    const confirmed = confirm(`Open ${ids.length} application(s) in one window, to work through in sequence?`);
    if (!confirmed) return;

    showToast(`🚀 Preparing ${ids.length} application(s)...`);
    startFastQueuePolling();
    try {
        const res = await fetch(`${API_BASE}/api/jobs/bulk-apply`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ job_ids: ids })
        });
        const data = await res.json();
        if (res.ok) {
            const jobs = data.jobs || [];
            const result = await openApplyInBrowser(jobs);
            if (result.ok) {
                showToast(`🚀 Opened ${jobs.length} application tab(s) in one window.`);
            } else {
                openApplyFallback(jobs);
                showToast("Opened the applications and materials (extension not available).");
            }
            await fetchJobs();
            clearJobSelection();
        } else {
            showToast(`⚠️ ${data.detail || data.message || "Failed to prepare bulk application"}`);
        }
    } catch (e) {
        showToast("⚠️ Could not connect to agent backend.");
    } finally {
        stopFastQueuePolling();
    }
}

async function bulkSetStatus(newStatus) {
    if (!newStatus) return;
    const ids = Array.from(state.selectedJobIds);
    if (ids.length === 0) {
        showToast("Please select at least one job.");
        return;
    }

    try {
        const res = await fetch(`${API_BASE}/api/jobs/bulk-status`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ job_ids: ids, status: newStatus })
        });
        if (!res.ok) throw new Error("Batch status update failed");
        const data = await res.json();
        showToast(data.message);
        await fetchJobs();
        clearJobSelection();
    } catch (e) {
        alert("Failed to update status: " + e.message);
    }
}

async function tailorJobDirect(jobId) {
    showToast("⚡ Generating tailored cover letter & ATS points with AI...");
    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/tailor`, { method: "POST" });
        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.detail || "Tailoring failed");
        }
        const updated = await res.json();
        const idx = state.jobs.findIndex(j => j.id === jobId);
        if (idx !== -1) state.jobs[idx] = updated;
        showToast("Application materials tailored successfully!");
        applyJobFilters();
        openJobDetailsModal(jobId);
    } catch (e) {
        alert(e.message);
    }
}

// -------------------------------------------------------------
// Application Tracker View
// -------------------------------------------------------------
// Stage chips are multi-select over the canonical status set, so adding a status needs no new
// branch here — only an entry in TRACKER_STATUSES.
function trackerChipStatuses() {
    const extra = [];
    (state.jobs || []).forEach(job => {
        const status = normalizeTrackerStatus(job.status);
        if (status && !TRACKER_STATUSES.includes(status) && !extra.includes(status)) {
            extra.push(status);
        }
    });
    return [...TRACKER_STATUSES, ...extra];
}

function renderTrackerChips() {
    const container = document.getElementById("tracker-status-chips");
    if (!container) return;
    const selected = state.trackerStatuses;
    container.innerHTML = trackerChipStatuses().map(status => `
        <button type="button" class="status-chip" data-status="${escapeHTML(status)}"
                aria-pressed="${selected.includes(status) ? "true" : "false"}">
            ${escapeHTML(status)} <span class="chip-count" data-count-for="${escapeHTML(status)}">0</span>
        </button>
    `).join("");
    renderTrackerChipCounts();
}

function renderTrackerChipCounts() {
    const container = document.getElementById("tracker-status-chips");
    if (!container) return;
    const counts = {};
    (state.jobs || []).forEach(job => {
        const status = normalizeTrackerStatus(job.status);
        counts[status] = (counts[status] || 0) + 1;
    });
    container.querySelectorAll(".chip-count").forEach(el => {
        el.innerText = counts[el.getAttribute("data-count-for")] || 0;
    });
}

function persistTrackerStatuses() {
    try {
        localStorage.setItem(TRACKER_STATUSES_STORAGE_KEY, JSON.stringify(state.trackerStatuses));
    } catch (e) {
        // Storage unavailable: the selection still works for this session.
    }
}

function setTrackerStatuses(statuses) {
    state.trackerStatuses = statuses.map(normalizeTrackerStatus);
    persistTrackerStatuses();
    persistTrackerUiState();
    renderTrackerChips();
    renderTrackerList();
}

function toggleTrackerStatus(status) {
    const selected = state.trackerStatuses.slice();
    const idx = selected.indexOf(status);
    if (idx === -1) selected.push(status);
    else selected.splice(idx, 1);
    setTrackerStatuses(selected);
}

const TRACKER_COLUMNS = [
    { key: "Shortlisted", label: "Saved", statuses: ["Shortlisted", "Saved"] },
    { key: "Applied", label: "Applied", statuses: ["Applied"] },
    { key: "Screening", label: "Screening", statuses: ["Screening"] },
    { key: "Interview", label: "Interviewing", statuses: ["Interview", "Interview Scheduling"] },
    { key: "Offered", label: "Offer", statuses: ["Offered"] },
    { key: "Rejected", label: "Rejected", statuses: ["Rejected"] },
    { key: "Closed", label: "Closed", statuses: ["Closed", "Withdrawn"] },
];
const TRACKER_COLUMNS_KEY = "job_agent_tracker_columns";
const TRACKER_COLUMNS_VERSION_KEY = "job_agent_tracker_columns_v2";

function loadTrackerColumns() {
    try {
        const raw = JSON.parse(localStorage.getItem(TRACKER_COLUMNS_KEY) || "null");
        if (Array.isArray(raw) && raw.length) {
            // One-time migration: Rejected used to be folded into Closed. Add it to saved
            // selections once, then respect the operator's choice afterwards.
            if (!localStorage.getItem(TRACKER_COLUMNS_VERSION_KEY)) {
                if (!raw.includes("Rejected")) raw.push("Rejected");
                localStorage.setItem(TRACKER_COLUMNS_KEY, JSON.stringify(raw));
                localStorage.setItem(TRACKER_COLUMNS_VERSION_KEY, "1");
            }
            return raw;
        }
    } catch (e) {
        // Storage unavailable or malformed: fall back to all columns.
    }
    return null;
}

function trackerVisibleColumns() {
    const all = TRACKER_COLUMNS.map(c => c.key);
    const stored = Array.isArray(state.trackerVisibleColumns)
        ? state.trackerVisibleColumns.filter(k => all.includes(k))
        : [];
    return stored.length ? all.filter(k => stored.includes(k)) : all;
}

function toggleTrackerColumn(key, checked) {
    const all = TRACKER_COLUMNS.map(c => c.key);
    let visible = trackerVisibleColumns();
    if (checked) {
        if (!visible.includes(key)) visible.push(key);
    } else {
        visible = visible.filter(k => k !== key);
        if (!visible.length) {
            showToast("Keep at least one column visible.");
            renderTrackerList();
            return;
        }
    }
    state.trackerVisibleColumns = all.filter(k => visible.includes(k));
    try {
        localStorage.setItem(TRACKER_COLUMNS_KEY, JSON.stringify(state.trackerVisibleColumns));
    } catch (e) {
        // Session-only when storage is unavailable.
    }
    persistTrackerUiState();
    renderTrackerList();
    fetchTrackerJobs();
}

function applyTrackerUiState(ui) {
    // Server profile is the source of truth; localStorage stays the first-paint cache.
    if (!ui || typeof ui !== "object") return;
    const all = TRACKER_COLUMNS.map(c => c.key);
    if (Array.isArray(ui.tracker_columns) && ui.tracker_columns.length) {
        const columns = all.filter(k => ui.tracker_columns.includes(k));
        if (columns.length) {
            state.trackerVisibleColumns = columns;
            try {
                localStorage.setItem(TRACKER_COLUMNS_KEY, JSON.stringify(columns));
            } catch (e) {
                // Session-only when storage is unavailable.
            }
        }
    }
    if (Array.isArray(ui.tracker_statuses) && ui.tracker_statuses.length) {
        state.trackerStatuses = ui.tracker_statuses.map(normalizeTrackerStatus);
        persistTrackerStatuses();
    }
    // One-time upgrade for selections that only ever lived in localStorage.
    const hasServerColumns = Array.isArray(ui.tracker_columns) && ui.tracker_columns.length > 0;
    const hasLocalColumns = Array.isArray(state.trackerVisibleColumns) && state.trackerVisibleColumns.length > 0;
    if (!hasServerColumns && hasLocalColumns) persistTrackerUiState();
    renderTrackerChips();
    renderTrackerList();
}

let _trackerUiPersistTimer = null;
function persistTrackerUiState() {
    // Debounced: localStorage already holds the value, this syncs the server profile so the
    // selection survives a port change, a private window, or another browser.
    if (_trackerUiPersistTimer) clearTimeout(_trackerUiPersistTimer);
    _trackerUiPersistTimer = setTimeout(async () => {
        try {
            await fetch(`${API_BASE}/api/preferences`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    ui: {
                        tracker_columns: state.trackerVisibleColumns || [],
                        tracker_statuses: state.trackerStatuses || [],
                    },
                }),
            });
        } catch (e) {
            // Offline: localStorage still carries the selection; the next toggle retries.
        }
    }, 700);
}

let trackerFetchSeq = 0;

function trackerColumnCount(key) {
    const col = TRACKER_COLUMNS.find(c => c.key === key);
    if (!col) return 0;
    if (state.trackerCounts) {
        return col.statuses.reduce((sum, status) => sum + (state.trackerCounts[status] || 0), 0);
    }
    // Counts endpoint unavailable: visible columns can still be counted from the board's own
    // (fresh, filtered) fetch. Hidden columns are genuinely unknown, so return null rather than
    // a plausible-looking number from the feed's stale, row-capped snapshot.
    if (!trackerVisibleColumns().includes(key)) return null;
    const source = state.trackerJobs || state.jobs || [];
    return source.filter(job => col.statuses.includes(job.status)).length;
}

function renderTrackerPills() {
    const row = document.getElementById("tracker-status-pills");
    if (!row) return;
    const visible = trackerVisibleColumns();
    const pills = TRACKER_COLUMNS.map(col => {
        const isVisible = visible.includes(col.key);
        const count = trackerColumnCount(col.key);
        const unknown = count === null;
        return `
            <button type="button" class="tracker-pill ${isVisible ? "is-visible" : "is-hidden"} ${unknown ? "is-unknown" : ""}"
                data-column="${col.key}" aria-pressed="${isVisible}"
                onclick="toggleTrackerColumn('${col.key}', ${!isVisible})"
                title="${unknown ? "Count unavailable — retry the tracker" : `${isVisible ? "Hide" : "Show"} ${col.label} column`}">
                <span class="tracker-pill-count">${unknown ? "—" : count}</span>
                <span class="tracker-pill-label">${col.label}</span>
                ${svgIcon(isVisible ? "eye" : "eye-off", "icon icon-sm")}
            </button>
        `;
    }).join("");
    const warning = state.trackerCountsError
        ? `<span class="tracker-counts-warning" title="The counts endpoint failed; hidden-column totals are unknown.">
               ${svgIcon("alert", "icon icon-sm")} Counts unavailable
           </span>`
        : "";
    row.innerHTML = pills + warning;
}

async function fetchTrackerCounts() {
    try {
        const res = await fetch(`${API_BASE}/api/jobs/counts`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        state.trackerCounts = data.counts || {};
        state.trackerCountsError = false;
    } catch (e) {
        console.error("Failed to fetch tracker counts", e);
        state.trackerCounts = null;
        state.trackerCountsError = true;
    }
    renderTrackerPills();
}

async function fetchTrackerJobs() {
    const seq = ++trackerFetchSeq;
    const all = TRACKER_COLUMNS.map(c => c.key);
    const visible = trackerVisibleColumns();
    if (visible.length === all.length && !state.trackerCountsError) {
        state.trackerJobs = null;
        renderTrackerList();
        return;
    }
    const statuses = TRACKER_COLUMNS
        .filter(c => visible.includes(c.key))
        .flatMap(c => c.statuses);
    try {
        const res = await fetch(`${API_BASE}/api/jobs?statuses=${encodeURIComponent(statuses.join(","))}&limit=5000`);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await res.json();
        // A later toggle already issued a newer request; this response is stale.
        if (seq !== trackerFetchSeq) return;
        state.trackerJobs = data;
    } catch (e) {
        if (seq !== trackerFetchSeq) return;
        console.error("Failed to fetch tracker jobs", e);
        // Fall back to the full in-memory list rather than blanking the board.
        state.trackerJobs = null;
    }
    renderTrackerList();
}

function openTrackerCard(event, jobId) {
    if (Date.now() - (state.trackerDragEndedAt || 0) < 250) return;
    if (event.target.closest("button, a, summary, input, select, textarea, label")) return;
    openJobDetailsModal(jobId);
}

function renderTrackerList() {
    const board = document.getElementById("tracker-list");
    if (!board) return;

    const visible = trackerVisibleColumns();
    renderTrackerPills();
    const columns = TRACKER_COLUMNS.filter(col => visible.includes(col.key));
    const source = state.trackerJobs || state.jobs || [];

    const byColumn = {};
    TRACKER_COLUMNS.forEach(col => { byColumn[col.key] = []; });
    source.forEach(job => {
        const col = TRACKER_COLUMNS.find(c => c.statuses.includes(job.status));
        if (col) byColumn[col.key].push(job);
    });

    board.innerHTML = columns.map(col => {
        const rows = byColumn[col.key];
        const cards = rows.length ? rows.map(job => {
            const hasScore = job.match_scored === true && job.match_score !== null && job.match_score !== undefined;
            const score = hasScore ? `${Math.round(job.match_score)}%` : "—";
            const when = job.applied_at ? formatDate(job.applied_at)
                : (job.updated_at ? formatDate(job.updated_at) : "");
            const noJd = job.description_source === "email_snippet";
            const stale = job.score_input_stale === true;
            const flags = (noJd || stale) ? `
                    <div class="tracker-card-flags">
                        ${noJd ? `<span class="badge warning" title="Tracked from an application email; the stored score is not based on a full job description.">No JD</span>` : ""}
                        ${stale ? `<span class="badge warning" title="Stored score predates the current JD, resume version, or scoring engine.">Score stale</span>` : ""}
                    </div>` : "";
            return `
                <div class="job-card tracker-card" draggable="true" data-job-id="${job.id}" tabindex="0"
                     role="button" onclick="openTrackerCard(event, ${job.id})">
                    <div class="tracker-card-title">${escapeHTML(job.title)}</div>
                    <div class="tracker-card-company">${escapeHTML(job.company_name || "Direct")}</div>
                    ${flags}
                    <div class="tracker-card-foot">
                        <span>${escapeHTML(when)}</span>
                        <span class="tracker-card-score">${score}</span>
                    </div>
                </div>
            `;
        }).join("") : `<div class="tracker-column-empty">No applications</div>`;

        return `
            <div class="tracker-column" data-drop-status="${col.key}">
                <div class="tracker-column-head">
                    <span>${col.label}</span>
                    <span class="tracker-column-count">${rows.length}</span>
                </div>
                <div class="tracker-column-body">${cards}</div>
            </div>
        `;
    }).join("");
}

function refreshTrackerIfVisible() {
    const section = document.getElementById("tracker-section");
    if (!section || section.classList.contains("hidden")) return;
    fetchTrackerCounts().then(fetchTrackerJobs);
}

async function toggleShortlistJob(jobId, e) {
    if (e) e.stopPropagation();
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    const isCurrentlyShortlisted = job.status === "Shortlisted" || job.status === "Saved";
    const newStatus = isCurrentlyShortlisted ? "To Apply" : "Shortlisted";

    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/status`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: newStatus })
        });
        if (!res.ok) throw new Error("Failed to update status");
        job.status = newStatus;
        showToast(newStatus === "Shortlisted" ? "⭐ Saved to Shortlist!" : "Removed from Shortlist");
        applyJobFilters();
        refreshTrackerIfVisible();
    } catch (err) {
        showToast("⚠️ Could not update shortlist: " + err.message);
    }
}

async function dismissJob(jobId, e) {
    if (e) e.stopPropagation();
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/status`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "Not Interested" })
        });
        if (!res.ok) throw new Error("Failed to dismiss job");
        job.status = "Not Interested";
        showToast(`🚫 Dismissed '${job.title}' (hidden from active feed)`);
        applyJobFilters();
        refreshTrackerIfVisible();
        await fetchDismissedPatterns();
    } catch (err) {
        showToast("⚠️ Could not dismiss position: " + err.message);
    }
}

async function restoreJob(jobId, e) {
    if (e) e.stopPropagation();
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/status`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: "To Apply" })
        });
        if (!res.ok) throw new Error("Failed to restore job");
        job.status = "To Apply";
        showToast(`↺ Restored '${job.title}' to active feed`);
        applyJobFilters();
        refreshTrackerIfVisible();
    } catch (err) {
        showToast("⚠️ Could not restore position: " + err.message);
    }
}

async function deleteJob(jobId) {
    if (!confirm("Are you sure you want to permanently delete this job record?")) return;
    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}`, { method: "DELETE" });
        if (res.ok) {
            showToast("Job record removed.");
            await fetchJobs();
        } else {
            showToast("Failed to delete job.");
        }
    } catch (e) {
        console.error("Error deleting job", e);
        showToast("⚠️ Could not delete job: " + e.message);
    }
}

// -------------------------------------------------------------
// Target Companies Management
// -------------------------------------------------------------
// Target Companies Management & Trending Catalog
// -------------------------------------------------------------
function renderTrendingChips() {
    const container = document.getElementById("catalog-chips-container") || document.getElementById("trending-chips-list");
    if (!container) return;

    if (!state.catalog || state.catalog.length === 0) {
        container.innerHTML = `<span style="font-size: 13px; color: var(--text-dim);">Loading recommended direct portals...</span>`;
        return;
    }

    const trackedNames = new Set(state.companies.map(c => c.name.toLowerCase()));

    container.innerHTML = state.catalog.map(item => {
        const isTracked = trackedNames.has(item.name.toLowerCase());
        if (isTracked) {
            return `<button type="button" class="chip-btn tracked" disabled title="Currently monitored">✓ ${escapeHTML(item.name)}</button>`;
        } else {
            return `<button type="button" class="chip-btn" data-action="quick-add-company" data-company="${escapeHTML(item.name)}">➕ ${escapeHTML(item.name)}</button>`;
        }
    }).join("");
}

async function quickAddCompany(name) {
    try {
        const res = await fetch(`${API_BASE}/api/companies`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name })
        });

        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.detail || "Failed to track company");
        }

        showToast(`Tracking ${name} with verified intelligence!`);
        await Promise.all([fetchCompanies(), fetchCompanyCatalog()]);
    } catch (e) {
        alert(e.message);
    }
}

async function seedCompanyCatalog() {
    const btn = document.getElementById("btn-seed-catalog") || document.getElementById("preseed-all-btn");
    if (btn) {
        btn.disabled = true;
        btn.innerText = "⏳ Seeding...";
    }

    try {
        const res = await fetch(`${API_BASE}/api/companies/seed`, { method: "POST" });
        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.detail || "Failed to seed companies");
        }
        const data = await res.json();
        showToast(data.message || "Top tech companies seeded!");
        await Promise.all([fetchCompanies(), fetchCompanyCatalog()]);
    } catch (e) {
        alert("Failed to seed organizations: " + e.message);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = "⭐ Seed Top Tech Orgs";
        }
    }
}
const preseedAllCompanies = seedCompanyCatalog;

async function handleCompanyFileImport(event) {
    const file = event.target.files[0];
    if (!file) return;

    const formData = new FormData();
    formData.append("file", file);

    showToast(`📁 Importing companies from ${file.name}...`);

    try {
        const res = await fetch(`${API_BASE}/api/companies/import`, {
            method: "POST",
            body: formData
        });

        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.detail || "Import failed");
        }

        const data = await res.json();
        showToast(data.message || "Companies imported successfully!");
        await Promise.all([fetchCompanies(), fetchCompanyCatalog()]);
    } catch (e) {
        alert("Failed to import companies: " + e.message);
    } finally {
        event.target.value = "";
    }
}

function toggleAddCompanyForm() {
    const form = document.getElementById("add-company-form");
    const btn = document.getElementById("btn-toggle-add-company");
    if (!form) return;
    const isHidden = form.classList.contains("hidden");
    if (isHidden) {
        form.classList.remove("hidden");
        if (btn) btn.innerHTML = "✕ Close Form";
        const firstInput = document.getElementById("company-name");
        if (firstInput) firstInput.focus();
    } else {
        form.classList.add("hidden");
        if (btn) btn.innerHTML = "➕ Add Company";
    }
}

function setCompanyFilter(filter) {
    state.companyFilter = filter;
    ["all", "direct", "network"].forEach(f => {
        const tab = document.getElementById(`tab-comp-${f}`);
        if (tab) {
            if (f === filter) tab.classList.add("active");
            else tab.classList.remove("active");
        }
    });
    renderCompanies();
}

function setCompanyLayout(layout) {
    state.companyLayout = layout;
    localStorage.setItem("job_agent_company_layout", layout);
    const gridBtn = document.getElementById("btn-company-view-grid");
    const listBtn = document.getElementById("btn-company-view-list");
    if (gridBtn && listBtn) {
        if (layout === "grid") {
            gridBtn.classList.add("active");
            listBtn.classList.remove("active");
        } else {
            listBtn.classList.add("active");
            gridBtn.classList.remove("active");
        }
    }
    renderCompanies();
}

function onCompanySearchChange(e) {
    state.companySearchQuery = (e.target.value || "").trim().toLowerCase();
    renderCompanies();
}

function renderCompanies() {
    const listEl = document.getElementById("companies-list") || document.getElementById("company-list");
    const badgeEl = document.getElementById("companies-count-badge");
    const totalCount = state.companies.length;
    
    // Tab counters
    const directCount = state.companies.filter(c => c.careers_url && c.careers_url.trim().length > 0).length;
    const networkCount = totalCount - directCount;

    if (badgeEl) badgeEl.innerText = `${totalCount} Organizations`;
    const countAllEl = document.getElementById("company-filter-all-count");
    const countDirectEl = document.getElementById("company-filter-direct-count");
    const countNetworkEl = document.getElementById("company-filter-network-count");
    if (countAllEl) countAllEl.innerText = totalCount;
    if (countDirectEl) countDirectEl.innerText = directCount;
    if (countNetworkEl) countNetworkEl.innerText = networkCount;

    // View toggle active state
    const gridBtn = document.getElementById("btn-company-view-grid");
    const listBtn = document.getElementById("btn-company-view-list");
    if (gridBtn && listBtn) {
        if (state.companyLayout === "list") {
            listBtn.classList.add("active");
            gridBtn.classList.remove("active");
        } else {
            gridBtn.classList.add("active");
            listBtn.classList.remove("active");
        }
    }

    renderTrendingChips();

    if (!listEl) return;

    if (state.companyLayout === "list") {
        listEl.classList.add("list-view");
    } else {
        listEl.classList.remove("list-view");
    }

    if (totalCount === 0) {
        listEl.innerHTML = `
            <div class="empty-state">
                <div class="empty-icon">🏢</div>
                <p>No target companies added yet. Click any <strong>Recommended Direct Portal</strong> chip above or click <strong>⭐ Seed Top Tech Orgs</strong>!</p>
            </div>
        `;
        return;
    }

    // Apply Search and Category Filters
    let filtered = state.companies;
    if (state.companyFilter === "direct") {
        filtered = filtered.filter(c => c.careers_url && c.careers_url.trim().length > 0);
    } else if (state.companyFilter === "network") {
        filtered = filtered.filter(c => !c.careers_url || c.careers_url.trim().length === 0);
    }

    if (state.companySearchQuery) {
        filtered = filtered.filter(c => {
            const name = (c.name || "").toLowerCase();
            const dom = (c.domain || "").toLowerCase();
            const desc = (c.description || "").toLowerCase();
            return name.includes(state.companySearchQuery) || dom.includes(state.companySearchQuery) || desc.includes(state.companySearchQuery);
        });
    }

    if (filtered.length === 0) {
        listEl.innerHTML = `
            <div class="empty-state" style="grid-column: 1 / -1;">
                <div class="empty-icon">🔍</div>
                <p>No companies found matching <strong>"${escapeHTML(state.companySearchQuery || state.companyFilter)}"</strong>.</p>
            </div>
        `;
        return;
    }

    if (state.companyLayout === "list") {
        // Render Sleek Compact Row List View
        listEl.innerHTML = filtered.map(c => {
            const initial = (c.name || 'C').charAt(0).toUpperCase();
            const hasCareers = c.careers_url && c.careers_url.trim().length > 0;
            return `
            <div class="company-list-row">
                <div class="company-list-left">
                    <div class="company-logo-avatar">${initial}</div>
                    <div>
                        <div style="font-weight: 600; color: var(--text-main); font-size: 14px;">${escapeHTML(c.name)}</div>
                        <div class="company-domain-link">🌐 ${c.domain ? `<a href="https://${escapeHTML(c.domain)}" target="_blank">${escapeHTML(c.domain)}</a>` : 'Domain N/A'}</div>
                    </div>
                </div>
                <div class="company-list-mid">
                    <div>
                        ${hasCareers ? `<a href="${escapeHTML(c.careers_url)}" target="_blank" class="portal-badge" title="Open Careers Page">Careers Portal ↗</a>` : `<span class="portal-badge portal-missing">LinkedIn / Network</span>`}
                    </div>
                    <div class="company-list-meta-chip">
                        💰 ${escapeHTML(c.salary_insights ? c.salary_insights.split('.')[0] : 'Competitive')}
                    </div>
                </div>
                <div class="company-list-right">
                    <button class="btn btn-sm btn-primary" onclick="scrapeCompanyJobs(${c.id})" title="Scan this company's career portal for new jobs">⚡ Scan</button>
                    <button class="btn btn-sm btn-outline" data-action="scan-company-radar" data-company-id="${c.id}" data-company="${escapeHTML(c.name)}" title="Scan ${escapeHTML(c.name)} and open Opportunity Radar">🛰️ Radar</button>
                    <button class="btn btn-sm btn-outline" onclick="openEditCompanyModal(${c.id})" title="Edit Careers Portal URL / Domain">✏️ Edit</button>
                    <button class="btn btn-sm btn-outline" onclick="refreshCompanyIntel(${c.id})" title="Refresh Web Intelligence">🔄</button>
                    <button class="btn btn-sm btn-danger" onclick="deleteCompany(${c.id})" title="Remove Company">🗑️</button>
                </div>
            </div>
            `;
        }).join("");
    } else {
        // Render Responsive Tile Grid View
        listEl.innerHTML = filtered.map(c => {
            const initial = (c.name || 'C').charAt(0).toUpperCase();
            const hasCareers = c.careers_url && c.careers_url.trim().length > 0;
            
            return `
            <div class="company-card enhanced-company-card">
                <div class="company-card-top">
                    <div class="company-brand">
                        <div class="company-logo-avatar">${initial}</div>
                        <div class="company-brand-info">
                            <div class="company-title-row">
                                <h5>${escapeHTML(c.name)}</h5>
                                ${hasCareers ? `<a href="${escapeHTML(c.careers_url)}" target="_blank" class="portal-badge" title="Open Careers Page">Careers Portal ↗</a>` : `<span class="portal-badge portal-missing">LinkedIn / Network</span>`}
                            </div>
                            <p class="company-domain-link">
                                🌐 ${c.domain ? `<a href="https://${escapeHTML(c.domain)}" target="_blank">${escapeHTML(c.domain)}</a>` : 'Domain N/A'}
                            </p>
                        </div>
                    </div>
                    <div class="company-card-actions">
                        <button class="btn btn-sm btn-primary" onclick="scrapeCompanyJobs(${c.id})" title="Scan this company's career portal for new jobs">⚡ Scan</button>
                        <button class="btn btn-sm btn-outline" data-action="scan-company-radar" data-company-id="${c.id}" data-company="${escapeHTML(c.name)}" title="Scan ${escapeHTML(c.name)} and open Opportunity Radar">🛰️ Radar</button>
                        <button class="btn btn-sm btn-outline" onclick="openEditCompanyModal(${c.id})" title="Edit Careers Portal URL / Domain">✏️</button>
                        <button class="btn btn-sm btn-outline" onclick="refreshCompanyIntel(${c.id})" title="Refresh Web Intelligence">🔄</button>
                        <button class="btn btn-sm btn-danger" onclick="deleteCompany(${c.id})" title="Remove Company">🗑️</button>
                    </div>
                </div>

                ${c.description ? `
                <div class="company-desc-snippet">
                    ${escapeHTML(c.description)}
                </div>` : ''}

                <div class="company-intel-grid">
                    <div class="intel-block">
                        <span class="intel-label">📰 News & Products</span>
                        <p class="intel-val">${escapeHTML(c.recent_news || 'Intelligence updated on scan.')}</p>
                    </div>
                    <div class="intel-block">
                        <span class="intel-label">💰 Salary & Interview</span>
                        <p class="intel-val">${escapeHTML(c.salary_insights || 'Competitive')} • ${escapeHTML(c.hiring_process || 'Technical')}</p>
                    </div>
                    ${c.market_position ? `
                    <div class="intel-block">
                        <span class="intel-label">🏢 Market Position</span>
                        <p class="intel-val">${escapeHTML(c.market_position)}</p>
                    </div>` : ''}
                    ${c.talking_points ? `
                    <div class="intel-block">
                        <span class="intel-label">💡 Talking Points</span>
                        <p class="intel-val">${escapeHTML(c.talking_points)}</p>
                    </div>` : ''}
                </div>
            </div>
            `;
        }).join("");
    }
}

async function handleAddCompany(e) {
    if (e && e.preventDefault) e.preventDefault();
    const nameInput = document.getElementById("company-name") || document.getElementById("company-name-input");
    const domainInput = document.getElementById("company-domain") || document.getElementById("company-domain-input");
    const careersInput = document.getElementById("company-careers") || document.getElementById("company-careers-input");

    if (!nameInput || !nameInput.value.trim()) return;

    const payload = {
        name: nameInput.value.trim(),
        domain: domainInput ? domainInput.value.trim() || undefined : undefined,
        careers_url: careersInput ? careersInput.value.trim() || undefined : undefined
    };

    try {
        const res = await fetch(`${API_BASE}/api/companies`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.detail || "Failed to add company");
        }

        nameInput.value = "";
        if (domainInput) domainInput.value = "";
        if (careersInput) careersInput.value = "";
        const form = document.getElementById("add-company-form");
        const toggleBtn = document.getElementById("btn-toggle-add-company");
        if (form) form.classList.add("hidden");
        if (toggleBtn) toggleBtn.innerHTML = "➕ Add Company";
        showToast("Company added and intelligence resolved!");
        await Promise.all([fetchCompanies(), fetchCompanyCatalog()]);
    } catch (e) {
        alert(e.message);
    }
}

function openEditCompanyModal(companyId) {
    const company = state.companies.find(c => c.id === companyId);
    if (!company) return;

    document.getElementById("edit-company-id").value = company.id;
    document.getElementById("edit-company-name").value = company.name || "";
    document.getElementById("edit-company-domain").value = company.domain || "";
    document.getElementById("edit-company-careers").value = company.careers_url || "";
    document.getElementById("edit-company-desc").value = company.description || "";

    const modal = document.getElementById("edit-company-modal");
    if (modal) modal.classList.remove("hidden");
}

function closeEditCompanyModal() {
    const modal = document.getElementById("edit-company-modal");
    if (modal) modal.classList.add("hidden");
}

async function saveCompanyEdit(e) {
    e.preventDefault();
    const id = document.getElementById("edit-company-id").value;
    const name = document.getElementById("edit-company-name").value.trim();
    const domain = document.getElementById("edit-company-domain").value.trim();
    const careers_url = document.getElementById("edit-company-careers").value.trim();
    const description = document.getElementById("edit-company-desc").value.trim();

    try {
        const res = await fetch(`${API_BASE}/api/companies/${id}`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ name, domain, careers_url, description })
        });

        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.detail || "Failed to update company");
        }

        closeEditCompanyModal();
        showToast("Company details updated successfully!");
        fetchCompanies();
    } catch (err) {
        alert(err.message);
    }
}

async function refreshCompanyIntel(companyId) {
    showToast("Refreshing company intelligence from live web...");
    try {
        const res = await fetch(`${API_BASE}/api/companies/${companyId}/refresh-intel`, { method: "POST" });
        if (res.ok) {
            showToast("Company intelligence updated!");
            fetchCompanies();
        }
    } catch (e) {
        console.error("Failed to refresh intel", e);
    }
}

async function scrapeCompanyJobs(companyId) {
    const comp = state.companies.find(c => c.id === companyId);
    showToast(`⚡ Scanning career postings for ${comp ? comp.name : 'company'}...`);
    const prefs = getTargetPreferences();
    const params = new URLSearchParams();
    if (prefs.target_titles) params.append("target_titles", prefs.target_titles);
    if (prefs.target_locations) params.append("target_locations", prefs.target_locations);
    if (prefs.target_cities) params.append("target_cities", prefs.target_cities);
    if (prefs.work_mode) params.append("work_mode", prefs.work_mode);
    const qs = params.toString() ? `?${params.toString()}` : '';

    try {
        const res = await fetch(`${API_BASE}/api/companies/${companyId}/scrape-jobs${qs}`, { method: "POST" });
        if (!res.ok) throw new Error("Scraping failed");
        const data = await res.json();
        showToast(data.message || "Scrape completed!");
        fetchJobs();
    } catch (e) {
        alert("Failed to scan company jobs: " + e.message);
    }
}

// Radar from the companies list: scan that company's portal FIRST (fresh discovery),
// then open the Opportunity Radar so the ranked feed reflects the new postings.
async function scanAndOpenCompanyRadar(companyId, companyName, btnEl) {
    const label = btnEl ? btnEl.innerHTML : "";
    if (btnEl) {
        btnEl.disabled = true;
        btnEl.innerHTML = `<span class="spinner" style="width:12px;height:12px;display:inline-block;"></span> Scanning...`;
    }
    showToast(`⚡ Scanning ${companyName} — Radar will open when the scan finishes...`);

    try {
        const prefs = getTargetPreferences();
        const params = new URLSearchParams();
        if (prefs.target_titles) params.append("target_titles", prefs.target_titles);
        if (prefs.target_locations) params.append("target_locations", prefs.target_locations);
        if (prefs.target_cities) params.append("target_cities", prefs.target_cities);
        if (prefs.work_mode) params.append("work_mode", prefs.work_mode);
        const qs = params.toString() ? `?${params.toString()}` : "";

        const res = await fetch(`${API_BASE}/api/companies/${companyId}/scrape-jobs${qs}`, { method: "POST" });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) throw new Error(data.detail || "Scan failed");
        showToast(data.message || "Scan completed.");
        await fetchJobs();
        if (typeof fetchCompanies === "function") await fetchCompanies();
    } catch (e) {
        showToast(`⚠️ Scan failed before Radar: ${e.message}`);
    } finally {
        if (btnEl) {
            btnEl.disabled = false;
            btnEl.innerHTML = label || "🛰️ Radar";
        }
    }

    // Open the Radar regardless, so the user still sees whatever is ranked.
    openOpportunityRadarModal(companyName);
}

async function deleteCompany(companyId) {
    if (!confirm("Are you sure you want to remove this company?")) return;
    try {
        await fetch(`${API_BASE}/api/companies/${companyId}`, { method: "DELETE" });
        showToast("Company removed.");
        await Promise.all([fetchCompanies(), fetchCompanyCatalog()]);
        fetchJobs();
    } catch (e) {
        console.error("Delete company error", e);
    }
}

// -------------------------------------------------------------
// Resume Upload & ATS Viewer
// -------------------------------------------------------------
async function handleResumeUpload(e) {
    const file = e.target.files[0];
    if (!file) return;

    const formData = new FormData();
    formData.append("file", file);

    const loadingEl = document.getElementById("resume-loading");
    loadingEl.classList.remove("hidden");

    try {
        const res = await fetch(`${API_BASE}/api/resume/upload`, {
            method: "POST",
            body: formData
        });

        if (!res.ok) {
            const err = await res.json();
            throw new Error(err.detail || "Resume upload failed");
        }

        state.resume = await res.json();
        renderResumeDetails();
        showToast("Resume uploaded & parsed successfully!");
    } catch (err) {
        alert(err.message);
    } finally {
        loadingEl.classList.add("hidden");
    }
}

function normalizeDisplayText(value) {
    // Collapses per-word line breaks from PDF extractors into readable single-line text
    // and normalizes bullet glyphs. Returns "" for empty input.
    if (value === null || value === undefined) return "";
    if (Array.isArray(value)) value = value.map(v => String(v)).join(" ");
    return String(value)
        .replace(/\s+/g, " ")
        .replace(/\s*[●•▪◦]\s*/g, " • ")
        .replace(/^•\s*/, "")
        .trim();
}

// ---------------------------------------------------------------------------
// Resume versions (issue #58): every upload is a version. Scores remember which one
// produced them, so deleting a version never rewrites a score silently.
// ---------------------------------------------------------------------------
function resumeVersionTags() {
    // Oldest upload is v1. Tags are what make two identically-named files distinguishable
    // without reading the date.
    const ordered = [...(state.resumes || [])].sort(
        (a, b) => new Date(a.created_at) - new Date(b.created_at)
    );
    const tags = new Map();
    ordered.forEach((r, index) => tags.set(r.id, `v${index + 1}`));
    return tags;
}

function renderResumeVersions() {
    const container = document.getElementById("resume-versions-list");
    if (!container) return;
    const resumes = state.resumes || [];
    if (resumes.length === 0) {
        container.innerHTML = '<p class="text-dim" style="font-size:12.5px; margin:0;">No versions yet.</p>';
        return;
    }
    const tags = resumeVersionTags();
    container.innerHTML = resumes.map(r => {
        const scores = r.score_count || 0;
        const scoreBadge = scores
            ? `<span class="badge warning" title="Stored scores produced by this version">${scores} score${scores === 1 ? "" : "s"}</span>`
            : `<span class="badge" style="opacity:0.55;">no scores</span>`;
        const parseBadge = r.parse_stale
            ? `<span class="badge warning" title="Parsed by an older parser version — re-parse to refresh">stale parse</span>`
            : "";
        return `
            <div class="resume-version-row${r.is_active ? " active" : ""}">
                <div class="resume-version-main">
                    <span class="resume-version-tag">${tags.get(r.id) || ""}</span>
                    <span class="resume-version-name" title="${escapeHTML(r.filename)}">${escapeHTML(r.filename)}</span>
                    ${r.is_active ? '<span class="badge verified">★ Active</span>' : ""}
                    ${scoreBadge}
                    ${parseBadge}
                    <span class="date-tag">📅 ${formatDate(r.created_at)}</span>
                </div>
                <div class="resume-version-actions">
                    ${r.is_active
                        ? ""
                        : `<button class="btn btn-secondary btn-sm" onclick="activateResume(${r.id})">Use this</button>`}
                    <button class="btn btn-danger btn-sm"
                        onclick="deleteResumeVersion(${r.id})"
                        title="Delete this version">🗑️</button>
                </div>
            </div>`;
    }).join("");
}

async function deleteResumeVersion(resumeId) {
    const version = (state.resumes || []).find(r => r.id === resumeId);
    if (!version) return;
    const tags = resumeVersionTags();
    const scores = version.score_count || 0;
    const warning = scores
        ? `\n\n${scores} stored score(s) were produced by this version. They keep their value and will be labelled "deleted"; re-score them afterwards if you want them refreshed.`
        : "";
    const activeNote = version.is_active
        ? "\n\nThis is the active version. The newest remaining version becomes active."
        : "";
    if (!confirm(`Delete ${tags.get(resumeId) || ""} "${version.filename}"?${warning}${activeNote}`)) {
        return;
    }
    try {
        const res = await fetch(`${API_BASE}/api/resume/${resumeId}`, { method: "DELETE" });
        if (!res.ok) {
            const detail = await res.json().catch(() => ({}));
            throw new Error(detail.detail || `Delete failed (${res.status})`);
        }
        const data = await res.json();
        showToast(`🗑️ ${data.message || "Resume version deleted."}`, 6000);
        await fetchResume();
        if (state.jobs && state.jobs.length) {
            // Score provenance changed for the jobs this version produced: refresh the feed labels.
            await fetchJobs();
        }
    } catch (e) {
        alert(e.message);
    }
}

function renderResumeDetails() {
    renderResumeVersions();
    const resumeDetailsEl = document.getElementById("resume-details");
    const uploadZone = document.getElementById("upload-zone");
    const selectorWrapper = document.getElementById("resume-selector-wrapper");
    const selectDropdown = document.getElementById("resume-select-dropdown");

    if (!state.resume) {
        if (resumeDetailsEl) resumeDetailsEl.classList.add("hidden");
        if (uploadZone) uploadZone.classList.remove("hidden");
        return;
    }

    if (resumeDetailsEl) resumeDetailsEl.classList.remove("hidden");
    if (uploadZone) uploadZone.classList.add("hidden");

    // Populate multi-resume selector if > 1 resume exists
    if (state.resumes && state.resumes.length > 1) {
        if (selectorWrapper) selectorWrapper.classList.remove("hidden");
        if (selectDropdown) {
            const tags = resumeVersionTags();
            selectDropdown.innerHTML = state.resumes.map(r => `
                <option value="${r.id}" ${r.id === state.resume.id ? 'selected' : ''}>
                    ${tags.get(r.id) || ""} · ${escapeHTML(r.filename)}${r.is_active ? " ★" : ""}
                </option>
            `).join("");
        }
    } else {
        if (selectorWrapper) selectorWrapper.classList.add("hidden");
    }

    document.getElementById("resume-filename").innerText = state.resume.filename;
    document.getElementById("resume-upload-date").innerText = `📅 Uploaded ${formatDate(state.resume.created_at)}`;

    const parsed = state.resume.parsed_json || {};
    document.getElementById("parsed-name").innerText = parsed.name || "-";
    document.getElementById("parsed-email").innerText = parsed.email || "-";
    document.getElementById("parsed-phone").innerText = parsed.phone || "-";
    const summaryText = normalizeDisplayText(parsed.summary)
        || (state.resume.raw_preview ? state.resume.raw_preview.slice(0, 300).replace(/\s+/g, " ").trim() : "-");
    // Use textContent (not innerText) so embedded newlines are never turned into <br>.
    document.getElementById("parsed-summary").textContent = summaryText;

    const skillsContainer = document.getElementById("parsed-skills");
    if (parsed.skills && parsed.skills.length) {
        skillsContainer.innerHTML = parsed.skills.map(s => `<span class="skill-tag">${escapeHTML(s)}</span>`).join("");
    } else {
        skillsContainer.innerHTML = `<span class="text-dim">No skills detected.</span>`;
    }

    const expContainer = document.getElementById("parsed-experience");
    if (parsed.experience && parsed.experience.length) {
        expContainer.innerHTML = parsed.experience.map(exp => {
            const rawDetails = exp.details || '';
            const bullets = rawDetails.includes(' • ') 
                ? rawDetails.split(' • ').map(b => b.trim()).filter(Boolean)
                : rawDetails.includes('\n')
                ? rawDetails.split('\n').map(b => b.trim()).filter(Boolean)
                : [rawDetails].filter(Boolean);

            const bulletsHTML = bullets.length 
                ? `<ul style="margin: 8px 0 0 18px; padding: 0; font-size: 13px; color: var(--text-muted); line-height: 1.6;">
                    ${bullets.map(b => `<li style="margin-bottom: 6px;">${escapeHTML(b)}</li>`).join("")}
                   </ul>`
                : '';

            return `
                <div style="margin-bottom: 16px; background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); border-radius: 10px; padding: 16px 18px;">
                    <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 6px; flex-wrap: wrap; gap: 8px;">
                        <div>
                            <strong style="font-size: 15px; color: var(--text-main); font-weight: 700;">${escapeHTML(exp.title || 'Role')}</strong>
                            <span style="color: var(--primary); font-weight: 600; margin-left: 6px;">@ ${escapeHTML(exp.company || 'Company')}</span>
                        </div>
                        <span class="date-tag" style="font-size: 12px; padding: 3px 8px;">📅 ${escapeHTML(exp.dates || 'Dates not specified')}</span>
                    </div>
                    ${bulletsHTML}
                </div>
            `;
        }).join("");
    } else {
        expContainer.innerHTML = `<p class="text-dim" style="font-size:12px;">Work experience parsed in profile summary.</p>`;
    }
}

async function activateResume(resumeId) {
    try {
        const res = await fetch(`${API_BASE}/api/resume/${resumeId}/activate`, { method: "POST" });
        if (!res.ok) throw new Error("Failed to switch active resume");
        state.resume = await res.json();
        await fetchResume();
        showToast("Switched active resume profile!");
    } catch (e) {
        alert(e.message);
    }
}

async function deleteActiveResume() {
    if (!state.resume) return;
    const confirmed = confirm(`Are you sure you want to delete '${state.resume.filename}'?\n\nThis will remove all associated database entries and allow a clean re-parse.`);
    if (!confirmed) return;

    try {
        const res = await fetch(`${API_BASE}/api/resume/${state.resume.id}`, { method: "DELETE" });
        if (!res.ok) throw new Error("Failed to delete resume");
        showToast("Resume deleted cleanly.");
        state.resume = null;
        await fetchResume();
    } catch (e) {
        alert(e.message);
    }
}

async function addResumeSkill(newSkill) {
    if (!state.resume) return;
    const skill = (newSkill || "").trim();
    if (!skill) return;
    const currentSkills = (state.resume.parsed_json?.skills || []).slice();
    if (currentSkills.includes(skill)) return;
    currentSkills.push(skill);
    try {
        const res = await fetch(`${API_BASE}/api/resume/${state.resume.id}/skills`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ skills: currentSkills })
        });
        if (res.ok) {
            state.resume = await res.json();
            renderResumeDetails();
            showToast("Added skill to profile.");
        }
    } catch (e) {
        console.error("Error adding resume skill", e);
    }
}

async function removeResumeSkill(skillToRemove) {
    if (!state.resume) return;
    const currentSkills = (state.resume.parsed_json?.skills || []).filter(s => s !== skillToRemove);
    try {
        const res = await fetch(`${API_BASE}/api/resume/${state.resume.id}/skills`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ skills: currentSkills })
        });
        if (res.ok) {
            state.resume = await res.json();
            renderResumeDetails();
            showToast("Skill removed from profile.");
        }
    } catch (e) {
        console.error("Error removing resume skill", e);
    }
}

// -------------------------------------------------------------
// Job Details Modal & Actions
// -------------------------------------------------------------
function openJobDetails(jobId) {
    return openJobDetailsModal(jobId);
}

// ---------------------------------------------------------------------------
// Score provenance & re-scoring (issues #56 / #57)
// A stored score records the resume version that produced it. A stale/deleted score is
// re-scored lazily when the job is opened, and on demand from the modal or the feed.
// ---------------------------------------------------------------------------
function renderScoreProvenance(job) {
    const el = document.getElementById("modal-score-provenance");
    if (!el) return;
    const provState = job.score_resume_state || "current";
    const failure = state.rescoreErrors.get(job.id);
    if (failure) {
        el.innerText = `⚠️ Re-score did not run: ${failure}`;
        el.classList.remove("hidden");
        return;
    }
    if (provState === "current" || !job.match_scored) {
        el.classList.add("hidden");
        el.innerText = "";
        return;
    }
    const who = job.score_resume_filename
        ? `"${job.score_resume_filename}"`
        : "an older resume version";
    const when = job.score_resume_created_at ? ` (${formatDate(job.score_resume_created_at)})` : "";
    el.innerText = provState === "deleted"
        ? `⚠️ Scored against ${who}${when}, which has been deleted. Re-score to use your current resume.`
        : `⚠️ Scored against ${who}${when}. Your resume has changed since — re-score to refresh.`;
    el.classList.remove("hidden");
}

// Match-tab score panel. Shared by the modal and the re-score path, which must refresh the
// score without re-opening the modal (that resets the chat transcript and active tab).
// Human-in-the-loop guidance (issue #27): portals that require human-written text must not be
// auto-filled. The backend returns the JD must-haves the resume evidences; this renders them as
// talking points and never as a draft.
function renderOutreachGuidance(job) {
    const wrapper = document.getElementById("modal-outreach-guidance");
    const list = document.getElementById("modal-outreach-guidance-list");
    if (!wrapper || !list) return;
    const points = (job && job.outreach_guidance) || [];
    if (!points.length) {
        wrapper.classList.add("hidden");
        list.innerHTML = "";
        return;
    }
    list.innerHTML = points.map(p => {
        const partial = p.status === "partial";
        return `<li>
            <span class="guidance-requirement">${escapeHTML(p.requirement)}</span>
            <span class="badge ${partial ? "warning" : "verified"}">${partial ? "partial" : "met"}</span>
            <span class="guidance-angle">${escapeHTML(p.angle || "")}</span>
        </li>`;
    }).join("");
    wrapper.classList.remove("hidden");
}

function renderMatchPanel(job) {
    // Score & Analysis
    const hasScore = job.match_scored === true
        && job.match_score !== null && job.match_score !== undefined;
    const score = hasScore ? Math.round(job.match_score) : null;
    const circleEl = document.getElementById("modal-score-circle");
    if (hasScore) {
        circleEl.innerText = `${score}%`;
        circleEl.title = "AI match score";
    } else {
        circleEl.innerText = "—";
        circleEl.title = "Not yet analyzed";
    }
    const unscoredCue = !hasScore
        ? "\n\nℹ️ This role has not been AI match-scored. Run '⚡ Tailor AI' to generate a real ATS score."
        : "";
    document.getElementById("modal-analysis-details").innerText = (job.match_analysis || "Comparison summary available.") + unscoredCue;

    renderGapInsights(job);
    renderScoreProvenance(job);
    const rescoreBtn = document.getElementById("modal-rescore-btn");
    if (rescoreBtn) rescoreBtn.onclick = () => rescoreJob(job.id);
    // A row tracked from an email often carries only a snippet. Say so before the operator
    // clicks Re-score and gets a failure for a row that never had a posting text.
    const descLen = (job.description || "").trim().length;
    const summaryEl = document.getElementById("modal-match-summary");
    if (summaryEl && !hasScore && descLen < 400) {
        summaryEl.innerText =
            "Only a short email snippet was captured for this row — scoring needs the posting text, " +
            "so a re-score may not have enough to work with.";
    }
}

function applyJobUpdate(updated) {
    const idx = state.jobs.findIndex(j => j.id === updated.id);
    if (idx >= 0) state.jobs[idx] = updated;
    state.rescoreErrors.delete(updated.id);
    if (state.activeJobModal && state.activeJobModal.id === updated.id) {
        state.activeJobModal = updated;
        renderMatchPanel(updated);
    }
    applyJobFilters();
}

async function rescoreJob(jobId, { silent = false } = {}) {
    const btn = document.getElementById("modal-rescore-btn");
    if (btn) {
        btn.disabled = true;
        btn.innerText = "↻ Scoring…";
    }
    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/rescore`, { method: "POST" });
        if (!res.ok) {
            const detail = await res.json().catch(() => ({}));
            throw new Error(detail.detail || `Re-score failed (${res.status})`);
        }
        const updated = await res.json();
        applyJobUpdate(updated);
        if (!silent) showToast("↻ Re-scored with your current resume.");
        return updated;
    } catch (e) {
        state.rescoreErrors.set(jobId, e.message);
        // The panel shows the reason inline; a native alert on top of it is noise.
        if (!silent) showToast(`⚠️ ${e.message}`, 6000);
        if (state.activeJobModal && state.activeJobModal.id === jobId) {
            renderScoreProvenance(state.activeJobModal);
        }
        return null;
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = "↻ Re-score";
        }
    }
}

async function maybeRescoreStaleJob(job) {
    if (!job || !job.match_scored) return;
    const provState = job.score_resume_state || "current";
    if (provState === "current") return;
    // Attempt once per job per session: a re-score that returns stale again must not loop.
    if (state.rescoreAttempted.has(job.id)) return;
    state.rescoreAttempted.add(job.id);
    await rescoreJob(job.id, { silent: true });
}

async function rescoreStaleJobs() {
    const stale = state.jobs.filter(
        j => j.match_scored && (j.score_resume_state === "stale" || j.score_resume_state === "deleted")
    );
    if (stale.length === 0) {
        showToast("✓ No scores were produced by a different resume version.");
        return;
    }
    if (!confirm(`Re-score ${stale.length} job(s) against your current resume?`)) return;
    const btn = document.getElementById("btn-rescore-stale");
    if (btn) btn.disabled = true;
    try {
        const res = await fetch(`${API_BASE}/api/match/rescore`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ stale_only: true, limit: 2000 })
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || `Server returned ${res.status}`);
        showToast(`↻ ${data.message || "Re-score queued."} Track it in Background Jobs & Queue.`);
        fetchTasksStatus(true);
    } catch (e) {
        showToast(`⚠️ Could not start re-score: ${e.message}`, 5000);
    } finally {
        if (btn) btn.disabled = false;
    }
}

function renderGapInsights(job) {
    const card = document.getElementById("modal-gap-insights-card");
    const body = document.getElementById("modal-gap-insights-body");
    if (!card || !body) return;
    // Feature flag (default on; only an explicit false disables the panel).
    if (featureFlags && featureFlags.resume_gap_insights === false) {
        card.style.display = "none";
        return;
    }
    // Structured lists (persisted at scoring time) take precedence; legacy rows
    // fall back to the flattened "Strengths: ... Partial coverage: ... Gaps: ..." narrative.
    let strengths = Array.isArray(job.match_strengths) ? job.match_strengths : null;
    let gaps = Array.isArray(job.match_gaps) ? job.match_gaps : null;
    let partials = Array.isArray(job.match_partials) ? job.match_partials : null;
    let legacy = false;
    if (!strengths && !gaps && !partials) {
        const ma = job.match_analysis || "";
        const gapIdx = ma.indexOf("Gaps:");
        const partIdx = ma.indexOf("Partial coverage:");
        if (gapIdx >= 0 || partIdx >= 0) {
            legacy = true;
            const gapText = gapIdx >= 0
                ? ma.slice(gapIdx + 5).replace(/\.$/, "").trim()
                : "";
            const partText = partIdx >= 0
                ? ma.slice(partIdx + 18, (gapIdx >= 0 && gapIdx > partIdx) ? gapIdx : ma.length).replace(/\.$/, "").trim()
                : "";
            const strIdx = ma.indexOf("Strengths:");
            const strEnd = partIdx >= 0 ? partIdx : (gapIdx >= 0 ? gapIdx : ma.length);
            const strText = strIdx >= 0
                ? ma.slice(strIdx + 10, strEnd).replace(/\.$/, "").trim()
                : "";
            gaps = gapText ? [gapText] : [];
            partials = partText ? [partText] : [];
            strengths = strText ? [strText] : [];
        }
    }
    if ((!gaps || !gaps.length) && (!strengths || !strengths.length) && (!partials || !partials.length)) {
        card.style.display = "none";
        return;
    }
    card.style.display = "";
    const bullets = items => items.map(t =>
        `<li style="margin:3px 0; font-size:12.5px; color:var(--text-main);">${escapeHTML(t)}</li>`
    ).join("");
    body.innerHTML = [
        gaps && gaps.length ? `
            <div style="margin-top:8px;">
                <span style="font-size:11px; text-transform:uppercase; color:#fab387; font-weight:700; letter-spacing:0.5px;">
                    ⚠️ Gaps to address${legacy ? " (from last analysis)" : ""}</span>
                <ul style="margin:4px 0 0 18px; padding:0;">${bullets(gaps)}</ul>
            </div>` : "",
        partials && partials.length ? `
            <div style="margin-top:10px;">
                <span style="font-size:11px; text-transform:uppercase; color:#f9e2af; font-weight:700; letter-spacing:0.5px;">
                    ◐ Partial coverage${legacy ? " (from last analysis)" : ""}</span>
                <ul style="margin:4px 0 0 18px; padding:0;">${bullets(partials)}</ul>
            </div>` : "",
        strengths && strengths.length ? `
            <div style="margin-top:10px;">
                <span style="font-size:11px; text-transform:uppercase; color:#a6e3a1; font-weight:700; letter-spacing:0.5px;">
                    ✓ Already matched</span>
                <ul style="margin:4px 0 0 18px; padding:0;">${bullets(strengths)}</ul>
            </div>` : ""
    ].join("");
}

function openJobModal(job) {
    if (typeof job === "object" && job && job.id) {
        return openJobDetailsModal(job.id);
    }
    return openJobDetailsModal(job);
}

function openJobDetailsModal(jobId) {
    const job = state.jobs.find(j => j.id === jobId);
    if (!job) return;

    state.activeJobModal = job;
    const modal = document.getElementById("details-modal");
    const drawer = modal ? modal.querySelector(".modal-drawer") : null;
    if (drawer) drawer.classList.add("dock-filled");
    markActiveCard(job.id);

    document.getElementById("modal-job-title").innerText = job.title;
    document.getElementById("modal-company-name").innerText = `${job.company_name || 'Direct'} • ${job.location || 'Remote'}`;

    const evidenceLine = document.getElementById("modal-job-evidence");
    if (evidenceLine) {
        evidenceLine.innerText = "Loading activity…";
        delete evidenceLine.dataset.empty;
    }
    const activityTab = document.querySelector('.modal-tab-btn[data-tab="activity"]');
    if (activityTab) activityTab.innerText = "🕑 Activity";

    const llmBadge = document.getElementById("modal-llm-badge");
    if (llmBadge) {
        if (state.activeLLM && state.activeLLM.status === "online") {
            llmBadge.innerText = `⚡ AI: ${state.activeLLM.provider} (${state.activeLLM.model})`;
            llmBadge.className = "badge active";
        } else if (state.activeLLM && state.activeLLM.status === "configured") {
            llmBadge.innerText = `⚡ AI: ${state.activeLLM.provider}`;
            llmBadge.className = "badge verified";
        } else {
            llmBadge.innerText = `⚡ AI: Offline Heuristics`;
            llmBadge.className = "badge warning";
        }
    }

    renderMatchPanel(job);

    // Cover Letter
    document.getElementById("modal-cover-letter-text").value = job.cover_letter_draft || "Click '⚡ Tailor AI' to generate a tailored cover letter for this role.";

    // Tailoring
    document.getElementById("modal-tailoring-text").innerText = job.tailored_resume_points || "Click '⚡ Tailor AI' to generate ATS keyword & bullet point tailoring suggestions.";

    // Cold note
    document.getElementById("modal-cold-msg-text").value = job.cold_message_draft || "Click '⚡ Tailor AI' to generate a concise LinkedIn connection note.";
    renderOutreachGuidance(job);

    // Reset Chat
    document.getElementById("chat-messages").innerHTML = `
        <div class="chat-msg coach">
            Hello! I am your AI interview coach for <b>${escapeHTML(job.title)}</b> at <b>${escapeHTML(job.company_name || 'the company')}</b>.
            Ask me anything about interview stages, system design questions, or how to pitch your background!
        </div>
    `;

    // Load Tech Stack Alignment Matrix & Hiring Team
    const seq = ++modalLoadSeq;
    loadJobSkillsAlignment(job.id, seq);
    loadJobHiringTeam(job.id, seq);
    loadJobActivity(job.id, seq);
    loadJobWorkflow(job.id, seq);
    loadCompanyBrief(job, seq);

    // Reset active tab to Match
    const firstTabBtn = document.querySelector('.modal-tab-btn[data-tab="match"]');
    if (firstTabBtn) firstTabBtn.click();

    updateDockMode();

    // Lazy re-score (issue #57): a score from a different resume version is refreshed when the
    // user actually looks at the job. Runs once per job per session.
    maybeRescoreStaleJob(job);
}

async function loadJobSkillsAlignment(jobId, seq = null) {
    const matchedContainer = document.getElementById("modal-matched-skills-grid");
    const gapContainer = document.getElementById("modal-gap-skills-grid");
    const badge = document.getElementById("modal-stack-badge");
    const fill = document.getElementById("modal-stack-progress-fill");
    const summary = document.getElementById("modal-stack-summary");
    const matchedCount = document.getElementById("modal-stack-count-matched");
    const gapCount = document.getElementById("modal-stack-count-gaps");

    if (!matchedContainer || !gapContainer) return;
    matchedContainer.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">Scanning technical stack...</span>';
    gapContainer.innerHTML = '';

    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/skills-alignment`);
        if (!res.ok) throw new Error("Failed to load skills alignment");
        const data = await res.json();
        if (seq !== null && seq !== modalLoadSeq) return;

        const hasStackScore = data.compatibility_pct !== null && data.compatibility_pct !== undefined;
        if (badge) badge.innerText = hasStackScore ? `${data.compatibility_pct}% Stack Match` : "Not analyzed";
        if (fill) fill.style.width = hasStackScore ? `${data.compatibility_pct}%` : "0%";
        if (summary) summary.innerText = data.summary;
        if (matchedCount) matchedCount.innerText = `${data.matched_count} Matched in Resume`;
        if (gapCount) gapCount.innerText = `${data.gap_count} Growth Areas`;

        if (data.matched_skills && data.matched_skills.length > 0) {
            matchedContainer.innerHTML = data.matched_skills.map(s => `
                <span class="skill-chip-matched">✓ ${escapeHTML(s.name)}</span>
            `).join("");
        } else {
            matchedContainer.innerHTML = '<span style="font-size:12px; color:var(--text-dim); font-style:italic;">No direct stack overlap parsed yet.</span>';
        }

        if (data.gap_skills && data.gap_skills.length > 0) {
            gapContainer.innerHTML = data.gap_skills.map(s => `
                <span class="skill-chip-gap" data-action="bridge-skill-gap" data-skill="${escapeHTML(s.name)}" title="Click to include this skill in resume tailoring tips">
                    ⚡ ${escapeHTML(s.name)} <span style="font-size:10px; opacity:0.7;">+ Tailor</span>
                </span>
            `).join("");
        } else {
            gapContainer.innerHTML = '<span style="font-size:12px; color:#a6e3a1;">🎉 Full stack alignment! All detected key requirements exist in your profile.</span>';
        }
    } catch (e) {
        if (seq !== null && seq !== modalLoadSeq) return;
        matchedContainer.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">Could not compute stack alignment.</span>';
    }
}

async function loadJobActivity(jobId, seq = null) {
    const container = document.getElementById("modal-activity-timeline");
    if (!container || !jobId) return;
    container.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">Loading activity…</span>';

    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/events`);
        if (!res.ok) throw new Error("Failed to load activity");
        const events = await res.json();
        if (seq !== null && seq !== modalLoadSeq) return;
        if (!events.length) {
            container.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">No recorded activity for this role yet.</span>';
            renderJobEvidence(null);
            return;
        }
        // Newest first: the evidence line in the header and the top of the list agree.
        const ordered = [...events].sort((a, b) => new Date(b.timestamp || 0) - new Date(a.timestamp || 0));
        renderJobEvidence(ordered[0], ordered.length);
        renderActivityTimeline(container, ordered);
    } catch (e) {
        if (seq !== null && seq !== modalLoadSeq) return;
        container.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">Could not load activity history.</span>';
    }
}

function activityIcon(eventType) {
    const icons = {
        status_change: "🔀",
        note: "📝",
        interview: "🗓️",
        email_received: "📧",
        email_application_received: "📧",
        email_screening: "📧",
        email_interview: "📧",
        email_offer: "📧",
        email_rejection: "📧",
        created: "🆕"
    };
    return icons[eventType] || (String(eventType || "").startsWith("email_") ? "📧" : "•");
}

function renderActivityItem(ev) {
    const when = ev.timestamp ? new Date(ev.timestamp).toLocaleString() : "";
    const label = (ev.event_type || "").replace(/_/g, " ");
    return `
        <div class="activity-item">
            <div class="activity-icon">${activityIcon(ev.event_type)}</div>
            <div class="activity-body">
                <div class="activity-meta">
                    <span class="activity-type">${escapeHTML(label)}</span>
                    <span class="activity-time">${escapeHTML(when)}</span>
                </div>
                <div class="activity-desc">${escapeHTML(ev.description || "")}</div>
            </div>
        </div>
    `;
}

function renderActivityTimeline(container, ordered) {
    // The newest entry is always visible; the rest collapses so the panel stays readable.
    const [latest, ...rest] = ordered;
    const restHTML = rest.map(renderActivityItem).join("");
    container.innerHTML = `
        ${renderActivityItem(latest)}
        ${rest.length ? `
            <details class="activity-history">
                <summary>Show ${rest.length} earlier update${rest.length === 1 ? "" : "s"}</summary>
                <div class="activity-history-body">${restHTML}</div>
            </details>
        ` : ""}
    `;
}

function renderJobEvidence(latestEvent, totalCount) {
    const line = document.getElementById("modal-job-evidence");
    if (!line) return;
    if (!latestEvent) {
        line.innerText = "No recorded activity yet — status changes and emails will appear here.";
        line.dataset.empty = "1";
        return;
    }
    const when = latestEvent.timestamp ? new Date(latestEvent.timestamp).toLocaleDateString() : "";
    const desc = (latestEvent.description || "").trim();
    // The stored description is a communications log ("Mail <date> from <sender>: A → B — '<subject>'
    // (note)"). The header only needs the transition; the full text stays in the Activity tab and
    // on hover, and "Latest update" makes it explicit that this is the newest event, not a history.
    const transition = desc.match(/from '([^']+)' to '([^']+)'/)
        || desc.match(/:\s*([^:\n]{1,40}?)\s*(?:→|->)\s*([^—\n(]{1,40})/);
    const summary = transition
        ? `${transition[1].trim()} → ${transition[2].trim()}`
        : (latestEvent.event_type || "update").replace(/_/g, " ");
    line.innerText = `${when ? `Latest update ${when} · ` : ""}${summary}`;
    line.title = desc || summary;
    delete line.dataset.empty;

    const tabBtn = document.querySelector('.modal-tab-btn[data-tab="activity"]');
    if (tabBtn && totalCount) tabBtn.innerText = `🕑 Activity (${totalCount})`;
}

// -------------------------------------------------------------
// Application Workflow (stage rail + transition accordion)
// -------------------------------------------------------------
function _formatWorkflowDate(value) {
    if (!value) return "";
    const date = new Date(value);
    if (isNaN(date.getTime())) return "";
    return date.toLocaleDateString(undefined, { day: "2-digit", month: "short", year: "numeric" });
}

function renderWorkflow(stagesEl, transitionsEl, data) {
    const stages = data.stages || [];
    const currentIndex = stages.findIndex(stage => stage.state === "current");
    const currentName = data.current_status || "Unknown";
    const terminalBanner = data.is_terminal
        ? `<div class="workflow-terminal">Application ended as <strong>${escapeHTML(currentName)}</strong>.</div>`
        : "";

    stagesEl.innerHTML = terminalBanner + stages.map((stage, index) => {
        const date = _formatWorkflowDate(stage.reached_at);
        const node = stage.state === "done"
            ? "✓"
            : stage.state === "current"
                ? "●"
                : stage.state === "skipped"
                    ? "–"
                    : String(index + 1);
        const meta = date
            ? escapeHTML(date)
            : stage.state === "skipped"
                ? "No recorded step"
                : "";
        return `
            <div class="workflow-stage ${escapeHTML(stage.state)}">
                <div class="workflow-node">${node}</div>
                <div class="workflow-stage-body">
                    <span class="workflow-stage-name">${escapeHTML(stage.name)}</span>
                    ${meta ? `<span class="workflow-stage-date">${meta}</span>` : ""}
                </div>
            </div>
        `;
    }).join("");

    const transitions = data.transitions || [];
    if (!transitions.length) {
        transitionsEl.innerHTML = `
            <p class="workflow-empty">No stage changes recorded yet. The current stage is
                <strong>${escapeHTML(currentName)}</strong>${currentIndex >= 0 ? "" : " (a terminal state)"}.</p>
        `;
        return;
    }

    transitionsEl.innerHTML = transitions.map((transition, index) => {
        const from = transition["from"] || "Unknown";
        const when = transition.timestamp ? new Date(transition.timestamp).toLocaleString() : "";
        return `
            <details class="workflow-transition" ${index === 0 ? "open" : ""}>
                <summary>
                    <span class="workflow-transition-move">
                        <span class="workflow-chip ${_workflowChipClass(from)}">${escapeHTML(from)}</span>
                        <span class="workflow-arrow">→</span>
                        <span class="workflow-chip ${_workflowChipClass(transition["to"])}">${escapeHTML(transition["to"])}</span>
                    </span>
                    <span class="workflow-transition-meta">${escapeHTML(transition.source)}${when ? ` · ${escapeHTML(when)}` : ""}</span>
                </summary>
                <p class="workflow-transition-desc">${escapeHTML(transition.description || "")}</p>
            </details>
        `;
    }).join("");
}

function _workflowChipClass(status) {
    if (!status) return "neutral";
    if (["Rejected", "Closed", "Withdrawn", "Not Interested"].includes(status)) return "negative";
    if (status === "Offered") return "positive";
    return "neutral";
}

async function loadJobWorkflow(jobId, seq = null) {
    const stagesEl = document.getElementById("modal-workflow-stages");
    const transitionsEl = document.getElementById("modal-workflow-transitions");
    if (!stagesEl || !transitionsEl || !jobId) return;
    stagesEl.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">Loading workflow…</span>';
    transitionsEl.innerHTML = "";

    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/workflow`);
        if (!res.ok) throw new Error("Failed to load workflow");
        const data = await res.json();
        if (seq !== null && seq !== modalLoadSeq) return;
        renderWorkflow(stagesEl, transitionsEl, data);
    } catch (e) {
        if (seq !== null && seq !== modalLoadSeq) return;
        stagesEl.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">Could not load the application workflow.</span>';
    }
}

// -------------------------------------------------------------
// Company Brief (reuses the intel already stored on the company)
// -------------------------------------------------------------
const COMPANY_BRIEF_FIELDS = [
    { key: "recent_news", label: "📰 Recent News" },
    { key: "market_position", label: "🏢 Market Position" },
    { key: "talking_points", label: "💡 Talking Points" },
    { key: "salary_insights", label: "💰 Salary Insights" },
    { key: "hiring_process", label: "🧭 Hiring Process" },
    { key: "reviews_summary", label: "⭐ Reviews" },
];

function _companyBriefValue(company, key) {
    const raw = company && company[key] ? String(company[key]).trim() : "";
    if (!valueIsUsefulIntel(raw)) return "";
    return raw;
}

function valueIsUsefulIntel(raw) {
    return Boolean(raw) && !/^not found in sources\.?$/i.test(raw);
}

function renderCompanyBrief(company) {
    const container = document.getElementById("modal-company-brief");
    if (!container) return;

    if (!company) {
        container.innerHTML = `
            <div class="company-brief-empty">
                <div class="empty-icon">🏢</div>
                <p>No company record is linked to this job yet, so there is no brief to show.</p>
            </div>
        `;
        return;
    }

    const description = _companyBriefValue(company, "description");
    const blocks = COMPANY_BRIEF_FIELDS
        .map(field => ({ ...field, value: _companyBriefValue(company, field.key) }))
        .filter(field => field.value);

    if (!description && !blocks.length) {
        container.innerHTML = `
            <div class="company-brief-empty">
                <div class="empty-icon">🏢</div>
                <p>No company brief available for <strong>${escapeHTML(company.name)}</strong> yet.
                    Use <strong>🔄 Refresh Intel</strong> to research it.</p>
            </div>
        `;
        return;
    }

    const initial = (company.name || "C").charAt(0).toUpperCase();
    container.innerHTML = `
        <div class="company-brief-head">
            <div class="company-logo-avatar">${escapeHTML(initial)}</div>
            <div class="company-brief-identity">
                <h4>${escapeHTML(company.name)}</h4>
                ${company.domain ? `<a href="https://${escapeHTML(company.domain)}" target="_blank" rel="noopener">🌐 ${escapeHTML(company.domain)}</a>` : ""}
            </div>
            ${company.careers_url ? `<a href="${escapeHTML(company.careers_url)}" target="_blank" rel="noopener" class="portal-badge">Careers Portal ↗</a>` : ""}
        </div>
        ${description ? `<p class="company-brief-desc">${escapeHTML(description)}</p>` : ""}
        ${blocks.length ? `
            <div class="company-brief-grid">
                ${blocks.map(field => `
                    <div class="intel-block">
                        <span class="intel-label">${field.label}</span>
                        <p class="intel-val">${escapeHTML(field.value)}</p>
                    </div>
                `).join("")}
            </div>
        ` : ""}
    `;
}

async function loadCompanyBrief(job, seq = null) {
    const container = document.getElementById("modal-company-brief");
    if (!container || !job) return;
    const companyId = job.company_id;
    if (!companyId) {
        renderCompanyBrief(null);
        return;
    }

    let company = state.companies.find(c => c.id === companyId) || null;
    if (!company) {
        container.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">Loading company brief…</span>';
        try {
            const res = await fetch(`${API_BASE}/api/companies/${companyId}`);
            if (!res.ok) throw new Error("Failed to load company");
            company = await res.json();
            if (seq !== null && seq !== modalLoadSeq) return;
            state.companies.push(company);
        } catch (e) {
            if (seq !== null && seq !== modalLoadSeq) return;
            container.innerHTML = '<span style="font-size:12px; color:var(--text-dim);">Could not load the company brief.</span>';
            return;
        }
    }
    renderCompanyBrief(company);
}

async function refreshCompanyBrief() {
    const job = state.activeJobModal;
    if (!job || !job.company_id) return;
    showToast("Refreshing company intelligence from live web...");
    try {
        const res = await fetch(`${API_BASE}/api/companies/${job.company_id}/refresh-intel`, { method: "POST" });
        if (!res.ok) throw new Error("Refresh failed");
        const company = await res.json();
        const index = state.companies.findIndex(c => c.id === company.id);
        if (index >= 0) state.companies[index] = company;
        else state.companies.push(company);
        renderCompanyBrief(company);
        showToast("Company intelligence updated!");
    } catch (e) {
        showToast("⚠️ Could not refresh company intelligence: " + e.message);
    }
}

async function loadJobHiringTeam(jobId, seq = null) {
    const container = document.getElementById("modal-hiring-team-list");
    if (!container || !jobId) return;
    container.innerHTML = '<div style="padding:15px; text-align:center; color:var(--text-dim);"><div class="spinner" style="margin:0 auto 8px auto;"></div>Locating hiring team and recruiters...</div>';

    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/hiring-team`);
        if (!res.ok) throw new Error("Failed to load hiring team");
        const data = await res.json();
        if (seq !== null && seq !== modalLoadSeq) return;

        if (!data.contacts || data.contacts.length === 0) {
            container.innerHTML = `
                <div style="background:rgba(255,255,255,0.03); border:1px solid var(--border-color); border-radius:8px; padding:15px; text-align:center; color:var(--text-dim);">
                    No verified contacts recorded yet for ${escapeHTML(data.company_name)}.
                </div>
            `;
            return;
        }

        container.innerHTML = data.contacts.map(c => {
            const initials = (c.author_name || "H L").split(" ").map(p => p[0]).join("").slice(0, 2).toUpperCase();
            return `
                <div class="hiring-contact-card">
                    <div class="hiring-contact-info">
                        <div class="hiring-contact-avatar">${escapeHTML(initials)}</div>
                        <div class="hiring-contact-details">
                            <h5>${escapeHTML(c.author_name)}</h5>
                            <p>${escapeHTML(c.author_headline)}</p>
                            <span style="font-size:10px; color:#89b4fa; text-transform:uppercase; font-weight:600; margin-top:2px; display:inline-block;">📡 ${escapeHTML(c.source)}</span>
                        </div>
                    </div>
                    <div class="hiring-contact-actions">
                        ${c.author_profile_url ? `
                            <a href="${c.author_profile_url}" target="_blank" class="btn btn-sm btn-outline" style="font-size:11px; padding:4px 8px;" title="View LinkedIn Profile">
                                👤 Profile ↗
                            </a>
                        ` : ''}
                        <button class="btn btn-sm btn-primary" style="font-size:11px; padding:4px 8px;" data-action="draft-outreach" data-name="${escapeHTML(c.author_name)}" data-title="${escapeHTML(state.activeJobModal?.title || '')}" data-company="${escapeHTML(data.company_name)}" title="Draft personalized recruiter outreach note">
                            💬 Draft Note
                        </button>
                    </div>
                </div>
            `;
        }).join("");
    } catch (e) {
        if (seq !== null && seq !== modalLoadSeq) return;
        container.innerHTML = `<div style="color:var(--text-dim); padding:10px;">Could not load hiring contacts.</div>`;
    }
}

function bridgeSkillGapInTailoring(skillName) {
    if (!state.activeJobModal) return;
    const tabTailorBtn = document.querySelector('.modal-tab-btn[data-tab="tailoring"]');
    if (tabTailorBtn) tabTailorBtn.click();
    const tailoringBox = document.getElementById("modal-tailoring-text");
    if (tailoringBox) {
        const existing = tailoringBox.innerText.replace(/Click '⚡ Tailor AI'.*/, '').trim();
        const bridgeTip = `🎯 **Target Skill Bridge (${skillName})**: Highlight your experience architecting data pipelines and query performance, and emphasize quick adaptability with ${skillName} in your project bullet points.\n\n`;
        tailoringBox.innerText = bridgeTip + existing;
        showToast(`⚡ Added tailoring tip for '${skillName}'`);
    }
}

function draftRecruiterOutreachFromContact(recruiterName, roleTitle, compName) {
    const tabOutreachBtn = document.querySelector('.modal-tab-btn[data-tab="outreach"]');
    if (tabOutreachBtn) tabOutreachBtn.click();
    const coldMsgEl = document.getElementById("modal-cold-msg-text");
    if (coldMsgEl) {
        const currentMsg = coldMsgEl.value;
        const personalized = `Hi ${recruiterName}, I noticed you are leading talent acquisition for ${compName}. With my backend and distributed systems experience, I'm excited about the ${roleTitle} role. Would love to connect!`;
        coldMsgEl.value = personalized;
        showToast(`💬 Personalized outreach note for ${recruiterName}!`);
    }
}

async function handleChatSubmit(e) {
    e.preventDefault();
    if (!state.activeJobModal) return;

    const input = document.getElementById("chat-user-input");
    const msg = input.value.trim();
    if (!msg) return;

    const container = document.getElementById("chat-messages");
    container.innerHTML += `<div class="chat-msg user">${escapeHTML(msg)}</div>`;
    input.value = "";
    container.scrollTop = container.scrollHeight;

    try {
        const res = await fetch(`${API_BASE}/api/jobs/${state.activeJobModal.id}/chat`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ message: msg })
        });
        const data = await res.json();
        container.innerHTML += `<div class="chat-msg coach">${escapeHTML(data.reply)}</div>`;
        container.scrollTop = container.scrollHeight;
    } catch (err) {
        container.innerHTML += `<div class="chat-msg coach text-danger">Error fetching coach advice.</div>`;
    }
}

async function updateJobStatus(jobId, newStatus, selectEl) {
    const previousStatus = (state.jobs.find(j => j.id === jobId) || {}).status;
    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/status`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ status: newStatus })
        });
        if (!res.ok) {
            let detail = `HTTP ${res.status}`;
            try {
                const errBody = await res.json();
                if (errBody && errBody.detail) detail = errBody.detail;
            } catch (parseErr) {
                // Non-JSON error body; keep the status-code message.
            }
            throw new Error(detail);
        }
        const updated = await res.json();
        const idx = state.jobs.findIndex(j => j.id === jobId);
        if (idx !== -1) state.jobs[idx] = updated;
        if (selectEl) {
            const slug = newStatus.toLowerCase().replace(/\s+/g, '-');
            selectEl.className = `status-dropdown status-${slug}`;
            selectEl.value = newStatus;
        }
        // Re-renders the feed AND refreshes the feed/tracker facet counts from state.jobs.
        applyJobFilters();
        refreshTrackerIfVisible();
        showToast(`Status updated to '${newStatus}'`);
    } catch (e) {
        console.error("Failed to update job status", e);
        // Never leave a control showing a stage that was not persisted.
        if (selectEl && previousStatus) selectEl.value = previousStatus;
        refreshTrackerIfVisible();
        showToast(`⚠️ Could not update stage: ${e.message}`);
    }
}

let scrapeAbortController = null;
let linkedinSyncAbortController = null;

function getTargetPreferences() {
    const countryVal = state.targetCountry === "all" ? "" : state.targetCountry;
    const workModeVal = state.targetWorkMode === "all" ? "" : state.targetWorkMode;
    return {
        target_titles: state.targetRoles.join(", "),
        target_locations: countryVal,
        target_cities: state.targetCities.join(", "),
        work_mode: workModeVal,
        timezone: state.userTimezone || ""
    };
}

function populateTimezoneSelect() {
    const el = document.getElementById("set-timezone");
    if (!el) return;
    let zones = [];
    try { zones = Intl.supportedValuesOf("timeZone"); } catch (e) { zones = []; }
    if (!zones || !zones.length) {
        zones = ["UTC", "Asia/Kolkata", "Asia/Dubai", "Asia/Singapore", "Europe/London",
                 "Europe/Dublin", "Europe/Berlin", "America/New_York", "America/Los_Angeles", "Australia/Sydney"];
    }
    if (!zones.includes("UTC")) zones = ["UTC", ...zones];
    el.innerHTML = zones.map(z => `<option value="${escapeHTML(z)}">${escapeHTML(z)}</option>`).join("");
    if (state.userTimezone && !zones.includes(state.userTimezone)) {
        el.insertAdjacentHTML("afterbegin", `<option value="${escapeHTML(state.userTimezone)}">${escapeHTML(state.userTimezone)}</option>`);
    }
    el.value = state.userTimezone || "UTC";
}

function handleTimezoneChange(value) {
    state.userTimezone = value || "UTC";
    localStorage.setItem("job_agent_timezone", state.userTimezone);
    schedulePreferencesPersist();
    // Refresh any time-bearing views that are already rendered.
    try { if (typeof fetchOperationLogs === "function") fetchOperationLogs(); } catch (e) {}
    try { if (typeof fetchTasksStatus === "function") fetchTasksStatus(); } catch (e) {}
    try { if (typeof applyJobFilters === "function") applyJobFilters(); } catch (e) {}
    showToast(`🕒 Timezone set to ${state.userTimezone}`);
}

// -------------------------------------------------------------
// Server-persisted preferences, opt-in feature flags & BYOK settings
// -------------------------------------------------------------
let featureFlags = {};
let availableFeatures = {};

const ALL_FEATURE_KEYS = [
    "ats_portals", "google_jobs", "linkedin_sync", "gmail_sync",
    "ats_greenhouse", "ats_lever", "ats_ashby", "ats_hirist",
    "ats_smartrecruiters", "ats_workable", "ats_workday", "ats_adp", "ats_uber", "ats_custom_html",
    "resume_gap_insights"
];

function applyFeatureFlags(flags) {
    featureFlags = flags || {};
    // The channel panel and the preferences fetch race on load: whichever finishes second must
    // repaint, or a channel reads "Disabled" after its flag has already arrived.
    if (document.getElementById("gmail-engine-status")) loadDiscoveryEngineHealth();
    const map = {
        ats_portals: "trigger-scrape-btn",
        google_jobs: "trigger-google-jobs-btn",
        linkedin_sync: "trigger-linkedin-sync-btn"
    };
    Object.entries(map).forEach(([feat, id]) => {
        const el = document.getElementById(id);
        if (el) el.style.display = featureFlags[feat] ? "" : "none";
    });
    // Channel tiles in the discovery panel must follow the same flags: a disabled channel that
    // still renders a "Scan" button invites a click that the backend will refuse.
    const channelTiles = { google_jobs: "channel-google-jobs" };
    Object.entries(channelTiles).forEach(([feat, id]) => {
        const el = document.getElementById(id);
        if (el) el.style.display = featureFlags[feat] ? "" : "none";
    });
    // (b) LinkedIn-free fallback hint: reassure that LinkedIn roles are still discoverable.
    const liHint = document.getElementById("linkedin-free-hint");
    if (liHint) {
        liHint.innerText = featureFlags.linkedin_sync
            ? ""
            : "LinkedIn automation is off — LinkedIn roles still flow in via Gmail job-alert emails and Google for Jobs.";
    }
    // (b2) One-time runtime warning per session when authenticated LinkedIn automation is active.
    if (featureFlags.linkedin_sync && !sessionStorage.getItem("job_agent_linkedin_warned")) {
        sessionStorage.setItem("job_agent_linkedin_warned", "1");
        showToast("⚠️ LinkedIn automation is ON — automated session use may risk account limits. Use at your own risk.");
    }
    // (c) Sync All: reflect how many stages the one-shot will run (mirrors backend stage plan).
    const statusEnabled = !!(featureFlags.ats_hirist || featureFlags.ats_greenhouse
        || featureFlags.ats_lever || featureFlags.ats_smartrecruiters || featureFlags.gmail_sync);
    const enabled = (featureFlags.ats_portals ? 1 : 0)
        + (featureFlags.google_jobs ? 1 : 0)
        + (featureFlags.linkedin_sync ? 1 : 0)
        + (statusEnabled ? 1 : 0);
    const syncAllBtn = document.getElementById("trigger-sync-all-btn");
    const countEl = document.getElementById("sync-all-enabled-count");
    if (countEl) countEl.textContent = enabled;
    if (syncAllBtn) {
        syncAllBtn.disabled = enabled === 0;
        syncAllBtn.title = enabled === 0
            ? "No channels enabled — enable discovery features in Settings → Discovery Features."
            : "Run every enabled discovery & application-status channel in one background task";
    }
}

// -------------------------------------------------------------
// Risk-feature consent gate (explicit acknowledgment required)
// -------------------------------------------------------------
// The backend is the source of truth for which features need consent
// (consent_required_features, mirroring CONSENT_REQUIRED_FEATURES); this fallback only
// covers the first render before preferences load.
const CONSENT_REQUIRED_KEYS_FALLBACK = [
    "linkedin_sync",
    "ats_smartrecruiters", "ats_workable", "ats_workday", "ats_adp", "ats_uber", "ats_custom_html"
];
let consentRequiredKeys = CONSENT_REQUIRED_KEYS_FALLBACK.slice();
let featureConsents = {};
let consentVersion = 1;
let _pendingConsentKey = null;
let _resumeSaveAfterConsent = false;

function hasConsentFor(key) {
    const rec = featureConsents[key];
    return !!(rec && rec.ack && Number(rec.version || 0) === Number(consentVersion));
}

function initConsentGate() {
    consentRequiredKeys.forEach(key => {
        const el = document.getElementById(`set-feat-${key}`);
        if (!el || el.dataset.consentBound === "1") return;
        el.dataset.consentBound = "1";
        el.addEventListener("change", (e) => {
            // Revert an unacknowledged risk-feature toggle and ask for consent instead.
            if (e.target.checked && !hasConsentFor(key)) {
                e.target.checked = false;
                openConsentModal(key);
            }
        });
    });
    const ack = document.getElementById("consent-ack");
    if (ack && ack.dataset.consentBound !== "1") {
        ack.dataset.consentBound = "1";
        ack.addEventListener("change", () => {
            const btn = document.getElementById("consent-enable-btn");
            if (btn) btn.disabled = !ack.checked;
        });
    }
}

function openConsentModal(key, resumeSave = false) {
    _pendingConsentKey = key;
    _resumeSaveAfterConsent = resumeSave;
    const ack = document.getElementById("consent-ack");
    if (ack) ack.checked = false;
    const btn = document.getElementById("consent-enable-btn");
    if (btn) btn.disabled = true;
    const modal = document.getElementById("consent-modal");
    if (modal) modal.classList.remove("hidden");
}

function closeConsentModal() {
    // If dismissed without acknowledging, restore the toggle to its real (unconsented) state.
    const key = _pendingConsentKey;
    if (key && !hasConsentFor(key)) {
        const el = document.getElementById(`set-feat-${key}`);
        if (el) el.checked = false;
    }
    _pendingConsentKey = null;
    _resumeSaveAfterConsent = false;
    const modal = document.getElementById("consent-modal");
    if (modal) modal.classList.add("hidden");
}

async function confirmConsent() {
    const key = _pendingConsentKey;
    if (!key) { closeConsentModal(); return; }
    const resumeSave = _resumeSaveAfterConsent;
    try {
        const res = await fetch(`${API_BASE}/api/preferences`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ consents: { [key]: { ack: true } } }),
        });
        if (!res.ok) throw new Error("Failed to record consent");
        const data = await res.json();
        featureConsents = data.consents || featureConsents;
        consentVersion = data.consent_version || consentVersion;
        const el = document.getElementById(`set-feat-${key}`);
        if (el) el.checked = true;
    } catch (e) {
        showToast("⚠️ " + e.message);
    }
    closeConsentModal();
    // When consent was requested from the Save flow, retry the save now that the gate is satisfied.
    if (resumeSave && hasConsentFor(key)) {
        saveSettingsModal();
    }
}

/**
 * Renders the server-owned similarity thresholds into the settings copy, so the SPA never quotes
 * a percentage the backend does not use.
 */
function renderSimilarityThresholds(thresholds) {
    const pct = Number(thresholds && thresholds.dismissal);
    if (!Number.isFinite(pct)) return;
    document.querySelectorAll("[data-similarity-threshold]").forEach(el => {
        el.textContent = `${Math.round(pct * 100)}%`;
    });
}

async function loadPreferencesFromServer() {
    try {
        const res = await fetch(`${API_BASE}/api/preferences`);
        if (!res.ok) return;
        const data = await res.json();
        if (data.target_titles) state.targetRoles = data.target_titles.split(",").map(s => s.trim()).filter(Boolean);
        if (data.target_cities) state.targetCities = data.target_cities.split(",").map(s => s.trim()).filter(Boolean);
        sanitizeTargetCities();
        // Empty server values mean "all" — honor them instead of keeping stale localStorage defaults.
        if (data.target_country !== undefined && data.target_country !== null) {
            state.targetCountry = data.target_country || "all";
        }
        if (data.work_mode !== undefined && data.work_mode !== null) {
            state.targetWorkMode = data.work_mode || "all";
        }
        if (data.timezone) {
            state.userTimezone = data.timezone;
            localStorage.setItem("job_agent_timezone", data.timezone);
        }
        availableFeatures = data.available_features || {};
        featureConsents = data.consents || {};
        consentVersion = data.consent_version || 1;
        if (Array.isArray(data.consent_required_features) && data.consent_required_features.length) {
            consentRequiredKeys = data.consent_required_features;
            initConsentGate();
        }
        if (data.excluded_companies !== undefined && data.excluded_companies !== null) {
            state.excludedCompanies = data.excluded_companies;
        }
        if (data.skip_topics !== undefined && data.skip_topics !== null) {
            state.skipTopics = data.skip_topics;
        }
        if (Array.isArray(data.extra_skills)) {
            state.extraSkills = data.extra_skills;
        }
        if (data.country_hubs && Object.keys(data.country_hubs).length) {
            COUNTRIES_HUBS_DATA = data.country_hubs;
        }
        applyTrackerUiState(data.ui || {});
        renderSimilarityThresholds(data.similarity_thresholds || {});
        applyFeatureFlags(data.features || {});
        initTargetPreferences();
    } catch (e) {
        console.debug("Server preferences load skipped:", e);
    }
}

async function persistPreferencesToServer(featuresOverride, excludedOverride, skipTopicsOverride) {
    try {
        const prefs = getTargetPreferences();
        const payload = { ...prefs, features: featuresOverride || featureFlags };
        const excluded = excludedOverride !== undefined ? excludedOverride : state.excludedCompanies;
        if (excluded !== undefined && excluded !== null) payload.excluded_companies = excluded;
        const skipTopics = skipTopicsOverride !== undefined ? skipTopicsOverride : state.skipTopics;
        if (skipTopics !== undefined && skipTopics !== null) payload.skip_topics = skipTopics;
        if (state.extraSkills !== undefined && state.extraSkills !== null) {
            payload.extra_skills = state.extraSkills;
        }
        await fetch(`${API_BASE}/api/preferences`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });
    } catch (e) {
        console.debug("Server preferences save skipped:", e);
    }
}

let _prefsPersistTimer = null;
function schedulePreferencesPersist() {
    // Debounced: persist preference edits so background/scheduled scans stay in sync.
    if (_prefsPersistTimer) clearTimeout(_prefsPersistTimer);
    _prefsPersistTimer = setTimeout(() => { persistPreferencesToServer(); }, 700);
}

function switchSettingsTab(name) {
    document.querySelectorAll("#settings-section [data-settings-tab]").forEach(btn => {
        btn.classList.toggle("active", btn.getAttribute("data-settings-tab") === name);
    });
    ["preferences", "sources", "features", "models", "gmail"].forEach(t => {
        const el = document.getElementById(`settings-tab-${t}`);
        if (el) el.style.display = (t === name) ? "block" : "none";
    });
}

async function populateSettingsPanel() {
    renderTargetRolesChips();
    renderTargetCitiesChips();
    populateTimezoneSelect();
    ALL_FEATURE_KEYS.forEach(f => {
        const el = document.getElementById(`set-feat-${f}`);
        if (el) el.checked = !!featureFlags[f];
    });
    const exclEl = document.getElementById("set-excluded-companies");
    if (exclEl) exclEl.value = (state.excludedCompanies !== undefined && state.excludedCompanies !== null)
        ? state.excludedCompanies : "amazon";
    const skipTopicsEl = document.getElementById("set-skip-topics");
    if (skipTopicsEl) skipTopicsEl.value = (state.skipTopics !== undefined && state.skipTopics !== null)
        ? state.skipTopics : "";
    const extraSkillsEl = document.getElementById("set-extra-skills");
    if (extraSkillsEl) extraSkillsEl.value = Array.isArray(state.extraSkills)
        ? state.extraSkills.join(", ") : "";
    try {
        const res = await fetch(`${API_BASE}/api/settings/llm`);
        if (res.ok) {
            const s = await res.json();
            document.getElementById("set-allow-cloud").checked = !!s.allow_cloud_fallback;
            document.getElementById("set-openai-status").innerText = s.openai_configured ? "(configured)" : "(not set)";
            document.getElementById("set-gemini-status").innerText = s.gemini_configured ? "(configured)" : "(not set)";
            document.getElementById("set-anthropic-status").innerText = s.anthropic_configured ? "(configured)" : "(not set)";
        }
    } catch (e) { /* settings endpoint optional */ }
    loadSkipTopicSuggestions();
    loadGmailSection();
    loadEmbeddingSection();
    switchSettingsTab("preferences");
}

async function loadSkipTopicSuggestions() {
    const box = document.getElementById("skip-topic-suggestions");
    if (!box) return;
    box.textContent = "";
    try {
        const res = await fetch(`${API_BASE}/api/preferences/skip-suggestions`);
        if (!res.ok) return;
        const suggestions = (await res.json()).suggestions || [];
        if (!suggestions.length) return;
        const label = document.createElement("span");
        label.textContent = "Suggested from repeated dismissals: ";
        box.appendChild(label);
        suggestions.forEach(item => {
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "chip-btn";
            btn.textContent = `${item.topic} (${item.count}) +`;
            btn.title = "Add to skip topics";
            btn.addEventListener("click", () => addSkipTopicSuggestion(item.topic));
            box.appendChild(btn);
        });
    } catch (e) { /* suggestions are optional */ }
}

async function addSkipTopicSuggestion(topic) {
    const el = document.getElementById("set-skip-topics");
    if (!el) return;
    const current = el.value.split(",").map(t => t.trim()).filter(t => t);
    if (!current.some(t => t.toLowerCase() === topic.toLowerCase())) current.push(topic);
    el.value = current.join(", ");
    state.skipTopics = el.value;
    await persistPreferencesToServer(undefined, undefined, el.value);
    loadSkipTopicSuggestions();
}

async function loadEmbeddingSection() {
    const statusEl = document.getElementById("set-embedding-status");
    if (!statusEl) return;
    try {
        const res = await fetch(`${API_BASE}/api/settings/embeddings`);
        if (!res.ok) { statusEl.innerText = "Embedding settings unavailable."; return; }
        const s = await res.json();
        const backendEl = document.getElementById("set-embedding-backend");
        if (backendEl) backendEl.value = s.backend;
        const modelEl = document.getElementById("set-embedding-model");
        if (modelEl && !modelEl.value) modelEl.value = s.model;
        const urlEl = document.getElementById("set-embedding-server-url");
        if (urlEl) urlEl.value = s.server_url || "";
        const srvModelEl = document.getElementById("set-embedding-server-model");
        if (srvModelEl) srvModelEl.value = s.server_model || "";
        const dlEl = document.getElementById("set-embedding-allow-download");
        if (dlEl) dlEl.checked = !!s.allow_download;
        statusEl.innerText = `Active: ${s.active_backend} · ${s.dim}-d · standalone model ${s.model_cached ? "cached" : "not cached"}.`;
    } catch (e) {
        statusEl.innerText = "Embedding settings unavailable.";
    }
}

async function downloadEmbeddingModel() {
    showToast("⬇️ Downloading embedding model (this may take a moment)…");
    try {
        const res = await fetch(`${API_BASE}/api/settings/embeddings/download`, { method: "POST" });
        if (!res.ok) throw new Error("Download failed");
        const s = await res.json();
        showToast(s.model_cached ? "✅ Embedding model ready." : "⚠️ Model not cached yet — check network/logs.");
    } catch (e) {
        showToast("⚠️ " + e.message);
    }
    loadEmbeddingSection();
}

async function loadGmailSection() {
    const statusEl = document.getElementById("gmail-status");
    if (!statusEl) return;
    try {
        const res = await fetch(`${API_BASE}/api/gmail/status`);
        if (!res.ok) { statusEl.innerText = "Gmail status unavailable."; return; }
        const s = await res.json();
        // Pre-fill the client ID so the ID/secret pair can't silently drift apart.
        const idInput = document.getElementById("gmail-client-id");
        if (idInput && !idInput.value && s.client_id) {
            idInput.value = s.client_id;
        }
        const labelsInput = document.getElementById("gmail-status-labels");
        if (labelsInput && document.activeElement !== labelsInput) {
            labelsInput.value = s.status_labels || "";
        }
        const sendersInput = document.getElementById("gmail-extra-senders");
        if (sendersInput && document.activeElement !== sendersInput) {
            sendersInput.value = s.extra_senders || "";
        }
        if (s.secret_looks_invalid) {
            statusEl.innerText = "⚠️ The saved Client Secret looks like the Client ID. Re-paste the real secret (starts with 'GOCSPX-').";
        } else if (s.connected) {
            statusEl.innerText = `✅ Connected${s.email ? " as " + s.email : ""}.`;
        } else if (s.needs_reconnect) {
            const when = s.token_expired_at ? formatDateTime(s.token_expired_at) : "";
            statusEl.innerText = `⚠️ Reconnect required — Google rejected the stored token${when ? " (expired " + when + ")" : ""}. Application sync has been running on the reduced browser fallback.`;
        } else if (s.client_id_set && s.client_secret_set) {
            statusEl.innerText = "Client saved — not connected. Click Connect Gmail to authorize.";
        } else {
            statusEl.innerText = "Not configured.";
        }
        state.gmailStatus = s;
        loadDiscoveryEngineHealth();
    } catch (e) {
        statusEl.innerText = "Gmail status unavailable.";
    }
}

// Queues the Gmail sync as a background task (issue #84): the run then shows up in the task
// panel/SSE feed and leaves an OperationLog entry, instead of blocking the button with no trace.
async function syncGmailNow() {
    const btn = document.getElementById("gmail-engine-sync-btn");
    if (btn) { btn.disabled = true; btn.innerText = "Queueing…"; }
    try {
        const res = await fetch(`${API_BASE}/api/tasks/sync/gmail`, { method: "POST" });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Could not queue the Gmail sync");
        showToast("📧 Gmail sync queued — track it in Background Jobs & Queue.");
        fetchTasksStatus(true);
    } catch (e) {
        showToast("⚠️ " + e.message);
    } finally {
        if (btn) { btn.disabled = false; btn.innerText = "Sync now"; }
    }
}

// Renders real channel health for the Discovery Engines panel. The badge used to be a
// hardcoded literal, so a dead channel still read as "available".
function loadDiscoveryEngineHealth() {
    const s = state.gmailStatus;
    const statusEl = document.getElementById("gmail-engine-status");
    const badgeEl = document.getElementById("discovery-engine-badge");
    const gmailEnabled = !!featureFlags.gmail_sync;

    let gmailState = "Disabled — enable Gmail sync in Discovery Features.";
    let gmailBad = false;
    if (gmailEnabled && s) {
        if (s.connected) {
            gmailState = `Connected${s.email ? " as " + s.email : ""} — metadata + snippet only.`;
        } else if (s.needs_reconnect) {
            const when = s.token_expired_at ? formatDateTime(s.token_expired_at) : "";
            gmailState = `Needs reconnect${when ? " — token expired " + when : ""}.`;
            gmailBad = true;
        } else if (s.client_id_set && s.client_secret_set) {
            gmailState = "Client saved, not connected — click Connect Gmail in the Gmail API tab.";
            gmailBad = true;
        } else {
            gmailState = "Not configured — add a Google OAuth client in the Gmail API tab.";
            gmailBad = true;
        }
    } else if (gmailEnabled && !s) {
        gmailState = "Status unavailable.";
        gmailBad = true;
    }
    if (statusEl) {
        statusEl.innerText = (gmailBad ? "⚠️ " : "") + gmailState;
    }
    const syncBtn = document.getElementById("gmail-engine-sync-btn");
    if (syncBtn) syncBtn.disabled = !gmailEnabled || !s || !s.connected;

    if (badgeEl) {
        // Was a hardcoded "6 Available" literal: it read as healthy even when a channel was dead.
        const degraded = gmailBad ? 1 : 0;
        badgeEl.innerText = degraded ? `${degraded} needs attention` : "All channels healthy";
        badgeEl.classList.toggle("active", !degraded);
    }

    // Dashboard banner: only when something the operator enabled is actually broken.
    const banner = document.getElementById("discovery-health-banner");
    if (banner) {
        if (gmailBad && gmailEnabled && !state.discoveryBannerDismissed) {
            const when = s && s.token_expired_at ? ` (expired ${formatDateTime(s.token_expired_at)})` : "";
            banner.innerHTML = `
                <span>⚠️ <strong>Gmail sync is degraded${when}.</strong>
                Application-status emails are only being read by the reduced browser fallback.</span>
                <button class="btn btn-sm btn-primary" onclick="navigateToSection('settings'); switchSettingsTab('gmail')">Reconnect</button>
                <button class="btn btn-sm btn-outline" onclick="dismissDiscoveryBanner()">Dismiss</button>
            `;
            banner.classList.remove("hidden");
        } else {
            banner.classList.add("hidden");
        }
    }
}

function dismissDiscoveryBanner() {
    state.discoveryBannerDismissed = true;
    const banner = document.getElementById("discovery-health-banner");
    if (banner) banner.classList.add("hidden");
}

// -------------------------------------------------------------
// Email review queue (anti-fatigue, issue #76)
// -------------------------------------------------------------

// Loads staged application emails and renders one card in the review-banner slot,
// plus a "N awaiting review" counter in the Gmail settings tab.
async function loadEmailReviewQueue() {
    try {
        const res = await fetch(`${API_BASE}/api/email/applications/pending`);
        if (!res.ok) return;
        const data = await res.json();
        state.emailReview = data;
        renderEmailReviewBanner();
        renderEmailReviewCounter();
    } catch (e) {
        console.error("Failed to load email review queue", e);
    }
}

function renderEmailReviewCounter() {
    const el = document.getElementById("email-review-counter");
    if (!el) return;
    const n = (state.emailReview && state.emailReview.count) || 0;
    if (n <= 0) { el.style.display = "none"; return; }
    el.style.display = "";
    el.innerHTML = `📥 <strong>${n}</strong> application email(s) awaiting review — open them in the job feed banner.`;
}

function renderEmailReviewBanner() {
    const banner = document.getElementById("email-review-banner");
    if (!banner) return;
    const items = (state.emailReview && state.emailReview.items) || [];
    if (!items.length) { banner.classList.add("hidden"); banner.innerHTML = ""; return; }
    const expanded = !!state.emailReviewExpanded;
    const visible = expanded ? items : items.slice(0, 1);
    const extra = items.length - visible.length;

    const row = (item) => {
        const domainLabel = item.domain || item.company;
        const candidates = item.candidate_jobs || [];
        // Identical titles are common (one employer, several postings with the same title), so
        // every option carries the tracker row id and the employer requisition id — the number
        // the mail's subject usually quotes — plus location, so a pick can be verified before
        // the mail is attached to the wrong application.
        const optionLabel = (j) => {
            const bits = [`#${j.id}`, j.title, `(${j.status})`];
            if (j.requisition_id) bits.push(`req ${j.requisition_id}`);
            if (j.location) bits.push(j.location);
            return bits.join(" · ");
        };
        // The mail quotes an employer requisition; when exactly one tracked row stores it, that
        // row is the application the mail is about — preselect it instead of leaving the operator
        // to compare numbers by eye.
        const req = String(item.requisition_id || "").trim();
        const reqMatches = req ? candidates.filter((j) => String(j.requisition_id || "").trim() === req) : [];
        const statedReq = req ? ` (req ${escapeHTML(req)})` : "";
        const picker = candidates.length ? `
                    <select id="email-review-target-${item.id}" class="filter-select" title="Attach this email to an existing application">
                        <option value="">Create a new row</option>
                        ${candidates.map(j => `<option value="${j.id}"${reqMatches.length === 1 && reqMatches[0].id === j.id ? " selected" : ""} title="${escapeHTML(optionLabel(j))}">${escapeHTML(optionLabel(j))}</option>`).join("")}
                    </select>` : "";
        return `
            <div class="email-review-row">
                <span class="sync-banner-icon">📥</span>
                <span class="sync-banner-text">
                    <strong>${escapeHTML(item.company)} · ${escapeHTML(item.role)}</strong>${statedReq}
                    (${escapeHTML(item.event_type)}) — tracked application from an email awaiting
                    your decision
                </span>
                <span class="sync-banner-actions">${picker}
                    <button class="btn btn-sm btn-primary" onclick="emailReviewAccept(${item.id})">Track application</button>
                    <button class="btn btn-sm btn-outline" onclick="emailReviewIgnore(${item.id})">Ignore</button>
                    <button class="btn btn-sm btn-outline" onclick="emailReviewIgnoreDomain(${item.id})" title="Never show from ${escapeHTML(domainLabel)}">Ignore ${escapeHTML(domainLabel)}</button>
                </span>
            </div>
        `;
    };

    banner.classList.remove("hidden");
    banner.classList.add("email-review-banner");
    banner.innerHTML = `
        ${visible.map(row).join("")}
        ${items.length > 1 ? `
            <div class="email-review-footer">
                <button class="btn btn-sm btn-outline" onclick="toggleEmailReview()">
                    ${extra > 0 ? `+${extra} more — review each` : "Show fewer"}
                </button>
            </div>
        ` : ""}
    `;
}

function toggleEmailReview() {
    state.emailReviewExpanded = !state.emailReviewExpanded;
    renderEmailReviewBanner();
}

async function emailReviewAccept(id) {
    try {
        const picker = document.getElementById(`email-review-target-${id}`);
        const jobId = picker && picker.value ? `?job_id=${encodeURIComponent(picker.value)}` : "";
        const res = await fetch(`${API_BASE}/api/email/applications/pending/${id}/accept${jobId}`, { method: "POST" });
        const data = await res.json();
        if (data.ok) {
            showToast("✅ Application tracked.");
            await loadEmailReviewQueue();
        } else {
            showToast("⚠️ " + (data.detail || "Could not track."));
        }
    } catch (e) { showToast("⚠️ " + e.message); }
}

async function emailReviewIgnore(id) {
    try {
        const res = await fetch(`${API_BASE}/api/email/applications/pending/${id}/ignore`, { method: "POST" });
        const data = await res.json();
        if (data.ok) {
            showToast("Ignored. This employer+role won't resurface.");
            await loadEmailReviewQueue();
        } else {
            showToast("⚠️ " + (data.detail || "Could not ignore."));
        }
    } catch (e) { showToast("⚠️ " + e.message); }
}

async function emailReviewIgnoreDomain(id) {
    try {
        const res = await fetch(`${API_BASE}/api/email/applications/pending/${id}/ignore-domain`, { method: "POST" });
        const data = await res.json();
        if (data.ok) {
            showToast("Ignored everything from this employer.");
            await loadEmailReviewQueue();
        } else {
            showToast("⚠️ " + (data.detail || "Could not ignore."));
        }
    } catch (e) { showToast("⚠️ " + e.message); }
}

async function saveGmailCredentials() {
    const clientId = document.getElementById("gmail-client-id").value.trim();
    const clientSecret = document.getElementById("gmail-client-secret").value.trim();
    const labels = (document.getElementById("gmail-status-labels")?.value || "").trim();
    const senders = (document.getElementById("gmail-extra-senders")?.value || "").trim();
    if (!clientId && !clientSecret && !labels && !senders) {
        showToast("Enter a client ID, secret, or a mail source first.");
        return;
    }
    try {
        const res = await fetch(`${API_BASE}/api/gmail/credentials`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                client_id: clientId, client_secret: clientSecret,
                status_labels: labels, extra_senders: senders
            })
        });
        if (!res.ok) throw new Error((await res.json()).detail || "Failed to save client");
        showToast("🔐 Gmail settings saved.");
        document.getElementById("gmail-client-secret").value = "";
        loadGmailSection();
    } catch (e) {
        showToast("⚠️ " + e.message);
    }
}

async function connectGmail() {
    try {
        const res = await fetch(`${API_BASE}/api/gmail/connect`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || "Connect failed");
        window.open(data.auth_url, "_blank");
        showToast("Approve access in the Google tab, then reopen Settings to refresh status.");
    } catch (e) {
        showToast("⚠️ " + e.message);
    }
}

async function disconnectGmail() {
    try {
        await fetch(`${API_BASE}/api/gmail/disconnect`, { method: "POST" });
        showToast("Gmail disconnected.");
        loadGmailSection();
    } catch (e) {
        showToast("⚠️ " + e.message);
    }
}

async function saveSettingsModal() {
    // Discovery preferences are edited via the rich chips and auto-persisted; here we
    // persist features + BYOK settings and re-commit the current preferences.
    const features = {};
    ALL_FEATURE_KEYS.forEach(f => {
        const el = document.getElementById(`set-feat-${f}`);
        if (el) features[f] = el.checked;
    });
    // A consent-required feature cannot be saved as enabled until it has been acknowledged.
    const unconsented = consentRequiredKeys.find(k => features[k] && !hasConsentFor(k));
    if (unconsented) {
        openConsentModal(unconsented, true);
        return;
    }
    const exclEl = document.getElementById("set-excluded-companies");
    const excluded = exclEl ? exclEl.value : undefined;
    const skipTopicsEl = document.getElementById("set-skip-topics");
    const skipTopics = skipTopicsEl ? skipTopicsEl.value : undefined;
    const extraSkillsEl = document.getElementById("set-extra-skills");
    const extraSkills = extraSkillsEl
        ? extraSkillsEl.value
              .split(",")
              .map(s => s.trim())
              .filter(s => s)
        : [];
    if (extraSkills.length > 0 || state.extraSkills !== undefined) {
        state.extraSkills = extraSkills;
    }
    await persistPreferencesToServer(features, excluded, skipTopics);
    applyFeatureFlags(features);

    const body = { allow_cloud_fallback: document.getElementById("set-allow-cloud").checked };
    const oa = document.getElementById("set-openai-key").value.trim();
    const ge = document.getElementById("set-gemini-key").value.trim();
    const an = document.getElementById("set-anthropic-key").value.trim();
    if (oa) body.openai_api_key = oa;
    if (ge) body.gemini_api_key = ge;
    if (an) body.anthropic_api_key = an;
    try {
        await fetch(`${API_BASE}/api/settings/llm`, {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
    } catch (e) { /* ignore */ }

    const embModelEl = document.getElementById("set-embedding-model");
    const embBackendEl = document.getElementById("set-embedding-backend");
    const embDownloadEl = document.getElementById("set-embedding-allow-download");
    const embUrlEl = document.getElementById("set-embedding-server-url");
    const embSrvModelEl = document.getElementById("set-embedding-server-model");
    if (embBackendEl) {
        try {
            await fetch(`${API_BASE}/api/settings/embeddings`, {
                method: "PUT",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    backend: embBackendEl.value,
                    model: embModelEl ? embModelEl.value.trim() : undefined,
                    allow_download: embDownloadEl ? embDownloadEl.checked : undefined,
                    server_url: embUrlEl ? embUrlEl.value.trim() : undefined,
                    server_model: embSrvModelEl ? embSrvModelEl.value.trim() : undefined
                })
            });
        } catch (e) { /* ignore */ }
    }

    initTargetPreferences();
    clearSettingsDirty();
    showToast("⚙️ Settings saved.");
}

async function saveAndScanTargetedJobs() {
    const prefs = getTargetPreferences();
    localStorage.setItem("job_agent_target_roles", JSON.stringify(state.targetRoles));
    localStorage.setItem("job_agent_target_cities", JSON.stringify(state.targetCities));
    localStorage.setItem("job_agent_target_country", state.targetCountry);
    localStorage.setItem("job_agent_target_workmode", state.targetWorkMode);
    persistPreferencesToServer();
    
    const roleStr = state.targetRoles.length ? state.targetRoles.join(", ") : "All Roles";
    const cityStr = state.targetCities.length ? state.targetCities.join(", ") : (state.targetCountry || "Global");
    const wmStr = state.targetWorkMode || "Any Mode";

    showToast(`🎯 Scanning career boards for: "${roleStr}" | 🏙️ "${cityStr}" | 💼 "${wmStr}"...`);
    await triggerScrape();
}

async function pruneNonMatchingJobs() {
    const prefs = getTargetPreferences();
    const roleStr = state.targetRoles.length ? state.targetRoles.join(", ") : "All Roles";
    const cityStr = state.targetCities.length ? state.targetCities.join(", ") : (state.targetCountry || "Global");
    const wmStr = state.targetWorkMode || "Any Mode";

    if (!confirm(`Prune unapplied jobs that do not match:\n• Roles: "${roleStr}"\n• Cities/Location: "${cityStr}"\n• Work Mode: "${wmStr}"\n\nOnly 'To Apply' jobs are removed. Shortlisted, Applied, Screening, Interview and Offered jobs are preserved.`)) {
        return;
    }

    showToast("🧹 Pruning non-matching job listings...");
    try {
        const res = await fetch(`${API_BASE}/api/jobs/prune`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(prefs)
        });
        if (!res.ok) throw new Error("Prune failed");
        const data = await res.json();
        showToast(data.message);
        await fetchJobs();
    } catch (e) {
        alert("Failed to prune jobs: " + e.message);
    }
}

async function triggerScrape() {
    const btn = document.getElementById("trigger-scrape-btn");
    const stopBtn = document.getElementById("btn-stop-scrape");
    
    scrapeAbortController = new AbortController();
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner" style="width:14px;height:14px;display:inline-block;"></span> Scanning...`;
    }
    if (stopBtn) stopBtn.classList.remove("hidden");

    const prefs = getTargetPreferences();

    startFastQueuePolling();
    try {
        const res = await fetch(`${API_BASE}/api/jobs/scrape`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(prefs),
            signal: scrapeAbortController.signal
        });
        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || `Server returned status ${res.status}`);
        }
        const data = await res.json();
        showToast(data.message || "Discovery scan completed.");
        await fetchJobs();
        await fetchCompanies();
    } catch (e) {
        if (e.name === "AbortError") {
            showToast("Job scan stopped by user.");
        } else {
            showToast(`Scan Notice: ${e.message || "Scan interrupted."}`);
        }
    } finally {
        stopFastQueuePolling();
        scrapeAbortController = null;
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `${svgIcon("bolt")} Scan portals`;
        }
        if (stopBtn) stopBtn.classList.add("hidden");
    }
}

async function stopScrape() {
    const stopBtn = document.getElementById("btn-stop-scrape");
    if (stopBtn) {
        stopBtn.disabled = true;
        stopBtn.innerText = "Stopping...";
    }
    
    if (scrapeAbortController) {
        scrapeAbortController.abort();
    }

    try {
        await fetch(`${API_BASE}/api/jobs/scrape/stop`, { method: "POST" });
        showToast("Job scanning process stopped.");
        fetchJobs();
        fetchCompanies();
    } catch (e) {
        console.error("Failed to signal stop scrape", e);
    } finally {
        stopFastQueuePolling();
        if (stopBtn) {
            stopBtn.disabled = false;
            stopBtn.innerText = "🛑 Stop Scan";
            stopBtn.classList.add("hidden");
        }
    }
}

async function triggerLinkedInSync() {
    const btn = document.getElementById("trigger-linkedin-sync-btn");
    const stopBtn = document.getElementById("btn-stop-linkedin-sync");

    linkedinSyncAbortController = new AbortController();
    btn.disabled = true;
    btn.innerHTML = `<span class="spinner" style="width:14px;height:14px;display:inline-block;"></span> Syncing LinkedIn...`;
    if (stopBtn) stopBtn.classList.remove("hidden");

    startFastQueuePolling();
    try {
        showToast("🔗 Syncing LinkedIn live alerts & saved jobs...");
        const res = await fetch(`${API_BASE}/api/linkedin/sync`, {
            method: "POST",
            signal: linkedinSyncAbortController.signal
        });
        const data = await res.json();
        if (res.status === 202) {
            // A scan already owns the browser profile: this request was queued as a background
            // task and starts on its own when the running scan finishes.
            showToast(data.message || "LinkedIn sync queued behind a running scan.", 6000);
            fetchTasksStatus(true);
            return;
        }
        if (!res.ok) {
            throw new Error(data.detail || data.message || "Failed to sync LinkedIn");
        }
        showToast(data.message);
        await fetchJobs();
        await fetchCompanies();
    } catch (e) {
        if (e.name === "AbortError") {
            showToast("LinkedIn sync cancelled by user.");
        } else if (e instanceof TypeError) {
            // fetch() rejects with a TypeError when no response arrives at all (server restart or
            // unreachable backend); echoing "Failed to fetch" tells the user nothing actionable.
            showToast("⚠️ LinkedIn sync lost its connection — the backend restarted or is unreachable. Retry once it is back.");
        } else {
            showToast("⚠️ " + e.message);
        }
    } finally {
        stopFastQueuePolling();
        linkedinSyncAbortController = null;
        btn.disabled = false;
        btn.innerHTML = `<span class="btn-icon">🔗</span> Sync LinkedIn (Alerts & Saved)`;
        if (stopBtn) stopBtn.classList.add("hidden");
    }
}

async function stopLinkedInSync() {
    const stopBtn = document.getElementById("btn-stop-linkedin-sync");
    if (stopBtn) {
        stopBtn.disabled = true;
        stopBtn.innerText = "Stopping...";
    }

    if (linkedinSyncAbortController) {
        linkedinSyncAbortController.abort();
    }

    try {
        await fetch(`${API_BASE}/api/linkedin/sync/stop`, { method: "POST" });
        showToast("LinkedIn sync process stopped.");
    } catch (e) {
        console.error("Failed to signal stop linkedin sync", e);
    } finally {
        stopFastQueuePolling();
        if (stopBtn) {
            stopBtn.disabled = false;
            stopBtn.innerText = "🛑 Stop Sync";
            stopBtn.classList.add("hidden");
        }
    }
}

async function triggerExternalSync() {
    const btn = document.getElementById("trigger-external-sync-btn");
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner" style="width:14px;height:14px;display:inline-block;"></span> Syncing Portals...`;
    }

    try {
        // Only request portals the user has explicitly enabled (per-portal consent).
        const sources = [];
        if (featureFlags.ats_hirist) sources.push("hirist");
        if (featureFlags.ats_greenhouse) sources.push("greenhouse");
        if (featureFlags.ats_lever) sources.push("lever");
        if (featureFlags.ats_smartrecruiters) sources.push("smartrecruiters");
        if (featureFlags.gmail_sync) sources.push("gmail");
        if (sources.length === 0) {
            showToast("No application-status sources enabled. Enable them in Settings → Discovery Features.");
            return;
        }
        showToast(`🔄 Syncing candidate applications from ${sources.join(" & ")}...`);
        const res = await fetch(`${API_BASE}/api/applications/sync-external`, {
            method: "POST",
            headers: {
                "Content-Type": "application/json"
            },
            body: JSON.stringify({
                sources,
                max_pages: 10,
                headless: true
            })
        });
        const data = await res.json();
        if (!res.ok) {
            throw new Error(data.detail || data.message || "Failed to sync external applications");
        }
        showToast(data.message || `Synced: ${data.hirist_updated + data.status_updates} updates, ${data.hirist_ingested} new applications.`);
        await fetchJobs();
        await fetchCompanies();
    } catch (e) {
        showToast("⚠️ " + e.message);
        console.error("External sync error:", e);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerHTML = `${svgIcon("sync")} Sync statuses`;
        }
    }
}

async function triggerSyncAll() {
    const btn = document.getElementById("trigger-sync-all-btn");
    if (btn) {
        btn.disabled = true;
        btn.innerHTML = `<span class="spinner" style="width:14px;height:14px;display:inline-block;"></span> Queueing Sync All...`;
    }
    try {
        const res = await fetch(`${API_BASE}/api/tasks/sync/all`, { method: "POST" });
        const data = await res.json();
        if (!res.ok) {
            throw new Error(data.detail || data.message || `Server returned ${res.status}`);
        }
        showToast(`🔁 ${data.message || "Sync All started in background."} Track it in Background Jobs & Queue.`);
        fetchTasksStatus(true);
    } catch (e) {
        showToast(`⚠️ Could not start Sync All: ${e.message}`, 5000);
    } finally {
        if (btn) {
            btn.innerHTML = `${svgIcon("sync")} Sync all (<span id="sync-all-enabled-count">0</span> enabled)`;
            btn.disabled = false;
            applyFeatureFlags(featureFlags);
        }
    }
}

let isApplyingJob = false;
let extensionBridgeReady = false;
// Guards the dossier loaders: opening job B must not let job A's slow responses paint into
// B's panels (finding 176).
let modalLoadSeq = 0;

// The extension's dashboard bridge announces itself on load. Absence of that message is
// what tells us to fall back to window.open + the materials drawer.
window.addEventListener("message", (event) => {
    if (event.source !== window || !event.data) return;
    if (event.data.source !== "job-alert-agent-extension") return;
    if (event.data.type === "EXTENSION_READY") {
        extensionBridgeReady = true;
    } else if (event.data.type === "APPLY_SUBMITTED" && event.data.jobId) {
        confirmSubmission(event.data.jobId);
    }
});

// Value-bearing actions are bound through data attributes instead of inline `onclick`:
// escapeHTML turns an apostrophe into `&#039;`, which the HTML parser decodes back to `'`
// before JS parses the attribute, so the old `onclick="f('...')"` broke (and could inject)
// on any value containing a quote (finding 177).
document.addEventListener("click", (event) => {
    const el = event.target.closest("[data-action]");
    if (!el) return;
    const data = el.dataset;
    switch (data.action) {
        case "copy-answer":
            copyToClipboard(data.answer || "");
            break;
        case "bridge-skill-gap":
            bridgeSkillGapInTailoring(data.skill || "");
            break;
        case "add-city":
            addCityKeyword(data.city || "");
            break;
        case "quick-add-company":
            quickAddCompany(data.company || "");
            break;
        case "scan-company-radar":
            scanAndOpenCompanyRadar(Number(data.companyId), data.company || "", el);
            break;
        case "draft-outreach":
            draftRecruiterOutreachFromContact(
                data.name || "", data.title || "", data.company || ""
            );
            break;
    }
});

function openApplyInBrowser(jobs) {
    return new Promise((resolve) => {
        if (!jobs || jobs.length === 0) {
            resolve({ ok: false, error: "no_jobs" });
            return;
        }
        const requestId = `apply_${Date.now()}_${Math.random().toString(36).slice(2)}`;
        let settled = false;
        const onResult = (event) => {
            if (event.source !== window || !event.data) return;
            if (event.data.source !== "job-alert-agent-extension") return;
            if (event.data.type !== "OPEN_APPLY_RESULT" || event.data.requestId !== requestId) return;
            settled = true;
            window.removeEventListener("message", onResult);
            resolve(event.data);
        };
        window.addEventListener("message", onResult);
        window.postMessage(
            { source: "job-alert-agent", type: "OPEN_APPLY", requestId, payload: { jobs } },
            "*"
        );
        setTimeout(() => {
            if (settled) return;
            window.removeEventListener("message", onResult);
            resolve({ ok: false, error: "extension_unavailable" });
        }, 900);
    });
}

function openApplyFallback(jobs, popup = null) {
    let target = popup;
    jobs.forEach((job) => {
        if (!job || !job.url) return;
        if (target && !target.closed) {
            try {
                target.location.href = job.url;
            } catch (e) {
                window.open(job.url, "_blank");
            }
        } else {
            window.open(job.url, "_blank");
        }
        target = null;
    });
    openMaterialsDrawer(jobs);
}

async function confirmSubmission(jobId) {
    try {
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/confirm-submission`, { method: "POST" });
        // A 404/401/500 is not a confirmation: the row's Submitted badge is driven by this
        // flag, so a false toast would mislabel it permanently (finding 174).
        if (!res.ok) {
            throw new Error(`HTTP ${res.status}`);
        }
        showToast("✅ Submission confirmed.");
        await fetchJobs();
    } catch (e) {
        showToast("⚠️ Could not record submission confirmation.");
    }
}

function closeMaterialsDrawer() {
    const el = document.getElementById("materials-drawer");
    if (el) el.remove();
}

// Fallback when the extension is not installed: the tabs are open, and the materials
// live here so the user can copy them. Also used as the "Reopen" surface.
function openMaterialsDrawer(jobs) {
    closeMaterialsDrawer();
    if (!jobs || jobs.length === 0) return;

    const drawer = document.createElement("div");
    drawer.id = "materials-drawer";
    drawer.style.cssText = [
        "position:fixed", "right:20px", "bottom:20px", "width:420px", "max-height:78vh",
        "overflow:auto", "z-index:9999", "background:#1e1e2e", "color:#cdd6f4",
        "border:1px solid #45475a", "border-radius:12px", "padding:16px",
        "box-shadow:0 16px 48px rgba(0,0,0,.5)", "font-size:13px"
    ].join(";");

    const header = document.createElement("div");
    header.style.cssText = "display:flex;justify-content:space-between;align-items:center;margin-bottom:10px;";
    const heading = document.createElement("strong");
    heading.textContent = jobs.length > 1
        ? `Application materials (${jobs.length})`
        : "Application materials";
    const closeBtn = document.createElement("button");
    closeBtn.textContent = "✕";
    closeBtn.style.cssText = "border:none;background:transparent;color:#6c7086;font-size:16px;cursor:pointer;";
    closeBtn.addEventListener("click", closeMaterialsDrawer);
    header.appendChild(heading);
    header.appendChild(closeBtn);
    drawer.appendChild(header);

    const note = document.createElement("p");
    note.textContent = "Attach your resume file manually in the application form.";
    note.style.cssText = "font-size:11px;color:#f9e2af;margin:0 0 10px 0;";
    drawer.appendChild(note);

    jobs.forEach((job) => {
        const block = document.createElement("div");
        block.style.cssText = "margin-bottom:14px;padding-bottom:12px;border-bottom:1px solid #313244;";

        const title = document.createElement("div");
        title.textContent = job.title || "Application";
        title.style.cssText = "font-weight:700;margin-bottom:2px;";
        const company = document.createElement("div");
        company.textContent = job.company || "";
        company.style.cssText = "font-size:11px;color:#a6adc8;margin-bottom:8px;";
        block.appendChild(title);
        block.appendChild(company);

        [
            ["Cover letter", job.cover_letter],
            ["Tailored resume points", job.tailored_points],
            ["Recruiter message", job.cold_msg]
        ].forEach(([label, text]) => {
            if (!text) return;
            const row = document.createElement("div");
            row.style.cssText = "margin-bottom:8px;";
            const labelEl = document.createElement("div");
            labelEl.textContent = label;
            labelEl.style.cssText = "font-size:10px;text-transform:uppercase;letter-spacing:.05em;color:#a6adc8;margin-bottom:3px;";
            const body = document.createElement("div");
            body.textContent = text;
            body.style.cssText = "white-space:pre-wrap;line-height:1.45;max-height:140px;overflow:auto;background:#181825;border:1px solid #313244;border-radius:6px;padding:8px;";
            const copyBtn = document.createElement("button");
            copyBtn.textContent = "Copy";
            copyBtn.style.cssText = "margin-top:4px;font-size:11px;padding:2px 8px;border-radius:5px;border:1px solid #45475a;background:#313244;color:#cdd6f4;cursor:pointer;";
            copyBtn.addEventListener("click", () => {
                navigator.clipboard.writeText(text);
                copyBtn.textContent = "Copied";
                setTimeout(() => { copyBtn.textContent = "Copy"; }, 1500);
            });
            row.appendChild(labelEl);
            row.appendChild(body);
            row.appendChild(copyBtn);
            block.appendChild(row);
        });

        const confirmBtn = document.createElement("button");
        confirmBtn.textContent = "Mark as submitted";
        confirmBtn.style.cssText = "font-size:11px;padding:5px 10px;border-radius:6px;border:none;background:#a6e3a1;color:#11111b;font-weight:700;cursor:pointer;";
        confirmBtn.addEventListener("click", () => confirmSubmission(job.job_id));
        block.appendChild(confirmBtn);

        drawer.appendChild(block);
    });

    document.body.appendChild(drawer);
}

async function launchApply(jobId) {
    if (isApplyingJob) {
        showToast("⏳ Opening application session, please wait...");
        return;
    }
    // Open a blank tab synchronously, inside the click gesture, then navigate it once the
    // materials arrive. Calling window.open after an await is outside the gesture, so
    // Chrome blocks it and the old code still reported success (finding 173).
    const popup = window.open("about:blank", "_blank");
    isApplyingJob = true;
    startFastQueuePolling();
    try {
        showToast("🚀 Preparing application materials...");
        const res = await fetch(`${API_BASE}/api/jobs/${jobId}/apply`, { method: "POST" });
        const data = await res.json();
        if (!res.ok) {
            if (popup && !popup.closed) popup.close();
            showToast(`⚠️ ${data.detail || data.message || "Could not prepare the application"}`);
            return;
        }
        const jobs = [data.apply];
        const result = await openApplyInBrowser(jobs);
        if (result.ok) {
            if (popup && !popup.closed) popup.close();
            showToast(`🚀 Opening '${data.apply.title}' in your browser.`);
        } else {
            openApplyFallback(jobs, popup);
            const opened = popup && !popup.closed;
            showToast(
                opened
                    ? "Opened the application and materials (extension not available)."
                    : "Materials ready below — your browser blocked the job tab. Allow pop-ups, then reopen."
            );
        }
        await fetchJobs();
    } catch (e) {
        if (popup && !popup.closed) popup.close();
        showToast("⚠️ Could not connect to agent backend.");
    } finally {
        stopFastQueuePolling();
        setTimeout(() => { isApplyingJob = false; }, 2500);
    }
}



// -------------------------------------------------------------
// Utilities
// -------------------------------------------------------------
function copyToClipboard(text, successMsg) {
    navigator.clipboard.writeText(text).then(() => {
        showToast(successMsg);
    });
}

function showToast(message) {
    const toast = document.getElementById("toast");
    toast.innerText = message;
    toast.classList.remove("hidden");
    setTimeout(() => {
        toast.classList.add("hidden");
    }, 4000);
}

function escapeHTML(str) {
    if (!str) return "";
    return String(str)
        .replace(/&/g, "&amp;")
        .replace(/</g, "&lt;")
        .replace(/>/g, "&gt;")
        .replace(/"/g, "&quot;")
        .replace(/'/g, "&#039;");
}
const escapeHtml = escapeHTML;

// -------------------------------------------------------------
// Timezone-aware timestamp formatting
// -------------------------------------------------------------
// The backend stores naive UTC datetimes, so their ISO strings carry no offset.
// Append 'Z' when missing so the browser anchors them to UTC before converting
// to the user's chosen timezone instead of misreading them as local time.
function parseUtcTimestamp(iso) {
    if (!iso) return null;
    const s = String(iso);
    const hasTz = /[zZ]$|[+-]\d{2}:?\d{2}$/.test(s);
    const d = new Date(hasTz ? s : `${s}Z`);
    return isNaN(d.getTime()) ? null : d;
}

function formatDateTime(iso) {
    const d = parseUtcTimestamp(iso);
    if (!d) return "—";
    return new Intl.DateTimeFormat(undefined, {
        timeZone: state.userTimezone || undefined,
        year: "numeric", month: "2-digit", day: "2-digit",
        hour: "2-digit", minute: "2-digit", second: "2-digit",
        hour12: false
    }).format(d);
}

function formatDate(iso) {
    const d = parseUtcTimestamp(iso);
    if (!d) return "—";
    return new Intl.DateTimeFormat(undefined, {
        timeZone: state.userTimezone || undefined,
        year: "numeric", month: "2-digit", day: "2-digit"
    }).format(d);
}

function formatTime(iso) {
    const d = parseUtcTimestamp(iso);
    if (!d) return "—";
    return new Intl.DateTimeFormat(undefined, {
        timeZone: state.userTimezone || undefined,
        hour: "2-digit", minute: "2-digit", hour12: false
    }).format(d);
}

// Expose handlers globally to window
// -------------------------------------------------------------
// Browser Authentication & Persistent Profile Launcher
// -------------------------------------------------------------
function openBrowserAuthModal() {
    const modal = document.getElementById("browser-auth-modal");
    if (modal) modal.classList.remove("hidden");
}

function closeBrowserAuthModal() {
    const modal = document.getElementById("browser-auth-modal");
    if (modal) modal.classList.add("hidden");
}

async function launchBrowserAuth(url) {
    showToast("🚀 Opening interactive browser for login...");
    try {
        const res = await fetch(`${API_BASE}/api/browser/auth-session`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ url: url || "https://www.linkedin.com/login" })
        });
        const data = await res.json();
        showToast(data.message || "Interactive browser session ready.");
        closeBrowserAuthModal();
    } catch (e) {
        showToast("⚠️ Failed to launch browser authentication session: " + e.message);
    }
}

function launchCustomBrowserAuth() {
    const input = document.getElementById("custom-auth-url");
    const val = input ? input.value.trim() : "";
    if (!val) {
        alert("Please enter a valid URL (e.g. https://www.linkedin.com/login)");
        return;
    }
    launchBrowserAuth(val);
}

// -------------------------------------------------------------
// Operations Log & Persistent Audit History
// -------------------------------------------------------------
let allOperationLogs = [];
// A wedged backend accepts the connection and never answers; without a deadline the Operations
// modal spins forever with no error and no retry (issue #92).
const OPERATIONS_FETCH_TIMEOUT_MS = 8000;
let currentOpFilter = 'all';

async function openOperationsModal() {
    const modal = document.getElementById("operations-log-modal");
    if (modal) modal.classList.remove("hidden");
    await fetchOperationLogs();
}

function closeOperationsModal() {
    const modal = document.getElementById("operations-log-modal");
    if (modal) modal.classList.add("hidden");
}

async function fetchOperationLogs(showToastMsg = false) {
    const loading = document.getElementById("operations-loading");
    const emptyState = document.getElementById("operations-empty");
    const errorState = document.getElementById("operations-error");
    const errorMessage = document.getElementById("operations-error-message");

    if (loading) loading.classList.remove("hidden");
    if (emptyState) emptyState.classList.add("hidden");
    if (errorState) errorState.classList.add("hidden");

    try {
        const res = await fetchWithTimeout(
            `${API_BASE}/api/operations/logs?limit=100`,
            {},
            OPERATIONS_FETCH_TIMEOUT_MS
        );
        if (!res.ok) throw new Error(`server returned ${res.status}`);
        allOperationLogs = await res.json();

        updateOperationCounts();
        renderOperationLogs();

        if (showToastMsg) {
            showToast(`Refreshed ${allOperationLogs.length} operation log record(s).`);
        }
    } catch (e) {
        // A dead or wedged backend must read as a failure the user can act on, never as an
        // eternal "Loading operation logs..." spinner (issue #92).
        const detail =
            e && e.name === "TimeoutError"
                ? "the backend did not respond in time - it may have restarted or be unreachable"
                : e && e.message
                  ? e.message
                  : "unknown error";
        showToast("⚠️ Could not load operation logs: " + detail);
        if (errorState) {
            errorState.classList.remove("hidden");
            if (errorMessage) {
                errorMessage.innerText = `Could not load operation logs: ${detail}. Use Refresh to retry.`;
            }
        }
    } finally {
        if (loading) loading.classList.add("hidden");
    }
}

function updateOperationCounts() {
    const allCount = allOperationLogs.length;
    const liCount = allOperationLogs.filter(l => l.operation_type === 'linkedin_sync').length;
    const atsCount = allOperationLogs.filter(l => l.operation_type === 'ats_scrape').length;
    const applyCount = allOperationLogs.filter(l => l.operation_type && l.operation_type.includes('apply')).length;

    const elAll = document.getElementById("op-count-all");
    const elLi = document.getElementById("op-count-li");
    const elAts = document.getElementById("op-count-ats");
    const elApply = document.getElementById("op-count-apply");

    if (elAll) elAll.innerText = allCount;
    if (elLi) elLi.innerText = liCount;
    if (elAts) elAts.innerText = atsCount;
    if (elApply) elApply.innerText = applyCount;
}

function filterOperationLogs(filterType) {
    currentOpFilter = filterType;
    document.querySelectorAll(".filter-tab-btn[data-op-filter]").forEach(btn => {
        btn.classList.toggle("active", btn.getAttribute("data-op-filter") === filterType);
    });
    renderOperationLogs();
}

function renderOperationDetails(parsed) {
    // Structured runs (external sync) carry the per-job outcome; lead with it so the operator can
    // see WHICH application moved, then fall back to the human-readable bullets and raw JSON.
    const parts = [];

    const changes = Array.isArray(parsed.status_changes) ? parsed.status_changes : [];
    if (changes.length) {
        const items = changes.map(c => {
            const job = c.job_id ? `<a href="#" onclick="return false;">#${c.job_id}</a> ` : "";
            const from = c.from || "unknown";
            return `<li>${job}<strong>${escapeHTML(c.title || "Untitled")}</strong> at ${escapeHTML(c.company || "unknown")}: ${escapeHTML(from)} → <strong>${escapeHTML(c.to || "?")}</strong>${c.subject ? ` <span style="color:#6c7086;">(“${escapeHTML(c.subject)}”)</span>` : ""}</li>`;
        }).join("");
        parts.push(`<div><strong>Status changes</strong><ul style="margin:6px 0 0 16px;">${items}</ul></div>`);
    }

    const opps = Array.isArray(parsed.opportunities) ? parsed.opportunities : [];
    if (opps.length) {
        const items = opps.map(o =>
            `<li><strong>${escapeHTML(o.title || "Untitled")}</strong> at ${escapeHTML(o.company || "unknown")}${o.source ? ` <span style="color:#6c7086;">(${escapeHTML(o.source)})</span>` : ""}</li>`
        ).join("");
        parts.push(`<div><strong>Opportunities tracked</strong><ul style="margin:6px 0 0 16px;">${items}</ul></div>`);
    }

    const bullets = Array.isArray(parsed.details) ? parsed.details : [];
    if (bullets.length) {
        const items = bullets.map(d => `<li>${escapeHTML(String(d))}</li>`).join("");
        parts.push(`<div><strong>Details</strong><ul style="margin:6px 0 0 16px;">${items}</ul></div>`);
    }

    const channels = parsed.channels && typeof parsed.channels === "object" ? parsed.channels : null;
    if (channels) {
        const items = Object.entries(channels).map(([name, c]) => {
            const outcome = (c && c.outcome) || "unknown";
            const note = (c && c.detail) ? ` — ${escapeHTML(String(c.detail))}` : "";
            return `<li>${escapeHTML(name)}: <strong>${escapeHTML(String(outcome))}</strong>${note}</li>`;
        }).join("");
        parts.push(`<div><strong>Channels</strong><ul style="margin:6px 0 0 16px;">${items}</ul></div>`);
    }

    if (!parts.length) {
        return `<pre style="white-space:pre-wrap; margin:0;">${escapeHTML(JSON.stringify(parsed, null, 2))}</pre>`;
    }
    return parts.join("");
}

function renderOperationLogs() {
    const listContainer = document.getElementById("operations-log-list");
    const emptyState = document.getElementById("operations-empty");
    if (!listContainer) return;

    listContainer.innerHTML = "";

    let filtered = allOperationLogs;
    if (currentOpFilter === 'linkedin_sync') {
        filtered = allOperationLogs.filter(l => l.operation_type === 'linkedin_sync');
    } else if (currentOpFilter === 'ats_scrape') {
        filtered = allOperationLogs.filter(l => l.operation_type === 'ats_scrape');
    } else if (currentOpFilter === 'assisted_apply') {
        filtered = allOperationLogs.filter(l => l.operation_type && l.operation_type.includes('apply'));
    }

    if (!filtered || filtered.length === 0) {
        if (emptyState) emptyState.classList.remove("hidden");
        return;
    }
    if (emptyState) emptyState.classList.add("hidden");

    filtered.forEach(log => {
        const card = document.createElement("div");
        card.className = "op-log-card";

        const badgeClass = `type-${log.operation_type}`;
        let badgeLabel = log.operation_type.replace(/_/g, ' ').toUpperCase();
        if (log.operation_type === 'linkedin_sync') badgeLabel = "LINKEDIN SYNC";
        else if (log.operation_type === 'gmail_sync') badgeLabel = "GMAIL SYNC";
        else if (log.operation_type === 'google_jobs_scrape') badgeLabel = "GOOGLE JOBS";
        else if (log.operation_type === 'ats_scrape') badgeLabel = "ATS DISCOVERY";
        else if (log.operation_type === 'assisted_apply') badgeLabel = "ASSISTED APPLY";
        else if (log.operation_type === 'bulk_apply') badgeLabel = "BULK APPLY";

        const dateStr = formatDateTime(log.created_at);

        let detailsHtml = "";
        if (log.details_json) {
            try {
                const parsed = JSON.parse(log.details_json);
                detailsHtml = `
                    <div id="op-details-${log.id}" class="op-log-details-content hidden">
                        ${renderOperationDetails(parsed)}
                    </div>
                `;
            } catch (e) {
                detailsHtml = `<div id="op-details-${log.id}" class="op-log-details-content hidden">${escapeHTML(log.details_json)}</div>`;
            }
        }

        card.innerHTML = `
            <div class="op-log-header">
                <span class="op-log-badge ${badgeClass}">${badgeLabel}</span>
                <span class="op-log-time">${dateStr}</span>
            </div>
            <div class="op-log-summary">${escapeHTML(log.summary)}</div>
            <div class="op-log-meta">
                <span>Jobs Processed: <strong>${log.jobs_count || 0}</strong></span>
                ${((log.prompt_tokens || 0) + (log.completion_tokens || 0) > 0) ? `<span>Tokens: <strong>${((log.prompt_tokens || 0) + (log.completion_tokens || 0)).toLocaleString()}</strong> (${(log.prompt_tokens || 0).toLocaleString()} in / ${(log.completion_tokens || 0).toLocaleString()} out)</span>` : ''}
                ${log.details_json ? `<button class="op-log-details-toggle" onclick="toggleOpLogDetails(${log.id})">Toggle Breakdown</button>` : ''}
            </div>
            ${detailsHtml}
        `;
        listContainer.appendChild(card);
    });
}

function toggleOpLogDetails(id) {
    const el = document.getElementById(`op-details-${id}`);
    if (el) {
        el.classList.toggle("hidden");
    }
}

async function clearOperationHistory() {
    if (!confirm("Are you sure you want to clear all operation history records?")) return;
    try {
        const res = await fetch(`${API_BASE}/api/operations/logs`, { method: "DELETE" });
        const data = await res.json();
        showToast(data.message || "Operation logs cleared.");
        await fetchOperationLogs();
    } catch (e) {
        showToast("⚠️ Failed to clear operation logs: " + e.message);
    }
}

window.openOperationsModal = openOperationsModal;
window.closeOperationsModal = closeOperationsModal;
window.fetchOperationLogs = fetchOperationLogs;
window.filterOperationLogs = filterOperationLogs;
window.clearOperationHistory = clearOperationHistory;
window.toggleOpLogDetails = toggleOpLogDetails;
window.openTokenAnalyticsModal = openTokenAnalyticsModal;
window.closeTokenAnalyticsModal = closeTokenAnalyticsModal;
window.resetTokenCounter = resetTokenCounter;
window.fetchTokenUsage = fetchTokenUsage;
window.openBrowserAuthModal = openBrowserAuthModal;
window.closeBrowserAuthModal = closeBrowserAuthModal;
window.launchBrowserAuth = launchBrowserAuth;
window.launchCustomBrowserAuth = launchCustomBrowserAuth;
window.addRoleKeyword = addRoleKeyword;
window.removeRoleKeyword = removeRoleKeyword;
window.addCityKeyword = addCityKeyword;
window.removeCityKeyword = removeCityKeyword;
window.handleAddRoleFromInput = handleAddRoleFromInput;
// -------------------------------------------------------------
// Application Q&A Memory Bank (Semantic RAG) & Learned Ignore Rules
// -------------------------------------------------------------
let qaMemoryItems = [];
let qaSearchTimer = null;

async function fetchQAMemory() {
    try {
        const res = await fetch(`${API_BASE}/api/memory/qa`);
        if (res.ok) {
            qaMemoryItems = await res.json();
            renderQAMemory(qaMemoryItems);
            const badge = document.getElementById("badge-qa-count");
            if (badge) badge.innerText = `${qaMemoryItems.length} Answers Saved`;
        }
    } catch (e) {
        console.error("Failed to fetch Q&A memory", e);
    }
}

function renderQAMemory(items) {
    const container = document.getElementById("qa-memory-list");
    if (!container) return;

    if (!items || items.length === 0) {
        container.innerHTML = `
            <div style="text-align:center; padding: 20px; color: var(--text-dim); font-size: 13px;">
                No saved Q&A memory items yet. Add questions like "Work Authorization", "Why this company", or "Major outage experience" to enable 1-click semantic retrieval.
            </div>
        `;
        return;
    }

    container.innerHTML = items.map(item => {
        const catBadgeColors = {
            technical: "background:rgba(99,102,241,0.15); color:#818cf8; border:1px solid rgba(99,102,241,0.4);",
            behavioral: "background:rgba(168,85,247,0.15); color:#c084fc; border:1px solid rgba(168,85,247,0.4);",
            experience: "background:rgba(59,130,246,0.15); color:#60a5fa; border:1px solid rgba(59,130,246,0.4);",
            salary: "background:rgba(34,197,94,0.15); color:#4ade80; border:1px solid rgba(34,197,94,0.4);",
            logistics: "background:rgba(234,179,8,0.15); color:#facc15; border:1px solid rgba(234,179,8,0.4);"
        };
        const catStyle = catBadgeColors[item.category] || "background:rgba(255,255,255,0.08); color:var(--text-main); border:1px solid var(--border-color);";
        const simBadge = item.similarity !== undefined ? `
            <span class="badge" style="background:rgba(16,185,129,0.2); color:#34d399; border:1px solid rgba(16,185,129,0.4);">
                ⚡ ${Math.round(item.similarity * 100)}% Semantic Match
            </span>
        ` : '';

        return `
            <div style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); border-radius: 10px; padding: 12px 14px; display: flex; flex-direction: column; gap: 6px;">
                <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 8px;">
                    <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
                        <span class="badge" style="${catStyle}; font-size: 11px; text-transform: capitalize;">${escapeHTML(item.category || 'general')}</span>
                        <strong style="font-size: 13px; color: var(--text-main);">${escapeHTML(item.question_text || item.question)}</strong>
                        ${simBadge}
                    </div>
                    <div style="display: flex; gap: 6px;">
                        <button type="button" class="btn btn-sm btn-outline" style="padding: 2px 8px; font-size: 11px;" data-action="copy-answer" data-answer="${escapeHTML(item.answer_text || item.answer || '')}">📋 Copy</button>
                        <button type="button" class="btn btn-sm btn-outline text-danger" style="padding: 2px 8px; font-size: 11px;" onclick="deleteQAMemoryItem(${item.id})">✕</button>
                    </div>
                </div>
                <div style="background: rgba(0,0,0,0.2); border-radius: 6px; padding: 8px 10px; font-size: 12px; color: var(--text-dim); line-height: 1.5; white-space: pre-wrap;">${escapeHTML(item.answer_text || item.answer)}</div>
            </div>
        `;
    }).join("");
}

function toggleAddQAModal() {
    const form = document.getElementById("qa-add-form");
    if (form) form.classList.toggle("hidden");
}

async function submitNewQAMemory() {
    const qEl = document.getElementById("qa-new-question");
    const aEl = document.getElementById("qa-new-answer");
    const cEl = document.getElementById("qa-new-category");

    const question_text = qEl ? qEl.value.trim() : "";
    const answer_text = aEl ? aEl.value.trim() : "";
    const category = cEl ? cEl.value : "general";

    if (!question_text || !answer_text) {
        showToast("Please provide both a question and an answer.");
        return;
    }

    try {
        const res = await fetch(`${API_BASE}/api/memory/qa`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ question_text, answer_text, category })
        });
        if (res.ok) {
            showToast("Saved to Q&A Memory Bank.");
            if (qEl) qEl.value = "";
            if (aEl) aEl.value = "";
            toggleAddQAModal();
            await fetchQAMemory();
        } else {
            showToast("Failed to save Q&A memory.");
        }
    } catch (e) {
        console.error("Error saving Q&A item", e);
    }
}

async function deleteQAMemoryItem(qaId) {
    if (!confirm("Remove this question & answer from your memory bank?")) return;
    try {
        const res = await fetch(`${API_BASE}/api/memory/qa/${qaId}`, { method: "DELETE" });
        if (res.ok) {
            showToast("Removed from memory.");
            await fetchQAMemory();
        }
    } catch (e) {
        console.error("Error deleting Q&A item", e);
    }
}

function debounceSearchQAMemory(query) {
    clearTimeout(qaSearchTimer);
    if (!query || !query.trim()) {
        renderQAMemory(qaMemoryItems);
        return;
    }
    qaSearchTimer = setTimeout(async () => {
        try {
            const res = await fetch(`${API_BASE}/api/memory/qa/search`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ query_question: query.trim(), top_k: 5, min_similarity: 0.50 })
            });
            if (res.ok) {
                const data = await res.json();
                renderQAMemory(data.matches || []);
            }
        } catch (e) {
            console.error("Semantic search failed", e);
        }
    }, 250);
}

async function fetchDismissedPatterns() {
    try {
        const res = await fetch(`${API_BASE}/api/memory/dismissed-patterns`);
        if (res.ok) {
            const patterns = await res.json();
            renderDismissedPatterns(patterns);
            const badge = document.getElementById("badge-dismissed-count");
            if (badge) badge.innerText = `${patterns.length} Learned Rules`;
        }
    } catch (e) {
        console.error("Failed to fetch dismissed patterns", e);
    }
}

function renderDismissedPatterns(patterns) {
    const container = document.getElementById("dismissed-patterns-list");
    if (!container) return;

    if (!patterns || patterns.length === 0) {
        container.innerHTML = `
            <div style="padding: 10px 0; color: var(--text-dim); font-size: 13px;">
                No ignore rules learned yet. Marking any unwanted role as 'Not Interested' will automatically memorize it here to save tokens on future scans.
            </div>
        `;
        return;
    }

    container.innerHTML = patterns.map(p => `
        <div style="background: rgba(239,68,68,0.1); border: 1px solid rgba(239,68,68,0.3); border-radius: 20px; padding: 4px 10px; display: inline-flex; align-items: center; gap: 8px; font-size: 12px; color: #fca5a5;">
            <span>🚫 ${p.company_name ? escapeHTML(p.company_name) + " — " : ""}${escapeHTML(p.title)}</span>
            <button type="button" style="background:none; border:none; color:#f87171; cursor:pointer; font-size:11px; padding:0;" onclick="deleteDismissedPattern(${p.id})">✕</button>
        </div>
    `).join("");
}

async function deleteDismissedPattern(patternId) {
    try {
        const res = await fetch(`${API_BASE}/api/memory/dismissed-patterns/${patternId}`, { method: "DELETE" });
        if (res.ok) {
            showToast("Ignore rule removed.");
            await fetchDismissedPatterns();
        }
    } catch (e) {
        console.error("Error deleting dismissed pattern", e);
    }
}

window.fetchQAMemory = fetchQAMemory;
window.renderQAMemory = renderQAMemory;
window.toggleAddQAModal = toggleAddQAModal;
window.submitNewQAMemory = submitNewQAMemory;
window.deleteQAMemoryItem = deleteQAMemoryItem;
window.debounceSearchQAMemory = debounceSearchQAMemory;
window.fetchDismissedPatterns = fetchDismissedPatterns;
window.renderDismissedPatterns = renderDismissedPatterns;
window.deleteDismissedPattern = deleteDismissedPattern;
window.handleAddRoleFromOnboardingInput = handleAddRoleFromOnboardingInput;
window.handleAddCityFromInput = handleAddCityFromInput;
window.handleAddCityFromOnboardingInput = handleAddCityFromOnboardingInput;
window.handleTargetPrefChange = handleTargetPrefChange;
window.handleCountrySelectChange = handleCountrySelectChange;
window.saveAndScanTargetedJobs = saveAndScanTargetedJobs;
window.pruneNonMatchingJobs = pruneNonMatchingJobs;
window.cleanSystemFeedCache = cleanSystemFeedCache;
window.bulkTailorSelectedJobs = bulkTailorSelectedJobs;
window.tailorCurrentModalJob = tailorCurrentModalJob;
window.bulkApplySelectedJobs = bulkApplySelectedJobs;
window.proceedToOnboardingStep2 = proceedToOnboardingStep2;
window.proceedToOnboardingStep3 = proceedToOnboardingStep3;
window.goToOnboardingStep = goToOnboardingStep;
window.finishOnboardingAndScan = finishOnboardingAndScan;
window.addOnboardingSkill = addOnboardingSkill;
window.updateCriteriaSummaryBar = updateCriteriaSummaryBar;
window.seedCompanyCatalog = seedCompanyCatalog;
window.preseedAllCompanies = preseedAllCompanies;
window.quickAddCompany = quickAddCompany;
window.scrapeCompanyJobs = scrapeCompanyJobs;
window.scanAndOpenCompanyRadar = scanAndOpenCompanyRadar;
window.updateSkillsInsights = updateSkillsInsights;
window.openEditCompanyModal = openEditCompanyModal;
window.closeEditCompanyModal = closeEditCompanyModal;
window.saveCompanyEdit = saveCompanyEdit;
window.refreshCompanyIntel = refreshCompanyIntel;
window.deleteCompany = deleteCompany;
window.handleCompanyFileImport = handleCompanyFileImport;
window.handleAddCompany = handleAddCompany;
window.stopLinkedInSync = stopLinkedInSync;
window.triggerExternalSync = triggerExternalSync;
window.stopScrape = stopScrape;
window.toggleJobSelection = toggleJobSelection;
window.clearBatchSelection = clearBatchSelection;
window.openJobDetails = openJobDetails;
window.updateJobStatus = updateJobStatus;
window.deleteJob = deleteJob;
window.launchApply = launchApply;
window.setFeedTab = setFeedTab;
window.toggleShortlistJob = toggleShortlistJob;
window.dismissJob = dismissJob;
window.restoreJob = restoreJob;
window.bulkSetStatus = bulkSetStatus;
window.removeResumeSkill = removeResumeSkill;
window.addResumeSkill = addResumeSkill;
window.copyToClipboard = copyToClipboard;
window.showToast = showToast;
window.escapeHTML = escapeHTML;
window.escapeHtml = escapeHTML;

// ==========================================================================
// AI Career Copilot Controller
// ==========================================================================

let copilotHistory = [];
let copilotIsOpen = false;
let copilotFocusedJobId = null;
let copilotFocusedJobTitle = null;

function loadCopilotHistory() {
    try {
        const saved = localStorage.getItem("job_agent_copilot_history");
        if (saved) {
            copilotHistory = JSON.parse(saved);
        }
    } catch (e) {
        copilotHistory = [];
    }
    if (!copilotHistory || copilotHistory.length === 0) {
        copilotHistory = [
            {
                role: "assistant",
                content: "👋 Hi! I am your **AI Career Copilot**. I have live access to your active resume, monitored companies, and job pipeline.\n\nAsk me to **search opportunities**, **tailor application materials**, **run mock interview prep**, or **manage your pipeline**!"
            }
        ];
    }
}

function saveCopilotHistory() {
    try {
        localStorage.setItem("job_agent_copilot_history", JSON.stringify(copilotHistory.slice(-25)));
    } catch (e) {
        console.error("Failed to save copilot history:", e);
    }
}

function toggleCopilotDrawer(focusJobId = null, focusJobTitle = null) {
    const drawer = document.getElementById("copilot-drawer");
    const backdrop = document.getElementById("copilot-backdrop");
    if (!drawer) return;

    if (focusJobId) {
        copilotFocusedJobId = focusJobId;
        copilotFocusedJobTitle = focusJobTitle || `Job #${focusJobId}`;
        const focusBar = document.getElementById("copilot-focus-job-bar");
        const focusTitleEl = document.getElementById("copilot-focus-job-title");
        if (focusBar && focusTitleEl) {
            focusTitleEl.innerText = `Context: ${copilotFocusedJobTitle}`;
            focusBar.classList.remove("hidden");
        }
    }

    copilotIsOpen = !copilotIsOpen;
    if (copilotIsOpen) {
        drawer.classList.remove("hidden");
        if (backdrop) backdrop.classList.remove("hidden");
        renderCopilotMessages();
        const input = document.getElementById("copilot-input");
        if (input) setTimeout(() => input.focus(), 150);
    } else {
        drawer.classList.add("hidden");
        if (backdrop) backdrop.classList.add("hidden");
    }
}

function clearCopilotJobFocus() {
    copilotFocusedJobId = null;
    copilotFocusedJobTitle = null;
    const focusBar = document.getElementById("copilot-focus-job-bar");
    if (focusBar) focusBar.classList.add("hidden");
}

function openCopilotForJob(jobId, jobTitle) {
    toggleCopilotDrawer(jobId, jobTitle);
    const input = document.getElementById("copilot-input");
    if (input) {
        input.value = `How should I tailor my application for ${jobTitle || 'this role'}?`;
        input.focus();
    }
}

function handleCopilotQuickPrompt(text) {
    const input = document.getElementById("copilot-input");
    if (input) {
        input.value = text;
        sendCopilotMessage();
    }
}

function handleCopilotInputKey(e) {
    if (e.key === "Enter" && !e.shiftKey) {
        e.preventDefault();
        sendCopilotMessage();
    }
}

function formatCopilotMarkdown(raw) {
    if (!raw) return "";
    let formatted = escapeHTML(raw);
    
    // Headers: ### Header
    formatted = formatted.replace(/^### (.*$)/gim, '<h4 style="color:#f8fafc; margin: 6px 0 2px 0;">$1</h4>');
    formatted = formatted.replace(/^## (.*$)/gim, '<h3 style="color:#f8fafc; margin: 8px 0 3px 0;">$1</h3>');
    formatted = formatted.replace(/^# (.*$)/gim, '<h2 style="color:#f8fafc; margin: 10px 0 4px 0;">$1</h2>');

    // Bold: **text**
    formatted = formatted.replace(/\*\*(.*?)\*\*/gim, '<strong style="color:#f8fafc;">$1</strong>');
    // Italics: *text*
    formatted = formatted.replace(/\*(.*?)\*/gim, '<em>$1</em>');
    // Inline code: `code`
    formatted = formatted.replace(/`([^`]+)`/gim, '<code>$1</code>');

    // Bullet points: - item
    formatted = formatted.replace(/^\s*-\s+(.*$)/gim, '<li>$1</li>');
    formatted = formatted.replace(/(<li>.*<\/li>)/gims, '<ul style="margin: 4px 0 4px 16px; padding: 0;">$1</ul>');

    // Line breaks
    formatted = formatted.replace(/\n\n/g, '<div style="height:6px;"></div>');
    formatted = formatted.replace(/\n/g, '<br>');

    return formatted;
}

function renderCopilotMessages() {
    const container = document.getElementById("copilot-messages-container");
    if (!container) return;

    container.innerHTML = copilotHistory.map((m, idx) => {
        const isUser = m.role === "user";
        let actionsHtml = "";
        if (m.actions_taken && m.actions_taken.length > 0) {
            actionsHtml = m.actions_taken.map(a => {
                if (a.type === "status_update") {
                    return `<div class="copilot-action-badge">✓ Updated status for <b>${escapeHTML(a.data.company)}</b> to <b>${escapeHTML(a.data.new_status)}</b></div>`;
                }
                if (a.type === "material_generation") {
                    return `<div class="copilot-action-badge">⚡ Application package generated for <b>${escapeHTML(a.data.company)}</b></div>`;
                }
                return "";
            }).join("");
        }

        let embeddedJobsHtml = "";
        if (m.embedded_jobs && m.embedded_jobs.length > 0) {
            embeddedJobsHtml = m.embedded_jobs.map(j => `
                <div class="copilot-job-card">
                    <div class="copilot-job-card-header">
                        <div>
                            <div class="copilot-job-card-title">${escapeHTML(j.title)}</div>
                            <div class="copilot-job-card-company">${escapeHTML(j.company)} • ${escapeHTML(j.location || 'Remote')}</div>
                        </div>
                        <span class="badge ${(j.match_score || 0) >= 80 ? 'active' : 'verified'}" style="font-size: 10px;">${(j.match_scored || (j.match_score || 0) > 0) ? Math.round(j.match_score) + '% Match' : 'Not scored'}</span>
                    </div>
                    <div class="copilot-job-card-actions">
                        <button class="copilot-card-btn" onclick="copilotApplyJob(${j.id})">⚡ Apply</button>
                        <button class="copilot-card-btn" onclick="copilotShortlistJob(${j.id})">⭐ Shortlist</button>
                        <button class="copilot-card-btn" onclick="openJobDetailsModal(${j.id})">👁️ Details</button>
                    </div>
                </div>
            `).join("");
        }

        return `
            <div class="chat-bubble ${isUser ? 'user' : 'assistant'}">
                ${actionsHtml}
                <div>${formatCopilotMarkdown(m.content)}</div>
                ${embeddedJobsHtml}
            </div>
        `;
    }).join("");

    container.scrollTop = container.scrollHeight;
}

async function sendCopilotMessage() {
    const input = document.getElementById("copilot-input");
    const sendBtn = document.getElementById("btn-copilot-send");
    if (!input) return;

    const message = input.value.trim();
    if (!message) return;

    // Append User Message
    copilotHistory.push({
        role: "user",
        content: message
    });
    input.value = "";
    renderCopilotMessages();

    // Show Typing Indicator
    const container = document.getElementById("copilot-messages-container");
    const typingIndicator = document.createElement("div");
    typingIndicator.className = "copilot-typing-indicator";
    typingIndicator.id = "copilot-typing";
    typingIndicator.innerHTML = `
        <div class="copilot-typing-dot"></div>
        <div class="copilot-typing-dot"></div>
        <div class="copilot-typing-dot"></div>
    `;
    container.appendChild(typingIndicator);
    container.scrollTop = container.scrollHeight;

    if (sendBtn) sendBtn.disabled = true;

    try {
        const historyPayload = copilotHistory
            .filter(h => h.role === "user" || h.role === "assistant")
            .slice(-8)
            .map(h => ({ role: h.role, content: h.content }));

        const res = await fetch(`${API_BASE}/api/chat/assistant`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
                message: message,
                history: historyPayload,
                job_id: copilotFocusedJobId
            })
        });

        if (!res.ok) {
            const errData = await res.json().catch(() => ({}));
            throw new Error(errData.detail || `Server returned ${res.status}`);
        }

        const data = await res.json();

        // Remove typing indicator
        const el = document.getElementById("copilot-typing");
        if (el) el.remove();

        // Append Assistant Reply
        copilotHistory.push({
            role: "assistant",
            content: data.reply || "I am ready to assist with your search.",
            actions_taken: data.actions_taken || [],
            embedded_jobs: data.embedded_jobs || []
        });

        saveCopilotHistory();
        renderCopilotMessages();

        // If actions were taken that alter jobs/status, refresh feed in background
        if (data.actions_taken && data.actions_taken.length > 0) {
            fetchJobs();
            fetchTokenUsage();
            fetchOperationLogs();
        }
    } catch (err) {
        const el = document.getElementById("copilot-typing");
        if (el) el.remove();

        copilotHistory.push({
            role: "assistant",
            content: `⚠️ **Notice**: Could not fetch AI response (${err.message}). Ensure your local AI server is active.`
        });
        renderCopilotMessages();
    } finally {
        if (sendBtn) sendBtn.disabled = false;
        setTimeout(() => {
            const inp = document.getElementById("copilot-input");
            if (inp) inp.focus();
        }, 100);
    }
}

function clearCopilotHistory() {
    if (!confirm("Clear AI Copilot chat history?")) return;
    copilotHistory = [
        {
            role: "assistant",
            content: "✨ Chat history cleared. How can I help you take the next step in your career today?"
        }
    ];
    saveCopilotHistory();
    renderCopilotMessages();
}

async function copilotApplyJob(jobId) {
    showToast(`⚡ Preparing assisted application...`);
    await launchApply(jobId);
    copilotHistory.push({
        role: "assistant",
        content: `🚀 Opened the assisted application for job #${jobId} in your browser. Status updated to **Applied**.`
    });
    saveCopilotHistory();
    renderCopilotMessages();
}

async function copilotShortlistJob(jobId) {
    await updateJobStatus(jobId, "Shortlisted");
    showToast(`⭐ Job #${jobId} moved to Shortlisted.`);
    copilotHistory.push({
        role: "assistant",
        content: `⭐ Job #${jobId} has been successfully added to your **Shortlisted** pipeline.`
    });
    saveCopilotHistory();
    renderCopilotMessages();
}

// Window bindings
window.toggleCopilotDrawer = toggleCopilotDrawer;
window.clearCopilotJobFocus = clearCopilotJobFocus;
window.openCopilotForJob = openCopilotForJob;
window.handleCopilotQuickPrompt = handleCopilotQuickPrompt;
window.handleCopilotInputKey = handleCopilotInputKey;
window.sendCopilotMessage = sendCopilotMessage;
window.clearCopilotHistory = clearCopilotHistory;
window.copilotApplyJob = copilotApplyJob;
window.copilotShortlistJob = copilotShortlistJob;

// ==========================================================================
// Google for Jobs & Gmail Alerts Sync Handlers
// ==========================================================================

async function fetchGoogleJobQueries() {
    try {
        const res = await fetch(`${API_BASE}/api/jobs/google-jobs/queries`);
        if (res.ok) {
            const data = await res.json();
            configuredGoogleQueries = data.queries || [];
            renderGoogleSearchesList();
        }
    } catch (err) {
        console.error("Failed to fetch Google Job queries:", err);
    }
}

function renderGoogleSearchesList() {
    // 1. In Google Discovery Modal
    const modalContainer = document.getElementById("google-searches-list");
    const modalBadge = document.getElementById("google-searches-count-badge");
    if (modalBadge) {
        modalBadge.innerText = `${configuredGoogleQueries.length} ${configuredGoogleQueries.length === 1 ? 'query' : 'queries'}`;
    }
    if (modalContainer) {
        if (configuredGoogleQueries.length === 0) {
            modalContainer.innerHTML = `<span style="color: #6c7086; font-size: 12px; font-style: italic;">No followed queries saved yet. Add one below or sync from Google!</span>`;
        } else {
            modalContainer.innerHTML = configuredGoogleQueries.map((q, idx) => `
                <span class="google-search-chip">
                    <span>${escapeHTML(q)}</span>
                    <button type="button" onclick="deleteGoogleJobQuery(${idx})" class="google-search-chip-remove" title="Remove this search query">&times;</button>
                </span>
            `).join("");
        }
    }

    // 2. In Profile Preferences Tab
    const profileContainer = document.getElementById("profile-google-searches-chips");
    const profileBadge = document.getElementById("badge-profile-google-searches-count");
    if (profileBadge) {
        profileBadge.innerText = `${configuredGoogleQueries.length} ${configuredGoogleQueries.length === 1 ? 'Alert' : 'Alerts'}`;
    }
    if (profileContainer) {
        if (configuredGoogleQueries.length === 0) {
            profileContainer.innerHTML = `<span style="color: #6c7086; font-size: 12px; font-style: italic;">No followed queries saved yet. Add one below or sync from Google!</span>`;
        } else {
            profileContainer.innerHTML = configuredGoogleQueries.map((q, idx) => `
                <span class="google-search-chip">
                    <span>${escapeHTML(q)}</span>
                    <button type="button" onclick="deleteGoogleJobQuery(${idx})" class="google-search-chip-remove" title="Remove this search query">&times;</button>
                </span>
            `).join("");
        }
    }
}

async function handleAddGoogleSearchFromProfile() {
    const input = document.getElementById("add-profile-google-search-input");
    if (!input) return;
    const query = input.value.trim();
    if (!query) {
        showToast("⚠️ Please enter a valid search query string.");
        return;
    }
    if (configuredGoogleQueries.includes(query)) {
        showToast("ℹ️ This search query is already in your list.");
        input.value = "";
        return;
    }
    const updated = [...configuredGoogleQueries, query];
    try {
        const res = await fetch(`${API_BASE}/api/jobs/google-jobs/queries`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ queries: updated })
        });
        if (!res.ok) throw new Error("Failed to save search query");
        const data = await res.json();
        configuredGoogleQueries = data.queries || updated;
        renderGoogleSearchesList();
        input.value = "";
        showToast("✓ Added followed search query.");
    } catch (err) {
        showToast(`⚠️ Could not save query: ${err.message}`);
    }
}

async function addGoogleJobQuery() {
    const input = document.getElementById("google-new-query-input");
    if (!input) return;
    const query = input.value.trim();
    if (!query) {
        showToast("⚠️ Please enter a valid search query string.");
        return;
    }

    if (configuredGoogleQueries.includes(query)) {
        showToast("ℹ️ This search query is already in your list.");
        input.value = "";
        return;
    }

    const updated = [...configuredGoogleQueries, query];
    try {
        const res = await fetch(`${API_BASE}/api/jobs/google-jobs/queries`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ queries: updated })
        });
        if (!res.ok) throw new Error("Failed to save search query");
        const data = await res.json();
        configuredGoogleQueries = data.queries || updated;
        renderGoogleSearchesList();
        input.value = "";
        showToast("✓ Added followed search query.");
    } catch (err) {
        showToast(`⚠️ Could not save query: ${err.message}`);
    }
}

async function deleteGoogleJobQuery(index) {
    if (index < 0 || index >= configuredGoogleQueries.length) return;
    const updated = configuredGoogleQueries.filter((_, i) => i !== index);
    try {
        const res = await fetch(`${API_BASE}/api/jobs/google-jobs/queries`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ queries: updated })
        });
        if (!res.ok) throw new Error("Failed to delete search query");
        const data = await res.json();
        configuredGoogleQueries = data.queries || updated;
        renderGoogleSearchesList();
        showToast("✓ Search query removed.");
    } catch (err) {
        showToast(`⚠️ Could not delete query: ${err.message}`);
    }
}

async function syncGoogleFollowedQueries() {
    const btn = document.getElementById("btn-sync-google-tabs");
    if (btn) {
        btn.disabled = true;
        btn.innerText = "⏳ Syncing...";
    }
    showToast("🔍 Connecting to Google for Jobs 'Following' tab...");

    try {
        const res = await fetch(`${API_BASE}/api/jobs/google-jobs/sync-followed`, {
            method: "POST"
        });
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || data.message || "Failed to sync followed queries");
        
        configuredGoogleQueries = data.queries || [];
        renderGoogleSearchesList();
        showToast(`✓ ${data.message || `Discovered ${data.new_queries_found || 0} new alert search(es)!`}`);
    } catch (err) {
        console.error("Sync followed queries failed:", err);
        showToast(`⚠️ Google sync notice: ${err.message}`, 4000);
    } finally {
        if (btn) {
            btn.disabled = false;
            btn.innerText = "🔄 Sync from Google";
        }
    }
}

function toggleGoogleJobsSingleQueryMode() {
    const check = document.getElementById("google-jobs-scan-all-check");
    const singleGroup = document.getElementById("google-jobs-single-query-group");
    if (!check || !singleGroup) return;

    if (check.checked) {
        singleGroup.classList.add("hidden");
    } else {
        singleGroup.classList.remove("hidden");
        const singleInput = document.getElementById("google-jobs-query-input");
        if (singleInput) singleInput.focus();
    }
}

function openGoogleJobsModal() {
    const modal = document.getElementById("google-jobs-modal");
    if (modal) {
        modal.classList.remove("hidden");
        fetchGoogleJobQueries();
        const check = document.getElementById("google-jobs-scan-all-check");
        if (check) check.checked = true;
        toggleGoogleJobsSingleQueryMode();
    }
}

function closeGoogleJobsModal() {
    const modal = document.getElementById("google-jobs-modal");
    if (modal) modal.classList.add("hidden");
}

async function submitGoogleJobsScrape() {
    const scanAllCheck = document.getElementById("google-jobs-scan-all-check");
    const queryInput = document.getElementById("google-jobs-query-input");
    const locInput = document.getElementById("google-jobs-location-input");
    const browserCheck = document.getElementById("google-jobs-browser-mode");
    const submitBtn = document.getElementById("btn-submit-google-jobs-scrape");

    const scanAll = scanAllCheck ? scanAllCheck.checked : true;
    const singleQuery = queryInput ? queryInput.value.trim() : "";
    const location = locInput ? locInput.value.trim() : "India";
    const useBrowser = browserCheck ? browserCheck.checked : false;

    try {
        const payload = {
            location: location || "India",
            use_playwright: useBrowser
        };

        if (scanAll) {
            payload.queries = configuredGoogleQueries.length > 0 ? configuredGoogleQueries : null;
        } else {
            payload.queries = singleQuery ? [singleQuery] : null;
        }

        const countQueries = payload.queries ? payload.queries.length : (configuredGoogleQueries.length || 6);

        // Dispatch non-blocking background task
        const res = await fetch(`${API_BASE}/api/tasks/discovery/google-jobs`, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(payload)
        });

        const data = await res.json();
        if (!res.ok) {
            throw new Error(data.detail || data.message || `Server returned ${res.status}`);
        }

        // Close modal immediately and show non-blocking toast
        closeGoogleJobsModal();
        showToast(`🚀 Google Jobs scan running in background (${countQueries} queries)... Click '⚡ Background Jobs' to view progress.`);
        
        // Refresh active tasks and pill
        fetchTasksStatus();
    } catch (err) {
        console.error("Google Jobs task dispatch error:", err);
        showToast(`⚠️ Could not start background scan: ${err.message}`, 5000);
    }
}

// -------------------------------------------------------------
// Opportunity Radar (structured hiring-intent feed)
// -------------------------------------------------------------
// Ranks already-ingested, structured opportunities (LinkedIn alerts/recommendations,
// ATS portals, Google Jobs, recruiter outreach). This replaces the fragile LinkedIn
// content-post scraping with a structured-only path; the backend scores hires
// deterministically (no LLM calls).

let radarItems = [];
let radarCompanyFilter = "";

function openOpportunityRadarModal(companyName = "") {
    const modal = document.getElementById("opportunity-radar-modal");
    if (!modal) return;

    modal.classList.remove("hidden");
    radarCompanyFilter = (companyName || "").trim();

    const scopeEl = document.getElementById("radar-scope");
    const resultsList = document.getElementById("radar-results");
    const emptyState = document.getElementById("radar-empty");
    if (scopeEl) scopeEl.value = "active";
    if (resultsList) resultsList.innerHTML = "";
    if (emptyState) emptyState.classList.remove("hidden");

    fetchOpportunityRadar();
}

function closeOpportunityRadarModal() {
    const modal = document.getElementById("opportunity-radar-modal");
    if (modal) modal.classList.add("hidden");
}

async function fetchOpportunityRadar() {
    const minIntentEl = document.getElementById("radar-min-intent");
    const scopeEl = document.getElementById("radar-scope");
    const loading = document.getElementById("radar-loading");
    const emptyState = document.getElementById("radar-empty");
    const resultsList = document.getElementById("radar-results");

    const minIntent = minIntentEl ? parseInt(minIntentEl.value, 10) || 0 : 0;
    const includeApplied = !!(scopeEl && scopeEl.value === "all");
    const respectPrefsEl = document.getElementById("radar-respect-prefs");
    const respectPrefs = respectPrefsEl ? respectPrefsEl.checked : true;

    if (loading) loading.classList.remove("hidden");
    if (emptyState) emptyState.classList.add("hidden");
    if (resultsList) resultsList.innerHTML = "";

    try {
        const params = new URLSearchParams({
            min_intent: String(minIntent),
            include_applied: String(includeApplied),
            respect_preferences: String(respectPrefs),
            limit: "100"
        });
        const res = await fetch(`${API_BASE}/api/opportunities/radar?${params.toString()}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.detail || `Server returned status ${res.status}`);
        radarItems = Array.isArray(data) ? data : [];
        renderOpportunityRadar();
    } catch (err) {
        console.error("Error fetching opportunity radar:", err);
        const emptyText = document.getElementById("radar-empty-text");
        if (emptyState) emptyState.classList.remove("hidden");
        if (emptyText) emptyText.innerText = `Radar notice: ${err.message}`;
    } finally {
        if (loading) loading.classList.add("hidden");
    }
}

function renderOpportunityRadar() {
    const resultsList = document.getElementById("radar-results");
    const emptyState = document.getElementById("radar-empty");
    const emptyText = document.getElementById("radar-empty-text");
    const sourceFilterEl = document.getElementById("radar-source-filter");
    const countEl = document.getElementById("radar-count");
    if (!resultsList) return;

    const sourceFilter = (sourceFilterEl ? sourceFilterEl.value : "").trim().toLowerCase();
    let items = radarItems;
    if (radarCompanyFilter) {
        const cf = radarCompanyFilter.toLowerCase();
        items = items.filter(i => (i.company_name || "").toLowerCase().includes(cf));
    }
    if (sourceFilter) {
        items = items.filter(i => (i.source || "").toLowerCase().includes(sourceFilter));
    }

    if (countEl) countEl.innerText = `${items.length} opportunit${items.length === 1 ? "y" : "ies"}`;

    if (items.length === 0) {
        resultsList.innerHTML = "";
        if (emptyState) emptyState.classList.remove("hidden");
        if (emptyText) {
            emptyText.innerText = radarCompanyFilter
                ? `No ranked opportunities found for ${radarCompanyFilter} in your structured sources.`
                : "No ranked opportunities found. Run a LinkedIn sync or an ATS scan to populate structured sources.";
        }
        return;
    }

    if (emptyState) emptyState.classList.add("hidden");
    resultsList.innerHTML = items.map(item => {
        const reasons = (item.intent_reasons || [])
            .map(r => `<span class="radar-reason">${escapeHTML(r)}</span>`)
            .join("");
        const ghost = item.is_ghost_job ? `<span class="badge badge-warning" style="font-size:10px;">👻 Ghost?</span>` : "";
        const age = item.created_at ? formatDate(item.created_at) : "";
        return `
        <div class="radar-card radar-card-clickable" onclick="openRadarJob(${item.id})" title="Open job details">
            <div class="radar-card-main">
                <div class="radar-card-title-row">
                    <span class="badge badge-primary radar-score">🎯 ${item.intent_score}</span>
                    <strong class="radar-title">${escapeHTML(item.title)}</strong>
                    ${ghost}
                </div>
                <div class="radar-card-meta">
                    🏢 ${escapeHTML(item.company_name || "Unknown")} · 📍 ${escapeHTML(item.location || "Remote / Various")}${age ? ` · 🗓️ ${escapeHTML(age)}` : ""}
                </div>
                <div class="radar-reasons">${reasons}</div>
            </div>
            <div class="radar-card-actions">
                <span class="badge badge-info radar-source">${escapeHTML(item.source || "Unknown")}</span>
                ${item.match_score ? `<span class="radar-match">Match ${Math.round(item.match_score)}%</span>` : ""}
                <div class="radar-action-buttons">
                    <button class="btn btn-sm btn-outline radar-act" onclick="event.stopPropagation(); radarUpdateStatus(${item.id}, 'Shortlisted')" title="Move to Shortlisted">⭐ Shortlist</button>
                    <button class="btn btn-sm btn-outline radar-act" onclick="event.stopPropagation(); radarUpdateStatus(${item.id}, 'Not Interested')" title="Dismiss this opportunity">🚫 Dismiss</button>
                    ${item.url ? `<a class="btn btn-sm btn-outline radar-act" href="${escapeHTML(item.url)}" target="_blank" onclick="event.stopPropagation()" style="font-size:11px;">🔗 Open</a>` : ""}
                </div>
                ${item.has_materials ? `<span class="badge badge-success" style="font-size:10px;">✨ Materials ready</span>` : ""}
            </div>
        </div>`;
    }).join("");
}

// Opens the standard job details modal for a radar row (clicking anywhere on the card).
function openRadarJob(id) {
    const item = radarItems.find(i => i.id === id);
    if (!item) return;
    const idx = state.jobs.findIndex(j => j.id === id);
    if (idx === -1) {
        state.jobs.push(item);
    } else {
        state.jobs[idx] = { ...state.jobs[idx], ...item };
    }
    closeOpportunityRadarModal();
    openJobDetailsModal(id);
}

// Quick status actions from a radar row, then keep the list in sync.
async function radarUpdateStatus(id, newStatus) {
    await updateJobStatus(id, newStatus);
    if (newStatus === "Not Interested" || newStatus === "Rejected") {
        radarItems = radarItems.filter(i => i.id !== id);
    }
    renderOpportunityRadar();
}

// -------------------------------------------------------------
// Background Tasks, LLM Queue Status & Automation Schedules
// -------------------------------------------------------------

let currentActiveTasks = [];
let taskEventSource = null;

async function fetchTasksStatus(showToastFeedback = false) {
    try {
        const [sysRes, schedRes] = await Promise.all([
            fetch(`${API_BASE}/api/system/unified-status`),
            fetch(`${API_BASE}/api/scheduler/jobs`)
        ]);

        if (sysRes.ok) {
            const sysData = await sysRes.json();
            currentActiveTasks = sysData.active_background_tasks || [];
            renderActiveTasks(currentActiveTasks);
            renderLLMQueueStatus(sysData.llm_queue || {});
            renderTasksHistory(sysData.recent_background_tasks || []);
            updateHeaderTaskPill(currentActiveTasks);
        }

        if (schedRes.ok) {
            const schedData = await schedRes.json();
            renderSchedules(schedData || []);
        }

        if (showToastFeedback) {
            showToast("✓ Background tasks and queue status refreshed.");
        }
    } catch (err) {
        console.warn("Could not fetch tasks status:", err);
    }
}

function updateHeaderTaskPill(activeTasks) {
    const pill = document.getElementById("header-task-pill");
    const textEl = document.getElementById("header-task-pill-text");
    if (!pill || !textEl) return;

    if (activeTasks && activeTasks.length > 0) {
        const first = activeTasks[0];
        const pct = Math.round(first.progress_percentage || 0);
        const count = activeTasks.length;
        textEl.innerText = count > 1 ? `${count} Tasks Active (${pct}%)` : `${first.task_name} (${pct}%)`;
        pill.classList.remove("hidden");
    } else {
        pill.classList.add("hidden");
    }
}

function renderActiveTasks(tasks) {
    const container = document.getElementById("active-tasks-list");
    const badge = document.getElementById("tasks-active-badge");
    if (!container) return;

    if (badge) {
        badge.innerText = `${tasks.length} Running`;
        badge.classList.toggle("is-active", tasks.length > 0);
    }

    if (!tasks || tasks.length === 0) {
        container.innerHTML = `
            <div class="empty-state compact">
                <svg class="icon icon-xl"><use href="#i-clock"></use></svg>
                <p>No active background tasks running right now.</p>
            </div>
        `;
        return;
    }

    container.innerHTML = tasks.map(t => {
        const pct = Math.round(t.progress_percentage || 0);
        return `
            <div class="task-progress-card status-${t.status}" id="task-card-${t.task_id}">
                <div class="task-progress-head">
                    <div>
                        <div class="task-progress-title">
                            <h5>${escapeHTML(t.task_name)}</h5>
                            <span class="badge">#${t.task_id}</span>
                        </div>
                        <p class="task-step" id="task-step-label-${t.task_id}">
                            ${escapeHTML(t.step_label || 'In progress...')}
                        </p>
                    </div>
                    <button type="button" class="btn btn-xs btn-outline btn-danger-ghost"
                        onclick="cancelTask('${t.task_id}')">Stop</button>
                </div>

                <div class="task-progress-track">
                    <div class="task-progress-fill" id="task-fill-${t.task_id}" style="width: ${pct}%;"></div>
                </div>

                <div class="task-progress-foot">
                    <span><b>${t.items_discovered || 0}</b> items found</span>
                    <span id="task-pct-${t.task_id}"><b>${pct}%</b> (${t.current_step}/${t.total_steps} steps)</span>
                    <span>${t.elapsed_seconds || 0}s elapsed</span>
                </div>
            </div>
        `;
    }).join("");
}

function renderLLMQueueStatus(llm) {
    const depthEl = document.getElementById("queue-depth-metric");
    const workersEl = document.getElementById("queue-workers-metric");
    const depthChip = document.getElementById("queue-depth-chip");
    const workersChip = document.getElementById("queue-workers-chip");
    const activeTaskEl = document.getElementById("queue-active-task-name");
    const avgLatEl = document.getElementById("queue-avg-latency");
    const modeBadge = document.getElementById("llm-workers-badge");

    const depthText = `${llm.queue_depth || 0} tasks`;
    const workersText = `${llm.max_concurrency || 1} Worker${(llm.max_concurrency || 1) > 1 ? 's' : ''}`;
    if (depthEl) depthEl.innerText = depthText;
    if (workersEl) workersEl.innerText = workersText;
    if (depthChip) depthChip.innerText = depthText;
    if (workersChip) workersChip.innerText = workersText;
    if (activeTaskEl) activeTaskEl.innerText = llm.active_task || "Idle";
    if (avgLatEl) avgLatEl.innerText = `${llm.avg_latency_ms || 0} ms`;
    if (modeBadge) {
        modeBadge.innerText = llm.mode === "cloud" ? "Cloud Dynamic (8 Workers)" : "Local Paced (1 Worker)";
    }
}

function renderSchedules(schedules) {
    const container = document.getElementById("schedules-list-container");
    if (!container) return;

    if (!schedules || schedules.length === 0) {
        container.innerHTML = `<p class="tasks-hint">No automated schedules configured.</p>`;
        return;
    }

    container.innerHTML = schedules.map(s => {
        const nextRun = s.next_run_at ? formatTime(s.next_run_at) : "Pending";
        const lastRun = s.last_run_at ? formatTime(s.last_run_at) : "Never";

        return `
            <div class="schedule-row-card">
                <div class="schedule-main">
                    <div class="schedule-title-row">
                        <h5>${escapeHTML(s.name)}</h5>
                        <span class="badge">Every ${s.interval_hours}h</span>
                    </div>
                    <p class="schedule-desc">${escapeHTML(s.description)}</p>
                    <div class="schedule-meta">
                        <span>Last run: <strong>${lastRun}</strong> (${s.last_status || 'IDLE'})</span>
                        <span>Next: <strong class="text-accent">${nextRun}</strong></span>
                    </div>
                </div>

                <div class="schedule-actions">
                    <label class="schedule-toggle-switch" title="Toggle automatic execution">
                        <input type="checkbox" ${s.is_enabled ? 'checked' : ''} onchange="toggleSchedule('${s.id}', this.checked)">
                        <span class="schedule-toggle-slider"></span>
                    </label>
                    <button type="button" class="btn btn-xs btn-primary" onclick="runScheduledJobNow('${s.id}')" title="Run now on-demand">
                        Run now
                    </button>
                </div>
            </div>
        `;
    }).join("");
}

function renderTasksHistory(tasks) {
    const tbody = document.getElementById("tasks-history-tbody");
    const countEl = document.getElementById("tasks-history-count");
    if (!tbody) return;

    const completedTasks = tasks.filter(t => t.status !== "RUNNING" && t.status !== "QUEUED");
    if (countEl) countEl.innerText = `${completedTasks.length} tasks`;

    if (completedTasks.length === 0) {
        tbody.innerHTML = `<tr><td colspan="5" class="table-empty">No completed tasks recorded yet.</td></tr>`;
        return;
    }

    tbody.innerHTML = completedTasks.map(t => {
        const completedTime = t.completed_at ? formatTime(t.completed_at) : "-";
        const statusClass = t.status === "COMPLETED" ? "completed" : (t.status === "FAILED" ? "failed" : "other");
        return `
            <tr>
                <td class="task-cell-name">${escapeHTML(t.task_name)}</td>
                <td><span class="badge task-status task-status-${statusClass}">${t.status}</span></td>
                <td>${t.items_discovered || 0} items</td>
                <td>${t.elapsed_seconds || 0}s</td>
                <td>${completedTime}</td>
            </tr>
        `;
    }).join("");
}

async function cancelTask(taskId) {
    try {
        const res = await fetch(`${API_BASE}/api/tasks/${taskId}/cancel`, { method: "POST" });
        if (res.ok) {
            showToast(`⏹️ Requested cancellation for task #${taskId}.`);
            fetchTasksStatus();
        } else {
            showToast("Could not cancel task or task already completed.");
        }
    } catch (err) {
        console.error("Cancel task error:", err);
    }
}

async function clearCompletedTasks() {
    try {
        const res = await fetch(`${API_BASE}/api/tasks/completed`, { method: "DELETE" });
        if (res.ok) {
            const data = await res.json();
            showToast(`🧹 Cleared ${data.cleared_count || 0} completed task records.`);
            fetchTasksStatus();
        }
    } catch (err) {
        console.error("Clear completed tasks error:", err);
    }
}

async function toggleSchedule(jobId, enabled) {
    try {
        const res = await fetch(`${API_BASE}/api/scheduler/jobs/${jobId}`, {
            method: "PATCH",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ is_enabled: enabled })
        });
        if (res.ok) {
            showToast(enabled ? "✓ Schedule enabled." : "Schedule disabled.");
            fetchTasksStatus();
        }
    } catch (err) {
        console.error("Toggle schedule error:", err);
    }
}

async function runScheduledJobNow(jobId) {
    try {
        const res = await fetch(`${API_BASE}/api/scheduler/jobs/${jobId}/run`, { method: "POST" });
        if (res.ok) {
            const data = await res.json();
            showToast(`🚀 Dispatched background job: ${data.message || 'Running in background...'}`);
            fetchTasksStatus();
        } else {
            showToast("⚠️ Could not dispatch scheduled job.");
        }
    } catch (err) {
        console.error("Run scheduled job error:", err);
    }
}

function initTaskSSE() {
    try {
        if (taskEventSource) {
            taskEventSource.close();
        }

        taskEventSource = new EventSource(`${API_BASE}/api/tasks/events`);

        taskEventSource.onmessage = (event) => {
            if (!event.data || event.data === ": ping") return;
            try {
                const prog = JSON.parse(event.data);
                
                // Update specific task card if present
                const fillEl = document.getElementById(`task-fill-${prog.task_id}`);
                const labelEl = document.getElementById(`task-step-label-${prog.task_id}`);
                const pctEl = document.getElementById(`task-pct-${prog.task_id}`);

                if (fillEl && labelEl && pctEl) {
                    const pct = Math.round(prog.progress_percentage || 0);
                    fillEl.style.width = `${pct}%`;
                    labelEl.innerText = prog.step_label || "";
                    pctEl.innerHTML = `<strong>${pct}%</strong> (${prog.current_step}/${prog.total_steps} steps)`;
                }

                // If completed, toast and refresh jobs
                if (prog.status === "COMPLETED") {
                    showToast(`🎉 Task '${prog.task_name}' complete! Discovered ${prog.items_discovered || 0} items.`);
                    fetchJobs();
                    fetchTasksStatus();
                    if (prog.task_type === "gmail_sync") {
                        // The Gmail sync only lands in the review queue + operations log.
                        loadGmailSection();
                        loadEmailReviewQueue();
                        fetchOperationLogs();
                    }
                } else if (prog.status === "FAILED" || prog.status === "CANCELLED") {
                    fetchTasksStatus();
                    if (prog.task_type === "gmail_sync") loadGmailSection();
                }
            } catch (e) {}
        };

        taskEventSource.onerror = () => {
            // Reconnect automatically handled by browser EventSource
        };
    } catch (err) {
        console.debug("SSE initialization notice:", err);
    }
}

// Global Exports
window.navigateToSection = navigateToSection;
window.fetchTasksStatus = fetchTasksStatus;
window.cancelTask = cancelTask;
window.clearCompletedTasks = clearCompletedTasks;
window.toggleSchedule = toggleSchedule;
window.runScheduledJobNow = runScheduledJobNow;

window.fetchGoogleJobQueries = fetchGoogleJobQueries;
window.renderGoogleSearchesList = renderGoogleSearchesList;
window.addGoogleJobQuery = addGoogleJobQuery;
window.deleteGoogleJobQuery = deleteGoogleJobQuery;
window.handleAddGoogleSearchFromProfile = handleAddGoogleSearchFromProfile;
window.syncGoogleFollowedQueries = syncGoogleFollowedQueries;
window.toggleGoogleJobsSingleQueryMode = toggleGoogleJobsSingleQueryMode;
window.openGoogleJobsModal = openGoogleJobsModal;
window.closeGoogleJobsModal = closeGoogleJobsModal;
window.submitGoogleJobsScrape = submitGoogleJobsScrape;
window.toggleCriteriaFilter = toggleCriteriaFilter;

window.openOpportunityRadarModal = openOpportunityRadarModal;
window.closeOpportunityRadarModal = closeOpportunityRadarModal;
window.fetchOpportunityRadar = fetchOpportunityRadar;
window.renderOpportunityRadar = renderOpportunityRadar;
window.openRadarJob = openRadarJob;
window.radarUpdateStatus = radarUpdateStatus;
window.handleTimezoneChange = handleTimezoneChange;
window.populateTimezoneSelect = populateTimezoneSelect;
window.suggestRelatedRoles = suggestRelatedRoles;
window.addSuggestedRole = addSuggestedRole;

loadCopilotHistory();
initTaskSSE();
fetchTasksStatus();

document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && copilotIsOpen) {
        toggleCopilotDrawer();
    }
});


