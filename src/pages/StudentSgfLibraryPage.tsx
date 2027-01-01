import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Link } from 'react-router-dom';
import { SgfReplayEditorModal } from '../components/SgfReplayEditorModal';
import { auth } from '../config/firebase';
import { SCALE_CONFIG } from '../config/scaleConfig';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import { buildZipBlob, triggerBlobDownload } from '../lib/zipExport';
import {
  addPreparedGameToClass,
  removePreparedGameFromClass,
  subscribeToClassesForUser,
} from '../services/classService';
import {
  addFeaturedGamesBatchToLecture,
  addFeaturedGameToLecture,
  listLectures,
  removeFeaturedGameFromLecture,
  type LectureDoc,
  type LectureFeaturedGameRef,
} from '../services/lectureService';
import {
  classifyMomentKind,
  extractGameIdFromSourceName,
  formatStudentSgfExportName,
  getExportableGameSgf,
  getGameAnalysis,
  isCloudAutoAnalysisConfigured,
  listMergedGameAnalyses,
  listSavedStudentGames,
  mergeGameKeyMoments,
  parseKeyMomentsBundle,
  requestCloudAutoAnalysis,
  saveGameAnalysis,
  type GameAnalysisDoc,
  type GameKeyMoment,
} from '../services/gameAnalysisService';
import {
  deleteOriginalGame,
  extractSgfMetadata,
  listOriginalGames,
  parseOriginalGamesBundle,
  saveOriginalGamesBatch,
  toOriginalAnalysisId,
  toOriginalGameKey,
  updateOriginalGameMeta,
  type OriginalGameCategory,
  type OriginalGameDoc,
  type OriginalGameEntry,
} from '../services/originalGameService';
import type { ClassDoc } from '../types/models';
import type { GameDoc } from '../types/phase3';

function normalizeToken(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9\u4e00-\u9fff]+/g, '');
}

