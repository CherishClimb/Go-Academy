import type { MoveAnnotationTag, VariationOutcome } from '../types/puzzle';

export interface MoveAnnotationDef {
  id: MoveAnnotationTag;
  group: 'right' | 'wrong';
  outcome: VariationOutcome;
  symbol: string;
  labelZh: string;
  labelEn: string;
  labelDe: string;
  /** Standard SGF annotation property emitted on export (e.g. TE[1], BM[1], GB[1], GW[1]). */
  sgfProp: string;
}

export const MOVE_ANNOTATIONS: readonly MoveAnnotationDef[] = [
  // Positive / Correct Group -> automatically marks move & branch as 'right' (Green ✓)
  {
    id: 'correct',
    group: 'right',
    outcome: 'right',
    symbol: '✓',
    labelZh: '正解',
    labelEn: 'Correct',
    labelDe: 'Richtig',
    sgfProp: 'TE[1]',
  },
  {
    id: 'best',
    group: 'right',
    outcome: 'right',
    symbol: '★',
    labelZh: '最佳/妙手',
    labelEn: 'Best / Tesuji',
    labelDe: 'Bester Zug',
    sgfProp: 'TE[2]',
  },
  {
    id: 'good',
    group: 'right',
    outcome: 'right',
    symbol: '👍',
    labelZh: '好手',
    labelEn: 'Good',
    labelDe: 'Gut',
    sgfProp: 'IT[]',
  },
  {
    id: 'good_black',
    group: 'right',
    outcome: 'right',
    symbol: '●+',
    labelZh: '黑好',
    labelEn: 'Good for B',
    labelDe: 'Gut für S',
    sgfProp: 'GB[1]',
  },
  {
    id: 'good_white',
    group: 'right',
    outcome: 'right',
    symbol: '○+',
    labelZh: '白好',
    labelEn: 'Good for W',
    labelDe: 'Gut für W',
    sgfProp: 'GW[1]',
  },
  {
    id: 'even',
    group: 'right',
    outcome: 'right',
    symbol: '⚖',
    labelZh: '均势/本手',
    labelEn: 'Even',
    labelDe: 'Ausgeglichen',
    sgfProp: 'DM[1]',
  },

  // Negative / Wrong Group -> automatically marks move & branch as 'wrong' (Red ✕)
  {
    id: 'wrong',
    group: 'wrong',
    outcome: 'wrong',
    symbol: '✕',
    labelZh: '错解',
    labelEn: 'Wrong',
    labelDe: 'Falsch',
    sgfProp: 'BM[1]',
  },
  {
    id: 'bad',
    group: 'wrong',
    outcome: 'wrong',
    symbol: '👎',
    labelZh: '恶手/俗手',
    labelEn: 'Bad Move',
    labelDe: 'Schlecht',
    sgfProp: 'BM[1]',
  },
  {
    id: 'dubious',
    group: 'wrong',
    outcome: 'wrong',
    symbol: '?!',
    labelZh: '疑问手',
    labelEn: 'Dubious',
    labelDe: 'Fragwürdig',
    sgfProp: 'DO[]',
  },
  {
    id: 'blunder',
    group: 'wrong',
    outcome: 'wrong',
    symbol: '💥',
    labelZh: '大勺/败着',
    labelEn: 'Blunder',
    labelDe: 'Grober Fehler',
    sgfProp: 'BM[2]',
  },
];

export const POSITIVE_ANNOTATIONS = MOVE_ANNOTATIONS.filter(
  (a) => a.group === 'right'
);
export const NEGATIVE_ANNOTATIONS = MOVE_ANNOTATIONS.filter(
  (a) => a.group === 'wrong'
);

const BY_ID = new Map<MoveAnnotationTag, MoveAnnotationDef>(
  MOVE_ANNOTATIONS.map((a) => [a.id, a])
);

export function getMoveAnnotationDef(
  tag: MoveAnnotationTag | undefined
): MoveAnnotationDef | null {
  if (!tag) return null;
  return BY_ID.get(tag) ?? null;
}

export function outcomeForAnnotation(
  tag: MoveAnnotationTag | undefined
): VariationOutcome {
  return getMoveAnnotationDef(tag)?.outcome ?? 'unknown';
}

export function getAnnotationLabel(
  defOrTag: MoveAnnotationDef | MoveAnnotationTag,
  locale: 'en' | 'de' | 'zh'
): string {
  const def =
    typeof defOrTag === 'string' ? BY_ID.get(defOrTag) : defOrTag;
  if (!def) return String(defOrTag);
  if (locale === 'de') return def.labelDe;
  if (locale === 'en') return def.labelEn;
  return def.labelZh;
}

export function invertAnnotationTag(
  tag: MoveAnnotationTag | undefined
): MoveAnnotationTag | undefined {
  if (tag === 'good_black') return 'good_white';
  if (tag === 'good_white') return 'good_black';
  return tag;
}
