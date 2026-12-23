import { useEffect, useRef } from "react";
import { useBlocker, useNavigate } from "react-router-dom";

/** Goes back to the page this one was opened from, or to `fallback` if the app was opened here. */
export function BackButton({ fallback, className = "btn ghost icon", children }: { fallback: string; className?: string; children?: string }) {
  const nav = useNavigate();
  const back = () => {
    // The router numbers the app's pages in the browser's history; the first is 0.
    if ((window.history.state as { idx?: number } | null)?.idx) nav(-1);
    else nav(fallback, { replace: true });
  };
  return (
    <button className={className} aria-label={children ? undefined : "Back"} onClick={back}>
      {children ?? "‹"}
    </button>
  );
}

/**
 * While `onLeave` is given, it is asked first whenever the page is about to be left: by the browser's
 * or phone's Back as well as by the app's own. Return false to stay, e.g. after closing a sheet.
 * Use it once per page: the router keeps only one blocker.
 */
export function useBeforeLeave(onLeave: (() => boolean) | undefined) {
  const blocker = useBlocker(({ currentLocation, nextLocation }) => !!onLeave && currentLocation.pathname !== nextLocation.pathname);
  const latest = useRef(onLeave);
  useEffect(() => {
    latest.current = onLeave;
  });
  useEffect(() => {
    if (blocker.state !== "blocked") return;
    if (latest.current?.() ?? true) blocker.proceed();
    else blocker.reset();
  }, [blocker]);
}
