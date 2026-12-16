import os
import json
import logging
import datetime
from typing import Optional
from sqlalchemy import (
    create_engine, Column, Integer, String, Text, 
    DateTime, Float, ForeignKey, Boolean, TypeDecorator, UniqueConstraint,
    event, inspect as sa_inspect,
)
from sqlalchemy.orm import Session, declarative_base, sessionmaker, relationship, synonym
from backend.config import (
    DATABASE_URL, EMBEDDING_DIM, SQLITE_URL, encrypt_data, decrypt_data, cipher, env_int,
)

logger = logging.getLogger("database")

Base = declarative_base()

# Operation-log retention: bound table growth on long-running deployments.
# Rows older than the retention window are dropped, then the table is capped to max_rows (oldest first).
OPERATION_LOG_MAX_ROWS = env_int("OPERATION_LOG_MAX_ROWS", 1000, minimum=1)
OPERATION_LOG_RETENTION_DAYS = env_int("OPERATION_LOG_RETENTION_DAYS", 30, minimum=1)

# -------------------------------------------------------------
# SafeVector Type Decorator (PostgreSQL pgvector / SQLite JSON)
# -------------------------------------------------------------
class SafeVector(TypeDecorator):
    """
    Stores vector embeddings.
    In PostgreSQL: maps to pgvector.sqlalchemy.Vector.
    In SQLite: maps to Text (JSON serialized float list).
    """
    impl = Text
    cache_ok = True

    def __init__(self, dimensions=384):
        super().__init__()
        self.dimensions = dimensions

    def load_dialect_impl(self, dialect):
        if dialect.name == "postgresql":
            try:
                from pgvector.sqlalchemy import Vector
                return dialect.type_descriptor(Vector(self.dimensions))
            except ImportError:
                pass
        return dialect.type_descriptor(Text)

    def process_bind_param(self, value, dialect):
        if value is None:
            return None
        if dialect.name == "postgresql":
            return value
        return json.dumps(value)

    def process_result_value(self, value, dialect):
        if value is None:
            return None
        if dialect.name == "postgresql":
            return value
        try:
            return json.loads(value)
        except Exception:
            return []

# -------------------------------------------------------------
def utc_now():
    return datetime.datetime.now(datetime.timezone.utc)

