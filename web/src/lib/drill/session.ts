/**
 * A drill session: a list of blocks (passages to review or learn) played as a sequence of units,
 * each a short run of steps. The session reacts to Missed presses by jumping to the answer and
 * adding a fix-up, and reports each passage's result as it finishes. It holds no audio; the
 * player asks it for the current step and tells it when that step is over.
 */
import { reviewPasses } from "./srs";
import {
  ANNOUNCE,
  announceSteps,
  canCue,
  cueGroups,
  cueSize,
  hasEnglish,
  leadInSteps,
  learnSteps,
  playsAt,
  repeatSteps,
  shadowSteps,
  stepsSeconds,
  testSteps,
  type DrillOptions,
  type SessionPhrase,
  type Step,
} from "./steps";

interface BlockBase {
  drillId: string;
  episodeId: string;
  /** What the screen calls the excerpt. */
  title: string;
  /** The passage's own title, when Claude planned the passages. */
  passageTitle?: string;
  /** Index of the passage in the drill, and how many passages the drill has. */
  passage: number;
  passageCount: number;
  /** All phrases of the passage, in order. */
  phrases: SessionPhrase[];
  /** The phrase before the passage, played for context first. Absent when the session has just played it. */
  leadIn?: SessionPhrase;
  /**
   * Deck cards: the block is a set of cards, one phrase each, and this gives each phrase's passage
   * index (`passage` is the first). They're tested in `order`, a shuffle of the phrase indices.
   */
  cards?: number[];
  order?: number[];
  /** By phrase: how much its tests are eased because it keeps being missed (see MAX_SLACK). Absent: not at all. */
  slack?: number[];
}

export interface ReviewBlock extends BlockBase {
  kind: "review";
  /** The passage's level, which sets how long the learner gets to answer and how much each cue covers. */
  level: number;
}

export interface LearnBlock extends BlockBase {
  kind: "learn";
  /** First phrase to learn this session; earlier ones were learned in an earlier session. */
  from: number;
  /** One past the last phrase to learn this session. */
  to: number;
  /** Whether this session also runs the whole-passage wrap-up, which finishes learning the passage. */
  wrapUp: boolean;
}

export type Block = ReviewBlock | LearnBlock;

interface Unit {
  kind: "announce" | "lead-in" | "learn" | "test" | "fixup" | "listen" | "shadow";
  steps: Step[];
  /** Tests: the phrases tested (indices into the block's phrases), whether the result counts, and which retry this is. */
  test?: { phrases: number[]; graded: boolean; attempt: number };
  /** Tests: marked missed, so a fix-up follows. */
  missed?: boolean;
  /** Learning: how many of the passage's phrases are learned once this unit is done. */
  learned?: number;
  /** The announcement of what follows the block, played before the block closes (see finishUnit). */
  closing?: boolean;
}

export type SessionEvent =
  /**
   * `misses` counts the graded cues missed (a cue may cover several phrases); `missed` lists the
   * phrases in them, which for a set of cards says which cards failed.
   */
  | { kind: "reviewed"; block: ReviewBlock; misses: number; passed: boolean; missed: number[] }
  | { kind: "learning"; block: LearnBlock; phrases: number }
  | { kind: "learned"; block: LearnBlock };

/** A missed test gets at most this many fix-up rounds. */
const MAX_FIXUPS = 2;
/** Expected share of tests missed, for time estimates. */
const MISS_RATE = { review: 0.1, learn: 0.15 };

const levelOf = (block: Block) => (block.kind === "review" ? block.level : -1);

/** A cue's slack: its most-missed phrase's, plus one for each time it has been missed this session. */
const slackOf = (block: Block, idx: number[], attempt = 0) => Math.max(0, ...idx.map((i) => block.slack?.[i] ?? 0)) + attempt;

function testUnit(block: Block, idx: number[], graded: boolean, opts: DrillOptions): Unit {
  const ps = idx.map((i) => block.phrases[i]);
  // Reviews play the answer as often as the stage asks; while learning, the listen-and-repeat plays already did.
  const plays = block.kind === "review" ? playsAt(opts, block.level) : 1;
  return { kind: "test", steps: testSteps(block.episodeId, ps, levelOf(block), opts, slackOf(block, idx), plays), test: { phrases: idx, graded, attempt: 0 } };
}

/**
 * After a miss: listen and repeat again, then retry the test (ungraded). A review cue of a sentence
 * or more is too long to repeat in one go, so each of its phrases is heard and repeated once.
 */
