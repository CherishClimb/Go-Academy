"""FastAPI entrypoint for Fun with Go Academy — Cloud Run NVIDIA L4 GPU 1-Click Auto-Review."""

from __future__ import annotations

import os
import subprocess
import sys
import traceback
from pathlib import Path
from typing import Literal

from fastapi import FastAPI, Header, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from analyzer import KataGoGpuEngine, analyze_sgf_game

# Initialize Firebase Admin lazily so uvicorn binds PORT=8080 immediately
_db = None


def _ensure_firebase():
    import firebase_admin

    if not firebase_admin._apps:
        firebase_admin.initialize_app()


def get_db():
    global _db
    _ensure_firebase()
    if _db is None:
        from firebase_admin import firestore

        _db = firestore.client()
    return _db

KATAGO_BIN = Path(os.environ.get("KATAGO_BIN", "/app/katago"))
KATAGO_MODEL = Path(os.environ.get("KATAGO_MODEL", "/app/model.bin.gz"))
KATAGO_CONFIG = Path(os.environ.get("KATAGO_CONFIG", "/app/analysis.cfg"))

engine = KataGoGpuEngine(KATAGO_BIN, KATAGO_MODEL, KATAGO_CONFIG)

ALLOWED_ORIGINS = [
    "https://fun-with-go-academy.web.app",
    "https://fun-with-go-academy.firebaseapp.com",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
]

app = FastAPI(title="Fun with Go Academy — KataGo GPU Reviewer")

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


class AnalyzeRequest(BaseModel):
    analysisId: str = Field(..., min_length=1, max_length=200)
    classId: str = Field(default="", max_length=120)
    sgf: str = Field(..., min_length=5, max_length=750_000)
    category: Literal["student", "pro", "teacher"] = "student"
    maxMoments: int = Field(default=5, ge=1, le=8)


class StoneItem(BaseModel):
    x: int = Field(..., ge=0, le=18)
    y: int = Field(..., ge=0, le=18)
    color: Literal["B", "W"]


class MoveItem(BaseModel):
    color: Literal["B", "W"]
    x: int = Field(default=-1, ge=-1, le=18)
    y: int = Field(default=-1, ge=-1, le=18)
    isPass: bool = False


class FocusBoxItem(BaseModel):
    minX: int = Field(..., ge=0, le=18)
    maxX: int = Field(..., ge=0, le=18)
    minY: int = Field(..., ge=0, le=18)
    maxY: int = Field(..., ge=0, le=18)


class PositionCheckRequest(BaseModel):
    boardSize: Literal[9, 13, 19] = 19
    stones: list[StoneItem] = Field(default_factory=list, max_length=361)
    toPlay: Literal["B", "W"] = "B"
    ruleset: Literal["chinese", "japanese"] = "chinese"
    komi: float = Field(default=7.5, ge=-50.0, le=50.0)
    handicap: int = Field(default=0, ge=0, le=9)
    moves: list[MoveItem] | None = None
    maxVisits: int = Field(default=180, ge=24, le=5000)
    focusBox: FocusBoxItem | None = None
    localDepth: int = Field(default=12, ge=1, le=30)
    expandTree: bool = False
    wrongRefutationCount: int = Field(default=3, ge=0, le=5)
    useTsumegoFrame: bool = False
    wallColor: Literal["auto", "B", "W"] = "auto"
    useDynamicKomi: bool = False
    includeKoThreat: bool = False
    koThreatSide: Literal["opp", "self"] = "opp"
    extraVerifyMoves: list[str] = Field(default_factory=list, max_length=4)


def verify_staff_caller(authorization: str | None) -> str:
    """Verifies Firebase ID Token AND checks Firestore users/{uid} is an active teacher/admin."""
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Missing Firebase ID token.")
    token = authorization.split(" ", 1)[1].strip()
    _ensure_firebase()
    from firebase_admin import auth as fb_auth

    try:
        decoded = fb_auth.verify_id_token(token)
    except Exception as exc:
        raise HTTPException(status_code=401, detail=f"Invalid auth token: {exc}") from exc

    uid = str(decoded.get("uid") or "")
    if not uid:
        raise HTTPException(status_code=401, detail="Missing uid in token.")

    user_snap = get_db().collection("users").document(uid).get()
    if not user_snap.exists:
        raise HTTPException(status_code=403, detail="Academy profile not found.")
    profile = user_snap.to_dict() or {}
    if profile.get("status") != "active" or profile.get("role") not in ("teacher", "admin"):
        raise HTTPException(
            status_code=403, detail="Only active teachers or admins can trigger auto-review."
        )
    return uid


