import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { SgfAutoSolveView } from '../components/SgfAutoSolveView';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../context/LanguageContext';
import { subscribeToClassesForUser } from '../services/classService';
import { listLectures, type LectureDoc } from '../services/lectureService';
import type { ClassDoc } from '../types/models';
import type { PuzzleLevel } from '../types/puzzle';
import { AuthorPage } from './AuthorPage';
import { ProblemPoolView } from './CurriculumPage';

type ProblemBankTab = 'pool' | 'author' | 'solve';

function parseTab(raw: string | null, isAdmin: boolean): ProblemBankTab {
  if (raw === 'author') return 'author';
  if (raw === 'solve' && isAdmin) return 'solve';
  return 'pool';
}

export function ProblemBankPage() {
  const { profile } = useAuth();
  const { locale } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();

  const isStaff =
    profile?.status === 'active' &&
    (profile.role === 'teacher' || profile.role === 'admin');
  const isAdmin = profile?.status === 'active' && profile.role === 'admin';

  const activeTab = parseTab(searchParams.get('tab'), isAdmin);

  const [lectures, setLectures] = useState<LectureDoc[]>([]);
  const [classes, setClasses] = useState<ClassDoc[]>([]);

  const initialLevelRaw = searchParams.get('level');
  const initialLevel: 'all' | PuzzleLevel =
    initialLevelRaw === 'beginner' ||
    initialLevelRaw === '15k-9k' ||
    initialLevelRaw === '8k-4k' ||
    initialLevelRaw === '3k-1k' ||
    initialLevelRaw === '1d-3d' ||
    initialLevelRaw === '4d+'
      ? initialLevelRaw
      : 'all';

  // Ensure non-admin teachers visiting ?tab=solve cleanly fall back to pool
  useEffect(() => {
    if (searchParams.get('tab') === 'solve' && !isAdmin) {
      const nextParams = new URLSearchParams(searchParams);
      nextParams.set('tab', 'pool');
      setSearchParams(nextParams, { replace: true });
    }
  }, [searchParams, isAdmin, setSearchParams]);

  const loadLecturesList = useCallback(async () => {
    if (!isStaff) return;
    try {
      const list = await listLectures({ onlyPublished: false });
      setLectures(list);
    } catch {
      // ignore transient lecture load errors when browsing problem bank
    }
  }, [isStaff]);

  useEffect(() => {
    void loadLecturesList();
  }, [loadLecturesList]);

  useEffect(() => {
    if (!profile || !isStaff) return;
    return subscribeToClassesForUser(
      profile,
      (list) => setClasses(list.filter((c) => !c.archived)),
      () => {}
    );
  }, [profile, isStaff]);

  function setActiveTab(next: ProblemBankTab) {
    if (next === 'solve' && !isAdmin) return;
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('tab', next);
    setSearchParams(nextParams, { replace: true });
  }

  const labels =
    locale === 'de'
      ? {
          title: 'Aufgabenbank',
          poolTab: '1. Aufgabenpool',
          poolDesc: 'Fertige Original-Aufgaben verwalten & Kursen zuordnen',
          authorTab: '2. Aufgaben erstellen',
          authorDesc: 'Eigene Stellung bauen, Varianten & Tags pflegen',
          solveTab: '3. Sammlung lösen (Admin)',
          solveDesc: 'Klassiker-SGF-Bände mit KataGo lösen & JSON exportieren',
        }
      : locale === 'en'
        ? {
            title: 'Problem Bank',
            poolTab: '1. Problem Pool',
            poolDesc: 'Browse ready original puzzles & assign to lectures',
            authorTab: '2. Author Mode',
            authorDesc: 'Create puzzles, edit variation trees & tag',
            solveTab: '3. Solve Collection (Admin)',
            solveDesc: 'Run KataGo on classical SGF books & export JSON',
          }
        : {
            title: '练习题库',
            poolTab: '1. 题库池',
            poolDesc: '管理已做好的原创题目并一键加入讲义',
            authorTab: '2. 出题模式',
            authorDesc: '老师自己摆棋、建变化树并打标签',
            solveTab: '3. 题集标注答案（Admin）',
            solveDesc: '上传官子谱等无答案题集 · KataGo 跑答案并导出 JSON',
          };

  const visibleTabs = [
    {
      id: 'pool' as const,
      label: labels.poolTab,
      desc: labels.poolDesc,
      activeCls: 'bg-stone-900 text-white border-stone-900',
    },
    {
      id: 'author' as const,
      label: labels.authorTab,
      desc: labels.authorDesc,
      activeCls: 'bg-amber-600 text-white border-amber-600',
    },
    ...(isAdmin
      ? [
          {
            id: 'solve' as const,
            label: labels.solveTab,
            desc: labels.solveDesc,
            activeCls: 'bg-emerald-700 text-white border-emerald-700',
          },
        ]
      : []),
  ];

  return (
    <main
      className={`mx-auto space-y-5 px-3 py-6 sm:px-6 ${
        activeTab === 'author' ? 'max-w-[1440px]' : 'max-w-6xl'
      }`}
    >
      {/* Unified Sub-Tab Header */}
      <section className="rounded-2xl border border-stone-200 bg-white px-5 py-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-lg font-bold text-stone-900">{labels.title}</h1>
          <div className="flex flex-wrap items-center gap-2">
            {visibleTabs.map((tab) => {
              const isActive = activeTab === tab.id;
              return (
                <button
                  key={tab.id}
                  type="button"
                  onClick={() => setActiveTab(tab.id)}
                  title={tab.desc}
                  className={`cursor-pointer rounded-xl border px-4 py-2 text-left transition ${
                    isActive
                      ? tab.activeCls
                      : 'border-stone-200 bg-stone-50 text-stone-700 hover:bg-stone-100'
                  }`}
                >
                  <div className="text-sm font-bold">{tab.label}</div>
                  <div
                    className={`text-[11px] ${
                      isActive ? 'text-white/85' : 'text-stone-500'
                    }`}
                  >
                    {tab.desc}
                  </div>
                </button>
              );
            })}
          </div>
        </div>
      </section>

      {activeTab === 'pool' && isStaff && (
        <ProblemPoolView
          kind="puzzle"
          uid={profile?.uid ?? ''}
          lectures={lectures}
          classes={classes}
          initialLevelFilter={initialLevel}
          initialSearch={searchParams.get('q') ?? ''}
          onRefreshLectures={() => void loadLecturesList()}
        />
      )}

      {activeTab === 'author' && isStaff && <AuthorPage embedded />}

      {activeTab === 'solve' && isAdmin && <SgfAutoSolveView />}
    </main>
  );
}

export default ProblemBankPage;
