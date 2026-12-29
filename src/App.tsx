import {
  Component,
  lazy,
  Suspense,
  type ComponentType,
  type ErrorInfo,
  type ReactNode,
} from 'react';
import { BrowserRouter, Navigate, Route, Routes, useParams } from 'react-router-dom';
import { Navbar } from './components/Navbar';
import { ProtectedRoute } from './components/ProtectedRoute';
import { AuthProvider } from './context/AuthContext';
import { LanguageProvider, useI18n } from './context/LanguageContext';
import { HomePage } from './pages/HomePage';

/**
 * Wraps React.lazy so transient network hiccups or post-deploy chunk hash rotations
 * retry once cleanly instead of leaving the user on a broken blank screen.
 */
function lazyWithRetry<T extends ComponentType<unknown>>(
  importer: () => Promise<{ default: T }>
) {
  return lazy(async () => {
    try {
      return await importer();
    } catch (firstErr) {
      // Retry once after a short delay (handles brief network blips)
      await new Promise((r) => window.setTimeout(r, 350));
      try {
        return await importer();
      } catch {
        // Likely stale HTML referencing old chunk hashes after a new deploy -> reload once
        const key = 'fwga_chunk_reload_at';
        const last = Number(sessionStorage.getItem(key) || '0');
        if (Date.now() - last > 15_000) {
          sessionStorage.setItem(key, String(Date.now()));
          window.location.reload();
          // Return a never-resolving promise while the browser navigates so React doesn't flash an error
          return new Promise<{ default: T }>(() => {});
        }
        throw firstErr;
      }
    }
  });
}

class RouteErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null }
> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error('Route error caught by boundary:', error, info);
  }

  render() {
    if (this.state.error) {
      let lang = 'de';
      try {
        if (typeof window !== 'undefined') {
          lang = window.localStorage.getItem('fwga_locale_v1') || 'de';
        }
      } catch {
        lang = 'de';
      }
      const title =
        lang === 'zh'
          ? '页面已更新或连接暂时中断'
          : lang === 'en'
            ? 'Page updated or connection interrupted'
            : 'Seite aktualisiert oder Verbindung unterbrochen';
      const subtitle =
        lang === 'zh'
          ? '请点击下方按钮重新加载，即可恢复正常。'
          : lang === 'en'
            ? 'Please reload the page to continue.'
            : 'Bitte lade die Seite kurz neu, dann geht es sofort weiter.';
      const reloadLabel =
        lang === 'zh'
          ? '重新加载页面'
          : lang === 'en'
            ? 'Reload Page'
            : 'Seite neu laden';
      return (
        <main className="mx-auto max-w-lg px-4 py-16 text-center">
          <div className="rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
            <h1 className="text-base font-bold text-stone-900">{title}</h1>
            <p className="mt-2 text-xs text-stone-600">{subtitle}</p>
            <button
              type="button"
              onClick={() => window.location.reload()}
              className="mt-4 cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800"
            >
              {reloadLabel}
            </button>
          </div>
        </main>
      );
    }
    return this.props.children;
  }
}

const AcademyPage = lazyWithRetry(() =>
  import('./pages/AcademyPage').then((m) => ({ default: m.AcademyPage }))
);
const ClassPage = lazyWithRetry(() =>
  import('./pages/ClassPage').then((m) => ({ default: m.ClassPage }))
);
function PracticeRedirect() {
  const { classId } = useParams<{ classId: string }>();
  return (
    <Navigate
      to={classId ? `/academy/class/${classId}?tab=workbook` : '/academy'}
      replace
    />
  );
}

