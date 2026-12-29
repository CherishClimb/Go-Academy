import { useCallback, useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { SgfAutoSolveView } from '../components/SgfAutoSolveView';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../context/LanguageContext';
import { subscribeToClassesForUser } from '../services/classService';
import { listLectures, type LectureDoc } from '../services/lectureService';
import type { AuthorDraftPuzzle } from '../types/curriculum';
import type { ClassDoc } from '../types/models';
import type { PuzzleLevel } from '../types/puzzle';
import { AuthorPage } from './AuthorPage';
import { ProblemPoolView } from './CurriculumPage';

type ProblemBankTab = 'pool' | 'author' | 'solve';

function parseTab(raw: string | null): ProblemBankTab {
  if (raw === 'author' || raw === 'solve' || raw === 'pool') return raw;
  return 'pool';
}

export function ProblemBankPage() {
  const { profile } = useAuth();
  const { locale } = useI18n();
  const [searchParams, setSearchParams] = useSearchParams();
  const activeTab = parseTab(searchParams.get('tab'));

  const [lectures, setLectures] = useState<LectureDoc[]>([]);
  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [poolRefreshKey, setPoolRefreshKey] = useState(0);
  const [incomingAuthorDraft, setIncomingAuthorDraft] =
    useState<AuthorDraftPuzzle | null>(null);

  const isStaff =
    profile?.status === 'active' &&
    (profile.role === 'teacher' || profile.role === 'admin');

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
    const nextParams = new URLSearchParams(searchParams);
    nextParams.set('tab', next);
    setSearchParams(nextParams, { replace: true });
  }

  const labels =
    locale === 'de'
      ? {
          title: 'Aufgabenbank',
          poolTab: '1. Aufgabenpool',
          poolDesc: 'Fertige Aufgaben verwalten & Kursen zuordnen',
          authorTab: '2. Aufgaben erstellen',
          authorDesc: 'Eigene Stellung bauen, Varianten & Tags pflegen',
          solveTab: '3. Antworten generieren',
          solveDesc: 'SGF hochladen & mit KataGo automatisch lösen',
        }
      : locale === 'en'
        ? {
            title: 'Problem Bank',
            poolTab: '1. Problem Pool',
            poolDesc: 'Browse ready puzzles & assign to lectures',
            authorTab: '2. Author Mode',
            authorDesc: 'Create puzzles, edit variation trees & tag',
            solveTab: '3. Auto-Solve Answers',
            solveDesc: 'Upload SGFs & run KataGo to generate answers',
          }
        : {
            title: '练习题库',
            poolTab: '1. 题库池',
            poolDesc: '管理已做好的题目并一键加入讲义',
            authorTab: '2. 出题模式',
            authorDesc: '老师自己摆棋、建变化树并打标签',
            solveTab: '3. 标注答案',
            solveDesc: '上传无答案 SGF，用 KataGo 自动跑答案',
          };

  return (
    <main
      className={`mx-auto space-y-5 px-3 py-6 sm:px-6 ${
        activeTab === 'author' ? 'max-w-[1440px]' : 'max-w-6xl'
      }`}
    >
      {/* Unified 3-Tab Header */}
      <section className="rounded-2xl border border-stone-200 bg-white px-5 py-4 shadow-xs">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <h1 className="text-lg font-bold text-stone-900">{labels.title}</h1>
          <div className="flex flex-wrap items-center gap-2">
            {(
              [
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
                {
                  id: 'solve' as const,
                  label: labels.solveTab,
                  desc: labels.solveDesc,
                  activeCls: 'bg-emerald-700 text-white border-emerald-700',
                },
              ] as const
            ).map((tab) => {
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
          key={poolRefreshKey}
          kind="puzzle"
          uid={profile?.uid ?? ''}
          lectures={lectures}
          classes={classes}
          initialLevelFilter={initialLevel}
          initialSearch={searchParams.get('q') ?? ''}
          onRefreshLectures={() => void loadLecturesList()}
        />
      )}

      {activeTab === 'author' && isStaff && (
        <AuthorPage
          embedded
          incomingDraft={incomingAuthorDraft}
          onIncomingDraftConsumed={() => setIncomingAuthorDraft(null)}
        />
      )}

      {activeTab === 'solve' && isStaff && (
        <SgfAutoSolveView
          uid={profile?.uid ?? ''}
          onSavedToPool={() => setPoolRefreshKey((k) => k + 1)}
          onSendToAuthor={(draft) => {
            setIncomingAuthorDraft(draft);
            setActiveTab('author');
          }}
        />
      )}
    </main>
  );
}

export default ProblemBankPage;
