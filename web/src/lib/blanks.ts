/** Writing practice: a sentence as one blank per word, checked against the original as it's typed. */
import { jaWordModel, Parser } from "budoux";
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

const browserWords = (text: string, language: string) => Array.from(new Intl.Segmenter(language, { granularity: "word" }).segment(text));

const jaParser = new Parser(jaWordModel);
/** Endings that belong to the word before them: 食べ|まし|た, 大き|さ. */
const JA_ENDING = /^(て|てい|た|たら|たり|ます|まし.*|ませ.*|ん|たい|たく|たかっ|たがっ|がって|がる|ない|なく|なかっ.*|なけれ.*|ば|さ|れ.*|られ.*|せ.*|させ.*|う)$/;
const JA_PARTICLE = /^[はがをにのともへでやか]$/;

function joinsJapanese(before: string, piece: string): boolean {
  if (before.endsWith("っ")) return true;
  // 作って|いる, but 公園|で|いる.
  if (/^い(る|た|て|ます|ない)?$/.test(piece)) return /.[てで]$/u.test(before);
  // 遊ん|で, but 公園|で.
  if (/^(で|でい|だ)$/.test(piece)) return /\p{Script=Han}[んい]$/u.test(before);
  return JA_ENDING.test(piece) && /[\p{Script=Han}\p{Script=Hiragana}]$/u.test(before) && !JA_PARTICLE.test(before);
}

/**
 * Japanese words, each with its endings. The browser cuts inside words (下|さい) and so does BudouX
 * (日|本|人), but rarely in the same place, so only cuts both make count. Each word is thus one or
 * more of the browser's whole pieces, which regroup relies on.
 * ponytail: a list of common endings; a dictionary (kuromoji, 17 MB) if it isn't good enough.
 */
function japaneseWords(sentence: string): string[] {
  const cuts = new Set(jaParser.parseBoundaries(sentence));
  const out: string[] = [];
  let joinable = false;
  for (const { segment, index, isWordLike } of browserWords(sentence, "ja")) {
    if (joinable && isWordLike && !cuts.has(index)) out[out.length - 1] += segment;
    else out.push(segment);
    joinable = !!isWordLike;
  }
  return out.reduce<string[]>((words, piece) => {
    const before = words[words.length - 1];
    if (before && WORD.test(before) && WORD.test(piece) && joinsJapanese(before, piece)) words[words.length - 1] += piece;
    else words.push(piece);
    return words;
  }, []);
}

/**
 * Fits answers or hints saved for the browser's own Japanese words, which the blanks used to be, to
 * the blanks now: each covers one or more of the old ones. Anything else comes back as it was.
 */
function regroup<T>(saved: T[], sentence: string, language: string, join: (parts: T[]) => T): T[] {
  if (language !== "ja") return saved;
  const old = browserWords(sentence, language).map((s) => s.segment).filter((s) => WORD.test(s));
  const blanks = toBlanks(sentence, language);
  if (saved.length !== old.length || saved.length === blanks.length) return saved;
  let at = 0;
  return blanks.map(({ word }) => {
    const from = at;
    for (let n = 0; n < word.length && at < old.length; at++) n += old[at].length;
    return join(saved.slice(from, at));
  });
}

/** Answers belong to blanks by position, so once a correction changes how many there are, they're void. */
function fit<T>(saved: T[], sentence: string, language: string, join: (parts: T[]) => T): T[] {
  if (saved.length === 0) return saved;
  const fitted = regroup(saved, sentence, language, join);
  return fitted.length === toBlanks(sentence, language).length ? fitted : [];
}

/** An episode's answers and hints for a sentence, fitted to its blanks. */
export const savedAnswers = (saved: string[], sentence: string, language: string) => fit(saved, sentence, language, (a) => a.join(""));
export const savedHints = (saved: number[], sentence: string, language: string) =>
  fit(saved, sentence, language, (h) => h.reduce((a, b) => a + b, 0));

export function toBlanks(sentence: string, language: string): Blank[] {
  const pieces =
    language === "ja"
      ? japaneseWords(sentence)
      : isCharBased(language)
        ? browserWords(sentence, language).map((s) => s.segment)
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

/** Rounded down, so only a perfect score says 100%. */
const percent = (score: number) => Math.floor(score * 100 + 1e-6);

/** "75%" for a phrase that has lost marks on the words written so far, otherwise nothing. */
export function lostMarks({ written, score }: WritingStats): string | undefined {
  return written && percent(score) < 100 ? `${percent(score)}%` : undefined;
}

/** "12 of 48 words · Score 86%". */
export function formatStats({ written, total, score }: WritingStats): string {
  const words = `${written} of ${total} ${total === 1 ? "word" : "words"}`;
  return written ? `${words} · Score ${percent(score)}%` : words;
}
