import type { ReactNode } from 'react';
import { Navigate, Outlet, useLocation } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import { signOutUser } from '../services/authService';
import type { UserRole } from '../types/models';
import { FirebaseSetupBanner } from './FirebaseSetupBanner';

interface ProtectedRouteProps {
  allowedRoles?: UserRole[];
  children?: ReactNode;
}

export function ProtectedRoute({ allowedRoles, children }: ProtectedRouteProps) {
  const { firebaseUser, profile, loading, error, isConfigured } = useAuth();
  const { t, roleLabel, statusLabel } = useI18n();
  const location = useLocation();

  if (!isConfigured) {
    return (
      <div className="px-4 py-12">
        <FirebaseSetupBanner />
      </div>
    );
  }

  if (loading) {
    return (
      <div className="flex min-h-[40vh] items-center justify-center text-sm text-stone-500">
        {t.protected.loadingSession}
      </div>
    );
  }

  if (error) {
    return (
      <div className="mx-auto my-12 max-w-xl rounded-xl border border-red-200 bg-red-50 p-6 text-red-900">
        <h2 className="text-base font-semibold">{t.protected.authError}</h2>
        <p className="mt-1 font-mono text-xs">{error}</p>
      </div>
    );
  }

  if (!firebaseUser || !profile) {
    return <Navigate to="/academy" state={{ from: location.pathname }} replace />;
  }

  if (profile.status !== 'active') {
    return (
      <div className="mx-auto my-12 max-w-lg rounded-xl border border-amber-200 bg-white p-8 shadow-sm">
        <span className="inline-block rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-amber-800">
          {t.protected.pendingBadge}
        </span>
        <h1 className="mt-4 text-xl font-bold text-stone-900">
          {fmt(t.protected.pendingHeading, { name: profile.displayName })}
        </h1>
        <p className="mt-2 text-sm leading-relaxed text-stone-600">
          {t.protected.pendingBodyBefore}
          <span className="font-medium text-stone-800">{profile.email}</span>
          {t.protected.pendingBodyAfter}
        </p>
        <div className="mt-6 flex items-center justify-between border-t border-stone-100 pt-4 text-xs text-stone-500">
          <span>
            {t.protected.roleLabel}{' '}
            <strong className="uppercase">{roleLabel(profile.role)}</strong> ·{' '}
            {t.protected.statusLabel}{' '}
            <strong className="uppercase">{statusLabel(profile.status)}</strong>
          </span>
          <button
            type="button"
            onClick={() => void signOutUser()}
            className="cursor-pointer rounded-md border border-stone-300 px-3 py-1.5 font-medium text-stone-700 hover:bg-stone-100"
          >
            {t.nav.signOut}
          </button>
        </div>
      </div>
    );
  }

  if (allowedRoles && !allowedRoles.includes(profile.role)) {
    return (
      <div className="mx-auto my-12 max-w-lg rounded-xl border border-stone-200 bg-white p-8 shadow-sm">
        <h1 className="text-lg font-bold text-stone-900">
          {t.protected.restrictedTitle}
        </h1>
        <p className="mt-2 text-sm text-stone-600">
          {t.protected.restrictedBodyBefore}{' '}
          <strong className="uppercase">
            {allowedRoles.map(roleLabel).join(', ')}
          </strong>
          . {t.protected.restrictedBodyAfter}{' '}
          <strong className="uppercase">{roleLabel(profile.role)}</strong>.
        </p>
      </div>
    );
  }

  return (
    <div key={profile.uid}>
      {children ? children : <Outlet />}
    </div>
  );
}