# -------------------------------------------------------------
# Models
# -------------------------------------------------------------
class Company(Base):
    __tablename__ = "companies"

    id = Column(Integer, primary_key=True, index=True)
    name = Column(String(255), unique=True, nullable=False, index=True)
    domain = Column(String(255), nullable=True)
    careers_url = Column(String(512), nullable=True)
    description = Column(Text, nullable=True)
    reviews_summary = Column(Text, nullable=True)
    salary_insights = Column(Text, nullable=True)
    hiring_process = Column(Text, nullable=True)
    recent_news = Column(Text, nullable=True)
    market_position = Column(Text, nullable=True)
    talking_points = Column(Text, nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    # Relationships
    jobs = relationship("Job", back_populates="company", cascade="all, delete-orphan")
    # Former brands/domains. Stored in their own indexed table so a single alias resolves in one
    # equality lookup; exposed here so the company detail can list and edit them.
    aliases = relationship("CompanyAlias", back_populates="company", cascade="all, delete-orphan")
    # Fetch endpoints (domains / ATS tenants / verified senders). Separate from aliases.
    channels = relationship("CompanyChannel", back_populates="company", cascade="all, delete-orphan")


class CompanyAlias(Base):
    """Former brand / domain of a tracked employer ("Pure Storage" -> "Everpure").

    A rebrand leaves old mail, old sender domains and old subject names pointing at a name the
    tracker no longer uses. Aliases resolve them without minting a second company row.
    """

    __tablename__ = "company_aliases"

    id = Column(Integer, primary_key=True, index=True)
    company_id = Column(Integer, ForeignKey("companies.id", ondelete="CASCADE"), nullable=False, index=True)
    # Normalised: name aliases use the punctuation/space-insensitive key, domains use the apex.
    alias = Column(String(255), unique=True, nullable=False, index=True)
    kind = Column(String(16), default="name")  # name | domain
    source = Column(String(32), default="formerly")  # formerly | manual
    created_at = Column(DateTime, default=utc_now)

    company = relationship("Company", back_populates="aliases")


class CompanyChannel(Base):
    """A known communication endpoint for an employer (not an identity alias).

    Channels widen the mail fetch: a former domain, an ATS tenant address, or a verified agency
    domain. Kept separate from ``CompanyAlias`` — that table answers "which company is this
    string", this one answers "where can this company's mail arrive from".
    """

    __tablename__ = "company_channels"

    id = Column(Integer, primary_key=True, index=True)
    company_id = Column(Integer, ForeignKey("companies.id", ondelete="CASCADE"), nullable=False, index=True)
    kind = Column(String(24), nullable=False)  # domain | ats_tenant | sender_domain | label
    value = Column(String(320), nullable=False)  # apex domain / tenant@ats / full sender / label
    source = Column(String(16), default="learned")  # learned | manual
    # Learned sender domains start unverified and never widen the query until confirmed.
    verified = Column(Boolean, default=False, nullable=False)
    created_at = Column(DateTime, default=utc_now)

    company = relationship("Company", back_populates="channels")

    __table_args__ = (
        UniqueConstraint("kind", "value", name="uq_company_channel_kind_value"),
    )


class Resume(Base):
    __tablename__ = "resumes"

    id = Column(Integer, primary_key=True, index=True)
    filename = Column(String(255), nullable=False)
    content_encrypted = Column(Text, nullable=False)
    parsed_json_encrypted = Column(Text, nullable=True)
    # Version of backend.parser that produced parsed_json_encrypted. NULL on rows written before
    # versioning existed, which is exactly the "unknown, possibly stale" state (issue #54).
    parser_version = Column(Integer, nullable=True)
    # sha256 of the decrypted text: the resume's version identity (issue #56). Re-uploading
    # identical text is the same version; editing the text creates a new one.
    fingerprint = Column(String(64), nullable=True, index=True)
    embedding = Column(SafeVector(384), nullable=True)
    embedding_model = Column(String(128), nullable=True)
    embedding_dim = Column(Integer, nullable=True)
    is_active = Column(Boolean, default=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


class ResumeChunk(Base):
    """Embedded resume fragments (skills block, each role, each project) used for
    RAG-lite evidence retrieval during requirement assessment."""

    __tablename__ = "resume_chunks"

    id = Column(Integer, primary_key=True, index=True)
    resume_id = Column(
        Integer, ForeignKey("resumes.id", ondelete="CASCADE"), index=True, nullable=False
    )
    section = Column(String(50), default="other")   # skills | role | project | education
    text = Column(Text, nullable=False)
    # Position within the resume's chunk list, and a hash of ``text`` so a re-index can tell an
    # unchanged chunk from an edited one without re-embedding it.
    ordinal = Column(Integer, default=0, nullable=False)
    content_hash = Column(String(64), nullable=True)
    embedding = Column(SafeVector(384), nullable=True)
    embedding_model = Column(String(128), nullable=True)
    embedding_dim = Column(Integer, nullable=True)
    created_at = Column(DateTime, default=utc_now)


class Job(Base):
    __tablename__ = "jobs"

    id = Column(Integer, primary_key=True, index=True)
    company_id = Column(Integer, ForeignKey("companies.id", ondelete="CASCADE"), nullable=False, index=True)
    title = Column(String(255), nullable=False, index=True)
    description = Column(Text, nullable=True)
    # Dedup key: every ingestion path queries `Job.url == ...` for one posting.
    url = Column(String(512), nullable=True, index=True)
    salary_range = Column(String(255), nullable=True)
    location = Column(String(255), nullable=True)
    source = Column(String(100), nullable=True)  # e.g., "LinkedIn Job Alert", "Greenhouse", "Direct"
    source_type = Column(String(50), default="Direct")  # "LinkedIn" or "Direct"
    status = Column(String(50), default="To Apply", index=True)  # Canonical: To Apply, Shortlisted, Applied, Screening, Interview Scheduling, Interview, Offered, Rejected, Closed, Withdrawn, Not Interested
    
    # AI Scoring & Tailoring
    match_score = Column(Float, nullable=True)
    match_analysis = Column(Text, nullable=True)
    cover_letter_draft = Column(Text, nullable=True)
    tailored_resume_points = Column(Text, nullable=True)
    cold_message_draft = Column(Text, nullable=True)
    embedding = Column(SafeVector(384), nullable=True)
    # Which backend/model produced `embedding`. Vectors from different models are not
    # comparable, so each row records its own vector space (stamped on flush).
    embedding_model = Column(String(128), nullable=True)
    embedding_dim = Column(Integer, nullable=True)
    
    # Due Diligence / Ghost Job Detection
    is_ghost_job = Column(Boolean, default=False)
    repost_count = Column(Integer, default=0)

    # Assisted application: True only once the candidate confirms actual submission
    submission_confirmed = Column(Boolean, default=False)

    # Review marker: id of the discovery-sync batch that ingested this job (e.g. a LinkedIn
    # sync run). Non-null until the user acts on the job, so the UI can surface "new from sync"
    # batches that still need review. Cleared on any status change.
    sync_batch_id = Column(String(64), nullable=True, index=True)

    # The employer's own requisition id for this posting ("R262578", "200045102", "gh_jid=...").
    # It names exactly one posting, so an application mail carrying it can be attributed to this
    # row without guessing from company + title (2026-11-16 attribution audit).
    requisition_id = Column(String(64), nullable=True, index=True)
    requisition_source = Column(String(32), nullable=True)

    # Where `description` came from. Application-status emails used to store the mail body as the
    # description, which is not a JD and must not be scored as one.
    description_source = Column(String(32), nullable=True)  # portal | email_snippet | manual | unknown
    # Hash of (JD text + resume fingerprint + scoring version) that produced match_score. A
    # mismatch means the stored score is stale even if the resume version is unchanged.
    score_input_hash = Column(String(64), nullable=True)

    # True only when match_score came from a real AI analysis (vs. a source/baseline/saved default)
    match_scored = Column(Boolean, default=False)
    # Which scoring engine produced match_score (null for legacy/baseline scores) + when.
    score_method = Column(String(50), nullable=True)
    match_scored_at = Column(DateTime, nullable=True)
    # Which resume version produced the stored score (issue #56). Deliberately NOT a foreign key:
    # deleting a resume must leave the score's provenance readable as "deleted", not null it out.
    scored_resume_id = Column(Integer, nullable=True)
    scored_resume_fingerprint = Column(String(64), nullable=True, index=True)
    # Deterministic engine's qualitative result (for UI display).
    match_band = Column(String(20), nullable=True)
    apply_recommendation = Column(String(30), nullable=True)

    # Structured match insights (JSON lists) persisted at scoring time so the UI can render
    # clean per-requirement bullets. Legacy rows stay NULL and the UI falls back to the
    # flattened match_analysis narrative.
    match_strengths_json = Column(Text, nullable=True)
    match_gaps_json = Column(Text, nullable=True)
    match_partials_json = Column(Text, nullable=True)  # must-have requirements met partially (some resume evidence)

    # Timeline Dates
    applied_at = Column(DateTime, nullable=True)
    interview_scheduled_at = Column(DateTime, nullable=True)
    rejected_at = Column(DateTime, nullable=True)
    created_at = Column(DateTime, default=utc_now, index=True)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    # Relationships
    company = relationship("Company", back_populates="jobs")
    events = relationship("ApplicationEvent", back_populates="job", cascade="all, delete-orphan")

    @property
    def match_strengths(self):
        """Structured strengths list (parsed from ``match_strengths_json``), or None for legacy rows."""
        return _parse_json_list(self.match_strengths_json)

    @property
    def match_gaps(self):
        """Structured gaps list (parsed from ``match_gaps_json``), or None for legacy rows."""
        return _parse_json_list(self.match_gaps_json)

    @property
    def match_partials(self):
        """Structured partial-coverage list (must-have requirements met partially), or None."""
        return _parse_json_list(self.match_partials_json)


def _parse_json_list(raw):
    """Best-effort parse of a persisted JSON list column; returns None when absent/invalid."""
    if not raw:
        return None
    try:
        value = json.loads(raw)
    except Exception:
        return None
    if not isinstance(value, list):
        return None
    return [str(item) for item in value if item is not None and str(item).strip()]


class ApplicationEvent(Base):
    __tablename__ = "application_events"

    id = Column(Integer, primary_key=True, index=True)
    job_id = Column(Integer, ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False)
    event_type = Column(String(100), nullable=False)  # "status_change", "note", "interview", "email_received"
    description = Column(Text, nullable=True)
    timestamp = Column(DateTime, default=utc_now)
    created_at = synonym("timestamp")

    # Relationships
    job = relationship("Job", back_populates="events")

class OperationLog(Base):
    __tablename__ = "operation_logs"

    id = Column(Integer, primary_key=True, index=True)
    operation_type = Column(String(100), nullable=False, index=True)  # "linkedin_sync", "ats_scrape", "bulk_apply", "assisted_apply", "cache_clean"
    status = Column(String(50), default="Completed")  # "Completed", "Partial", "Failed"
    summary = Column(Text, nullable=False)
    details_json = Column(Text, nullable=True)
    jobs_count = Column(Integer, default=0)
    prompt_tokens = Column(Integer, default=0)
    completion_tokens = Column(Integer, default=0)
    created_at = Column(DateTime, default=utc_now, index=True)
    timestamp = synonym("created_at")

class LinkedInScanRequest(Base):
    """Persisted single-flight queue for LinkedIn saved-jobs scans (issue #114).

    One scan at a time may drive the single-owner browser profile. A request that arrives while
    a scan is running is written here and executed by a background task when the gate frees, so
    it survives a server restart instead of dying with the HTTP connection.
    """

    __tablename__ = "linkedin_scan_requests"

    id = Column(Integer, primary_key=True, index=True)
    origin = Column(String(32), default="manual", nullable=False)  # manual | startup
    status = Column(String(32), default="queued", index=True, nullable=False)
    task_id = Column(String(64), nullable=True)
    requested_at = Column(DateTime, default=utc_now, index=True)
    started_at = Column(DateTime, nullable=True)
    completed_at = Column(DateTime, nullable=True)
    summary = Column(Text, nullable=True)
    error_message = Column(Text, nullable=True)


class ApplicationQuestionAnswer(Base):
    """
    Semantic Memory for application essay and screener questions (e.g. Workday, Greenhouse, Lever).
    Stores question-answer pairs with embeddings for 1-click retrieval and adaptation.
    Answer content is encrypted at rest using Fernet symmetric encryption.
    """
    __tablename__ = "application_question_answers"

    id = Column(Integer, primary_key=True, index=True)
    question_text = Column(Text, nullable=False)
    _answer_text = Column("answer_text", Text, nullable=False)
    category = Column(String(100), default="general")  # "technical", "behavioral", "experience", "salary", "logistics"
    embedding = Column(SafeVector(384), nullable=True)
    embedding_model = Column(String(128), nullable=True)
    embedding_dim = Column(Integer, nullable=True)
    use_count = Column(Integer, default=1)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    def _get_answer_text(self) -> str:
        return decrypt_data(self._answer_text) if self._answer_text else ""

    def _set_answer_text(self, value: str):
        if not value:
            self._answer_text = ""
        else:
            self._answer_text = encrypt_data(value)

    answer_text = synonym("_answer_text", descriptor=property(_get_answer_text, _set_answer_text))

class DismissedJobPattern(Base):
    """
    Negative Role Memory: stores embeddings of jobs marked as 'Not Interested' or 'Ignored'.
    Enables zero-token early semantic filtering for future discovery and scrapers.
    """
    __tablename__ = "dismissed_job_patterns"

    id = Column(Integer, primary_key=True, index=True)
    title = Column(String(255), nullable=False)
    company_name = Column(String(255), nullable=True, index=True)  # scope the dismissal to one employer
    description = Column(Text, nullable=True)
    reason = Column(String(255), nullable=True)
    embedding = Column(SafeVector(384), nullable=True)
    embedding_model = Column(String(128), nullable=True)
    embedding_dim = Column(Integer, nullable=True)
    created_at = Column(DateTime, default=utc_now)

class EmailApplicationLink(Base):
    """Which Gmail message was attributed to which tracked application, and on what evidence.

    Attribution used to exist only as prose inside ``ApplicationEvent.description``: it could not
    be queried, verified, re-evaluated, or corrected at the source. One row per message makes the
    decision a record — ``message_id`` is unique, so a single mail can never be attached to two
    applications, and correcting a mistake is an update instead of an appended note.
    """
    __tablename__ = "email_application_links"

    id = Column(Integer, primary_key=True, index=True)
    message_id = Column(String(255), unique=True, index=True, nullable=False)
    # Gmail thread: a reply inherits the application its thread is already linked to.
    thread_id = Column(String(255), nullable=True, index=True)
    job_id = Column(
        Integer, ForeignKey("jobs.id", ondelete="CASCADE"), nullable=False, index=True
    )
    # How it matched: requisition | thread | exact_domain | exact_title | title_contains |
    # title_overlap | accepted_pending | auto_created
    method = Column(String(40), nullable=False, default="")
    confidence = Column(Float, nullable=True)
    sender = Column(String(255), nullable=True)
    subject = Column(Text, nullable=True)
    received_at = Column(String(64), nullable=True)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

    job = relationship("Job")


class CustomFormField(Base):
    """
    Form Field Telemetry: Tracks recognized and unique custom form fields across company career portals
    to improve autofill heuristics and learn portal-specific screener patterns.
    """
    __tablename__ = "custom_form_fields"

    id = Column(Integer, primary_key=True, index=True)
    ats_type = Column(String(100), default="custom", index=True)
    domain = Column(String(255), nullable=False, index=True)
    field_name = Column(String(255), nullable=True)
    field_id = Column(String(255), nullable=True)
    field_label = Column(Text, nullable=True)
    field_type = Column(String(50), default="text")
    is_recognized = Column(Boolean, default=False)
    classified_category = Column(String(100), default="unknown")
    occurrence_count = Column(Integer, default=1)
    created_at = Column(DateTime, default=utc_now)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)

class ProcessedEmail(Base):
    """
    Tracks Gmail API message ids already ingested, so the targeted Gmail sync never
    reprocesses the same email (dedup for the opt-in Gmail API flow).
    """
    __tablename__ = "processed_emails"

    id = Column(Integer, primary_key=True, index=True)
    message_id = Column(String(255), unique=True, index=True, nullable=False)
    processed_at = Column(DateTime, default=utc_now)
    # Which classifier vocabulary decided this message; older rows are re-evaluated once.
    classifier_version = Column(Integer, default=0, nullable=False)


class PendingEmailApplication(Base):
    """
    A staged, anti-fatigue review item for an application-status email that did NOT meet the
    unambiguous auto-create gate (issue #76). No Job row is created until the operator accepts.

    Thread-aggregated: one row per (normalized employer, normalized role) — a multi-email thread
    becomes a single card with an email_count, not one row per message.
    """
    __tablename__ = "pending_email_applications"

    id = Column(Integer, primary_key=True, index=True)
    company = Column(String(255), nullable=False, index=True)
    domain = Column(String(255), nullable=True)
    role = Column(String(255), nullable=False, default="Software Engineer")
    event_type = Column(String(50), nullable=False, default="application_received")
    confidence = Column(Float, nullable=False, default=0.0)
    first_seen = Column(DateTime, default=utc_now)
    last_seen = Column(DateTime, default=utc_now)
    email_count = Column(Integer, default=1)
    # "pending" | "accepted" | "expired"
    state = Column(String(20), nullable=False, default="pending")
    snippet = Column(Text, nullable=True)
    # Kept so accepting the card can record which message produced the application link.
    message_id = Column(String(255), nullable=True)
    thread_id = Column(String(255), nullable=True)
    # Employer requisition quoted by the mail ("…, 200012345."). The strongest attribution key
    # the mail carries: it names one posting, unlike company+title, which can repeat.
    requisition_id = Column(String(64), nullable=True)

    __table_args__ = (
        UniqueConstraint(
            "company", "role", name="uq_pending_email_company_role"
        ),
    )


class EmailSuppression(Base):
    """
    Operator ignore rules for the email review queue (issue #76). A `role`-qualified row blocks
    that employer+role; a `role` NULL row blocks the whole domain/employer. Neither ever
    resurfaces in the queue.
    """
    __tablename__ = "email_suppressions"

    id = Column(Integer, primary_key=True, index=True)
    domain = Column(String(255), nullable=False, index=True)
    role = Column(String(255), nullable=True)
    created_at = Column(DateTime, default=utc_now)

    __table_args__ = (
        UniqueConstraint(
            "domain", "role", name="uq_email_suppression_domain_role"
        ),
    )


class ScoreAuditRecord(Base):
    """One scoring-judge audit of a job's deterministic assessment (issue #60).

    Doubles as the audit cache (keyed by job + assessment hash, so an unchanged assessment is
    never re-audited) and as a label source for the self-learning pipeline: a verdict of
    ``not_a_requirement`` or ``wrong_status`` is a high-precision training label.
    """

    __tablename__ = "score_audits"
    __table_args__ = (
        UniqueConstraint("job_id", "assessment_hash", name="uq_score_audit_job_hash"),
    )

    id = Column(Integer, primary_key=True, index=True)
    job_id = Column(
        Integer, ForeignKey("jobs.id", ondelete="CASCADE"), index=True, nullable=False
    )
    assessment_hash = Column(String(64), index=True, nullable=False)
    verdict_json = Column(Text, nullable=True)
    score_before = Column(Float, nullable=True)
    score_after = Column(Float, nullable=True)
    applied = Column(Boolean, default=False)
    created_at = Column(DateTime, default=utc_now)


# Employers whose published terms forbid automated access to their own sites, so they are never
# scanned. Tokens match case-insensitively as substrings of "<name> <domain>", which is why a
# common-word employer is seeded by domain ("target.com", not "target"). Sources, checked
# 2026-11-16: Amazon Conditions of Use (data mining/robots barred) + Agent Terms; Booking.com
# Terms A15.2 (automated means and AI-powered assistants need written permission); eBay User
# Agreement (robots, scrapers, LLM-driven bots); Target T&Cs (only its approved agents may
# interact); HEINEKEN careers T&Cs (crawlers and auto bots). A policy that only bans automated
# *applying* is not a reason to skip scanning, so those employers are not seeded here.
DEFAULT_EXCLUDED_COMPANIES = ",".join((
    "amazon",
    "booking.com",
    "ebay",
    "heineken",
    "target.com",
))


class UserPreference(Base):
    """
    Single-row candidate search preferences + opt-in discovery feature flags.
    Persisted server-side so manual, scheduled, and background discovery scans all honor
    the same user-configured criteria (instead of deriving targets from the resume).
    """
    __tablename__ = "user_preferences"

    id = Column(Integer, primary_key=True, index=True)
    target_titles = Column(Text, default="")       # comma-separated roles
    target_locations = Column(Text, default="")    # comma-separated countries/regions
    target_cities = Column(Text, default="")       # comma-separated cities
    work_mode = Column(String(50), default="all")  # all | remote | onsite | hybrid
    target_country = Column(String(100), default="")
    timezone = Column(String(64), default="")      # IANA tz (e.g. Asia/Kolkata); "" = browser default
    features_json = Column(Text, default="{}")     # opt-in feature flags (JSON)
    scoring_config_json = Column(Text, default="{}")  # tunable match-scoring weights/cutoffs (JSON)
    consents_json = Column(Text, default="{}")     # explicit per-feature consent records (JSON, versioned)
    excluded_companies = Column(Text, default=DEFAULT_EXCLUDED_COMPANIES)  # comma-separated name/domain blocklist
    skip_topics = Column(Text, default="")  # comma-separated skill/keyword blocklist (titles + JDs)
    extra_skills_json = Column(Text, default="[]")  # user-owned skills added on top of resume-extracted ones (JSON list)
    ui_json = Column(Text, default="{}")  # UI state (visible tracker columns/stage chips, ...) (JSON)
    updated_at = Column(DateTime, default=utc_now, onupdate=utc_now)


# Opt-in discovery features. Disabled channels are hidden in the UI and skipped by the scheduler.
#
# Risk tiers drive the defaults:
#   * Public, documented ATS APIs (Greenhouse/Lever/Ashby) -> on.
#   * Unofficial/ambiguous endpoints (SmartRecruiters/Workable/Workday/Uber/custom HTML) and
#     session-driven channels (LinkedIn/Gmail) -> OFF; require explicit opt-in consent.
DEFAULT_FEATURE_FLAGS = {
    # ---- Master discovery channels ----
    "ats_portals": True,
    "google_jobs": False,
    "linkedin_sync": False,   # session-based LinkedIn DOM automation (ToS / account risk)
    "gmail_sync": False,      # reads Gmail (opt-in, privacy-scoped)
    # ---- Per-portal ATS scanners (public, documented APIs) ----
    "ats_greenhouse": True,
    "ats_lever": True,
    "ats_ashby": True,
    # ---- Candidate-portal application-status sync (browser session) ----
    "ats_hirist": True,
    # ---- UI insight surfaces ----
    "resume_gap_insights": True,  # show structured resume-gap/strength insights per job
    # ---- On-demand LLM audit of a score (never used during discovery) ----
    "score_judge": False,
    # ---- Unofficial / ambiguous endpoints: opt-in with consent ----
    "ats_smartrecruiters": False,
    "ats_workable": False,
    "ats_workday": False,
    "ats_adp": False,
    "ats_uber": False,
    "ats_custom_html": False,
}


# -------------------------------------------------------------
# Explicit consent records (versioned)
# -------------------------------------------------------------
# Enabling these features is not just an opt-in toggle: the user must explicitly
# acknowledge the associated ToS / account / privacy risk. Consent is stored separately
# from the feature flags and versioned, so changing the terms can force re-acknowledgment
# (a stale version no longer counts as consent).
CONSENT_VERSION = 1

CONSENT_REQUIRED_FEATURES = (
    "linkedin_sync",        # authenticated LinkedIn DOM automation (ToS / account-ban risk)
    "ats_smartrecruiters",  # unofficial / ambiguous ATS endpoints
    "ats_workable",
    "ats_workday",
    "ats_adp",
    "ats_uber",
    "ats_custom_html",
)


def get_user_preferences(db) -> "UserPreference":
    """Returns the singleton preference record, creating it if absent."""
    pref = db.query(UserPreference).first()
    if not pref:
        pref = UserPreference()
        db.add(pref)
        # flush, never commit: this is called from is_feature_enabled / get_scoring_config /
        # has_consent, i.e. from inside background runners and handlers that are mid-transaction.
        # Committing here would publish their pending writes as a side effect of a read.
        db.flush()
        db.refresh(pref)
    return pref


def get_feature_flags(db) -> dict:
    """Returns the effective opt-in feature flags (unknown keys ignored)."""
    pref = get_user_preferences(db)
    try:
        stored = json.loads(pref.features_json or "{}")
    except Exception:
        stored = {}
    flags = dict(DEFAULT_FEATURE_FLAGS)
    for key in DEFAULT_FEATURE_FLAGS:
        if key in stored:
            flags[key] = bool(stored[key])
    return flags


def is_feature_enabled(db, feature: str) -> bool:
    """True when an opt-in discovery feature is enabled."""
    return bool(get_feature_flags(db).get(feature, False))


# Tunable match-scoring parameters, derived from the ScoringConfig dataclass so the two
# cannot drift: changing a default in one place is enough (finding 82).
def _default_scoring_config() -> dict:
    from backend.match_scoring import ScoringConfig

    cfg = ScoringConfig()
    return {name: float(getattr(cfg, name)) for name in cfg.__dataclass_fields__}


DEFAULT_SCORING_CONFIG = _default_scoring_config()


def get_scoring_config(db) -> dict:
    """Returns the effective match-scoring config (stored overrides merged over defaults)."""
    pref = get_user_preferences(db)
    try:
        stored = json.loads(pref.scoring_config_json or "{}")
    except Exception:
        stored = {}
    config = dict(DEFAULT_SCORING_CONFIG)
    for key in DEFAULT_SCORING_CONFIG:
        if key in stored:
            try:
                config[key] = float(stored[key])
            except (TypeError, ValueError):
                pass
    return config


def get_ui_state(db) -> dict:
    """Returns the persisted UI state (JSON-decoded; empty dict when unset/corrupt)."""
    pref = get_user_preferences(db)
    try:
        stored = json.loads(pref.ui_json or "{}")
    except Exception:
        return {}
    return stored if isinstance(stored, dict) else {}


def get_consents(db) -> dict:
    """Returns the raw per-feature consent records (JSON-decoded)."""
    pref = get_user_preferences(db)
    try:
        return json.loads(pref.consents_json or "{}")
    except Exception:
        return {}


def has_consent(db, key: str) -> bool:
    """
    True only when the user explicitly acknowledged the current consent version for a feature.

    A record with a missing/older ``version`` does not count, so bumping ``CONSENT_VERSION``
    forces re-acknowledgment.
    """
    record = get_consents(db).get(key)
    if not isinstance(record, dict):
        return False
    try:
        version = int(record.get("version", 0) or 0)
    except (TypeError, ValueError):
        return False
    return bool(record.get("ack")) and version == CONSENT_VERSION


def record_consent(db, key: str, commit: bool = True) -> None:
    """
    Stamps an acknowledged consent record for a feature at the current version.

    Pass ``commit=False`` when recording as part of a larger transaction (e.g. the
    preferences update) so a later validation failure rolls the whole request back
    instead of persisting a partial write.
    """
    pref = get_user_preferences(db)
    consents = get_consents(db)
    consents[key] = {
        "ack": True,
        "version": CONSENT_VERSION,
        "at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    }
    pref.consents_json = json.dumps(consents)
    if commit:
        db.commit()
    else:
        db.flush()


def get_excluded_companies(db) -> list:
    """Returns the normalized (lowercased) employer/domain blocklist tokens."""
    pref = get_user_preferences(db)
    raw = pref.excluded_companies
    if raw is None:
        raw = DEFAULT_EXCLUDED_COMPANIES
    return [c.strip().lower() for c in str(raw).split(",") if c.strip()]


def is_company_excluded(name: str, domain: str, db) -> bool:
    """True when a company's name/domain matches any blocklist token (substring, case-insensitive)."""
    tokens = get_excluded_companies(db)
    if not tokens:
        return False
    haystack = f"{(name or '').lower()} {(domain or '').lower()}"
    return any(tok in haystack for tok in tokens)


def known_company_names(db, limit: int = 2000) -> list:
    """The stored employer names, for alias/synonym resolution at ingestion (finding 57).

    Bounded and name-only so the call is cheap enough to run once per ingestion batch.
    """
    try:
        rows = (
            db.query(Company.name)
            .filter(Company.name.isnot(None))
            .limit(limit)
            .all()
        )
        return [row[0] for row in rows if row[0]]
    except Exception:  # noqa: BLE001 - resolution is an enhancement, never a blocker
        return []


def find_or_create_company(db, name: str, domain: Optional[str] = None):
    """Find-or-create the employer for an ingestion path, honouring the blocklist (finding 43).

    Returns ``(company, created)``, or ``(None, False)`` when the name/domain is blocklisted.
    Ingestion callers must skip the posting in that case: the ATS path already did, and every
    other channel used to re-create the excluded employer.
    """
    if is_company_excluded(name, domain or "", db):
        return None, False
    company = db.query(Company).filter(Company.name.ilike(name)).first()
    if company:
        return company, False
    company = Company(name=name, domain=domain)
    db.add(company)
    db.flush()
    return company, True


engine = None
SessionLocal = None


@event.listens_for(Session, "before_flush")
def _stamp_embedding_rows(session, flush_context, instances):
    """Record which backend produced each vector as it is persisted.

    The embedding chain degrades silently (model missing, server down -> hash fallback), so
    the configured model is not evidence of what a row actually holds. The stamp is taken
    from the backend that served the embed call on this thread, which is why vectors written
    by a degraded chain are labelled ``hash`` instead of the model configuration names.
    """
    from backend.embeddings import last_embed_stamp

    candidates = [
        obj
        for obj in list(session.new) + list(session.dirty)
        if hasattr(obj, "embedding") and hasattr(obj, "embedding_model")
    ]
    if not candidates:
        return
    stamp = last_embed_stamp()
    if not stamp:
        return
    _backend, model = stamp
    for obj in candidates:
        if obj.embedding is None:
            continue
        attrs = sa_inspect(obj).attrs
        if not attrs.embedding.history.has_changes():
            continue
        if attrs.embedding_model.history.has_changes():
            continue  # stamped deliberately by the caller (e.g. scripts/reembed_all.py)
        obj.embedding_model = model
        obj.embedding_dim = EMBEDDING_DIM



def _sqlite_connect_args(url: str) -> dict:
    """Connection args for a SQLite URL (issue #74).

    ``timeout`` is the driver-level busy wait; it complements the ``busy_timeout`` pragma set on
    every connection so a writer waits for a competing writer instead of raising immediately.
    """
    if "sqlite" not in url:
        return {}
    return {"connect_args": {"check_same_thread": False, "timeout": 30}}


def _enable_sqlite_pragmas(target_engine) -> None:
    """WAL + a long busy timeout on every SQLite connection (issue #74).

    Background tasks share one SQLite file (the task engine runs up to 4 concurrently), and the
    default ``journal_mode=delete`` with a 5s busy timeout made a long re-score collide with
    discovery writes. WAL lets readers proceed during a write; the timeout lets a writer wait
    instead of failing with "database is locked".
    """
    if target_engine.dialect.name != "sqlite":
        return
    from sqlalchemy import event

    @event.listens_for(target_engine, "connect")
    def _set_sqlite_pragmas(dbapi_connection, _connection_record):
        cursor = dbapi_connection.cursor()
        try:
            cursor.execute("PRAGMA busy_timeout=30000")
            cursor.execute("PRAGMA journal_mode=WAL")
        except Exception as exc:  # pragma: no cover - read-only or in-memory databases
            logger.debug(f"Could not apply SQLite pragmas: {exc}")
        finally:
            cursor.close()


def _auto_migrate(engine) -> None:
    """Adds columns and indexes that ``create_all`` does not add to an existing table.

    Each table is migrated in its own try/except: one failing statement used to abort every
    later migration and log a single WARNING, leaving the process running against a
    half-migrated schema with no indication of which table was at fault.
    """
    # Lightweight schema auto-migration for existing SQLite/PostgreSQL databases
    from sqlalchemy import inspect, text

    inspector = inspect(engine)
    existing_tables = inspector.get_table_names()

    if "operation_logs" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("operation_logs")}
            with engine.begin() as conn:
                if "prompt_tokens" not in col_names:
                    conn.execute(text("ALTER TABLE operation_logs ADD COLUMN prompt_tokens INTEGER DEFAULT 0;"))
                if "completion_tokens" not in col_names:
                    conn.execute(text("ALTER TABLE operation_logs ADD COLUMN completion_tokens INTEGER DEFAULT 0;"))
                if "timestamp" not in col_names and "created_at" in col_names:
                    conn.execute(text("ALTER TABLE operation_logs ADD COLUMN timestamp DATETIME;"))
                    conn.execute(text("UPDATE operation_logs SET timestamp = created_at WHERE timestamp IS NULL;"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_operation_logs_created_at ON operation_logs (created_at);"))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'operation_logs': {mig_err}")

    if "application_events" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("application_events")}
            with engine.begin() as conn:
                if "created_at" not in col_names and "timestamp" in col_names:
                    conn.execute(text("ALTER TABLE application_events ADD COLUMN created_at DATETIME;"))
                    conn.execute(text("UPDATE application_events SET created_at = timestamp WHERE created_at IS NULL;"))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'application_events': {mig_err}")

    if "resumes" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("resumes")}
            with engine.begin() as conn:
                if "parser_version" not in col_names:
                    conn.execute(text("ALTER TABLE resumes ADD COLUMN parser_version INTEGER;"))
                if "fingerprint" not in col_names:
                    conn.execute(text("ALTER TABLE resumes ADD COLUMN fingerprint VARCHAR(64);"))
                conn.execute(
                    text("CREATE INDEX IF NOT EXISTS ix_resumes_fingerprint ON resumes (fingerprint);")
                )
                # Backfill the version identity of rows written before fingerprinting existed
                # (issue #56). Uses the same helper the write paths use, so the formula cannot drift.
                from backend.parser import resume_fingerprint

                pending = conn.execute(
                    text("SELECT id, content_encrypted FROM resumes WHERE fingerprint IS NULL")
                ).fetchall()
                for resume_id, encrypted in pending:
                    try:
                        fingerprint = resume_fingerprint(decrypt_data(encrypted))
                    except Exception:
                        continue
                    conn.execute(
                        text("UPDATE resumes SET fingerprint = :fp WHERE id = :rid"),
                        {"fp": fingerprint, "rid": resume_id},
                    )
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'resumes': {mig_err}")

    if "jobs" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("jobs")}
            with engine.begin() as conn:
                if "is_ghost_job" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN is_ghost_job BOOLEAN DEFAULT 0;"))
                if "repost_count" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN repost_count INTEGER DEFAULT 0;"))
                if "source_type" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN source_type VARCHAR(50) DEFAULT 'Direct';"))
                if "cold_message_draft" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN cold_message_draft TEXT;"))
                if "embedding" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN embedding BLOB;"))
                if "submission_confirmed" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN submission_confirmed BOOLEAN DEFAULT 0;"))
                if "scored_resume_id" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN scored_resume_id INTEGER;"))
                if "scored_resume_fingerprint" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN scored_resume_fingerprint VARCHAR(64);"))
                    conn.execute(
                        text("CREATE INDEX IF NOT EXISTS ix_jobs_scored_resume_fingerprint ON jobs (scored_resume_fingerprint);")
                    )
                if "match_scored" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN match_scored BOOLEAN DEFAULT 0;"))
                    # Backfill legacy rows whose score/analysis came from the AI analyzer
                    conn.execute(text("UPDATE jobs SET match_scored = 1 WHERE match_analysis LIKE 'Strengths:%';"))
                if "score_method" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN score_method VARCHAR(50);"))
                if "match_scored_at" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN match_scored_at DATETIME;"))
                if "match_band" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN match_band VARCHAR(20);"))
                if "apply_recommendation" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN apply_recommendation VARCHAR(30);"))
                if "sync_batch_id" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN sync_batch_id VARCHAR(64);"))
                if "match_strengths_json" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN match_strengths_json TEXT;"))
                if "match_gaps_json" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN match_gaps_json TEXT;"))
                if "match_partials_json" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN match_partials_json TEXT;"))
                if "requisition_id" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN requisition_id VARCHAR(64);"))
                    conn.execute(
                        text("CREATE INDEX IF NOT EXISTS ix_jobs_requisition_id ON jobs (requisition_id);")
                    )
                if "requisition_source" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN requisition_source VARCHAR(32);"))
                if "description_source" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN description_source VARCHAR(32);"))
                    # Application-status mails stored the mail body as the description. Label those
                    # rows so the UI can mark the score as "no JD" instead of comparing it to a
                    # portal-scored posting.
                    conn.execute(
                        text(
                            "UPDATE jobs SET description_source = 'email_snippet' "
                            "WHERE source = 'Gmail Application' AND description_source IS NULL;"
                        )
                    )
                if "score_input_hash" not in col_names:
                    conn.execute(text("ALTER TABLE jobs ADD COLUMN score_input_hash VARCHAR(64);"))
                # Hot query paths (finding 9): URL-keyed dedupe on every ingested posting, an
                # unbounded created_at ORDER BY, and company joins. create_all only builds these
                # for a fresh database, so existing ones are migrated here.
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_jobs_url ON jobs (url);"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_jobs_created_at ON jobs (created_at);"))
                conn.execute(text("CREATE INDEX IF NOT EXISTS ix_jobs_company_id ON jobs (company_id);"))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'jobs': {mig_err}")

    if "pending_email_applications" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("pending_email_applications")}
            with engine.begin() as conn:
                if "message_id" not in col_names:
                    conn.execute(text("ALTER TABLE pending_email_applications ADD COLUMN message_id VARCHAR(255);"))
                if "thread_id" not in col_names:
                    conn.execute(text("ALTER TABLE pending_email_applications ADD COLUMN thread_id VARCHAR(255);"))
                if "requisition_id" not in col_names:
                    conn.execute(text("ALTER TABLE pending_email_applications ADD COLUMN requisition_id VARCHAR(64);"))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'pending_email_applications': {mig_err}")

    if "companies" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("companies")}
            with engine.begin() as conn:
                if "market_position" not in col_names:
                    conn.execute(text("ALTER TABLE companies ADD COLUMN market_position TEXT;"))
                if "talking_points" not in col_names:
                    conn.execute(text("ALTER TABLE companies ADD COLUMN talking_points TEXT;"))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'companies': {mig_err}")

    # Vector-space identity for every table that stores embeddings.
    for vector_table in (
        "jobs",
        "resumes",
        "resume_chunks",
        "application_question_answers",
        "dismissed_job_patterns",
    ):
        if vector_table not in existing_tables:
            continue
        try:
            col_names = {c["name"] for c in inspector.get_columns(vector_table)}
            with engine.begin() as conn:
                if "embedding_model" not in col_names:
                    conn.execute(
                        text(f"ALTER TABLE {vector_table} ADD COLUMN embedding_model VARCHAR(128);")
                    )
                if "embedding_dim" not in col_names:
                    conn.execute(
                        text(f"ALTER TABLE {vector_table} ADD COLUMN embedding_dim INTEGER;")
                    )
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table '{vector_table}': {mig_err}")

    if "user_preferences" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("user_preferences")}
            with engine.begin() as conn:
                if "timezone" not in col_names:
                    conn.execute(text("ALTER TABLE user_preferences ADD COLUMN timezone VARCHAR(64) DEFAULT '';"))
                if "excluded_companies" not in col_names:
                    # DDL cannot take a bound parameter in DEFAULT; escape any quote in the seed
                    # so a future blocklist that contains an apostrophe cannot break the ALTER.
                    seed_literal = DEFAULT_EXCLUDED_COMPANIES.replace("'", "''")
                    conn.execute(text(
                        "ALTER TABLE user_preferences ADD COLUMN excluded_companies TEXT "
                        f"DEFAULT '{seed_literal}';"
                    ))
                # Upgrade rows that still hold the previous seed verbatim. A list the operator has
                # edited no longer equals it, so their own blocklist is never overwritten.
                conn.execute(
                    text(
                        "UPDATE user_preferences SET excluded_companies = :seed "
                        "WHERE lower(trim(excluded_companies)) = 'amazon';"
                    ),
                    {"seed": DEFAULT_EXCLUDED_COMPANIES},
                )
                if "consents_json" not in col_names:
                    conn.execute(text("ALTER TABLE user_preferences ADD COLUMN consents_json TEXT DEFAULT '{}';"))
                if "scoring_config_json" not in col_names:
                    conn.execute(text("ALTER TABLE user_preferences ADD COLUMN scoring_config_json TEXT DEFAULT '{}';"))
                if "skip_topics" not in col_names:
                    conn.execute(text("ALTER TABLE user_preferences ADD COLUMN skip_topics TEXT DEFAULT '';"))
                if "extra_skills_json" not in col_names:
                    conn.execute(text("ALTER TABLE user_preferences ADD COLUMN extra_skills_json TEXT DEFAULT '[]';"))
                if "ui_json" not in col_names:
                    conn.execute(text("ALTER TABLE user_preferences ADD COLUMN ui_json TEXT DEFAULT '{}';"))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'user_preferences': {mig_err}")

    if "processed_emails" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("processed_emails")}
            with engine.begin() as conn:
                if "classifier_version" not in col_names:
                    conn.execute(text(
                        "ALTER TABLE processed_emails ADD COLUMN classifier_version INTEGER DEFAULT 0;"
                    ))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'processed_emails': {mig_err}")

    if "resume_chunks" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("resume_chunks")}
            with engine.begin() as conn:
                if "ordinal" not in col_names:
                    conn.execute(text("ALTER TABLE resume_chunks ADD COLUMN ordinal INTEGER DEFAULT 0;"))
                if "content_hash" not in col_names:
                    conn.execute(text("ALTER TABLE resume_chunks ADD COLUMN content_hash VARCHAR(64);"))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'resume_chunks': {mig_err}")

    if "dismissed_job_patterns" in existing_tables:
        try:
            col_names = {c["name"] for c in inspector.get_columns("dismissed_job_patterns")}
            with engine.begin() as conn:
                if "company_name" not in col_names:
                    conn.execute(text("ALTER TABLE dismissed_job_patterns ADD COLUMN company_name VARCHAR(255);"))
        except Exception as mig_err:
            logger.error(f"Schema auto-migration failed for table 'dismissed_job_patterns': {mig_err}")