function fixupUnit(block: Block, missed: Unit, opts: DrillOptions): Unit {
  const idx = missed.test!.phrases;
  const ps = idx.map((i) => block.phrases[i]);
  const attempt = missed.test!.attempt + 1;
  const repeat =
    block.kind === "review" && ps.length > 1
      ? ps.flatMap((p) => repeatSteps(block.episodeId, [p], opts, 1))
      : repeatSteps(block.episodeId, ps, opts, playsAt(opts, levelOf(block)), true);
  return {
    kind: "fixup",
    steps: [...repeat, ...testSteps(block.episodeId, ps, levelOf(block), opts, slackOf(block, idx, attempt))],
    test: { phrases: idx, graded: false, attempt },
  };
}

const announceUnit = (text: string): Unit => ({ kind: "announce", steps: announceSteps(text) });

/** What's announced as a block starts: the kind of work and, when it has one, the passage's title. */
export function blockAnnouncement(block: Block): string {
  if (block.cards) {
    const n = block.cards.length;
    if (block.kind === "review") return `Review: ${n} ${n === 1 ? "card" : "cards"}.`;
    return block.passageTitle ? `New cards: ${block.passageTitle}.` : "New cards.";
  }
  const [what, untitled] =
    block.kind === "review"
      ? ["Review", "Review."]
      : block.from === 0
        ? ["New passage", "New passage."]
        : ["Continuing", "Continuing the passage."];
  return block.passageTitle ? `${what}: ${block.passageTitle}.` : untitled;
}

function leadInUnit(block: Block): Unit | undefined {
  const p = block.kind === "learn" && block.from > 0 ? block.phrases[block.from - 1] : block.leadIn;
  return p ? { kind: "lead-in", steps: leadInSteps(block.episodeId, p) } : undefined;
}

/** Learning phrase k: meaning, listen and repeat, a first try from the English, then joined to the phrase before. */
function learnGroupUnits(block: LearnBlock, k: number, opts: DrillOptions): Unit[] {
  const p = block.phrases[k];
  const units: Unit[] = [{ kind: "learn", steps: learnSteps(block.episodeId, p, opts) }];
  if (canCue(p)) units.push(testUnit(block, [k], false, opts));
  // Cards stand alone: nothing to join, and a set is learned only as a whole.
  if (block.cards) return units;
  if (k > 0 && hasEnglish([block.phrases[k - 1], p])) units.push(testUnit(block, [k - 1, k], false, opts));
  units[units.length - 1].learned = k + 1;
  return units;
}

/** Shadowing a whole passage, announced. */
const shadowUnits = (block: Block): Unit[] => [
  announceUnit(ANNOUNCE.shadow),
  { kind: "shadow", steps: shadowSteps(block.episodeId, block.phrases) },
];

/** The phrase indices of a block in test order: shuffled for a set of cards, else as they come. */
const testOrder = (block: Block) => block.order ?? block.phrases.map((_, i) => i);

/**
 * Finishing a passage: every phrase from its English, in order, then the whole passage to shadow.
 * Finishing a set of cards: each card from its English again, shuffled.
 */
function wrapUpUnits(block: LearnBlock, opts: DrillOptions): Unit[] {
  const tests = testOrder(block).flatMap((i) => (canCue(block.phrases[i]) ? [testUnit(block, [i], false, opts)] : []));
  if (block.cards) return tests.length > 1 ? [announceUnit(ANNOUNCE.cardsAgain), ...tests] : [];
  return [...(tests.length ? [announceUnit(ANNOUNCE.wrapUp), ...tests] : []), ...shadowUnits(block)];
}

/** A block opens with an announcement of what it is, then its lead-in. */
function openingUnits(block: Block): Unit[] {
  const lead = leadInUnit(block);
  return [announceUnit(blockAnnouncement(block)), ...(lead ? [lead] : [])];
}

export function blockUnits(block: Block, opts: DrillOptions): Unit[] {
  const units = openingUnits(block);
  if (block.kind === "review" && block.cards) {
    for (const i of testOrder(block)) {
      const p = block.phrases[i];
      units.push(canCue(p) ? testUnit(block, [i], true, opts) : { kind: "listen", steps: repeatSteps(block.episodeId, [p], opts, playsAt(opts, block.level)) });
    }
    return units;
  }
  if (block.kind === "review") {
    for (const g of cueGroups(block.phrases, cueSize(block.level))) {
      const p = block.phrases[g[0]];
      // A phrase without English can't be tested, so it's just heard and repeated.
      units.push(canCue(p) ? testUnit(block, g, true, opts) : { kind: "listen", steps: repeatSteps(block.episodeId, [p], opts, playsAt(opts, block.level)) });
    }
    units.push(...shadowUnits(block));
    return units;
  }
  for (let k = block.from; k < block.to; k++) units.push(...learnGroupUnits(block, k, opts));
  if (block.wrapUp) units.push(...wrapUpUnits(block, opts));
  return units;
}

