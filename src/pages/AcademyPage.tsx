import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { FirebaseSetupBanner } from '../components/FirebaseSetupBanner';
import { StudentGrowthCard } from '../components/StudentGrowthCard';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  registerWithEmail,
  sendPasswordReset,
  setStudentStatus,
  setUserRole,
  signInWithEmail,
  signInWithGoogle,
  signOutUser,
  subscribeToUsers,
  updateOwnProfile,
} from '../services/authService';
import {
  createClass,
  subscribeToClassesForUser,
} from '../services/classService';
import type {
  ClassDoc,
  CurriculumTier,
  UserProfile,
  UserRole,
} from '../types/models';

const TIER_OPTIONS: CurriculumTier[] = [
  'beginner',
  '15k-9k',
  '8k-4k',
  '3k-1k',
  '1d-3d',
];

export function AcademyPage() {
  const { firebaseUser, profile, loading, error, isConfigured } = useAuth();
  const { t, roleLabel, statusLabel } = useI18n();
  const location = useLocation();
  const navigate = useNavigate();

  const redirectTarget =
    typeof (location.state as { from?: unknown } | null)?.from === 'string'
      ? (location.state as { from: string }).from
      : null;

  useEffect(() => {
    if (
      profile?.status === 'active' &&
      redirectTarget &&
      redirectTarget !== '/academy'
    ) {
      navigate(redirectTarget, { replace: true });
    }
  }, [profile?.status, redirectTarget, navigate]);

  if (!isConfigured) {
    return (
      <main className="px-4 py-12">
        <FirebaseSetupBanner />
      </main>
    );
  }

  if (loading) {
    return (
      <main className="flex min-h-[45vh] items-center justify-center text-sm text-stone-500">
        {t.academy.loading}
      </main>
    );
  }

  if (error) {
    return (
      <main className="mx-auto max-w-xl px-4 py-12">
        <div className="rounded-xl border border-red-200 bg-red-50 p-6 text-red-900">
          <h1 className="text-base font-semibold">{t.academy.sessionError}</h1>
          <p className="mt-2 font-mono text-xs">{error}</p>
        </div>
      </main>
    );
  }

  if (!firebaseUser || !profile) {
    return <AcademyAuthView />;
  }

  if (profile.status !== 'active') {
    return (
      <main className="mx-auto max-w-lg px-4 py-12">
        <div className="rounded-2xl border border-amber-200 bg-white p-8 shadow-sm">
          <span className="inline-block rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-amber-800">
            {t.academy.pendingBadge}
          </span>
          <h1 className="mt-4 text-2xl font-bold text-stone-900">
            {fmt(t.academy.pendingHeading, { name: profile.displayName })}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-stone-600">
            {t.academy.pendingBodyBefore}
            <strong>{profile.email}</strong>
            {t.academy.pendingBodyMid}{' '}
            <code className="rounded bg-stone-100 px-1.5 py-0.5 text-xs">
              {statusLabel(profile.status)}
            </code>
            {t.academy.pendingBodyAfter}
          </p>
          <div className="mt-6 flex items-center justify-between border-t border-stone-100 pt-4 text-xs text-stone-500">
            <span>
              {t.protected.roleLabel}{' '}
              <strong className="uppercase">{roleLabel(profile.role)}</strong> ·{' '}
              {t.academy.rankLabel} <strong>{profile.rank}</strong>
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
      </main>
    );
  }

  return <AcademyDashboard profile={profile} />;
}

