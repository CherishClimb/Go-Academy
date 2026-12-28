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
import firebase_admin
from firebase_admin import auth as fb_auth, firestore
from pydantic import BaseModel, Field

from analyzer import KataGoGpuEngine, analyze_sgf_game

# Initialize Firebase Admin using Cloud Run's default project service account
if not firebase_admin._apps:
    firebase_admin.initialize_app()

db = firestore.client()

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


def verify_staff_caller(authorization: str | None) -> str:
    """Verifies Firebase ID Token AND checks Firestore users/{uid} is an active teacher/admin."""
    if not authorization or not authorization.lower().startswith("bearer "):
        raise HTTPException(status_code=401, detail="Missing Firebase ID token.")
    token = authorization.split(" ", 1)[1].strip()
    try:
        decoded = fb_auth.verify_id_token(token)
    except Exception as exc:
        raise HTTPException(status_code=401, detail=f"Invalid auth token: {exc}") from exc

    uid = str(decoded.get("uid") or "")
    if not uid:
        raise HTTPException(status_code=401, detail="Missing uid in token.")

    user_snap = db.collection("users").document(uid).get()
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
    doc_ref = db.collection("gameAnalyses").document(payload.analysisId)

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
        doc_ref.set(
            {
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
            },
            merge=True,
        )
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
