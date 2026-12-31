import { useEffect, useMemo, useRef, useState, type ChangeEvent, type MouseEvent } from 'react';
import {
  AuthorGoBoard,
  computeCropBounds,
  type BoardBranchMarker,
  type BoardMoveNumber,
} from './AuthorGoBoard';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../context/LanguageContext';
import { replayVariationToStep } from '../lib/authorPlayback';
import { pointToGtp } from '../lib/candidateImport';
import { applyMove, createPosition, opposite, type StoneColor } from '../lib/goEngine';
import {
  PUZZLE_LEVELS,
  PUZZLE_STAGES,
  PUZZLE_TOPICS,
} from '../lib/puzzleTags';
import {
  buildCollectionExport,
  buildDraftFromSolvedCandidates,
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
  type OriginalSgfBranch,
  type ParsedSgfSolveItem,
} from '../lib/sgfAutoSolve';
import { playStoneClick } from '../lib/stoneSound';
import { saveBatchToPool } from '../services/poolService';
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
const PREFS_STORAGE_KEY = 'fwga_autosolve_prefs_v1';
const IDB_NAME = 'fwga_autosolve_db_v1';
const IDB_STORE = 'checkpoints';
const IDB_KEY = 'latest';

function openCheckpointDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || !('indexedDB' in window)) {
    return Promise.resolve(null);
  }
  return new Promise((resolve) => {
    try {
      const req = window.indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(IDB_STORE)) {
          db.createObjectStore(IDB_STORE);
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

async function loadCheckpointPayload(): Promise<unknown | null> {
  const db = await openCheckpointDb();
  if (db) {
    try {
      const fromIdb = await new Promise<unknown>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readonly');
        const req = tx.objectStore(IDB_STORE).get(IDB_KEY);
        req.onsuccess = () => resolve(req.result ?? null);
        req.onerror = () => resolve(null);
      });
      db.close();
      if (fromIdb) return fromIdb;
    } catch {
      db.close();
    }
  }
  try {
    const raw = window.localStorage.getItem(CHECKPOINT_STORAGE_KEY);
    return raw ? JSON.parse(raw) : null;
  } catch {
    return null;
  }
}

async function saveCheckpointPayload(payload: unknown): Promise<boolean> {
  const db = await openCheckpointDb();
  if (db) {
    try {
      const ok = await new Promise<boolean>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).put(payload, IDB_KEY);
        tx.oncomplete = () => resolve(true);
        tx.onerror = () => resolve(false);
        tx.onabort = () => resolve(false);
      });
      db.close();
      if (ok) {
        try {
          window.localStorage.removeItem(CHECKPOINT_STORAGE_KEY);
        } catch {
          // ignore cleanup failure
        }
        return true;
      }
    } catch {
      db.close();
    }
  }
  try {
    window.localStorage.setItem(CHECKPOINT_STORAGE_KEY, JSON.stringify(payload));
    return true;
  } catch {
    return false;
  }
}

