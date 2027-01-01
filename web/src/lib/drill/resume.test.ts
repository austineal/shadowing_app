import { beforeEach, describe, expect, it, vi } from "vitest";
import type { Drill } from "../../types";
import { clearSession, savedSession, saveSession, stampOf, type SavedSession } from "./resume";
import { DrillSession, type Block, type Current, type SessionEvent, type SessionState } from "./session";
import { drillOptions } from "./steps";

const opts = drillOptions({ learning: 2, fresh: 1, growing: 1, solid: 1 }, { paddingMs: 120, gapFactor: 1.3 });
const phrases = Array.from({ length: 4 }, (_, i) => ({ start: i * 8, end: i * 8 + 7, text: `p${i}`, english: `e${i}` }));
const common = { drillId: "d", episodeId: "ep", title: "t", passageCount: 4, phrases };
const blocks: Block[] = [
  { kind: "review", ...common, passage: 0, level: 1 },
  { kind: "review", ...common, passage: 2, level: 1, cards: [2, 5, 6, 7], order: [2, 0, 3, 1] },
  { kind: "learn", ...common, passage: 1, from: 0, to: 4, wrapUp: true },
];

/** Misses phrases 1 and 2 the first time they're asked, in every block. */
const miss = (c: Current) => c.unit.kind === "test" && c.step.cue === "speak" && !c.unit.missed && [1, 2].includes(c.unit.test!.phrases[0]);

/** Plays to the end; with `stopAt`, the app is closed after that many steps and the session restored from storage. */
function play(stopAt = -1) {
  const events: SessionEvent[] = [];
  let s = new DrillSession(blocks, opts, (e) => events.push(e));
  let steps = 0;
  for (; !s.finished && steps < 5000; steps++) {
    if (steps === stopAt) s = new DrillSession(blocks, opts, (e) => events.push(e), JSON.parse(JSON.stringify(s.state())) as SessionState);
    if (miss(s.current()!) && s.missed()?.jumped) continue;
    s.advance();
  }
  return { events, steps };
}

describe("resuming a session", () => {
  it("ends with the same results wherever it was interrupted", () => {
    const whole = play();
    expect(whole.events.filter((e) => e.kind === "reviewed").map((e) => e.misses)).toEqual([2, 2]);
    for (let i = 0; i < whole.steps; i++) expect(play(i).events, `closed after step ${i}`).toEqual(whole.events);
  });

  it("starts the interrupted phrase again from its English", () => {
    const s = new DrillSession(blocks, opts, () => {});
    while (s.current()!.step.cue !== "speak") s.advance();
    const again = new DrillSession(blocks, opts, () => {}, s.state()).current()!;
    expect([again.step.cue, again.unitIndex]).toEqual(["english", s.current()!.unitIndex]);
  });
});

describe("stampOf", () => {
  const drill = { id: "d", passages: Array.from({ length: 8 }, (_, i) => ({ start: i, end: i + 1, level: 1, last: 5 })), learning: null } as unknown as Drill;
  const reviewed = (i: number): Drill => ({ ...drill, passages: drill.passages.map((p, j) => (j === i ? { ...p, level: 2, last: 9 } : p)) });

  it("changes when what's left was drilled elsewhere or removed, but not for what's finished", () => {
    const stamp = stampOf([drill], blocks, 1);
    expect(stampOf([reviewed(0)], blocks, 1)).toBe(stamp);
    expect(stampOf([reviewed(5)], blocks, 1)).not.toBe(stamp);
    expect(stampOf([{ ...drill, learning: { passage: 1, phrases: 2 } }], blocks, 1)).not.toBe(stamp);
    expect(stampOf([], blocks, 1)).not.toBe(stamp);
  });
});

describe("the saved place", () => {
  beforeEach(() => {
    const store = new Map<string, string>();
    vi.stubGlobal("localStorage", {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, v),
      removeItem: (k: string) => void store.delete(k),
    });
  });

  it("lasts until the review day ends, for its own user and schedule", () => {
    const evening = new Date(2027, 0, 1, 22).getTime();
    saveSession("u", "fr", { savedAt: evening } as SavedSession);
    expect(savedSession("u", "fr", evening + 5 * 3_600_000)).toBeDefined(); // 3am
    expect(savedSession("u", "fr", evening + 7 * 3_600_000)).toBeUndefined(); // 5am
    expect(savedSession("u", "ja", evening)).toBeUndefined();
    expect(savedSession("v", "fr", evening)).toBeUndefined();
    clearSession("u", "fr");
    expect(savedSession("u", "fr", evening)).toBeUndefined();
  });
});
