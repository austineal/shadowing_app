import { useEffect } from "react";
import { useRouteError } from "react-router-dom";

/** Shown in place of the app when drawing it fails. */
export function CrashScreen() {
  const error = useRouteError();
  useEffect(() => console.error(error), [error]);
  return (
    <div className="center" role="alert" style={{ minHeight: "100dvh", padding: 24, textAlign: "center" }}>
      <h1>Something went wrong</h1>
      <p className="muted">Reloading usually fixes it. If it keeps happening on this page, go back to Listen.</p>
      <div className="row">
        <button className="btn primary" onClick={() => window.location.reload()}>
          Reload
        </button>
        {/* A plain link, so the app starts afresh. */}
        <a className="btn" href="/">
          Go to Listen
        </a>
      </div>
      <p className="small muted">{error instanceof Error ? error.message : String(error)}</p>
    </div>
  );
}