function formatLocalYmd(dt: Date): string {
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatUploadDateTime(ms: number | null): string {
  if (!ms) return '—';
  const dt = new Date(ms);
  const hh = String(dt.getHours()).padStart(2, '0');
  const mm = String(dt.getMinutes()).padStart(2, '0');
  return `${formatLocalYmd(dt)} ${hh}:${mm}`;
}

function formatDateShort(game: GameDoc): string {
  const dt =
    game.finishedAt?.toDate() ??
    game.updatedAt?.toDate() ??
    game.createdAt?.toDate();
  return dt ? formatLocalYmd(dt) : '—';
}

function formatOrigDate(orig: OriginalGameDoc): string {
  if (orig.date && orig.date.trim()) return orig.date.trim();
  const dt = orig.updatedAt?.toDate();
  return dt ? formatLocalYmd(dt) : '—';
}

interface UnifiedGameRow {
  /** Unique row selection ID (`game:<id>` or `orig:<gameKey>`) */
  rowKey: string;
  source: 'class_game' | 'original_doc';
  category: OriginalGameCategory;
  analysisId: string;
  blackName: string;
  whiteName: string;
  /** Real tournament / competition name from SGF EV/GN or teacher upload field (optional) */
  eventName: string | null;
  boardSize: number;
  resultLabel: string;
  isPendingVerdict: boolean;
  /** Game date (SGF DT or match date) */
  dateLabel: string;
  /** Exact upload / save timestamp in ms for filtering & sorting */
  uploadedAtMs: number | null;
  /** Local YYYY-MM-DD of uploadedAtMs for exact date filter matching */
  uploadedDateKey: string | null;
  /** Formatted upload time label (`YYYY-MM-DD HH:mm`) */
  uploadedAtLabel: string;
  subtitle: string;
  classId: string | null;
  sessionType: 'in_class' | 'after_class' | null;
  gameDoc?: GameDoc;
  origDoc?: OriginalGameDoc;
}

export function StudentSgfLibraryPage() {
  const { profile } = useAuth();
  const { locale, t } = useI18n();
  const lib = t.sgfLibrary;
  const isAdmin = profile?.role === 'admin';

  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [games, setGames] = useState<GameDoc[]>([]);
  const [originalGames, setOriginalGames] = useState<OriginalGameDoc[]>([]);
  const [analyses, setAnalyses] = useState<Map<string, GameAnalysisDoc>>(
    () => new Map()
  );
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Category tab: 学生棋谱 / 专业棋谱 / 老师棋谱
  const [activeCategory, setActiveCategory] =
    useState<OriginalGameCategory>('student');

  // Upload panel state
  const [showUploadPanel, setShowUploadPanel] = useState(false);
  const [uploadCategory, setUploadCategory] =
    useState<OriginalGameCategory>('pro');
  const [uploadEvent, setUploadEvent] = useState('');
  const [uploadDate, setUploadDate] = useState('');

  // Filters & sorting
  const [classFilter, setClassFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'unanalyzed' | 'analyzed' | 'pending_verdict'
  >('all');
  const [sessionFilter, setSessionFilter] = useState<
    'all' | 'in_class' | 'after_class'
  >('all');
  const [playerFilter, setPlayerFilter] = useState('all');
  const [uploadTimeFilter, setUploadTimeFilter] = useState<
    'all' | 'today' | '7d' | '30d' | 'date'
  >('all');
  const [uploadDateValue, setUploadDateValue] = useState('');
  const [sortBy, setSortBy] = useState<
    'upload_desc' | 'upload_asc' | 'player_asc'
  >('upload_desc');
  const [searchQuery, setSearchQuery] = useState('');

  // Multi-selection for batch ZIP export
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const uploadSgfInputRef = useRef<HTMLInputElement | null>(null);

  // Unified Dual-Board Replay & Per-Puzzle Tagging Workbench + Class Prep / Lecture Attach Modals
  const [lectures, setLectures] = useState<LectureDoc[]>([]);
  const [workbenchTarget, setWorkbenchTarget] = useState<{
    row: UnifiedGameRow;
    focusTagging: boolean;
  } | null>(null);
  const [classPrepAttachRow, setClassPrepAttachRow] =
    useState<UnifiedGameRow | null>(null);
  const [lectureAttachRow, setLectureAttachRow] =
    useState<UnifiedGameRow | null>(null);
  const [batchLectureModalOpen, setBatchLectureModalOpen] = useState(false);
  const [analyzingRows, setAnalyzingRows] = useState<
    Record<string, { startedAtMs: number; title: string }>
  >({});
  const [queuedRowKeys, setQueuedRowKeys] = useState<string[]>([]);
  const analysisQueueRef = useRef<UnifiedGameRow[]>([]);
  const activeGpuCountRef = useRef(0);
  const activeGpuKeysRef = useRef<Set<string>>(new Set());
  const [batchProgress, setBatchProgress] = useState<{
    total: number;
    done: number;
    failed: number;
  } | null>(null);
  const [localRowErrors, setLocalRowErrors] = useState<Record<string, string>>(
    {}
  );
  const [nowTickMs, setNowTickMs] = useState<number>(() => Date.now());
  const [lastAnalyzedSuccess, setLastAnalyzedSuccess] = useState<{
    row: UnifiedGameRow;
    momentsCount: number;
  } | null>(null);

  useEffect(() => {
    if (!profile) return;
    return subscribeToClassesForUser(
      profile,
      (list) => setClasses(list.filter((c) => !c.archived)),
      (err) => setError(err.message)
    );
  }, [profile]);

  useEffect(() => {
    if (!profile) return;
    let cancelled = false;
    listLectures()
      .then((list) => {
        if (!cancelled) setLectures(list);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [profile]);

  const classPrepCountByKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const cls of classes) {
      for (const pg of cls.preparedGames) {
        const k = `${pg.source}:${pg.refId}`;
        map.set(k, (map.get(k) ?? 0) + 1);
      }
    }
    return map;
  }, [classes]);

  const lectureCountByGameKey = useMemo(() => {
    const map = new Map<string, number>();
    for (const lec of lectures) {
      for (const fg of lec.featuredGames) {
        map.set(fg.gameKey, (map.get(fg.gameKey) ?? 0) + 1);
      }
    }
    return map;
  }, [lectures]);

  const classKey = useMemo(
    () =>
      profile?.role === 'admin'
        ? '__admin__'
        : classes
            .map((c) => c.id)
            .sort()
            .join(','),
    [profile?.role, classes]
  );

  // Spark-efficient single-doc refresh (1 read per job instead of 500-doc full scan!)
  const reloadSingleAnalyses = async (analysisIds: readonly string[]) => {
    const unique = Array.from(new Set(analysisIds.filter(Boolean)));
    if (unique.length === 0) return;
    try {
      const results = await Promise.all(
        unique.map(async (id) => ({ id, doc: await getGameAnalysis(id) }))
      );
      setAnalyses((prev) => {
        const next = new Map(prev);
        for (const { id, doc: fresh } of results) {
          if (fresh) next.set(id, fresh);
        }
        return next;
      });
    } catch {
      // keep existing state on transient poll hiccup
    }
  };

  // Live 1-second timer while any game is actively computing in this browser tab
  const activeAnalyzingCount = Object.keys(analyzingRows).length;
  useEffect(() => {
    if (activeAnalyzingCount === 0) return;
    setNowTickMs(Date.now());
    const id = window.setInterval(() => setNowTickMs(Date.now()), 1000);
    return () => window.clearInterval(id);
  }, [activeAnalyzingCount]);

  // Treat remote Firestore status === 'running' as stale after 4 minutes so a crashed job never locks the button forever
  const STALE_RUNNING_MS = 240_000;
  const isDocRemotelyRunning = (docItem: GameAnalysisDoc | undefined): boolean => {
    if (!docItem || docItem.status !== 'running') return false;
    const updatedMs = docItem.updatedAt?.toMillis();
    if (!updatedMs) return true;
    return Date.now() - updatedMs < STALE_RUNNING_MS;
  };
  const isDocStaleRunning = (docItem: GameAnalysisDoc | undefined): boolean => {
    if (!docItem || docItem.status !== 'running') return false;
    const updatedMs = docItem.updatedAt?.toMillis();
    if (!updatedMs) return false;
    return Date.now() - updatedMs >= STALE_RUNNING_MS;
  };

  // Auto-poll ONLY the specific running Firestore docs every 4s (1 read/job instead of full collection scan!)
  const remoteRunningIdsKey = useMemo(() => {
    const ids: string[] = [];
    for (const [id, docItem] of analyses.entries()) {
      if (isDocRemotelyRunning(docItem)) ids.push(id);
    }
    return ids.sort().join(',');
  }, [analyses]);

  useEffect(() => {
    if (!remoteRunningIdsKey || activeAnalyzingCount > 0) return;
    const ids = remoteRunningIdsKey.split(',').filter(Boolean);
    const id = window.setInterval(() => {
      void reloadSingleAnalyses(ids);
    }, 4000);
    return () => window.clearInterval(id);
  }, [remoteRunningIdsKey, activeAnalyzingCount]);

  const reloadLibrary = async () => {
    if (!profile) return;
    setLoading(true);
    setError(null);
    const classIds =
      profile.role === 'admin' ? undefined : classes.map((c) => c.id);
    try {
      const [gameList, origList, mergedRes] = await Promise.all([
        profile.role !== 'admin' && classes.length === 0
          ? Promise.resolve<GameDoc[]>([])
          : listSavedStudentGames(classIds),
        listOriginalGames(),
        listMergedGameAnalyses(),
      ]);
      setGames(gameList);
      setOriginalGames(origList);
      setAnalyses(mergedRes.analyses);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    if (!profile) return;
    let cancelled = false;
    setLoading(true);
    setError(null);
    const classIds =
      profile.role === 'admin' ? undefined : classes.map((c) => c.id);

    Promise.all([
      profile.role !== 'admin' && classes.length === 0
        ? Promise.resolve<GameDoc[]>([])
        : listSavedStudentGames(classIds),
      listOriginalGames(),
      listMergedGameAnalyses(),
    ])
      .then(([gameList, origList, mergedRes]) => {
        if (cancelled) return;
        setGames(gameList);
        setOriginalGames(origList);
        setAnalyses(mergedRes.analyses);
      })
      .catch((err) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [profile, classKey]);

  const classNameById = useMemo(() => {
    const map = new Map<string, string>();
    for (const c of classes) map.set(c.id, c.name);
    return map;
  }, [classes]);

  // Unified list across live student matches + uploaded originalGames (student / pro / teacher)
  const allRows = useMemo<UnifiedGameRow[]>(() => {
    const rows: UnifiedGameRow[] = [];
    for (const g of games) {
      const ts = g.finishedAt ?? g.updatedAt ?? g.createdAt;
      const uploadedAtMs = ts ? ts.toMillis() : null;
      rows.push({
        rowKey: `game:${g.id}`,
        source: 'class_game',
        category: 'student',
        analysisId: g.id,
        blackName: g.blackName || 'Black',
        whiteName: g.whiteName || 'White',
        eventName: null,
        boardSize: g.boardSize,
        resultLabel:
          g.result === 'Pending'
            ? t.games.pendingTeacherVerdict
            : g.result || '—',
        isPendingVerdict: g.result === 'Pending',
        dateLabel: formatDateShort(g),
        uploadedAtMs,
        uploadedDateKey: uploadedAtMs
          ? formatLocalYmd(new Date(uploadedAtMs))
          : null,
        uploadedAtLabel: formatUploadDateTime(uploadedAtMs),
        subtitle: classNameById.get(g.classId) || g.classId,
        classId: g.classId,
        sessionType: g.sessionType ?? 'after_class',
        gameDoc: g,
      });
    }
    for (const orig of originalGames) {
      const displayB =
        orig.blackName || orig.fileName.replace(/\.sgf$/i, '');
      const displayW = orig.whiteName || '';
      const uploadedAtMs = orig.updatedAt ? orig.updatedAt.toMillis() : null;
      rows.push({
        rowKey: `orig:${orig.gameKey}`,
        source: 'original_doc',
        category: orig.category,
        analysisId: toOriginalAnalysisId(orig.gameKey),
        blackName: displayB,
        whiteName: displayW,
        eventName: orig.event?.trim() || null,
        boardSize: orig.boardSize ?? 19,
        resultLabel: orig.result || '—',
        isPendingVerdict: false,
        dateLabel: formatOrigDate(orig),
        uploadedAtMs,
        uploadedDateKey: uploadedAtMs
          ? formatLocalYmd(new Date(uploadedAtMs))
          : null,
        uploadedAtLabel: formatUploadDateTime(uploadedAtMs),
        subtitle: orig.fileName,
        classId: null,
        sessionType: null,
        origDoc: orig,
      });
    }
    return rows;
  }, [games, originalGames, classNameById, t.games.pendingTeacherVerdict]);

  const categoryCounts = useMemo(() => {
    const counts: Record<OriginalGameCategory, number> = {
      student: 0,
      pro: 0,
      teacher: 0,
    };
    for (const r of allRows) counts[r.category] += 1;
    return counts;
  }, [allRows]);

  // Distinct player names in the active category tab for quick 1-click player filtering
  const playerOptions = useMemo(() => {
    const counts = new Map<string, number>();
    for (const r of allRows) {
      if (r.category !== activeCategory) continue;
      const b = r.blackName.trim();
      const w = r.whiteName.trim();
      if (b) counts.set(b, (counts.get(b) ?? 0) + 1);
      if (w && w !== b) counts.set(w, (counts.get(w) ?? 0) + 1);
    }
    return Array.from(counts.entries())
      .map(([name, count]) => ({ name, count }))
      .sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
  }, [allRows, activeCategory]);

  const hasActiveFilters =
    classFilter !== 'all' ||
    sessionFilter !== 'all' ||
    statusFilter !== 'all' ||
    playerFilter !== 'all' ||
    uploadTimeFilter !== 'all' ||
    searchQuery.trim() !== '';

  const resetAllFilters = () => {
    setClassFilter('all');
    setSessionFilter('all');
    setStatusFilter('all');
    setPlayerFilter('all');
    setUploadTimeFilter('all');
    setUploadDateValue('');
    setSearchQuery('');
  };

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    const todayKey = formatLocalYmd(new Date());
    const nowMs = Date.now();
    const sevenDaysMs = 7 * 24 * 60 * 60 * 1000;
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;

    const list = allRows.filter((row) => {
      if (row.category !== activeCategory) return false;
      if (activeCategory === 'student') {
        if (classFilter !== 'all' && row.classId !== classFilter) return false;
        if (sessionFilter !== 'all' && row.sessionType !== sessionFilter) {
          return false;
        }
      }
      if (playerFilter !== 'all') {
        if (
          row.blackName.trim() !== playerFilter &&
          row.whiteName.trim() !== playerFilter
        ) {
          return false;
        }
      }
      if (uploadTimeFilter !== 'all') {
        if (uploadTimeFilter === 'today') {
          if (row.uploadedDateKey !== todayKey) return false;
        } else if (uploadTimeFilter === '7d') {
          if (!row.uploadedAtMs || nowMs - row.uploadedAtMs > sevenDaysMs) {
            return false;
          }
        } else if (uploadTimeFilter === '30d') {
          if (!row.uploadedAtMs || nowMs - row.uploadedAtMs > thirtyDaysMs) {
            return false;
          }
        } else if (uploadTimeFilter === 'date' && uploadDateValue) {
          if (row.uploadedDateKey !== uploadDateValue) return false;
        }
      }
      const analysis = analyses.get(row.analysisId);
      const hasMoments = (analysis?.moments.length ?? 0) > 0;
      if (statusFilter === 'analyzed' && !hasMoments) return false;
      if (statusFilter === 'unanalyzed' && hasMoments) return false;
      if (statusFilter === 'pending_verdict' && !row.isPendingVerdict) {
        return false;
      }
      if (q) {
        const hay =
          `${row.blackName} ${row.whiteName} ${row.eventName ?? ''} ${row.subtitle} ${row.origDoc?.fileName ?? ''} ${row.dateLabel} ${row.uploadedAtLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });

    return list.sort((a, b) => {
      if (sortBy === 'player_asc') {
        return (
          a.blackName.localeCompare(b.blackName) ||
          a.whiteName.localeCompare(b.whiteName)
        );
      }
      const ta = a.uploadedAtMs ?? 0;
      const tb = b.uploadedAtMs ?? 0;
      if (sortBy === 'upload_asc') {
        return ta - tb || a.dateLabel.localeCompare(b.dateLabel);
      }
      return tb - ta || b.dateLabel.localeCompare(a.dateLabel);
    });
  }, [
    allRows,
    activeCategory,
    analyses,
    classFilter,
    sessionFilter,
    statusFilter,
    playerFilter,
    uploadTimeFilter,
    uploadDateValue,
    sortBy,
    searchQuery,
  ]);

  const toggleSelect = (rowKey: string) => {
    setSelectedKeys((prev) => {
      const next = new Set(prev);
      if (next.has(rowKey)) next.delete(rowKey);
      else next.add(rowKey);
      return next;
    });
  };

  const selectAllFiltered = () => {
    setSelectedKeys(new Set(filteredRows.map((r) => r.rowKey)));
  };

  const clearSelection = () => {
    setSelectedKeys(new Set());
  };

  const handleBatchExportZip = () => {
    const chosen = allRows.filter((r) => selectedKeys.has(r.rowKey));
    if (chosen.length === 0) return;
    setError(null);
    const usedNames = new Set<string>();
    const entries = chosen.map((row) => {
      let name =
        row.gameDoc
          ? formatStudentSgfExportName(row.gameDoc)
          : row.origDoc?.fileName.endsWith('.sgf')
            ? row.origDoc.fileName
            : `${row.origDoc?.fileName || row.rowKey}.sgf`;
      if (usedNames.has(name)) {
        name = name.replace(/\.sgf$/i, `_${usedNames.size}.sgf`);
      }
      usedNames.add(name);
      const content = row.gameDoc
        ? getExportableGameSgf(row.gameDoc)
        : row.origDoc?.sgf ?? '';
      return { name, content };
    });
    const zipBlob = buildZipBlob(entries);
    const today = new Date().toISOString().slice(0, 10);
    triggerBlobDownload(
      zipBlob,
      `academy_sgf_${activeCategory}_${today}_${chosen.length}.zip`
    );
    setNotice(fmt(lib.exportDoneNotice, { count: chosen.length }));
  };

  const handleSingleDownloadRow = (row: UnifiedGameRow) => {
    const sgf = row.gameDoc
      ? getExportableGameSgf(row.gameDoc)
      : row.origDoc?.sgf ?? '';
    const fileName = row.gameDoc
      ? formatStudentSgfExportName(row.gameDoc)
      : row.origDoc?.fileName.endsWith('.sgf')
        ? row.origDoc.fileName
        : `${row.origDoc?.fileName || 'game'}.sgf`;
    const blob = new Blob([sgf], { type: 'application/x-go-sgf' });
    triggerBlobDownload(blob, fileName);
  };

  // Upload one or more .sgf files OR Colab original_games_*.json bundles into the Original Game Library
  const handleUploadOriginalFiles = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0 || !profile) return;

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const entries: OriginalGameEntry[] = [];
      for (const file of files) {
        const text = await file.text();
        if (file.name.toLowerCase().endsWith('.json')) {
          const parsed = parseOriginalGamesBundle(text, uploadCategory);
          for (const item of parsed) {
            entries.push({
              ...item,
              category: uploadCategory,
              event: item.event || uploadEvent.trim() || undefined,
              date: item.date || uploadDate.trim() || undefined,
            });
          }
        } else {
          const meta = extractSgfMetadata(text, file.name, uploadCategory);
          entries.push({
            ...meta,
            event: meta.event || uploadEvent.trim() || undefined,
            date: meta.date || uploadDate.trim() || undefined,
          });
        }
      }

      if (entries.length === 0) {
        throw new Error(lib.uploadNoValidSgfError);
      }

      const savedCount = await saveOriginalGamesBatch(entries, profile.uid);
      setActiveCategory(uploadCategory);
      setUploadEvent('');
      setUploadDate('');
      setShowUploadPanel(false);
      await reloadLibrary();
      setNotice(fmt(lib.uploadDoneNotice, { count: savedCount }));
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Import annotated key-moments JSON (candidates_*.json / *_solved.json / puzzles_ready.json)
  // Matches BOTH class student games (`games/{id}`) AND Original Library games (`originalGames/{gameKey}`)!
  const handleImportMomentsJson = async (e: ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length === 0 || !profile) return;

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const gameById = new Map<string, GameDoc>();
      for (const g of games) gameById.set(g.id, g);

      const origByKey = new Map<string, OriginalGameDoc>();
      for (const orig of originalGames) origByKey.set(orig.gameKey, orig);

      const incomingByAnalysisId = new Map<
        string,
        { classId: string; moments: GameKeyMoment[] }
      >();

      for (const file of files) {
        const text = await file.text();
        const puzzles = parseKeyMomentsBundle(text);

        for (const p of puzzles) {
          const moveNum =
            typeof p.moveNumber === 'number' && p.moveNumber >= 1
              ? p.moveNumber
              : null;
          if (!moveNum) continue;

          // 1) Try matching in-app student match (`games/{id}`)
          let matchedGame: GameDoc | undefined;
          if (p.sourceGame) {
            const embeddedId = extractGameIdFromSourceName(p.sourceGame);
            if (embeddedId) {
              matchedGame = gameById.get(embeddedId);
            }
          }

          // 2) Try exact match against Original Library (`originalGames/{gameKey}`)
          let matchedOrig: OriginalGameDoc | undefined;
          if (!matchedGame && p.sourceGame) {
            const key = toOriginalGameKey(p.sourceGame);
            matchedOrig = origByKey.get(key);
          }

          // 3) Fallback player-name match against student matches, then original library
          if (!matchedGame && !matchedOrig && p.sourceGame) {
            const normSrc = normalizeToken(p.sourceGame);
            matchedGame = games.find((g) => {
              if (g.boardSize !== p.boardSize) return false;
              const bn = normalizeToken(g.blackName);
              const wn = normalizeToken(g.whiteName ?? '');
              return Boolean(
                bn && wn && normSrc.includes(bn) && normSrc.includes(wn)
              );
            });
            if (!matchedGame) {
              matchedOrig = originalGames.find((orig) => {
                if ((orig.boardSize ?? 19) !== p.boardSize) return false;
                const bn = normalizeToken(orig.blackName ?? '');
                const wn = normalizeToken(orig.whiteName ?? '');
                return Boolean(
                  bn && wn && normSrc.includes(bn) && normSrc.includes(wn)
                );
              });
            }
          }

          if (!matchedGame && !matchedOrig) continue;

          const analysisId = matchedGame
            ? matchedGame.id
            : toOriginalAnalysisId(matchedOrig!.gameKey);
          const classId = matchedGame ? matchedGame.classId : '';
          const category = matchedGame ? 'student' : matchedOrig!.category;

          const moment: GameKeyMoment = {
            moveNumber: moveNum,
            kind: classifyMomentKind(p),
            puzzle: {
              ...p,
              sourceCategory: category,
            },
            savedPoolId: null,
          };

          const bucket = incomingByAnalysisId.get(analysisId) ?? {
            classId,
            moments: [],
          };
          bucket.moments.push(moment);
          incomingByAnalysisId.set(analysisId, bucket);
        }
      }

      if (incomingByAnalysisId.size === 0) {
        setError(lib.importNoMatchError);
        return;
      }

      let totalMoments = 0;
      const nextMap = new Map(analyses);
      for (const [analysisId, bucket] of incomingByAnalysisId.entries()) {
        const prevDoc = nextMap.get(analysisId);
        const prev = prevDoc?.moments ?? [];
        const merged = mergeGameKeyMoments(prev, bucket.moments);
        await saveGameAnalysis({
          gameId: analysisId,
          classId: bucket.classId,
          moments: merged,
          actorUid: profile.uid,
        });
        nextMap.set(analysisId, {
          ...prevDoc,
          gameId: analysisId,
          classId: bucket.classId,
          moments: merged,
          hiddenMoveNumbers: prevDoc?.hiddenMoveNumbers ?? [],
          updatedBy: profile.uid,
          updatedAt: prevDoc?.updatedAt ?? null,
        });
        totalMoments += bucket.moments.length;
      }

      setAnalyses(nextMap);
      setNotice(
        fmt(lib.importDoneNotice, {
          games: incomingByAnalysisId.size,
          moments: totalMoments,
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleChangeCategory = async (
    orig: OriginalGameDoc,
    nextCategory: OriginalGameCategory
  ) => {
    if (!profile || orig.category === nextCategory) return;
    setBusy(true);
    setError(null);
    try {
      await updateOriginalGameMeta(
        orig.gameKey,
        { category: nextCategory },
        profile.uid
      );
      setOriginalGames((prev) =>
        prev.map((o) =>
          o.gameKey === orig.gameKey ? { ...o, category: nextCategory } : o
        )
      );
      setNotice(lib.categoryUpdatedNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteOriginal = async (orig: OriginalGameDoc) => {
    if (!window.confirm(lib.deleteConfirm)) return;
    setBusy(true);
    setError(null);
    try {
      await deleteOriginalGame(orig.gameKey);
      setOriginalGames((prev) =>
        prev.filter((o) => o.gameKey !== orig.gameKey)
      );
      setNotice(lib.deletedNotice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const getRowSgf = (row: UnifiedGameRow): string =>
    row.gameDoc ? getExportableGameSgf(row.gameDoc) : row.origDoc?.sgf ?? '';

  const getRowTitle = (row: UnifiedGameRow): string =>
    `${row.blackName}${row.whiteName ? ` vs ${row.whiteName}` : ''}${
      row.resultLabel && row.resultLabel !== '—' ? ` (${row.resultLabel})` : ''
    }`;

  const getRowSourceFileName = (row: UnifiedGameRow): string =>
    row.gameDoc
      ? formatStudentSgfExportName(row.gameDoc)
      : row.origDoc?.fileName ?? row.blackName;

  const getRowPrepRefId = (row: UnifiedGameRow): string =>
    row.source === 'class_game' ? row.gameDoc?.id ?? '' : row.origDoc?.gameKey ?? '';

  const getRowClassPrepCount = (row: UnifiedGameRow): number =>
    classPrepCountByKey.get(`${row.source}:${getRowPrepRefId(row)}`) ?? 0;

  const handleToggleClassPrepForClass = async (
    cls: ClassDoc,
    row: UnifiedGameRow
  ) => {
    const refId = getRowPrepRefId(row);
    if (!refId) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const already = cls.preparedGames.some(
        (g) => g.refId === refId && g.source === row.source
      );
      if (already) {
        await removePreparedGameFromClass(
          cls.id,
          cls.preparedGames,
          refId,
          row.source
        );
        setNotice(
          fmt(lib.removedFromClassPrepNotice, { className: cls.name })
        );
      } else {
        const displayTitle = `● ${row.blackName}${row.whiteName ? ` vs ○ ${row.whiteName}` : ''}`;
        await addPreparedGameToClass(cls.id, cls.preparedGames, {
          refId,
          source: row.source,
          category: row.category,
          title: displayTitle,
          eventName: row.eventName ?? undefined,
          result: row.resultLabel !== '—' ? row.resultLabel : undefined,
          fileName: getRowSourceFileName(row),
        });
        setNotice(
          fmt(lib.addedToClassPrepNotice, {
            title: displayTitle,
            className: cls.name,
          })
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleFeaturedInLecture = async (
    lec: LectureDoc,
    row: UnifiedGameRow
  ) => {
    if (
      row.source !== 'original_doc' ||
      !row.origDoc ||
      (row.category !== 'pro' && row.category !== 'teacher')
    ) {
      return;
    }
    const gameKey = row.origDoc.gameKey;
    const exists = lec.featuredGames.some((fg) => fg.gameKey === gameKey);
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      let nextFeatured;
      if (exists) {
        nextFeatured = await removeFeaturedGameFromLecture(lec, gameKey);
        setNotice(fmt(lib.removedFromLectureNotice, { lecture: lec.title }));
      } else {
        const displayTitle = `● ${row.blackName}${row.whiteName ? ` vs ○ ${row.whiteName}` : ''}`;
        nextFeatured = await addFeaturedGameToLecture(lec, {
          gameKey,
          category: row.category,
          title: displayTitle,
          eventName: row.eventName ?? undefined,
          result: row.resultLabel !== '—' ? row.resultLabel : undefined,
          fileName: row.origDoc.fileName,
        });
        setNotice(fmt(lib.addedToLectureNotice, { lecture: lec.title }));
      }
      setLectures((prev) =>
        prev.map((l) =>
          l.id === lec.id ? { ...l, featuredGames: nextFeatured } : l
        )
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  // Matches Cloud Run `--max-instances 2 --concurrency 1` so queuing 5-20 games NEVER hits 429/503 Failed to fetch!
  const { MAX_CONCURRENT_GPU_JOBS } = SCALE_CONFIG;

  const runSingleGpuJob = async (row: UnifiedGameRow) => {
    const rowTitle = getRowTitle(row);
    const startedAtMs = Date.now();
    activeGpuCountRef.current += 1;
    activeGpuKeysRef.current.add(row.rowKey);
    setNowTickMs(startedAtMs);
    setLocalRowErrors((prev) => {
      if (!(row.rowKey in prev)) return prev;
      const next = { ...prev };
      delete next[row.rowKey];
      return next;
    });
    setAnalyzingRows((prev) => ({
      ...prev,
      [row.rowKey]: { startedAtMs, title: rowTitle },
    }));

    try {
      const idToken = await auth?.currentUser?.getIdToken();
      if (!idToken) {
        throw new Error('Please sign in again before running auto-analysis.');
      }
      const res = await requestCloudAutoAnalysis({
        analysisId: row.analysisId,
        classId: row.classId ?? '',
        sgf: getRowSgf(row),
        category: row.category,
        maxMoments: 5,
        idToken,
      });
      if (!res.ok) {
        setNotice(lib.autoAnalyzeSetupHint);
        return;
      }
      await reloadSingleAnalyses([row.analysisId]);
      const found = res.momentsCount ?? 0;
      setBatchProgress((prev) =>
        prev ? { ...prev, done: prev.done + 1 } : null
      );
      if (found > 0) {
        setLastAnalyzedSuccess({ row, momentsCount: found });
      } else {
        setNotice(lib.autoAnalyzeZeroMomentsNotice);
      }
    } catch (err) {
      await reloadSingleAnalyses([row.analysisId]);
      setBatchProgress((prev) =>
        prev ? { ...prev, done: prev.done + 1, failed: prev.failed + 1 } : null
      );
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      setLocalRowErrors((prev) => ({ ...prev, [row.rowKey]: msg }));
    } finally {
      activeGpuCountRef.current = Math.max(0, activeGpuCountRef.current - 1);
      activeGpuKeysRef.current.delete(row.rowKey);
      setAnalyzingRows((prev) => {
        const next = { ...prev };
        delete next[row.rowKey];
        return next;
      });
      pumpAnalysisQueue();
    }
  };

  const pumpAnalysisQueue = () => {
    while (
      activeGpuCountRef.current < MAX_CONCURRENT_GPU_JOBS &&
      analysisQueueRef.current.length > 0
    ) {
      const nextRow = analysisQueueRef.current.shift()!;
      setQueuedRowKeys(analysisQueueRef.current.map((r) => r.rowKey));
      void runSingleGpuJob(nextRow);
    }
  };

  const handleCancelQueuedRow = (rowKey: string) => {
    analysisQueueRef.current = analysisQueueRef.current.filter(
      (r) => r.rowKey !== rowKey
    );
    setQueuedRowKeys(analysisQueueRef.current.map((r) => r.rowKey));
  };

  const handleOneClickAutoAnalyze = (row: UnifiedGameRow) => {
    if (!profile) return;
    setError(null);
    setNotice(null);

    if (!isCloudAutoAnalysisConfigured()) {
      setNotice(lib.autoAnalyzeSetupHint);
      return;
    }

    if (
      activeGpuKeysRef.current.has(row.rowKey) ||
      analysisQueueRef.current.some((r) => r.rowKey === row.rowKey)
    ) {
      return;
    }

    analysisQueueRef.current.push(row);
    setQueuedRowKeys(analysisQueueRef.current.map((r) => r.rowKey));
    pumpAnalysisQueue();
  };

  const selectedRows = useMemo(
    () => allRows.filter((row) => selectedKeys.has(row.rowKey)),
    [allRows, selectedKeys]
  );

  const selectedUnanalyzedRows = useMemo(() => {
    return selectedRows.filter((row) => {
      const analysis = analyses.get(row.analysisId);
      const hasMoments = (analysis?.moments.length ?? 0) > 0;
      return !hasMoments;
    });
  }, [selectedRows, analyses]);

  const selectedAnalyzedRows = useMemo(() => {
    return selectedRows.filter((row) => {
      const analysis = analyses.get(row.analysisId);
      return (analysis?.moments.length ?? 0) > 0;
    });
  }, [selectedRows, analyses]);

  // Admin quick-select helpers for current filtered list
  const filteredUnanalyzedRows = useMemo(() => {
    return filteredRows.filter((row) => {
      const analysis = analyses.get(row.analysisId);
      return (analysis?.moments.length ?? 0) === 0;
    });
  }, [filteredRows, analyses]);

  const filteredOutdatedAnalysisRows = useMemo(() => {
    return filteredRows.filter((row) => {
      const analysis = analyses.get(row.analysisId);
      if (!analysis || analysis.moments.length === 0) return false;
      const hasFullPv = Boolean(
        analysis.moveBestPvs && Object.keys(analysis.moveBestPvs).length > 0
      );
      return !hasFullPv;
    });
  }, [filteredRows, analyses]);

  const selectedAttachableLectureRows = useMemo(() => {
    return allRows.filter(
      (row) =>
        selectedKeys.has(row.rowKey) &&
        row.source === 'original_doc' &&
        Boolean(row.origDoc) &&
        (row.category === 'pro' || row.category === 'teacher')
    );
  }, [allRows, selectedKeys]);

  const handleBatchAttachToLecture = async (lec: LectureDoc) => {
    if (selectedAttachableLectureRows.length === 0) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const refs: LectureFeaturedGameRef[] = selectedAttachableLectureRows.map(
        (row) => ({
          gameKey: row.origDoc!.gameKey,
          category: row.category as 'pro' | 'teacher',
          title: `● ${row.blackName}${row.whiteName ? ` vs ○ ${row.whiteName}` : ''}`,
          eventName: row.eventName ?? undefined,
          result: row.resultLabel !== '—' ? row.resultLabel : undefined,
          fileName: row.origDoc!.fileName,
        })
      );
      const nextFeatured = await addFeaturedGamesBatchToLecture(lec, refs);
      setLectures((prev) =>
        prev.map((l) =>
          l.id === lec.id ? { ...l, featuredGames: nextFeatured } : l
        )
      );
      setBatchLectureModalOpen(false);
      setSelectedKeys(new Set());
      setNotice(
        fmt(lib.batchAddedToLectureNotice, {
          count: refs.length,
          lecture: lec.title,
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  /**
   * Admin-only batch GPU analysis / re-analysis queue (Decision: strictly admin-only to protect GPU budget).
   */
  const enqueueAdminBatchAnalysis = (
    targets: readonly UnifiedGameRow[],
    mode: 'new_only' | 'update_all'
  ) => {
    if (!profile || profile.role !== 'admin' || targets.length === 0) return;
    setError(null);
    setNotice(null);
    if (!isCloudAutoAnalysisConfigured()) {
      setNotice(lib.autoAnalyzeSetupHint);
      return;
    }

    const toQueue = targets.filter(
      (row) =>
        !activeGpuKeysRef.current.has(row.rowKey) &&
        !analysisQueueRef.current.some((r) => r.rowKey === row.rowKey)
    );
    if (toQueue.length === 0) return;

    const confirmMsg =
      mode === 'update_all'
        ? locale === 'de'
          ? `Admin-Stapelaktualisierung: ${toQueue.length} Partien per GPU neu analysieren und vorhandene Analysen überschreiben?`
          : locale === 'zh'
            ? `确认批量重新分析 / 更新这 ${toQueue.length} 盘棋吗？将通过 GPU 队列依次重算并覆盖旧的分析结果（含全盘一选与热力图）。`
            : `Admin batch update: re-analyze ${toQueue.length} selected games on GPU and overwrite existing analyses?`
        : locale === 'de'
          ? `Admin-Stapelanalyse: ${toQueue.length} noch nicht analysierte Partien in die GPU-Warteschlange stellen?`
          : locale === 'zh'
            ? `确认批量 AI 分析这 ${toQueue.length} 盘未分析棋谱吗？将依次通过 GPU 队列计算。`
            : `Admin batch analysis: queue ${toQueue.length} unanalyzed games on GPU?`;

    if (toQueue.length > 1 || mode === 'update_all') {
      if (!window.confirm(confirmMsg)) return;
    }

    for (const row of toQueue) {
      analysisQueueRef.current.push(row);
    }
    setBatchProgress((prev) => {
      const stillRunning =
        activeGpuCountRef.current > 0 || (prev && prev.done < prev.total);
      if (stillRunning && prev) {
        return { ...prev, total: prev.total + toQueue.length };
      }
      return { total: toQueue.length, done: 0, failed: 0 };
    });
    setQueuedRowKeys(analysisQueueRef.current.map((r) => r.rowKey));
    pumpAnalysisQueue();
    setSelectedKeys(new Set());
  };

  const handleModalMomentsChanged = (
    row: UnifiedGameRow,
    nextMoments: GameKeyMoment[],
    nextHidden?: number[]
  ) => {
    setAnalyses((prev) => {
      const next = new Map(prev);
      const prevDoc = prev.get(row.analysisId);
      next.set(row.analysisId, {
        ...prevDoc,
        gameId: row.analysisId,
        classId: row.classId ?? prevDoc?.classId ?? '',
        moments: nextMoments,
        hiddenMoveNumbers: nextHidden ?? prevDoc?.hiddenMoveNumbers ?? [],
        status: prevDoc?.status,
        errorMessage: prevDoc?.errorMessage ?? null,
        updatedBy: profile?.uid ?? '',
        updatedAt: prevDoc?.updatedAt ?? null,
      });
      return next;
    });
  };

  if (!profile) return null;

  return (
    <main className="mx-auto max-w-6xl space-y-5 px-4 py-6 sm:px-6">
      {/* Header */}
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <Link
            to="/academy"
            className="text-xs font-semibold text-stone-500 hover:text-stone-900"
          >
            {lib.backToAcademy}
          </Link>
          <h1 className="mt-1 text-2xl font-extrabold tracking-tight text-stone-900">
            📚 {lib.pageTitle}
          </h1>
          <p className="mt-1 max-w-3xl text-xs text-stone-600">
            {lib.pageSubtitle}
          </p>
        </div>

        {/* Batch & Upload Actions */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy}
            onClick={() => {
              setUploadCategory(activeCategory);
              setShowUploadPanel((v) => !v);
            }}
            className="cursor-pointer rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-amber-700 disabled:opacity-50"
          >
            + {lib.uploadSgfBtn}
          </button>

          <input
            ref={importInputRef}
            type="file"
            accept=".json,application/json"
            multiple
            className="hidden"
            onChange={handleImportMomentsJson}
          />
          <button
            type="button"
            disabled={busy}
            onClick={() => importInputRef.current?.click()}
            title={lib.importJsonTooltip}
            className="cursor-pointer rounded-xl border border-stone-300 bg-white px-3.5 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-50 disabled:opacity-50"
          >
            {lib.importJsonBtn}
          </button>

          {selectedAttachableLectureRows.length > 0 && (
            <button
              type="button"
              disabled={busy}
              onClick={() => setBatchLectureModalOpen(true)}
              className="cursor-pointer rounded-xl bg-indigo-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-indigo-700 disabled:opacity-40"
            >
              📖{' '}
              {fmt(lib.batchAddToLectureBtn, {
                count: selectedAttachableLectureRows.length,
              })}
            </button>
          )}

          {isAdmin &&
            isCloudAutoAnalysisConfigured() &&
            selectedUnanalyzedRows.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  enqueueAdminBatchAnalysis(selectedUnanalyzedRows, 'new_only')
                }
                className="cursor-pointer rounded-xl bg-emerald-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-emerald-700 disabled:opacity-40"
              >
                ⚡{' '}
                {locale === 'de'
                  ? `Batch-Analyse (${selectedUnanalyzedRows.length})`
                  : locale === 'zh'
                    ? `批量 AI 分析 (${selectedUnanalyzedRows.length})`
                    : `Batch AI Analyze (${selectedUnanalyzedRows.length})`}
              </button>
            )}

          {isAdmin &&
            isCloudAutoAnalysisConfigured() &&
            selectedAnalyzedRows.length > 0 && (
              <button
                type="button"
                disabled={busy}
                onClick={() =>
                  enqueueAdminBatchAnalysis(selectedRows, 'update_all')
                }
                className="cursor-pointer rounded-xl bg-sky-600 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-sky-700 disabled:opacity-40"
              >
                🔄{' '}
                {locale === 'de'
                  ? `Analyse aktualisieren (${selectedRows.length})`
                  : locale === 'zh'
                    ? `批量更新分析 (${selectedRows.length})`
                    : `Batch Update Analysis (${selectedRows.length})`}
              </button>
            )}

          <button
            type="button"
            disabled={selectedKeys.size === 0 || busy}
            onClick={handleBatchExportZip}
            className="cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-stone-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {fmt(lib.exportZipBtn, { count: selectedKeys.size })}
          </button>
        </div>
      </div>

      {/* Category Tabs: 学生棋谱 / 专业棋谱 / 老师棋谱 */}
      <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          {(
            [
              {
                id: 'student' as const,
                icon: '👦',
                label: lib.tabStudent,
              },
              {
                id: 'pro' as const,
                icon: '🏆',
                label: lib.tabPro,
              },
              {
                id: 'teacher' as const,
                icon: '👨‍🏫',
                label: lib.tabTeacher,
              },
            ] as const
          ).map((tab) => (
            <button
              key={tab.id}
              type="button"
              onClick={() => {
                setActiveCategory(tab.id);
                setPlayerFilter('all');
                setSelectedKeys(new Set());
              }}
              className={`cursor-pointer rounded-xl px-4 py-2 text-xs font-bold transition ${
                activeCategory === tab.id
                  ? 'bg-stone-900 text-white shadow-xs'
                  : 'border border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
              }`}
            >
              {tab.icon} {tab.label} ({categoryCounts[tab.id]})
            </button>
          ))}
        </div>
      </div>

      {/* Inline Upload Original SGFs / Bundle Drawer */}
      {showUploadPanel && (
        <section className="rounded-2xl border border-amber-200 bg-amber-50/50 p-4 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-amber-950">
                📤 {lib.uploadPanelTitle}
              </h2>
              <p className="mt-0.5 text-xs text-amber-900/80">
                {lib.uploadPanelHint}
              </p>
            </div>
            <button
              type="button"
              onClick={() => setShowUploadPanel(false)}
              className="cursor-pointer rounded-lg border border-amber-300 bg-white px-2.5 py-1 text-xs font-semibold text-amber-900"
            >
              {t.common.close}
            </button>
          </div>

          <div className="mt-3 grid gap-3 sm:grid-cols-3">
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {lib.uploadCategoryLabel}
              </label>
              <select
                value={uploadCategory}
                onChange={(e) =>
                  setUploadCategory(e.target.value as OriginalGameCategory)
                }
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
              >
                <option value="student">👦 {lib.tabStudent}</option>
                <option value="pro">🏆 {lib.tabPro}</option>
                <option value="teacher">👨‍🏫 {lib.tabTeacher}</option>
              </select>
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {lib.uploadEventLabel}
              </label>
              <input
                type="text"
                value={uploadEvent}
                onChange={(e) => setUploadEvent(e.target.value)}
                placeholder={lib.uploadEventPlaceholder}
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-800"
              />
            </div>
            <div>
              <label className="block text-[11px] font-semibold text-stone-700">
                {lib.uploadDateLabel}
              </label>
              <input
                type="text"
                value={uploadDate}
                onChange={(e) => setUploadDate(e.target.value)}
                placeholder="YYYY-MM-DD"
                className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-800"
              />
            </div>
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2">
            <input
              ref={uploadSgfInputRef}
              type="file"
              accept=".sgf,.json,application/json"
              multiple
              className="hidden"
              onChange={handleUploadOriginalFiles}
            />
            <button
              type="button"
              disabled={busy}
              onClick={() => uploadSgfInputRef.current?.click()}
              className="cursor-pointer rounded-xl bg-amber-600 px-4 py-2 text-xs font-bold text-white hover:bg-amber-700 disabled:opacity-50"
            >
              📂 {lib.uploadChooseFilesBtn}
            </button>
          </div>
        </section>
      )}

      {/* Prominent Live Auto-Review Progress Banner */}
      {Object.entries(analyzingRows).map(([rk, info]) => {
        const sec = Math.max(0, Math.floor((nowTickMs - info.startedAtMs) / 1000));
        return (
          <div
            key={rk}
            className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-sky-300 bg-sky-50 px-4 py-3 text-xs font-bold text-sky-950 shadow-xs"
          >
            <div className="flex items-center gap-2.5">
              <span className="inline-block h-4 w-4 animate-spin rounded-full border-2 border-sky-600 border-t-transparent" />
              <span>
                {fmt(lib.autoAnalyzeRunningBanner, {
                  title: info.title,
                  sec,
                })}
              </span>
            </div>
            <span className="rounded-full bg-sky-200/80 px-2.5 py-0.5 font-mono text-[11px] text-sky-900">
              {sec}s
            </span>
          </div>
        );
      })}

      {batchProgress && (
        <div
          className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-4 py-2.5 text-xs font-bold ${
            batchProgress.done >= batchProgress.total
              ? 'border-emerald-300 bg-emerald-50 text-emerald-950'
              : 'border-indigo-300 bg-indigo-50 text-indigo-950'
          }`}
        >
          <span>
            {batchProgress.done >= batchProgress.total ? '✅ ' : '⚡ '}
            {locale === 'de'
              ? `Admin-Batch: ${batchProgress.done} / ${batchProgress.total} abgeschlossen${
                  batchProgress.failed > 0
                    ? ` (${batchProgress.failed} fehlgeschlagen)`
                    : ''
                }`
              : locale === 'zh'
                ? `批量 AI 分析进度：已完成 ${batchProgress.done} / ${batchProgress.total} 盘${
                    batchProgress.failed > 0
                      ? `（失败 ${batchProgress.failed} 盘）`
                      : ''
                  }`
                : `Admin batch progress: ${batchProgress.done} / ${batchProgress.total} completed${
                    batchProgress.failed > 0
                      ? ` (${batchProgress.failed} failed)`
                      : ''
                  }`}
          </span>
          {batchProgress.done >= batchProgress.total && (
            <button
              type="button"
              onClick={() => setBatchProgress(null)}
              className="cursor-pointer text-emerald-700 hover:underline"
            >
              ✕
            </button>
          )}
        </div>
      )}

      {queuedRowKeys.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-300 bg-amber-50 px-4 py-2.5 text-xs font-bold text-amber-950">
          <span>
            ⏳{' '}
            {fmt(lib.autoAnalyzeQueueBanner, {
              count: queuedRowKeys.length,
            })}
          </span>
          <button
            type="button"
            onClick={() => {
              const dropped = analysisQueueRef.current.length;
              analysisQueueRef.current = [];
              setQueuedRowKeys([]);
              setBatchProgress((prev) =>
                prev
                  ? { ...prev, total: Math.max(prev.done, prev.total - dropped) }
                  : null
              );
            }}
            className="cursor-pointer rounded-md border border-amber-300 bg-white px-2.5 py-1 text-[11px] font-semibold text-amber-900 hover:bg-amber-100"
          >
            {lib.cancelQueueBtn}
          </button>
        </div>
      )}

      {/* Prominent Auto-Review Completion Banner with Direct 1-Click Actions */}
      {lastAnalyzedSuccess && (
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border-2 border-emerald-300 bg-emerald-50 px-4 py-3 text-xs font-bold text-emerald-950 shadow-xs">
          <span>
            ✅{' '}
            {fmt(lib.autoAnalyzeCompletedBanner, {
              title: getRowTitle(lastAnalyzedSuccess.row),
              count: lastAnalyzedSuccess.momentsCount,
            })}
          </span>
          <div className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              onClick={() =>
                setWorkbenchTarget({
                  row: lastAnalyzedSuccess.row,
                  focusTagging: false,
                })
              }
              className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
            >
              🔍 {lib.viewEditReplayBtn}
            </button>
            <button
              type="button"
              onClick={() =>
                setWorkbenchTarget({
                  row: lastAnalyzedSuccess.row,
                  focusTagging: true,
                })
              }
              className="cursor-pointer rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700"
            >
              🏷️ {lib.quickTagPoolBtn}
            </button>
            <button
              type="button"
              onClick={() => setLastAnalyzedSuccess(null)}
              className="cursor-pointer text-emerald-700 hover:underline"
            >
              ✕
            </button>
          </div>
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-900">
          ⚠ {error}
        </div>
      )}
      {notice && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900">
          <span>✓ {notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="text-emerald-700 hover:underline"
          >
            ✕
          </button>
        </div>
      )}

      {/* Compact 3-Step Workflow Banner */}
      <div className="grid gap-2.5 rounded-2xl border border-stone-200 bg-stone-50/70 p-4 sm:grid-cols-3">
        <div className="rounded-xl bg-white p-3 shadow-2xs">
          <p className="text-[11px] font-bold text-amber-800">
            1. {lib.step1Title}
          </p>
          <p className="mt-0.5 text-[11px] text-stone-600">{lib.step1Desc}</p>
        </div>
        <div className="rounded-xl bg-white p-3 shadow-2xs">
          <p className="text-[11px] font-bold text-emerald-800">
            2. {lib.step2Title}
          </p>
          <p className="mt-0.5 text-[11px] text-stone-600">{lib.step2Desc}</p>
        </div>
        <div className="rounded-xl bg-white p-3 shadow-2xs">
          <p className="text-[11px] font-bold text-indigo-800">
            3. {lib.step3Title}
          </p>
          <p className="mt-0.5 text-[11px] text-stone-600">{lib.step3Desc}</p>
        </div>
      </div>

      {/* Filters & Selection Bar */}
      <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-2xl border border-stone-200 bg-white px-4 py-3 shadow-xs">
        <div className="flex flex-wrap items-center gap-2">
          {activeCategory === 'student' && (
            <>
              <select
                value={classFilter}
                onChange={(e) => setClassFilter(e.target.value)}
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700"
              >
                <option value="all">{lib.allClasses}</option>
                {classes.map((c) => (
                  <option key={c.id} value={c.id}>
                    {c.name}
                  </option>
                ))}
              </select>

              <select
                value={sessionFilter}
                onChange={(e) =>
                  setSessionFilter(
                    e.target.value as 'all' | 'in_class' | 'after_class'
                  )
                }
                className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700"
              >
                <option value="all">{lib.allSessions}</option>
                <option value="in_class">{lib.inClassOnly}</option>
                <option value="after_class">{lib.afterClassOnly}</option>
              </select>
            </>
          )}

          <select
            value={statusFilter}
            onChange={(e) =>
              setStatusFilter(
                e.target.value as
                  | 'all'
                  | 'unanalyzed'
                  | 'analyzed'
                  | 'pending_verdict'
              )
            }
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700"
          >
            <option value="all">{lib.allStatuses}</option>
            <option value="analyzed">{lib.analyzedOnly}</option>
            <option value="unanalyzed">{lib.unanalyzedOnly}</option>
            {activeCategory === 'student' && (
              <option value="pending_verdict">{lib.pendingVerdictOnly}</option>
            )}
          </select>

          <select
            value={playerFilter}
            onChange={(e) => setPlayerFilter(e.target.value)}
            className="max-w-[190px] rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700"
          >
            <option value="all">{lib.allPlayers}</option>
            {playerOptions.map((p) => (
              <option key={p.name} value={p.name}>
                {p.name} ({p.count})
              </option>
            ))}
          </select>

          <select
            value={uploadTimeFilter}
            onChange={(e) =>
              setUploadTimeFilter(
                e.target.value as 'all' | 'today' | '7d' | '30d' | 'date'
              )
            }
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700"
          >
            <option value="all">{lib.allUploadTimes}</option>
            <option value="today">{lib.uploadToday}</option>
            <option value="7d">{lib.uploadLast7Days}</option>
            <option value="30d">{lib.uploadLast30Days}</option>
            <option value="date">{lib.uploadSpecificDate}</option>
          </select>

          {uploadTimeFilter === 'date' && (
            <input
              type="date"
              value={uploadDateValue}
              onChange={(e) => setUploadDateValue(e.target.value)}
              className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs text-stone-800"
            />
          )}

          <select
            value={sortBy}
            onChange={(e) =>
              setSortBy(
                e.target.value as 'upload_desc' | 'upload_asc' | 'player_asc'
              )
            }
            className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-medium text-stone-700"
          >
            <option value="upload_desc">{lib.sortUploadNewest}</option>
            <option value="upload_asc">{lib.sortUploadOldest}</option>
            <option value="player_asc">{lib.sortPlayerName}</option>
          </select>

          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={lib.searchPlaceholder}
            className="w-52 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs text-stone-800"
          />

          {hasActiveFilters && (
            <button
              type="button"
              onClick={resetAllFilters}
              className="cursor-pointer rounded-lg border border-stone-200 bg-stone-50 px-2.5 py-1.5 text-xs font-semibold text-stone-600 hover:bg-stone-100"
            >
              {lib.resetFiltersBtn}
            </button>
          )}
        </div>

        <div className="flex flex-wrap items-center gap-2 text-xs">
          <span className="text-stone-500">
            {fmt(lib.totalCount, { count: filteredRows.length })}
          </span>
          {isAdmin &&
            isCloudAutoAnalysisConfigured() &&
            filteredUnanalyzedRows.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setSelectedKeys(
                    new Set(filteredUnanalyzedRows.map((r) => r.rowKey))
                  )
                }
                className="cursor-pointer rounded-md border border-emerald-300 bg-emerald-50 px-2.5 py-1 font-semibold text-emerald-900 hover:bg-emerald-100"
              >
                {locale === 'de'
                  ? `Unanalysierte wählen (${filteredUnanalyzedRows.length})`
                  : locale === 'zh'
                    ? `选中未分析 (${filteredUnanalyzedRows.length})`
                    : `Select Unanalyzed (${filteredUnanalyzedRows.length})`}
              </button>
            )}
          {isAdmin &&
            isCloudAutoAnalysisConfigured() &&
            filteredOutdatedAnalysisRows.length > 0 && (
              <button
                type="button"
                onClick={() =>
                  setSelectedKeys(
                    new Set(filteredOutdatedAnalysisRows.map((r) => r.rowKey))
                  )
                }
                className="cursor-pointer rounded-md border border-sky-300 bg-sky-50 px-2.5 py-1 font-semibold text-sky-900 hover:bg-sky-100"
              >
                {locale === 'de'
                  ? `Alte Analysen wählen (${filteredOutdatedAnalysisRows.length})`
                  : locale === 'zh'
                    ? `选中旧版分析 (${filteredOutdatedAnalysisRows.length})`
                    : `Select Outdated (${filteredOutdatedAnalysisRows.length})`}
              </button>
            )}
          <button
            type="button"
            onClick={selectAllFiltered}
            className="cursor-pointer rounded-md border border-stone-300 bg-white px-2.5 py-1 font-semibold text-stone-700 hover:bg-stone-50"
          >
            {lib.selectAllBtn}
          </button>
          {selectedKeys.size > 0 && (
            <button
              type="button"
              onClick={clearSelection}
              className="cursor-pointer rounded-md border border-stone-300 bg-white px-2.5 py-1 font-semibold text-stone-500 hover:bg-stone-50"
            >
              {lib.clearSelectionBtn}
            </button>
          )}
        </div>
      </div>

      {/* Games Table / List */}
      {loading ? (
        <div className="rounded-2xl border border-stone-200 bg-white p-10 text-center text-sm text-stone-500">
          {t.common.loading}
        </div>
      ) : filteredRows.length === 0 ? (
        <div className="rounded-2xl border border-dashed border-stone-300 bg-white p-10 text-center">
          <p className="text-sm font-semibold text-stone-700">
            {lib.emptyTitle}
          </p>
          <p className="mt-1 text-xs text-stone-500">{lib.emptySubtitle}</p>
        </div>
      ) : (
        <div className="overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-xs">
          <div className="divide-y divide-stone-100">
            {filteredRows.map((row) => {
              const analysis = analyses.get(row.analysisId);
              const momentsCount = analysis?.moments.length ?? 0;
              const hiddenCount = analysis?.hiddenMoveNumbers?.length ?? 0;
              const isSelected = selectedKeys.has(row.rowKey);
              const localRun = analyzingRows[row.rowKey];
              const queueIdx = queuedRowKeys.indexOf(row.rowKey);
              const isQueued = queueIdx >= 0;
              const isAnalyzing =
                Boolean(localRun) || isDocRemotelyRunning(analysis);
              const staleTimedOut = !localRun && isDocStaleRunning(analysis);
              const rowErrMsg =
                localRowErrors[row.rowKey] ||
                analysis?.errorMessage ||
                (staleTimedOut ? 'Previous run timed out. Please retry.' : '');
              const isFailed =
                !isAnalyzing &&
                !isQueued &&
                momentsCount === 0 &&
                (Boolean(localRowErrors[row.rowKey]) ||
                  analysis?.status === 'error' ||
                  staleTimedOut);
              const elapsedSec = localRun
                ? Math.max(0, Math.floor((nowTickMs - localRun.startedAtMs) / 1000))
                : null;

              return (
                <div
                  key={row.rowKey}
                  className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 transition ${
                    isAnalyzing
                      ? 'bg-sky-50/60'
                      : isSelected
                        ? 'bg-amber-50/50'
                        : 'hover:bg-stone-50/70'
                  }`}
                >
                  <div className="flex min-w-0 flex-1 items-start gap-3">
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelect(row.rowKey)}
                      className="mt-1 h-4 w-4 cursor-pointer rounded border-stone-300"
                    />

                    <div className="min-w-0 flex-1">
                      <div className="flex flex-wrap items-center gap-2">
                        <p className="text-sm font-bold text-stone-900">
                          <span className="inline-flex items-center gap-1">
                            <span>●</span>
                            <span>{row.blackName}</span>
                          </span>
                          {row.whiteName && (
                            <>
                              <span className="mx-1.5 text-xs font-semibold text-stone-400">
                                vs
                              </span>
                              <span className="inline-flex items-center gap-1">
                                <span>○</span>
                                <span>{row.whiteName}</span>
                              </span>
                            </>
                          )}
                        </p>
                        {row.eventName && (
                          <span className="rounded-full bg-indigo-50 px-2.5 py-0.5 text-[10px] font-bold text-indigo-800 ring-1 ring-indigo-200/70">
                            🏆 {row.eventName}
                          </span>
                        )}
                        <span className="rounded bg-stone-100 px-1.5 py-0.5 text-[10px] font-semibold text-stone-600">
                          {row.boardSize}×{row.boardSize}
                        </span>
                        <span
                          className={`rounded-full px-2 py-0.5 text-[10px] font-bold ${
                            row.isPendingVerdict
                              ? 'bg-amber-100 text-amber-900'
                              : 'bg-stone-100 text-stone-700'
                          }`}
                        >
                          {row.resultLabel}
                        </span>
                        {isAnalyzing ? (
                          <span className="inline-flex items-center gap-1.5 rounded-full bg-sky-100 px-2.5 py-0.5 text-[10px] font-bold text-sky-900">
                            <span className="inline-block h-2.5 w-2.5 animate-spin rounded-full border-2 border-sky-600 border-t-transparent" />
                            {elapsedSec !== null
                              ? `${lib.autoAnalyzingBtn} (${elapsedSec}s)`
                              : lib.autoAnalyzingBtn}
                          </span>
                        ) : isQueued ? (
                          <span className="inline-flex items-center gap-1 rounded-full bg-amber-100 px-2.5 py-0.5 text-[10px] font-bold text-amber-900">
                            ⏳{' '}
                            {fmt(lib.autoAnalyzeQueuedBadge, {
                              pos: queueIdx + 1,
                            })}
                          </span>
                        ) : momentsCount > 0 ? (
                          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[10px] font-bold text-emerald-900">
                            ✨ {fmt(lib.momentsReadyBadge, { count: momentsCount })}
                          </span>
                        ) : isFailed ? (
                          <span
                            title={rowErrMsg}
                            className="rounded-full bg-rose-100 px-2 py-0.5 text-[10px] font-bold text-rose-800"
                          >
                            ⚠ {lib.autoAnalyzeFailedBadge}
                          </span>
                        ) : (
                          <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[10px] font-medium text-stone-500">
                            {lib.noMomentsBadge}
                          </span>
                        )}
                        {hiddenCount > 0 && (
                          <span className="rounded-full bg-amber-50 px-2 py-0.5 text-[10px] font-semibold text-amber-800">
                            {fmt(lib.editor.hiddenShortBadge, {
                              count: hiddenCount,
                            })}
                          </span>
                        )}
                      </div>
                      <p className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-stone-500">
                        <span>
                          {lib.uploadedAtLabel}: {row.uploadedAtLabel}
                        </span>
                        {row.dateLabel &&
                          row.dateLabel !== '—' &&
                          row.dateLabel !== row.uploadedDateKey && (
                            <span>
                              · {lib.gameDateLabel}: {row.dateLabel}
                            </span>
                          )}
                        {row.source === 'class_game' && row.subtitle && (
                          <span>· {row.subtitle}</span>
                        )}
                        {row.gameDoc && (
                          <span>
                            · {row.gameDoc.moves.length} {lib.movesUnit}
                          </span>
                        )}
                        {row.source === 'original_doc' &&
                          row.origDoc?.fileName && (
                            <span className="max-w-[260px] truncate text-stone-400">
                              · {row.origDoc.fileName}
                            </span>
                          )}
                      </p>
                      {isFailed && rowErrMsg && (
                        <p className="mt-0.5 break-all text-[11px] font-medium text-rose-600">
                          ⚠ {rowErrMsg}
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {row.origDoc && (
                      <select
                        value={row.origDoc.category}
                        disabled={busy}
                        onChange={(e) =>
                          void handleChangeCategory(
                            row.origDoc!,
                            e.target.value as OriginalGameCategory
                          )
                        }
                        title={lib.uploadCategoryLabel}
                        className="rounded-lg border border-stone-200 bg-stone-50 px-2 py-1.5 text-[11px] font-semibold text-stone-700"
                      >
                        <option value="student">👦 {lib.tabStudent}</option>
                        <option value="pro">🏆 {lib.tabPro}</option>
                        <option value="teacher">👨‍🏫 {lib.tabTeacher}</option>
                      </select>
                    )}

                    {/* Unified Dual-Board Replay Research & Per-Puzzle Tagging Workbench */}
                    <button
                      type="button"
                      onClick={() =>
                        setWorkbenchTarget({ row, focusTagging: false })
                      }
                      className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-bold text-stone-800 hover:bg-stone-100"
                    >
                      🔍 {momentsCount > 0 ? lib.viewEditReplayBtn : lib.viewBoardBtn}
                    </button>

                    {/* 1-Click Auto-Analyze (for any unanalyzed game!) OR Quick Tag & Classify into Pool */}
                    {momentsCount === 0 ? (
                      isQueued ? (
                        <button
                          type="button"
                          onClick={() => handleCancelQueuedRow(row.rowKey)}
                          className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1.5 text-xs font-bold text-amber-900 hover:bg-amber-100"
                        >
                          ⏳ {fmt(lib.autoAnalyzeQueuedBadge, { pos: queueIdx + 1 })} · ✕
                        </button>
                      ) : (
                        <button
                          type="button"
                          disabled={busy || isAnalyzing}
                          onClick={() => handleOneClickAutoAnalyze(row)}
                          className={`inline-flex cursor-pointer items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-bold text-white disabled:cursor-wait ${
                            isAnalyzing
                              ? 'bg-sky-600'
                              : isFailed
                                ? 'bg-rose-600 hover:bg-rose-700'
                                : 'bg-emerald-600 hover:bg-emerald-700'
                          }`}
                        >
                          {isAnalyzing ? (
                            <>
                              <span className="inline-block h-3 w-3 animate-spin rounded-full border-2 border-white border-t-transparent" />
                              <span>
                                {elapsedSec !== null
                                  ? `${lib.autoAnalyzingBtn} ${elapsedSec}s`
                                  : lib.autoAnalyzingBtn}
                              </span>
                            </>
                          ) : isFailed ? (
                            `↻ ${lib.autoAnalyzeRetryBtn}`
                          ) : (
                            `⚡ ${lib.autoAnalyzeBtn}`
                          )}
                        </button>
                      )
                    ) : (
                      <div className="flex items-center gap-1">
                        <button
                          type="button"
                          onClick={() =>
                            setWorkbenchTarget({ row, focusTagging: true })
                          }
                          className="cursor-pointer rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-bold text-emerald-900 hover:bg-emerald-100"
                        >
                          🏷️ {lib.quickTagPoolBtn}
                        </button>
                        {isCloudAutoAnalysisConfigured() && (
                          <button
                            type="button"
                            disabled={busy || isAnalyzing || isQueued}
                            title={lib.autoAnalyzeRetryBtn}
                            onClick={() => handleOneClickAutoAnalyze(row)}
                            className="cursor-pointer rounded-lg border border-stone-200 bg-white px-2 py-1.5 text-xs font-bold text-stone-600 hover:bg-stone-100 disabled:opacity-40"
                          >
                            {isAnalyzing ? '⏳' : '↻'}
                          </button>
                        )}
                      </div>
                    )}

                    {/* Add/Remove to Class Prep Tray (teacher picks target class in modal; 0 SGF reads when class closed) */}
                    {classes.length > 0 && (
                      <button
                        type="button"
                        disabled={busy}
                        onClick={() => setClassPrepAttachRow(row)}
                        className={`cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-bold transition ${
                          getRowClassPrepCount(row) > 0
                            ? 'border border-teal-300 bg-teal-50 text-teal-900 hover:bg-teal-100'
                            : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-50'
                        }`}
                      >
                        {getRowClassPrepCount(row) > 0
                          ? `📋 ${fmt(lib.inClassesPrepBadge, {
                              count: getRowClassPrepCount(row),
                            })}`
                          : `📋 ${lib.addToClassPrepBtn}`}
                      </button>
                    )}

                    {/* Attach to Lecture as Featured Game Study (STRICTLY Pro & Teacher games only — NEVER student games!) */}
                    {row.source === 'original_doc' &&
                      row.origDoc &&
                      (row.category === 'pro' || row.category === 'teacher') && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => setLectureAttachRow(row)}
                          className={`cursor-pointer rounded-lg px-2.5 py-1.5 text-xs font-bold transition ${
                            (lectureCountByGameKey.get(row.origDoc.gameKey) ?? 0) > 0
                              ? 'border border-indigo-300 bg-indigo-50 text-indigo-900 hover:bg-indigo-100'
                              : 'border border-stone-300 bg-white text-stone-700 hover:bg-stone-50'
                          }`}
                        >
                          {(lectureCountByGameKey.get(row.origDoc.gameKey) ?? 0) > 0
                            ? `📖 ${fmt(lib.inLecturesBadge, {
                                count:
                                  lectureCountByGameKey.get(row.origDoc.gameKey) ??
                                  0,
                              })}`
                            : `📖 ${lib.addToLectureBtn}`}
                        </button>
                      )}

                    <button
                      type="button"
                      onClick={() => handleSingleDownloadRow(row)}
                      title="Download SGF"
                      className="cursor-pointer rounded-lg border border-stone-200 bg-white px-2 py-1.5 text-xs font-semibold text-stone-600 hover:bg-stone-50"
                    >
                      ⬇
                    </button>

                    {row.gameDoc && (
                      <Link
                        to={`/academy/class/${row.gameDoc.classId}/game/${row.gameDoc.id}`}
                        className="rounded-lg border border-stone-200 bg-white px-2 py-1.5 text-xs font-semibold text-stone-600 hover:bg-stone-50"
                      >
                        {lib.openGameBtn}
                      </Link>
                    )}

                    {row.origDoc &&
                      (profile.role === 'admin' ||
                        row.origDoc.updatedBy === profile.uid) && (
                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => void handleDeleteOriginal(row.origDoc!)}
                          className="cursor-pointer rounded-lg px-2 py-1.5 text-xs font-semibold text-stone-400 hover:bg-rose-50 hover:text-rose-600"
                        >
                          ✕
                        </button>
                      )}
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      )}

      {/* Unified Dual-Board Replay Research & Per-Puzzle Tagging Workbench */}
      {workbenchTarget && (
        <SgfReplayEditorModal
          analysisId={workbenchTarget.row.analysisId}
          classId={workbenchTarget.row.classId ?? ''}
          title={getRowTitle(workbenchTarget.row)}
          sourceFileName={getRowSourceFileName(workbenchTarget.row)}
          category={workbenchTarget.row.category}
          sgf={getRowSgf(workbenchTarget.row)}
          initialMoments={
            analyses.get(workbenchTarget.row.analysisId)?.moments ?? []
          }
          initialHiddenMoves={
            analyses.get(workbenchTarget.row.analysisId)?.hiddenMoveNumbers ??
            []
          }
          blackWinrates={
            analyses.get(workbenchTarget.row.analysisId)?.blackWinrates
          }
          blackScoreLeads={
            analyses.get(workbenchTarget.row.analysisId)?.blackScoreLeads
          }
          gameStats={
            analyses.get(workbenchTarget.row.analysisId)?.gameStats
          }
          moveBestPvs={
            analyses.get(workbenchTarget.row.analysisId)?.moveBestPvs
          }
          actorUid={profile.uid}
          initialFocusTagging={workbenchTarget.focusTagging}
          onChanged={(nextMoments, nextHidden) =>
            handleModalMomentsChanged(
              workbenchTarget.row,
              nextMoments,
              nextHidden
            )
          }
          onOpenInLiveClass={() => {
            const target = workbenchTarget.row;
            setWorkbenchTarget(null);
            setClassPrepAttachRow(target);
          }}
          onClose={() => setWorkbenchTarget(null)}
        />
      )}

      {/* Choose Target Class for Class Prep Modal (keeps top header clean & nudges 1–3 games/class) */}
      {classPrepAttachRow && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/50 p-4"
          onClick={() => setClassPrepAttachRow(null)}
        >
          <div
            className="w-full max-w-md rounded-2xl border border-stone-200 bg-white p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-extrabold text-stone-900">
                  📋 {lib.attachClassModalTitle}
                </h2>
                <p className="mt-1 text-xs font-bold text-teal-900">
                  ● {classPrepAttachRow.blackName}
                  {classPrepAttachRow.whiteName
                    ? ` vs ○ ${classPrepAttachRow.whiteName}`
                    : ''}
                  {classPrepAttachRow.eventName
                    ? ` · 🏆 ${classPrepAttachRow.eventName}`
                    : ''}
                </p>
                <p className="mt-1 text-[11px] text-stone-500">
                  {lib.attachClassModalHint}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setClassPrepAttachRow(null)}
                className="cursor-pointer rounded-lg px-2 py-1 text-xs font-bold text-stone-400 hover:bg-stone-100 hover:text-stone-700"
              >
                ✕
              </button>
            </div>

            <div className="mt-4 max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {classes.map((cls) => {
                const refId = getRowPrepRefId(classPrepAttachRow);
                const attached = cls.preparedGames.some(
                  (g) =>
                    g.refId === refId && g.source === classPrepAttachRow.source
                );
                const prepCount = cls.preparedGames.length;
                return (
                  <div
                    key={cls.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-2 text-xs"
                  >
                    <div className="min-w-0">
                      <p className="truncate font-bold text-stone-900">
                        {cls.name}
                      </p>
                      <p
                        className={`text-[11px] ${
                          prepCount >= 3
                            ? 'font-semibold text-amber-700'
                            : 'text-stone-500'
                        }`}
                      >
                        {fmt(lib.classPrepCountHint, { count: prepCount })}
                      </p>
                    </div>
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() =>
                        void handleToggleClassPrepForClass(
                          cls,
                          classPrepAttachRow
                        )
                      }
                      className={`shrink-0 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold disabled:opacity-40 ${
                        attached
                          ? 'bg-teal-600 text-white hover:bg-teal-700'
                          : 'border border-stone-300 bg-white text-stone-800 hover:bg-stone-50'
                      }`}
                    >
                      {attached
                        ? `✓ ${lib.attachedShortBtn}`
                        : `+ ${lib.attachShortBtn}`}
                    </button>
                  </div>
                );
              })}
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setClassPrepAttachRow(null)}
                className="cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
              >
                {t.common.close}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Batch Attach Multiple Selected Pro/Teacher Games to One Lecture Modal */}
      {batchLectureModalOpen && selectedAttachableLectureRows.length > 0 && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/50 p-4"
          onClick={() => setBatchLectureModalOpen(false)}
        >
          <div
            className="w-full max-w-lg rounded-2xl border border-stone-200 bg-white p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-extrabold text-stone-900">
                  📖{' '}
                  {fmt(lib.batchLectureModalTitle, {
                    count: selectedAttachableLectureRows.length,
                  })}
                </h2>
                <p className="mt-1 text-[11px] text-stone-500">
                  {lib.attachLectureModalHint}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setBatchLectureModalOpen(false)}
                className="cursor-pointer rounded-lg px-2 py-1 text-xs font-bold text-stone-400 hover:bg-stone-100 hover:text-stone-700"
              >
                ✕
              </button>
            </div>

            <div className="mt-4 max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {lectures.length === 0 ? (
                <p className="rounded-xl border border-dashed border-stone-200 p-4 text-center text-xs text-stone-500">
                  {lib.noLecturesYetHint}
                </p>
              ) : (
                lectures.map((lec) => {
                  const lockedTemplate =
                    Boolean(lec.isTemplate) && profile.role !== 'admin';
                  return (
                    <div
                      key={lec.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-bold text-stone-900">
                          #{lec.order} · {lec.title}
                        </p>
                        <p className="text-[11px] text-stone-500">
                          {t.common.puzzleLevels[lec.level]} · {lec.moduleName}{' '}
                          · 🏆 {lec.featuredGames.length}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busy || lockedTemplate}
                        onClick={() => void handleBatchAttachToLecture(lec)}
                        className="shrink-0 cursor-pointer rounded-lg bg-indigo-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-indigo-700 disabled:cursor-not-allowed disabled:opacity-40"
                      >
                        +{' '}
                        {fmt(lib.batchAttachCountShort, {
                          count: selectedAttachableLectureRows.length,
                        })}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setBatchLectureModalOpen(false)}
                className="cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
              >
                {t.common.close}
              </button>
            </div>
          </div>
        </div>
      )}

      {/* Attach Pro/Teacher Game to Lecture (Featured Game Study) Modal */}
      {lectureAttachRow && lectureAttachRow.origDoc && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/50 p-4"
          onClick={() => setLectureAttachRow(null)}
        >
          <div
            className="w-full max-w-lg rounded-2xl border border-stone-200 bg-white p-5 shadow-xl"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-start justify-between gap-3">
              <div>
                <h2 className="text-base font-extrabold text-stone-900">
                  📖 {lib.attachLectureModalTitle}
                </h2>
                <p className="mt-1 text-xs font-bold text-indigo-900">
                  ● {lectureAttachRow.blackName}
                  {lectureAttachRow.whiteName
                    ? ` vs ○ ${lectureAttachRow.whiteName}`
                    : ''}
                  {lectureAttachRow.eventName
                    ? ` · 🏆 ${lectureAttachRow.eventName}`
                    : ''}
                </p>
                <p className="mt-1 text-[11px] text-stone-500">
                  {lib.attachLectureModalHint}
                </p>
              </div>
              <button
                type="button"
                onClick={() => setLectureAttachRow(null)}
                className="cursor-pointer rounded-lg px-2 py-1 text-xs font-bold text-stone-400 hover:bg-stone-100 hover:text-stone-700"
              >
                ✕
              </button>
            </div>

            <div className="mt-4 max-h-72 space-y-1.5 overflow-y-auto pr-1">
              {lectures.length === 0 ? (
                <p className="rounded-xl border border-dashed border-stone-200 p-4 text-center text-xs text-stone-500">
                  {lib.noLecturesYetHint}
                </p>
              ) : (
                lectures.map((lec) => {
                  const lockedTemplate =
                    Boolean(lec.isTemplate) && profile.role !== 'admin';
                  const attached = lec.featuredGames.some(
                    (fg) => fg.gameKey === lectureAttachRow.origDoc!.gameKey
                  );
                  return (
                    <div
                      key={lec.id}
                      className="flex items-center justify-between gap-2 rounded-xl border border-stone-200 px-3 py-2 text-xs"
                    >
                      <div className="min-w-0">
                        <p className="truncate font-bold text-stone-900">
                          #{lec.order} · {lec.title}
                        </p>
                        <p className="text-[11px] text-stone-500">
                          {lec.level} · {lec.moduleName} · 🏆{' '}
                          {lec.featuredGames.length}
                        </p>
                      </div>
                      <button
                        type="button"
                        disabled={busy || lockedTemplate}
                        onClick={() =>
                          void handleToggleFeaturedInLecture(
                            lec,
                            lectureAttachRow
                          )
                        }
                        className={`shrink-0 cursor-pointer rounded-lg px-3 py-1.5 text-xs font-bold disabled:cursor-not-allowed disabled:opacity-40 ${
                          attached
                            ? 'bg-indigo-600 text-white hover:bg-indigo-700'
                            : 'border border-stone-300 bg-white text-stone-800 hover:bg-stone-50'
                        }`}
                      >
                        {attached ? '✓ 已加入' : '+ 加入'}
                      </button>
                    </div>
                  );
                })
              )}
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="button"
                onClick={() => setLectureAttachRow(null)}
                className="cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white hover:bg-stone-800"
              >
                {t.common.close}
              </button>
            </div>
          </div>
        </div>
      )}

    </main>
  );
}
