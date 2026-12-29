export type SupportedLocale = 'en' | 'de' | 'zh';

const DEFAULT_OBJECTIVE_BY_LOCALE: Record<SupportedLocale, string> = {
  en: 'Find the best next move',
  de: 'Finde den besten nächsten Zug',
  zh: '找到最佳下一手',
};

const LEGACY_DEFAULT_OBJECTIVES = new Set([
  '找到最佳下一手',
  '找出最佳下一手',
  'best_next_move',
  'find the best next move',
  'finde den besten nächsten zug',
]);

/**
 * Localizes legacy stored puzzle objectives (e.g. KataGo's Chinese default "找到最佳下一手")
 * and strips any accidental "AI" / "KataGo" attribution from student-visible text.
 */
export function formatStudentObjective(
  raw: string | null | undefined,
  locale: SupportedLocale,
  fallback?: string
): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback ?? '';
  if (LEGACY_DEFAULT_OBJECTIVES.has(trimmed.toLowerCase())) {
    return fallback || DEFAULT_OBJECTIVE_BY_LOCALE[locale];
  }
  return sanitizeStudentText(trimmed, locale);
}

/**
 * Localizes legacy auto-generated titles such as "第 83 手" for student-visible contexts.
 */
export function formatStudentPuzzleTitle(
  raw: string | null | undefined,
  locale: SupportedLocale
): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return '';
  const cnMoveMatch = /^第\s*(\d+)\s*手(.*)$/.exec(trimmed);
  if (cnMoveMatch) {
    const moveNum = cnMoveMatch[1];
    if (locale === 'de') return `Zug #${moveNum}`;
    if (locale === 'en') return `Move #${moveNum}`;
    return `第 ${moveNum} 手`;
  }
  return sanitizeStudentText(trimmed, locale);
}

/**
 * Ensures student-visible text never leaks "KataGo" or raw "AI" phrasing.
 */
export function sanitizeStudentText(raw: string, locale: SupportedLocale): string {
  let out = raw.replace(/\bkatago\b/gi, '');
  out = out.replace(/\bai\b/gi, locale === 'zh' ? '参考' : locale === 'de' ? 'Tipp' : 'Hint');
  return out.replace(/\s{2,}/g, ' ').trim();
}