def init_db(custom_url: str = None):
    global engine, SessionLocal
    target_url = custom_url or DATABASE_URL
    
    if not custom_url:
        try:
            test_engine = create_engine(
                target_url, pool_pre_ping=True, **_sqlite_connect_args(target_url)
            )
            with test_engine.connect() as conn:
                pass
            engine = test_engine
        except Exception as exc:
            if target_url != SQLITE_URL:
                # An explicitly configured database that cannot be reached must not silently
                # become a different, empty one: every write would land in the wrong file and
                # the operator would read a stale database with no indication.
                logger.error(
                    f"DATABASE_URL is set but unreachable ({exc}); refusing to fall back to "
                    f"{SQLITE_URL}. Fix the URL or unset it to use SQLite."
                )
                raise
            logger.warning(
                f"Default database unreachable ({exc}); falling back to {SQLITE_URL}."
            )
            engine = create_engine(SQLITE_URL, **_sqlite_connect_args(SQLITE_URL))
    else:
        engine = create_engine(target_url, **_sqlite_connect_args(target_url))

    _enable_sqlite_pragmas(engine)

    # Try creating vector extension if PostgreSQL
    if engine.dialect.name == "postgresql":
        try:
            from sqlalchemy import text
            with engine.begin() as conn:
                conn.execute(text("CREATE EXTENSION IF NOT EXISTS vector;"))
        except Exception:
            pass

    Base.metadata.create_all(bind=engine)

    _auto_migrate(engine)

    global SessionLocal
    SessionLocal = sessionmaker(autocommit=False, autoflush=False, bind=engine)

    # Secure file permissions on browser profile directory
    try:
        from backend.config import CHROME_PROFILE_DIR as profile_dir
        if profile_dir.exists():
            import os
            os.chmod(profile_dir, 0o700)
    except Exception:
        pass

    # Encrypt legacy plaintext Q&A answers.
    # NOTE: No candidate-specific application answers are seeded by default. Personal facts
    # such as work authorization, visa sponsorship, current employment, and notice period
    # are private and must be captured from the user (onboarding / profile / Q&A bank);
    # the application must never assert them on the user's behalf.
    try:
        db = SessionLocal()
        try:
            existing_qas = db.query(ApplicationQuestionAnswer).all()
            updated_count = 0
            for qa in existing_qas:
                raw_val = qa._answer_text
                if raw_val:
                    try:
                        cipher.decrypt(raw_val.encode("utf-8"))
                    except Exception:
                        # It's plaintext, encrypt it
                        qa.answer_text = raw_val
                        updated_count += 1
            if updated_count > 0:
                db.commit()
        finally:
            db.close()
    except Exception:
        pass

    return engine

