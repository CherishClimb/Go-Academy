import { useEffect, useMemo, useRef, useState, type ChangeEvent } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import { buildZipBlob, triggerBlobDownload } from '../lib/zipExport';
import { subscribeToClassesForUser } from '../services/classService';
import {
  classifyMomentKind,
  extractGameIdFromSourceName,
  formatStudentSgfExportName,
  getExportableGameSgf,
  listAllGameAnalyses,
  listSavedStudentGames,
  mergeGameKeyMoments,
  parseKeyMomentsBundle,
  saveGameAnalysis,
  type GameAnalysisDoc,
  type GameKeyMoment,
} from '../services/gameAnalysisService';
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

export function StudentSgfLibraryPage() {
  const { profile } = useAuth();
  const { t } = useI18n();
  const lib = t.sgfLibrary;
  const navigate = useNavigate();

  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [games, setGames] = useState<GameDoc[]>([]);
  const [analyses, setAnalyses] = useState<Map<string, GameAnalysisDoc>>(
    () => new Map()
  );
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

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
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const importInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!profile) return;
    return subscribeToClassesForUser(
      profile,
      (list) => setClasses(list.filter((c) => !c.archived)),
      (err) => setError(err.message)
    );
  }, [profile]);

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

  useEffect(() => {
    if (!profile) return;
    if (profile.role !== 'admin' && classes.length === 0) {
      setGames([]);
      setLoading(false);
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError(null);
    const classIds =
      profile.role === 'admin' ? undefined : classes.map((c) => c.id);

    Promise.all([listSavedStudentGames(classIds), listAllGameAnalyses()])
      .then(([gameList, analysisMap]) => {
        if (cancelled) return;
        setGames(gameList);
        setAnalyses(analysisMap);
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

  const filteredGames = useMemo(() => {
    const q = searchQuery.trim().toLowerCase();
    return games.filter((g) => {
      if (classFilter !== 'all' && g.classId !== classFilter) return false;
      const sess = g.sessionType ?? 'after_class';
      if (sessionFilter !== 'all' && sess !== sessionFilter) return false;
      const analysis = analyses.get(g.id);
      const hasMoments = (analysis?.moments.length ?? 0) > 0;
      if (statusFilter === 'analyzed' && !hasMoments) return false;
      if (statusFilter === 'unanalyzed' && hasMoments) return false;
      if (statusFilter === 'pending_verdict' && g.result !== 'Pending') {
        return false;
      }
      if (q) {
        const hay = `${g.blackName} ${g.whiteName ?? ''} ${classNameById.get(g.classId) ?? ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
  }, [
    games,
    analyses,
    classFilter,
    sessionFilter,
    statusFilter,
    searchQuery,
    classNameById,
  ]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAllFiltered = () => {
    setSelectedIds(new Set(filteredGames.map((g) => g.id)));
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
  };

  const handleBatchExportZip = () => {
    const chosen = games.filter((g) => selectedIds.has(g.id));
    if (chosen.length === 0) return;
    setError(null);
    const usedNames = new Set<string>();
    const entries = chosen.map((g) => {
      let name = formatStudentSgfExportName(g);
      if (usedNames.has(name)) {
        name = name.replace(/\.sgf$/i, `_${usedNames.size}.sgf`);
      }
      usedNames.add(name);
      return {
        name,
        content: getExportableGameSgf(g),
      };
    });
    const zipBlob = buildZipBlob(entries);
    const today = new Date().toISOString().slice(0, 10);
    triggerBlobDownload(zipBlob, `student_games_${today}_${chosen.length}.zip`);
    setNotice(fmt(lib.exportDoneNotice, { count: chosen.length }));
  };

  const handleSingleDownloadSgf = (game: GameDoc) => {
    const sgf = getExportableGameSgf(game);
    const blob = new Blob([sgf], { type: 'application/x-go-sgf' });
    triggerBlobDownload(blob, formatStudentSgfExportName(game));
  };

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

      const incomingByGame = new Map<string, GameKeyMoment[]>();

      for (const file of files) {
        const text = await file.text();
        const puzzles = parseKeyMomentsBundle(text);

        for (const p of puzzles) {
          const moveNum =
            typeof p.moveNumber === 'number' && p.moveNumber >= 1
              ? p.moveNumber
              : null;
          if (!moveNum) continue;

          // Match 1: deterministic `__<gameId>` embedded in exported SGF filename
          let matchedGame: GameDoc | undefined;
          if (p.sourceGame) {
            const embeddedId = extractGameIdFromSourceName(p.sourceGame);
            if (embeddedId) {
              matchedGame = gameById.get(embeddedId);
            }
          }

          // Match 2: fallback by player names + board size if filename was renamed
          if (!matchedGame && p.sourceGame) {
            const normSrc = normalizeToken(p.sourceGame);
            matchedGame = games.find((g) => {
              if (g.boardSize !== p.boardSize) return false;
              const bn = normalizeToken(g.blackName);
              const wn = normalizeToken(g.whiteName ?? '');
              return Boolean(bn && wn && normSrc.includes(bn) && normSrc.includes(wn));
            });
          }

          if (!matchedGame) continue;

          const moment: GameKeyMoment = {
            moveNumber: moveNum,
            kind: classifyMomentKind(p),
            puzzle: {
              ...p,
              sourceCategory: 'student',
            },
            savedPoolId: null,
          };

          const list = incomingByGame.get(matchedGame.id) ?? [];
          list.push(moment);
          incomingByGame.set(matchedGame.id, list);
        }
      }

      if (incomingByGame.size === 0) {
        setError(lib.importNoMatchError);
        return;
      }

      let totalMoments = 0;
      const nextMap = new Map(analyses);
      for (const [gameId, newMoments] of incomingByGame.entries()) {
        const gameDoc = gameById.get(gameId);
        if (!gameDoc) continue;
        const prev = nextMap.get(gameId)?.moments ?? [];
        const merged = mergeGameKeyMoments(prev, newMoments);
        await saveGameAnalysis({
          gameId,
          classId: gameDoc.classId,
          moments: merged,
          actorUid: profile.uid,
        });
        nextMap.set(gameId, {
          gameId,
          classId: gameDoc.classId,
          moments: merged,
          updatedBy: profile.uid,
          updatedAt: null,
        });
        totalMoments += newMoments.length;
      }

      setAnalyses(nextMap);
      setNotice(
        fmt(lib.importDoneNotice, {
          games: incomingByGame.size,
          moments: totalMoments,
        })
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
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

        {/* Batch Actions */}
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={selectedIds.size === 0 || busy}
            onClick={handleBatchExportZip}
            className="cursor-pointer rounded-xl bg-stone-900 px-4 py-2 text-xs font-bold text-white shadow-xs hover:bg-stone-800 disabled:cursor-not-allowed disabled:opacity-40"
          >
            {fmt(lib.exportZipBtn, { count: selectedIds.size })}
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
            className="cursor-pointer rounded-xl border border-emerald-300 bg-emerald-50 px-4 py-2 text-xs font-bold text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
          >
            {lib.importJsonBtn}
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-200 bg-rose-50 px-4 py-2.5 text-xs font-medium text-rose-900">
          {error}
        </div>
      )}
      {notice && (
        <div className="flex items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2.5 text-xs font-medium text-emerald-900">
          <span>{notice}</span>
          <button
            type="button"
            onClick={() => setNotice(null)}
            className="cursor-pointer font-bold text-emerald-700 hover:underline"
          >
            ✕
          </button>
        </div>
      )}

      {/* Filter Bar */}
      <section className="flex flex-wrap items-center gap-2 rounded-2xl border border-stone-200 bg-white p-3.5 shadow-xs">
        <input
          type="text"
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          placeholder={lib.searchPlaceholder}
          className="min-w-[160px] flex-1 rounded-lg border border-stone-300 px-3 py-1.5 text-xs focus:border-stone-900 focus:outline-none"
        />
        <select
          value={classFilter}
          onChange={(e) => setClassFilter(e.target.value)}
          className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="all">{lib.filterAllClasses}</option>
          {classes.map((c) => (
            <option key={c.id} value={c.id}>
              {c.name}
            </option>
          ))}
        </select>
        <select
          value={sessionFilter}
          onChange={(e) =>
            setSessionFilter(e.target.value as typeof sessionFilter)
          }
          className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="all">{lib.filterAllSession}</option>
          <option value="in_class">{lib.filterInClass}</option>
          <option value="after_class">{lib.filterAfterClass}</option>
        </select>
        <select
          value={statusFilter}
          onChange={(e) =>
            setStatusFilter(e.target.value as typeof statusFilter)
          }
          className="rounded-lg border border-stone-300 bg-white px-2.5 py-1.5 text-xs"
        >
          <option value="all">{lib.filterAllStatus}</option>
          <option value="unanalyzed">{lib.filterUnanalyzed}</option>
          <option value="analyzed">{lib.filterAnalyzed}</option>
          <option value="pending_verdict">{lib.filterPendingVerdict}</option>
        </select>

        <div className="ml-auto flex items-center gap-2 text-xs">
          <span className="font-medium text-stone-500">
            {fmt(lib.totalGamesLabel, { count: filteredGames.length })}
          </span>
          <button
            type="button"
            onClick={selectAllFiltered}
            className="cursor-pointer rounded-md border border-stone-200 px-2 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
          >
            {lib.selectAllBtn}
          </button>
          {selectedIds.size > 0 && (
            <button
              type="button"
              onClick={clearSelection}
              className="cursor-pointer rounded-md border border-stone-200 px-2 py-1 text-[11px] font-semibold text-stone-500 hover:bg-stone-100"
            >
              {lib.clearSelectBtn}
            </button>
          )}
        </div>
      </section>

      {/* Games Table */}
      <section className="overflow-hidden rounded-2xl border border-stone-200 bg-white shadow-xs">
        {loading ? (
          <div className="px-6 py-16 text-center text-xs text-stone-500">
            {t.common.loading}
          </div>
        ) : filteredGames.length === 0 ? (
          <div className="px-6 py-16 text-center text-xs text-stone-500">
            {lib.emptyLibrary}
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-stone-200 bg-stone-50 text-[11px] font-bold text-stone-600">
                <tr>
                  <th className="w-9 px-3 py-3 text-center">✓</th>
                  <th className="px-3 py-3">{lib.colGame}</th>
                  <th className="px-3 py-3">{lib.colClass}</th>
                  <th className="px-3 py-3">{lib.colMeta}</th>
                  <th className="px-3 py-3">{lib.colResult}</th>
                  <th className="px-3 py-3">{lib.colAnalysis}</th>
                  <th className="px-3 py-3 text-right">{lib.colActions}</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {filteredGames.map((g) => {
                  const analysis = analyses.get(g.id);
                  const momentCount = analysis?.moments.length ?? 0;
                  const mistakeCount =
                    analysis?.moments.filter((m) => m.kind === 'mistake').length ?? 0;
                  const brilliantCount =
                    analysis?.moments.filter((m) => m.kind === 'brilliant').length ?? 0;
                  const checked = selectedIds.has(g.id);
                  return (
                    <tr
                      key={g.id}
                      className={
                        checked ? 'bg-amber-50/50' : 'hover:bg-stone-50/80'
                      }
                    >
                      <td className="px-3 py-3 text-center">
                        <input
                          type="checkbox"
                          checked={checked}
                          onChange={() => toggleSelect(g.id)}
                          className="h-4 w-4 cursor-pointer accent-stone-900"
                        />
                      </td>
                      <td className="px-3 py-3">
                        <p className="font-bold text-stone-900">
                          ● {g.blackName} vs ○ {g.whiteName ?? '—'}
                        </p>
                        <p className="mt-0.5 text-[11px] text-stone-500">
                          {formatDateShort(g)} ·{' '}
                          {g.sessionType === 'in_class'
                            ? lib.filterInClass
                            : lib.filterAfterClass}
                        </p>
                      </td>
                      <td className="px-3 py-3 text-stone-700">
                        {classNameById.get(g.classId) ?? g.classId.slice(0, 8)}
                      </td>
                      <td className="px-3 py-3 font-mono text-stone-600">
                        {g.boardSize}×{g.boardSize} · {g.moves.length} 手
                        {g.handicap >= 2 ? ` · H${g.handicap}` : ''}
                      </td>
                      <td className="px-3 py-3">
                        {g.result === 'Pending' ? (
                          <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-bold text-amber-900">
                            ⚖️ {t.games.pendingTeacherVerdict}
                          </span>
                        ) : g.result ? (
                          <span className="font-mono font-bold text-stone-900">
                            {g.result}
                          </span>
                        ) : (
                          <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-semibold text-emerald-800">
                            {t.games.statusActive}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3">
                        {momentCount > 0 ? (
                          <div className="flex flex-wrap items-center gap-1">
                            <span className="rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-900">
                              {fmt(lib.analyzedBadge, { count: momentCount })}
                            </span>
                            {mistakeCount > 0 && (
                              <span className="rounded bg-rose-100 px-1.5 py-0.5 text-[10px] font-semibold text-rose-800">
                                {t.classPage.liveStage.replay.mistakeLabel} {mistakeCount}
                              </span>
                            )}
                            {brilliantCount > 0 && (
                              <span className="rounded bg-amber-100 px-1.5 py-0.5 text-[10px] font-semibold text-amber-900">
                                {t.classPage.liveStage.replay.brilliantLabel} {brilliantCount}
                              </span>
                            )}
                          </div>
                        ) : (
                          <span className="rounded-full bg-stone-100 px-2 py-0.5 text-[11px] text-stone-500">
                            {lib.unanalyzedBadge}
                          </span>
                        )}
                      </td>
                      <td className="px-3 py-3 text-right">
                        <div className="inline-flex flex-wrap items-center justify-end gap-1.5">
                          <button
                            type="button"
                            onClick={() =>
                              navigate(
                                `/academy/class/${g.classId}?reviewGameId=${g.id}`
                              )
                            }
                            className="cursor-pointer rounded-lg border border-amber-300 bg-amber-50 px-2.5 py-1 text-[11px] font-bold text-amber-900 hover:bg-amber-100"
                          >
                            {lib.reviewInClassBtn}
                          </button>
                          <Link
                            to={`/academy/class/${g.classId}/game/${g.id}`}
                            className="rounded-lg border border-stone-200 bg-white px-2.5 py-1 text-[11px] font-semibold text-stone-700 hover:bg-stone-100"
                          >
                            {lib.openRoomBtn}
                          </Link>
                          <button
                            type="button"
                            onClick={() => handleSingleDownloadSgf(g)}
                            className="cursor-pointer rounded-lg border border-stone-200 bg-white px-2 py-1 text-[11px] font-semibold text-stone-600 hover:bg-stone-100"
                          >
                            ⬇ {lib.downloadSgfBtn}
                          </button>
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </section>
    </main>
  );
}

export default StudentSgfLibraryPage;
