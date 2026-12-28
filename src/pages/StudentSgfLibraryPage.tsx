import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { QuickPoolTagModal } from '../components/QuickPoolTagModal';
import { SgfReplayEditorModal } from '../components/SgfReplayEditorModal';
import { auth } from '../config/firebase';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import { buildZipBlob, triggerBlobDownload } from '../lib/zipExport';
import { subscribeToClassesForUser } from '../services/classService';
import {
  classifyMomentKind,
  extractGameIdFromSourceName,
  formatStudentSgfExportName,
  getExportableGameSgf,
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

function formatDateShort(game: GameDoc): string {
  const dt =
    game.finishedAt?.toDate() ??
    game.updatedAt?.toDate() ??
    game.createdAt?.toDate();
  if (!dt) return '—';
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

function formatOrigDate(orig: OriginalGameDoc): string {
  if (orig.date && orig.date.trim()) return orig.date.trim();
  const dt = orig.updatedAt?.toDate();
  if (!dt) return '—';
  const y = dt.getFullYear();
  const m = String(dt.getMonth() + 1).padStart(2, '0');
  const d = String(dt.getDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

interface UnifiedGameRow {
  /** Unique row selection ID (`game:<id>` or `orig:<gameKey>`) */
  rowKey: string;
  source: 'class_game' | 'original_doc';
  category: OriginalGameCategory;
  analysisId: string;
  blackName: string;
  whiteName: string;
  boardSize: number;
  resultLabel: string;
  isPendingVerdict: boolean;
  dateLabel: string;
  subtitle: string;
  classId: string | null;
  sessionType: 'in_class' | 'after_class' | null;
  gameDoc?: GameDoc;
  origDoc?: OriginalGameDoc;
}

export function StudentSgfLibraryPage() {
  const { profile } = useAuth();
  const { t } = useI18n();
  const lib = t.sgfLibrary;
  const navigate = useNavigate();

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

  // Target class for replaying non-class original SGFs on Live Big Board
  const [targetReplayClassId, setTargetReplayClassId] = useState('');

  // Filters
  const [classFilter, setClassFilter] = useState('all');
  const [statusFilter, setStatusFilter] = useState<
    'all' | 'unanalyzed' | 'analyzed' | 'pending_verdict'
  >('all');
  const [sessionFilter, setSessionFilter] = useState<
    'all' | 'in_class' | 'after_class'
  >('all');
  const [searchQuery, setSearchQuery] = useState('');

  // Multi-selection for batch ZIP export
  const [selectedKeys, setSelectedKeys] = useState<Set<string>>(() => new Set());
  const importInputRef = useRef<HTMLInputElement | null>(null);
  const uploadSgfInputRef = useRef<HTMLInputElement | null>(null);

  // Standalone Replay Viewer/Editor & Quick Pool Tagging Modals
  const [editingRow, setEditingRow] = useState<UnifiedGameRow | null>(null);
  const [taggingRow, setTaggingRow] = useState<UnifiedGameRow | null>(null);
  const [analyzingRows, setAnalyzingRows] = useState<
    Record<string, { startedAtMs: number; title: string }>
  >({});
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
    if (!targetReplayClassId && classes.length > 0) {
      setTargetReplayClassId(classes[0].id);
    }
  }, [classes, targetReplayClassId]);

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

  const silentReloadAnalyses = async () => {
    try {
      const mergedRes = await listMergedGameAnalyses();
      setAnalyses(mergedRes.analyses);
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

  // Auto-poll Firestore analyses every 4s if any game has active remote status === 'running' (survives refresh!)
  const hasRemoteRunning = useMemo(() => {
    for (const docItem of analyses.values()) {
      if (isDocRemotelyRunning(docItem)) return true;
    }
    return false;
  }, [analyses]);

  useEffect(() => {
    if (!hasRemoteRunning || activeAnalyzingCount > 0) return;
    const id = window.setInterval(() => {
      void silentReloadAnalyses();
    }, 4000);
    return () => window.clearInterval(id);
  }, [hasRemoteRunning, activeAnalyzingCount]);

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
      rows.push({
        rowKey: `game:${g.id}`,
        source: 'class_game',
        category: 'student',
        analysisId: g.id,
        blackName: g.blackName || 'Black',
        whiteName: g.whiteName || 'White',
        boardSize: g.boardSize,
        resultLabel:
          g.result === 'Pending'
            ? t.games.pendingTeacherVerdict
            : g.result || '—',
        isPendingVerdict: g.result === 'Pending',
        dateLabel: formatDateShort(g),
        subtitle: classNameById.get(g.classId) || g.classId,
        classId: g.classId,
        sessionType: g.sessionType ?? 'after_class',
        gameDoc: g,
      });
    }
    for (const orig of originalGames) {
      const displayB =
        orig.blackName ||
        orig.fileName.replace(/\.sgf$/i, '');
      const displayW = orig.whiteName || '';
      rows.push({
        rowKey: `orig:${orig.gameKey}`,
        source: 'original_doc',
        category: orig.category,
        analysisId: toOriginalAnalysisId(orig.gameKey),
        blackName: displayB,
        whiteName: displayW,
        boardSize: orig.boardSize ?? 19,
        resultLabel: orig.result || '—',
        isPendingVerdict: false,
        dateLabel: formatOrigDate(orig),
        subtitle: orig.event || orig.fileName,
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

  const filteredRows = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return allRows.filter((row) => {
      if (row.category !== activeCategory) return false;
      if (activeCategory === 'student') {
        if (classFilter !== 'all' && row.classId !== classFilter) return false;
        if (sessionFilter !== 'all' && row.sessionType !== sessionFilter) {
          return false;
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
        const hay = `${row.blackName} ${row.whiteName} ${row.subtitle} ${row.origDoc?.fileName ?? ''} ${row.dateLabel}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    allRows,
    activeCategory,
    analyses,
    classFilter,
    sessionFilter,
    statusFilter,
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
        const prev = nextMap.get(analysisId)?.moments ?? [];
        const merged = mergeGameKeyMoments(prev, bucket.moments);
        await saveGameAnalysis({
          gameId: analysisId,
          classId: bucket.classId,
          moments: merged,
          actorUid: profile.uid,
        });
        nextMap.set(analysisId, {
          gameId: analysisId,
          classId: bucket.classId,
          moments: merged,
          updatedBy: profile.uid,
          updatedAt: null,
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

  const handleOpenLiveReplay = (row: UnifiedGameRow) => {
    if (row.source === 'class_game' && row.gameDoc) {
      navigate(
        `/academy/class/${row.gameDoc.classId}?tab=live&reviewGameId=${row.gameDoc.id}`
      );
      return;
    }
    if (row.origDoc) {
      const destClassId = targetReplayClassId || classes[0]?.id;
      if (!destClassId) {
        setError(lib.noClassForReplayError);
        return;
      }
      navigate(
        `/academy/class/${destClassId}?tab=live&reviewOriginalKey=${encodeURIComponent(row.origDoc.gameKey)}`
      );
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

  const handleOneClickAutoAnalyze = async (row: UnifiedGameRow) => {
    if (!profile) return;
    setError(null);
    setNotice(null);
    setLastAnalyzedSuccess(null);

    if (!isCloudAutoAnalysisConfigured()) {
      setNotice(lib.autoAnalyzeSetupHint);
      return;
    }

    const rowTitle = getRowTitle(row);
    const startedAtMs = Date.now();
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
      await silentReloadAnalyses();
      const found = res.momentsCount ?? 0;
      if (found > 0) {
        setLastAnalyzedSuccess({ row, momentsCount: found });
      } else {
        setNotice(lib.autoAnalyzeZeroMomentsNotice);
      }
    } catch (err) {
      await silentReloadAnalyses();
      const msg = err instanceof Error ? err.message : String(err);
      setError(msg);
      setLocalRowErrors((prev) => ({ ...prev, [row.rowKey]: msg }));
    } finally {
      setAnalyzingRows((prev) => {
        const next = { ...prev };
        delete next[row.rowKey];
        return next;
      });
    }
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

        {/* Target class picker for Live Replay */}
        {classes.length > 0 && (
          <div className="flex items-center gap-2">
            <span className="text-[11px] font-semibold text-stone-500">
              {lib.replayClassLabel}
            </span>
            <select
              value={targetReplayClassId}
              onChange={(e) => setTargetReplayClassId(e.target.value)}
              className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-semibold text-stone-800"
            >
              {classes.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.name}
                </option>
              ))}
            </select>
          </div>
        )}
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
              onClick={() => setEditingRow(lastAnalyzedSuccess.row)}
              className="cursor-pointer rounded-lg bg-stone-900 px-3 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
            >
              🔍 {lib.viewEditReplayBtn}
            </button>
            <button
              type="button"
              onClick={() => setTaggingRow(lastAnalyzedSuccess.row)}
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

          <input
            type="search"
            value={searchQuery}
            onChange={(e) => setSearchQuery(e.target.value)}
            placeholder={lib.searchPlaceholder}
            className="w-52 rounded-lg border border-stone-300 bg-white px-3 py-1.5 text-xs text-stone-800"
          />
        </div>

        <div className="flex items-center gap-2 text-xs">
          <span className="text-stone-500">
            {fmt(lib.totalCount, { count: filteredRows.length })}
          </span>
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
              const isAnalyzing =
                Boolean(localRun) || isDocRemotelyRunning(analysis);
              const staleTimedOut = !localRun && isDocStaleRunning(analysis);
              const rowErrMsg =
                localRowErrors[row.rowKey] ||
                analysis?.errorMessage ||
                (staleTimedOut ? 'Previous run timed out. Please retry.' : '');
              const isFailed =
                !isAnalyzing &&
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
                        <p className="truncate text-sm font-bold text-stone-900">
                          ● {row.blackName}
                          {row.whiteName ? ` vs ○ ${row.whiteName}` : ''}
                        </p>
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
                      <p className="mt-0.5 text-[11px] text-stone-500">
                        {row.subtitle} · {row.dateLabel}
                        {row.gameDoc && (
                          <>
                            {' '}
                            · {row.gameDoc.moves.length} {lib.movesUnit}
                          </>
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

                    {/* Standalone View / Edit Replay (no classroom required, delete key moves without touching Pool!) */}
                    <button
                      type="button"
                      onClick={() => setEditingRow(row)}
                      className="cursor-pointer rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs font-bold text-stone-800 hover:bg-stone-100"
                    >
                      🔍 {momentsCount > 0 ? lib.viewEditReplayBtn : lib.viewBoardBtn}
                    </button>

                    {/* 1-Click Auto-Analyze (for any unanalyzed game!) OR Quick Tag & Classify into Pool */}
                    {momentsCount === 0 ? (
                      <button
                        type="button"
                        disabled={busy || isAnalyzing}
                        onClick={() => void handleOneClickAutoAnalyze(row)}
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
                    ) : (
                      <button
                        type="button"
                        onClick={() => setTaggingRow(row)}
                        className="cursor-pointer rounded-lg border border-emerald-300 bg-emerald-50 px-2.5 py-1.5 text-xs font-bold text-emerald-900 hover:bg-emerald-100"
                      >
                        🏷️ {lib.quickTagPoolBtn}
                      </button>
                    )}

                    <button
                      type="button"
                      onClick={() => handleOpenLiveReplay(row)}
                      className="cursor-pointer rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-amber-700"
                    >
                      🎓 {lib.reviewInClassBtn}
                    </button>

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

      {/* Standalone View & Edit Replay Modal (no classroom needed!) */}
      {editingRow && (
        <SgfReplayEditorModal
          analysisId={editingRow.analysisId}
          classId={editingRow.classId ?? ''}
          title={getRowTitle(editingRow)}
          sourceFileName={getRowSourceFileName(editingRow)}
          sgf={getRowSgf(editingRow)}
          initialMoments={analyses.get(editingRow.analysisId)?.moments ?? []}
          initialHiddenMoves={
            analyses.get(editingRow.analysisId)?.hiddenMoveNumbers ?? []
          }
          actorUid={profile.uid}
          onChanged={(nextMoments, nextHidden) =>
            handleModalMomentsChanged(editingRow, nextMoments, nextHidden)
          }
          onOpenQuickTag={() => {
            const target = editingRow;
            setEditingRow(null);
            setTaggingRow(target);
          }}
          onOpenInLiveClass={() => {
            const target = editingRow;
            setEditingRow(null);
            handleOpenLiveReplay(target);
          }}
          onClose={() => setEditingRow(null)}
        />
      )}

      {/* Quick Pool Tagging & Classification Modal */}
      {taggingRow && (
        <QuickPoolTagModal
          analysisId={taggingRow.analysisId}
          classId={taggingRow.classId ?? ''}
          title={getRowTitle(taggingRow)}
          sourceFileName={getRowSourceFileName(taggingRow)}
          category={taggingRow.category}
          moments={analyses.get(taggingRow.analysisId)?.moments ?? []}
          hiddenMoves={
            analyses.get(taggingRow.analysisId)?.hiddenMoveNumbers ?? []
          }
          actorUid={profile.uid}
          onSaved={(updatedMoments) =>
            handleModalMomentsChanged(taggingRow, updatedMoments)
          }
          onClose={() => setTaggingRow(null)}
        />
      )}
    </main>
  );
}