const WarmupPage = lazyWithRetry(() =>
  import('./pages/WarmupPage').then((m) => ({ default: m.WarmupPage }))
);
const ClassReviewPage = lazyWithRetry(() =>
  import('./pages/ClassReviewPage').then((m) => ({
    default: m.ClassReviewPage,
  }))
);
const GameRoomPage = lazyWithRetry(() =>
  import('./pages/GameRoomPage').then((m) => ({
    default: m.GameRoomPage,
  }))
);
const LivePickPage = lazyWithRetry(() =>
  import('./pages/LivePickPage').then((m) => ({
    default: m.LivePickPage,
  }))
);
const CurriculumPage = lazyWithRetry(() =>
  import('./pages/CurriculumPage').then((m) => ({ default: m.CurriculumPage }))
);
const ProblemBankPage = lazyWithRetry(() =>
  import('./pages/ProblemBankPage').then((m) => ({
    default: m.ProblemBankPage,
  }))
);
const StudentSgfLibraryPage = lazyWithRetry(() =>
  import('./pages/StudentSgfLibraryPage').then((m) => ({
    default: m.StudentSgfLibraryPage,
  }))
);
const AdminPage = lazyWithRetry(() =>
  import('./pages/AdminPage').then((m) => ({ default: m.AdminPage }))
);
const TeacherDojoPage = lazyWithRetry(() =>
  import('./pages/TeacherDojoPage').then((m) => ({
    default: m.TeacherDojoPage,
  }))
);

function RouteLoadingFallback() {
  const { t } = useI18n();
  return (
    <div className="flex min-h-[40vh] items-center justify-center text-sm text-stone-500">
      {t.nav.routeLoading}
    </div>
  );
}

export function App() {
  return (
    <LanguageProvider>
      <AuthProvider>
        <BrowserRouter>
          <div className="min-h-screen bg-stone-50 text-stone-900">
            <Navbar />
            <RouteErrorBoundary>
              <Suspense fallback={<RouteLoadingFallback />}>
                <Routes>
                  {/* Auth entry point (Sign-In / Register when signed out; Academy Hub when active) */}
                  <Route path="/academy" element={<AcademyPage />} />

                  {/* Gated routes: entire website requires active signed-in member */}
                  <Route element={<ProtectedRoute />}>
                    <Route path="/" element={<HomePage />} />
                    <Route path="/academy/class/:classId" element={<ClassPage />} />
                    <Route path="/academy/class/:classId/warmup" element={<WarmupPage />} />
                    <Route path="/academy/class/:classId/practice" element={<PracticeRedirect />} />
                    <Route path="/academy/class/:classId/game/:gameId" element={<GameRoomPage />} />
                    <Route path="/academy/class/:classId/live-pick" element={<LivePickPage />} />
                    <Route path="/class/:classId" element={<ClassPage />} />
                    <Route path="/class/:classId/warmup" element={<WarmupPage />} />
                    <Route path="/class/:classId/practice" element={<PracticeRedirect />} />
                    <Route path="/class/:classId/game/:gameId" element={<GameRoomPage />} />
                    <Route path="/class/:classId/live-pick" element={<LivePickPage />} />
                    <Route path="/academy/*" element={<Navigate to="/academy" replace />} />
                  </Route>

                  {/* Gated routes: active teachers & admins only */}
                  <Route element={<ProtectedRoute allowedRoles={['teacher', 'admin']} />}>
                    <Route path="/academy/class/:classId/review" element={<ClassReviewPage />} />
                    <Route path="/class/:classId/review" element={<ClassReviewPage />} />
                    <Route path="/curriculum" element={<CurriculumPage />} />
                    <Route path="/problem-bank" element={<ProblemBankPage />} />
                    <Route
                      path="/author"
                      element={<Navigate to="/problem-bank?tab=author" replace />}
                    />
                    <Route path="/sgf-library" element={<StudentSgfLibraryPage />} />
                  </Route>

                  {/* Gated routes: active admins only (private Dojo prototype + Admin console) */}
                  <Route element={<ProtectedRoute allowedRoles={['admin']} />}>
                    <Route path="/dojo" element={<TeacherDojoPage />} />
                    <Route path="/admin" element={<AdminPage />} />
                  </Route>

                  {/* Fallback */}
                  <Route path="*" element={<Navigate to="/academy" replace />} />
                </Routes>
              </Suspense>
            </RouteErrorBoundary>
          </div>
        </BrowserRouter>
      </AuthProvider>
    </LanguageProvider>
  );
}

export default App;