/** Estimated time for units, allowing for the fix-ups that some tests will need. */
export function unitsSeconds(block: Block, units: Unit[], opts: DrillOptions): number {
  const rate = MISS_RATE[block.kind];
  return units.reduce(
    (sum, u) => sum + stepsSeconds(u.steps, opts) + (u.test ? rate * stepsSeconds(fixupUnit(block, u, opts).steps, opts) : 0),
    0,
  );
}

export const blockSeconds = (block: Block, opts: DrillOptions) => unitsSeconds(block, blockUnits(block, opts), opts);
export const learnGroupSeconds = (block: LearnBlock, k: number, opts: DrillOptions) =>
  unitsSeconds(block, learnGroupUnits(block, k, opts), opts);
export const wrapUpSeconds = (block: LearnBlock, opts: DrillOptions) => unitsSeconds(block, wrapUpUnits(block, opts), opts);
/** Time for a block's announcement and lead-in. */
export function openingSeconds(block: Block, opts: DrillOptions): number {
  return openingUnits(block).reduce((sum, u) => sum + stepsSeconds(u.steps, opts), 0);
}

/** Every English text a session speaks, cues and announcements, to synthesise before it starts. */
export function sessionEnglish(blocks: Block[], opts: DrillOptions): string[] {
  if (blocks.length === 0) return [];
  const texts = new Set<string>();
  for (const b of blocks) {
    for (const u of blockUnits(b, opts)) {
      for (const { play } of u.steps) if ((play.kind === "english" || play.kind === "announce") && play.text) texts.add(play.text);
    }
  }
  texts.add(ANNOUNCE.end);
  return [...texts];
}

/** What a Missed press did. */
export interface Miss {
  /** The phrases marked missed. */
  phrases: SessionPhrase[];
  /** Whether the current step changed, so the player should start the new current step. */
  jumped: boolean;
  /** Whether it counted for the phrase just answered, pressed while the next English played. */
  late: boolean;
}

export interface Current {
  step: Step;
  unit: Unit;
  block: Block;
  blockIndex: number;
  /** Position within the block, for a progress display. */
  unitIndex: number;
  unitCount: number;
}

/** Where a session is, to carry on from later. Plain data, so it can be stored. */
export interface SessionState {
  blockIndex: number;
  /** The current block's units, with the fix-ups added and tests marked so far. */
  units: Unit[];
  unitIndex: number;
  stepIndex: number;
  misses: number;
  missedPhrases: number[];
}

export class DrillSession {
  readonly blocks: Block[];
  private readonly opts: DrillOptions;
  private readonly onEvent: (e: SessionEvent) => void;
  private blockIndex = 0;
  private units: Unit[] = [];
  private unitIndex = 0;
  private stepIndex = 0;
  /** Graded tests missed in the current block, and the phrases they tested. */
  private misses = 0;
  private missedPhrases = new Set<number>();

  constructor(blocks: Block[], opts: DrillOptions, onEvent: (e: SessionEvent) => void, from?: SessionState) {
    this.blocks = blocks;
    this.opts = opts;
    this.onEvent = onEvent;
    if (!from) {
      this.enterBlock(0);
      return;
    }
    const s = structuredClone(from);
    this.blockIndex = s.blockIndex;
    this.units = s.units;
    this.unitIndex = s.unitIndex;
    this.stepIndex = s.stepIndex;
    this.misses = s.misses;
    this.missedPhrases = new Set(s.missedPhrases);
  }

  /**
   * The place to carry on from after an interruption: the start of the current unit, so a phrase
   * is heard from its English again. Shadowing is long, so it carries on from its current play.
   */
  state(): SessionState {
    return {
      blockIndex: this.blockIndex,
      units: this.units,
      unitIndex: this.unitIndex,
      stepIndex: this.units[this.unitIndex]?.kind === "shadow" ? this.stepIndex : 0,
      misses: this.misses,
      missedPhrases: [...this.missedPhrases],
    };
  }

  get finished(): boolean {
    return this.blockIndex >= this.blocks.length;
  }

  current(): Current | null {
    if (this.finished) return null;
    const unit = this.units[this.unitIndex];
    return {
      step: unit.steps[this.stepIndex],
      unit,
      block: this.blocks[this.blockIndex],
      blockIndex: this.blockIndex,
      unitIndex: this.unitIndex,
      unitCount: this.units.length,
    };
  }

  /** The current step is over (it finished, or the learner skipped it): move to the next. */
  advance(): void {
    if (this.finished) return;
    const unit = this.units[this.unitIndex];
    if (++this.stepIndex < unit.steps.length) return;
    this.finishUnit(unit);
  }

