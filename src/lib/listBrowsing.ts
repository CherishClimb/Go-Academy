export interface ListPosition {
  /** Index in the list, or -1 when the item is no longer in it. */
  index: number;
  previousId: string | null;
  nextId: string | null;
}

/**
 * Neighbours of the open item. An edit can remove it from a filtered list while it is still
 * open; `lastIndex` then says where it was, so "next" continues from there and skips nothing.
 */
export function positionInList(
  ids: readonly string[],
  currentId: string,
  lastIndex: number
): ListPosition {
  const index = ids.indexOf(currentId);
  const gap = index >= 0 ? index : Math.min(Math.max(0, lastIndex), ids.length);
  return {
    index,
    previousId: ids[gap - 1] ?? null,
    nextId: ids[index >= 0 ? gap + 1 : gap] ?? null,
  };
}

/** Keeps a slow answer from replacing a newer one: `begin()` returns a check for "still newest?". */
export function latestRequest(): () => () => boolean {
  let newest = 0;
  return () => {
    const own = ++newest;
    return () => own === newest;
  };
}