def get_db():
    """FastAPI database session dependency."""
    global SessionLocal
    if SessionLocal is None:
        init_db()
    db = SessionLocal()
    try:
        yield db
    finally:
        db.close()


def prune_operation_logs(db=None, max_rows: int = None, retention_days: int = None) -> int:
    """
    Rotates the operation_logs table so it never grows unbounded:
      1. Deletes rows older than the retention window.
      2. Caps the table to max_rows, deleting the oldest rows beyond the cap.

    Safe to call periodically. It removes only the OLDEST rows (lowest ids) which are already
    reflected in the persisted cumulative token counters, so token stats are not lost.
    Returns the number of pruned rows.

    This function OWNS its transaction: it commits or rolls back whatever session it is given,
    so it must not be handed a session that is mid-transaction. Callers that omit ``db`` get a
    short-lived session that is closed here.
    """
    session = db
    owns_session = session is None
    if owns_session:
        session = SessionLocal()
    max_rows = OPERATION_LOG_MAX_ROWS if max_rows is None else max_rows
    retention_days = OPERATION_LOG_RETENTION_DAYS if retention_days is None else retention_days
    deleted = 0
    try:
        if retention_days and retention_days > 0:
            cutoff = utc_now() - datetime.timedelta(days=retention_days)
            deleted += session.query(OperationLog).filter(
                OperationLog.created_at < cutoff
            ).delete(synchronize_session=False)

        if max_rows and max_rows > 0:
            total = session.query(OperationLog).count()
            if total > max_rows:
                excess = total - max_rows
                old_ids = [
                    row[0] for row in
                    session.query(OperationLog.id)
                      .order_by(OperationLog.created_at.asc())
                      .limit(excess).all()
                ]
                if old_ids:
                    deleted += session.query(OperationLog).filter(
                        OperationLog.id.in_(old_ids)
                    ).delete(synchronize_session=False)

        if deleted:
            session.commit()
            logger.info(
                f"Operation-log rotation pruned {deleted} row(s) "
                f"(max_rows={max_rows}, retention_days={retention_days})."
            )
        else:
            session.rollback()
    except Exception as e:
        try:
            session.rollback()
        except Exception:
            pass
        logger.warning(f"Operation-log rotation failed: {e}")
    finally:
        if owns_session:
            session.close()
    return deleted
