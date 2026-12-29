import { useEffect, useState } from 'react';
import { Link, NavLink, useNavigate } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { SUPPORTED_LOCALES, useI18n } from '../context/LanguageContext';
import {
  isSoundEnabled,
  subscribeSoundEnabled,
  toggleSoundEnabled,
} from '../lib/stoneSound';
import { signOutUser } from '../services/authService';

function navLinkClass({ isActive }: { isActive: boolean }) {
  return isActive
    ? 'rounded-md bg-stone-900 px-3 py-1.5 text-sm font-medium text-white'
    : 'rounded-md px-3 py-1.5 text-sm font-medium text-stone-700 hover:bg-stone-200/70 hover:text-stone-900';
}

export function Navbar() {
  const { firebaseUser, profile } = useAuth();
  const { locale, setLocale, t, roleLabel, statusLabel } = useI18n();
  const navigate = useNavigate();
  const [soundOn, setSoundOn] = useState<boolean>(() => isSoundEnabled());

  useEffect(() => subscribeSoundEnabled(setSoundOn), []);

  const isActiveMember = profile?.status === 'active';
  const isStaff =
    isActiveMember && (profile?.role === 'teacher' || profile?.role === 'admin');
  const isAdmin = isActiveMember && profile?.role === 'admin';

  async function handleSignOut() {
    await signOutUser();
    navigate('/academy', { replace: true });
  }

  return (
    <header className="border-b border-stone-200 bg-white/95 backdrop-blur">
      <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 py-3 sm:px-6">
        <div className="flex flex-wrap items-center gap-4 sm:gap-6">
          <Link
            to={isActiveMember ? '/' : '/academy'}
            className="flex items-center gap-2"
            aria-label={t.nav.brand}
          >
            <img
              src="/logo.png"
              alt=""
              aria-hidden="true"
              className="h-9 w-auto shrink-0 object-contain"
            />
            <img
              src="/wordmark.png"
              alt={t.nav.brand}
              className="h-9 w-auto shrink-0 object-contain"
            />
          </Link>

          {isActiveMember && (
            <nav className="flex flex-wrap items-center gap-1" aria-label="Main Navigation">
              <NavLink to="/" end className={navLinkClass}>
                {t.nav.home}
              </NavLink>
              <NavLink to="/academy" className={navLinkClass}>
                {t.nav.goCourse}
              </NavLink>
              {isStaff && (
                <>
                  <NavLink to="/curriculum" className={navLinkClass}>
                    {t.nav.curriculum}
                  </NavLink>
                  <NavLink to="/problem-bank" className={navLinkClass}>
                    {t.nav.problemBank}
                  </NavLink>
                  <NavLink to="/sgf-library" className={navLinkClass}>
                    {t.sgfLibrary.navLabel}
                  </NavLink>
                </>
              )}
              {isAdmin && (
                <>
                  <NavLink to="/dojo" className={navLinkClass}>
                    {t.dojo.navLabel}
                  </NavLink>
                  <NavLink to="/admin" className={navLinkClass}>
                    {t.nav.admin}
                  </NavLink>
                </>
              )}
            </nav>
          )}
        </div>

        <div className="flex items-center gap-2.5 sm:gap-3">
          {/* Global Stone Sound Toggle (Students, Teachers & Admins can mute/unmute anytime!) */}
          <button
            type="button"
            onClick={() => setSoundOn(toggleSoundEnabled())}
            title={soundOn ? t.nav.soundOnTitle : t.nav.soundOffTitle}
            aria-label={soundOn ? t.nav.soundOnTitle : t.nav.soundOffTitle}
            aria-pressed={soundOn}
            className={`cursor-pointer rounded-lg border px-2 py-1 text-xs font-semibold transition ${
              soundOn
                ? 'border-stone-200 bg-stone-100 text-stone-800 hover:bg-stone-200'
                : 'border-stone-200 bg-white text-stone-400 hover:bg-stone-100 hover:text-stone-600'
            }`}
          >
            {soundOn ? '🔊' : '🔇'}
          </button>

          {/* Always-available EN / DE / 中文 language switcher */}
          <div
            role="group"
            aria-label={t.nav.languageLabel}
            className="inline-flex rounded-lg border border-stone-200 bg-stone-100 p-0.5 text-xs font-semibold"
          >
            {SUPPORTED_LOCALES.map((item) => (
              <button
                key={item.code}
                type="button"
                onClick={() => setLocale(item.code)}
                title={item.nativeLabel}
                aria-pressed={locale === item.code}
                className={`cursor-pointer rounded-md px-2 py-1 transition ${
                  locale === item.code
                    ? 'bg-white text-stone-900 shadow-xs'
                    : 'text-stone-600 hover:text-stone-900'
                }`}
              >
                {item.shortLabel}
              </button>
            ))}
          </div>

          {firebaseUser && profile ? (
            <>
              <div className="hidden text-right md:block">
                <p className="text-xs font-semibold text-stone-900">
                  {profile.displayName}
                </p>
                {isStaff && (
                  <p className="text-[11px] uppercase tracking-wide text-stone-500">
                    {roleLabel(profile.role)} · {statusLabel(profile.status)}
                  </p>
                )}
              </div>
              <button
                type="button"
                onClick={handleSignOut}
                className="cursor-pointer rounded-md border border-stone-300 bg-white px-3 py-1.5 text-xs font-medium text-stone-700 hover:bg-stone-100"
              >
                {t.nav.signOut}
              </button>
            </>
          ) : (
            <Link
              to="/academy"
              className="rounded-md bg-amber-600 px-3.5 py-1.5 text-sm font-medium text-white shadow-sm hover:bg-amber-700"
            >
              {t.nav.academyLogin}
            </Link>
          )}
        </div>
      </div>
    </header>
  );
}
