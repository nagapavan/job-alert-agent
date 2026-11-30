"""RAG-lite resume chunking, indexing, and evidence retrieval.

Chunks are embedded once per resume (skills block + each role + each project) and used to
ground requirement assessment. Scoring itself never depends on embeddings.
"""
from __future__ import annotations

import hashlib
import json
import re
from typing import Any, Dict, List, Optional, Sequence

# The ONNX embedder truncates at 256 tokens; a chunk kept near 1,000 characters stays inside that
# window, so a verbose role is split instead of silently losing its tail.
CHUNK_MAX_CHARS = 1000

_SENTENCE_RE = re.compile(r"(?<=[.!?])\s+")


def _content_hash(text: str) -> str:
    return hashlib.sha256((text or "").encode("utf-8")).hexdigest()


def _entry_detail(entry: Dict[str, Any]) -> str:
    """Free-text body of a role/project entry.

    The heuristic parser writes ``details`` and the AI parser allows ``bullets``; older
    payloads carried ``description``/``summary``. Read all four so a role chunk is never a
    header line only.
    """
    parts: List[str] = []
    details = entry.get("details")
    if details:
        parts.append(str(details).strip())
    bullets = entry.get("bullets")
    if bullets:
        if isinstance(bullets, (list, tuple)):
            parts.extend(str(b).strip() for b in bullets if str(b).strip())
        else:
            parts.append(str(bullets).strip())
    if not parts:
        for key in ("description", "summary"):
            value = entry.get(key)
            if value:
                parts.append(str(value).strip())
                break
    return " • ".join(p for p in parts if p)


def _pack(header: str, detail: str, limit: int = CHUNK_MAX_CHARS) -> List[str]:
    """Header + body packed into chunks no longer than ``limit`` characters.

    Splits at sentence boundaries where possible and at word boundaries for a single over-long
    sentence, so nothing is dropped before the embedder truncates it.
    """
    prefix = f"{header}\n" if header else ""
    body_limit = max(200, limit - len(prefix))
    if len(detail) <= body_limit:
        return [f"{prefix}{detail}".strip()]

    parts: List[str] = []
    current = ""
    for unit in (u.strip() for u in _SENTENCE_RE.split(detail) if u.strip()):
        while len(unit) > body_limit:
            cut = unit.rfind(" ", 0, body_limit)
            cut = cut if cut > 0 else body_limit
            piece, unit = unit[:cut].strip(), unit[cut:].strip()
            if current:
                parts.append(current)
                current = ""
            parts.append(piece)
        candidate = f"{current} {unit}".strip() if current else unit
        if len(candidate) > body_limit:
            parts.append(current)
            current = unit
        else:
            current = candidate
    if current:
        parts.append(current)
    return [f"{prefix}{part}".strip() for part in parts if part]


def chunk_resume(parsed_json: Optional[Dict[str, Any]]) -> List[Dict[str, str]]:
    """Split a parsed resume into embeddable chunks (skills, each role, each project)."""
    parsed = parsed_json or {}
    chunks: List[Dict[str, str]] = []

    skills = [str(s).strip() for s in (parsed.get("skills") or []) if str(s).strip()]
    if skills:
        for text in _pack("", "Skills: " + ", ".join(skills)):
            chunks.append({"section": "skills", "text": text})

    for exp in parsed.get("experience") or []:
        header = " | ".join(
            str(exp.get(key)).strip()
            for key in ("title", "company", "dates")
            if exp.get(key)
        )
        for text in _pack(header, _entry_detail(exp)):
            if text:
                chunks.append({"section": "role", "text": text})

    for project in parsed.get("projects") or []:
        name = str(project.get("name") or project.get("title") or "").strip()
        for text in _pack(name, _entry_detail(project)):
            if text:
                chunks.append({"section": "project", "text": text})

    return chunks


def _load_parsed(resume) -> Dict[str, Any]:
    from backend.config import decrypt_data

    if not getattr(resume, "parsed_json_encrypted", None):
        return {}
    try:
        return json.loads(decrypt_data(resume.parsed_json_encrypted))
    except Exception:
        return {}


def index_resume_chunks(db, resume) -> int:
    """(Re)index a resume's chunks, preserving ids and embeddings for unchanged text.

    A row is matched first by content hash, so inserting a role does not rewrite every later
    chunk. Leftover rows are matched positionally (an edited role keeps its id) and re-embedded;
    rows with no counterpart are deleted.
    """
    from backend.ai_helper import generate_embeddings
    from backend.database import ResumeChunk

    chunks = chunk_resume(_load_parsed(resume))
    existing = (
        db.query(ResumeChunk)
        .filter(ResumeChunk.resume_id == resume.id)
        .order_by(ResumeChunk.ordinal, ResumeChunk.id)
        .all()
    )
    # Legacy rows predate content_hash: hash their stored text so the first re-index after the
    # migration still recognises them as unchanged.
    by_hash: Dict[str, List[ResumeChunk]] = {}
    for row in existing:
        row.content_hash = row.content_hash or _content_hash(row.text)
        by_hash.setdefault(row.content_hash, []).append(row)

    plan = []
    for ordinal, chunk in enumerate(chunks):
        digest = _content_hash(chunk["text"])
        bucket = by_hash.get(digest) or []
        row = bucket.pop(0) if bucket else None
        plan.append((ordinal, chunk, digest, row))

    used_ids = {row.id for _, _, _, row in plan if row is not None}
    unmatched = [row for row in existing if row.id not in used_ids]
    written = 0
    for ordinal, chunk, digest, row in plan:
        if row is None and unmatched:
            row = unmatched.pop(0)
        if row is None:
            db.add(
                ResumeChunk(
                    resume_id=resume.id,
                    section=chunk["section"],
                    text=chunk["text"],
                    ordinal=ordinal,
                    content_hash=digest,
                    embedding=generate_embeddings(chunk["text"]),
                )
            )
            written += 1
            continue
        changed = row.content_hash != digest or row.text != chunk["text"]
        row.section = chunk["section"]
        row.text = chunk["text"]
        row.ordinal = ordinal
        row.content_hash = digest
        if changed or row.embedding is None:
            row.embedding = generate_embeddings(chunk["text"])
            written += 1

    for row in unmatched:
        db.delete(row)
    db.commit()
    return len(chunks)


def top_evidence(
    db,
    resume_id: int,
    query: str,
    k: int = 3,
    sections: Optional[Sequence[str]] = None,
) -> List[Dict[str, Any]]:
    """Resume chunks most similar to ``query``, as ``{section, text, score}`` records.

    ``sections`` restricts retrieval (requirement assessment wants roles/projects, not the flat
    skills block, which otherwise reads as evidence for any requirement).
    """
    from backend.embeddings import cosine_similarity as compute_cosine_similarity
    from backend.database import ResumeChunk

    if not (query or "").strip():
        return []
    q = db.query(ResumeChunk).filter(ResumeChunk.resume_id == resume_id)
    if sections:
        q = q.filter(ResumeChunk.section.in_(tuple(sections)))
    chunks = q.all()
    if not chunks:
        return []

    from backend.ai_helper import generate_embeddings

    q_vec = generate_embeddings(query)
    scored = [
        {
            "section": chunk.section or "other",
            "text": chunk.text,
            "score": float(compute_cosine_similarity(q_vec, chunk.embedding)),
        }
        for chunk in chunks
        if chunk.embedding
    ]
    scored.sort(key=lambda item: item["score"], reverse=True)
    return scored[:k]
