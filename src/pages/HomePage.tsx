import { Link } from 'react-router-dom';
import { useAuth } from '../context/AuthContext';
import { useI18n } from '../context/LanguageContext';

export function HomePage() {
  const { profile } = useAuth();
  const { t } = useI18n();

  const publicModes = [
    { name: t.home.modes.rushTitle, description: t.home.modes.rushDesc },
    { name: t.home.modes.dailyTitle, description: t.home.modes.dailyDesc },
    { name: t.home.modes.pkTitle, description: t.home.modes.pkDesc },
  ];

  return (
    <main className="mx-auto max-w-6xl px-4 py-12 sm:px-6">
      <section className="rounded-2xl border border-stone-200 bg-white p-8 shadow-sm sm:p-12">
        <div className="max-w-3xl">
          <span className="inline-flex items-center rounded-full bg-amber-100 px-3 py-1 text-xs font-semibold uppercase tracking-wider text-amber-900">
            {t.home.badge}
          </span>
          <h1 className="mt-4 text-3xl font-extrabold tracking-tight text-stone-900 sm:text-4xl">
            {t.home.headline}
          </h1>
          <p className="mt-4 text-base leading-relaxed text-stone-600">
            {t.home.subtitleBefore} <strong>{t.nav.brand}</strong>
            {t.home.subtitleMid} <strong>Fun with Go Academy</strong>{' '}
            {t.home.subtitleVia} <strong>{t.nav.goCourse}</strong>{' '}
            {t.home.subtitleAfter}
          </p>

          <div className="mt-8 flex flex-wrap items-center gap-3">
            <Link
              to="/academy"
              className="rounded-lg bg-stone-900 px-5 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-stone-800"
            >
              {profile?.status === 'active' ? t.home.ctaActive : t.home.ctaGuest}
            </Link>
            {profile?.status === 'active' &&
              (profile.role === 'teacher' || profile.role === 'admin') && (
                <Link
                  to="/curriculum"
                  className="rounded-lg border border-stone-300 bg-white px-5 py-2.5 text-sm font-semibold text-stone-800 hover:bg-stone-100"
                >
                  {t.home.ctaCurriculum}
                </Link>
              )}
          </div>
        </div>
      </section>

      <section className="mt-10">
        <div className="flex flex-wrap items-baseline justify-between gap-2">
          <h2 className="text-lg font-bold text-stone-900">
            {t.home.openModesTitle}
          </h2>
          <span className="text-xs text-stone-500">
            {t.home.proprietaryNote} (<code>my-originals/</code>)
          </span>
        </div>

        <div className="mt-4 grid gap-4 sm:grid-cols-3">
          {publicModes.map((mode) => (
            <div
              key={mode.name}
              className="rounded-xl border border-stone-200 bg-white p-6 shadow-xs"
            >
              <span className="inline-block rounded-md bg-stone-100 px-2.5 py-0.5 text-xs font-medium text-stone-700">
                {t.home.openBadge}
              </span>
              <h3 className="mt-3 text-base font-bold text-stone-900">
                {mode.name}
              </h3>
              <p className="mt-2 text-sm leading-relaxed text-stone-600">
                {mode.description}
              </p>
            </div>
          ))}
        </div>
      </section>

      <section className="mt-10 rounded-xl border border-amber-200/80 bg-amber-50/60 p-6 sm:flex sm:items-center sm:justify-between">
        <div>
          <h2 className="text-base font-bold text-stone-900">
            {t.home.academyBannerTitle}
          </h2>
          <p className="mt-1 text-sm text-stone-600">
            {t.home.academyBannerDesc}
          </p>
        </div>
        <Link
          to="/academy"
          className="mt-4 inline-block rounded-lg bg-amber-600 px-4 py-2 text-sm font-semibold text-white hover:bg-amber-700 sm:mt-0"
        >
          {t.home.academyBannerCta}
        </Link>
      </section>
    </main>
  );
}
