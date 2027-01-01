/**
 * One identity per book problem, shared by every export, import and the Problem Pool.
 *
 * A problem is `collectionId` + `collectionIndex` (its place in the complete book, counting
 * unsolved and unreadable problems too). Its ID is assigned once and then carried along
 * unchanged, so a lecture that references it can never end up pointing at a neighbour.
 */

export function slugifyCollectionId(raw: string): string {
  const clean = raw
    .trim()
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '-')
    .replace(/^-+|-+$/g, '');
  return clean || 'tsumego-collection';
}

export function problemIdFor(collectionId: string, collectionIndex: number): string {
  return `book-${slugifyCollectionId(collectionId)}-${String(collectionIndex).padStart(4, '0')}`;
}

/** Splits `book-<collection>-0007` and the older `<collection>-007`; null for any other ID. */
export function parseProblemId(
  id: string
): { collectionId: string; collectionIndex: number } | null {
  const m = /^(?:book-)?(.+)-(\d{3,})$/u.exec(id.trim());
  if (!m || Number(m[2]) < 1) return null;
  return { collectionId: m[1], collectionIndex: Number(m[2]) };
}

/** The number an ID gives its problem within this book; null for IDs of other books or formats. */
export function indexInBook(id: string | undefined, collectionId: string): number | null {
  const own = parseProblemId(id ?? '');
  return own && own.collectionId === slugifyCollectionId(collectionId) ? own.collectionIndex : null;
}

/**
 * Highest number already given out in a book. Both the stated numbers and those inside the IDs
 * count, so that a new problem never receives an ID that exists.
 */
export function highestIndex(
  collectionId: string,
  problems: ReadonlyArray<{ index?: number; id?: string }>,
  stated?: unknown
): number {
  return problems.reduce(
    (max, p) => Math.max(max, p.index ?? 0, indexInBook(p.id, collectionId) ?? 0),
    Number.isInteger(stated) ? (stated as number) : 0
  );
}

/** The ID a problem already has, together with the book it had that ID in. */
export interface AssignedProblemId {
  id: string;
  collectionId: string;
}

/**
 * Keeps an assigned ID as it is. Only when the book itself was given another ID (a deliberate
 * rename) does the problem get a new one, from its unchanged place in the book.
 */
export function resolveProblemId(
  assigned: AssignedProblemId | undefined,
  collectionId: string,
  collectionIndex: number
): string {
  if (
    assigned &&
    slugifyCollectionId(assigned.collectionId) === slugifyCollectionId(collectionId)
  ) {
    return assigned.id;
  }
  return problemIdFor(collectionId, collectionIndex);
}

/**
 * Pool document ID of a problem. IDs in our own format map onto the documents created by earlier
 * imports (`guanzipu-001` -> `book-guanzipu-0001`); IDs from elsewhere keep their own text.
 */
export function toPoolProblemId(problemId: string, collectionId: string): string {
  const slug = slugifyCollectionId(collectionId);
  if (problemId.startsWith(`book-${slug}-`)) return problemId;
  const own = parseProblemId(problemId);
  if (own && own.collectionId === slug) return problemIdFor(slug, own.collectionIndex);
  return `book-${slug}-${slugifyCollectionId(problemId)}`;
}