@app.get("/health")
def health(check_engine: bool = False) -> dict[str, object]:
    info: dict[str, object] = {
        "ok": True,
        "engine": "katago-l4",
        "binaryExists": KATAGO_BIN.exists(),
        "modelExists": KATAGO_MODEL.exists(),
    }
    if check_engine:
        try:
            ver = subprocess.run(
                [str(KATAGO_BIN), "version"],
                capture_output=True,
                text=True,
                timeout=15,
                check=False,
            )
            info["katagoExitCode"] = ver.returncode
            info["katagoVersion"] = (ver.stdout or ver.stderr).strip()[:300]
        except Exception as exc:
            info["katagoError"] = str(exc)[:300]
        try:
            gpu = subprocess.run(
                ["nvidia-smi", "--query-gpu=name,memory.total", "--format=csv,noheader"],
                capture_output=True,
                text=True,
                timeout=10,
                check=False,
            )
            info["gpu"] = (gpu.stdout or gpu.stderr).strip()[:200]
        except Exception as exc:
            info["gpuError"] = str(exc)[:200]
    return info


@app.post("/analyze")
def analyze_endpoint(
    payload: AnalyzeRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, object]:
    actor_uid = verify_staff_caller(authorization)
    from firebase_admin import firestore

    doc_ref = get_db().collection("gameAnalyses").document(payload.analysisId)

    # Preserve existing hiddenMoveNumbers if the teacher edited this game previously
    existing_snap = doc_ref.get()
    existing_data = existing_snap.to_dict() if existing_snap.exists else {}
    existing_hidden = (
        existing_data.get("hiddenMoveNumbers", [])
        if isinstance(existing_data, dict)
        else []
    )

    # Mark status = running so UI shows progress cleanly
    doc_ref.set(
        {
            "gameId": payload.analysisId,
            "classId": payload.classId,
            "status": "running",
            "errorMessage": None,
            "updatedBy": actor_uid,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        },
        merge=True,
    )

    try:
        analysis_out = analyze_sgf_game(
            engine,
            analysis_id=payload.analysisId,
            sgf_text=payload.sgf,
            category=payload.category,
            max_moments=payload.maxMoments,
            fast_visits=40,
            deep_visits=400,
        )
        moments = analysis_out["moments"]
        update_doc: dict[str, object] = {
            "gameId": payload.analysisId,
            "classId": payload.classId,
            "moments": moments,
            "blackWinrates": analysis_out["blackWinrates"],
            "blackScoreLeads": analysis_out["blackScoreLeads"],
            "hiddenMoveNumbers": existing_hidden,
            "status": "ready",
            "errorMessage": None,
            "updatedBy": actor_uid,
            "updatedAt": firestore.SERVER_TIMESTAMP,
        }
        if analysis_out.get("gameStats"):
            update_doc["gameStats"] = analysis_out["gameStats"]
        else:
            update_doc["gameStats"] = firestore.DELETE_FIELD
        if analysis_out.get("moveBestPvs"):
            update_doc["moveBestPvs"] = analysis_out["moveBestPvs"]
        else:
            update_doc["moveBestPvs"] = firestore.DELETE_FIELD

        doc_ref.set(update_doc, merge=True)
        return {
            "ok": True,
            "analysisId": payload.analysisId,
            "momentsCount": len(moments),
        }
    except Exception as exc:
        print(
            f"[analyze-error] id={payload.analysisId} err={exc}\n{traceback.format_exc()}",
            file=sys.stderr,
            flush=True,
        )
        doc_ref.set(
            {
                "status": "error",
                "errorMessage": str(exc)[:400],
                "updatedBy": actor_uid,
                "updatedAt": firestore.SERVER_TIMESTAMP,
            },
            merge=True,
        )
        raise HTTPException(status_code=500, detail=f"KataGo analysis failed: {exc}") from exc


@app.post("/analyze_position")
def analyze_position_endpoint(
    payload: PositionCheckRequest,
    authorization: str | None = Header(default=None),
) -> dict[str, object]:
    """Stateless single-position deep check on L4 GPU (0 Firestore writes) for What-If study."""
    verify_staff_caller(authorization)
    size = payload.boardSize
    for s in payload.stones:
        if s.x >= size or s.y >= size:
            raise HTTPException(status_code=400, detail="Stone coordinates out of bounds.")
    if payload.moves:
        if len(payload.moves) > 800:
            raise HTTPException(status_code=400, detail="Too many moves (max 800).")
        for m in payload.moves:
            if not m.isPass and (m.x < 0 or m.y < 0 or m.x >= size or m.y >= size):
                raise HTTPException(status_code=400, detail="Move coordinates out of bounds.")
    try:
        return engine.analyze_single_position(
            board_size=size,
            stones=[s.model_dump() for s in payload.stones],
            to_play=payload.toPlay,
            ruleset=payload.ruleset,
            komi=payload.komi,
            moves=[m.model_dump() for m in payload.moves] if payload.moves is not None else None,
            handicap=payload.handicap,
            max_visits=payload.maxVisits,
            focus_box=payload.focusBox.model_dump() if payload.focusBox is not None else None,
            local_depth=payload.localDepth,
            expand_tree=payload.expandTree,
            wrong_refutation_count=payload.wrongRefutationCount,
            use_tsumego_frame=payload.useTsumegoFrame,
            wall_color=payload.wallColor,
            use_dynamic_komi=payload.useDynamicKomi,
            include_ko_threat=payload.includeKoThreat,
            ko_threat_side=payload.koThreatSide,
            extra_verify_moves=payload.extraVerifyMoves,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=f"Position check failed: {exc}") from exc