function AcademyAuthView() {
  const { t } = useI18n();
  const [mode, setMode] = useState<'login' | 'register' | 'reset'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [rank, setRank] = useState('30k');
  const [submitting, setSubmitting] = useState(false);
  const [authError, setAuthError] = useState<string | null>(null);
  const [resetMessage, setResetMessage] = useState<string | null>(null);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    setAuthError(null);
    setResetMessage(null);
    setSubmitting(true);
    try {
      if (mode === 'reset') {
        await sendPasswordReset(email);
        setResetMessage(
          fmt(t.academy.auth.resetSentMsg, { email: email.trim() })
        );
      } else if (mode === 'login') {
        await signInWithEmail(email, password);
      } else {
        if (!displayName.trim()) {
          throw new Error(t.academy.auth.nameRequired);
        }
        await registerWithEmail({ email, password, displayName, rank });
      }
    } catch (err: unknown) {
      setAuthError(
        err instanceof Error ? err.message : t.academy.auth.authFailed
      );
    } finally {
      setSubmitting(false);
    }
  }

  async function handleGoogleSignIn() {
    setAuthError(null);
    setSubmitting(true);
    try {
      await signInWithGoogle();
    } catch (err: unknown) {
      setAuthError(
        err instanceof Error ? err.message : t.academy.auth.googleFailed
      );
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mx-auto max-w-md px-4 py-12">
      <div className="rounded-2xl border border-stone-200 bg-white p-8 shadow-sm">
        <div className="text-center">
          <span className="inline-block rounded-full bg-stone-100 px-3 py-1 text-xs font-semibold uppercase tracking-wide text-stone-700">
            {t.academy.auth.badge}
          </span>
          <h1 className="mt-3 text-2xl font-bold text-stone-900">
            {t.academy.auth.title}
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            {t.academy.auth.subtitle}
          </p>
        </div>

        {mode !== 'reset' && (
          <div className="mt-6 grid grid-cols-2 rounded-lg bg-stone-100 p-1 text-sm font-medium">
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setAuthError(null);
                setResetMessage(null);
              }}
              className={`cursor-pointer rounded-md py-1.5 ${
                mode === 'login'
                  ? 'bg-white text-stone-900 shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              {t.academy.auth.loginTab}
            </button>
            <button
              type="button"
              onClick={() => {
                setMode('register');
                setAuthError(null);
                setResetMessage(null);
              }}
              className={`cursor-pointer rounded-md py-1.5 ${
                mode === 'register'
                  ? 'bg-white text-stone-900 shadow-xs'
                  : 'text-stone-600 hover:text-stone-900'
              }`}
            >
              {t.academy.auth.registerTab}
            </button>
          </div>
        )}

        {mode === 'reset' && (
          <div className="mt-6 rounded-xl border border-stone-200 bg-stone-50 p-3.5 text-center">
            <h2 className="text-sm font-bold text-stone-900">
              {t.academy.auth.resetHeading}
            </h2>
            <p className="mt-1 text-xs text-stone-600">
              {t.academy.auth.resetDesc}
            </p>
          </div>
        )}

        {authError && (
          <div className="mt-4 rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
            {authError}
          </div>
        )}

        {resetMessage && (
          <div className="mt-4 rounded-lg border border-emerald-200 bg-emerald-50 px-3 py-2.5 text-xs font-medium text-emerald-900">
            ✓ {resetMessage}
          </div>
        )}

        <form onSubmit={handleSubmit} className="mt-5 space-y-4">
          {mode === 'register' && (
            <>
              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.academy.auth.nameLabel}
                </label>
                <input
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={t.academy.auth.namePlaceholder}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-900 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.academy.auth.rankLabel}
                </label>
                <input
                  type="text"
                  value={rank}
                  onChange={(e) => setRank(e.target.value)}
                  placeholder={t.academy.auth.rankPlaceholder}
                  className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-900 focus:outline-none"
                />
              </div>
            </>
          )}

          <div>
            <label className="block text-xs font-medium text-stone-700">
              {t.academy.auth.emailLabel}
            </label>
            <input
              type="email"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
              placeholder={t.academy.auth.emailPlaceholder}
              className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-900 focus:outline-none"
            />
          </div>

          {mode !== 'reset' && (
            <div>
              <div className="flex items-center justify-between">
                <label className="block text-xs font-medium text-stone-700">
                  {t.academy.auth.passwordLabel}
                </label>
                {mode === 'login' && (
                  <button
                    type="button"
                    onClick={() => {
                      setMode('reset');
                      setAuthError(null);
                      setResetMessage(null);
                    }}
                    className="cursor-pointer text-xs font-semibold text-amber-700 hover:text-amber-800 hover:underline"
                  >
                    {t.academy.auth.forgotPasswordLink}
                  </button>
                )}
              </div>
              <input
                type="password"
                required
                minLength={6}
                autoComplete={
                  mode === 'login' ? 'current-password' : 'new-password'
                }
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                placeholder={t.academy.auth.passwordPlaceholder}
                className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-900 focus:outline-none"
              />
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full cursor-pointer rounded-lg bg-stone-900 py-2.5 text-sm font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
          >
            {submitting
              ? t.academy.auth.submitting
              : mode === 'reset'
                ? t.academy.auth.resetButton
                : mode === 'login'
                  ? t.academy.auth.loginButton
                  : t.academy.auth.registerButton}
          </button>

          {mode === 'reset' && (
            <button
              type="button"
              onClick={() => {
                setMode('login');
                setAuthError(null);
                setResetMessage(null);
              }}
              className="w-full cursor-pointer py-1 text-center text-xs font-semibold text-stone-600 hover:text-stone-900"
            >
              {t.academy.auth.backToLoginBtn}
            </button>
          )}
        </form>

        {mode !== 'reset' && (
          <>
            <div className="my-5 flex items-center gap-3 text-xs text-stone-400">
              <span className="h-px flex-1 bg-stone-200" />
              <span>{t.academy.auth.orDivider}</span>
              <span className="h-px flex-1 bg-stone-200" />
            </div>

            <button
              type="button"
              disabled={submitting}
              onClick={handleGoogleSignIn}
              className="w-full cursor-pointer rounded-lg border border-stone-300 bg-white py-2.5 text-sm font-medium text-stone-800 hover:bg-stone-50 disabled:opacity-50"
            >
              {t.academy.auth.googleButton}
            </button>
          </>
        )}

        {mode === 'register' && (
          <p className="mt-4 text-center text-xs text-stone-500">
            {t.academy.auth.registerHint}
          </p>
        )}
      </div>
    </main>
  );
}

function AcademyDashboard({ profile }: { profile: UserProfile }) {
  const { t, tierLabel, roleLabel, statusLabel } = useI18n();
  const isStaff = profile.role === 'teacher' || profile.role === 'admin';
  const isAdmin = profile.role === 'admin';

  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [classesError, setClassesError] = useState<string | null>(null);
  const [users, setUsers] = useState<UserProfile[]>([]);
  const [usersError, setUsersError] = useState<string | null>(null);

  const [showCreateForm, setShowCreateForm] = useState(false);
  const [className, setClassName] = useState('');
  const [classTier, setClassTier] = useState<CurriculumTier>('beginner');
  const [zoomLink, setZoomLink] = useState('');
  const [igsHomeworkNote, setIgsHomeworkNote] = useState('');
  const [joinCode, setJoinCode] = useState('');
  const [actionBusy, setActionBusy] = useState(false);
  const [actionMessage, setActionMessage] = useState<string | null>(null);
  const [actionIsError, setActionIsError] = useState(false);

  const [editingProfile, setEditingProfile] = useState(false);
  const [editName, setEditName] = useState(profile.displayName);
  const [editRank, setEditRank] = useState(profile.rank);

  useEffect(() => {
    setEditName(profile.displayName);
    setEditRank(profile.rank);
  }, [profile.displayName, profile.rank]);

  useEffect(() => {
    setClassesError(null);
    return subscribeToClassesForUser(
      profile,
      (list) => setClasses(list),
      (err) => setClassesError(err.message)
    );
  }, [profile]);

  useEffect(() => {
    if (!isStaff) return;
    setUsersError(null);
    return subscribeToUsers(
      (list) => setUsers(list),
      (err) => setUsersError(err.message),
      isAdmin ? undefined : 'student'
    );
  }, [isStaff, isAdmin]);

  function notify(msg: string, isErr = false) {
    setActionMessage(msg);
    setActionIsError(isErr);
  }

  async function handleCreateClass(e: FormEvent) {
    e.preventDefault();
    if (!className.trim()) return;
    setActionBusy(true);
    setActionMessage(null);
    try {
      await createClass({
        name: className,
        teacherId: profile.uid,
        tier: classTier,
        zoomLink,
        igsHomeworkNote,
        joinCode: joinCode || undefined,
      });
      setClassName('');
      setZoomLink('');
      setIgsHomeworkNote('');
      setJoinCode('');
      setShowCreateForm(false);
      notify(t.academy.dashboard.classCreated);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to create class.'}`,
        true
      );
    } finally {
      setActionBusy(false);
    }
  }

  async function handleSaveProfile(e: FormEvent) {
    e.preventDefault();
    setActionBusy(true);
    setActionMessage(null);
    try {
      await updateOwnProfile(profile.uid, {
        displayName: editName,
        rank: editRank,
      });
      setEditingProfile(false);
      notify(t.academy.dashboard.profileUpdated);
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to update profile.'}`,
        true
      );
    } finally {
      setActionBusy(false);
    }
  }

  async function handleToggleStatus(target: UserProfile) {
    setActionBusy(true);
    setActionMessage(null);
    try {
      const next = target.status === 'active' ? 'pending' : 'active';
      await setStudentStatus(target.uid, next);
      notify(
        fmt(t.academy.dashboard.statusChanged, {
          name: target.displayName,
          status: statusLabel(next),
        })
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to update status.'}`,
        true
      );
    } finally {
      setActionBusy(false);
    }
  }

  async function handleRoleChange(target: UserProfile, role: UserRole) {
    setActionBusy(true);
    setActionMessage(null);
    try {
      await setUserRole(target.uid, role);
      notify(
        fmt(t.academy.dashboard.roleChanged, {
          name: target.displayName,
          role: roleLabel(role),
        })
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to update role.'}`,
        true
      );
    } finally {
      setActionBusy(false);
    }
  }

  const pendingUsers = users.filter((u) => u.status === 'pending');
  const activeClasses = classes.filter((c) => !c.archived);
  const archivedClasses = classes.filter((c) => c.archived);

  return (
    <main className="mx-auto max-w-6xl space-y-8 px-4 py-10 sm:px-6">
      <section className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
        <div>
          <span className="inline-block rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-emerald-800">
            {roleLabel(profile.role)} · {statusLabel(profile.status)}
          </span>
          <h1 className="mt-2 text-2xl font-bold text-stone-900">
            Fun with Go Academy
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            {t.academy.dashboard.signedInAs}{' '}
            <strong>{profile.displayName}</strong> ({profile.email}) ·{' '}
            {t.academy.rankLabel} <strong>{profile.rank}</strong>
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setEditingProfile((prev) => !prev)}
            className="cursor-pointer rounded-lg border border-stone-300 bg-white px-3.5 py-2 text-xs font-semibold text-stone-700 hover:bg-stone-100"
          >
            {editingProfile
              ? t.academy.dashboard.closeProfile
              : t.academy.dashboard.editProfile}
          </button>
          {isStaff && (
            <>
              <Link
                to="/curriculum"
                className="rounded-lg border border-stone-300 bg-white px-3.5 py-2 text-xs font-semibold text-stone-800 hover:bg-stone-100"
              >
                {t.academy.dashboard.curriculumBtn}
              </Link>
              <Link
                to="/author"
                className="rounded-lg bg-stone-900 px-3.5 py-2 text-xs font-semibold text-white hover:bg-stone-800"
              >
                {t.academy.dashboard.authorBtn}
              </Link>
            </>
          )}
          {isAdmin && (
            <Link
              to="/admin"
              className="rounded-lg bg-amber-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-amber-700"
            >
              {t.academy.dashboard.adminBtn}
            </Link>
          )}
        </div>
      </section>

      {actionMessage && (
        <div
          className={`rounded-lg border px-4 py-2.5 text-sm ${
            actionIsError
              ? 'border-red-200 bg-red-50 text-red-800'
              : 'border-emerald-200 bg-emerald-50 text-emerald-900'
          }`}
        >
          {actionMessage}
        </div>
      )}

      {editingProfile && (
        <form
          onSubmit={handleSaveProfile}
          className="rounded-xl border border-stone-200 bg-white p-5 shadow-xs"
        >
          <h2 className="text-sm font-bold text-stone-900">
            {t.academy.dashboard.editProfileHeading}
          </h2>
          <div className="mt-3 grid gap-4 sm:grid-cols-2">
            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.academy.dashboard.displayNameLabel}
              </label>
              <input
                type="text"
                required
                value={editName}
                onChange={(e) => setEditName(e.target.value)}
                className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
              />
            </div>
            <div>
              <label className="block text-xs font-medium text-stone-700">
                {t.academy.dashboard.goRankLabel}
              </label>
              <input
                type="text"
                value={editRank}
                onChange={(e) => setEditRank(e.target.value)}
                className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm"
              />
            </div>
          </div>
          <div className="mt-4 flex justify-end">
            <button
              type="submit"
              disabled={actionBusy}
              className="cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
            >
              {t.common.saveChanges}
            </button>
          </div>
        </form>
      )}

      {!isStaff && <StudentGrowthCard uid={profile.uid} />}

      {/* Classes section */}
      <section className="space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-lg font-bold text-stone-900">
              {isAdmin
                ? t.academy.dashboard.allClassesHeading
                : isStaff
                  ? t.academy.dashboard.myClassesHeading
                  : t.academy.dashboard.enrolledClassesHeading}
            </h2>
            <p className="text-xs text-stone-500">
              {t.academy.dashboard.enrollmentHint}{' '}
              <code>classes/{'{classId}'}.studentIds[]</code>.
            </p>
          </div>

          {isStaff && (
            <button
              type="button"
              onClick={() => setShowCreateForm((prev) => !prev)}
              className="cursor-pointer rounded-lg bg-amber-600 px-4 py-2 text-xs font-semibold text-white hover:bg-amber-700"
            >
              {showCreateForm ? t.common.cancel : t.academy.dashboard.newClassBtn}
            </button>
          )}
        </div>

        {classesError && (
          <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
            {t.academy.dashboard.failedClasses} {classesError}
          </div>
        )}

        {showCreateForm && isStaff && (
          <form
            onSubmit={handleCreateClass}
            className="rounded-xl border border-amber-200 bg-amber-50/40 p-5 shadow-xs"
          >
            <h3 className="text-sm font-bold text-stone-900">
              {t.academy.dashboard.newClassHeading}
            </h3>
            <div className="mt-3 grid gap-4 sm:grid-cols-2">
              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.academy.dashboard.classNameLabel}
                </label>
                <input
                  type="text"
                  required
                  value={className}
                  onChange={(e) => setClassName(e.target.value)}
                  placeholder={t.academy.dashboard.classNamePlaceholder}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.academy.dashboard.tierLabel}
                </label>
                <select
                  value={classTier}
                  onChange={(e) => setClassTier(e.target.value as CurriculumTier)}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                >
                  {TIER_OPTIONS.map((tier) => (
                    <option key={tier} value={tier}>
                      {tierLabel(tier)}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.academy.dashboard.zoomLabel}
                </label>
                <input
                  type="url"
                  value={zoomLink}
                  onChange={(e) => setZoomLink(e.target.value)}
                  placeholder="https://zoom.us/j/..."
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {t.academy.dashboard.joinCodeLabel}
                </label>
                <input
                  type="text"
                  value={joinCode}
                  onChange={(e) => setJoinCode(e.target.value)}
                  placeholder={t.academy.dashboard.joinCodePlaceholder}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm uppercase"
                />
              </div>

              <div className="sm:col-span-2">
                <label className="block text-xs font-medium text-stone-700">
                  {t.academy.dashboard.igsLabel}
                </label>
                <input
                  type="text"
                  value={igsHomeworkNote}
                  onChange={(e) => setIgsHomeworkNote(e.target.value)}
                  placeholder={t.academy.dashboard.igsPlaceholder}
                  className="mt-1 w-full rounded-lg border border-stone-300 bg-white px-3 py-2 text-sm"
                />
              </div>
            </div>

            <div className="mt-4 flex justify-end">
              <button
                type="submit"
                disabled={actionBusy}
                className="cursor-pointer rounded-lg bg-stone-900 px-4 py-2 text-xs font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
              >
                {t.academy.dashboard.createClassSubmit}
              </button>
            </div>
          </form>
        )}

        {activeClasses.length === 0 ? (
          <div className="rounded-xl border border-dashed border-stone-300 bg-white p-8 text-center text-sm text-stone-500">
            {isStaff
              ? t.academy.dashboard.noClassesStaff
              : t.academy.dashboard.noClassesStudent}
          </div>
        ) : (
          <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3">
            {activeClasses.map((cls) => (
              <Link
                key={cls.id}
                to={`/academy/class/${cls.id}`}
                className="group rounded-xl border border-stone-200 bg-white p-5 shadow-xs transition hover:border-stone-400"
              >
                <div className="flex items-start justify-between gap-2">
                  <span className="rounded-md bg-stone-100 px-2 py-0.5 text-[11px] font-semibold text-stone-700">
                    {tierLabel(cls.tier)}
                  </span>
                  <span className="text-xs text-stone-500">
                    {cls.studentIds.length}{' '}
                    {cls.studentIds.length === 1
                      ? t.academy.dashboard.studentSingular
                      : t.academy.dashboard.studentPlural}
                  </span>
                </div>
                <h3 className="mt-3 text-base font-bold text-stone-900 group-hover:text-amber-700">
                  {cls.name}
                </h3>
                {cls.igsHomeworkNote && (
                  <p className="mt-2 line-clamp-2 text-xs text-stone-600">
                    <strong>{t.academy.dashboard.igsPrefix}</strong>{' '}
                    {cls.igsHomeworkNote}
                  </p>
                )}
                <div className="mt-4 flex flex-wrap items-center justify-between gap-2 text-xs text-stone-500">
                  <span>
                    {cls.zoomLink
                      ? t.academy.dashboard.zoomSet
                      : t.academy.dashboard.noZoom}
                  </span>
                  <div className="flex items-center gap-2">
                    <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                      ⚡ {t.classPage.warmup.sectionTitle}
                    </span>
                    <span className="font-semibold text-stone-800">
                      {t.academy.dashboard.openHub}
                    </span>
                  </div>
                </div>
              </Link>
            ))}
          </div>
        )}

        {archivedClasses.length > 0 && isStaff && (
          <div className="pt-2">
            <h3 className="text-xs font-semibold uppercase tracking-wide text-stone-500">
              {fmt(t.academy.dashboard.archivedHeading, {
                count: archivedClasses.length,
              })}
            </h3>
            <div className="mt-2 flex flex-wrap gap-2">
              {archivedClasses.map((cls) => (
                <Link
                  key={cls.id}
                  to={`/academy/class/${cls.id}`}
                  className="rounded-lg border border-stone-200 bg-stone-100 px-3 py-1.5 text-xs font-medium text-stone-600 hover:bg-stone-200"
                >
                  {cls.name} ({cls.studentIds.length})
                </Link>
              ))}
            </div>
          </div>
        )}
      </section>

      {/* Teacher / Admin Approvals & User Directory */}
      {isStaff && (
        <section className="space-y-4">
          <div className="flex items-baseline justify-between">
            <h2 className="text-lg font-bold text-stone-900">
              {isAdmin
                ? t.academy.dashboard.accountsAdminHeading
                : t.academy.dashboard.accountsTeacherHeading}
            </h2>
            {pendingUsers.length > 0 && (
              <span className="rounded-full bg-amber-100 px-2.5 py-0.5 text-xs font-semibold text-amber-900">
                {fmt(t.academy.dashboard.pendingCount, {
                  count: pendingUsers.length,
                })}
              </span>
            )}
          </div>

          {usersError && (
            <div className="rounded-lg border border-red-200 bg-red-50 p-3 text-xs text-red-800">
              {t.academy.dashboard.failedUsers} {usersError}
            </div>
          )}

          <div className="overflow-x-auto rounded-xl border border-stone-200 bg-white shadow-xs">
            <table className="min-w-full divide-y divide-stone-200 text-left text-sm">
              <thead className="bg-stone-50 text-xs font-semibold uppercase tracking-wide text-stone-500">
                <tr>
                  <th className="px-4 py-3">{t.academy.dashboard.colName}</th>
                  <th className="px-4 py-3">{t.academy.dashboard.colEmail}</th>
                  <th className="px-4 py-3">{t.academy.dashboard.colRank}</th>
                  <th className="px-4 py-3">{t.academy.dashboard.colRole}</th>
                  <th className="px-4 py-3">{t.academy.dashboard.colStatus}</th>
                  <th className="px-4 py-3 text-right">
                    {t.academy.dashboard.colActions}
                  </th>
                </tr>
              </thead>
              <tbody className="divide-y divide-stone-100">
                {users.length === 0 ? (
                  <tr>
                    <td
                      colSpan={6}
                      className="px-4 py-6 text-center text-xs text-stone-500"
                    >
                      {t.academy.dashboard.noAccounts}
                    </td>
                  </tr>
                ) : (
                  users.map((u) => (
                    <tr key={u.uid}>
                      <td className="px-4 py-3 font-medium text-stone-900">
                        {u.displayName}
                      </td>
                      <td className="px-4 py-3 text-xs text-stone-600">
                        {u.email}
                      </td>
                      <td className="px-4 py-3 text-xs text-stone-600">
                        {u.rank}
                      </td>
                      <td className="px-4 py-3 text-xs">
                        {isAdmin && u.uid !== profile.uid ? (
                          <select
                            aria-label={`Role for ${u.displayName}`}
                            value={u.role}
                            disabled={actionBusy}
                            onChange={(e) =>
                              void handleRoleChange(u, e.target.value as UserRole)
                            }
                            className="rounded border border-stone-300 bg-white px-2 py-1 text-xs"
                          >
                            <option value="student">{roleLabel('student')}</option>
                            <option value="teacher">{roleLabel('teacher')}</option>
                            <option value="admin">{roleLabel('admin')}</option>
                          </select>
                        ) : (
                          <span className="uppercase text-stone-700">
                            {roleLabel(u.role)}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3">
                        <span
                          className={`inline-block rounded-full px-2 py-0.5 text-[11px] font-semibold uppercase ${
                            u.status === 'active'
                              ? 'bg-emerald-100 text-emerald-800'
                              : 'bg-amber-100 text-amber-900'
                          }`}
                        >
                          {statusLabel(u.status)}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right">
                        {u.uid !== profile.uid &&
                          (isAdmin || u.role === 'student') && (
                            <button
                              type="button"
                              disabled={actionBusy}
                              onClick={() => void handleToggleStatus(u)}
                              className={`cursor-pointer rounded-md px-2.5 py-1 text-xs font-semibold disabled:opacity-50 ${
                                u.status === 'pending'
                                  ? 'bg-emerald-600 text-white hover:bg-emerald-700'
                                  : 'border border-stone-300 text-stone-700 hover:bg-stone-100'
                              }`}
                            >
                              {u.status === 'pending'
                                ? t.academy.dashboard.approveBtn
                                : t.academy.dashboard.setPendingBtn}
                            </button>
                          )}
                      </td>
                    </tr>
                  ))
                )}
              </tbody>
            </table>
          </div>
        </section>
      )}
    </main>
  );
}
