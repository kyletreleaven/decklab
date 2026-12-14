import { useCallback, useSyncExternalStore } from "react";

/**
 * Per-panel state that survives unmounting.
 *
 * Panels are conditionally rendered, so navigating away destroys them: search
 * for something, click a deck to add a card, come back to an empty box. The
 * alternative — keeping every visited panel mounted and hidden — costs a grid of
 * DOM per panel and re-queries all of them on every mutation, so state moves out
 * of the component instead of the component staying alive.
 *
 * Deliberately module state rather than storage: this is "where I was", which
 * should not outlive the process. Preferences that *should* persist across
 * launches are a separate concern.
 *
 * **Live, and the one copy.** Two components under one key read and write the
 * same value: an asset's view and the pool panel drawing All Magic behind it
 * share its search, sort and grain, so switching between them carries nothing
 * — there is nothing to carry (bug 013, where each kept its own copy).
 */
const store = new Map<string, Record<string, unknown>>();
const listeners = new Map<string, Set<() => void>>();

function notify(key: string): void {
  for (const l of listeners.get(key) ?? []) l();
}

/** Called on every write to `key`'s slot: what keeps two of its readers one. */
export function subscribe(key: string, listener: () => void): () => void {
  let set = listeners.get(key);
  if (!set) listeners.set(key, (set = new Set()));
  set.add(listener);
  return () => {
    set.delete(listener);
    if (!set.size) listeners.delete(key);
  };
}

export function retained(key: string): Record<string, unknown> {
  return store.get(key) ?? {};
}

export function retain(key: string, patch: Record<string, unknown>): void {
  store.set(key, { ...retained(key), ...patch });
  notify(key);
}

/** Forget a panel — call when the thing it was showing is deleted. */
export function forgetPanel(key: string): void {
  store.delete(key);
  notify(key);
}

/**
 * `useState`, but the value lives in the panel's retained slot: seeded from
 * `initial` the first time the field is read, and shared, live, by every
 * component using the same key and field.
 *
 * The key is part of the identity: switching from one collection to another
 * with the same field name reads that collection's value, not the previous
 * one's.
 */
export function useRetained<T>(
  panelKey: string,
  field: string,
  initial: T | (() => T),
): [T, React.Dispatch<React.SetStateAction<T>>] {
  // Seeding writes without notifying: it is what the field already was, to
  // anyone else reading it, and a render may not set another's state.
  const read = (): T => {
    const slot = store.get(panelKey);
    if (slot && field in slot) return slot[field] as T;
    const value = typeof initial === "function" ? (initial as () => T)() : initial;
    store.set(panelKey, { ...slot, [field]: value });
    return value;
  };

  const value = useSyncExternalStore(
    useCallback((l: () => void) => subscribe(panelKey, l), [panelKey]),
    read,
  );

  const set = useCallback(
    (action: React.SetStateAction<T>) => {
      const prev = read();
      const next = typeof action === "function" ? (action as (p: T) => T)(prev) : action;
      if (!Object.is(prev, next)) retain(panelKey, { [field]: next });
    },
    // `read` closes over `initial`, used only to seed a field never read.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [panelKey, field],
  );

  return [value, set];
}