async function clearCheckpointPayload(): Promise<void> {
  try {
    window.localStorage.removeItem(CHECKPOINT_STORAGE_KEY);
  } catch {
    // ignore
  }
  const db = await openCheckpointDb();
  if (db) {
    try {
      await new Promise<void>((resolve) => {
        const tx = db.transaction(IDB_STORE, 'readwrite');
        tx.objectStore(IDB_STORE).delete(IDB_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      });
    } catch {
      // ignore
    } finally {
      db.close();
    }
  }
}

interface SavedSolvePrefs {
  engineMode?: 'cpu' | 'gpu';
  gpuVisits?: 220 | 450 | 1000 | 3000;
  lockLocal?: boolean;
  localPadding?: 1 | 2 | 3;
  useTsumegoFrame?: boolean;
  wallColor?: 'auto' | 'B' | 'W';
  expandTree?: boolean;
  wrongRefutationCount?: 2 | 3 | 4;
}

function readSavedSolvePrefs(): SavedSolvePrefs {
  try {
    const raw = window.localStorage.getItem(PREFS_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? (parsed as SavedSolvePrefs) : {};
  } catch {
    return {};
  }
}

function recalculateCandidateDrops(
  cands: readonly AutoSolvedCandidate[]
): AutoSolvedCandidate[] {
  if (cands.length === 0) return [];
  const ref = cands.find((c) => c.outcome === 'right') ?? cands[0];
  return cands.map((c, idx) => {
    if (c === ref) {
      return { ...c, winrateDrop: 0, scoreDrop: 0 };
    }
    const winrateDrop = Math.max(0, Number((ref.winrate - c.winrate).toFixed(1)));
    const scoreDrop = Math.max(0, Number((ref.scoreLead - c.scoreLead).toFixed(1)));
    return {
      ...c,
      winrateDrop,
      scoreDrop,
      annotation:
        c.outcome === 'right' ? (idx === 0 ? 'best' : 'good') : 'bad',
    };
  });
}

async function readSgfFileWithEncoding(file: File): Promise<string> {
  const buf = await file.arrayBuffer();
  const utf8 = new TextDecoder('utf-8', { fatal: false }).decode(buf);
  const declaresGbk = /CA\[\s*(?:GB2312|GBK|GB18030)\s*\]/i.test(utf8);
  if (declaresGbk || utf8.includes('\uFFFD')) {
    try {
      return new TextDecoder('gb18030').decode(buf);
    } catch {
      return utf8;
    }
  }
  return utf8;
}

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
  const { firebaseUser } = useAuth();
  const { locale, t } = useI18n();
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const folderInputRef = useRef<HTMLInputElement | null>(null);
  const jsonResumeInputRef = useRef<HTMLInputElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const toolbarRef = useRef<HTMLDivElement | null>(null);
  const lastCheckedIdxRef = useRef<number | null>(null);

  const cpuReady = isCpuWhatIfConfigured();
  const gpuReady = isGpuWhatIfConfigured();
  const initialPrefs = useMemo(() => readSavedSolvePrefs(), []);
  // Classical books (官子谱, 玄玄棋经) benefit from GPU deep reading when available
  const [engineMode, setEngineMode] = useState<'cpu' | 'gpu'>(() => {
    if (initialPrefs.engineMode === 'cpu' && cpuReady) return 'cpu';
    if (initialPrefs.engineMode === 'gpu' && gpuReady) return 'gpu';
    return gpuReady ? 'gpu' : 'cpu';
  });
  const [gpuVisits, setGpuVisits] = useState<220 | 450 | 1000 | 3000>(() =>
    initialPrefs.gpuVisits === 220 ||
    initialPrefs.gpuVisits === 450 ||
    initialPrefs.gpuVisits === 1000 ||
    initialPrefs.gpuVisits === 3000
      ? initialPrefs.gpuVisits
      : 220
  );
  // Lock KataGo strictly inside the local tsumego box (prevents tenuki to empty corners on 19x19!)
  const [lockLocal, setLockLocal] = useState(() =>
    typeof initialPrefs.lockLocal === 'boolean' ? initialPrefs.lockLocal : true
  );
  const [localPadding, setLocalPadding] = useState<1 | 2 | 3>(() =>
    initialPrefs.localPadding === 1 ||
    initialPrefs.localPadding === 2 ||
    initialPrefs.localPadding === 3
      ? initialPrefs.localPadding
      : 1
  );
  // Liberty-safe Tsumego Frame: makes the outer enclosing wall 100% alive so KataGo won't attack outer cuts!
  const [useTsumegoFrame, setUseTsumegoFrame] = useState(() =>
    typeof initialPrefs.useTsumegoFrame === 'boolean'
      ? initialPrefs.useTsumegoFrame
      : true
  );
  const [wallColor, setWallColor] = useState<'auto' | 'B' | 'W'>(() =>
    initialPrefs.wallColor === 'auto' ||
    initialPrefs.wallColor === 'B' ||
    initialPrefs.wallColor === 'W'
      ? initialPrefs.wallColor
      : 'auto'
  );
  // Stage-2 Deep Tsumego Tree: refutes top 2-4 tempting wrong moves + extracts dual opponent defenses
  const [expandTree, setExpandTree] = useState(() =>
    typeof initialPrefs.expandTree === 'boolean'
      ? initialPrefs.expandTree
      : gpuReady
  );
  const [wrongRefutationCount, setWrongRefutationCount] = useState<2 | 3 | 4>(() =>
    initialPrefs.wrongRefutationCount === 2 ||
    initialPrefs.wrongRefutationCount === 3 ||
    initialPrefs.wrongRefutationCount === 4
      ? initialPrefs.wrongRefutationCount
      : 3
  );
  const [autoEstimateLevel, setAutoEstimateLevel] = useState(false);
  const [volumeLevelMap, setVolumeLevelMap] = useState<Record<string, PuzzleLevel>>({});
  const [rangeStart, setRangeStart] = useState(1);
  const [rangeEnd, setRangeEnd] = useState(100);
  const [rangeLevel, setRangeLevel] = useState<PuzzleLevel>('15k-9k');
  const [levelAppliedNotice, setLevelAppliedNotice] = useState<string | null>(null);
  const [pickingBox, setPickingBox] = useState(false);
  const [boxAnchor, setBoxAnchor] = useState<{ x: number; y: number } | null>(null);
  const [backendMissingLocalLock, setBackendMissingLocalLock] = useState(false);
  const [autoSavedAt, setAutoSavedAt] = useState<number | null>(null);
  const [checkpointSaveFailed, setCheckpointSaveFailed] = useState(false);

  // Clean collapsible drawers & unified dropdown menus
  const [openMenu, setOpenMenu] = useState<'none' | 'import' | 'export'>('none');
  const [showSettingsDrawer, setShowSettingsDrawer] = useState(false);
  const [showBookMeta, setShowBookMeta] = useState(false);
  const [showBatchLevelDrawer, setShowBatchLevelDrawer] = useState(false);
  const [detailTab, setDetailTab] = useState<'answers' | 'meta'>('answers');
  const [importingToPool, setImportingToPool] = useState(false);

  // Manual teacher variation recording (for adding/overriding answers when KataGo misses a move)
  const [recordingManual, setRecordingManual] = useState(false);
  const [manualMoves, setManualMoves] = useState<
    Array<{ x: number; y: number; color: StoneColor }>
  >([]);

  // Multi-select state for batch solving (supports re-running already solved items!)
  const [checkedIds, setCheckedIds] = useState<Set<string>>(() => new Set());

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

  // Persist user solve settings across page refreshes (never silently reset 1000v -> 220v!)
  useEffect(() => {
    try {
      const prefs: SavedSolvePrefs = {
        engineMode,
        gpuVisits,
        lockLocal,
        localPadding,
        useTsumegoFrame,
        wallColor,
        expandTree,
        wrongRefutationCount,
      };
      window.localStorage.setItem(PREFS_STORAGE_KEY, JSON.stringify(prefs));
    } catch {
      // ignore
    }
  }, [
    engineMode,
    gpuVisits,
    lockLocal,
    localPadding,
    useTsumegoFrame,
    wallColor,
    expandTree,
    wrongRefutationCount,
  ]);

  // Auto-restore checkpoint from IndexedDB (supports 3,000+ problems cleanly; migrates legacy localStorage)
  useEffect(() => {
    if (checkpointRestoredRef.current) return;
    let cancelled = false;
    void (async () => {
      try {
        const saved = (await loadCheckpointPayload()) as {
          collectionTitle?: string;
          collectionId?: string;
          collectionAuthor?: string;
          collectionDesc?: string;
          licenseScope?: CollectionLicenseScope;
          items?: AutoSolveQueueItem[];
        } | null;
        if (cancelled) return;
        checkpointRestoredRef.current = true;
        if (!saved || !Array.isArray(saved.items) || saved.items.length === 0) {
          return;
        }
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
        checkpointRestoredRef.current = true;
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [locale]);

  // Debounced async IndexedDB checkpoint save (handles 1,500+ problems without blocking UI or hitting 5MB localStorage wall)
  useEffect(() => {
    if (!checkpointRestoredRef.current) return;
    if (items.length === 0) return;
    let cancelled = false;
    const delayMs = batchRunning ? 1500 : 400;
    const timer = window.setTimeout(() => {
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
      void saveCheckpointPayload({
        collectionTitle,
        collectionId,
        collectionAuthor,
        collectionDesc,
        licenseScope,
        items: leanItems,
      }).then((ok) => {
        if (cancelled) return;
        if (ok) {
          setAutoSavedAt(Date.now());
          setCheckpointSaveFailed(false);
        } else {
          setAutoSavedAt(null);
          setCheckpointSaveFailed(true);
        }
      });
    }, delayMs);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [
    items,
    batchRunning,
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
    setRecordingManual(false);
    setManualMoves([]);
  }, [activeItem?.parsed.id]);

  useEffect(() => {
    return () => {
      abortRef.current?.abort();
    };
  }, []);

  // Close open toolbar dropdowns on outside click
  useEffect(() => {
    if (openMenu === 'none') return;
    function onDocClick(e: globalThis.MouseEvent) {
      if (toolbarRef.current && !toolbarRef.current.contains(e.target as Node)) {
        setOpenMenu('none');
      }
    }
    document.addEventListener('mousedown', onDocClick);
    return () => document.removeEventListener('mousedown', onDocClick);
  }, [openMenu]);

  // Keep checkedIds pruned if items are removed or cleared
  useEffect(() => {
    const valid = new Set(items.map((it) => it.parsed.id));
    setCheckedIds((prev) => {
      let changed = false;
      const next = new Set<string>();
      for (const id of prev) {
        if (valid.has(id)) next.add(id);
        else changed = true;
      }
      return changed ? next : prev;
    });
  }, [items]);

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

    // If workspace already has items, ask whether to replace (start new book) or append!
    let replaceExisting = false;
    if (items.length > 0) {
      replaceExisting = window.confirm(
        locale === 'zh'
          ? `当前工作台已有 ${items.length} 题（${collectionTitle.trim() || '未命名题集'}）。\n\n点「确定」：清空旧题并开一本新书（自动更新书名与编号）\n点「取消」：追加到当前题集末尾`
          : `Workspace already has ${items.length} problem(s).\n\nOK: Replace with a new book (auto-update title/ID)\nCancel: Append to current collection`
      );
    }

    const startingFresh = items.length === 0 || replaceExisting;
    let effectiveTitle = startingFresh ? '' : collectionTitle.trim();
    if (startingFresh) {
      setCollectionTitle('');
      setCollectionId('');
      setCollectionAuthor('');
      setCollectionDesc('');
      setVolumeLevelMap({});
      setCheckedIds(new Set());
    }

    // Auto-fill collection title from folder name when starting a fresh book
    if (!effectiveTitle) {
      const rel = (
        sgfFiles[0] as File & { webkitRelativePath?: string }
      ).webkitRelativePath;
      if (rel && rel.includes('/')) {
        effectiveTitle = rel.split('/')[0].trim();
        setCollectionTitle(effectiveTitle);
        setCollectionId(slugifyCollectionId(effectiveTitle));
      }
    }

    const added: AutoSolveQueueItem[] = [];
    const errors: string[] = [];
    const baseCount = startingFresh ? 0 : items.length;

    for (let i = 0; i < sgfFiles.length; i += 1) {
      const file = sgfFiles[i];
      const relName =
        (file as File & { webkitRelativePath?: string }).webkitRelativePath ||
        file.name;
      try {
        const text = await readSgfFileWithEncoding(file);
        const collectionResult = parseSgfCollectionText(relName, text);
        if (!effectiveTitle && collectionResult.collectionTitle) {
          effectiveTitle = collectionResult.collectionTitle;
          setCollectionTitle(effectiveTitle);
          setCollectionId(slugifyCollectionId(effectiveTitle));
        }
        if (
          (startingFresh || !collectionDesc.trim()) &&
          collectionResult.collectionDescription
        ) {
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

    // Fallback: infer book title from first problem's classical title (e.g. "官子谱上卷第1题" -> "官子谱")
    if (!effectiveTitle && added.length > 0) {
      const firstTitle = added[0].title.trim();
      const cnBookMatch = firstTitle.match(/^(.+?)(?:[上中下]卷|第\s*\d+\s*[卷册章题部])/);
      const inferred = cnBookMatch?.[1]?.trim() || firstTitle.slice(0, 32);
      if (inferred) {
        effectiveTitle = inferred;
        setCollectionTitle(inferred);
        setCollectionId(slugifyCollectionId(inferred));
      }
    }

    if (added.length > 0) {
      const volCounts = new Map<string, number>();
      for (const it of added) {
        const vk = extractVolumeKey(it.title, it.parsed.fileName);
        if (vk) volCounts.set(vk, (volCounts.get(vk) ?? 0) + 1);
      }
      if (volCounts.size >= 2) {
        const suggested = suggestLevelsForVolumes(
          Array.from(volCounts.keys()),
          effectiveTitle
        );
        setVolumeLevelMap((prev) =>
          startingFresh ? suggested : { ...suggested, ...prev }
        );
        // Apply progressive volume levels immediately & keep KataGo auto-level OFF so levels stay accurate!
        for (const it of added) {
          const vk = extractVolumeKey(it.title, it.parsed.fileName);
          if (vk && suggested[vk]) {
            it.levels = [suggested[vk]];
          }
        }
        setAutoEstimateLevel(false);
      }
      setItems((prev) => (startingFresh ? added : [...prev, ...added]));
      setSelectedId((prev) =>
        startingFresh ? added[0].parsed.id : prev ?? added[0].parsed.id
      );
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
            hasExistingBranches: Boolean(p.originalBranches?.length),
            existingMoveCount: p.originalBranches?.[0]?.moves.length ?? 0,
            ...(p.originalBranches?.length
              ? { originalBranches: p.originalBranches }
              : {}),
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
        localDepth: 24,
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
        18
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

  async function handleSolveCheckedOrActive() {
    if (batchRunning || (!cpuReady && !gpuReady)) return;

    const selectedTargets =
      checkedIds.size > 0
        ? items.filter((it) => checkedIds.has(it.parsed.id))
        : activeItem
          ? [activeItem]
          : [];

    if (selectedTargets.length === 0) return;

    // Single-item solve (fast path without full batch progress chrome when only 1 item)
    if (selectedTargets.length === 1 && checkedIds.size === 0) {
      await solveSingleItem(selectedTargets[0]);
      return;
    }

    const controller = new AbortController();
    abortRef.current = controller;
    setBatchRunning(true);
    setBatchProgress({ done: 0, total: selectedTargets.length });
    setFeedback(null);

    let okCount = 0;
    for (let i = 0; i < selectedTargets.length; i += 1) {
      if (controller.signal.aborted) break;
      const target = selectedTargets[i];
      setSelectedId(target.parsed.id);
      const ok = await solveSingleItem(target, controller.signal);
      if (ok) okCount += 1;
      setBatchProgress({ done: i + 1, total: selectedTargets.length });
    }

    setBatchRunning(false);
    setBatchProgress(null);
    abortRef.current = null;
    setFeedback(
      locale === 'zh'
        ? `批量解答完成：成功 ${okCount} / ${selectedTargets.length} 题。可点击右上角「导出」生成 Fun with Tsumego JSON 或 SGF。`
        : `Batch complete: solved ${okCount} / ${selectedTargets.length} problems.`
    );
  }

  function handleStopBatch() {
    abortRef.current?.abort();
  }

  function handleToggleCheck(
    itemId: string,
    filteredIdx: number,
    e: MouseEvent<HTMLInputElement>
  ) {
    e.stopPropagation();
    const isRange = e.shiftKey && lastCheckedIdxRef.current !== null;
    setCheckedIds((prev) => {
      const next = new Set(prev);
      if (isRange && lastCheckedIdxRef.current !== null) {
        const start = Math.min(lastCheckedIdxRef.current, filteredIdx);
        const end = Math.max(lastCheckedIdxRef.current, filteredIdx);
        const shouldCheck = !prev.has(itemId);
        for (let i = start; i <= end; i += 1) {
          const targetId = filteredQueueItems[i]?.it.parsed.id;
          if (!targetId) continue;
          if (shouldCheck) next.add(targetId);
          else next.delete(targetId);
        }
      } else {
        if (next.has(itemId)) next.delete(itemId);
        else next.add(itemId);
      }
      return next;
    });
    lastCheckedIdxRef.current = filteredIdx;
  }

  function handleSelectAllFiltered() {
    const visibleIds = filteredQueueItems.map(({ it }) => it.parsed.id);
    if (visibleIds.length === 0) return;
    const allChecked = visibleIds.every((id) => checkedIds.has(id));
    setCheckedIds((prev) => {
      const next = new Set(prev);
      for (const id of visibleIds) {
        if (allChecked) next.delete(id);
        else next.add(id);
      }
      return next;
    });
  }

  function handleSelectPendingFiltered() {
    const pendingVisible = filteredQueueItems
      .filter(({ it }) => it.status === 'pending' || it.status === 'error')
      .map(({ it }) => it.parsed.id);
    setCheckedIds(new Set(pendingVisible));
  }

  function handleSelectFirstN(n: number) {
    const slice = filteredQueueItems.slice(0, n).map(({ it }) => it.parsed.id);
    setCheckedIds(new Set(slice));
  }

  function handleClearSelection() {
    setCheckedIds(new Set());
    lastCheckedIdxRef.current = null;
  }

  async function handleImportToPool() {
    if (!firebaseUser?.uid || importingToPool) return;
    const indexedItems = items.map((it, origIdx) => ({ it, origIdx }));
    const poolCandidates =
      checkedIds.size > 0
        ? indexedItems.filter(
            ({ it }) => checkedIds.has(it.parsed.id) && it.candidates.length > 0
          )
        : activeItem && activeItem.candidates.length > 0
          ? [
              {
                it: activeItem,
                origIdx: Math.max(
                  0,
                  items.findIndex((x) => x.parsed.id === activeItem.parsed.id)
                ),
              },
            ]
          : [];

    if (poolCandidates.length === 0) {
      setFeedback(
        locale === 'zh'
          ? '请先选中（或打开）已解答的题目再导入学院题库池。'
          : 'Select or open at least one solved problem before importing to the Academy pool.'
      );
      return;
    }

    const cleanTitle =
      collectionTitle.trim() ||
      (locale === 'zh' ? '经典死活名谱' : 'Classical Tsumego Book');
    const cleanId = slugifyCollectionId(collectionId || cleanTitle);

    const confirmMsg =
      locale === 'zh'
        ? `确定将 ${poolCandidates.length} 道已标注题目作为独立题包「${cleanTitle}」收录到「1. 题库池 → 📚 经典死活名谱」吗？（不会与实战精选或学院原创混淆）`
        : `Import ${poolCandidates.length} solved problem(s) as independent pack "${cleanTitle}" into Classical Books?`;
    if (!window.confirm(confirmMsg)) return;

    setImportingToPool(true);
    try {
      const drafts = poolCandidates.map(({ it, origIdx }) =>
        buildDraftFromSolvedCandidates({
          item: it.parsed,
          candidates: it.candidates,
          kataResult: it.kataResult,
          title: it.title,
          objective: it.objective,
          levels: it.levels,
          stage: it.stage,
          topics: it.topics,
          customFocusBox: it.customFocusBox,
          collection: {
            id: cleanId,
            title: cleanTitle,
            author: collectionAuthor.trim() || undefined,
            index: origIdx + 1,
          },
          locale,
        })
      );
      const saved = await saveBatchToPool(drafts, firebaseUser.uid);
      setFeedback(
        locale === 'zh'
          ? `✅ 已将 ${saved} 道题目收录至「1. 题库池 → 📚 经典死活名谱」独立题包「${cleanTitle}」。`
          : `✅ Imported ${saved} problem(s) into Classical Books pack "${cleanTitle}".`
      );
    } catch (err: unknown) {
      setFeedback(
        err instanceof Error ? err.message : 'Failed to import to Academy pool.'
      );
    } finally {
      setImportingToPool(false);
    }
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
    const targetItem = items.find((x) => x.parsed.id === itemId);
    const targetCand = targetItem?.candidates[candIdx];
    const nextOutcome: 'right' | 'wrong' =
      targetCand?.outcome === 'right' ? 'wrong' : 'right';
    updateItem(itemId, (cur) => {
      const next = cur.candidates.map((c, idx) => {
        if (idx !== candIdx) return c;
        return {
          ...c,
          outcome: nextOutcome,
          annotation:
            nextOutcome === 'right' ? ('good' as const) : ('bad' as const),
        };
      });
      return { ...cur, candidates: next };
    });
    if (targetCand) {
      setFeedback(
        locale === 'zh'
          ? `✓ 已将「${targetCand.gtp}」改为${nextOutcome === 'right' ? '正解' : '错解'}并自动保存。`
          : `✓ Marked ${targetCand.gtp} as ${nextOutcome} (auto-saved).`
      );
    }
  }

  function handlePromoteCandidate(itemId: string, candIdx: number) {
    if (candIdx <= 0) return;
    const targetItem = items.find((x) => x.parsed.id === itemId);
    const targetCand = targetItem?.candidates[candIdx];
    updateItem(itemId, (cur) => {
      const picked = cur.candidates[candIdx];
      if (!picked) return cur;
      const promoted: AutoSolvedCandidate = {
        ...picked,
        outcome: 'right',
        annotation: 'best',
      };
      const rest = cur.candidates.filter((_, idx) => idx !== candIdx);
      return {
        ...cur,
        candidates: recalculateCandidateDrops([promoted, ...rest]),
        status: 'solved',
      };
    });
    setActiveCandIdx(0);
    if (targetCand) {
      setFeedback(
        locale === 'zh'
          ? `✓ 已将「${targetCand.gtp}」设为第 1 正解并自动保存。`
          : `✓ Promoted ${targetCand.gtp} to #1 right move (auto-saved).`
      );
    }
  }

  function handleRemoveCandidate(itemId: string, candIdx: number) {
    const targetItem = items.find((x) => x.parsed.id === itemId);
    const removed = targetItem?.candidates[candIdx];
    updateItem(itemId, (cur) => {
      const remaining = recalculateCandidateDrops(
        cur.candidates.filter((_, idx) => idx !== candIdx)
      );
      return {
        ...cur,
        candidates: remaining,
        status: remaining.length > 0 ? cur.status : 'pending',
      };
    });
    setActiveCandIdx(null);
    setPlayStep(0);
    if (removed) {
      setFeedback(
        locale === 'zh'
          ? `✓ 已删除答案「${removed.gtp}」并自动保存（导出 JSON / SGF 时已同步生效）。`
          : `✓ Deleted answer ${removed.gtp} (auto-saved).`
      );
    }
  }

  function handleManualBoardClick(x: number, y: number) {
    if (!activeItem) return;
    let pos = createPosition(activeItem.parsed.boardSize, 0);
    for (const s of activeItem.parsed.stones) {
      pos.board[s.y][s.x] = s.color;
    }
    pos = { ...pos, toPlay: activeItem.parsed.toPlay };
    let nextColor: StoneColor = activeItem.parsed.toPlay;
    for (const mv of manualMoves) {
      try {
        pos = applyMove(
          pos,
          { type: 'play', x: mv.x, y: mv.y, color: mv.color },
          { allowResumeAfterPasses: true }
        );
        nextColor = opposite(mv.color);
      } catch {
        return;
      }
    }
    try {
      applyMove(
        pos,
        { type: 'play', x, y, color: nextColor },
        { allowResumeAfterPasses: true }
      );
      playStoneClick();
      setManualMoves((prev) => [...prev, { x, y, color: nextColor }]);
    } catch {
      // ignore occupied/suicide/ko click
    }
  }

  function handleSaveManualVariation(outcome: 'right' | 'wrong') {
    if (!activeItem || manualMoves.length === 0) return;
    const first = manualMoves[0];
    const pv = manualMoves.map((m) =>
      pointToGtp(m.x, m.y, activeItem.parsed.boardSize)
    );
    const manualCand: AutoSolvedCandidate = {
      id: `manual-${Date.now().toString(36)}-${pv[0]}`,
      gtp: pv[0],
      x: first.x,
      y: first.y,
      winrate: outcome === 'right' ? 99.0 : 5.0,
      scoreLead: outcome === 'right' ? 12.0 : -12.0,
      winrateDrop: outcome === 'right' ? 0 : 94.0,
      scoreDrop: outcome === 'right' ? 0 : 24.0,
      outcome,
      annotation: outcome === 'right' ? 'best' : 'bad',
      pv,
      moves: manualMoves.map((m) => ({ ...m })),
    };

    updateItem(activeItem.parsed.id, (cur) => {
      // Replace existing candidate on the exact same first coordinate if present
      const filtered = cur.candidates.filter(
        (c) => !(c.x === first.x && c.y === first.y)
      );
      const next = recalculateCandidateDrops(
        outcome === 'right' ? [manualCand, ...filtered] : [...filtered, manualCand]
      );
      return {
        ...cur,
        status: 'solved',
        errorMsg: null,
        candidates: next,
      };
    });

    setRecordingManual(false);
    setManualMoves([]);
    setActiveCandIdx(null);
    setPlayStep(0);
    setFeedback(
      locale === 'zh'
        ? `✓ 已人工录入${outcome === 'right' ? '正解' : '错解'}「${pv.join(' → ')}」并自动保存。`
        : `✓ Saved manual ${outcome} variation ${pv.join(' → ')} (auto-saved).`
    );
  }

  function handleAdoptOriginalBranch(
    branch: OriginalSgfBranch,
    outcome: 'right' | 'wrong'
  ) {
    if (!activeItem || branch.moves.length === 0) return;
    const first = branch.moves[0];
    const adopted: AutoSolvedCandidate = {
      id: `orig-${Date.now().toString(36)}-${branch.firstGtp}`,
      gtp: branch.firstGtp,
      x: first.x,
      y: first.y,
      winrate: outcome === 'right' ? 99.0 : 5.0,
      scoreLead: outcome === 'right' ? 12.0 : -12.0,
      winrateDrop: outcome === 'right' ? 0 : 94.0,
      scoreDrop: outcome === 'right' ? 0 : 24.0,
      outcome,
      annotation: outcome === 'right' ? 'best' : 'bad',
      pv: [...branch.pv],
      moves: branch.moves.map((m) => ({ ...m })),
    };

    updateItem(activeItem.parsed.id, (cur) => {
      const filtered = cur.candidates.filter(
        (c) => !(c.x === first.x && c.y === first.y)
      );
      const next = recalculateCandidateDrops(
        outcome === 'right' ? [adopted, ...filtered] : [...filtered, adopted]
      );
      return {
        ...cur,
        status: 'solved',
        errorMsg: null,
        candidates: next,
      };
    });
    setActiveOrigBranchIdx(null);
    setActiveCandIdx(outcome === 'right' ? 0 : null);
    setActiveVarIdx(0);
    setPlayStep(0);
    setFeedback(
      locale === 'zh'
        ? `✓ 已采用原谱分支「${branch.firstGtp}」为${outcome === 'right' ? '第 1 正解' : '错解'}并自动保存。`
        : `✓ Adopted original branch ${branch.firstGtp} as ${outcome} (auto-saved).`
    );
  }

  function handleApplyTagsToScope(scope: 'all' | 'checked' | 'filtered') {
    if (!activeItem) return;
    const { levels, stage, topics } = activeItem;
    const targetIds =
      scope === 'checked'
        ? checkedIds
        : scope === 'filtered'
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
        ? `已将当前级别、阶段与知识点标签同步到 ${affected} 题。`
        : `Applied tags to ${affected} problem(s).`
    );
  }

  function handleApplyLevelToChecked() {
    if (checkedIds.size === 0) return;
    setItems((prev) =>
      prev.map((it) =>
        checkedIds.has(it.parsed.id) ? { ...it, levels: [rangeLevel] } : it
      )
    );
    setAutoEstimateLevel(false);
    const msg =
      locale === 'zh'
        ? `✓ 已将已选中的 ${checkedIds.size} 题设为「${t.common.puzzleLevels[rangeLevel]}」`
        : `✓ Set ${checkedIds.size} selected problem(s) to ${t.common.puzzleLevels[rangeLevel]}`;
    setLevelAppliedNotice(msg);
    setFeedback(msg);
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
        detectedVolumes.map((v) => v.key),
        collectionTitle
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

  function handleApplyLevelToAll() {
    if (items.length === 0) return;
    setItems((prev) => prev.map((it) => ({ ...it, levels: [rangeLevel] })));
    setAutoEstimateLevel(false);
    const msg =
      locale === 'zh'
        ? `✓ 已一键将整本全部 ${items.length} 题设为「${t.common.puzzleLevels[rangeLevel]}」！`
        : `✓ Set all ${items.length} problem(s) to ${t.common.puzzleLevels[rangeLevel]}!`;
    setLevelAppliedNotice(msg);
    setFeedback(msg);
  }

  function handleApplyProgressiveBands(preset: 'kyu_to_dan' | 'classical_dan') {
    const total = items.length;
    if (total < 2) return;
    const bands: PuzzleLevel[] =
      preset === 'classical_dan'
        ? ['3k-1k', '1d-3d', '1d-3d', '4d+']
        : ['15k-9k', '8k-4k', '8k-4k', '3k-1k', '1d-3d', '4d+'];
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
        ? preset === 'classical_dan'
          ? `✓ 已按古谱高段渐进定级（3k → 4d+）完成全部 ${total} 题！`
          : `✓ 已按题序将全部 ${total} 题均分成 6 档渐进定级（15k → 4d+）！`
        : `✓ Applied progressive levels across all ${total} problems!`;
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
    if (recordingManual && manualMoves.length > 0) {
      const replayed = replayVariationToStep(
        activeItem.parsed.boardSize,
        activeItem.parsed.stones,
        activeItem.parsed.toPlay,
        manualMoves.map((m) => ({
          type: 'play' as const,
          x: m.x,
          y: m.y,
          color: m.color,
        })),
        manualMoves.length
      );
      const moveNumbers: BoardMoveNumber[] = manualMoves.map((m, idx) => ({
        x: m.x,
        y: m.y,
        num: idx + 1,
      }));
      return {
        stones: replayed.stones,
        lastMove: replayed.lastMove,
        moveNumbers,
      };
    }
    if ((!activeCandidate && !activeOrigBranch) || playStep <= 0) {
      return {
        stones: activeItem.parsed.stones,
        lastMove: null as { x: number; y: number } | null,
        moveNumbers: [] as BoardMoveNumber[],
      };
    }
    const movesToPlay = activeVariationMoves.slice(0, playStep);
    const replayStartColor =
      movesToPlay[0]?.color ?? activeItem.parsed.toPlay;
    const replayed = replayVariationToStep(
      activeItem.parsed.boardSize,
      activeItem.parsed.stones,
      replayStartColor,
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
    recordingManual,
    manualMoves,
  ]);

  const branchMarkers: BoardBranchMarker[] = useMemo(() => {
    if (!activeItem || playStep > 0 || recordingManual) return [];
    const markers: BoardBranchMarker[] = activeItem.candidates.map((c, idx) => ({
      x: c.x,
      y: c.y,
      label: String.fromCharCode(65 + idx),
      outcome: c.outcome,
    }));
    // Also show original SGF's primary first move marker ("原") on the board if not already covered
    const orig = activeItem.parsed.originalBranches?.[0];
    if (
      orig &&
      !markers.some((m) => m.x === orig.firstX && m.y === orig.firstY)
    ) {
      markers.push({
        x: orig.firstX,
        y: orig.firstY,
        label: locale === 'zh' ? '原' : 'O',
        outcome: orig.hintOutcome === 'wrong' ? 'wrong' : 'right',
      });
    }
    return markers;
  }, [activeItem, playStep, recordingManual, locale]);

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

  const allFilteredChecked =
    filteredQueueItems.length > 0 &&
    filteredQueueItems.every(({ it }) => checkedIds.has(it.parsed.id));

  const checkedSolvedCount = useMemo(() => {
    if (checkedIds.size === 0) return activeItem?.candidates.length ? 1 : 0;
    return items.filter(
      (it) => checkedIds.has(it.parsed.id) && it.candidates.length > 0
    ).length;
  }, [checkedIds, items, activeItem]);

  const settingsSummary = useMemo(() => {
    const parts: string[] = [];
    parts.push(engineMode === 'gpu' ? `GPU ${gpuVisits}v` : 'CPU 60v');
    if (lockLocal) {
      parts.push(`±${localPadding}`);
      if (useTsumegoFrame) {
        const w =
          wallColor === 'auto'
            ? locale === 'zh'
              ? '封墙'
              : 'Frame'
            : wallColor === 'B'
              ? locale === 'zh'
                ? '黑墙'
                : 'B-Wall'
              : locale === 'zh'
                ? '白墙'
                : 'W-Wall';
        parts.push(w);
      }
    } else {
      parts.push(locale === 'zh' ? '全盘' : 'Full');
    }
    if (expandTree) {
      parts.push(locale === 'zh' ? `深度树(${wrongRefutationCount}错)` : `Tree(${wrongRefutationCount}W)`);
    }
    return parts.join(' · ');
  }, [
    engineMode,
    gpuVisits,
    lockLocal,
    localPadding,
    useTsumegoFrame,
    wallColor,
    expandTree,
    wrongRefutationCount,
    locale,
  ]);

  const primarySolveLabel = batchRunning
    ? `⏹ ${L.stopBtn}${batchProgress ? ` (${batchProgress.done}/${batchProgress.total})` : ''}`
    : checkedIds.size > 0
      ? locale === 'zh'
        ? `⚡ 一键解答选中 (${checkedIds.size})`
        : `⚡ Solve Selected (${checkedIds.size})`
      : activeItem?.status === 'solving'
        ? L.solvingBtn
        : locale === 'zh'
          ? '⚡ 一键解答当前题'
          : '⚡ Solve Current';

  return (
    <div className="space-y-3">
      {/* Hidden File Inputs */}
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

      {/* Unified Clean Top Action Bar */}
      <section
        ref={toolbarRef}
        className="rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-xs"
      >
        <div className="flex flex-wrap items-center justify-between gap-3">
          {/* Left: Clean Collection Identity */}
          <div className="flex min-w-0 items-center gap-2.5">
            <h2 className="truncate text-sm font-bold text-stone-900 sm:text-base">
              {collectionTitle.trim() ||
                (locale === 'zh' ? '题集标注工作台' : 'Tsumego Auto-Solve Studio')}
            </h2>
            {items.length > 0 && (
              <span className="shrink-0 rounded-full bg-stone-100 px-2.5 py-0.5 text-[11px] font-semibold text-stone-700">
                {solvedCount}/{items.length}
              </span>
            )}
            {autoSavedAt && !checkpointSaveFailed && (
              <span
                className="hidden shrink-0 text-[11px] font-medium text-emerald-700 sm:inline"
                title={locale === 'zh' ? '已自动暂存在本地浏览器（IndexedDB）' : 'Auto-saved locally'}
              >
                ✓ {locale === 'zh' ? '已暂存' : 'Saved'}
              </span>
            )}
            {checkpointSaveFailed && (
              <span
                className="shrink-0 rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900"
                title={
                  locale === 'zh'
                    ? '本地自动暂存失败，请点右上角「导出 → 保存进度存档 JSON」手动备份！'
                    : 'Local auto-save failed — export Progress JSON to back up!'
                }
              >
                ⚠️ {locale === 'zh' ? '请导出备份' : 'Export Backup'}
              </span>
            )}
            <button
              type="button"
              onClick={() => {
                setShowBookMeta((v) => !v);
                setOpenMenu('none');
              }}
              className={`shrink-0 cursor-pointer rounded-md px-2 py-1 text-[11px] font-semibold transition ${
                showBookMeta
                  ? 'bg-stone-900 text-white'
                  : 'text-stone-500 hover:bg-stone-100 hover:text-stone-800'
              }`}
            >
              ✏️ {locale === 'zh' ? '书目' : 'Info'}
            </button>
          </div>

          {/* Right: 4 Clean Controls (Import · Settings · Export · Primary Solve) */}
          <div className="flex flex-wrap items-center gap-2">
            {/* 1. Unified Import Dropdown */}
            <div className="relative">
              <button
                type="button"
                disabled={batchRunning}
                onClick={() =>
                  setOpenMenu((m) => (m === 'import' ? 'none' : 'import'))
                }
                className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs font-semibold text-stone-800 transition hover:bg-stone-50 disabled:opacity-40"
              >
                📥 {locale === 'zh' ? '导入' : 'Import'} ▾
              </button>
              {openMenu === 'import' && (
                <div className="absolute right-0 z-30 mt-1.5 w-56 rounded-xl border border-stone-200 bg-white p-1.5 shadow-lg">
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu('none');
                      folderInputRef.current?.click();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-stone-800 hover:bg-stone-100"
                  >
                    <span>📁</span>
                    <span>{locale === 'zh' ? '上传整个题集文件夹' : 'Upload SGF Folder'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu('none');
                      fileInputRef.current?.click();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-stone-800 hover:bg-stone-100"
                  >
                    <span>📄</span>
                    <span>{locale === 'zh' ? '上传 SGF 文件（多选）' : 'Upload SGF Files'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu('none');
                      setShowPasteBox((v) => !v);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-stone-800 hover:bg-stone-100"
                  >
                    <span>📋</span>
                    <span>{locale === 'zh' ? '粘贴 SGF 内容' : 'Paste SGF Text'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu('none');
                      jsonResumeInputRef.current?.click();
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-sky-900 hover:bg-sky-50"
                  >
                    <span>🔄</span>
                    <span>{locale === 'zh' ? '导入 JSON（进度 / 题包）' : 'Import JSON (Progress / Pack)'}</span>
                  </button>
                  {items.length > 0 && (
                    <>
                      <div className="my-1 border-t border-stone-100" />
                      <button
                        type="button"
                        onClick={() => {
                          setOpenMenu('none');
                          setItems([]);
                          setSelectedId(null);
                          setCheckedIds(new Set());
                          setCollectionTitle('');
                          setCollectionId('');
                          setCollectionAuthor('');
                          setCollectionDesc('');
                          setVolumeLevelMap({});
                          setLevelAppliedNotice(null);
                          setFeedback(null);
                          setAutoSavedAt(null);
                          setCheckpointSaveFailed(false);
                          void clearCheckpointPayload();
                        }}
                        className="flex w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 py-2 text-left text-xs font-medium text-red-600 hover:bg-red-50"
                      >
                        <span>🗑️</span>
                        <span>{L.clearBtn}</span>
                      </button>
                    </>
                  )}
                </div>
              )}
            </div>

            {/* 2. Collapsible Solve Settings Drawer Toggle */}
            <button
              type="button"
              onClick={() => {
                setShowSettingsDrawer((v) => !v);
                setOpenMenu('none');
              }}
              className={`flex cursor-pointer items-center gap-1.5 rounded-lg border px-3 py-1.5 text-xs font-semibold transition ${
                showSettingsDrawer
                  ? 'border-stone-900 bg-stone-900 text-white'
                  : 'border-stone-300 bg-white text-stone-800 hover:bg-stone-50'
              }`}
              title={locale === 'zh' ? '配置算力、外围封墙与变化树' : 'Configure engine, frame & tree'}
            >
              <span>⚙ {locale === 'zh' ? '解答设置' : 'Settings'}</span>
              <span
                className={`hidden text-[10px] font-medium xl:inline ${
                  showSettingsDrawer ? 'text-stone-300' : 'text-stone-500'
                }`}
              >
                ({settingsSummary})
              </span>
            </button>

            {/* 2.5 Prominent One-Click Batch Leveling Toggle */}
            {items.length > 0 && (
              <button
                type="button"
                disabled={batchRunning}
                onClick={() => {
                  setShowBatchLevelDrawer((v) => !v);
                  setOpenMenu('none');
                }}
                className={`cursor-pointer rounded-lg border px-3 py-1.5 text-xs font-bold transition disabled:opacity-40 ${
                  showBatchLevelDrawer
                    ? 'border-amber-600 bg-amber-600 text-white'
                    : 'border-amber-300 bg-amber-50 text-amber-950 hover:bg-amber-100'
                }`}
              >
                🏷 {locale === 'zh' ? '一键定级' : 'Batch Rank'}
              </button>
            )}

            {/* 3. Unified Export / Import-to-Pool Dropdown */}
            <div className="relative">
              <button
                type="button"
                disabled={items.length === 0 || batchRunning || importingToPool}
                onClick={() =>
                  setOpenMenu((m) => (m === 'export' ? 'none' : 'export'))
                }
                className="cursor-pointer rounded-lg border border-emerald-600 bg-emerald-50 px-3 py-1.5 text-xs font-bold text-emerald-900 transition hover:bg-emerald-100 disabled:opacity-40"
              >
                📤 {locale === 'zh' ? '导出' : 'Export'} ▾
              </button>
              {openMenu === 'export' && (
                <div className="absolute right-0 z-30 mt-1.5 w-72 rounded-xl border border-stone-200 bg-white p-1.5 shadow-lg">
                  <button
                    type="button"
                    disabled={solvedCount === 0}
                    onClick={() => {
                      setOpenMenu('none');
                      handleExportCollection(true);
                    }}
                    className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-emerald-50 disabled:opacity-40"
                  >
                    <span className="mt-0.5 text-sm">📦</span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-bold text-emerald-950">
                        {locale === 'zh'
                          ? `导出 Fun with Tsumego JSON (${solvedCount})`
                          : `Fun with Tsumego JSON (${solvedCount})`}
                      </p>
                      <p className="text-[10px] text-stone-500">
                        {locale === 'zh'
                          ? '原生数组格式 · 含级别段位与反击树 · 直接拖入 App'
                          : 'Canonical array with ranks & refutations'}
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={solvedCount === 0}
                    onClick={() => {
                      setOpenMenu('none');
                      handleExportCollectionSgf();
                    }}
                    className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-stone-100 disabled:opacity-40"
                  >
                    <span className="mt-0.5 text-sm">📄</span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-stone-900">
                        {locale === 'zh'
                          ? `导出标准 SGF 题集 (${solvedCount})`
                          : `Standard Multi-SGF (${solvedCount})`}
                      </p>
                      <p className="text-[10px] text-stone-500">
                        {locale === 'zh'
                          ? '体积最小 · 兼容 MultiGo / Sabaki'
                          : 'Compact FF[4] SGF for desktop editors'}
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setOpenMenu('none');
                      handleExportCollection(false);
                    }}
                    className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-stone-100"
                  >
                    <span className="mt-0.5 text-sm">💾</span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-stone-900">
                        {locale === 'zh'
                          ? `保存进度存档 JSON (${items.length})`
                          : `Save Progress JSON (${items.length})`}
                      </p>
                      <p className="text-[10px] text-stone-500">
                        {locale === 'zh'
                          ? '含未标注题目，下次可断点续跑'
                          : 'Full state to resume solving later'}
                      </p>
                    </div>
                  </button>
                  <div className="my-1 border-t border-stone-100" />
                  <button
                    type="button"
                    disabled={checkedSolvedCount === 0 || !firebaseUser?.uid}
                    onClick={() => {
                      setOpenMenu('none');
                      void handleImportToPool();
                    }}
                    className="flex w-full cursor-pointer items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-amber-50 disabled:opacity-40"
                  >
                    <span className="mt-0.5 text-sm">🏛️</span>
                    <div className="min-w-0 flex-1">
                      <p className="text-xs font-semibold text-amber-950">
                        {locale === 'zh'
                          ? checkedIds.size > 0
                            ? `将已选题目导入学院题库池 (${checkedSolvedCount})`
                            : '将当前题导入学院题库池'
                          : `Import into Academy Pool (${checkedSolvedCount})`}
                      </p>
                      <p className="text-[10px] text-stone-500">
                        {locale === 'zh'
                          ? '写入「1. 题库池」供课堂与讲义选用'
                          : 'Save solved puzzles into Academy pool'}
                      </p>
                    </div>
                  </button>
                </div>
              )}
            </div>

            {/* 4. Primary One-Click Solve CTA */}
            {batchRunning ? (
              <button
                type="button"
                onClick={handleStopBatch}
                className="cursor-pointer rounded-lg bg-red-600 px-4 py-1.5 text-xs font-bold text-white shadow-xs transition hover:bg-red-700"
              >
                {primarySolveLabel}
              </button>
            ) : (
              <button
                type="button"
                disabled={
                  (!cpuReady && !gpuReady) ||
                  (checkedIds.size === 0 && !activeItem) ||
                  activeItem?.status === 'solving'
                }
                onClick={() => void handleSolveCheckedOrActive()}
                className="cursor-pointer rounded-lg bg-amber-600 px-4 py-1.5 text-xs font-bold text-white shadow-xs transition hover:bg-amber-700 disabled:opacity-40"
              >
                {primarySolveLabel}
              </button>
            )}
          </div>
        </div>

        {/* Collapsible Drawer: Solve Settings */}
        {showSettingsDrawer && (
          <div className="mt-3 grid gap-3 rounded-xl border border-stone-200 bg-stone-50 p-3.5 sm:grid-cols-3">
            {/* Engine */}
            <div className="space-y-1.5">
              <p className="text-[11px] font-bold text-stone-700">
                {locale === 'zh' ? '1. 算力引擎' : '1. Engine'}
              </p>
              <div className="flex flex-wrap gap-1.5">
                <button
                  type="button"
                  disabled={!cpuReady || batchRunning}
                  onClick={() => setEngineMode('cpu')}
                  className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-semibold disabled:opacity-40 ${
                    engineMode === 'cpu'
                      ? 'border-stone-900 bg-stone-900 text-white'
                      : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  CPU 60v
                </button>
                <button
                  type="button"
                  disabled={!gpuReady || batchRunning}
                  onClick={() => {
                    setEngineMode('gpu');
                    setGpuVisits(220);
                  }}
                  className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-semibold disabled:opacity-40 ${
                    engineMode === 'gpu' && gpuVisits === 220
                      ? 'border-amber-600 bg-amber-600 text-white'
                      : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  GPU 220v
                </button>
                <button
                  type="button"
                  disabled={!gpuReady || batchRunning}
                  onClick={() => {
                    setEngineMode('gpu');
                    setGpuVisits(450);
                  }}
                  className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-semibold disabled:opacity-40 ${
                    engineMode === 'gpu' && gpuVisits === 450
                      ? 'border-amber-700 bg-amber-700 text-white'
                      : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  {locale === 'zh' ? 'GPU 450v 精算' : 'GPU 450v'}
                </button>
                <button
                  type="button"
                  disabled={!gpuReady || batchRunning}
                  onClick={() => {
                    setEngineMode('gpu');
                    setGpuVisits(1000);
                  }}
                  className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-semibold disabled:opacity-40 ${
                    engineMode === 'gpu' && gpuVisits === 1000
                      ? 'border-rose-700 bg-rose-700 text-white'
                      : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  {locale === 'zh' ? 'GPU 1000v 劫争/难题' : 'GPU 1000v'}
                </button>
                <button
                  type="button"
                  disabled={!gpuReady || batchRunning}
                  onClick={() => {
                    setEngineMode('gpu');
                    setGpuVisits(3000);
                  }}
                  className={`cursor-pointer rounded-lg border px-2.5 py-1 text-xs font-semibold disabled:opacity-40 ${
                    engineMode === 'gpu' && gpuVisits === 3000
                      ? 'border-purple-700 bg-purple-700 text-white'
                      : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  {locale === 'zh' ? 'GPU 3000v 古谱深算' : 'GPU 3000v'}
                </button>
              </div>
              <p className="text-[10px] text-stone-500">
                {locale === 'zh'
                  ? '常规古谱选 220v / 450v；复杂劫争与官子谱推荐 1000v；疑难古谱用 3000v 深算。'
                  : '220v/450v for standard tsumego; 1000v–3000v for deep ko & classical books.'}
              </p>
            </div>

            {/* Local Box & Tsumego Frame */}
            <div className="space-y-2">
              <p className="text-[11px] font-bold text-stone-700">
                {locale === 'zh' ? '2. 局部范围与外围封墙' : '2. Local Box & Tsumego Frame'}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-stone-800">
                  <input
                    type="checkbox"
                    checked={lockLocal}
                    disabled={batchRunning}
                    onChange={(e) => setLockLocal(e.target.checked)}
                    className="accent-stone-900"
                  />
                  <span>{locale === 'zh' ? '锁定局部' : 'Lock Local'}</span>
                </label>
                {lockLocal && (
                  <div className="inline-flex rounded-md border border-stone-300 bg-white p-0.5 text-[11px] font-semibold">
                    {([1, 2, 3] as const).map((pad) => (
                      <button
                        key={pad}
                        type="button"
                        disabled={batchRunning}
                        onClick={() => setLocalPadding(pad)}
                        className={`cursor-pointer rounded px-1.5 py-0.5 ${
                          localPadding === pad
                            ? 'bg-stone-900 text-white'
                            : 'text-stone-600 hover:bg-stone-100'
                        }`}
                      >
                        ±{pad}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              {lockLocal && (
                <div className="flex flex-wrap items-center gap-2">
                  <label className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-stone-800">
                    <input
                      type="checkbox"
                      checked={useTsumegoFrame}
                      disabled={batchRunning}
                      onChange={(e) => setUseTsumegoFrame(e.target.checked)}
                      className="accent-teal-700"
                    />
                    <span>{locale === 'zh' ? '死活外围封墙' : 'Tsumego Frame'}</span>
                  </label>
                  {useTsumegoFrame && (
                    <div className="inline-flex rounded-md border border-stone-300 bg-white p-0.5 text-[11px] font-semibold">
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
                          className={`cursor-pointer rounded px-1.5 py-0.5 ${
                            wallColor === val
                              ? 'bg-teal-700 text-white'
                              : 'text-stone-600 hover:bg-stone-100'
                          }`}
                        >
                          {lbl}
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              )}
            </div>

            {/* Deep Tree & Auto-Level */}
            <div className="space-y-2">
              <p className="text-[11px] font-bold text-stone-700">
                {locale === 'zh' ? '3. 变化树与定级' : '3. Tree & Level'}
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <label className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-stone-800">
                  <input
                    type="checkbox"
                    checked={expandTree}
                    disabled={batchRunning}
                    onChange={(e) => setExpandTree(e.target.checked)}
                    className="accent-indigo-700"
                  />
                  <span>{locale === 'zh' ? '深度题树' : 'Deep Tree'}</span>
                </label>
                {expandTree && (
                  <div className="inline-flex rounded-md border border-stone-300 bg-white p-0.5 text-[11px] font-semibold">
                    {([2, 3, 4] as const).map((cnt) => (
                      <button
                        key={cnt}
                        type="button"
                        disabled={batchRunning}
                        onClick={() => setWrongRefutationCount(cnt)}
                        className={`cursor-pointer rounded px-1.5 py-0.5 ${
                          wrongRefutationCount === cnt
                            ? 'bg-indigo-700 text-white'
                            : 'text-stone-600 hover:bg-stone-100'
                        }`}
                      >
                        {locale === 'zh' ? `${cnt}错解` : `${cnt}W`}
                      </button>
                    ))}
                  </div>
                )}
              </div>
              <label className="flex cursor-pointer items-center gap-1.5 text-xs font-medium text-stone-700">
                <input
                  type="checkbox"
                  checked={autoEstimateLevel}
                  disabled={batchRunning}
                  onChange={(e) => setAutoEstimateLevel(e.target.checked)}
                  className="accent-stone-900"
                />
                <span>
                  {locale === 'zh'
                    ? 'KataGo 自动定级（整本书建议关闭，改用按卷定级）'
                    : 'Auto-tag level with KataGo'}
                </span>
              </label>
            </div>
          </div>
        )}

        {/* Collapsible Drawer: Book / Collection Metadata */}
        {showBookMeta && (
          <div className="mt-3 grid gap-2.5 rounded-xl border border-stone-200 bg-stone-50 p-3 sm:grid-cols-2 lg:grid-cols-4">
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
                  if (
                    !collectionId ||
                    collectionId === slugifyCollectionId(collectionTitle)
                  ) {
                    setCollectionId(slugifyCollectionId(v));
                  }
                }}
                placeholder="碁经众妙 / 官子谱"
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
                placeholder="gokyo-shumyo"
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
                placeholder="林元美 / 过百龄"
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
        )}

        {/* Collapsible Paste SGF Box */}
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

        {/* Contextual Alerts (only shown when relevant) */}
        {!cpuReady && !gpuReady && (
          <div className="mt-3 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
            {L.noEngineWarn}
          </div>
        )}

        {backendMissingLocalLock && (
          <div className="mt-3 rounded-lg border border-amber-300 bg-amber-50 px-3 py-2 text-xs font-medium text-amber-950">
            {locale === 'zh'
              ? '⚠️ 线上 Cloud Run KataGo 还是旧版本，尚未启用局部锁与封墙，请先在 Cloud Shell 重新部署后端。'
              : '⚠️ Your deployed Cloud Run KataGo revision is older. Redeploy Cloud Run first.'}
          </div>
        )}

        {feedback && (
          <div className="mt-3 flex items-center justify-between gap-2 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2 text-xs font-medium text-emerald-900">
            <span>{feedback}</span>
            <button
              type="button"
              onClick={() => setFeedback(null)}
              className="shrink-0 cursor-pointer text-emerald-700 hover:text-emerald-950"
            >
              ✕
            </button>
          </div>
        )}
      </section>

      {/* Main 2-Column Studio Workspace */}
      {items.length === 0 ? (
        <section className="rounded-2xl border border-dashed border-stone-300 bg-white px-6 py-14 text-center">
          <p className="text-sm font-medium text-stone-600">{L.emptyQueue}</p>
          <div className="mt-4 flex flex-wrap justify-center gap-2">
            <button
              type="button"
              onClick={() => folderInputRef.current?.click()}
              className="cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800"
            >
              📁 {locale === 'zh' ? '上传题集文件夹' : 'Upload Folder'}
            </button>
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-4 py-2 text-xs font-semibold text-stone-800 hover:bg-stone-50"
            >
              📄 {locale === 'zh' ? '上传 SGF 文件' : 'Upload SGF'}
            </button>
            <button
              type="button"
              onClick={() => jsonResumeInputRef.current?.click()}
              className="cursor-pointer rounded-lg border border-stone-300 bg-white px-4 py-2 text-xs font-semibold text-stone-800 hover:bg-stone-50"
            >
              🔄 {locale === 'zh' ? '导入 JSON' : 'Import JSON'}
            </button>
          </div>
        </section>
      ) : (
        <div className="grid gap-4 lg:grid-cols-[310px_minmax(0,1fr)]">
          {/* Left Multi-Select Problem Queue */}
          <aside className="flex flex-col rounded-2xl border border-stone-200 bg-white p-3 shadow-xs">
            {/* Search & Compact Status Filter */}
            <div className="space-y-2">
              {items.length > 10 && (
                <input
                  type="text"
                  value={queueSearch}
                  onChange={(e) => setQueueSearch(e.target.value)}
                  placeholder={
                    locale === 'zh'
                      ? '搜索卷号 / 题号（如 problem 1-）…'
                      : 'Search chapter / #…'
                  }
                  className="w-full rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-xs text-stone-800 focus:border-stone-400 focus:bg-white focus:outline-none"
                />
              )}

              <div className="flex gap-1 text-[11px] font-semibold">
                {(
                  [
                    ['all', `${locale === 'zh' ? '全部' : 'All'} ${items.length}`],
                    ['pending', `${locale === 'zh' ? '待标' : 'Todo'} ${pendingCount}`],
                    ['solved', `${locale === 'zh' ? '已标' : 'Done'} ${solvedCount}`],
                    ...(comparisonStats.compared > 0
                      ? ([['diff', `${locale === 'zh' ? '差异' : 'Diff'} ${comparisonStats.diff}`]] as const)
                      : []),
                  ] as const
                ).map(([val, lbl]) => (
                  <button
                    key={val}
                    type="button"
                    onClick={() => setQueueStatusFilter(val)}
                    className={`flex-1 cursor-pointer rounded-md py-1 transition ${
                      queueStatusFilter === val
                        ? 'bg-stone-900 text-white'
                        : 'bg-stone-100 text-stone-600 hover:bg-stone-200'
                    }`}
                  >
                    {lbl}
                  </button>
                ))}
              </div>

              {/* Multi-Select & Batch Level Bar */}
              <div className="flex flex-wrap items-center justify-between gap-1.5 rounded-xl bg-stone-50 px-2.5 py-1.5 text-[11px]">
                <label className="flex cursor-pointer items-center gap-1.5 font-bold text-stone-800">
                  <input
                    type="checkbox"
                    checked={allFilteredChecked}
                    disabled={batchRunning || filteredQueueItems.length === 0}
                    onChange={handleSelectAllFiltered}
                    className="h-3.5 w-3.5 accent-amber-600"
                  />
                  <span>
                    {checkedIds.size > 0
                      ? locale === 'zh'
                        ? `已选 ${checkedIds.size}`
                        : `${checkedIds.size} sel`
                      : locale === 'zh'
                        ? '全选'
                        : 'All'}
                  </span>
                </label>

                <div className="flex items-center gap-1">
                  {pendingCount > 0 && (
                    <button
                      type="button"
                      disabled={batchRunning}
                      onClick={handleSelectPendingFiltered}
                      className="cursor-pointer rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-stone-700 ring-1 ring-stone-200 hover:bg-stone-100"
                    >
                      {locale === 'zh' ? '未标' : 'Todo'}
                    </button>
                  )}
                  {filteredQueueItems.length > 10 && (
                    <button
                      type="button"
                      disabled={batchRunning}
                      onClick={() => handleSelectFirstN(10)}
                      className="cursor-pointer rounded bg-white px-1.5 py-0.5 text-[10px] font-semibold text-stone-700 ring-1 ring-stone-200 hover:bg-stone-100"
                    >
                      {locale === 'zh' ? '前10' : 'Top10'}
                    </button>
                  )}
                  {checkedIds.size > 0 && (
                    <button
                      type="button"
                      disabled={batchRunning}
                      onClick={handleClearSelection}
                      className="cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-semibold text-stone-500 hover:bg-stone-200 hover:text-stone-800"
                    >
                      {locale === 'zh' ? '清空' : 'None'}
                    </button>
                  )}
                  {items.length >= 2 && (
                    <button
                      type="button"
                      onClick={() => setShowBatchLevelDrawer((v) => !v)}
                      className={`cursor-pointer rounded px-1.5 py-0.5 text-[10px] font-bold transition ${
                        showBatchLevelDrawer
                          ? 'bg-amber-600 text-white'
                          : 'bg-amber-100 text-amber-900 hover:bg-amber-200'
                      }`}
                    >
                      🏷 {locale === 'zh' ? '定级' : 'Rank'}
                    </button>
                  )}
                </div>
              </div>

              {/* Collapsible Batch Level Assigner (ALL 3 methods always accessible!) */}
              {showBatchLevelDrawer && items.length >= 1 && (
                <div className="space-y-2.5 rounded-xl border border-amber-200 bg-amber-50/80 p-2.5 text-[11px]">
                  {/* 1) One-click Whole Book / Selected Level */}
                  <div className="space-y-1.5 border-b border-amber-200/70 pb-2">
                    <p className="font-bold text-amber-950">
                      {locale === 'zh' ? '⚡ 一键批量定级' : '⚡ Quick Level Assign'}
                    </p>
                    <div className="flex flex-wrap items-center gap-1.5">
                      <select
                        value={rangeLevel}
                        onChange={(e) =>
                          setRangeLevel(e.target.value as PuzzleLevel)
                        }
                        className="rounded border border-amber-300 bg-white px-2 py-1 text-[11px] font-semibold text-stone-900"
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
                        onClick={handleApplyLevelToAll}
                        className="cursor-pointer rounded bg-amber-700 px-2 py-1 text-[10px] font-bold text-white hover:bg-amber-800"
                      >
                        {locale === 'zh'
                          ? `整本 (${items.length}题)`
                          : `All (${items.length})`}
                      </button>
                      {checkedIds.size > 0 && (
                        <button
                          type="button"
                          disabled={batchRunning}
                          onClick={handleApplyLevelToChecked}
                          className="cursor-pointer rounded bg-stone-900 px-2 py-1 text-[10px] font-bold text-white hover:bg-stone-800"
                        >
                          {locale === 'zh'
                            ? `已选 (${checkedIds.size}题)`
                            : `Selected (${checkedIds.size})`}
                        </button>
                      )}
                    </div>
                  </div>

                  {/* 2) Per-Volume / Per-Chapter (when detected) */}
                  {detectedVolumes.length >= 2 && (
                    <div className="space-y-1.5 border-b border-amber-200/70 pb-2">
                      <div className="flex items-center justify-between">
                        <span className="font-bold text-amber-950">
                          {locale === 'zh'
                            ? `按卷定级（${detectedVolumes.length} 卷）`
                            : `By Volume (${detectedVolumes.length})`}
                        </span>
                        <button
                          type="button"
                          disabled={batchRunning}
                          onClick={handleApplyVolumeLevels}
                          className="cursor-pointer rounded bg-amber-700 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-amber-800"
                        >
                          {locale === 'zh' ? '一键套用各卷' : 'Apply Volumes'}
                        </button>
                      </div>
                      <div className="grid grid-cols-2 gap-1.5">
                        {detectedVolumes.map((vol) => (
                          <div
                            key={vol.key}
                            className="rounded border border-amber-200 bg-white p-1.5"
                          >
                            <div className="flex items-center justify-between text-[10px] font-bold text-stone-700">
                              <span className="truncate capitalize">{vol.key}</span>
                              <span className="text-stone-400">{vol.count}</span>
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
                              className="mt-0.5 w-full rounded border border-stone-200 bg-stone-50 px-1 py-0.5 text-[10px] font-semibold text-stone-900"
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
                    </div>
                  )}

                  {/* 3) Progressive Bands & Custom #Range (ALWAYS available!) */}
                  {items.length >= 2 && (
                    <div className="space-y-1.5">
                      <div className="grid grid-cols-2 gap-1.5">
                        <button
                          type="button"
                          disabled={batchRunning}
                          onClick={() => handleApplyProgressiveBands('kyu_to_dan')}
                          className="cursor-pointer rounded-lg bg-amber-600 px-2 py-1.5 text-[10px] font-bold text-white hover:bg-amber-700"
                        >
                          ✨ {locale === 'zh' ? '均分 15k→4d+' : '15k → 4d+'}
                        </button>
                        <button
                          type="button"
                          disabled={batchRunning}
                          onClick={() => handleApplyProgressiveBands('classical_dan')}
                          className="cursor-pointer rounded-lg bg-stone-900 px-2 py-1.5 text-[10px] font-bold text-white hover:bg-stone-800"
                        >
                          ✨ {locale === 'zh' ? '古谱 3k→4d+' : '3k → 4d+'}
                        </button>
                      </div>
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="text-[10px] font-semibold text-stone-600">#</span>
                        <input
                          type="number"
                          min={1}
                          max={items.length}
                          value={rangeStart}
                          onChange={(e) => setRangeStart(Number(e.target.value))}
                          className="w-12 rounded border border-amber-300 bg-white px-1 py-0.5 text-center text-[11px] font-bold"
                        />
                        <span>～</span>
                        <input
                          type="number"
                          min={1}
                          max={items.length}
                          value={rangeEnd}
                          onChange={(e) => setRangeEnd(Number(e.target.value))}
                          className="w-12 rounded border border-amber-300 bg-white px-1 py-0.5 text-center text-[11px] font-bold"
                        />
                        <button
                          type="button"
                          disabled={batchRunning}
                          onClick={handleApplyRangeLevel}
                          className="cursor-pointer rounded bg-stone-900 px-2 py-0.5 text-[10px] font-bold text-white hover:bg-stone-800"
                        >
                          {locale === 'zh' ? '区间设级' : 'Set Range'}
                        </button>
                      </div>
                    </div>
                  )}

                  {/* Live Level Distribution */}
                  <div className="flex flex-wrap gap-1 border-t border-amber-200/70 pt-1.5 text-[10px]">
                    {levelDistribution.map(({ level, count }) => (
                      <span
                        key={level}
                        className="rounded-full bg-white px-1.5 py-0.5 font-semibold text-stone-700 ring-1 ring-amber-200"
                      >
                        {t.common.puzzleLevels[level]} {count}
                      </span>
                    ))}
                  </div>
                  {levelAppliedNotice && (
                    <p className="font-bold text-emerald-700">
                      {levelAppliedNotice}
                    </p>
                  )}
                </div>
              )}
            </div>

            {/* Problem List */}
            <div className="mt-2 max-h-[640px] space-y-1 overflow-y-auto pr-0.5">
              {filteredQueueItems.map(({ it, origIdx: idx }, fIdx) => {
                const isActive = activeItem?.parsed.id === it.parsed.id;
                const isChecked = checkedIds.has(it.parsed.id);
                const itemCmp =
                  it.candidates.length > 0 && it.parsed.originalBranches?.length
                    ? compareOriginalWithKataGo(
                        it.parsed.originalBranches,
                        it.candidates
                      ).verdict
                    : 'none';
                const statusDot =
                  it.status === 'solved'
                    ? 'bg-emerald-500'
                    : it.status === 'solving'
                      ? 'bg-amber-500 animate-pulse'
                      : it.status === 'error'
                        ? 'bg-red-500'
                        : 'bg-stone-300';

                return (
                  <div
                    key={it.parsed.id}
                    onClick={() => setSelectedId(it.parsed.id)}
                    className={`group flex cursor-pointer items-center gap-2 rounded-xl border px-2.5 py-2 transition ${
                      isActive
                        ? 'border-stone-900 bg-stone-50'
                        : isChecked
                          ? 'border-amber-300 bg-amber-50/40'
                          : 'border-transparent bg-white hover:border-stone-200 hover:bg-stone-50/60'
                    }`}
                  >
                    <input
                      type="checkbox"
                      checked={isChecked}
                      disabled={batchRunning}
                      onChange={() => {}}
                      onClick={(e) => handleToggleCheck(it.parsed.id, fIdx, e)}
                      title={
                        locale === 'zh'
                          ? '勾选批量解答（支持 Shift+点击连选）'
                          : 'Select for batch solve (Shift+click for range)'
                      }
                      className="h-3.5 w-3.5 shrink-0 cursor-pointer accent-amber-600"
                    />
                    <span
                      className={`h-2 w-2 shrink-0 rounded-full ${statusDot}`}
                      title={
                        it.status === 'solved'
                          ? L.statusSolved
                          : it.status === 'solving'
                            ? L.statusSolving
                            : it.status === 'error'
                              ? L.statusError
                              : L.statusPending
                      }
                    />
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold text-stone-900">
                        <span className="mr-1 font-mono text-[10px] text-stone-400">
                          #{idx + 1}
                        </span>
                        {it.title}
                      </p>
                      {it.errorMsg && (
                        <p className="truncate text-[10px] text-red-600">
                          {it.errorMsg}
                        </p>
                      )}
                    </div>
                    <div className="flex shrink-0 items-center gap-1 text-[10px]">
                      <span className="text-stone-500">
                        {it.parsed.toPlay === 'B' ? '●' : '○'}
                      </span>
                      {it.levels[0] && (
                        <span className="rounded bg-stone-100 px-1 py-0.5 font-medium text-stone-600">
                          {it.levels[0]}
                        </span>
                      )}
                      {itemCmp === 'diff' && (
                        <span
                          className="rounded bg-amber-100 px-1 py-0.5 font-bold text-amber-900"
                          title="与原 SGF 不同"
                        >
                          ≠
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={batchRunning}
                        onClick={(e) => {
                          e.stopPropagation();
                          setItems((prev) =>
                            prev.filter((x) => x.parsed.id !== it.parsed.id)
                          );
                        }}
                        className="cursor-pointer pl-0.5 text-stone-300 opacity-0 transition group-hover:opacity-100 hover:text-red-600 disabled:opacity-0"
                        title={L.deleteCand}
                      >
                        ✕
                      </button>
                    </div>
                  </div>
                );
              })}
            </div>
            <p className="mt-2 border-t border-stone-100 pt-1.5 text-center text-[10px] text-stone-400">
              {locale === 'zh'
                ? '提示：勾选题目（支持 Shift 连选）后点右上角「一键解答选中」'
                : 'Tip: Check items (Shift+click for range) then click Solve Selected'}
            </p>
          </aside>

          {/* Right Workspace: Go Board + Calm 2-Tab Inspector */}
          {activeItem && (
            <section className="grid gap-5 rounded-2xl border border-stone-200 bg-white p-4 shadow-xs xl:grid-cols-[minmax(320px,450px)_minmax(0,1fr)]">
              {/* Board Column */}
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-md bg-stone-900 px-2 py-0.5 text-[11px] font-bold text-white">
                      {activeItem.parsed.boardSize}×{activeItem.parsed.boardSize}
                    </span>
                    <button
                      type="button"
                      disabled={batchRunning || activeItem.status === 'solving'}
                      onClick={() => handleFlipTurn(activeItem)}
                      className="cursor-pointer rounded-md border border-stone-200 bg-stone-50 px-2 py-0.5 text-xs font-semibold text-stone-800 hover:bg-stone-100 disabled:opacity-40"
                      title={L.flipTurnBtn}
                    >
                      {activeItem.parsed.toPlay === 'B'
                        ? `● ${L.blackToPlay}`
                        : `○ ${L.whiteToPlay}`}{' '}
                      ⇄
                    </button>
                  </div>

                  <div className="flex items-center gap-1">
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
                              : 'border-stone-200 bg-white text-stone-700 hover:bg-stone-50'
                          }`}
                        >
                          {pickingBox
                            ? locale === 'zh'
                              ? '点两角…'
                              : '2 corners…'
                            : locale === 'zh'
                              ? '📐 框局部'
                              : '📐 Box'}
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
                            className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-1 text-[11px] font-medium text-stone-600 hover:bg-stone-50"
                          >
                            {locale === 'zh' ? '重置' : 'Reset'}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setShowFullBoard((v) => !v)}
                          className="cursor-pointer rounded-md border border-stone-200 bg-white px-2 py-1 text-[11px] font-medium text-stone-700 hover:bg-stone-50"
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
                      #
                    </button>
                  </div>
                </div>

                <div className="mx-auto max-w-[440px]">
                  <AuthorGoBoard
                    boardSize={activeItem.parsed.boardSize}
                    stones={playbackSnapshot?.stones ?? activeItem.parsed.stones}
                    cropBounds={cropBounds}
                    focusBox={lockLocal ? activeFocusBox ?? null : null}
                    focusAnchor={pickingBox ? boxAnchor : null}
                    branchMarkers={pickingBox || recordingManual ? [] : branchMarkers}
                    moveNumbers={playbackSnapshot?.moveNumbers ?? []}
                    lastMove={playbackSnapshot?.lastMove ?? null}
                    interactive={
                      pickingBox ||
                      recordingManual ||
                      activeItem.candidates.length > 0 ||
                      Boolean(activeItem.parsed.originalBranches?.length)
                    }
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
                      if (recordingManual) {
                        handleManualBoardClick(x, y);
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
                        return;
                      }
                      const origIdx = (
                        activeItem.parsed.originalBranches ?? []
                      ).findIndex((b) => b.firstX === x && b.firstY === y);
                      if (origIdx >= 0) {
                        playStoneClick();
                        setActiveCandIdx(null);
                        setActiveVarIdx(0);
                        setActiveOrigBranchIdx(origIdx);
                        setPlayStep(1);
                      }
                    }}
                  />
                </div>

                {/* Manual Teacher Variation Recording Bar */}
                {recordingManual && (
                  <div className="space-y-2 rounded-xl border border-amber-300 bg-amber-50 p-2.5 text-xs">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="font-bold text-amber-950">
                        {locale === 'zh'
                          ? '✏️ 人工摆答案模式（直接在棋盘交替落子）'
                          : '✏️ Manual Recording (click board to play moves)'}
                      </span>
                      <span className="font-mono text-[11px] font-semibold text-amber-900">
                        {manualMoves.length > 0
                          ? manualMoves
                              .map((m) =>
                                pointToGtp(m.x, m.y, activeItem.parsed.boardSize)
                              )
                              .join(' → ')
                          : locale === 'zh'
                            ? '请落第 1 手…'
                            : 'Play move 1…'}
                      </span>
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-1.5">
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={manualMoves.length === 0}
                          onClick={() =>
                            setManualMoves((prev) => prev.slice(0, -1))
                          }
                          className="cursor-pointer rounded border border-amber-300 bg-white px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-40"
                        >
                          ↩ {locale === 'zh' ? '悔一手' : 'Undo'}
                        </button>
                        <button
                          type="button"
                          onClick={() => {
                            setRecordingManual(false);
                            setManualMoves([]);
                          }}
                          className="cursor-pointer rounded border border-stone-300 bg-white px-2 py-1 text-[11px] font-medium text-stone-600 hover:bg-stone-100"
                        >
                          {L.cancel}
                        </button>
                      </div>
                      <div className="flex items-center gap-1.5">
                        <button
                          type="button"
                          disabled={manualMoves.length === 0}
                          onClick={() => handleSaveManualVariation('wrong')}
                          className="cursor-pointer rounded-md bg-rose-500 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-rose-600 disabled:opacity-40"
                        >
                          ✕ {locale === 'zh' ? '存为错解' : 'Save Wrong'}
                        </button>
                        <button
                          type="button"
                          disabled={manualMoves.length === 0}
                          onClick={() => handleSaveManualVariation('right')}
                          className="cursor-pointer rounded-md bg-emerald-600 px-2.5 py-1 text-[11px] font-bold text-white hover:bg-emerald-700 disabled:opacity-40"
                        >
                          ✓ {locale === 'zh' ? '存为正解' : 'Save Right'}
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Branch Playback Slider (only shown while replaying a variation) */}
                {!recordingManual && (activeCandidate || activeOrigBranch) && (
                  <div className="space-y-1.5 rounded-xl border border-stone-200 bg-stone-50 p-2.5">
                    <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                      <span className="font-bold text-stone-800">
                        {activeOrigBranch
                          ? `📖 ${activeOrigBranch.label} · ${activeOrigBranch.firstGtp} (${playStep}/${activeVariationMoves.length})`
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
                                {locale === 'zh' ? '主防' : 'Var 1'}
                              </button>
                              {activeCandidate.extraMoves.map((extra, eIdx) => (
                                <button
                                  key={eIdx}
                                  type="button"
                                  onClick={() => {
                                    setActiveVarIdx(eIdx + 1);
                                    setPlayStep(
                                      Math.min(Math.max(playStep, 2), extra.length)
                                    );
                                  }}
                                  className={`cursor-pointer rounded px-2 py-0.5 text-[10px] font-bold ${
                                    activeVarIdx === eIdx + 1
                                      ? 'bg-indigo-700 text-white'
                                      : 'bg-white text-stone-700 hover:bg-stone-200'
                                  }`}
                                >
                                  {locale === 'zh'
                                    ? `次防 ${eIdx + 2}`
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
              </div>

              {/* Right Calm 2-Tab Inspector */}
              <div className="flex flex-col space-y-3">
                {/* Clean Tab Switcher */}
                <div className="flex items-center justify-between gap-2 border-b border-stone-100 pb-2.5">
                  <div className="inline-flex rounded-lg bg-stone-100 p-0.5 text-xs font-semibold">
                    <button
                      type="button"
                      onClick={() => setDetailTab('answers')}
                      className={`cursor-pointer rounded-md px-3 py-1 transition ${
                        detailTab === 'answers'
                          ? 'bg-white text-stone-900 shadow-xs'
                          : 'text-stone-600 hover:text-stone-900'
                      }`}
                    >
                      {locale === 'zh'
                        ? `答案与变化树 (${activeItem.candidates.length})`
                        : `Answers (${activeItem.candidates.length})`}
                    </button>
                    <button
                      type="button"
                      onClick={() => setDetailTab('meta')}
                      className={`cursor-pointer rounded-md px-3 py-1 transition ${
                        detailTab === 'meta'
                          ? 'bg-white text-stone-900 shadow-xs'
                          : 'text-stone-600 hover:text-stone-900'
                      }`}
                    >
                      {locale === 'zh' ? '题目与标签' : 'Details & Tags'}
                    </button>
                  </div>

                  {detailTab === 'answers' && (
                    <div className="flex items-center gap-2">
                      {activeItem.kataResult && (
                        <span className="hidden truncate text-[11px] font-medium text-stone-400 sm:inline">
                          {activeItem.kataResult.tsumegoFrameApplied
                            ? `🧱${activeItem.kataResult.wallColor === 'W' ? '白墙' : '黑墙'} · `
                            : ''}
                          {activeItem.kataResult.engine.toUpperCase()}{' '}
                          {activeItem.kataResult.visits}v ·{' '}
                          {(activeItem.kataResult.elapsedMs / 1000).toFixed(1)}s
                        </span>
                      )}
                      <button
                        type="button"
                        disabled={batchRunning}
                        onClick={() => {
                          setPickingBox(false);
                          setActiveCandIdx(null);
                          setActiveOrigBranchIdx(null);
                          setPlayStep(0);
                          setManualMoves([]);
                          setRecordingManual((v) => !v);
                        }}
                        className={`cursor-pointer rounded-md border px-2.5 py-1 text-[11px] font-semibold transition disabled:opacity-40 ${
                          recordingManual
                            ? 'border-amber-600 bg-amber-600 text-white'
                            : 'border-stone-300 bg-white text-stone-700 hover:bg-stone-50'
                        }`}
                      >
                        ✏️ {locale === 'zh' ? '人工录答案' : 'Add Move'}
                      </button>
                    </div>
                  )}
                </div>

                {detailTab === 'answers' ? (
                  <div className="space-y-3">
                    {activeItem.errorMsg && (
                      <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-700">
                        {activeItem.errorMsg}
                      </div>
                    )}

                    {activeItem.candidates.length === 0 ? (
                      <div className="rounded-xl border border-dashed border-stone-200 bg-stone-50/70 px-4 py-10 text-center">
                        <p className="text-xs text-stone-500">
                          {locale === 'zh'
                            ? '该题尚未解答。点击右上角「一键解答」或下方按钮立即计算。'
                            : 'Not solved yet. Click Solve to compute answers.'}
                        </p>
                        <button
                          type="button"
                          disabled={
                            batchRunning ||
                            activeItem.status === 'solving' ||
                            (!cpuReady && !gpuReady)
                          }
                          onClick={() => void solveSingleItem(activeItem)}
                          className="mt-3 cursor-pointer rounded-lg bg-amber-600 px-4 py-1.5 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-40"
                        >
                          {activeItem.status === 'solving'
                            ? L.solvingBtn
                            : L.solveOneBtn}
                        </button>
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {!activeItem.candidates.some((c) => c.outcome === 'right') && (
                          <div className="rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-[11px] font-semibold text-amber-950">
                            {locale === 'zh'
                              ? '⚠️ 当前没有标记为「✓ 正解」的招法——导出 Fun with Tsumego JSON 时会跳过此题，请保留或录入至少 1 个正解。'
                              : '⚠️ No move is marked Correct — this puzzle will be skipped on Fun with Tsumego export.'}
                          </div>
                        )}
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
                                    ? 'border-emerald-200/80 bg-emerald-50/40 hover:bg-emerald-50'
                                    : 'border-rose-200/80 bg-rose-50/30 hover:bg-rose-50'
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
                                  <span className="text-[11px] font-medium text-stone-600">
                                    {cand.winrate.toFixed(1)}% ·{' '}
                                    {cand.scoreLead >= 0 ? '+' : ''}
                                    {cand.scoreLead.toFixed(1)}
                                  </span>
                                  {idx > 0 && cand.scoreDrop > 0 && (
                                    <span className="text-[11px] text-rose-700">
                                      (-{cand.scoreDrop.toFixed(1)})
                                    </span>
                                  )}
                                  {cand.extraMoves && cand.extraMoves.length > 0 && (
                                    <span className="rounded bg-indigo-100 px-1.5 py-0.5 text-[10px] font-bold text-indigo-800">
                                      {cand.extraMoves.length + 1}
                                      {locale === 'zh' ? '变' : 'v'}
                                    </span>
                                  )}
                                </div>
                                <p className="mt-0.5 truncate font-mono text-[10px] text-stone-400">
                                  {cand.pv.join(' → ')}
                                </p>
                              </div>

                              <div className="flex items-center gap-1">
                                {idx > 0 && (
                                  <button
                                    type="button"
                                    onClick={(e) => {
                                      e.stopPropagation();
                                      handlePromoteCandidate(
                                        activeItem.parsed.id,
                                        idx
                                      );
                                    }}
                                    title={
                                      locale === 'zh'
                                        ? '设为第 1 正解并保存'
                                        : 'Set as #1 right move'
                                    }
                                    className="cursor-pointer rounded-md border border-stone-200 bg-white px-1.5 py-1 text-[11px] font-bold text-stone-500 hover:border-emerald-300 hover:bg-emerald-50 hover:text-emerald-700"
                                  >
                                    ↑
                                  </button>
                                )}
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
                                  title={
                                    locale === 'zh'
                                      ? '删除该答案并自动保存'
                                      : 'Delete this answer (auto-saved)'
                                  }
                                  className="cursor-pointer rounded-md border border-stone-200 bg-white px-1.5 py-1 text-[11px] font-semibold text-stone-500 hover:border-red-200 hover:bg-red-50 hover:text-red-600"
                                >
                                  {locale === 'zh' ? '删除' : '✕'}
                                </button>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}

                    {/* Original SGF Side-by-Side Comparison (only if SGF had branches) */}
                    {activeItem.parsed.originalBranches &&
                      activeItem.parsed.originalBranches.length > 0 && (
                        <div className="space-y-2 rounded-xl border border-indigo-200 bg-indigo-50/40 p-3">
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <h4 className="text-xs font-bold text-indigo-950">
                              {locale === 'zh'
                                ? `⚖️ 原 SGF 对照 (${activeItem.parsed.originalBranches.length} 分支)`
                                : `⚖️ Original SGF (${activeItem.parsed.originalBranches.length})`}
                            </h4>
                            {activeComparison?.verdict === 'match' && (
                              <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-800">
                                ✅ {activeComparison.originalPrimary?.firstGtp}
                              </span>
                            )}
                            {activeComparison?.verdict === 'diff' && (
                              <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[10px] font-bold text-amber-900">
                                ⚠️ {activeComparison.originalPrimary?.firstGtp} ≠{' '}
                                {activeItem.candidates[0]?.gtp ?? ''}
                              </span>
                            )}
                          </div>
                          <div className="space-y-1">
                            {activeItem.parsed.originalBranches.map((ob, bIdx) => {
                              const isPreviewingOrig = activeOrigBranchIdx === bIdx;
                              return (
                                <div
                                  key={`${bIdx}-${ob.firstGtp}`}
                                  onClick={() => {
                                    playStoneClick();
                                    setActiveCandIdx(null);
                                    setActiveVarIdx(0);
                                    setActiveOrigBranchIdx(bIdx);
                                    setPlayStep(Math.min(1, ob.moves.length));
                                  }}
                                  className={`cursor-pointer rounded-lg border px-2.5 py-1.5 transition ${
                                    isPreviewingOrig
                                      ? 'border-indigo-700 bg-white'
                                      : 'border-indigo-100 bg-white/80 hover:bg-white'
                                  }`}
                                >
                                  <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                                    <div className="flex min-w-0 flex-1 items-center gap-1.5">
                                      <span
                                        className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-bold ${
                                          ob.hintOutcome === 'wrong'
                                            ? 'bg-rose-100 text-rose-800'
                                            : ob.hintOutcome === 'right'
                                              ? 'bg-emerald-100 text-emerald-800'
                                              : 'bg-stone-100 text-stone-700'
                                        }`}
                                      >
                                        {ob.hintOutcome === 'wrong'
                                          ? '原·错'
                                          : ob.hintOutcome === 'right'
                                            ? '原·正'
                                            : ob.label}
                                      </span>
                                      <span className="shrink-0 font-mono font-bold text-stone-900">
                                        {ob.firstGtp}
                                      </span>
                                      <span className="truncate font-mono text-[10px] text-stone-500">
                                        {ob.pv.join(' → ')}
                                      </span>
                                    </div>
                                    <div className="flex shrink-0 items-center gap-1">
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleAdoptOriginalBranch(ob, 'right');
                                        }}
                                        title={
                                          locale === 'zh'
                                            ? '直接采用该原谱分支作为第 1 正解'
                                            : 'Adopt as #1 right move'
                                        }
                                        className="cursor-pointer rounded bg-emerald-600 px-1.5 py-0.5 text-[10px] font-bold text-white hover:bg-emerald-700"
                                      >
                                        {locale === 'zh' ? '采用正解' : 'Use ✓'}
                                      </button>
                                      <button
                                        type="button"
                                        onClick={(e) => {
                                          e.stopPropagation();
                                          handleAdoptOriginalBranch(ob, 'wrong');
                                        }}
                                        title={
                                          locale === 'zh'
                                            ? '直接采用该原谱分支作为错解反击图'
                                            : 'Adopt as wrong refutation'
                                        }
                                        className="cursor-pointer rounded border border-rose-300 bg-rose-50 px-1.5 py-0.5 text-[10px] font-bold text-rose-800 hover:bg-rose-100"
                                      >
                                        {locale === 'zh' ? '采用错解' : 'Use ✕'}
                                      </button>
                                    </div>
                                  </div>
                                  {ob.comment && (
                                    <p className="mt-0.5 line-clamp-2 text-[10px] text-stone-600">
                                      {ob.comment}
                                    </p>
                                  )}
                                </div>
                              );
                            })}
                          </div>
                        </div>
                      )}
                  </div>
                ) : (
                  /* Tab 2: Single Problem Details & Tags */
                  <div className="space-y-3.5">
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
                            {t.common.puzzleLevels[activeItem.estimatedDifficulty.level]}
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
                      <div className="flex flex-wrap gap-2 border-t border-stone-100 pt-3">
                        {checkedIds.size > 0 && (
                          <button
                            type="button"
                            onClick={() => handleApplyTagsToScope('checked')}
                            className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-3 py-1.5 text-[11px] font-semibold text-amber-950 hover:bg-amber-100"
                          >
                            🏷️{' '}
                            {locale === 'zh'
                              ? `套用到已选 (${checkedIds.size} 题)`
                              : `Apply to Selected (${checkedIds.size})`}
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => handleApplyTagsToScope('all')}
                          className="cursor-pointer rounded-lg border border-stone-300 bg-stone-50 px-3 py-1.5 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                        >
                          🏷️ {L.applyTagsAllBtn}
                        </button>
                      </div>
                    )}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      )}
    </div>
  );
}
