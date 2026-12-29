const STORAGE_KEY = 'fwga_confirm_move_enabled';

type Listener = (enabled: boolean) => void;
const listeners = new Set<Listener>();

/**
 * Optional "Tap once to preview -> tap again to place" anti-misclick preference.
 * Default is strictly FALSE so normal desktop/instant play stays effortless.
 */
export function isConfirmMoveEnabled(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

export function setConfirmMoveEnabled(enabled: boolean): void {
  try {
    localStorage.setItem(STORAGE_KEY, enabled ? '1' : '0');
  } catch {
    // ignore storage errors
  }
  for (const fn of listeners) fn(enabled);
}

export function toggleConfirmMoveEnabled(): boolean {
  const next = !isConfirmMoveEnabled();
  setConfirmMoveEnabled(next);
  return next;
}

export function subscribeConfirmMoveEnabled(fn: Listener): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
