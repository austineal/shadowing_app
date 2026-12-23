import { useCallback, useEffect, useRef } from "react";

/**
 * Saves a value once it has been left alone for `ms` after a change, or at once when the page is
 * left or hidden, so the last change isn't lost. `save` also gets the value last saved (at first,
 * the one the page opened with), and isn't called if nothing has changed.
 */
export function useAutosave<T>(value: T, ms: number, save: (value: T, before: T) => void) {
  const saved = useRef(value);
  const latest = useRef({ value, save });
  useEffect(() => {
    latest.current = { value, save };
  });
  const flush = useCallback(() => {
    const before = saved.current;
    const { value: now, save: write } = latest.current;
    if (now === before) return;
    saved.current = now;
    write(now, before);
  }, []);
  useEffect(() => {
    const t = window.setTimeout(flush, ms);
    return () => window.clearTimeout(t);
  }, [value, ms, flush]);
  useEffect(() => {
    const onHide = () => document.visibilityState === "hidden" && flush();
    document.addEventListener("visibilitychange", onHide);
    return () => {
      document.removeEventListener("visibilitychange", onHide);
      flush();
    };
  }, [flush]);
}
