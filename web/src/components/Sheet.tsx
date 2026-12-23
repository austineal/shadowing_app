import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";

/**
 * A panel over the bottom of the screen. It's a modal <dialog>, so the browser keeps the focus inside,
 * announces it, closes it on Escape (or Android's back gesture) and returns the focus afterwards.
 * Tapping beside it closes it too.
 */
export function Sheet({ label, className = "", onClose, children }: { label: string; className?: string; onClose: () => void; children: ReactNode }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  const latest = useRef(onClose);
  useEffect(() => {
    latest.current = onClose;
  });
  useLayoutEffect(() => {
    const d = dialog.current!;
    d.showModal();
    panel.current!.focus(); // rather than the first field, which would bring up a phone's keyboard
    // The event arrives a moment after closing, by when the dialog may be open again (React's development double run).
    const closed = () => !d.open && latest.current();
    d.addEventListener("close", closed);
    return () => {
      d.removeEventListener("close", closed);
      d.close(); // gives the focus back
    };
  }, []);
  return (
    <dialog ref={dialog} className="sheet-backdrop" aria-label={label} onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div ref={panel} className={`sheet ${className}`} tabIndex={-1}>
        {children}
      </div>
    </dialog>
  );
}
