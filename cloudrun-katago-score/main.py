"""
Fun with Go Academy — Cloud Run Lightweight CPU Scoring & Fast What-If Service (FastAPI).

Security & Cost Discipline:
  - Strict CORS allowlist (Academy origins only).
  - POST /score            -> requires active Firebase Academy member (returns deadStones + ownership only; no winrate/scoreLead leaked to students).
  - POST /analyze_position -> requires active teacher or admin (blocks student live-game cheating & anonymous free-tier abuse).
  - GET  /health           -> lightweight liveness probe (does NOT spawn KataGo on anonymous pings).
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Any, Literal

from fastapi import FastAPI, Header, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from scorer import PersistentKataGoScorer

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


scorer = PersistentKataGoScorer()

ALLOWED_ORIGINS = [
    "https://fun-with-go-academy.web.app",
    "https://fun-with-go-academy.firebaseapp.com",
    "http://localhost:5173",
    "http://127.0.0.1:5173",
]


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Lazy-start KataGo on first authenticated request so anonymous /health probes cost zero CPU
    yield
    scorer.shutdown()


app = FastAPI(title="Fun with Go Academy — CPU Go Scorer", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=ALLOWED_ORIGINS,
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["Authorization", "Content-Type"],
)


def verify_academy_caller(
    authorization: str | None, *, require_staff: bool = False
) -> tuple[str, str]:
    """Verifies Firebase ID token and active Academy user status/role."""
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

    snap = get_db().collection("users").document(uid).get()
    if not snap.exists:
        raise HTTPException(status_code=403, detail="Academy profile not found.")
    profile = snap.to_dict() or {}
    role = str(profile.get("role") or "")
    if profile.get("status") != "active":
        raise HTTPException(status_code=403, detail="Inactive account.")
    if require_staff and role not in ("teacher", "admin"):
        raise HTTPException(
            status_code=403, detail="Only active teachers or admins can use position analysis."
        )
    return uid, role


class MovePayload(BaseModel):
    color: Literal["B", "W"]
    x: int = Field(default=-1, ge=-1, le=18)
    y: int = Field(default=-1, ge=-1, le=18)
    isPass: bool = False


class ScoreRequest(BaseModel):
    boardSize: Literal[9, 13, 19] = 19
    board: list[list[Literal["B", "W"] | None]]
    toPlay: Literal["B", "W"] = "B"
    ruleset: Literal["chinese", "japanese"] = "chinese"
    komi: float = Field(default=7.5, ge=-50.0, le=50.0)
    handicap: int = Field(default=0, ge=0, le=9)
    moves: list[MovePayload] | None = None
    maxVisits: int = Field(default=24, ge=8, le=80)
    forEndGameJudgment: bool = False


class StonePayload(BaseModel):
    x: int = Field(..., ge=0, le=18)
    y: int = Field(..., ge=0, le=18)
    color: Literal["B", "W"]


class FocusBoxPayload(BaseModel):
    minX: int = Field(..., ge=0, le=18)
    maxX: int = Field(..., ge=0, le=18)
    minY: int = Field(..., ge=0, le=18)
    maxY: int = Field(..., ge=0, le=18)


class PositionCheckRequest(BaseModel):
    boardSize: Literal[9, 13, 19] = 19
    stones: list[StonePayload] = Field(default_factory=list, max_length=361)
    toPlay: Literal["B", "W"] = "B"
    ruleset: Literal["chinese", "japanese"] = "chinese"
    komi: float = Field(default=7.5, ge=-50.0, le=50.0)
    handicap: int = Field(default=0, ge=0, le=9)
    moves: list[MovePayload] | None = None
    maxVisits: int = Field(default=36, ge=12, le=120)
    focusBox: FocusBoxPayload | None = None
    localDepth: int = Field(default=12, ge=1, le=30)
    expandTree: bool = False
    wrongRefutationCount: int = Field(default=3, ge=0, le=5)
    useTsumegoFrame: bool = False
    wallColor: Literal["auto", "B", "W"] = "auto"
    useDynamicKomi: bool = False
    includeKoThreat: bool = False
    koThreatSide: Literal["opp", "self"] = "opp"
    extraVerifyMoves: list[str] = Field(default_factory=list, max_length=4)


def _validate_coords(
    board_size: int,
    stones: list[StonePayload] | None,
    moves: list[MovePayload] | None,
) -> None:
    if stones:
        for s in stones:
            if s.x >= board_size or s.y >= board_size:
                raise HTTPException(
                    status_code=400, detail=f"Stone ({s.x},{s.y}) out of {board_size}x{board_size} bounds."
                )
    if moves:
        if len(moves) > 800:
            raise HTTPException(status_code=400, detail="Too many moves (max 800).")
        for m in moves:
            if not m.isPass and (m.x < 0 or m.y < 0 or m.x >= board_size or m.y >= board_size):
                raise HTTPException(
                    status_code=400, detail=f"Move ({m.x},{m.y}) out of {board_size}x{board_size} bounds."
                )


@app.get("/health")
def health(
    check_engine: bool = Query(default=False),
    authorization: str | None = Header(default=None),
):
    base = {"ok": True, "service": "katago-score-cpu"}
    if not check_engine:
        return base

    # Require authenticated staff token before invoking KataGo on diagnostic health probe
    verify_academy_caller(authorization, require_staff=True)

    board_9: list[list[str | None]] = [[None] * 9 for _ in range(9)]
    for y in range(9):
        board_9[y][4] = "B"
        board_9[y][5] = "W"
    try:
        res = scorer.score_position(
            board_size=9,
            board=board_9,
            to_play="B",
            ruleset="chinese",
            komi=7.5,
            max_visits=8,
        )
        return {
            **base,
            "engineOk": True,
            "model": res["model"],
            "sampleElapsedMs": res["elapsedMs"],
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/score")
def score_board(
    req: ScoreRequest,
    authorization: str | None = Header(default=None),
):
    """Authenticated dead-stone & ownership scoring for active Academy players/teachers."""
    verify_academy_caller(authorization, require_staff=False)
    size = req.boardSize
    if len(req.board) != size or any(len(row) != size for row in req.board):
        raise HTTPException(
            status_code=400,
            detail=f"board must be a {size}x{size} grid",
        )
    _validate_coords(size, None, req.moves)
    try:
        moves_list = (
            [m.model_dump() for m in req.moves] if req.moves is not None else None
        )
        res = scorer.score_position(
            board_size=size,
            board=req.board,
            to_play=req.toPlay,
            ruleset=req.ruleset,
            komi=req.komi,
            moves=moves_list,
            handicap=req.handicap,
            max_visits=req.maxVisits,
        )
        # Never expose winrate on student-accessible /score endpoint;
        # return rule-aware scoreLead only when explicitly judging an agreed game ending.
        payload: dict[str, Any] = {
            "deadStones": res["deadStones"],
            "ownership": res["ownership"],
            "visits": res["visits"],
            "elapsedMs": res["elapsedMs"],
        }
        if req.forEndGameJudgment:
            payload["scoreLead"] = res["scoreLead"]
        return payload
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/analyze_position")
def analyze_position_cpu(
    req: PositionCheckRequest,
    authorization: str | None = Header(default=None),
):
    """Staff-only (~1-2s, free-tier CPU) stateless single-position What-If check (0 Firestore writes)."""
    verify_academy_caller(authorization, require_staff=True)
    _validate_coords(req.boardSize, req.stones, req.moves)
    try:
        moves_list = (
            [m.model_dump() for m in req.moves] if req.moves is not None else None
        )
        return scorer.analyze_position(
            board_size=req.boardSize,
            stones=[s.model_dump() for s in req.stones],
            to_play=req.toPlay,
            ruleset=req.ruleset,
            komi=req.komi,
            moves=moves_list,
            handicap=req.handicap,
            max_visits=req.maxVisits,
            focus_box=req.focusBox.model_dump() if req.focusBox is not None else None,
            local_depth=req.localDepth,
            expand_tree=req.expandTree,
            wrong_refutation_count=req.wrongRefutationCount,
            use_tsumego_frame=req.useTsumegoFrame,
            wall_color=req.wallColor,
            use_dynamic_komi=req.useDynamicKomi,
            include_ko_threat=req.includeKoThreat,
            ko_threat_side=req.koThreatSide,
            extra_verify_moves=req.extraVerifyMoves,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
