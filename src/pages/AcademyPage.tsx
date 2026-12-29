import { useEffect, useState, type FormEvent } from 'react';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import type { User } from 'firebase/auth';
import { FirebaseSetupBanner } from '../components/FirebaseSetupBanner';
import { useAuth } from '../context/AuthContext';
import { fmt, useI18n } from '../context/LanguageContext';
import {
  ensureUserProfile,
  registerWithEmail,
  sendPasswordReset,
  setStudentStatus,
  signInWithEmail,
  signInWithGoogle,
  signOutUser,
  subscribeToPendingStudents,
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
  const { locale, t } = useI18n();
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

  if (!firebaseUser) {
    return <AcademyAuthView />;
  }

  if (!profile) {
    return <CompleteRegistrationView firebaseUser={firebaseUser} />;
  }

  if (profile.status !== 'active') {
    return (
      <main className="mx-auto max-w-lg px-4 py-12">
        <div className="rounded-2xl border border-amber-200 bg-white p-8 shadow-sm">
          <div className="mb-4 flex items-center gap-3">
            <img
              src="/logo.png"
              alt=""
              aria-hidden="true"
              className="h-11 w-auto object-contain"
            />
            <img
              src="/wordmark.png"
              alt={t.nav.brand}
              className="h-10 w-auto object-contain"
            />
          </div>
          <span className="inline-block rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold text-amber-800">
            {t.academy.pendingBadge}
          </span>
          <h1 className="mt-4 text-2xl font-bold text-stone-900">
            {fmt(t.academy.pendingHeading, { name: profile.displayName })}
          </h1>
          <p className="mt-2 text-sm leading-relaxed text-stone-600">
            {locale === 'de'
              ? `Deine Anmeldung (${profile.email}) ist eingegangen. Sobald deine Lehrkraft dein Konto freigeschaltet hat, kannst du sofort loslegen.`
              : locale === 'zh'
                ? `你的账号（${profile.email}）已提交注册，老师核对报名信息并激活后即可立即开始上课和练习。`
                : `Your registration (${profile.email}) is received. Once your teacher activates your account, you can jump right in.`}
          </p>
          <div className="mt-6 flex justify-end border-t border-stone-100 pt-4 text-xs text-stone-500">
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

/**
 * Mandatory post-Google (or legacy incomplete-auth) onboarding card (Decision 1B & Codex M5):
 * collects a non-email public username, teacher-only real name, and explicit DSGVO consent
 * before creating the Firestore `users/{uid}` document.
 */
function CompleteRegistrationView({ firebaseUser }: { firebaseUser: User }) {
  const { locale, t } = useI18n();
  const [displayName, setDisplayName] = useState('');
  const [realName, setRealName] = useState(() => {
    const raw = firebaseUser.displayName?.trim() ?? '';
    return raw && !raw.includes('@') ? raw : '';
  });
  const [privacyAccepted, setPrivacyAccepted] = useState(false);
  const [showPrivacyModal, setShowPrivacyModal] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [formError, setFormError] = useState<string | null>(null);

  async function handleComplete(e: FormEvent) {
    e.preventDefault();
    setFormError(null);
    const cleanUser = displayName.trim();
    const cleanReal = realName.trim();
    if (cleanUser.length < 2 || cleanUser.includes('@')) {
      setFormError(
        locale === 'de'
          ? 'Bitte wähle einen Benutzernamen (mind. 2 Zeichen, keine E-Mail-Adresse).'
          : locale === 'zh'
            ? '请输入至少 2 个字符的公开用户名（不能包含 @ 邮箱地址）。'
            : 'Please choose a username (at least 2 characters, no email address).'
      );
      return;
    }
    if (cleanReal.length < 2) {
      setFormError(
        locale === 'de'
          ? 'Bitte gib den echten Namen für deine Lehrkraft an.'
          : locale === 'zh'
            ? '请填写真实姓名（仅老师可见）。'
            : 'Please enter the student real name (visible only to teachers).'
      );
      return;
    }
    if (!privacyAccepted) {
      setFormError(
        locale === 'de'
          ? 'Bitte stimme den Datenschutzhinweisen zu, um fortzufahren.'
          : locale === 'zh'
            ? '请先勾选同意隐私条款。'
            : 'Please accept the privacy policy to continue.'
      );
      return;
    }
    setSubmitting(true);
    try {
      await ensureUserProfile(firebaseUser, {
        displayName: cleanUser,
        realName: cleanReal,
        privacyAccepted: true,
      });
    } catch (err: unknown) {
      setFormError(formatAuthError(err, locale, t.academy.auth.authFailed));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mx-auto max-w-md px-4 py-10">
      <div className="rounded-2xl border border-stone-200 bg-white p-7 shadow-sm">
        <div className="mb-4 flex flex-col items-center gap-1.5 text-center">
          <img src="/logo.png" alt="" aria-hidden="true" className="h-12 w-auto object-contain" />
          <img src="/wordmark.png" alt={t.nav.brand} className="h-9 w-auto object-contain" />
          <h1 className="mt-2 text-lg font-bold text-stone-900">
            {locale === 'de'
              ? 'Anmeldung abschließen'
              : locale === 'zh'
                ? '完善学员注册信息'
                : 'Complete your registration'}
          </h1>
          <p className="text-xs text-stone-600">
            {locale === 'de'
              ? `Angemeldet als ${firebaseUser.email ?? ''}. Bitte wähle noch deinen Benutzernamen und bestätige den Datenschutz.`
              : locale === 'zh'
                ? `已通过 ${firebaseUser.email ?? ''} 登录，请填写公开用户名、真实姓名并同意隐私条款。`
                : `Signed in as ${firebaseUser.email ?? ''}. Please choose a public username, enter your real name for your teacher, and accept the privacy notice.`}
          </p>
        </div>

        <form onSubmit={handleComplete} className="space-y-4">
          <div>
            <label className="block text-xs font-medium text-stone-700">
              {locale === 'de'
                ? 'Benutzername (für Klasse & Partien sichtbar)'
                : locale === 'zh'
                  ? '用户名 / 昵称（课堂与棋谱公开显示）'
                  : 'Username (shown in class & games)'}
            </label>
            <input
              type="text"
              required
              minLength={2}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
              placeholder={locale === 'de' ? 'z. B. GoFuchs2026' : locale === 'zh' ? '例如：小棋手Leo（不要填邮箱）' : 'e.g. GoFox2026'}
              className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-900 focus:outline-none"
            />
          </div>

          <div>
            <label className="block text-xs font-medium text-stone-700">
              {locale === 'de'
                ? 'Echter Name (nur für Lehrkräfte sichtbar)'
                : locale === 'zh'
                  ? '真实姓名（仅老师审核激活可见，不公开）'
                  : 'Real name (visible only to teachers)'}
            </label>
            <input
              type="text"
              required
              minLength={2}
              value={realName}
              onChange={(e) => setRealName(e.target.value)}
              placeholder={locale === 'de' ? 'Vor- und Nachname' : locale === 'zh' ? '填写真实姓名以便老师核对' : 'First and last name'}
              className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-900 focus:outline-none"
            />
          </div>

          <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-stone-200 bg-stone-50 p-3 text-xs leading-relaxed text-stone-700">
            <input
              type="checkbox"
              checked={privacyAccepted}
              onChange={(e) => setPrivacyAccepted(e.target.checked)}
              className="mt-0.5 h-4 w-4 shrink-0 accent-emerald-600"
            />
            <span>
              {locale === 'de'
                ? 'Ich stimme den Datenschutzhinweisen (DSGVO) zu.'
                : locale === 'zh'
                  ? '我已阅读并同意隐私条款（DSGVO 欧盟数据保护）。'
                  : 'I agree to the Privacy Policy (GDPR).'}
              {' '}
              <button
                type="button"
                onClick={() => setShowPrivacyModal(true)}
                className="cursor-pointer font-semibold text-emerald-700 underline hover:text-emerald-900"
              >
                {locale === 'de' ? 'Datenschutz lesen' : locale === 'zh' ? '查看隐私条款' : 'Read policy'}
              </button>
            </span>
          </label>

          {formError && (
            <div className="rounded-lg border border-red-200 bg-red-50 px-3 py-2 text-xs text-red-800">
              {formError}
            </div>
          )}

          <button
            type="submit"
            disabled={submitting}
            className="w-full cursor-pointer rounded-lg bg-stone-900 py-2.5 text-sm font-semibold text-white hover:bg-stone-800 disabled:opacity-50"
          >
            {submitting
              ? t.common.loading
              : locale === 'de'
                ? 'Konto fertigstellen'
                : locale === 'zh'
                  ? '完成注册并等待激活'
                  : 'Complete registration'}
          </button>

          <button
            type="button"
            onClick={() => void signOutUser()}
            className="w-full cursor-pointer py-1 text-center text-xs font-medium text-stone-500 hover:text-stone-800"
          >
            {t.nav.signOut}
          </button>
        </form>

        {showPrivacyModal && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/60 p-4"
            onClick={() => setShowPrivacyModal(false)}
          >
            <div
              className="max-h-[85vh] w-full max-w-lg space-y-3 overflow-y-auto rounded-2xl border border-stone-200 bg-white p-6 text-xs leading-relaxed text-stone-700 shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-2 border-b border-stone-100 pb-2">
                <h2 className="text-sm font-extrabold text-stone-900">
                  {locale === 'de'
                    ? 'Datenschutzhinweise (DSGVO) — Fun with Go Academy'
                    : locale === 'zh'
                      ? '隐私条款（DSGVO）— Fun with Go Academy'
                      : 'Privacy Notice (GDPR) — Fun with Go Academy'}
                </h2>
                <button
                  type="button"
                  onClick={() => setShowPrivacyModal(false)}
                  className="cursor-pointer rounded px-2 py-0.5 text-stone-500 hover:bg-stone-100"
                >
                  ✕
                </button>
              </div>
              <p>
                {locale === 'de'
                  ? 'Fun with Go Academy ist eine geschlossene Lernplattform für angemeldete Kursteilnehmerinnen und -teilnehmer. Daten werden in Europa (Firebase Firestore EU) gespeichert; andere Schüler sehen ausschließlich deinen Benutzernamen, echte Namen sind nur für Lehrkräfte sichtbar.'
                  : locale === 'zh'
                    ? 'Fun with Go Academy 是面向已报名学员的封闭教学平台，数据存储于欧洲区域（Firebase Firestore EU）；其他同学只看到你的公开用户名，真实姓名仅限老师核对与点名使用。'
                    : 'Fun with Go Academy is a closed learning platform hosted in Europe (Firebase Firestore EU). Classmates only see your public username; real names are visible only to teachers.'}
              </p>
              <div className="rounded-xl border border-stone-200 bg-stone-50 p-3 text-[11px] leading-relaxed text-stone-700">
                <p className="font-bold text-stone-900">
                  {locale === 'de'
                    ? 'Impressum / Verantwortlich'
                    : locale === 'zh'
                      ? '运营与联系信息 (Impressum)'
                      : 'Legal Notice / Contact (Impressum)'}
                </p>
                <p className="mt-1">
                  Chu Lu · Fun with Go Academy
                  <br />
                  Bergheimer Weg 64, 80739, Germany
                  <br />
                  E-Mail:{' '}
                  <a
                    href="mailto:chu.volklu@gmail.com"
                    className="font-semibold text-stone-900 underline"
                  >
                    chu.volklu@gmail.com
                  </a>
                </p>
              </div>
              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={() => setShowPrivacyModal(false)}
                  className="cursor-pointer rounded-lg bg-stone-900 px-4 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
                >
                  {t.common.close}
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </main>
  );
}

function formatAuthError(err: unknown, locale: 'en' | 'de' | 'zh', fallback: string): string {
  const code =
    typeof err === 'object' && err !== null && 'code' in err
      ? String((err as { code?: unknown }).code ?? '')
      : '';
  const map: Record<string, { en: string; de: string; zh: string }> = {
    'auth/invalid-credential': {
      en: 'Incorrect email or password. Please check and try again.',
      de: 'E-Mail oder Passwort stimmt nicht. Bitte prüfe deine Eingabe.',
      zh: '邮箱或密码不正确，请检查后重试。',
    },
    'auth/wrong-password': {
      en: 'Incorrect password. Please try again or use "Forgot password".',
      de: 'Das Passwort ist nicht richtig. Versuche es nochmal oder nutze „Passwort vergessen“.',
      zh: '密码不正确，请重试或点击「忘记密码」。',
    },
    'auth/user-not-found': {
      en: 'No account found with this email address.',
      de: 'Zu dieser E-Mail-Adresse wurde kein Konto gefunden.',
      zh: '未找到该邮箱对应的账号。',
    },
    'auth/email-already-in-use': {
      en: 'This email is already registered. Please sign in instead.',
      de: 'Diese E-Mail ist bereits registriert. Bitte melde dich direkt an.',
      zh: '该邮箱已注册，请直接登录。',
    },
    'auth/weak-password': {
      en: 'Password must be at least 6 characters long.',
      de: 'Das Passwort muss mindestens 6 Zeichen lang sein.',
      zh: '密码至少需要 6 位字符。',
    },
    'auth/invalid-email': {
      en: 'Please enter a valid email address.',
      de: 'Bitte gib eine gültige E-Mail-Adresse ein.',
      zh: '请输入有效的邮箱地址。',
    },
    'auth/too-many-requests': {
      en: 'Too many attempts. Please wait a minute and try again.',
      de: 'Zu viele Versuche. Bitte warte kurz und probiere es gleich noch einmal.',
      zh: '尝试次数过多，请稍等片刻再试。',
    },
  };
  if (code && map[code]) return map[code][locale];
  if (err instanceof Error && !err.message.startsWith('Firebase:')) {
    return err.message;
  }
  return fallback;
}

function AcademyAuthView() {
  const { locale, t } = useI18n();
  const [mode, setMode] = useState<'login' | 'register' | 'reset'>('login');
  const [email, setEmail] = useState('');
  const [password, setPassword] = useState('');
  const [displayName, setDisplayName] = useState('');
  const [realName, setRealName] = useState('');
  const [privacyAccepted, setPrivacyAccepted] = useState(false);
  const [showPrivacyModal, setShowPrivacyModal] = useState(false);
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
          throw new Error(
            locale === 'de'
              ? 'Bitte wähle einen Benutzernamen (Spitznamen).'
              : locale === 'zh'
                ? '请输入公开显示的用户名（昵称）。'
                : 'Please choose a username.'
          );
        }
        if (displayName.includes('@')) {
          throw new Error(
            locale === 'de'
              ? 'Bitte nutze einen Benutzernamen statt deiner E-Mail-Adresse.'
              : locale === 'zh'
                ? '用户名请不要填写邮箱地址，请起一个昵称。'
                : 'Please choose a username rather than an email address.'
          );
        }
        if (!realName.trim()) {
          throw new Error(
            locale === 'de'
              ? 'Bitte gib den echten Namen für deine Lehrkraft an.'
              : locale === 'zh'
                ? '请填写真实姓名（仅老师审核激活可见）。'
                : 'Please enter the student real name (visible only to teachers).'
          );
        }
        if (!privacyAccepted) {
          throw new Error(
            locale === 'de'
              ? 'Bitte stimme den Datenschutzhinweisen zu, um dein Konto zu erstellen.'
              : locale === 'zh'
                ? '请先勾选同意隐私条款后再注册。'
                : 'Please accept the privacy policy before registering.'
          );
        }
        await registerWithEmail({
          email,
          password,
          displayName,
          realName,
          privacyAccepted,
        });
      }
    } catch (err: unknown) {
      setAuthError(formatAuthError(err, locale, t.academy.auth.authFailed));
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
      setAuthError(formatAuthError(err, locale, t.academy.auth.googleFailed));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <main className="mx-auto max-w-md px-4 py-8">
      <div className="rounded-2xl border border-stone-200 bg-white p-7 shadow-sm">
        <div className="text-center">
          <div className="mb-2 flex flex-col items-center gap-1">
            <img
              src="/logo.png"
              alt=""
              aria-hidden="true"
              className="h-12 w-auto object-contain"
            />
            <img
              src="/wordmark.png"
              alt={t.nav.brand}
              className="h-10 w-auto object-contain"
            />
          </div>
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
                  {locale === 'de'
                    ? 'Benutzername (öffentlich in Spielen & Unterricht)'
                    : locale === 'zh'
                      ? '用户名 / 昵称（课堂与棋谱公开显示，非邮箱）'
                      : 'Username (shown in games & class)'}
                </label>
                <input
                  type="text"
                  required
                  value={displayName}
                  onChange={(e) => setDisplayName(e.target.value)}
                  placeholder={
                    locale === 'de'
                      ? 'z. B. GoFuchs2026'
                      : locale === 'zh'
                        ? '例如：围棋小狐狸'
                        : 'e.g. GoFox2026'
                  }
                  className="mt-1 w-full rounded-lg border border-stone-300 px-3 py-2 text-sm focus:border-stone-900 focus:outline-none"
                />
              </div>

              <div>
                <label className="block text-xs font-medium text-stone-700">
                  {locale === 'de'
                    ? 'Echter Name (nur für Lehrkräfte sichtbar)'
                    : locale === 'zh'
                      ? '真实姓名（仅老师审核与点名可见）'
                      : 'Real Name (visible only to teachers)'}
                </label>
                <input
                  type="text"
                  required
                  value={realName}
                  onChange={(e) => setRealName(e.target.value)}
                  placeholder={
                    locale === 'de'
                      ? 'Vor- und Nachname des Kindes'
                      : locale === 'zh'
                        ? '请填写报名时的真实姓名'
                        : 'Student full name from enrollment'
                  }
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

          {mode === 'register' && (
            <label className="flex cursor-pointer items-start gap-2 rounded-lg border border-stone-200 bg-stone-50 p-2.5 text-xs text-stone-700">
              <input
                type="checkbox"
                checked={privacyAccepted}
                onChange={(e) => setPrivacyAccepted(e.target.checked)}
                className="mt-0.5 h-4 w-4 shrink-0 accent-stone-900"
              />
              <span>
                {locale === 'de'
                  ? 'Ich habe die '
                  : locale === 'zh'
                    ? '我已阅读并同意 '
                    : 'I agree to the '}
                <button
                  type="button"
                  onClick={() => setShowPrivacyModal(true)}
                  className="cursor-pointer font-bold text-emerald-800 underline"
                >
                  {locale === 'de'
                    ? 'Datenschutzhinweise (DSGVO)'
                    : locale === 'zh'
                      ? '隐私条款（DSGVO）'
                      : 'Privacy Policy (GDPR)'}
                </button>
                {locale === 'de'
                  ? ' gelesen und bin damit einverstanden (bei Kindern unter 16 mit Zustimmung der Eltern / Kursanmeldung).'
                  : locale === 'zh'
                    ? '（16 岁以下学员由家长线下报名同意，注册后由老师审核激活账号）。'
                    : ' (for children under 16, with parental course enrollment consent; accounts are activated by a teacher).'}
              </span>
            </label>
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

        <div className="mt-5 border-t border-stone-100 pt-3 text-center text-[11px] text-stone-500">
          <button
            type="button"
            onClick={() => setShowPrivacyModal(true)}
            className="cursor-pointer font-semibold text-stone-600 hover:text-stone-900 hover:underline"
          >
            {locale === 'de'
              ? 'Datenschutz & Impressum'
              : locale === 'zh'
                ? '隐私声明与法律信息 (Datenschutz / Impressum)'
                : 'Privacy Policy & Legal Notice'}
          </button>
        </div>

        {showPrivacyModal && (
          <div
            className="fixed inset-0 z-50 flex items-center justify-center bg-stone-950/60 p-4"
            onClick={() => setShowPrivacyModal(false)}
          >
            <div
              className="max-h-[85vh] w-full max-w-lg space-y-3 overflow-y-auto rounded-2xl border border-stone-200 bg-white p-6 text-xs leading-relaxed text-stone-700 shadow-xl"
              onClick={(e) => e.stopPropagation()}
            >
              <div className="flex items-center justify-between gap-2 border-b border-stone-100 pb-2">
                <h2 className="text-sm font-extrabold text-stone-900">
                  {locale === 'de'
                    ? 'Datenschutzhinweise (DSGVO) — Fun with Go Academy'
                    : locale === 'zh'
                      ? '隐私条款（DSGVO）— Fun with Go Academy'
                      : 'Privacy Notice (GDPR) — Fun with Go Academy'}
                </h2>
                <button
                  type="button"
                  onClick={() => setShowPrivacyModal(false)}
                  className="cursor-pointer rounded px-2 py-0.5 text-stone-500 hover:bg-stone-100"
                >
                  ✕
                </button>
              </div>
              <p>
                {locale === 'de'
                  ? 'Fun with Go Academy ist eine geschlossene Lernplattform für angemeldete Kursteilnehmerinnen und -teilnehmer. Konten werden erst nach Prüfung durch eine Lehrkraft freigeschaltet.'
                  : locale === 'zh'
                    ? 'Fun with Go Academy 是面向已报名学员的封闭教学平台，所有新注册账号需经老师核对线下报名信息后方可激活使用。'
                    : 'Fun with Go Academy is a closed learning platform for enrolled students. Accounts are activated only after teacher verification.'}
              </p>
              <ul className="list-disc space-y-1.5 pl-4">
                <li>
                  {locale === 'de'
                    ? 'Datensparsamkeit: Andere Schüler sehen nur deinen gewählten Benutzernamen (nicht deine E-Mail und nicht deinen echten Namen). Dein echter Name ist ausschließlich für deine Lehrkräfte sichtbar.'
                    : locale === 'zh'
                      ? '数据最小化：其他同学与棋谱中仅显示你设置的用户名/昵称，绝不公开邮箱；真实姓名仅限老师核对与点名使用。'
                      : 'Data minimization: classmates and game records only display your chosen username (never your email or real name). Real names are visible only to teachers.'}
                </li>
                <li>
                  {locale === 'de'
                    ? 'Speicherort: Unterrichts- und Spielstände werden in EU-Rechenzentren (Firebase Firestore Europa & Google Cloud Run EU) gespeichert. Es werden keine Werbe-Tracker eingesetzt.'
                    : locale === 'zh'
                      ? '欧盟存储与零追踪：数据存储于欧洲区域（Firebase Firestore Europe 与 Cloud Run EU），不接入任何第三方广告或商业追踪器。'
                      : 'EU hosting & zero ad trackers: data is hosted in European regions (Firebase Firestore Europe & Cloud Run EU) with zero advertising trackers.'}
                </li>
                <li>
                  {locale === 'de'
                    ? 'Rechte nach DSGVO: Eltern und Teilnehmende können jederzeit Auskunft, Berichtigung oder vollständige Löschung des Kontos über ihre Lehrkraft anfordern.'
                    : locale === 'zh'
                      ? '用户权利（DSGVO）：家长与学员可随时联系任课老师查询、更正或彻底删除账号与全部学习记录。'
                      : 'GDPR rights: parents and students may request access, correction, or complete deletion of their account and records at any time via their teacher.'}
                </li>
              </ul>
              <div className="rounded-xl border border-stone-200 bg-stone-50 p-3 text-[11px] leading-relaxed text-stone-700">
                <p className="font-bold text-stone-900">
                  {locale === 'de'
                    ? 'Impressum / Verantwortlich gemäß § 5 DDG'
                    : locale === 'zh'
                      ? '运营与法律信息 (Impressum)'
                      : 'Legal Notice / Contact (Impressum)'}
                </p>
                <p className="mt-1">
                  Chu Lu · Fun with Go Academy
                  <br />
                  Bergheimer Weg 64, 80739, Germany
                  <br />
                  E-Mail:{' '}
                  <a
                    href="mailto:chu.volklu@gmail.com"
                    className="font-semibold text-stone-900 underline"
                  >
                    chu.volklu@gmail.com
                  </a>
                </p>
              </div>
              <div className="flex justify-end pt-2">
                <button
                  type="button"
                  onClick={() => setShowPrivacyModal(false)}
                  className="cursor-pointer rounded-lg bg-stone-900 px-4 py-1.5 text-xs font-bold text-white hover:bg-stone-800"
                >
                  {t.common.close}
                </button>
              </div>
            </div>
          </div>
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
  const { locale, t, tierLabel, roleLabel, statusLabel } = useI18n();
  const isStaff = profile.role === 'teacher' || profile.role === 'admin';
  const isAdmin = profile.role === 'admin';

  const [classes, setClasses] = useState<ClassDoc[]>([]);
  const [classesError, setClassesError] = useState<string | null>(null);
  const [pendingStudents, setPendingStudents] = useState<UserProfile[]>([]);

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

  // Decision 2A: teachers & admins can see pending student registrations (including private realName) and activate them directly.
  useEffect(() => {
    if (!isStaff) {
      setPendingStudents([]);
      return;
    }
    return subscribeToPendingStudents(
      (list) => setPendingStudents(list),
      () => {}
    );
  }, [isStaff]);

  function notify(msg: string, isErr = false) {
    setActionMessage(msg);
    setActionIsError(isErr);
  }

  async function handleApprovePendingStudent(student: UserProfile) {
    setActionBusy(true);
    setActionMessage(null);
    try {
      await setStudentStatus(student.uid, 'active');
      notify(
        locale === 'de'
          ? `${student.displayName} wurde freigeschaltet.`
          : locale === 'zh'
            ? `已激活学员 ${student.displayName}。`
            : `Activated ${student.displayName}.`
      );
    } catch (err: unknown) {
      notify(
        `${t.common.errorPrefix} ${err instanceof Error ? err.message : 'Failed to activate student.'}`,
        true
      );
    } finally {
      setActionBusy(false);
    }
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
    const clean = editName.trim();
    if (clean.length < 2 || clean.includes('@')) {
      notify(
        locale === 'de'
          ? 'Bitte wähle einen Benutzernamen (mind. 2 Zeichen, keine E-Mail-Adresse).'
          : locale === 'zh'
            ? '用户名需至少 2 个字符，且不能填写邮箱地址（含 @）。'
            : 'Please choose a username (at least 2 characters, no email address).',
        true
      );
      return;
    }
    setActionBusy(true);
    setActionMessage(null);
    try {
      await updateOwnProfile(profile.uid, {
        displayName: clean,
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

  const activeClasses = classes.filter((c) => !c.archived);
  const archivedClasses = classes.filter((c) => c.archived);

  return (
    <main className="mx-auto max-w-6xl space-y-6 px-4 py-8 sm:px-6">
      <section className="flex flex-wrap items-start justify-between gap-4 rounded-2xl border border-stone-200 bg-white p-6 shadow-xs">
        <div>
          {isStaff && (
            <span className="inline-block rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold uppercase tracking-wide text-emerald-800">
              {roleLabel(profile.role)} · {statusLabel(profile.status)}
            </span>
          )}
          <h1 className="mt-1 text-2xl font-bold text-stone-900">
            Fun with Go Academy
          </h1>
          <p className="mt-1 text-sm text-stone-600">
            {t.academy.dashboard.signedInAs}{' '}
            <strong>{profile.displayName}</strong>
            {isStaff && <> ({profile.email})</>} ·{' '}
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
                readOnly
                disabled
                value={editRank}
                className="mt-1 w-full cursor-not-allowed rounded-lg border border-stone-200 bg-stone-100 px-3 py-2 text-sm text-stone-500"
              />
              <p className="mt-1 text-[11px] text-stone-500">
                {t.academy.dashboard.rankTeacherOnlyHint ??
                  'Managed by your teacher.'}
              </p>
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

      {isStaff && pendingStudents.length > 0 && (
        <section className="rounded-2xl border border-amber-200 bg-amber-50/70 p-5 shadow-xs">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-sm font-bold text-amber-950">
              {locale === 'de'
                ? `Neue Anmeldungen zur Freischaltung (${pendingStudents.length})`
                : locale === 'zh'
                  ? `待老师核对并激活的新学员（${pendingStudents.length}）`
                  : `Pending Student Approvals (${pendingStudents.length})`}
            </h2>
            <span className="text-[11px] text-amber-800">
              {locale === 'de'
                ? 'Echte Namen sind nur für Lehrkräfte sichtbar'
                : locale === 'zh'
                  ? '真实姓名仅老师可见'
                  : 'Real names visible to staff only'}
            </span>
          </div>
          <div className="mt-3 divide-y divide-amber-200/70 rounded-xl border border-amber-200 bg-white">
            {pendingStudents.map((stu) => (
              <div
                key={stu.uid}
                className="flex flex-wrap items-center justify-between gap-3 px-4 py-2.5 text-xs"
              >
                <div className="space-y-0.5">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-bold text-stone-900">
                      {stu.displayName}
                    </span>
                    {stu.realName && (
                      <span className="rounded-full bg-amber-100 px-2 py-0.5 text-[11px] font-semibold text-amber-900">
                        {locale === 'de'
                          ? `Echter Name: ${stu.realName}`
                          : locale === 'zh'
                            ? `真名：${stu.realName}`
                            : `Real name: ${stu.realName}`}
                      </span>
                    )}
                  </div>
                  <p className="text-[11px] text-stone-500">{stu.email}</p>
                </div>
                <button
                  type="button"
                  disabled={actionBusy}
                  onClick={() => void handleApprovePendingStudent(stu)}
                  className="cursor-pointer rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-bold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {locale === 'de'
                    ? '✓ Freischalten'
                    : locale === 'zh'
                      ? '✓ 一键激活'
                      : '✓ Activate'}
                </button>
              </div>
            ))}
          </div>
        </section>
      )}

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
                    {cls.isLive && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-emerald-100 px-2 py-0.5 text-[11px] font-bold text-emerald-800">
                        <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-emerald-500" />
                        {t.classPage.session.liveBadge}
                      </span>
                    )}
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
    </main>
  );
}
