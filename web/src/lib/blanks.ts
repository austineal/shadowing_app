/** Writing practice: a sentence as one blank per word, checked against the original as it's typed. */
import { isCharBased } from "./languages";

export interface Blank {
  word: string;
  /** Punctuation and spaces around the word, which are given rather than typed. */
  before: string;
  after: string;
}

/**
 * empty: nothing typed. going: right so far, but unfinished. match: the word.
 * near: only an accent, or one letter of a longer word, is off. wrong: anything else.
 */
export type Mark = "empty" | "going" | "match" | "near" | "wrong";

const WORD = /[\p{L}\p{N}]/u;
/** Leading punctuation, the word, trailing punctuation. */
const PARTS = /^([^\p{L}\p{N}]*)(.*?)([^\p{L}\p{N}\p{M}]*)$/su;

/**
 * Splits text into sentences, one per practice item. Line breaks always end one.
 * ponytail: Intl.Segmenter can split after an abbreviation ("M. Dupont"); add merging if it grates.
 */
export function splitSentences(text: string, language: string): string[] {
  const seg = new Intl.Segmenter(language, { granularity: "sentence" });
  const out: string[] = [];
  for (const line of text.normalize("NFC").split(/\n+/)) {
    const from = out.length;
    for (const { segment } of seg.segment(line)) {
      let sentence = segment.trim();
      // "« Quoi ! » dit-elle" is cut before the », which belongs with the quote it closes.
      const prev = out.length > from ? out[out.length - 1] : "";
      if (sentence.startsWith("»") && prev.lastIndexOf("«") > prev.lastIndexOf("»")) {
        out[out.length - 1] = `${prev} »`;
        sentence = sentence.slice(1).trim();
      }
      if (sentence) out.push(sentence);
    }
  }
  return out.filter((s) => WORD.test(s));
}

export function toBlanks(sentence: string, language: string): Blank[] {
  const pieces = isCharBased(language)
    ? Array.from(new Intl.Segmenter(language, { granularity: "word" }).segment(sentence), (s) => s.segment)
    : sentence.split(/(\s+|[—–…]+)/);
  const out: Blank[] = [];
  let lead = "";
  for (const piece of pieces) {
    const [, before, word, after] = PARTS.exec(piece)!;
    if (word) {
      out.push({ before: lead + before, word, after });
      lead = "";
    } else if (out.length > 0) out[out.length - 1].after += piece;
    else lead += piece;
  }
  return out;
}

/** Capitals, punctuation around the word and the style of apostrophe don't count. */
function norm(s: string): string {
  return PARTS.exec(s.normalize("NFKC").toLowerCase().replace(/[‘’ʼ]/g, "'"))![2];
}

const unaccent = (s: string) => s.normalize("NFD").replace(/[\u0300-\u036f]/g, "");

/** Whether one letter changed, added or dropped at most turns a into b. */
function oneOff(a: string, b: string): boolean {
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i + 1) === b.slice(i + 1) || a.slice(i) === b.slice(i + 1) || a.slice(i + 1) === b.slice(i);
}

/** Marks what's been typed for a word. While it's still being `typing`, only the letters so far are judged. */
export function check(typed: string, word: string, typing: boolean): Mark {
  const t = norm(typed);
  const w = norm(word);
  if (!t) return "empty";
  if (t === w) return "match";
  if (typing && w.startsWith(t)) return "going";
  const [ut, uw] = [unaccent(t), unaccent(w)];
  if (ut === uw || (typing && uw.startsWith(ut))) return "near";
  if (w.length >= 4 && t.length >= 3) {
    if (oneOff(t, w)) return "near";
    if (typing && [-1, 0, 1].some((d) => oneOff(t, w.slice(0, t.length + d)))) return "near";
  }
  return "wrong";
}

/**
 * Puts what's now in blank `i` into the answers. Text beyond the word (after a space, or in
 * languages without spaces after the word itself) flows into the next blanks, unless they're
 * already filled. Returns the answers and the blank to go on from.
 */
export function typeInto(answers: string[], i: number, raw: string, blanks: Blank[], language: string): { answers: string[]; at: number } {
  const next = blanks.map((_, k) => answers[k] ?? "");
  const words = raw.split(/\s+/).filter((p) => WORD.test(p));
  if (isCharBased(language)) {
    let rest = words.join("");
    words.length = 0;
    for (let k = i; rest; k++) {
      const len = blanks[k]?.word.length ?? 0;
      const fits = k < blanks.length - 1 && rest.length > len && norm(rest.slice(0, len)) === norm(blanks[k].word);
      words.push(fits ? rest.slice(0, len) : rest);
      rest = fits ? rest.slice(len).replace(/^[^\p{L}\p{N}]+/u, "") : "";
    }
  }
  if (words.length < 2) {
    next[i] = raw.trim();
    // A space after a word moves on; one before it is just the space that ended the last word.
    const onward = words.length === 1 && /\s$/.test(raw) && i < blanks.length - 1;
    return { answers: next, at: onward ? i + 1 : i };
  }
  if (i + words.length > blanks.length || next.slice(i + 1, i + words.length).some(Boolean)) {
    next[i] = raw.replace(/\s+/g, "");
    return { answers: next, at: i };
  }
  words.forEach((w, k) => (next[i + k] = w));
  const last = i + words.length - 1;
  return { answers: next, at: /\s$/.test(raw) && last < blanks.length - 1 ? last + 1 : last };
}

/** The answer with its wrong part dropped and one more correct letter added. */
export function hint(typed: string, word: string): string {
  const letters = Array.from(word);
  const have = Array.from(typed);
  let n = 0;
  while (n < letters.length && have[n] !== undefined && norm(have[n]) === norm(letters[n]) && (WORD.test(letters[n]) || have[n] === letters[n])) n++;
  return letters.slice(0, n + 1).join("");
}

/** How much of a text has been written, and how well. */
export interface WritingStats {
  /** Words written so far, right or not. */
  written: number;
  total: number;
  /** Average score of the words written, 0 to 1. */
  score: number;
}

/**
 * A word's score, 0 to 1: full marks when right, half when nearly right, none when wrong. Each hint
 * takes off one letter's share, so a word that hints spelled out scores nothing.
 */
export function wordScore(typed: string, word: string, hints: number): number {
  const mark = check(typed, word, false);
  const base = mark === "match" ? 1 : mark === "near" ? 0.5 : 0;
  return base * Math.max(0, 1 - hints / Array.from(word).length);
}

/** Adds up a text from its sentences. The word being typed (`active`) waits until it's right or left. */
export function writingStats(
  sentences: { blanks: Blank[]; answers?: string[]; hints?: number[]; active?: number }[],
): WritingStats {
  let [written, total, sum] = [0, 0, 0];
  for (const { blanks, answers = [], hints = [], active } of sentences) {
    total += blanks.length;
    blanks.forEach(({ word }, i) => {
      const mark = check(answers[i] ?? "", word, false);
      if (mark === "empty" || (i === active && mark !== "match")) return;
      written++;
      sum += wordScore(answers[i], word, hints[i] ?? 0);
    });
  }
  return { written, total, score: written ? sum / written : 0 };
}

/** "12 of 48 words · Score 86%". Rounded down, so only a perfect text says 100%. */
export function formatStats({ written, total, score }: WritingStats): string {
  const words = `${written} of ${total} ${total === 1 ? "word" : "words"}`;
  return written ? `${words} · Score ${Math.floor(score * 100 + 1e-6)}%` : words;
}