  /**
   * Whether Missed means anything now: during a test, from its English cue to just after the
   * answer, or while English plays straight after a test (see missed).
   */
  canMiss(): boolean {
    const cur = this.current();
    if (!cur) return false;
    if (this.lateTarget()) return true;
    const cue = cur.step.cue;
    // A test's own repeat pauses come between plays of its answer (a fix-up's come before its test).
    return !!cur.unit.test && (cue === "english" || cue === "speak" || cue === "answer" || (cue === "repeat" && cur.unit.kind === "test"));
  }

  /**
   * The test just answered, when a press now would be a late one for it: while the English that
   * opens the next unit plays, whether that's the next test's cue (the learner hasn't been asked
   * to say it yet), the next phrase's meaning when learning, or an announcement.
   */
  private lateTarget(): Unit | undefined {
    const unit = this.units[this.unitIndex];
    const prev = this.units[this.unitIndex - 1];
    if (!unit || !prev?.test || prev.missed) return undefined;
    return unit.steps.slice(0, this.stepIndex + 1).every((s) => s.cue === "english" || s.cue === "announce") ? prev : undefined;
  }

  /**
   * Marks a test missed, or returns null if Missed means nothing now. Pressed during the current
   * test's speaking pause (or its English, if nothing was just answered), it marks this test and
   * skips straight to the answer. Pressed just after a test instead (see lateTarget), it's a late
   * press for that test: it gets its fix-up now, and whatever was playing starts again after it.
   */
  missed(): Miss | null {
    if (!this.canMiss()) return null;
    const block = this.blocks[this.blockIndex];
    const unit = this.units[this.unitIndex];
    const phrasesOf = (u: Unit) => u.test!.phrases.map((i) => block.phrases[i]);

    const prev = this.lateTarget();
    if (prev) {
      this.mark(prev);
      if (prev.test!.attempt < MAX_FIXUPS) {
        this.units.splice(this.unitIndex, 0, fixupUnit(block, prev, this.opts));
        this.stepIndex = 0;
        return { phrases: phrasesOf(prev), jumped: true, late: true };
      }
      return { phrases: phrasesOf(prev), jumped: false, late: true };
    }

    this.mark(unit);
    const cue = unit.steps[this.stepIndex].cue;
    if (cue === "english" || cue === "speak") {
      const answer = unit.steps.findIndex((s, i) => i > this.stepIndex && s.cue === "answer");
      if (answer >= 0) {
        this.stepIndex = answer;
        return { phrases: phrasesOf(unit), jumped: true, late: false };
      }
    }
    return { phrases: phrasesOf(unit), jumped: false, late: false };
  }

  private mark(unit: Unit) {
    if (!unit.missed && unit.test!.graded) {
      this.misses++;
      for (const i of unit.test!.phrases) this.missedPhrases.add(i);
    }
    unit.missed = true;
  }

  /** `skip`: opening units already played, as the block before closed. */
  private enterBlock(i: number, skip = 0) {
    this.blockIndex = i;
    this.units = i < this.blocks.length ? blockUnits(this.blocks[i], this.opts) : [];
    this.unitIndex = skip;
    this.stepIndex = 0;
    this.misses = 0;
    this.missedPhrases = new Set();
    if (i < this.blocks.length && this.units.length === 0) this.enterBlock(i + 1);
  }

  private finishUnit(unit: Unit) {
    const block = this.blocks[this.blockIndex];
    if (unit.test && unit.missed && unit.test.attempt < MAX_FIXUPS) {
      this.units.splice(this.unitIndex + 1, 0, fixupUnit(block, unit, this.opts));
    }
    if (unit.learned !== undefined && block.kind === "learn") this.onEvent({ kind: "learning", block, phrases: unit.learned });
    this.unitIndex++;
    this.stepIndex = 0;
    if (this.unitIndex < this.units.length) return;

    // A block that ends on a test stays open while what follows is announced, so that a Missed
    // pressed a moment late still counts for that test rather than for the next block's first.
    // The session's last block always does, to say that it's the end.
    const next = this.blocks[this.blockIndex + 1];
    if (!unit.closing && (unit.test || !next)) {
      this.units.push({ ...announceUnit(next ? blockAnnouncement(next) : ANNOUNCE.end), closing: true });
      return;
    }

    if (block.kind === "review") {
      const tests = this.units.filter((u) => u.test?.graded).length;
      this.onEvent({
        kind: "reviewed",
        block,
        misses: this.misses,
        passed: reviewPasses(this.misses, tests),
        missed: [...this.missedPhrases].sort((a, b) => a - b),
      });
    } else if (block.wrapUp) {
      this.onEvent({ kind: "learned", block });
    }
    this.enterBlock(this.blockIndex + 1, unit.closing && next ? 1 : 0);
  }
}
