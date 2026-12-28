"""
Fun with Go Academy — Cloud Run Lightweight CPU Scoring Service (FastAPI).

Endpoints:
  GET  /health               -> quick liveness probe (?check_engine=1 runs a 9x9 KataGo check)
  POST /score                -> fast dead-stone + ownership evaluation for 9x9 / 13x13 / 19x19
"""

from __future__ import annotations

from contextlib import asynccontextmanager
from typing import Literal

from fastapi import FastAPI, HTTPException, Query
from fastapi.middleware.cors import CORSMiddleware
from pydantic import BaseModel, Field

from scorer import PersistentKataGoScorer

scorer = PersistentKataGoScorer()


@asynccontextmanager
async def lifespan(_app: FastAPI):
    # Pre-warm KataGo Eigen CPU subprocess at container boot so first /score is fast
    try:
        scorer.ensure_started()
    except Exception:
        pass
    yield
    scorer.shutdown()


app = FastAPI(title="Fun with Go Academy — CPU Go Scorer", lifespan=lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=False,
    allow_methods=["GET", "POST", "OPTIONS"],
    allow_headers=["*"],
)


class MovePayload(BaseModel):
    color: Literal["B", "W"]
    x: int = -1
    y: int = -1
    isPass: bool = False


class ScoreRequest(BaseModel):
    boardSize: Literal[9, 13, 19] = 19
    board: list[list[Literal["B", "W"] | None]]
    toPlay: Literal["B", "W"] = "B"
    ruleset: Literal["chinese", "japanese"] = "chinese"
    komi: float = 7.5
    handicap: int = Field(default=0, ge=0, le=9)
    moves: list[MovePayload] | None = None
    maxVisits: int = Field(default=24, ge=8, le=80)


@app.get("/health")
def health(check_engine: bool = Query(default=False)):
    base = {"ok": True, "service": "katago-score-cpu"}
    if not check_engine:
        return base

    # Run a tiny 9x9 sanity scoring query to prove KataGo Eigen CPU + model work end-to-end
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
            "sampleScoreLead": res["scoreLead"],
        }
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc


@app.post("/score")
def score_board(req: ScoreRequest):
    size = req.boardSize
    if len(req.board) != size or any(len(row) != size for row in req.board):
        raise HTTPException(
            status_code=400,
            detail=f"board must be a {size}x{size} grid",
        )
    try:
        moves_list = (
            [m.model_dump() for m in req.moves] if req.moves is not None else None
        )
        return scorer.score_position(
            board_size=size,
            board=req.board,
            to_play=req.toPlay,
            ruleset=req.ruleset,
            komi=req.komi,
            moves=moves_list,
            handicap=req.handicap,
            max_visits=req.maxVisits,
        )
    except Exception as exc:
        raise HTTPException(status_code=500, detail=str(exc)) from exc
