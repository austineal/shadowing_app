/**
 * A drill session's place, kept on this device so that a session survives the phone closing the
 * app in the background. One per schedule, rewritten at every step, and good until the review day
 * ends. Only the plan and the place in it are kept: the drills themselves are read again on
 * resuming, and have to be as the session left them (see stampOf).
 */
import type { Drill, DrillSessionLog } from "../../types";
import type { SessionPlan } from "./plan";
import type { Block, SessionState } from "./session";
import { dayNumber } from "./srs";

export type Tally = Pick<DrillSessionLog, "reviewed" | "passed" | "learnedPhrases"> & { learnedPassages: number; learnedCards: number };

export interface SavedSession {
  savedAt: number;
  plan: SessionPlan;
  state: SessionState;
  /** The drills behind the rest of the plan, as the session left them. */
  stamp: string;
  tally: Tally;
  playedMs: number;
  logId: string;
}

/** Part of the key: raise it when the plan's or state's shape changes, so older saves are ignored. */
const VERSION = 1;
const storageKey = (uid: string, key: string) => `drill-place:${VERSION}:${uid}:${key}`;

/**
 * What the blocks from `blockIndex` on depend on in the drills. If it has changed, they were
 * drilled somewhere else (or removed) in the meantime, and carrying on would count them twice.
 */
export function stampOf(drills: Drill[], blocks: Block[], blockIndex: number): string {
  return JSON.stringify(
    blocks.slice(blockIndex).map((b) => {
      const d = drills.find((x) => x.id === b.drillId);
      if (!d) return null;
      const passages = (b.cards ?? [b.passage]).map((i) => {
        const p = d.passages[i];
        return p ? [p.start, p.end, p.level, p.due, p.last] : null;
      });
      return b.kind === "learn" && !b.cards ? [passages, d.learning?.passage, d.learning?.phrases] : [passages];
    }),
  );
}

export function saveSession(uid: string, key: string, s: SavedSession): void {
  try {
    localStorage.setItem(storageKey(uid, key), JSON.stringify(s));
  } catch {
    clearSession(uid, key); // no room: better no place than an old one
  }
}

/** The schedule's interrupted session, if there's one from today. */
export function savedSession(uid: string, key: string, now: number): SavedSession | undefined {
  try {
    const s = JSON.parse(localStorage.getItem(storageKey(uid, key)) ?? "null") as SavedSession | null;
    if (s && dayNumber(s.savedAt) === dayNumber(now)) return s;
  } catch {
    /* unreadable: as good as none */
  }
  return undefined;
}

export function clearSession(uid: string, key: string): void {
  try {
    localStorage.removeItem(storageKey(uid, key));
  } catch {
    /* storage unavailable: nothing was saved either */
  }
}
