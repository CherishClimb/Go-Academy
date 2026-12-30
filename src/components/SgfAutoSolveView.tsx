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
  buildCollectionExport,
  buildFunWithTsumegoExport,
  buildSolvedCollectionSgf,
  compareOriginalWithKataGo,
  compareSgfFileNames,
  computeAutoFocusBox,
  estimateKataGoDifficulty,
  extractCandidatesFromKataGo,
  extractVolumeKey,
  parseCollectionExportJson,
  parseSgfCollectionText,
  slugifyCollectionId,
  suggestLevelsForVolumes,
  type AutoSolvedCandidate,
  type CollectionLicenseScope,
  type EstimatedDifficultyResult,
  type ParsedSgfSolveItem,
} from '../lib/sgfAutoSolve';
import { playStoneClick } from '../lib/stoneSound';
import {
  checkPositionWhatIf,
  isCpuWhatIfConfigured,
  isGpuWhatIfConfigured,
  type LivePositionCheckResult,
} from '../services/positionCheckService';
import type {
  FocusBox,
  PuzzleLevel,
  PuzzleStage,
  PuzzleTopic,
} from '../types/puzzle';

type SolveStatus = 'pending' | 'solving' | 'solved' | 'error';

interface AutoSolveQueueItem {
  parsed: ParsedSgfSolveItem;
  title: string;
  objective: string;
  levels: PuzzleLevel[];
  stage: PuzzleStage;
  topics: PuzzleTopic[];
  /** Optional admin-drawn local focus box override; when null, auto-computed around stones. */
  customFocusBox: FocusBox | null;
  /** KataGo auto-estimated difficulty level & reasoning (0 extra compute). */
  estimatedDifficulty?: EstimatedDifficultyResult | null;
  status: SolveStatus;
  errorMsg: string | null;
  kataResult: LivePositionCheckResult | null;
  candidates: AutoSolvedCandidate[];
}

const CHECKPOINT_STORAGE_KEY = 'fwga_autosolve_checkpoint_v1';

function downloadTextFile(text: string, fileName: string, mime: string) {
  const blob = new Blob([text], { type: mime });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = fileName;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
  return blob.size;
}

function downloadJsonFile(data: unknown, fileName: string, compact = false) {
  const text = compact ? JSON.stringify(data) : JSON.stringify(data, null, 2);
  return downloadTextFile(text, fileName, 'application/json;charset=utf-8');
}

