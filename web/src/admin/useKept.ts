import { useEffect, useState } from 'react';

/** State that stays with this page in the browser's history: open an item, press Back, and the page is as it was left.
 *  Opened from the menu it starts fresh. */
export function useKept<T>(key: string, start: T): [T, (v: T) => void] {
  const [v, setV] = useState<T>(() => (history.state?.[key] as T | undefined) ?? start);
  useEffect(() => { history.replaceState({ ...history.state, [key]: v }, ''); }, [key, v]);
  return [v, setV];
}
