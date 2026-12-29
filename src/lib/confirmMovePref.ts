const STORAGE_KEY = 'fwga_confirm_move_enabled';

type Listener = (enabled: boolean) => void;
const listeners = new Set<Listener>();

let memoryState: boolean | null = null;

function readInitial(): boolean {
  if (memoryState !== null) return memoryState;
  try {
    memoryState = localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    memoryState = false;
  }
  return memoryState;
}

/**
 * Optional "Tap once to preview -> tap again to place" anti-misclick preference.
 * Default is strictly FALSE so normal desktop/instant play stays effortless.
 */
export function isConfirmMoveEnabled(): boolean {
  return readInitial();
}

export function setConfirmMoveEnabled(enabled: boolean): void {
  memoryState = enabled;
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors (in-memory state remains authoritative — Codex Hot Spot #3)
  }
  for (const fn of listeners) fn(enabled);
}

export function toggleConfirmMoveEnabled(): boolean {
  const next = !readInitial();
  setConfirmMoveEnabled(next);
  return next;
}

export function subscribeConfirmMoveEnabled(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