export function SgfAutoSolveView() {
  const { locale, t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const jsonResumeInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);

  const cpuReady = isCpuWhatIfConfigured();
  const gpuReady = isGpuWhatIfConfigured();
  // Classical books (官子谱, 玄玄棋经) benefit from GPU deep reading when available
  const [engineMode, setEngineMode] = useState<'cpu' | 'gpu'>(() =>
    gpuReady ? 'gpu' : 'cpu'
  );
  const [gpuVisits, setGpuVisits] = useState<220 | 450>(220);
  // Lock KataGo strictly inside the local tsumego box (prevents tenuki to empty corners on 19x19!)
  const [lockLocal, setLockLocal] = useState(true);
  const [localPadding, setLocalPadding] = useState<1 | 2 | 3>(1);
  // Liberty-safe Tsumego Frame: makes the outer enclosing wall 100% alive so KataGo won't attack outer cuts!
  const [useTsumegoFrame, setUseTsumegoFrame] = useState(true);
  const [wallColor, setWallColor] = useState<'auto' | 'B' | 'W'>('auto');
  // Stage-2 Deep Tsumego Tree: refutes top 2-4 tempting wrong moves + extracts dual opponent defenses
  const [expandTree, setExpandTree] = useState(() => gpuReady);
  const [wrongRefutationCount, setWrongRefutationCount] = useState<2 | 3 | 4>(3);
  const [autoEstimateLevel, setAutoEstimateLevel] = useState(false);
  const [volumeLevelMap, setVolumeLevelMap] = useState<Record<string, PuzzleLevel>>({});
  const [showRangeMapper, setShowRangeMapper] = useState(false);
  const [rangeStart, setRangeStart] = useState(1);
  const [rangeEnd, setRangeEnd] = useState(100);
  const [rangeLevel, setRangeLevel] = useState<PuzzleLevel>('15k-9k');
  const [levelAppliedNotice, setLevelAppliedNotice] = useState<string | null>(null);
  const [pickingBox, setPickingBox] = useState(false);
  const [boxAnchor, setBoxAnchor] = useState<{ x: number; y: number } | null>(null);
  const [backendMissingLocalLock, setBackendMissingLocalLock] = useState(false);
  const [autoSavedAt, setAutoSavedAt] = useState<number | null>(null);

  // Collection-level metadata (non-original books stay grouped as a collection!)
  const [collectionTitle, setCollectionTitle] = useState('');
  const [collectionId, setCollectionId] = useState('');
  const [collectionAuthor, setCollectionAuthor] = useState('');
  const [collectionDesc, setCollectionDesc] = useState('');
  const [licenseScope, setLicenseScope] = useState<CollectionLicenseScope>(
    'public_domain_classical'
  );

  const [items, setItems] = useState<AutoSolveQueueItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [queueSearch, setQueueSearch] = useState('');
  const [queueStatusFilter, setQueueStatusFilter] = useState<
    'all' | 'pending' | 'solved' | 'diff'
  >('all');
  const [showPasteBox, setShowPasteBox] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [batchRunning, setBatchRunning] = useState(false);
  const [batchProgress, setBatchProgress] = useState<{
    done: number;
    total: number;
  } | null>(null);
  const [feedback, setFeedback] = useState<string | null>(null);

  // Active item playback state
  const [activeCandIdx, setActiveCandIdx] = useState<number | null>(null);
  const [activeOrigBranchIdx, setActiveOrigBranchIdx] = useState<number | null>(null);
  const [activeVarIdx, setActiveVarIdx] = useState<number>(0);
  const [playStep, setPlayStep] = useState(0);
  const [showFullBoard, setShowFullBoard] = useState(false);
  const [showMoveNums, setShowMoveNums] = useState(true);
  const checkpointRestoredRef = useRef(false);

  // Auto-restore local browser checkpoint on mount (prevents accidental tab close/refresh data loss)
  useEffect(() => {
    if (checkpointRestoredRef.current) return;
    checkpointRestoredRef.current = true;
    try {
      const raw = window.localStorage.getItem(CHECKPOINT_STORAGE_KEY);
      if (!raw) return;
      const saved = JSON.parse(raw) as {
        collectionTitle?: string;
        collectionId?: string;
        collectionAuthor?: string;
        collectionDesc?: string;
        licenseScope?: CollectionLicenseScope;
        items?: AutoSolveQueueItem[];
      };
      if (!Array.isArray(saved.items) || saved.items.length === 0) return;
      const restored = saved.items.map((it) => ({
        ...it,
        status:
          it.status === 'solving'
            ? it.candidates.length > 0
              ? ('solved' as const)
              : ('pending' as const)
            : it.status,
      }));
      setCollectionTitle(saved.collectionTitle ?? '');
      setCollectionId(saved.collectionId ?? '');
      setCollectionAuthor(saved.collectionAuthor ?? '');
      setCollectionDesc(saved.collectionDesc ?? '');
      if (
        saved.licenseScope === 'public_domain_classical' ||
        saved.licenseScope === 'external_non_original'
      ) {
        setLicenseScope(saved.licenseScope);
      }
      setItems(restored);
      setSelectedId(restored[0]?.parsed.id ?? null);
      const solvedCnt = restored.filter((x) => x.status === 'solved').length;
      setFeedback(
        locale === 'zh'
          ? `已自动恢复上次暂存的题集「${saved.collectionTitle || '未命名题集'}」（已标注 ${solvedCnt}/${restored.length} 题）。`
          : `Restored auto-saved collection "${saved.collectionTitle || 'Untitled'}" (${solvedCnt}/${restored.length} solved).`
      );
    } catch {
      // ignore corrupted checkpoint
    }
  }, [locale]);

  // Auto-save lean checkpoint (strips rawSgf & unused ownershipMap to fit 300-500 problems cleanly in localStorage)
  useEffect(() => {
    if (!checkpointRestoredRef.current) return;
    if (items.length === 0) return;
    try {
      const leanItems = items.map((it) => ({
        ...it,
        parsed: { ...it.parsed, rawSgf: '' },
        kataResult: it.kataResult
          ? {
              ...it.kataResult,
              bestMoves: [],
              ownershipMap: null,
            }
          : null,
      }));
      window.localStorage.setItem(
        CHECKPOINT_STORAGE_KEY,
        JSON.stringify({
          collectionTitle,
          collectionId,
          collectionAuthor,
          collectionDesc,
          licenseScope,
          items: leanItems,
        })
      );
      setAutoSavedAt(Date.now());
    } catch {
      // localStorage quota exceeded on massive books — admin can still use Export Progress JSON
    }
  }, [
    items,
    collectionTitle,
    collectionId,
    collectionAuthor,
    collectionDesc,
    licenseScope,
  ]);

  const activeItem = useMemo(
    () => items.find((it) => it.parsed.id === selectedId) ?? items[0] ?? null,
    [items, selectedId]
  );

  useEffect(() => {
    setActiveCandIdx(null);
    setActiveOrigBranchIdx(null);
    setActiveVarIdx(0);
    setPlayStep(0);
    setPickingBox(false);
    setBoxAnchor(null);
  }, [activeItem?.parsed.id]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  const L = useMemo(() => {
    if (locale === 'de') {
      return {
        adminBadge: 'Nur Admin · Klassische / externe Sammlung (nicht original)',
        heading: 'Aufgabensammlung mit KataGo lösen & für Fun with Tsumego exportieren',
        subtitle:
          'Lade eine komplette klassische SGF-Sammlung (z. B. Guanzipu / Gokyo Shumyo) als geordneten Band hoch, lasse KataGo die Lösungen berechnen und exportiere eine fertige JSON-Datei für die Fun-with-Tsumego-App. Wird niemals in den eigenen Original-Pool gestreut.',
        colTitleLabel: 'Sammlungsname (z. B. Guanzipu)',
        colIdLabel: 'Sammlungs-ID (Dateiname)',
        colAuthorLabel: 'Autor / Epoche (optional)',
        colDescLabel: 'Kurzbeschreibung (optional)',
        licenseLabel: 'Herkunft / Lizenz',
        licenseClassical: 'Klassisch gemeinfrei (nicht original)',
        licenseExternal: 'Externe Sammlung (nicht original)',
        uploadFolderBtn: 'Ordner hochladen',
        uploadFilesBtn: 'SGF-Dateien (Mehrfach)',
        resumeJsonBtn: 'JSON fortsetzen',
        pasteBtn: 'SGF einfügen',
        pastePlaceholder: 'SGF-Text einfügen, z. B. (;FF[4]GM[1]SZ[19]AB[...]AW[...]PL[B])',
        pasteConfirm: 'Zur Sammlung hinzufügen',
        cancel: 'Abbrechen',
        cpuLabel: 'CPU schnell (60v · ~1–2s)',
        gpuLabel: 'GPU tief (220v · Klassiker-Tsumego)',
        solveAllBtn: 'Alle offenen mit KataGo lösen',
        stopBtn: 'Stoppen',
        exportSolvedBtn: 'Gelöste Sammlung als JSON exportieren (Fun with Tsumego)',
        exportAllBtn: 'Fortschritt-JSON speichern (zum Fortsetzen)',
        clearBtn: 'Sammlung leeren',
        queueTitle: 'Aufgaben im Band',
        emptyQueue:
          'Noch keine SGF-Sammlung geladen. Wähle oben „Ordner hochladen“ (behält Nummerierung bei) oder „JSON fortsetzen“.',
        statusPending: 'Offen',
        statusSolving: 'Läuft…',
        statusSolved: 'Gelöst ✓',
        statusError: 'Fehler',
        solveOneBtn: 'Diese Aufgabe mit KataGo lösen',
        reSolveOneBtn: 'Neu berechnen',
        solvingBtn: 'KataGo rechnet…',
        flipTurnBtn: 'Zugrecht wechseln',
        fullBoard: 'Ganzes Brett',
        autoCrop: 'Ausschnitt',
        moveNums: 'Zugnr.',
        candidatesHeading: 'KataGo-Antworten (Klick = Abspielen)',
        noCandidatesYet:
          'Klicke auf „Diese Aufgabe mit KataGo lösen“ oder oben auf „Alle offenen lösen“.',
        markRight: 'Richtig ✓',
        markWrong: 'Falsch ✕',
        deleteCand: 'Entfernen',
        backToStart: 'Ausgangsstellung',
        titleLabel: 'Aufgabentitel',
        objectiveLabel: 'Aufgabenstellung',
        levelsLabel: 'Stufe',
        stageLabel: 'Phase',
        topicsLabel: 'Themen',
        applyTagsAllBtn: 'Tags auf ganze Sammlung anwenden',
        noEngineWarn:
          'Weder CPU- noch GPU-KataGo-Dienst ist konfiguriert. Bitte VITE_SCORE_API_URL oder VITE_ANALYSIS_API_URL prüfen.',
        hasBranchesNote:
          'Hinweis: Diese SGF enthält bereits Züge; KataGo berechnet frische Antworten ab der Ausgangsstellung.',
        blackToPlay: 'Schwarz am Zug',
        whiteToPlay: 'Weiß am Zug',
      };
    }
    if (locale === 'en') {
      return {
        adminBadge: 'Admin Only · Non-Original Book Collection',
        heading: 'Auto-Solve Classical SGF Collections & Export JSON (Fun with Tsumego)',
        subtitle:
          'Upload an entire unanswered SGF book (e.g. Guanzipu, Xuanxuan Qijing, Gokyo Shumyo) as one ordered collection, run KataGo to generate answers & variations, and export a structured JSON file for the Fun with Tsumego app. Kept strictly separate from Academy original puzzles.',
        colTitleLabel: 'Collection Title (e.g. Guanzipu)',
        colIdLabel: 'Collection ID (export slug)',
        colAuthorLabel: 'Author / Era (optional)',
        colDescLabel: 'Short Description (optional)',
        licenseLabel: 'Provenance / License',
        licenseClassical: 'Public Domain Classical (non-original)',
        licenseExternal: 'External Collection (non-original)',
        uploadFolderBtn: 'Upload SGF Folder',
        uploadFilesBtn: 'Upload SGFs (multi)',
        resumeJsonBtn: 'Resume from JSON',
        pasteBtn: 'Paste SGF',
        pastePlaceholder: 'Paste SGF text, e.g. (;FF[4]GM[1]SZ[19]AB[...]AW[...]PL[B])',
        pasteConfirm: 'Add to Collection',
        cancel: 'Cancel',
        cpuLabel: 'Fast CPU (60v · ~1–2s)',
        gpuLabel: 'Deep GPU (220v · Classical Tsumego)',
        solveAllBtn: 'Run KataGo on All Pending',
        stopBtn: 'Stop Batch',
        exportSolvedBtn: 'Export Solved Collection JSON (Fun with Tsumego)',
        exportAllBtn: 'Save Progress JSON (Resume Later)',
        clearBtn: 'Clear',
        queueTitle: 'Problems in Collection',
        emptyQueue:
          'No SGF collection loaded yet. Click "Upload SGF Folder" (auto-sorted in book order) or "Resume from JSON".',
        statusPending: 'Pending',
        statusSolving: 'Solving…',
        statusSolved: 'Solved ✓',
        statusError: 'Error',
        solveOneBtn: 'Solve This Problem with KataGo',
        reSolveOneBtn: 'Re-run KataGo',
        solvingBtn: 'KataGo solving…',
        flipTurnBtn: 'Flip Turn',
        fullBoard: 'Full Board',
        autoCrop: 'Auto Crop',
        moveNums: 'Moves #',
        candidatesHeading: 'KataGo Candidate Answers (click to replay)',
        noCandidatesYet:
          'Click "Solve This Problem with KataGo" or "Run KataGo on All Pending" above.',
        markRight: 'Correct ✓',
        markWrong: 'Wrong ✕',
        deleteCand: 'Remove',
        backToStart: 'Initial Position',
        titleLabel: 'Problem Title',
        objectiveLabel: 'Prompt / Objective',
        levelsLabel: 'Levels',
        stageLabel: 'Stage',
        topicsLabel: 'Topics',
        applyTagsAllBtn: 'Apply tags to entire collection',
        noEngineWarn:
          'Neither CPU nor GPU KataGo endpoint is configured. Check VITE_SCORE_API_URL or VITE_ANALYSIS_API_URL.',
        hasBranchesNote:
          'Note: This SGF already contains moves; KataGo will generate fresh answers from the initial position.',
        blackToPlay: 'Black to play',
        whiteToPlay: 'White to play',
      };
    }
    return {
      adminBadge: '仅管理员 · 整本题集模式（非原创 · 不散入学院题库池）',
      heading: '无答案题集 · KataGo 批量标注并导出 JSON（用于 Fun with Tsumego）',
      subtitle:
        '专为《官子谱》《玄玄棋经》《碁经众妙》等整本无答案题集设计：以完整题集形式按序管理（绝不打散、不混入学院原创题库），仅管理员可调用 KataGo 批量跑出正解与变化树，审阅后直接导出标准 JSON 文件供 Fun with Tsumego App 使用。',
      colTitleLabel: '题集名称（如：官子谱）',
      colIdLabel: '题集编号（用于导出文件名与 ID）',
      colAuthorLabel: '作者 / 朝代（选填，如：过百龄·清）',
      colDescLabel: '题集简介（选填）',
      licenseLabel: '版权与来源属性',
      licenseClassical: '古典公版名谱（非原创）',
      licenseExternal: '外部题集（非原创）',
      uploadFolderBtn: '📁 上传整个题集文件夹',
      uploadFilesBtn: '📂 上传 SGF（多选）',
      resumeJsonBtn: '📥 导入进度 JSON 续跑',
      pasteBtn: '📋 粘贴单题 SGF',
      pastePlaceholder: '粘贴 SGF 内容，例如 (;FF[4]GM[1]SZ[19]AB[...]AW[...]PL[B])',
      pasteConfirm: '加入当前题集',
      cancel: '取消',
      cpuLabel: '⚡ 免费 CPU（60v · ~1–2秒/题）',
      gpuLabel: '🔥 深度 GPU（220v · 推荐古谱死活）',
      solveAllBtn: '⚡ 批量跑剩余未标注题目',
      stopBtn: '停止批量',
      exportSolvedBtn: '📦 导出已标注题集 JSON（Fun with Tsumego）',
      exportAllBtn: '💾 导出完整进度 JSON（断点续跑）',
      clearBtn: '清空题集',
      queueTitle: '本题集目录',
      emptyQueue:
        '还没有载入题集。点击上方「上传整个题集文件夹」（自动按 1, 2, …, 100 顺序排列）或「导入进度 JSON 续跑」。',
      statusPending: '待标注',
      statusSolving: '计算中…',
      statusSolved: '已标注 ✓',
      statusError: '失败',
      solveOneBtn: '⚡ 用 KataGo 跑这一题答案',
      reSolveOneBtn: '🔄 重跑这一题',
      solvingBtn: 'KataGo 正在计算…',
      flipTurnBtn: '切换黑白先手',
      fullBoard: '全盘',
      autoCrop: '局部缩放',
      moveNums: '手数',
      candidatesHeading: 'KataGo 标注结果（点击在棋盘演示变化）',
      noCandidatesYet:
        '点击下方「用 KataGo 跑这一题答案」或上方「批量跑剩余未标注题目」生成答案与变化图。',
      markRight: '✓ 正解',
      markWrong: '✕ 错解',
      deleteCand: '删除',
      backToStart: '回到初始局面',
      titleLabel: '单题标题',
      objectiveLabel: '题干提示',
      levelsLabel: '适用级别（可多选）',
      stageLabel: '阶段',
      topicsLabel: '知识点标签',
      applyTagsAllBtn: '套用当前级别/阶段/知识点到整本题集',
      noEngineWarn:
        '尚未配置 CPU 或 GPU KataGo 服务地址（VITE_SCORE_API_URL / VITE_ANALYSIS_API_URL）。',
      hasBranchesNote:
        '提示：该 SGF 原本带有分支或手数，KataGo 将从初始局面重新生成标准答案。',
      blackToPlay: '黑先',
      whiteToPlay: '白先',
    };
  }, [locale]);

  function createQueueItem(
    parsed: ParsedSgfSolveItem,
    bookTitle: string,
    seqIndex: number
  ): AutoSolveQueueItem {
    const turnText = parsed.toPlay === 'B' ? L.blackToPlay : L.whiteToPlay;
    const cleanTitle =
      parsed.title && parsed.title !== 'Untitled SGF'
        ? parsed.title
        : bookTitle
          ? `${bookTitle} #${seqIndex}`
          : `#${seqIndex}`;
    return {
      parsed,
      title: cleanTitle,
      objective:
        parsed.comment ||
        (locale === 'de'
          ? `${turnText}: Finde den besten Zug.`
          : locale === 'en'
            ? `${turnText}: Find the best move.`
            : `${turnText}：请找出最佳一手。`),
      levels: ['1d-3d'],
      stage: '中盘',
      topics: ['死活'],
      customFocusBox: null,
      status: 'pending',
      errorMsg: null,
      kataResult: null,
      candidates: [],
    };
  }

  async function ingestSgfFileList(files: File[]) {
    const sgfFiles = files
      .filter((f) => /\.sgf$/i.test(f.name) || /\.txt$/i.test(f.name))
      .sort((a, b) => {
        const pathA =
          (a as File & { webkitRelativePath?: string }).webkitRelativePath ||
          a.name;
        const pathB =
          (b as File & { webkitRelativePath?: string }).webkitRelativePath ||
          b.name;
        return compareSgfFileNames(pathA, pathB);
      });

    if (sgfFiles.length === 0) {
      setFeedback(
        locale === 'zh'
          ? '所选文件中未找到 .sgf 文件。'
          : 'No .sgf files found in selection.'
      );
      return;
    }

    // Auto-fill collection title from folder name if empty
    let effectiveTitle = collectionTitle.trim();
    if (!effectiveTitle) {
      const rel = (
        sgfFiles[0] as File & { webkitRelativePath?: string }
      ).webkitRelativePath;
      if (rel && rel.includes('/')) {
        effectiveTitle = rel.split('/')[0].trim();
        setCollectionTitle(effectiveTitle);
        if (!collectionId.trim()) {
          setCollectionId(slugifyCollectionId(effectiveTitle));
        }
      }
    }

    const added: AutoSolveQueueItem[] = [];
    const errors: string[] = [];
    const baseCount = items.length;

    for (let i = 0; i < sgfFiles.length; i += 1) {
      const file = sgfFiles[i];
      const relName =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
        file.name;
      try {
        const text = await file.text();
        const collectionResult = parseSgfCollectionText(relName, text);
        if (!effectiveTitle && collectionResult.collectionTitle) {
          effectiveTitle = collectionResult.collectionTitle;
          setCollectionTitle(effectiveTitle);
          if (!collectionId.trim()) {
            setCollectionId(slugifyCollectionId(effectiveTitle));
          }
        }
        if (!collectionDesc.trim() && collectionResult.collectionDescription) {
          setCollectionDesc(collectionResult.collectionDescription);
        }
        for (const parsed of collectionResult.items) {
          added.push(
            createQueueItem(parsed, effectiveTitle, baseCount + added.length + 1)
          );
        }
      } catch (err: unknown) {
        errors.push(
          `${file.name}: ${err instanceof Error ? err.message : 'Invalid SGF'}`
        );
      }
    }

    if (added.length > 0) {
      const volCounts = new Map<string, number>();
      for (const it of added) {
        const vk = extractVolumeKey(it.title, it.parsed.fileName);
        if (vk) volCounts.set(vk, (volCounts.get(vk) ?? 0) + 1);
      }
      if (volCounts.size >= 2) {
        const suggested = suggestLevelsForVolumes(Array.from(volCounts.keys()));
        setVolumeLevelMap((prev) => ({ ...suggested, ...prev }));
        // Apply progressive volume levels immediately & keep KataGo auto-level OFF so levels stay accurate!
        for (const it of added) {
          const vk = extractVolumeKey(it.title, it.parsed.fileName);
          if (vk && suggested[vk]) {
            it.levels = [suggested[vk]];
          }
        }
        setAutoEstimateLevel(false);
      }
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
          ? `已按编号顺序载入 ${added.length} 题到当前题集（共 ${baseCount + added.length} 题）。`
          : `Loaded ${added.length} SGF problem(s) in numeric order.`
      );
    }
  }

  async function handleFilesChange(e: ChangeEvent<HTMLInputElement>) {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length > 0) await ingestSgfFileList(files);
  }

  async function handleResumeJsonChange(e: ChangeEvent<HTMLInputElement>) {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    try {
      const text = await file.text();
      const { meta, problems } = parseCollectionExportJson(text);
      setCollectionTitle(meta.title);
      setCollectionId(meta.id);
      setCollectionAuthor(meta.author);
      setCollectionDesc(meta.description);
      setLicenseScope(meta.licenseScope);

      const restored: AutoSolveQueueItem[] = problems.map((p) => {
        const cands = p.candidates ?? [];
        return {
          parsed: {
            id: p.id,
            fileName: p.fileName ?? `${p.id}.sgf`,
            title: p.title,
            boardSize: p.boardSize,
            stones: p.stones,
            toPlay: p.toPlay,
            comment: p.objective,
            hasExistingBranches: false,
            existingMoveCount: 0,
            rawSgf: '',
          },
          title: p.title,
          objective: p.objective,
          levels: p.levels,
          stage: p.stage,
          topics: p.topics,
          customFocusBox: p.focusBox ?? null,
          status: p.status === 'solved' && cands.length > 0 ? 'solved' : 'pending',
          errorMsg: null,
          kataResult: p.engine
            ? {
                blackWinrate: p.engine.blackWinrate,
                blackScoreLead: p.engine.blackScoreLead,
                toPlay: p.toPlay,
                bestMoves: [],
                ownershipMap: null,
                visits: p.engine.visits,
                elapsedMs: p.engine.elapsedMs,
                engine: p.engine.mode,
              }
            : null,
          candidates: cands,
        };
      });

      setItems(restored);
      const firstPending = restored.find((x) => x.status === 'pending');
      setSelectedId((firstPending ?? restored[0])?.parsed.id ?? null);
      const solvedCnt = restored.filter((x) => x.status === 'solved').length;
      setFeedback(
        locale === 'zh'
          ? `已恢复题集「${meta.title}」：共 ${restored.length} 题（已标注 ${solvedCnt} 题，待跑 ${restored.length - solvedCnt} 题）。`
          : `Resumed collection "${meta.title}": ${solvedCnt}/${restored.length} already solved.`
      );
    } catch (err: unknown) {
      setFeedback(
        err instanceof Error ? err.message : 'Failed to parse collection JSON.'
      );
    }
  }

  function handleAddPastedSgf() {
    const raw = pasteText.trim();
    if (!raw) return;
    try {
      const baseSeq = items.length;
      const collectionResult = parseSgfCollectionText(
        `pasted_${String(baseSeq + 1).padStart(3, '0')}.sgf`,
        raw
      );
      if (!collectionTitle.trim() && collectionResult.collectionTitle) {
        setCollectionTitle(collectionResult.collectionTitle);
        if (!collectionId.trim()) {
          setCollectionId(slugifyCollectionId(collectionResult.collectionTitle));
        }
      }
      const nextItems = collectionResult.items.map((parsed, idx) =>
        createQueueItem(parsed, collectionTitle.trim(), baseSeq + idx + 1)
      );
      if (nextItems.length > 0) {
        setItems((prev) => [...prev, ...nextItems]);
        setSelectedId(nextItems[0].parsed.id);
      }
      setPasteText('');
      setShowPasteBox(false);
      setFeedback(
        nextItems.length > 1
          ? locale === 'zh'
            ? `已从粘贴内容中拆出 ${nextItems.length} 道题目加入当前题集！`
            : `Loaded ${nextItems.length} problems from pasted SGF!`
          : null
      );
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

  function resolveLocalBoxForItem(item: AutoSolveQueueItem): FocusBox | undefined {
    if (!lockLocal) return undefined;
    if (item.customFocusBox) return item.customFocusBox;
    return computeAutoFocusBox(
      item.parsed.boardSize,
      item.parsed.stones,
      [],
      localPadding
    );
  }

  async function solveSingleItem(
    item: AutoSolveQueueItem,
    signal?: AbortSignal
  ): Promise<boolean> {
    const itemId = item.parsed.id;
    const localBox = resolveLocalBoxForItem(item);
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
        maxVisits: engineMode === 'gpu' ? gpuVisits : 60,
        focusBox: localBox,
        localDepth: 12,
        expandTree,
        wrongRefutationCount,
        useTsumegoFrame: lockLocal && useTsumegoFrame,
        wallColor,
        signal,
      });

      if (localBox && res.localRestricted !== true) {
        setBackendMissingLocalLock(true);
      } else if (res.localRestricted === true) {
        setBackendMissingLocalLock(false);
      }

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

      const estimated = estimateKataGoDifficulty({
        boardSize: item.parsed.boardSize,
        stoneCount: item.parsed.stones.length,
        candidates,
      });

      updateItem(itemId, (cur) => ({
        ...cur,
        status: 'solved',
        errorMsg: null,
        estimatedDifficulty: estimated,
        ...(autoEstimateLevel ? { levels: [estimated.level] } : {}),
        // Strip heavy ownershipMap & raw bestMoves from state (already parsed into `candidates`)
        kataResult: {
          ...res,
          bestMoves: [],
          ownershipMap: null,
        },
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

  async function handleRunBatch(options?: {
    maxCount?: number;
    onlyFiltered?: boolean;
  }) {
    const sourceList = options?.onlyFiltered
      ? filteredQueueItems.map((x) => x.it)
      : items;
    let targets = sourceList.filter(
      (it) => it.status === 'pending' || it.status === 'error'
    );
    if (options?.maxCount && options.maxCount > 0) {
      targets = targets.slice(0, options.maxCount);
    }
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
        ? `批量标注完成：本次成功 ${okCount} / ${targets.length} 题。现在可以点击「导出已标注题集 JSON」直接用于 Fun with Tsumego App！`
        : `Batch complete: solved ${okCount} / ${targets.length} problems. Ready to export JSON.`
    );
  }

  function handleStopBatch() {
    abortRef.current?.abort();
  }

  function handleExportCollection(onlySolved: boolean) {
    const cleanTitle = collectionTitle.trim() || 'Classical Tsumego Collection';
    const cleanId = slugifyCollectionId(collectionId || cleanTitle);
    const meta = {
      id: cleanId,
      title: cleanTitle,
      author: collectionAuthor,
      description: collectionDesc,
      licenseScope,
    };

    if (onlySolved) {
      // Export native Fun with Tsumego Canonical JSON Array (`Puzzle[]`, compact `[x,y]` stones, ~5x smaller!)
      const { puzzles, skipped } = buildFunWithTsumegoExport({
        meta,
        items,
        locale,
      });
      if (puzzles.length === 0) {
        setFeedback(
          locale === 'zh'
            ? '还没有可导出的有效已标注题目（需至少含 1 条正解），请先运行 KataGo 标注答案。'
            : 'No valid solved problems available to export yet.'
        );
        return;
      }
      const fileName = `${cleanId}_tsumego.json`;
      const bytes = downloadJsonFile(puzzles, fileName, true);
      const kb = (bytes / 1024).toFixed(1);
      setFeedback(
        locale === 'zh'
          ? `已导出 Fun with Tsumego 原生 JSON 题包「${fileName}」（${kb} KB，共 ${puzzles.length} 题${skipped > 0 ? `，跳过 ${skipped} 道无有效正解题` : ''}，可直接拖入 Fun with Tsumego 导入）。`
          : `Exported Fun with Tsumego pack "${fileName}" (${kb} KB · ${puzzles.length} puzzles${skipped > 0 ? `, ${skipped} skipped` : ''}).`
      );
      return;
    }

    const payload = buildCollectionExport({
      meta,
      items,
      onlySolved: false,
      locale,
    });
    if (payload.problems.length === 0) {
      setFeedback(
        locale === 'zh'
          ? '还没有可导出的题目。'
          : 'No problems available to export yet.'
      );
      return;
    }
    const fileName = `${cleanId}_progress.json`;
    const bytes = downloadJsonFile(payload, fileName, false);
    const kb = (bytes / 1024).toFixed(1);
    setFeedback(
      locale === 'zh'
        ? `已导出进度存档「${fileName}」（${kb} KB，共 ${payload.problems.length} 题，已标注 ${payload.collection.solvedCount} 题，可随时导入续跑）。`
        : `Exported progress "${fileName}" (${kb} KB · ${payload.problems.length} problems, ${payload.collection.solvedCount} solved).`
    );
  }

  function handleExportCollectionSgf() {
    const cleanTitle = collectionTitle.trim() || 'Classical Tsumego Collection';
    const cleanId = slugifyCollectionId(collectionId || cleanTitle);
    const { sgf, count } = buildSolvedCollectionSgf({
      meta: {
        id: cleanId,
        title: cleanTitle,
        author: collectionAuthor,
        description: collectionDesc,
        licenseScope,
      },
      items,
      locale,
    });
    if (count === 0) {
      setFeedback(
        locale === 'zh'
          ? '还没有已标注的题目可导出 SGF。'
          : 'No solved problems to export as SGF yet.'
      );
      return;
    }
    const fileName = `${cleanId}_solved.sgf`;
    const bytes = downloadTextFile(sgf, fileName, 'application/x-go-sgf;charset=utf-8');
    const kb = (bytes / 1024).toFixed(1);
    setFeedback(
      locale === 'zh'
        ? `已导出标准 SGF 题集「${fileName}」（${kb} KB，共 ${count} 题，含 RIGHT/WRONG 完整变化树）。`
        : `Exported standard SGF collection "${fileName}" (${kb} KB · ${count} problems).`
    );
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

  function handleToggleCandidateOutcome(itemId: string, candIdx: number) {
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
      return { ...cur, candidates: next };
    });
  }

  function handleRemoveCandidate(itemId: string, candIdx: number) {
    updateItem(itemId, (cur) => ({
      ...cur,
      candidates: cur.candidates.filter((_, idx) => idx !== candIdx),
    }));
    setActiveCandIdx(null);
    setPlayStep(0);
  }

  function handleApplyTagsToAll(onlyFiltered = false) {
    if (!activeItem) return;
    const { levels, stage, topics } = activeItem;
    const targetIds = onlyFiltered
      ? new Set(filteredQueueItems.map(({ it }) => it.parsed.id))
      : null;
    setItems((prev) =>
      prev.map((it) =>
        targetIds && !targetIds.has(it.parsed.id)
          ? it
          : {
              ...it,
              levels: [...levels],
              stage,
              topics: [...topics],
            }
      )
    );
    setAutoEstimateLevel(false);
    const affected = targetIds ? targetIds.size : items.length;
    setFeedback(
      locale === 'zh'
        ? `已将当前级别、阶段与知识点标签同步到${onlyFiltered ? '当前筛选的' : '整本题集'} ${affected} 题。`
        : `Applied tags to ${affected} problem(s).`
    );
  }

  const detectedVolumes = useMemo(() => {
    const counts = new Map<string, number>();
    for (const it of items) {
      const vk = extractVolumeKey(it.title, it.parsed.fileName);
      if (vk) counts.set(vk, (counts.get(vk) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .sort(([a], [b]) => compareSgfFileNames(a, b))
      .map(([key, count]) => ({ key, count }));
  }, [items]);

  // Keep volumeLevelMap initialized whenever volumes are detected (including after checkpoint restore)
  useEffect(() => {
    if (detectedVolumes.length < 2) return;
    setVolumeLevelMap((prev) => {
      const suggested = suggestLevelsForVolumes(
        detectedVolumes.map((v) => v.key)
      );
      let changed = false;
      const next = { ...prev };
      for (const v of detectedVolumes) {
        if (!next[v.key]) {
          next[v.key] = suggested[v.key] ?? '1d-3d';
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [detectedVolumes]);

  const levelDistribution = useMemo(() => {
    const counts = new Map<PuzzleLevel, number>();
    for (const it of items) {
      const lvl = it.levels[0] ?? '1d-3d';
      counts.set(lvl, (counts.get(lvl) ?? 0) + 1);
    }
    return PUZZLE_LEVELS.map((lvl) => ({
      level: lvl,
      count: counts.get(lvl) ?? 0,
    })).filter((x) => x.count > 0);
  }, [items]);

  function handleApplyVolumeLevels() {
    if (detectedVolumes.length === 0) return;
    let updated = 0;
    setItems((prev) =>
      prev.map((it) => {
        const vk = extractVolumeKey(it.title, it.parsed.fileName);
        const mapped = vk ? volumeLevelMap[vk] : undefined;
        if (!mapped) return it;
        updated += 1;
        return { ...it, levels: [mapped] };
      })
    );
    setAutoEstimateLevel(false);
    const msg =
      locale === 'zh'
        ? `✓ 已按卷号为全部 ${detectedVolumes.length} 卷（共 ${updated} 题）完成定级`
        : `✓ Applied across ${detectedVolumes.length} volumes (${updated} problems)`;
    setLevelAppliedNotice(msg);
    setFeedback(msg);
  }

  function handleApplyRangeLevel() {
    const total = items.length;
    if (total === 0) return;
    const s = Math.max(1, Math.min(total, Math.floor(rangeStart)));
    const e = Math.max(s, Math.min(total, Math.floor(rangeEnd)));
    setItems((prev) =>
      prev.map((it, idx) => {
        const num = idx + 1;
        if (num < s || num > e) return it;
        return { ...it, levels: [rangeLevel] };
      })
    );
    setAutoEstimateLevel(false);
    const msg =
      locale === 'zh'
        ? `✓ 已将第 #${s} ～ #${e} 题（共 ${e - s + 1} 题）设为「${t.common.puzzleLevels[rangeLevel]}」`
        : `✓ Set #${s}–#${e} (${e - s + 1}) to ${t.common.puzzleLevels[rangeLevel]}`;
    setLevelAppliedNotice(msg);
    setFeedback(msg);
  }

  function handleApplyProgressiveSixBands() {
    const total = items.length;
    if (total < 2) return;
    const bands: PuzzleLevel[] = [
      '15k-9k',
      '8k-4k',
      '8k-4k',
      '3k-1k',
      '1d-3d',
      '4d+',
    ];
    setItems((prev) =>
      prev.map((it, idx) => {
        const bandIdx = Math.min(
          bands.length - 1,
          Math.floor((idx / total) * bands.length)
        );
        return { ...it, levels: [bands[bandIdx]] };
      })
    );
    setAutoEstimateLevel(false);
    const msg =
      locale === 'zh'
        ? `✓ 已按题序将全部 ${total} 题均分成 6 档渐进定级！`
        : `✓ Applied progressive 6-band levels across all ${total} problems!`;
    setLevelAppliedNotice(msg);
    setFeedback(msg);
  }

  const activeCandidate =
    activeItem && activeCandIdx !== null
      ? activeItem.candidates[activeCandIdx] ?? null
      : null;

  const activeOrigBranch =
    activeItem && activeOrigBranchIdx !== null
      ? activeItem.parsed.originalBranches?.[activeOrigBranchIdx] ?? null
      : null;

  const activeVariationMoves = useMemo(() => {
    if (activeOrigBranch) return activeOrigBranch.moves;
    if (!activeCandidate) return [];
    if (
      activeVarIdx > 0 &&
      activeCandidate.extraMoves &&
      activeCandidate.extraMoves[activeVarIdx - 1]
    ) {
      return activeCandidate.extraMoves[activeVarIdx - 1];
    }
    return activeCandidate.moves;
  }, [activeOrigBranch, activeCandidate, activeVarIdx]);

  const playbackSnapshot = useMemo(() => {
    if (!activeItem) return null;
    if ((!activeCandidate && !activeOrigBranch) || playStep <= 0) {
      return {
        stones: activeItem.parsed.stones,
        lastMove: null as { x: number; y: number } | null,
        moveNumbers: [] as BoardMoveNumber[],
      };
    }
    const movesToPlay = activeVariationMoves.slice(0, playStep);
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
  }, [
    activeItem,
    activeCandidate,
    activeOrigBranch,
    activeVariationMoves,
    playStep,
    showMoveNums,
  ]);

  const branchMarkers: BoardBranchMarker[] = useMemo(() => {
    if (!activeItem || playStep > 0) return [];
    return activeItem.candidates.map((c, idx) => ({
      x: c.x,
      y: c.y,
      label: String.fromCharCode(65 + idx),
      outcome: c.outcome,
    }));
  }, [activeItem, playStep]);

  const activeFocusBox = useMemo(() => {
    if (!activeItem) return undefined;
    if (activeItem.customFocusBox) return activeItem.customFocusBox;
    return computeAutoFocusBox(
      activeItem.parsed.boardSize,
      activeItem.parsed.stones,
      [],
      localPadding
    );
  }, [activeItem, localPadding]);

  const cropBounds = useMemo(() => {
    if (!activeItem || showFullBoard || activeItem.parsed.boardSize <= 9) {
      return undefined;
    }
    if (activeFocusBox) {
      return computeCropBounds(
        activeItem.parsed.boardSize,
        [
          { x: activeFocusBox.minX, y: activeFocusBox.minY },
          { x: activeFocusBox.maxX, y: activeFocusBox.maxY },
        ],
        1
      );
    }
    return undefined;
  }, [activeItem, showFullBoard, activeFocusBox]);

  const pendingCount = items.filter(
    (it) => it.status === 'pending' || it.status === 'error'
  ).length;
  const solvedCount = items.filter(
    (it) => it.status === 'solved' && it.candidates.length > 0
  ).length;

  const comparisonStats = useMemo(() => {
    let withOriginal = 0;
    let compared = 0;
    let matched = 0;
    let diff = 0;
    for (const it of items) {
      if (it.parsed.originalBranches && it.parsed.originalBranches.length > 0) {
        withOriginal += 1;
        if (it.candidates.length > 0) {
          const cmp = compareOriginalWithKataGo(
            it.parsed.originalBranches,
            it.candidates
          );
          if (cmp.verdict !== 'none') {
            compared += 1;
            if (cmp.verdict === 'match') matched += 1;
            else diff += 1;
          }
        }
      }
    }
    return { withOriginal, compared, matched, diff };
  }, [items]);

  const activeComparison = useMemo(() => {
    if (!activeItem) return null;
    return compareOriginalWithKataGo(
      activeItem.parsed.originalBranches,
      activeItem.candidates
    );
  }, [activeItem]);

  const filteredQueueItems = useMemo(() => {
    const q = queueSearch.trim().toLowerCase();
    return items
      .map((it, origIdx) => ({ it, origIdx }))
      .filter(({ it, origIdx }) => {
        if (queueStatusFilter === 'pending' && it.status === 'solved') return false;
        if (queueStatusFilter === 'solved' && it.status !== 'solved') return false;
        if (queueStatusFilter === 'diff') {
          const cmp = compareOriginalWithKataGo(
            it.parsed.originalBranches,
            it.candidates
          );
          if (cmp.verdict !== 'diff') return false;
        }
        if (q) {
          const hay = `#${origIdx + 1} ${it.title} ${it.parsed.fileName}`.toLowerCase();
          if (!hay.includes(q)) return false;
        }
        return true;
      });
  }, [items, queueSearch, queueStatusFilter]);

  return (
    <div className="space-y-4">
      {/* Collection Metadata & Controls */}
      <section className="rounded-2xl border border-stone-200 bg-white p-5 shadow-xs">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="max-w-2xl space-y-1">
            <span className="inline-block rounded-full bg-amber-100 px-2.5 py-0.5 text-[11px] font-bold text-amber-900">
              {L.adminBadge}
            </span>
            <h2 className="text-base font-bold text-stone-900">{L.heading}</h2>
            <p className="text-xs leading-relaxed text-stone-600">
              {L.subtitle}
            </p>
          </div>

          <div className="flex flex-wrap items-center gap-2">
            {/* Folder upload (non-standard webkitdirectory passed safely via spread) */}
            <input
              ref={folderInputRef}
              type="file"
              multiple
              {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
              onChange={(e) => void handleFilesChange(e)}
              className="hidden"
            />
            <input
              ref={fileInputRef}
              type="file"
              accept=".sgf,.txt"
              multiple
              onChange={(e) => void handleFilesChange(e)}
              className="hidden"
            />
            <input
              ref={jsonResumeInputRef}
              type="file"
              accept=".json,application/json"
              onChange={(e) => void handleResumeJsonChange(e)}
              className="hidden"
            />

            <button
              type="button"
              disabled={batchRunning}
              onClick={() => folderInputRef.current?.click()}
              className="cursor-pointer rounded-lg bg-stone-900 px-3 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-40"
            >
              {L.uploadFolderBtn}
            </button>
            <button
              type="button"
              disabled={batchRunning}
              onClick={() => fileInputRef.current?.click()}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
            >
              {L.uploadFilesBtn}
            </button>
            <button
              type="button"
              disabled={batchRunning}
              onClick={() => jsonResumeInputRef.current?.click()}
              className="cursor-pointer rounded-lg border border-sky-300 bg-sky-50 px-3 py-2 text-xs font-semibold text-sky-900 hover:bg-sky-100 disabled:opacity-40"
            >
              {L.resumeJsonBtn}
            </button>
            <button
              type="button"
              disabled={batchRunning}
              onClick={() => setShowPasteBox((v) => !v)}
              className="cursor-pointer rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-2 text-xs font-semibold text-stone-600 hover:bg-stone-100 disabled:opacity-40"
            >
              {L.pasteBtn}
            </button>
          </div>
        </div>

        {/* Collection Info Row */}
        <div className="mt-4 grid gap-2.5 rounded-xl border border-stone-200 bg-stone-50 p-3 sm:grid-cols-2 lg:grid-cols-4">
          <label className="block space-y-1">
            <span className="text-[11px] font-bold text-stone-600">
              {L.colTitleLabel}
            </span>
            <input
              type="text"
              value={collectionTitle}
              onChange={(e) => {
                const v = e.target.value;
                setCollectionTitle(v);
                if (!collectionId || collectionId === slugifyCollectionId(collectionTitle)) {
                  setCollectionId(slugifyCollectionId(v));
                }
              }}
              placeholder="官子谱 / 玄玄棋经"
              className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-900"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-bold text-stone-600">
              {L.colIdLabel}
            </span>
            <input
              type="text"
              value={collectionId}
              onChange={(e) => setCollectionId(e.target.value)}
              placeholder="guanzipu"
              className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 font-mono text-xs text-stone-900"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-bold text-stone-600">
              {L.colAuthorLabel}
            </span>
            <input
              type="text"
              value={collectionAuthor}
              onChange={(e) => setCollectionAuthor(e.target.value)}
              placeholder="过百龄（清）"
              className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-900"
            />
          </label>
          <label className="block space-y-1">
            <span className="text-[11px] font-bold text-stone-600">
              {L.licenseLabel}
            </span>
            <select
              value={licenseScope}
              onChange={(e) =>
                setLicenseScope(e.target.value as CollectionLicenseScope)
              }
              className="w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-900"
            >
              <option value="public_domain_classical">
                {L.licenseClassical}
              </option>
              <option value="external_non_original">
                {L.licenseExternal}
              </option>
            </select>
          </label>
        </div>

        {/* Per-Volume OR Range-Based Batch Level Mapper (ALWAYS available whenever >= 2 problems loaded!) */}
        {items.length >= 2 && (
          <div className="mt-3 rounded-xl border border-amber-200 bg-amber-50/60 p-3 space-y-2.5">
            {detectedVolumes.length >= 2 ? (
              <>
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <p className="text-xs font-bold text-amber-950">
                      {locale === 'zh'
                        ? `📚 检测到 ${detectedVolumes.length} 卷题集 · 按卷一键精准定级（推荐，避免 AI 低估段位题）`
                        : `📚 Detected ${detectedVolumes.length} volumes · Assign levels per volume`}
                    </p>
                    <p className="text-[11px] text-amber-900/80">
                      {locale === 'zh'
                        ? '已预填渐进级别，你可以自由调整每一卷对应的级别，再点右侧按钮一键写入全部题目。'
                        : 'Adjust any volume level below and click Apply to tag all problems in one click.'}
                    </p>
                  </div>
                  <button
                    type="button"
                    disabled={batchRunning}
                    onClick={handleApplyVolumeLevels}
                    className="cursor-pointer rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-800 disabled:opacity-40"
                  >
                    {locale === 'zh'
                      ? `✓ 一键套用到全部 ${detectedVolumes.length} 卷`
                      : `✓ Apply to all ${detectedVolumes.length} volumes`}
                  </button>
                </div>
                <div className="grid gap-2 sm:grid-cols-2 md:grid-cols-3 lg:grid-cols-6">
                  {detectedVolumes.map((vol) => (
                    <div
                      key={vol.key}
                      className="rounded-lg border border-amber-200 bg-white p-2"
                    >
                      <div className="flex items-center justify-between text-[11px] font-bold text-stone-800">
                        <span className="capitalize">{vol.key}</span>
                        <span className="text-[10px] font-medium text-stone-500">
                          {vol.count}
                          {locale === 'zh' ? '题' : ''}
                        </span>
                      </div>
                      <select
                        value={volumeLevelMap[vol.key] ?? '1d-3d'}
                        disabled={batchRunning}
                        onChange={(e) =>
                          setVolumeLevelMap((prev) => ({
                            ...prev,
                            [vol.key]: e.target.value as PuzzleLevel,
                          }))
                        }
                        className="mt-1 w-full rounded border border-stone-300 bg-stone-50 px-1.5 py-1 text-[11px] font-semibold text-stone-900"
                      >
                        {PUZZLE_LEVELS.map((lvl) => (
                          <option key={lvl} value={lvl}>
                            {t.common.puzzleLevels[lvl]}
                          </option>
                        ))}
                      </select>
                    </div>
                  ))}
                </div>
              </>
            ) : (
              <div className="flex flex-wrap items-center justify-between gap-2">
                <p className="text-xs font-bold text-amber-950">
                  {locale === 'zh'
                    ? `📚 批量按题号定级（当前共 ${items.length} 题 · 支持按顺序均分 6 档或自定义题号区间）`
                    : `📚 Batch Level Assignment (${items.length} problems)`}
                </p>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    disabled={batchRunning}
                    onClick={handleApplyProgressiveSixBands}
                    className="cursor-pointer rounded-lg bg-amber-700 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-800 disabled:opacity-40"
                  >
                    {locale === 'zh'
                      ? '✨ 按题序均分 6 档（15k-9k → 4d+）'
                      : '✨ Auto 6 Progressive Bands'}
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowRangeMapper((v) => !v)}
                    className="cursor-pointer rounded-lg border border-amber-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-amber-900 hover:bg-amber-100"
                  >
                    {showRangeMapper
                      ? locale === 'zh'
                        ? '收起区间设置'
                        : 'Hide Range'
                      : locale === 'zh'
                        ? '✏️ 自定义题号区间'
                        : '✏️ Custom Range'}
                  </button>
                </div>
              </div>
            )}

            {(showRangeMapper || detectedVolumes.length < 2) && (
              <div className="flex flex-wrap items-center gap-2 border-t border-amber-200/70 pt-2 text-xs">
                <span className="font-semibold text-amber-950">
                  {locale === 'zh' ? '按区间设级：第' : 'Range: #'}
                </span>
                <input
                  type="number"
                  min={1}
                  max={items.length}
                  value={rangeStart}
                  onChange={(e) => setRangeStart(Number(e.target.value))}
                  className="w-16 rounded border border-amber-300 bg-white px-2 py-1 text-center text-xs font-bold text-stone-900"
                />
                <span className="text-amber-900">～</span>
                <input
                  type="number"
                  min={1}
                  max={items.length}
                  value={rangeEnd}
                  onChange={(e) => setRangeEnd(Number(e.target.value))}
                  className="w-16 rounded border border-amber-300 bg-white px-2 py-1 text-center text-xs font-bold text-stone-900"
                />
                <span className="text-amber-900">
                  {locale === 'zh' ? '题 设为' : '→'}
                </span>
                <select
                  value={rangeLevel}
                  onChange={(e) => setRangeLevel(e.target.value as PuzzleLevel)}
                  className="rounded border border-amber-300 bg-white px-2 py-1 text-xs font-semibold text-stone-900"
                >
                  {PUZZLE_LEVELS.map((lvl) => (
                    <option key={lvl} value={lvl}>
                      {t.common.puzzleLevels[lvl]}
                    </option>
                  ))}
                </select>
                <button
                  type="button"
                  disabled={batchRunning}
                  onClick={handleApplyRangeLevel}
                  className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1 text-xs font-bold text-white hover:bg-stone-800 disabled:opacity-40"
                >
                  {locale === 'zh' ? '✓ 应用到该区间' : '✓ Apply Range'}
                </button>
              </div>
            )}

            {/* Live Level Distribution Summary (gives instant visual confirmation on click!) */}
            <div className="flex flex-wrap items-center gap-1.5 border-t border-amber-200/70 pt-2 text-[11px]">
              <span className="font-bold text-amber-950">
                {locale === 'zh' ? '当前级别分布：' : 'Current levels:'}
              </span>
              {levelDistribution.map(({ level, count }) => (
                <span
                  key={level}
                  className="rounded-full border border-amber-300 bg-white px-2 py-0.5 font-semibold text-stone-800"
                >
                  {t.common.puzzleLevels[level]}: <strong>{count}</strong>
                </span>
              ))}
              {levelAppliedNotice && (
                <span className="ml-auto rounded-full bg-emerald-100 px-2.5 py-0.5 font-bold text-emerald-800">
                  {levelAppliedNotice}
                </span>
              )}
            </div>
          </div>
        )}

        {/* Engine Mode + Batch Run + JSON Export */}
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
            {engineMode === 'gpu' && gpuReady && (
              <div className="inline-flex rounded-lg border border-amber-200 bg-amber-50/70 p-0.5 text-[11px] font-semibold">
                <button
                  type="button"
                  disabled={batchRunning}
                  onClick={() => setGpuVisits(220)}
                  className={`cursor-pointer rounded-md px-2 py-1 ${
                    gpuVisits === 220
                      ? 'bg-amber-600 text-white'
                      : 'text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  220v
                </button>
                <button
                  type="button"
                  disabled={batchRunning}
                  onClick={() => setGpuVisits(450)}
                  className={`cursor-pointer rounded-md px-2 py-1 ${
                    gpuVisits === 450
                      ? 'bg-amber-600 text-white'
                      : 'text-amber-900 hover:bg-amber-100'
                  }`}
                >
                  {locale === 'zh' ? '450v 精算古谱' : '450v Deep'}
                </button>
              </div>
            )}

            {/* Local Tsumego Search Lock (prevents KataGo from tenuki-ing!) */}
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-emerald-200 bg-emerald-50/70 px-2.5 py-1">
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] font-bold text-emerald-950">
                <input
                  type="checkbox"
                  checked={lockLocal}
                  disabled={batchRunning}
                  onChange={(e) => setLockLocal(e.target.checked)}
                  className="accent-emerald-700"
                />
                <span>
                  {locale === 'de'
                    ? '🔒 Lokal sperren (kein Tenuki)'
                    : locale === 'en'
                      ? '🔒 Lock Local Box (no tenuki)'
                      : '🔒 锁定局部区域（防脱先）'}
                </span>
              </label>
              {lockLocal && (
                <div className="flex items-center gap-1">
                  {([1, 2, 3] as const).map((pad) => (
                    <button
                      key={pad}
                      type="button"
                      disabled={batchRunning}
                      onClick={() => setLocalPadding(pad)}
                      className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        localPadding === pad
                          ? 'bg-emerald-700 text-white'
                          : 'bg-white text-emerald-900 hover:bg-emerald-100'
                      }`}
                    >
                      ±{pad}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Tsumego Frame Switch (makes outer enclosing wall alive so KataGo never attacks outer cuts!) */}
            {lockLocal && (
              <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-teal-200 bg-teal-50/70 px-2.5 py-1">
                <label className="flex cursor-pointer items-center gap-1.5 text-[11px] font-bold text-teal-950">
                  <input
                    type="checkbox"
                    checked={useTsumegoFrame}
                    disabled={batchRunning}
                    onChange={(e) => setUseTsumegoFrame(e.target.checked)}
                    className="accent-teal-700"
                  />
                  <span>
                    {locale === 'de'
                      ? '🧱 Tsumego-Rahmen (Außenwand sichern)'
                      : locale === 'en'
                        ? '🧱 Tsumego Frame (Safe Outer Wall)'
                        : '🧱 死活外围封墙（防攻外墙/断点）'}
                  </span>
                </label>
                {useTsumegoFrame && (
                  <div className="flex items-center gap-1">
                    {(
                      [
                        ['auto', locale === 'zh' ? '自动' : 'Auto'],
                        ['B', locale === 'zh' ? '黑墙' : 'B'],
                        ['W', locale === 'zh' ? '白墙' : 'W'],
                      ] as const
                    ).map(([val, lbl]) => (
                      <button
                        key={val}
                        type="button"
                        disabled={batchRunning}
                        onClick={() => setWallColor(val)}
                        className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-bold ${
                          wallColor === val
                            ? 'bg-teal-700 text-white'
                            : 'bg-white text-teal-900 hover:bg-teal-100'
                        }`}
                      >
                        {lbl}
                      </button>
                    ))}
                  </div>
                )}
              </div>
            )}

            {/* Stage-2 Deep Tsumego Tree Switch (refutes tempting wrongs + dual opponent defense) */}
            <div className="flex flex-wrap items-center gap-1.5 rounded-lg border border-indigo-200 bg-indigo-50/70 px-2.5 py-1">
              <label className="flex cursor-pointer items-center gap-1.5 text-[11px] font-bold text-indigo-950">
                <input
                  type="checkbox"
                  checked={expandTree}
                  disabled={batchRunning}
                  onChange={(e) => setExpandTree(e.target.checked)}
                  className="accent-indigo-700"
                />
                <span>
                  {locale === 'de'
                    ? '🌳 Tiefer Aufgabenbaum (Widerlegungen)'
                    : locale === 'en'
                      ? '🌳 Deep Tree (Wrong Refutations + 2x Defense)'
                      : '🌳 深度题树（错解精算反击 + 双抵抗）'}
                </span>
              </label>
              {expandTree && (
                <div className="flex items-center gap-1">
                  {([2, 3, 4] as const).map((cnt) => (
                    <button
                      key={cnt}
                      type="button"
                      disabled={batchRunning}
                      onClick={() => setWrongRefutationCount(cnt)}
                      className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        wrongRefutationCount === cnt
                          ? 'bg-indigo-700 text-white'
                          : 'bg-white text-indigo-900 hover:bg-indigo-100'
                      }`}
                    >
                      {locale === 'zh' ? `${cnt}错解` : `${cnt}W`}
                    </button>
                  ))}
                </div>
              )}
            </div>

            {/* Auto-Level Estimation Toggle (0 extra compute) */}
            <label className="flex cursor-pointer items-center gap-1.5 rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-[11px] font-bold text-stone-800">
              <input
                type="checkbox"
                checked={autoEstimateLevel}
                disabled={batchRunning}
                onChange={(e) => setAutoEstimateLevel(e.target.checked)}
                className="accent-stone-900"
              />
              <span>
                {locale === 'de'
                  ? '🎯 Level auto-schätzen'
                  : locale === 'en'
                    ? '🎯 Auto-tag Level'
                    : '🎯 KataGo 自动定级'}
              </span>
            </label>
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
              <>
                <button
                  type="button"
                  disabled={pendingCount === 0 || (!cpuReady && !gpuReady)}
                  onClick={() => void handleRunBatch()}
                  className="cursor-pointer rounded-lg bg-amber-600 px-3.5 py-1.5 text-xs font-bold text-white shadow-xs hover:bg-amber-700 disabled:opacity-40"
                >
                  {L.solveAllBtn} ({pendingCount})
                </button>
                {pendingCount > 10 && (
                  <button
                    type="button"
                    disabled={!cpuReady && !gpuReady}
                    onClick={() => void handleRunBatch({ maxCount: 10 })}
                    className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-xs font-bold text-amber-900 hover:bg-amber-100 disabled:opacity-40"
                  >
                    {locale === 'zh' ? '⚡ 先试跑 10 题' : '⚡ Solve Next 10'}
                  </button>
                )}
                {queueSearch.trim() &&
                  filteredQueueItems.some(
                    ({ it }) => it.status === 'pending' || it.status === 'error'
                  ) && (
                    <button
                      type="button"
                      disabled={!cpuReady && !gpuReady}
                      onClick={() => void handleRunBatch({ onlyFiltered: true })}
                      className="cursor-pointer rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-xs font-bold text-indigo-900 hover:bg-indigo-100 disabled:opacity-40"
                    >
                      {locale === 'zh'
                        ? `⚡ 跑当前筛选 (${filteredQueueItems.filter(({ it }) => it.status === 'pending' || it.status === 'error').length})`
                        : `⚡ Solve Filtered (${filteredQueueItems.filter(({ it }) => it.status === 'pending' || it.status === 'error').length})`}
                    </button>
                  )}
              </>
            )}

            <button
              type="button"
              disabled={solvedCount === 0 || batchRunning}
              onClick={() => handleExportCollection(true)}
              className="cursor-pointer rounded-lg bg-emerald-700 px-3.5 py-1.5 text-xs font-bold text-white hover:bg-emerald-800 disabled:opacity-40"
            >
              {L.exportSolvedBtn} ({solvedCount})
            </button>

            <button
              type="button"
              disabled={solvedCount === 0 || batchRunning}
              onClick={handleExportCollectionSgf}
              className="cursor-pointer rounded-lg border border-emerald-600 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-900 hover:bg-emerald-100 disabled:opacity-40"
            >
              {locale === 'zh'
                ? `📄 导出标准 SGF 题集 (${solvedCount})`
                : `📄 Export Solved SGF (${solvedCount})`}
            </button>

            <button
              type="button"
              disabled={items.length === 0 || batchRunning}
              onClick={() => handleExportCollection(false)}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
            >
              {L.exportAllBtn}
            </button>

            {items.length > 0 && !batchRunning && (
              <button
                type="button"
                onClick={() => {
                  setItems([]);
                  setSelectedId(null);
                  setFeedback(null);
                  setAutoSavedAt(null);
                  try {
                    window.localStorage.removeItem(CHECKPOINT_STORAGE_KEY);
                  } catch {
                    // ignore
                  }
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

        {backendMissingLocalLock && (
          <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-950">
            {locale === 'zh'
              ? '⚠️ 当前线上 Cloud Run KataGo 还是旧版本，尚未启用局部区域防脱先锁！请先在 Cloud Shell 重新部署一次 GPU/CPU 服务，再批量跑《官子谱》等局部死活题。'
              : '⚠️ Your deployed Cloud Run KataGo revision is older and did not enforce the local search box yet. Redeploy the Cloud Run GPU/CPU service so KataGo stays strictly inside the local region.'}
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

      {/* Main 2-Column Collection Workspace */}
      {items.length === 0 ? (
        <section className="rounded-2xl border border-dashed border-stone-300 bg-white px-6 py-14 text-center">
          <p className="text-sm font-medium text-stone-600">{L.emptyQueue}</p>
        </section>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[290px_minmax(0,1fr)]">
          {/* Left Book Chapter / Problem Index */}
          <aside className="rounded-2xl border border-stone-200 bg-white p-3 shadow-xs">
            <div className="mb-2 flex items-center justify-between px-1">
              <h3 className="text-xs font-bold uppercase tracking-wide text-stone-500">
                {L.queueTitle} ({solvedCount}/{items.length})
              </h3>
              {autoSavedAt && (
                <span className="text-[10px] font-medium text-emerald-700">
                  {locale === 'zh' ? '✓ 已自动暂存' : '✓ Auto-saved'}
                </span>
              )}
            </div>
            {comparisonStats.compared > 0 && (
              <div className="mb-2 flex items-center justify-between rounded-lg border border-indigo-200 bg-indigo-50 px-2.5 py-1.5 text-[11px] font-semibold text-indigo-950">
                <span>
                  {locale === 'zh'
                    ? `⚖️ 一致 ${comparisonStats.matched}/${comparisonStats.compared} (${Math.round((comparisonStats.matched / comparisonStats.compared) * 100)}%)`
                    : `⚖️ Match ${comparisonStats.matched}/${comparisonStats.compared}`}
                </span>
                {comparisonStats.diff > 0 && (
                  <button
                    type="button"
                    onClick={() =>
                      setQueueStatusFilter((f) => (f === 'diff' ? 'all' : 'diff'))
                    }
                    className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-bold ${
                      queueStatusFilter === 'diff'
                        ? 'bg-amber-600 text-white'
                        : 'bg-amber-100 text-amber-900 hover:bg-amber-200'
                    }`}
                  >
                    {locale === 'zh'
                      ? `差异 ${comparisonStats.diff}`
                      : `Diff ${comparisonStats.diff}`}
                  </button>
                )}
              </div>
            )}
            {(items.length > 15 || comparisonStats.compared > 0) && (
              <div className="mb-2 space-y-1.5">
                {items.length > 15 && (
                  <input
                    type="text"
                    value={queueSearch}
                    onChange={(e) => setQueueSearch(e.target.value)}
                    placeholder={
                      locale === 'zh'
                        ? '搜索卷号 / 题号（如 volume 1）…'
                        : 'Filter by volume / #…'
                    }
                    className="w-full rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1 text-[11px] text-stone-800 focus:border-stone-400 focus:bg-white focus:outline-none"
                  />
                )}
                <div className="flex gap-1 text-[10px] font-bold">
                  {(
                    [
                      ['all', locale === 'zh' ? '全部' : 'All'],
                      ['pending', locale === 'zh' ? '待标注' : 'Pending'],
                      ['solved', locale === 'zh' ? '已标注' : 'Solved'],
                      ...(comparisonStats.compared > 0
                        ? ([['diff', locale === 'zh' ? '有差异' : 'Diff']] as const)
                        : []),
                    ] as const
                  ).map(([val, lbl]) => (
                    <button
                      key={val}
                      type="button"
                      onClick={() => setQueueStatusFilter(val)}
                      className={`flex-1 cursor-pointer rounded py-0.5 ${
                        queueStatusFilter === val
                          ? 'bg-stone-900 text-white'
                          : 'bg-stone-100 text-stone-600 hover:bg-stone-200'
                      }`}
                    >
                      {lbl}
                    </button>
                  ))}
                </div>
              </div>
            )}
            <div className="max-h-[680px] space-y-1.5 overflow-y-auto pr-1">
              {filteredQueueItems.map(({ it, origIdx: idx }) => {
                const isSelected = activeItem?.parsed.id === it.parsed.id;
                const itemCmp =
                  it.candidates.length > 0 && it.parsed.originalBranches?.length
                    ? compareOriginalWithKataGo(
                        it.parsed.originalBranches,
                        it.candidates
                      ).verdict
                    : 'none';
                const badgeClass =
                  it.status === 'solved'
                    ? 'bg-emerald-100 text-emerald-800'
                    : it.status === 'solving'
                      ? 'bg-amber-100 text-amber-800 animate-pulse'
                      : it.status === 'error'
                        ? 'bg-red-100 text-red-800'
                        : 'bg-stone-100 text-stone-600';
                const badgeText =
                  it.status === 'solved'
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
                        #{idx + 1} · {it.title}
                      </p>
                      <div className="flex shrink-0 items-center gap-1">
                        {itemCmp === 'match' && (
                          <span
                            className="rounded-full bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800"
                            title="原 SGF 首手与 KataGo 一致"
                          >
                            =
                          </span>
                        )}
                        {itemCmp === 'diff' && (
                          <span
                            className="rounded-full bg-amber-100 px-1.5 py-0.5 text-[10px] font-bold text-amber-900"
                            title="原 SGF 首手与 KataGo 不同"
                          >
                            ≠
                          </span>
                        )}
                        <span
                          className={`shrink-0 rounded-full px-2 py-0.5 text-[10px] font-bold ${badgeClass}`}
                        >
                          {badgeText}
                        </span>
                      </div>
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[11px] text-stone-500">
                      <span>
                        {it.parsed.boardSize}×{it.parsed.boardSize} ·{' '}
                        {it.parsed.toPlay === 'B' ? '●' : '○'}{' '}
                        {it.parsed.toPlay === 'B'
                          ? L.blackToPlay
                          : L.whiteToPlay}
                        {it.levels[0] ? (
                          <span className="ml-1.5 rounded bg-stone-100 px-1 py-0.2 font-semibold text-stone-700">
                            {it.levels[0]}
                          </span>
                        ) : null}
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

          {/* Right Workspace: Board + KataGo Answers + Metadata */}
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
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setPickingBox((v) => !v);
                            setBoxAnchor(null);
                            if (!pickingBox) setShowFullBoard(true);
                          }}
                          className={`cursor-pointer rounded-md border px-2 py-1 text-[11px] font-semibold ${
                            pickingBox
                              ? 'border-emerald-700 bg-emerald-700 text-white'
                              : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
                          }`}
                        >
                          {pickingBox
                            ? locale === 'zh'
                              ? '点两角框选…'
                              : 'Click 2 corners…'
                            : locale === 'zh'
                              ? '📐 手动框局部'
                              : '📐 Draw Box'}
                        </button>
                        {activeItem.customFocusBox && (
                          <button
                            type="button"
                            onClick={() =>
                              updateItem(activeItem.parsed.id, (cur) => ({
                                ...cur,
                                customFocusBox: null,
                              }))
                            }
                            className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-1 text-[11px] font-semibold text-stone-600 hover:bg-stone-100"
                          >
                            {locale === 'zh' ? '重置框' : 'Reset Box'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setShowFullBoard((v) => !v)}
                          className="cursor-pointer rounded-md border border-stone-200 bg-stone-50 px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                        >
                          {showFullBoard ? L.autoCrop : L.fullBoard}
                        </button>
                      </>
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
                    focusBox={lockLocal ? activeFocusBox ?? null : null}
                    focusAnchor={pickingBox ? boxAnchor : null}
                    branchMarkers={pickingBox ? [] : branchMarkers}
                    moveNumbers={playbackSnapshot?.moveNumbers ?? []}
                    lastMove={playbackSnapshot?.lastMove ?? null}
                    interactive={pickingBox || activeItem.candidates.length > 0}
                    activeTool={pickingBox ? 'box' : undefined}
                    onPointAction={(x, y) => {
                      if (pickingBox) {
                        if (!boxAnchor) {
                          setBoxAnchor({ x, y });
                        } else {
                          const nextBox: FocusBox = {
                            minX: Math.min(boxAnchor.x, x),
                            maxX: Math.max(boxAnchor.x, x),
                            minY: Math.min(boxAnchor.y, y),
                            maxY: Math.max(boxAnchor.y, y),
                          };
                          updateItem(activeItem.parsed.id, (cur) => ({
                            ...cur,
                            customFocusBox: nextBox,
                          }));
                          setPickingBox(false);
                          setBoxAnchor(null);
                          setShowFullBoard(false);
                        }
                        return;
                      }
                      const idx = activeItem.candidates.findIndex(
                        (c) => c.x === x && c.y === y
                      );
                      if (idx >= 0) {
                        playStoneClick();
                        setActiveOrigBranchIdx(null);
                        setActiveCandIdx(idx);
                        setActiveVarIdx(0);
                        setPlayStep(1);
                      }
                    }}
                  />
                </div>

                {(activeCandidate || activeOrigBranch) && (
                  <div className="space-y-1.5 rounded-xl border border-stone-200 bg-stone-50 p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-stone-800">
                        {activeOrigBranch
                          ? `${locale === 'zh' ? '📖 原 SGF' : '📖 Original'} ${activeOrigBranch.label} · ${activeOrigBranch.firstGtp} (${playStep}/${activeVariationMoves.length})`
                          : `${String.fromCharCode(65 + (activeCandIdx ?? 0))} · ${activeCandidate?.gtp ?? ''} (${playStep}/${activeVariationMoves.length})`}
                      </span>
                      <div className="flex items-center gap-1.5">
                        {!activeOrigBranch &&
                          activeCandidate?.extraMoves &&
                          activeCandidate.extraMoves.length > 0 && (
                            <>
                              <button
                                type="button"
                                onClick={() => {
                                  setActiveVarIdx(0);
                                  setPlayStep(
                                    Math.min(playStep, activeCandidate.moves.length)
                                  );
                                }}
                                className={`cursor-pointer rounded px-2 py-0.5 text-[10px] font-bold ${
                                  activeVarIdx === 0
                                    ? 'bg-emerald-700 text-white'
                                    : 'bg-white text-stone-700 hover:bg-stone-200'
                                }`}
                              >
                                {locale === 'zh' ? '变化 1 (主防)' : 'Var 1'}
                              </button>
                              {activeCandidate.extraMoves.map((extra, eIdx) => (
                                <button
                                  key={eIdx}
                                  type="button"
                                  onClick={() => {
                                    setActiveVarIdx(eIdx + 1);
                                    setPlayStep(Math.min(Math.max(playStep, 2), extra.length));
                                  }}
                                  className={`cursor-pointer rounded px-2 py-0.5 text-[10px] font-bold ${
                                    activeVarIdx === eIdx + 1
                                      ? 'bg-indigo-700 text-white'
                                      : 'bg-white text-stone-700 hover:bg-stone-200'
                                  }`}
                                >
                                  {locale === 'zh'
                                    ? `变化 ${eIdx + 2} (次防)`
                                    : `Var ${eIdx + 2}`}
                                </button>
                              ))}
                            </>
                          )}
                        <button
                          type="button"
                          onClick={() => {
                            setActiveCandIdx(null);
                            setActiveOrigBranchIdx(null);
                            setActiveVarIdx(0);
                            setPlayStep(0);
                          }}
                          className="cursor-pointer rounded bg-stone-200 px-2 py-0.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-300"
                        >
                          {L.backToStart}
                        </button>
                      </div>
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
                        max={activeVariationMoves.length}
                        value={playStep}
                        onChange={(e) => {
                          playStoneClick();
                          setPlayStep(Number(e.target.value));
                        }}
                        className="flex-1 accent-stone-900"
                      />
                      <button
                        type="button"
                        disabled={playStep >= activeVariationMoves.length}
                        onClick={() => {
                          playStoneClick();
                          setPlayStep((s) =>
                            Math.min(activeVariationMoves.length, s + 1)
                          );
                        }}
                        className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-0.5 text-xs font-bold disabled:opacity-40"
                      >
                        ▶
                      </button>
                    </div>
                  </div>
                )}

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
                  {pendingCount > 1 && (
                    <button
                      type="button"
                      disabled={batchRunning || (!cpuReady && !gpuReady)}
                      onClick={() =>
                        void handleRunBatch(
                          pendingCount > 20 ? { maxCount: 10 } : undefined
                        )
                      }
                      className="cursor-pointer rounded-lg border border-amber-400 bg-amber-50 px-3 py-2 text-xs font-bold text-amber-900 hover:bg-amber-100 disabled:opacity-40"
                    >
                      {pendingCount > 20
                        ? locale === 'zh'
                          ? '⚡ 批量跑 10 题'
                          : '⚡ Batch 10'
                        : locale === 'zh'
                          ? `⚡ 批量跑全部 (${pendingCount})`
                          : `⚡ Batch All (${pendingCount})`}
                    </button>
                  )}
                </div>
              </div>

              {/* Right Details Column: Candidates + Tags */}
              <div className="space-y-4">
                <div className="space-y-2">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-bold text-stone-800">
                      {L.candidatesHeading}
                    </h3>
                    {activeItem.kataResult && (
                      <span className="text-[11px] font-medium text-stone-500">
                        {activeItem.kataResult.localRestricted ? '🔒 局部 · ' : ''}
                        {activeItem.kataResult.tsumegoFrameApplied
                          ? `🧱 ${activeItem.kataResult.wallColor === 'W' ? '白墙' : '黑墙'} · `
                          : ''}
                        {activeItem.kataResult.treeExpanded ? '🌳 深度树 · ' : ''}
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
                              setActiveOrigBranchIdx(null);
                              setActiveCandIdx(idx);
                              setActiveVarIdx(0);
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
                                {cand.deepRefuted && !isRight && (
                                  <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-bold text-rose-800">
                                    {locale === 'zh' ? '精算反击' : 'Refuted'}
                                  </span>
                                )}
                                {cand.extraMoves && cand.extraMoves.length > 0 && (
                                  <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800">
                                    {locale === 'zh'
                                      ? `含 ${cand.extraMoves.length + 1} 路变化`
                                      : `${cand.extraMoves.length + 1} vars`}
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

                {/* Side-by-Side Comparison: Original SGF Answers vs KataGo */}
                {activeItem.parsed.originalBranches &&
                  activeItem.parsed.originalBranches.length > 0 && (
                    <div className="space-y-2 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <h4 className="text-xs font-bold text-indigo-950">
                          {locale === 'zh'
                            ? `⚖️ 原 SGF 答案对照（共 ${activeItem.parsed.originalBranches.length} 条分支，点击棋盘演练）`
                            : `⚖️ Original SGF Answers (${activeItem.parsed.originalBranches.length} branches, click to replay)`}
                        </h4>
                        {activeComparison?.verdict === 'match' && (
                          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                            {locale === 'zh'
                              ? `✅ 首手一致（${activeComparison.originalPrimary?.firstGtp}）`
                              : `✅ Matches KataGo (${activeComparison.originalPrimary?.firstGtp})`}
                          </span>
                        )}
                        {activeComparison?.verdict === 'diff' && (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900">
                            {locale === 'zh'
                              ? `⚠️ 首手不同：原 ${activeComparison.originalPrimary?.firstGtp} ≠ KataGo ${activeItem.candidates[0]?.gtp ?? ''}${
                                  activeComparison.originalInKataCandidate
                                    ? `（原手亏 ${activeComparison.originalInKataCandidate.scoreDrop.toFixed(1)} 目）`
                                    : ''
                                }`
                              : `⚠️ Diff: Orig ${activeComparison.originalPrimary?.firstGtp} vs KataGo ${activeItem.candidates[0]?.gtp ?? ''}`}
                          </span>
                        )}
                      </div>

                      <div className="space-y-1">
                        {activeItem.parsed.originalBranches.map((ob, bIdx) => {
                          const isPreviewingOrig = activeOrigBranchIdx === bIdx;
                          return (
                            <div
                              key={`${ob.label}-${ob.firstGtp}`}
                              onClick={() => {
                                playStoneClick();
                                setActiveCandIdx(null);
                                setActiveVarIdx(0);
                                setActiveOrigBranchIdx(bIdx);
                                setPlayStep(Math.min(1, ob.moves.length));
                              }}
                              className={`cursor-pointer rounded-lg border px-2.5 py-1.5 transition ${
                                isPreviewingOrig
                                  ? 'border-indigo-700 bg-white shadow-xs'
                                  : 'border-indigo-100 bg-white/80 hover:bg-white'
                              }`}
                            >
                              <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                                <span
                                  className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                                    ob.hintOutcome === 'wrong'
                                      ? 'bg-rose-100 text-rose-800'
                                      : ob.hintOutcome === 'right'
                                        ? 'bg-emerald-100 text-emerald-800'
                                        : 'bg-stone-100 text-stone-700'
                                  }`}
                                >
                                  {locale === 'zh'
                                    ? ob.hintOutcome === 'wrong'
                                      ? '原·失败'
                                      : ob.hintOutcome === 'right'
                                        ? '原·正解'
                                        : `原·${ob.label}`
                                    : `Orig ${ob.label}`}
                                </span>
                                <span className="font-mono font-bold text-stone-900">
                                  {ob.firstGtp}
                                </span>
                                <span className="truncate font-mono text-[10px] text-stone-500">
                                  {ob.pv.join(' → ')}
                                </span>
                              </div>
                              {ob.comment && (
                                <p className="mt-0.5 line-clamp-2 text-[10px] text-stone-600">
                                  💬 {ob.comment}
                                </p>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  )}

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

                  <div className="space-y-1">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-[11px] font-bold text-stone-600">
                        {L.levelsLabel}
                      </span>
                      {activeItem.estimatedDifficulty && (
                        <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900">
                          🎯{' '}
                          {locale === 'zh'
                            ? `KataGo 建议：${t.common.puzzleLevels[activeItem.estimatedDifficulty.level]}（${activeItem.estimatedDifficulty.reasonZh}）`
                            : `KataGo est: ${t.common.puzzleLevels[activeItem.estimatedDifficulty.level]} (${activeItem.estimatedDifficulty.reasonEn})`}
                        </span>
                      )}
                    </div>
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
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => handleApplyTagsToAll(false)}
                        className="cursor-pointer rounded-lg border border-stone-300 bg-stone-50 px-3 py-1.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                      >
                        🏷️ {L.applyTagsAllBtn}
                      </button>
                      {(queueSearch.trim() || queueStatusFilter !== 'all') &&
                        filteredQueueItems.length > 0 &&
                        filteredQueueItems.length < items.length && (
                          <button
                            type="button"
                            onClick={() => handleApplyTagsToAll(true)}
                            className="cursor-pointer rounded-lg border border-indigo-300 bg-indigo-50 px-3 py-1.5 text-[11px] font-semibold text-indigo-900 hover:bg-indigo-100"
                          >
                            🏷️{' '}
                            {locale === 'zh'
                              ? `仅套用到当前筛选 (${filteredQueueItems.length} 题)`
                              : `Apply to filtered (${filteredQueueItems.length})`}
                          </button>
                        )}
                    </div>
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
