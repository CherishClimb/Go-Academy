import { lazy, Suspense } from 'react';
import { BrowserRouter, Navigate, Route, Routes } from 'react-router-dom';
import { Navbar } from './components/Navbar';
import { ProtectedRoute } from './components/ProtectedRoute';
import { AuthProvider } from './context/AuthContext';
import { LanguageProvider, useI18n } from './context/LanguageContext';
import { HomePage } from './pages/HomePage';

const AcademyPage = lazy(() =>
  import('./pages/AcademyPage').then((m) => ({ default: m.AcademyPage }))
);
const ClassPage = lazy(() =>
  import('./pages/ClassPage').then((m) => ({ default: m.ClassPage }))
);
const WarmupPage = lazy(() =>
  import('./pages/WarmupPage').then((m) => ({ default: m.WarmupPage }))
);
const StudentWorkbookPage = lazy(() =>
  import('./pages/StudentWorkbookPage').then((m) => ({
    default: m.StudentWorkbookPage,
  }))
);
const ClassReviewPage = lazy(() =>
  import('./pages/ClassReviewPage').then((m) => ({
    default: m.ClassReviewPage,
  }))
);
const GameRoomPage = lazy(() =>
  import('./pages/GameRoomPage').then((m) => ({
    default: m.GameRoomPage,
  }))
);
const LivePickPage = lazy(() =>
  import('./pages/LivePickPage').then((m) => ({
    default: m.LivePickPage,
  }))
);
const CurriculumPage = lazy(() =>
  import('./pages/CurriculumPage').then((m) => ({ default: m.CurriculumPage }))
);
const AuthorPage = lazy(() =>
  import('./pages/AuthorPage').then((m) => ({ default: m.AuthorPage }))
);
const AdminPage = lazy(() =>
  import('./pages/AdminPage').then((m) => ({ default: m.AdminPage }))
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
            <Suspense fallback={<RouteLoadingFallback />}>
              <Routes>
                {/* Public Fun with Go platform shell */}
                <Route path="/" element={<HomePage />} />

                {/* Fun with Go Academy entry (Auth screen when signed out; Hub when active) */}
                <Route path="/academy" element={<AcademyPage />} />

                {/* Gated routes: active registered users only (student / teacher / admin) */}
                <Route element={<ProtectedRoute />}>
                  <Route path="/academy/class/:classId" element={<ClassPage />} />
                  <Route path="/academy/class/:classId/warmup" element={<WarmupPage />} />
                  <Route path="/academy/class/:classId/practice" element={<StudentWorkbookPage />} />
                  <Route path="/academy/class/:classId/review" element={<ClassReviewPage />} />
                  <Route path="/academy/class/:classId/game/:gameId" element={<GameRoomPage />} />
                  <Route path="/academy/class/:classId/live-pick" element={<LivePickPage />} />
                  <Route path="/class/:classId" element={<ClassPage />} />
                  <Route path="/class/:classId/warmup" element={<WarmupPage />} />
                  <Route path="/class/:classId/practice" element={<StudentWorkbookPage />} />
                  <Route path="/class/:classId/review" element={<ClassReviewPage />} />
                  <Route path="/class/:classId/game/:gameId" element={<GameRoomPage />} />
                  <Route path="/class/:classId/live-pick" element={<LivePickPage />} />
                  <Route path="/curriculum" element={<CurriculumPage />} />
                  <Route path="/academy/*" element={<Navigate to="/academy" replace />} />
                </Route>

                {/* Gated routes: active teachers & admins only */}
                <Route element={<ProtectedRoute allowedRoles={['teacher', 'admin']} />}>
                  <Route path="/author" element={<AuthorPage />} />
                </Route>

                {/* Gated routes: active admins only */}
                <Route element={<ProtectedRoute allowedRoles={['admin']} />}>
                  <Route path="/admin" element={<AdminPage />} />
                </Route>

                {/* Fallback */}
                <Route path="*" element={<Navigate to="/" replace />} />
              </Routes>
            </Suspense>
          </div>
        </BrowserRouter>
      </AuthProvider>
    </LanguageProvider>
  );
}

export default App;
