import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useState,
  type ReactNode,
} from 'react';
import { de } from '../i18n/de';
import { en, type TranslationDict } from '../i18n/en';
import { zh } from '../i18n/zh';
import type { AccountStatus, CurriculumTier, UserRole } from '../types/models';

export type Locale = 'en' | 'de' | 'zh';

export const SUPPORTED_LOCALES: ReadonlyArray<{
  code: Locale;
  shortLabel: string;
  nativeLabel: string;
}> = [
  { code: 'en', shortLabel: 'EN', nativeLabel: 'English' },
  { code: 'de', shortLabel: 'DE', nativeLabel: 'Deutsch' },
  { code: 'zh', shortLabel: '中文', nativeLabel: '中文' },
];

const STORAGE_KEY = 'fwga_locale_v1';

const DICTIONARIES: Record<Locale, TranslationDict> = { en, de, zh };

function detectInitialLocale(): Locale {
  try {
    const saved = window.localStorage.getItem(STORAGE_KEY);
    if (saved === 'en' || saved === 'de' || saved === 'zh') {
      return saved;
    }
  } catch {
    // Ignore storage errors
  }

  if (typeof navigator !== 'undefined' && navigator.language) {
    const lang = navigator.language.toLowerCase();
    if (lang.startsWith('de')) return 'de';
    if (lang.startsWith('zh')) return 'zh';
  }
  return 'en';
}

export function fmt(
  template: string,
  vars: Record<string, string | number>
): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    key in vars ? String(vars[key]) : `{${key}}`
  );
}

interface LanguageContextValue {
  locale: Locale;
  setLocale: (next: Locale) => void;
  t: TranslationDict;
  tierLabel: (tier: CurriculumTier) => string;
  roleLabel: (role: UserRole) => string;
  statusLabel: (status: AccountStatus) => string;
}

const LanguageContext = createContext<LanguageContextValue | null>(null);

export function LanguageProvider({ children }: { children: ReactNode }) {
  const [locale, setLocaleState] = useState<Locale>(() => detectInitialLocale());

  const setLocale = useCallback((next: Locale) => {
    setLocaleState(next);
    try {
      window.localStorage.setItem(STORAGE_KEY, next);
    } catch {
      // Ignore storage errors
    }
  }, []);

  useEffect(() => {
    document.documentElement.lang = locale;
  }, [locale]);

  const value = useMemo<LanguageContextValue>(() => {
    const t = DICTIONARIES[locale];
    return {
      locale,
      setLocale,
      t,
      tierLabel: (tier) => t.common.tiers[tier],
      roleLabel: (role) => t.common.roles[role],
      statusLabel: (status) => t.common.statuses[status],
    };
  }, [locale, setLocale]);

  return (
    <LanguageContext.Provider value={value}>
      {children}
    </LanguageContext.Provider>
  );
}

export function useI18n(): LanguageContextValue {
  const ctx = useContext(LanguageContext);
  if (!ctx) {
    throw new Error('useI18n must be used inside <LanguageProvider>.');
  }
  return ctx;
}
