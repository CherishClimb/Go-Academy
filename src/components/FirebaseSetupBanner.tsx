import { missingFirebaseKeys } from '../config/firebase';
import { useI18n } from '../context/LanguageContext';

export function FirebaseSetupBanner() {
  const { t } = useI18n();

  return (
    <div className="mx-auto max-w-2xl rounded-xl border border-amber-300 bg-amber-50 p-6 text-stone-800 shadow-sm">
      <h2 className="text-lg font-semibold text-amber-950">{t.setup.title}</h2>
      <p className="mt-2 text-sm text-amber-900">
        {t.setup.bodyBefore}{' '}
        <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-xs">
          .env.local
        </code>{' '}
        {t.setup.bodyMid}{' '}
        <code className="rounded bg-amber-100 px-1.5 py-0.5 font-mono text-xs">
          .env.example
        </code>{' '}
        {t.setup.bodyAfter}
      </p>
      {missingFirebaseKeys.length > 0 && (
        <div className="mt-4 rounded-lg bg-white/80 p-3 text-xs text-stone-700">
          <p className="font-medium text-stone-900">{t.setup.missingVars}</p>
          <ul className="mt-1 list-disc space-y-0.5 pl-5 font-mono">
            {missingFirebaseKeys.map((key) => (
              <li key={key}>
                VITE_FIREBASE_
                {key.replace(/([A-Z])/g, '_$1').toUpperCase()}
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}
