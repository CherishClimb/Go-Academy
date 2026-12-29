import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardBranchMarker,
  type BoardMoveNumber,
} from './AuthorGoBoard';
import { useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import {
  PUZZLE_LEVELS,
  PUZZLE_STAGES,
  PUZZLE_TOPICS,
} from '../lib/puzzleTags';
import {
  buildDraftFromSolvedCandidates,
  computeAutoFocusBox,
  extractCandidatesFromKataGo,
  parseUnansweredSgfItem,
  type AutoSolvedCandidate,
  type ParsedSgfSolveItem,
} from '../lib/sgfAutoSolve';
import { playStoneClick } from '../lib/stoneSound';
import {
  checkPositionWhatIf,
  isCpuWhatIfConfigured,
  isGpuWhatIfConfigured,
  type LivePositionCheckResult,
} from '../services/positionCheckService';
import { saveBatchToPool, savePuzzleToPool } from '../services/poolService';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type {
  PuzzleLevel,
  PuzzleStage,
  PuzzleTopic,
} from '../types/puzzle';

type SolveStatus = 'pending' | 'solving' | 'solved' | 'saved' | 'error';

interface AutoSolveQueueItem {
  parsed: ParsedSgfSolveItem;
  title: string;
  objective: string;
  levels: PuzzleLevel[];
  stage: PuzzleStage;
  topics: PuzzleTopic[];
  status: SolveStatus;
  errorMsg: string | null;
  kataResult: LivePositionCheckResult | null;
  candidates: AutoSolvedCandidate[];
  savedPoolId: string | null;
}

export function SgfAutoSolveView({
  uid,
  onSavedToPool,
  onSendToAuthor,
}: {
  uid: string;
  onSavedToPool: () => void;
  onSendToAuthor: (draft: AuthorDraftPuzzle) => void;
}) {
  const { locale, t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cpuReady = isCpuWhatIfConfigured();
  const gpuReady = isGpuWhatIfConfigured();
  const [engineMode, setEngineMode] = useState<'cpu' | 'gpu'>(() =>
    cpuReady ? 'cpu' : 'gpu'
  );

  const [items, setItems] = useState<AutoSolveQueueItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [savingBatch, setSavingBatch] = useState(false);
  const [savingSingle, setSavingSingle] = useState(false);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Active item playback state
  const [activeCandIdx, setActiveCandIdx] = useState<number | null>(null);
  const [playStep, setPlayStep] = useState(0);
  const [showFullBoard, setShowFullBoard] = useState(false);
  const [showMoveNums, setShowMoveNums] = useState(true);

  const activeItem = useMemo(
    () => items.find((it) => it.parsed.id === selectedId) ?? items[0] ?? null,
    [items, selectedId]
  );

  useEffect(() => {
    setActiveCandIdx(null);
    setPlayStep(0);
  }, [activeItem?.parsed.id]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const L = useMemo(() => {
    if (locale === 'de') {
      return {
        heading: 'SGF hochladen & Antworten mit KataGo generieren',
        subtitle:
          'Lade eine oder mehrere SGF-Aufgaben ohne Antworten hoch. KataGo berechnet den besten Zug, Gegenvarianten und häufige Fehler – danach kurz prüfen, taggen und direkt in den Aufgabenpool speichern.',
        uploadBtn: 'SGF hochladen (Mehrfachauswahl)',
        pasteBtn: 'SGF einfügen',
        pastePlaceholder: 'SGF-Text hier einfügen, z. B. (;FF[4]GM[1]SZ[9]AB[...]AW[...]PL[B])',
        pasteConfirm: 'Zur Warteschlange hinzufügen',
        cancel: 'Abbrechen',
        cpuLabel: 'CPU schnell (60v · ~1–2s)',
        gpuLabel: 'GPU tief (220v · Tsumego)',
        solveAllBtn: 'Alle offenen lösen',
        stopBtn: 'Stoppen',
        saveAllBtn: 'Alle gelösten in Pool speichern',
        clearBtn: 'Liste leeren',
        queueTitle: 'Warteschlange',
        emptyQueue:
          'Noch keine SGF-Dateien hochgeladen. Klicke oben auf „SGF hochladen“ oder füge SGF-Text ein.',
        statusPending: 'Wartet',
        statusSolving: 'Berechnet…',
        statusSolved: 'Gelöst ✓',
        statusSaved: 'Im Pool ✓',
        statusError: 'Fehler',
        solveOneBtn: 'Antwort mit KataGo berechnen',
        reSolveOneBtn: 'Neu berechnen',
        solvingBtn: 'KataGo rechnet…',
        saveOneBtn: 'In Aufgabenpool speichern',
        sendToAuthorBtn: 'Im Autor-Modus verfeinern',
        flipTurnBtn: 'Zugrecht wechseln',
        fullBoard: 'Ganzes Brett',
        autoCrop: 'Ausschnitt',
        moveNums: 'Zugnr.',
        candidatesHeading: 'KataGo-Antwortvorschläge (Klick = Abspielen)',
        noCandidatesYet:
          'Klicke auf „Antwort mit KataGo berechnen“, um Bestzug, Varianten und Fehler automatisch zu erzeugen.',
        markRight: 'Richtig ✓',
        markWrong: 'Falsch ✕',
        deleteCand: 'Entfernen',
        backToStart: 'Ausgangsstellung',
        titleLabel: 'Aufgabentitel',
        objectiveLabel: 'Aufgabenstellung',
        levelsLabel: 'Stufe (Mehrfachauswahl)',
        stageLabel: 'Phase',
        topicsLabel: 'Themen',
        applyTagsAllBtn: 'Aktuelle Tags auf alle anwenden',
        noEngineWarn:
          'Weder CPU- noch GPU-KataGo-Dienst ist konfiguriert. Bitte VITE_SCORE_API_URL oder VITE_ANALYSIS_API_URL prüfen.',
        hasBranchesNote:
          'Hinweis: Diese SGF enthält bereits Züge; KataGo berechnet neue Antworten ab der Ausgangsstellung.',
        blackToPlay: 'Schwarz am Zug',
        whiteToPlay: 'Weiß am Zug',
      };
    }
    if (locale === 'en') {
      return {
        heading: 'Upload SGF & Auto-Generate Answers with KataGo',
        subtitle:
          'Upload one or multiple unanswered SGF puzzles. KataGo computes the best move, alternative solutions, and common wrong refutations — review, tag, and save straight to the Problem Pool.',
        uploadBtn: 'Upload SGFs (multi-select)',
        pasteBtn: 'Paste SGF',
        pastePlaceholder: 'Paste SGF text here, e.g. (;FF[4]GM[1]SZ[9]AB[...]AW[...]PL[B])',
        pasteConfirm: 'Add to Queue',
        cancel: 'Cancel',
        cpuLabel: 'Fast CPU (60v · ~1–2s)',
        gpuLabel: 'Deep GPU (220v · Tsumego)',
        solveAllBtn: 'Solve All Pending',
        stopBtn: 'Stop',
        saveAllBtn: 'Save All Solved to Pool',
        clearBtn: 'Clear Queue',
        queueTitle: 'Upload Queue',
        emptyQueue:
          'No SGF files uploaded yet. Click "Upload SGFs" above or paste raw SGF text to start.',
        statusPending: 'Pending',
        statusSolving: 'Solving…',
        statusSolved: 'Solved ✓',
        statusSaved: 'Saved ✓',
        statusError: 'Error',
        solveOneBtn: 'Run KataGo Answer',
        reSolveOneBtn: 'Re-run KataGo',
        solvingBtn: 'KataGo solving…',
        saveOneBtn: 'Save to Problem Pool',
        sendToAuthorBtn: 'Refine in Author Mode',
        flipTurnBtn: 'Flip Turn',
        fullBoard: 'Full Board',
        autoCrop: 'Auto Crop',
        moveNums: 'Moves #',
        candidatesHeading: 'KataGo Candidate Answers (click to replay)',
        noCandidatesYet:
          'Click "Run KataGo Answer" to generate the best move, refutation variations, and wrong moves.',
        markRight: 'Correct ✓',
        markWrong: 'Wrong ✕',
        deleteCand: 'Remove',
        backToStart: 'Initial Position',
        titleLabel: 'Puzzle Title',
        objectiveLabel: 'Prompt / Objective',
        levelsLabel: 'Levels (multi-select)',
        stageLabel: 'Stage',
        topicsLabel: 'Topics',
        applyTagsAllBtn: 'Apply tags to all queued items',
        noEngineWarn:
          'Neither CPU nor GPU KataGo endpoint is configured. Check VITE_SCORE_API_URL or VITE_ANALYSIS_API_URL.',
        hasBranchesNote:
          'Note: This SGF already contains moves; KataGo will generate fresh answers from the initial position.',
        blackToPlay: 'Black to play',
        whiteToPlay: 'White to play',
      };
    }
    return {
      heading: '上传 SGF 题目 · KataGo 自动标注答案',
      subtitle:
        '支持单个或批量上传没有答案的 SGF 死活 / 手筋 / 吃子题。一键调用 KataGo 自动跑出正解、变化图与常见错解，审阅打标后直接入「题库池」，也可送进「出题模式」精修。',
      uploadBtn: '上传 SGF 题目（可多选）',
      pasteBtn: '粘贴 SGF 文本',
      pastePlaceholder: '粘贴 SGF 内容，例如 (;FF[4]GM[1]SZ[9]AB[...]AW[...]PL[B])',
      pasteConfirm: '加入待标注列表',
      cancel: '取消',
      cpuLabel: '⚡ 免费 CPU（60v · ~1–2秒/题）',
      gpuLabel: '🔥 深度 GPU（220v · 高精度死活）',
      solveAllBtn: '⚡ 一键批量跑全部答案',
      stopBtn: '停止批量',
      saveAllBtn: '💾 全部已跑完入题库池',
      clearBtn: '清空列表',
      queueTitle: '待标注题目列表',
      emptyQueue:
        '还没有上传 SGF 题目。点击上方「上传 SGF 题目」选择文件，或点击「粘贴 SGF 文本」。',
      statusPending: '待跑答案',
      statusSolving: '计算中…',
      statusSolved: '已生成答案 ✓',
      statusSaved: '已入题库 ✓',
      statusError: '失败',
      solveOneBtn: '⚡ 用 KataGo 跑这一题答案',
      reSolveOneBtn: '🔄 重跑答案',
      solvingBtn: 'KataGo 正在计算…',
      saveOneBtn: '💾 保存到题库池',
      sendToAuthorBtn: '✏️ 送入出题模式精修',
      flipTurnBtn: '切换黑白先手',
      fullBoard: '全盘',
      autoCrop: '局部缩放',
      moveNums: '手数',
      candidatesHeading: 'KataGo 候选答案（点击在棋盘演示变化）',
      noCandidatesYet:
        '点击上方「用 KataGo 跑这一题答案」，自动生成正解 A、可行变化和常见错解反击图。',
      markRight: '✓ 正解',
      markWrong: '✕ 错解',
      deleteCand: '删除',
      backToStart: '回到初始局面',
      titleLabel: '题目标题',
      objectiveLabel: '题干提示',
      levelsLabel: '适用级别（可多选）',
      stageLabel: '阶段',
      topicsLabel: '知识点标签',
      applyTagsAllBtn: '套用当前级别/阶段/知识点到全部题目',
      noEngineWarn:
        '尚未配置 CPU 或 GPU KataGo 服务地址（VITE_SCORE_API_URL / VITE_ANALYSIS_API_URL）。',
      hasBranchesNote:
        '提示：该 SGF 文件原本已有分支或手数，KataGo 将以初始局面重新生成答案。',
      blackToPlay: '黑先',
      whiteToPlay: '白先',
    };
  }, [locale]);

  function createQueueItem(parsed: ParsedSgfSolveItem): AutoSolveQueueItem {
    const turnText =
      parsed.toPlay === 'B' ? L.blackToPlay : L.whiteToPlay;
    return {
      parsed,
      title: parsed.title,
      objective:
        parsed.comment ||
        (locale === 'de'
          ? `${turnText}: Finde den besten Zug.`
          : locale === 'en'
            ? `${turnText}: Find the best move.`
            : `${turnText}：请找出最佳一手。`),
      levels: ['beginner'],
      stage: '中盘',
      topics: ['死活'],
      status: 'pending',
      errorMsg: null,
      kataResult: null,
      candidates: [],
      savedPoolId: null,
    };
  }

  async function handleFilesChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0) return;

    const added: AutoSolveQueueItem[] = [];
    const errors: string[] = [];

    for (const file of files) {
      try {
        const text = await file.text();
        const parsed = parseUnansweredSgfItem(file.name, text);
        added.push(createQueueItem(parsed));
      } catch (err: unknown) {
        errors.push(
          `${file.name}: ${err instanceof Error ? err.message : 'Invalid SGF'}`
        );
      }
    }

    if (added.length > 0) {
      setItems((prev) => [...prev, ...added]);
      setSelectedId((prev) => prev ?? added[0].parsed.id);
    }
    if (errors.length > 0) {
      setFeedback(
        `${added.length > 0 ? `+${added.length} SGF · ` : ''}${errors.slice(0, 3).join(' | ')}`
      );
    } else if (added.length > 0) {
      setFeedback(
        locale === 'zh'
          ? `已载入 ${added.length} 份 SGF 题目，可点击「一键批量跑全部答案」或逐题运行 KataGo。`
          : `Loaded ${added.length} SGF puzzle(s). Ready to run KataGo.`
      );
    }
  }

  function handleAddPastedSgf() {
    const raw = pasteText.trim();
    if (!raw) return;
    try {
      const parsed = parseUnansweredSgfItem(`pasted_${items.length + 1}.sgf`, raw);
      const next = createQueueItem(parsed);
      setItems((prev) => [...prev, next]);
      setSelectedId(parsed.id);
      setPasteText('');
      setShowPasteBox(false);
      setFeedback(null);
    } catch (err: unknown) {
      setFeedback(
        err instanceof Error ? err.message : 'Could not parse SGF text.'
      );
    }
  }

  function updateItem(
    itemId: string,
    updater: (item: AutoSolveQueueItem) => AutoSolveQueueItem
  ) {
    setItems((prev) =>
      prev.map((it) => (it.parsed.id === itemId ? updater(it) : it))
    );
  }

  async function solveSingleItem(
    item: AutoSolveQueueItem,
    signal?: AbortSignal
  ): Promise<boolean> {
    const itemId = item.parsed.id;
    updateItem(itemId, (cur) => ({
      ...cur,
      status: 'solving',
      errorMsg: null,
    }));

    try {
      const res = await checkPositionWhatIf({
        boardSize: item.parsed.boardSize,
        stones: item.parsed.stones,
        toPlay: item.parsed.toPlay,
        ruleset: 'chinese',
        komi: 7.5,
        mode: engineMode,
        maxVisits: engineMode === 'gpu' ? 220 : 60,
        signal,
      });

      const candidates = extractCandidatesFromKataGo(
        item.parsed.boardSize,
        item.parsed.stones,
        item.parsed.toPlay,
        res.bestMoves,
        10
      );

      if (candidates.length === 0) {
        throw new Error(
          locale === 'zh'
            ? 'KataGo 未返回合法候选手，请检查局面是否合法。'
            : 'KataGo returned no legal candidate moves for this position.'
        );
      }

      updateItem(itemId, (cur) => ({
        ...cur,
        status: 'solved',
        errorMsg: null,
        kataResult: res,
        candidates,
      }));
      return true;
    } catch (err: unknown) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        updateItem(itemId, (cur) => ({
          ...cur,
          status: cur.candidates.length > 0 ? 'solved' : 'pending',
        }));
        return false;
      }
      const msg =
        err instanceof Error ? err.message : 'KataGo request failed.';
      updateItem(itemId, (cur) => ({
        ...cur,
        status: 'error',
        errorMsg: msg,
      }));
      return false;
    }
  }

  async function handleRunBatch() {
    const targets = items.filter(
      (it) => it.status === 'pending' || it.status === 'error'
    );
    if (targets.length === 0 || batchRunning) return;

    const controller = new AbortController();
    abortRef.current = controller;
    setBatchRunning(true);
    setBatchProgress({ done: 0, total: targets.length });
    setFeedback(null);

    let okCount = 0;
    for (let i = 0; i < targets.length; i += 1) {
      if (controller.signal.aborted) break;
      const target = targets[i];
      setSelectedId(target.parsed.id);
      const ok = await solveSingleItem(target, controller.signal);
      if (ok) okCount += 1;
      setBatchProgress({ done: i + 1, total: targets.length });
    }

    setBatchRunning(false);
    setBatchProgress(null);
    abortRef.current = null;
    setFeedback(
      locale === 'zh'
        ? `批量标注完成：成功生成 ${okCount} / ${targets.length} 题答案。审阅无误后可点「全部已跑完入题库池」。`
        : `Batch complete: solved ${okCount} / ${targets.length} puzzles.`
    );
  }

  function handleStopBatch() {
    abortRef.current?.abort();
  }

  function buildDraftForItem(item: AutoSolveQueueItem): AuthorDraftPuzzle | null {
    if (!item.kataResult || item.candidates.length === 0) return null;
    return buildDraftFromSolvedCandidates({
      item: item.parsed,
      candidates: item.candidates,
      kataResult: item.kataResult,
      title: item.title,
      objective: item.objective,
      levels: item.levels,
      stage: item.stage,
      topics: item.topics,
      locale,
    });
  }

  async function handleSaveSingle(item: AutoSolveQueueItem) {
    const draft = buildDraftForItem(item);
    if (!draft || !uid) return;
    setSavingSingle(true);
    setFeedback(null);
    try {
      const savedId = await savePuzzleToPool(draft, uid);
      updateItem(item.parsed.id, (cur) => ({
        ...cur,
        status: 'saved',
        savedPoolId: savedId,
      }));
      onSavedToPool();
      setFeedback(
        locale === 'zh'
          ? `已将「${draft.title}」保存到题库池！`
          : `Saved "${draft.title}" to the Problem Pool!`
      );
    } catch (err: unknown) {
      setFeedback(
        err instanceof Error ? err.message : 'Failed to save puzzle to pool.'
      );
    } finally {
      setSavingSingle(false);
    }
  }

  async function handleSaveAllSolved() {
    const solvedItems = items.filter(
      (it) => it.status === 'solved' && it.candidates.length > 0 && it.kataResult
    );
    if (solvedItems.length === 0 || !uid || savingBatch) return;

    const drafts = solvedItems
      .map((it) => buildDraftForItem(it))
      .filter((d): d is AuthorDraftPuzzle => d !== null);
    if (drafts.length === 0) return;

    setSavingBatch(true);
    setFeedback(null);
    try {
      const count = await saveBatchToPool(drafts, uid);
      const savedIds = new Set(solvedItems.map((it) => it.parsed.id));
      setItems((prev) =>
        prev.map((it) =>
          savedIds.has(it.parsed.id) ? { ...it, status: 'saved' } : it
        )
      );
      onSavedToPool();
      setFeedback(
        locale === 'zh'
          ? `已批量将 ${count} 道题目存入「题库池」！`
          : `Saved ${count} puzzle(s) to the Problem Pool!`
      );
    } catch (err: unknown) {
      setFeedback(
        err instanceof Error ? err.message : 'Failed to batch save puzzles.'
      );
    } finally {
      setSavingBatch(false);
    }
  }

  function handleSendToAuthor(item: AutoSolveQueueItem) {
    const draft =
      buildDraftForItem(item) ?? {
        id: `sgfsolve-${item.parsed.id}`,
        title: item.title,
        kind: 'puzzle' as const,
        boardSize: item.parsed.boardSize,
        stones: item.parsed.stones,
        toPlay: item.parsed.toPlay,
        objective: item.objective,
        rightMoves: [],
        wrongMoves: [],
        focusBox: computeAutoFocusBox(item.parsed.boardSize, item.parsed.stones),
        level: item.levels[0] ?? 'beginner',
        levels: item.levels,
        stage: item.stage,
        topic: item.topics,
        aiHighlight: [],
        sourceGame: item.parsed.fileName,
        sourceCategory: 'teacher' as const,
        status: 'draft' as const,
      };
    onSendToAuthor(draft);
  }

  function handleFlipTurn(item: AutoSolveQueueItem) {
    const nextTurn = item.parsed.toPlay === 'B' ? 'W' : 'B';
    updateItem(item.parsed.id, (cur) => ({
      ...cur,
      parsed: { ...cur.parsed, toPlay: nextTurn },
      status: 'pending',
      kataResult: null,
      candidates: [],
      errorMsg: null,
    }));
    setActiveCandIdx(null);
    setPlayStep(0);
  }

  function handleToggleCandidateOutcome(
    itemId: string,
    candIdx: number
  ) {
    updateItem(itemId, (cur) => {
      const next = cur.candidates.map((c, idx) => {
        if (idx !== candIdx) return c;
        const nextOutcome: 'right' | 'wrong' =
          c.outcome === 'right' ? 'wrong' : 'right';
        return {
          ...c,
          outcome: nextOutcome,
          annotation:
            nextOutcome === 'right' ? ('good' as const) : ('bad' as const),
        };
      });
      return {
        ...cur,
        candidates: next,
        status: cur.status === 'saved' ? 'solved' : cur.status,
      };
    });
  }

  function handleRemoveCandidate(itemId: string, candIdx: number) {
    updateItem(itemId, (cur) => ({
      ...cur,
      candidates: cur.candidates.filter((_, idx) => idx !== candIdx),
      status: cur.status === 'saved' ? 'solved' : cur.status,
    }));
    setActiveCandIdx(null);
    setPlayStep(0);
  }

  function handleApplyTagsToAll() {
    if (!activeItem) return;
    const { levels, stage, topics } = activeItem;
    setItems((prev) =>
      prev.map((it) => ({
        ...it,
        levels: [...levels],
        stage,
        topics: [...topics],
      }))
    );
    setFeedback(
      locale === 'zh'
        ? `已将当前级别、阶段与知识点标签同步到全部 ${items.length} 道题目。`
        : `Applied current tags to all ${items.length} queued items.`
    );
  }

  // Board rendering for active item
  const activeCandidate =
    activeItem && activeCandIdx !== null
      ? activeItem.candidates[activeCandIdx] ?? null
      : null;

  const playbackSnapshot = useMemo(() => {
    if (!activeItem) return null;
    if (!activeCandidate || playStep <= 0) {
      return {
        stones: activeItem.parsed.stones,
        lastMove: null as { x: number; y: number } | null,
        moveNumbers: [] as BoardMoveNumber[],
      };
    }
    const movesToPlay = activeCandidate.moves.slice(0, playStep);
    const replayed = replayVariationToStep(
      activeItem.parsed.boardSize,
      activeItem.parsed.stones,
      activeItem.parsed.toPlay,
      movesToPlay.map((m) => ({
        type: 'play' as const,
        x: m.x,
        y: m.y,
        color: m.color,
      })),
      movesToPlay.length
    );
    const moveNumbers: BoardMoveNumber[] = showMoveNums
      ? movesToPlay.map((m, idx) => ({
          x: m.x,
          y: m.y,
          num: idx + 1,
        }))
      : [];
    return {
      stones: replayed.stones,
      lastMove: replayed.lastMove,
      moveNumbers,
    };
  }, [activeItem, activeCandidate, playStep, showMoveNums]);

  const branchMarkers: BoardBranchMarker[] = useMemo(() => {
    if (!activeItem || playStep > 0) return [];
    return activeItem.candidates.map((c, idx) => ({
      x: c.x,
      y: c.y,
      label: String.fromCharCode(65 + idx),
      outcome: c.outcome,
    }));
  }, [activeItem, playStep]);

  const cropBounds = useMemo(() => {
    if (!activeItem || showFullBoard || activeItem.parsed.boardSize <= 9) {
      return undefined;
    }
    const extraPts = activeItem.candidates.flatMap((c) =>
      c.moves.map((m) => ({ x: m.x, y: m.y }))
    );
    const box = computeAutoFocusBox(
      activeItem.parsed.boardSize,
      activeItem.parsed.stones,
      extraPts
    );
    if (!box) return undefined;
    return computeCropBounds(
      activeItem.parsed.boardSize,
      [
        ...activeItem.parsed.stones.map((s) => ({ x: s.x, y: s.y })),
        ...extraPts,
      ],
      2
    );
  }, [activeItem, showFullBoard]);

  const pendingCount = items.filter(
    (it) => it.status === 'pending' || it.status === 'error'
  ).length;
  const solvedUnsavedCount = items.filter(
    (it) => it.status === 'solved' && it.candidates.length > 0
  ).length;

  return (
    <div className="space-y-4">
      {/* Top Toolbar */}
      <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl">
            <h2 className="text-base font-bold text-stone-900">{L.heading}</h2>
            <p className="mt-1 text-xs leading-relaxed text-stone-600">
              {L.subtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            <input
              ref={fileInputRef}
              type="file"
              accept=".sgf,.txt"
              multiple
              onChange={(e) => void handleFilesChange(e)}
              className="hidden"
            />
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-stone-800"
            >
              📂 {L.uploadBtn}
            </button>
            <button
              type="button"
              onClick={() => setShowPasteBox((v) => !v)}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-50"
            >
              📋 {L.pasteBtn}
            </button>
          </div>
        </div>

        {/* Engine Mode + Batch Actions */}
        <div className="mt-4 flex flex-wrap items-center justify-between gap-3 border-t border-stone-100 pt-3">
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              disabled={!cpuReady || batchRunning}
              onClick={() => setEngineMode('cpu')}
              className={`cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-semibold transition disabled:opacity-40 ${
                engineMode === 'cpu'
                  ? 'border-sky-600 bg-sky-50 text-sky-900'
                  : 'border-stone-200 bg-white text-stone-600 hover:bg-stone-50'
              }`}
            >
              {L.cpuLabel}
            </button>
            <button
              type="button"
              disabled={!gpuReady || batchRunning}
              onClick={() => setEngineMode('gpu')}
              className={`cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-semibold transition disabled:opacity-40 ${
                engineMode === 'gpu'
                  ? 'border-amber-600 bg-amber-50 text-amber-900'
                  : 'border-stone-200 bg-white text-stone-600 hover:bg-stone-50'
              }`}
            >
              {L.gpuLabel}
            </button>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {batchRunning ? (
              <button
                type="button"
                onClick={handleStopBatch}
                className="cursor-pointer rounded-lg bg-red-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-red-700"
              >
                ⏹ {L.stopBtn}{' '}
                {batchProgress
                  ? `(${batchProgress.done}/${batchProgress.total})`
                  : ''}
              </button>
            ) : (
              <button
                type="button"
                disabled={pendingCount === 0 || (!cpuReady && !gpuReady)}
                onClick={() => void handleRunBatch()}
                className="cursor-pointer rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 disabled:opacity-40"
              >
                {L.solveAllBtn} ({pendingCount})
              </button>
            )}

            <button
              type="button"
              disabled={solvedUnsavedCount === 0 || savingBatch || batchRunning}
              onClick={() => void handleSaveAllSolved()}
              className="cursor-pointer rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
            >
              {savingBatch
                ? '…'
                : `${L.saveAllBtn} (${solvedUnsavedCount})`}
            </button>

            {items.length > 0 && !batchRunning && (
              <button
                type="button"
                onClick={() => {
                  setItems([]);
                  setSelectedId(null);
                  setFeedback(null);
                }}
                className="cursor-pointer rounded-lg border border-stone-200 px-2.5 py-1.5 text-xs font-medium text-stone-500 hover:bg-stone-50 hover:text-stone-800"
              >
                {L.clearBtn}
              </button>
            )}
          </div>
        </div>

        {!cpuReady && !gpuReady && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
            {L.noEngineWarn}
          </div>
        )}

        {showPasteBox && (
          <div className="mt-3 space-y-2 rounded-xl border border-stone-200 bg-stone-50 p-3">
            <textarea
              rows={4}
              value={pasteText}
              onChange={(e) => setPasteText(e.target.value)}
              placeholder={L.pastePlaceholder}
              className="w-full rounded-lg border border-stone-300 bg-white px-3 py-2 font-mono text-xs text-stone-800 focus:border-stone-500 focus:outline-none"
            />
            <div className="flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setShowPasteBox(false)}
                className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-600 hover:bg-stone-100"
              >
                {L.cancel}
              </button>
              <button
                type="button"
                disabled={!pasteText.trim()}
                onClick={handleAddPastedSgf}
                className="cursor-pointer rounded-lg bg-stone-900 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
              >
                {L.pasteConfirm}
              </button>
            </div>
          </div>
        )}

        {feedback && (
          <div className="mt-3 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-900">
            {feedback}
          </div>
        )}
      </section>

      {/* Main 2-Column Workspace */}
      {items.length === 0 ? (
        <section className="rounded-2xl border border-dashed border-stone-300 bg-white px-6 py-14 text-center">
          <p className="text-sm font-medium text-stone-600">{L.emptyQueue}</p>
        </section>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[290px_minmax(0,1fr)]">
          {/* Left Queue */}
          <aside className="rounded-2xl border border-stone-200 bg-white p-3 shadow-xs">
            <div className="mb-2 flex items-center justify-between px-1">
              <h3 className="text-xs font-bold uppercase tracking-wide text-stone-500">
                {L.queueTitle} ({items.length})
              </h3>
            </div>
            <div className="max-h-[680px] space-y-1.5 overflow-y-auto pr-1">
              {items.map((it, idx) => {
                const isSelected = activeItem?.parsed.id === it.parsed.id;
                const badgeClass =
                  it.status === 'saved'
                    ? 'bg-emerald-100 text-emerald-800'
                    : it.status === 'solved'
                      ? 'bg-sky-100 text-sky-800'
                      : it.status === 'solving'
                        ? 'bg-amber-100 text-amber-800 animate-pulse'
                        : it.status === 'error'
                          ? 'bg-red-100 text-red-800'
                          : 'bg-stone-100 text-stone-600';
                const badgeText =
                  it.status === 'saved'
                    ? L.statusSaved
                    : it.status === 'solved'
                      ? L.statusSolved
                      : it.status === 'solving'
                        ? L.statusSolving
                        : it.status === 'error'
                          ? L.statusError
                          : L.statusPending;

                return (
                  <div
                    key={it.parsed.id}
                    onClick={() => setSelectedId(it.parsed.id)}
                    className={`cursor-pointer rounded-xl border p-2.5 transition ${
                      isSelected
                        ? 'border-stone-900 bg-stone-50 shadow-xs'
                        : 'border-stone-200 bg-white hover:border-stone-300'
                    }`}
                  >
                    <div className="flex items-start justify-between gap-2">
                      <p className="truncate text-xs font-semibold text-stone-900">
                        {idx + 1}. {it.title}
                      </p>
                      <span
                        className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}
                      >
                        {badgeText}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[11px] text-stone-500">
                      <span>
                        {it.parsed.boardSize}×{it.parsed.boardSize} ·{' '}
                        {it.parsed.toPlay === 'B' ? '●' : '○'}{' '}
                        {it.parsed.toPlay === 'B'
                          ? L.blackToPlay
                          : L.whiteToPlay}
                      </span>
                      <button
                        type="button"
                        disabled={batchRunning}
                        onClick={(e) => {
                          e.stopPropagation();
                          setItems((prev) =>
                            prev.filter((x) => x.parsed.id !== it.parsed.id)
                          );
                        }}
                        className="cursor-pointer text-[11px] text-stone-400 hover:text-red-600 disabled:opacity-40"
                        title={L.deleteCand}
                      >
                        ✕
                      </button>
                    </div>
                    {it.errorMsg && (
                      <p className="mt-1 truncate text-[10px] text-red-600">
                        {it.errorMsg}
                      </p>
                    )}
                  </div>
                );
              })}
            </div>
          </aside>

          {/* Right Workspace: Board + KataGo Answers + Tags */}
          {activeItem && (
            <section className="grid gap-4 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs xl:grid-cols-[minmax(320px,460px)_minmax(0,1fr)]">
              {/* Board Column */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-stone-900 px-2.5 py-0.5 text-xs font-bold text-white">
                      {activeItem.parsed.boardSize}×{activeItem.parsed.boardSize}
                    </span>
                    <span className="text-xs font-semibold text-stone-700">
                      {activeItem.parsed.toPlay === 'B'
                        ? `● ${L.blackToPlay}`
                        : `○ ${L.whiteToPlay}`}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      disabled={batchRunning || activeItem.status === 'solving'}
                      onClick={() => handleFlipTurn(activeItem)}
                      className="cursor-pointer rounded-md border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100 disabled:opacity-40"
                    >
                      ⇄ {L.flipTurnBtn}
                    </button>
                    {activeItem.parsed.boardSize > 9 && (
                      <button
                        type="button"
                        onClick={() => setShowFullBoard((v) => !v)}
                        className="cursor-pointer rounded-md border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                      >
                        {showFullBoard ? L.autoCrop : L.fullBoard}
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setShowMoveNums((v) => !v)}
                      className={`cursor-pointer rounded-md border px-2 py-1 text-[11px] font-semibold ${
                        showMoveNums
                          ? 'border-stone-800 bg-stone-800 text-white'
                          : 'border-stone-200 bg-white text-stone-600'
                      }`}
                    >
                      # {L.moveNums}
                    </button>
                  </div>
                </div>

                {activeItem.parsed.hasExistingBranches && (
                  <p className="rounded-lg border border-amber-200 bg-amber-50 px-2.5 py-1.5 text-[11px] text-amber-900">
                    {L.hasBranchesNote}
                  </p>
                )}

                <div className="mx-auto max-w-[440px]">
                  <AuthorGoBoard
                    boardSize={activeItem.parsed.boardSize}
                    stones={playbackSnapshot?.stones ?? activeItem.parsed.stones}
                    cropBounds={cropBounds}
                    branchMarkers={branchMarkers}
                    moveNumbers={playbackSnapshot?.moveNumbers ?? []}
                    lastMove={playbackSnapshot?.lastMove ?? null}
                    interactive={activeItem.candidates.length > 0}
                    onPointAction={(x, y) => {
                      const idx = activeItem.candidates.findIndex(
                        (c) => c.x === x && c.y === y
                      );
                      if (idx >= 0) {
                        playStoneClick();
                        setActiveCandIdx(idx);
                        setPlayStep(1);
                      }
                    }}
                  />
                </div>

                {/* Playback slider when previewing a candidate variation */}
                {activeCandidate && (
                  <div className="space-y-1.5 rounded-xl border border-stone-200 bg-stone-50 p-2.5">
                    <div className="flex items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-stone-800">
                        {String.fromCharCode(65 + (activeCandIdx ?? 0))} ·{' '}
                        {activeCandidate.gtp} ({playStep}/
                        {activeCandidate.moves.length})
                      </span>
                      <button
                        type="button"
                        onClick={() => {
                          setActiveCandIdx(null);
                          setPlayStep(0);
                        }}
                        className="cursor-pointer rounded bg-stone-200 px-2 py-0.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-300"
                      >
                        {L.backToStart}
                      </button>
                    </div>
                    <div className="flex items-center gap-2">
                      <button
                        type="button"
                        disabled={playStep <= 0}
                        onClick={() => setPlayStep((s) => Math.max(0, s - 1))}
                        className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-bold disabled:opacity-40"
                      >
                        ◀
                      </button>
                      <input
                        type="range"
                        min={0}
                        max={activeCandidate.moves.length}
                        value={playStep}
                        onChange={(e) => {
                          playStoneClick();
                          setPlayStep(Number(e.target.value));
                        }}
                        className="flex-1 accent-stone-900"
                      />
                      <button
                        type="button"
                        disabled={playStep >= activeCandidate.moves.length}
                        onClick={() => {
                          playStoneClick();
                          setPlayStep((s) =>
                            Math.min(activeCandidate.moves.length, s + 1)
                          );
                        }}
                        className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-bold disabled:opacity-40"
                      >
                        ▶
                      </button>
                    </div>
                  </div>
                )}

                {/* Primary Solve / Save Buttons */}
                <div className="flex flex-wrap gap-2">
                  <button
                    type="button"
                    disabled={
                      batchRunning ||
                      activeItem.status === 'solving' ||
                      (!cpuReady && !gpuReady)
                    }
                    onClick={() => void solveSingleItem(activeItem)}
                    className="flex-1 cursor-pointer rounded-lg bg-amber-600 px-3 py-2 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-40"
                  >
                    {activeItem.status === 'solving'
                      ? L.solvingBtn
                      : activeItem.candidates.length > 0
                        ? L.reSolveOneBtn
                        : L.solveOneBtn}
                  </button>
                  <button
                    type="button"
                    disabled={
                      activeItem.candidates.length === 0 ||
                      savingSingle ||
                      batchRunning
                    }
                    onClick={() => void handleSaveSingle(activeItem)}
                    className="cursor-pointer rounded-lg bg-emerald-600 px-3.5 py-2 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
                  >
                    {savingSingle ? '…' : L.saveOneBtn}
                  </button>
                  <button
                    type="button"
                    onClick={() => handleSendToAuthor(activeItem)}
                    className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-50"
                  >
                    {L.sendToAuthorBtn}
                  </button>
                </div>
              </div>

              {/* Right Details Column: Candidates + Metadata & Tags */}
              <div className="space-y-4">
                {/* Candidates */}
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold text-stone-800">
                      {L.candidatesHeading}
                    </h3>
                    {activeItem.kataResult && (
                      <span className="text-[11px] font-medium text-stone-500">
                        {activeItem.kataResult.engine.toUpperCase()} ·{' '}
                        {activeItem.kataResult.visits}v ·{' '}
                        {(activeItem.kataResult.elapsedMs / 1000).toFixed(1)}s
                      </span>
                    )}
                  </div>

                  {activeItem.errorMsg && (
                    <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                      {activeItem.errorMsg}
                    </div>
                  )}

                  {activeItem.candidates.length === 0 ? (
                    <p className="rounded-xl border border-dashed border-stone-200 bg-stone-50 px-3 py-5 text-center text-xs text-stone-500">
                      {L.noCandidatesYet}
                    </p>
                  ) : (
                    <div className="space-y-1.5">
                      {activeItem.candidates.map((cand, idx) => {
                        const letter = String.fromCharCode(65 + idx);
                        const isPreviewing = activeCandIdx === idx;
                        const isRight = cand.outcome === 'right';
                        return (
                          <div
                            key={cand.id}
                            onClick={() => {
                              playStoneClick();
                              setActiveCandIdx(idx);
                              setPlayStep(Math.min(1, cand.moves.length));
                            }}
                            className={`flex cursor-pointer flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 transition ${
                              isPreviewing
                                ? 'border-stone-900 bg-stone-50'
                                : isRight
                                  ? 'border-emerald-200 bg-emerald-50/50 hover:bg-emerald-50'
                                  : 'border-rose-200 bg-rose-50/40 hover:bg-rose-50'
                            }`}
                          >
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-2">
                                <span
                                  className={`inline-flex h-5 w-5 items-center justify-center rounded-full text-[11px] font-bold text-white ${
                                    isRight ? 'bg-emerald-600' : 'bg-rose-500'
                                  }`}
                                >
                                  {letter}
                                </span>
                                <span className="font-mono text-xs font-bold text-stone-900">
                                  {cand.gtp}
                                </span>
                                <span className="text-[11px] font-semibold text-stone-700">
                                  {cand.winrate.toFixed(1)}% ·{' '}
                                  {cand.scoreLead >= 0 ? '+' : ''}
                                  {cand.scoreLead.toFixed(1)}
                                </span>
                                {idx > 0 && cand.scoreDrop > 0 && (
                                  <span className="text-[11px] text-rose-700">
                                    (-{cand.scoreDrop.toFixed(1)})
                                  </span>
                                )}
                              </div>
                              <p className="mt-0.5 truncate font-mono text-[10px] text-stone-500">
                                PV: {cand.pv.join(' → ')}
                              </p>
                            </div>

                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleToggleCandidateOutcome(
                                    activeItem.parsed.id,
                                    idx
                                  );
                                }}
                                className={`cursor-pointer rounded-md px-2 py-1 text-[11px] font-bold ${
                                  isRight
                                    ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                                    : 'bg-rose-500 text-white hover:bg-rose-600'
                                }`}
                              >
                                {isRight ? L.markRight : L.markWrong}
                              </button>
                              <button
                                type="button"
                                onClick={(e) => {
                                  e.stopPropagation();
                                  handleRemoveCandidate(
                                    activeItem.parsed.id,
                                    idx
                                  );
                                }}
                                className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-1 text-[11px] text-stone-500 hover:bg-red-50 hover:text-red-600"
                              >
                                ✕
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>

                {/* Metadata & Quick Tagging */}
                <div className="space-y-3 border-t border-stone-100 pt-3">
                  <div className="grid gap-2.5 sm:grid-cols-2">
                    <label className="block space-y-1">
                      <span className="text-[11px] font-bold text-stone-600">
                        {L.titleLabel}
                      </span>
                      <input
                        type="text"
                        value={activeItem.title}
                        onChange={(e) =>
                          updateItem(activeItem.parsed.id, (cur) => ({
                            ...cur,
                            title: e.target.value,
                          }))
                        }
                        className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs text-stone-900"
                      />
                    </label>
                    <label className="block space-y-1">
                      <span className="text-[11px] font-bold text-stone-600">
                        {L.objectiveLabel}
                      </span>
                      <input
                        type="text"
                        value={activeItem.objective}
                        onChange={(e) =>
                          updateItem(activeItem.parsed.id, (cur) => ({
                            ...cur,
                            objective: e.target.value,
                          }))
                        }
                        className="w-full rounded-lg border border-stone-300 px-2.5 py-1.5 text-xs text-stone-900"
                      />
                    </label>
                  </div>

                  {/* Levels */}
                  <div className="space-y-1">
                    <span className="text-[11px] font-bold text-stone-600">
                      {L.levelsLabel}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {PUZZLE_LEVELS.map((lvl) => {
                        const on = activeItem.levels.includes(lvl);
                        return (
                          <button
                            key={lvl}
                            type="button"
                            onClick={() =>
                              updateItem(activeItem.parsed.id, (cur) => {
                                const next = on
                                  ? cur.levels.filter((x) => x !== lvl)
                                  : [...cur.levels, lvl];
                                return {
                                  ...cur,
                                  levels: next.length > 0 ? next : [lvl],
                                };
                              })
                            }
                            className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                              on
                                ? 'border-stone-900 bg-stone-900 text-white'
                                : 'border-stone-200 bg-white text-stone-600 hover:bg-stone-50'
                            }`}
                          >
                            {t.common.puzzleLevels[lvl]}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Stage */}
                  <div className="space-y-1">
                    <span className="text-[11px] font-bold text-stone-600">
                      {L.stageLabel}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {PUZZLE_STAGES.map((st) => {
                        const on = activeItem.stage === st;
                        return (
                          <button
                            key={st}
                            type="button"
                            onClick={() =>
                              updateItem(activeItem.parsed.id, (cur) => ({
                                ...cur,
                                stage: st,
                              }))
                            }
                            className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                              on
                                ? 'border-amber-700 bg-amber-600 text-white'
                                : 'border-stone-200 bg-white text-stone-600 hover:bg-stone-50'
                            }`}
                          >
                            {t.author.tagging.stages[st]}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Topics */}
                  <div className="space-y-1">
                    <span className="text-[11px] font-bold text-stone-600">
                      {L.topicsLabel}
                    </span>
                    <div className="flex flex-wrap gap-1.5">
                      {PUZZLE_TOPICS.map((tp) => {
                        const on = activeItem.topics.includes(tp);
                        return (
                          <button
                            key={tp}
                            type="button"
                            onClick={() =>
                              updateItem(activeItem.parsed.id, (cur) => {
                                const next = on
                                  ? cur.topics.filter((x) => x !== tp)
                                  : [...cur.topics, tp];
                                return {
                                  ...cur,
                                  topics: next.length > 0 ? next : [tp],
                                };
                              })
                            }
                            className={`cursor-pointer rounded-full border px-2.5 py-0.5 text-[11px] font-semibold ${
                              on
                                ? 'border-emerald-700 bg-emerald-600 text-white'
                                : 'border-stone-200 bg-white text-stone-600 hover:bg-stone-50'
                            }`}
                          >
                            {t.author.tagging.topics[tp]}
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {items.length > 1 && (
                    <button
                      type="button"
                      onClick={handleApplyTagsToAll}
                      className="cursor-pointer rounded-lg border border-stone-300 bg-stone-50 px-3 py-1.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                    >
                      🏷️ {L.applyTagsAllBtn}
                    </button>
                  )}
                </div>
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
