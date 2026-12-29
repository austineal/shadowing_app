import { useEffect, useMemo, useRef, useState } from "react";
import { BackButton } from "../components/BackButton";
import { Info } from "../components/Info";
import { DrillNeedsStudy } from "../components/DrillNeedsStudy";
import { PhraseStudySheet } from "../components/PhraseStudySheet";
import { useAutosave } from "../hooks/useAutosave";
import { useStudy } from "../hooks/useStudy";
import { check, formatStats, hint, lostMarks, savedAnswers, savedHints, toBlanks, typeInto, writingStats, type Blank, type Mark } from "../lib/blanks";
import { savePosition, updateEpisode } from "../lib/episodes";
import { isCharBased } from "../lib/languages";
import { prepareStudy } from "../lib/study";
import { DEFAULT_ENGLISH_VOICE } from "../lib/tts/client";
import type { Episode, Segment } from "../types";

type Drafts = NonNullable<Episode["writing"]>;
type Hints = NonNullable<Episode["writingHints"]>;

const MARK_LABEL: Record<Mark, string> = {
  empty: "blank",
  going: "right so far",
  match: "correct",
  near: "nearly right",
  wrong: "not the original word",
};

const allMatch = (blanks: Blank[], answers: string[] = []) => blanks.every((b, i) => check(answers[i] ?? "", b.word, false) === "match");

/** Writing practice for a text, or audio with writing turned on: read it with its translation and notes, then write it back from the English. */
export default function Writing({ uid, episode, segments, language }: { uid: string; episode: Episode; segments: Segment[]; language: string }) {
  const position = episode.kind === "writing" ? "lastSegmentIndex" : "writingIndex";
  const study = useStudy(uid, episode, segments, language, DEFAULT_ENGLISH_VOICE);
  const sentences = useMemo(() => segments.map((s) => toBlanks(s.text, language)), [segments, language]);

  const fitted = <T,>(saved: Record<string, T[]> = {}, fit: (saved: T[], sentence: string, language: string) => T[]) =>
    Object.fromEntries(segments.filter((s) => saved[s.id]).map((s) => [s.id, fit(saved[s.id], s.text, language)]));
  const [drafts, setDrafts] = useState<Drafts>(() => fitted(episode.writing, savedAnswers));
  const [hints, setHints] = useState<Hints>(() => fitted(episode.writingHints, savedHints));
  // A misheard phrase can be corrected while this is open.
  const [fittedTo, setFittedTo] = useState(segments);
  if (fittedTo !== segments) {
    setFittedTo(segments);
    setDrafts(fitted(drafts, savedAnswers));
    setHints(fitted(hints, savedHints));
  }
  const [index, setIndex] = useState(Math.min(episode[position] ?? 0, segments.length - 1));
  const [mode, setMode] = useState<"study" | "write">(episode.writing ? "write" : "study");
  /** The blank being typed in, in the current sentence. */
  const [active, setActive] = useState<number>();
  /** Sentence whose notes are open. */
  const [notes, setNotes] = useState<number>();
  /** Set once a sentence has been chosen, so opening the page doesn't bring up a phone's keyboard. */
  const [moved, setMoved] = useState(false);
  const [error, setError] = useState<string>();

  const work = useMemo(
    () => segments.map((s, i) => ({ blanks: sentences[i], answers: drafts[s.id], hints: hints[s.id], active: i === index ? active : undefined })),
    [segments, sentences, drafts, hints, index, active],
  );
  const stats = useMemo(() => writingStats(work), [work]);
  const scores = useMemo(() => work.map((w) => lostMarks(writingStats([w]))), [work]);

  const save = (patch: Record<string, unknown>) =>
    void updateEpisode(uid, episode.id, patch).catch((e: unknown) => {
      console.error("Saving the writing failed", e);
      setError("Your latest changes couldn't be saved.");
    });
  // Only the sentences that changed, so another device's work on the rest is kept.
  const changed = (field: string, now: Drafts | Hints, before: Drafts | Hints) =>
    Object.fromEntries(Object.keys(now).filter((id) => now[id] !== before[id]).map((id) => [`${field}.${id}`, now[id]]));
  useAutosave(drafts, 1000, (now, before) => save(changed("writing", now, before)));
  useAutosave(hints, 1000, (now, before) => save(changed("writingHints", now, before)));
  // As text, so it's saved only when the numbers change.
  useAutosave(JSON.stringify(stats), 1000, (now) => save({ writingStats: JSON.parse(now) }));
  useEffect(() => {
    // Splitting words differently changes how many there are.
    if (episode.writingStats && episode.writingStats.total !== stats.total) save({ writingStats: stats });
    // Only on opening: useAutosave saves changes from here on.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
  useAutosave(index, 1000, (i) => void savePosition(uid, episode.id, i, position).catch(() => undefined));

  const go = (i: number) => {
    setMoved(true);
    setActive(undefined);
    setIndex(i);
  };
  const done = useMemo(() => segments.map((s, i) => allMatch(sentences[i], drafts[s.id])), [segments, sentences, drafts]);
  const { total, done: translated } = study.progress;
  /** Stands in for English that isn't there; the reason is kept in the episode's study.error. */
  const noEnglish = episode.study?.error ? "No translation yet" : "Translating…";
  const sheet = notes === undefined ? undefined : study.phraseAt(notes);

  const startOver = () => {
    if (!confirm("Clear everything you've written for this text, and its score?")) return;
    setDrafts(Object.fromEntries(segments.map((s) => [s.id, []])));
    setHints(Object.fromEntries(segments.map((s) => [s.id, []])));
    go(0);
  };

  return (
    <div className="page practice">
      <header className="topbar">
        <BackButton fallback="/" />
        <h1>{episode.title}</h1>
      </header>
      {study.enabled ? (
        <div className="tabs">
          {(["study", "write"] as const).map((m) => (
            <button key={m} className={mode === m ? "active" : ""} aria-pressed={mode === m} onClick={() => setMode(m)}>
              {m === "study" ? "Study" : "Write"}
            </button>
          ))}
        </div>
      ) : (
        <div className="study-offer">
          <DrillNeedsStudy
            uid={uid}
            episode={episode}
            language={language}
            why="You'll write this text back from an AI translation, with notes to study first."
          />
        </div>
      )}
      {study.enabled && total > 0 && translated < total && (
        <p className="section small muted" role="status">
          {episode.study?.error ? <span className="error">Some sentences couldn't be translated. </span> : `Translating… ${translated} / ${total}`}
          {episode.study?.error && (
            <button
              className="btn small"
              onClick={() => void prepareStudy(episode.id, language, true).catch((e: unknown) => setError(e instanceof Error ? e.message : String(e)))}
            >
              Retry
            </button>
          )}
        </p>
      )}
      {error && <p className="section small error">{error}</p>}

      {study.enabled && mode === "write" && (
        <div className="writing-stats">
          <div className="progress" aria-hidden>
            <div style={{ width: `${(100 * stats.written) / Math.max(1, stats.total)}%` }} />
          </div>
          <span className="small muted">
            {formatStats(stats)}
            <Info>
              The score is the average of the words written so far. A word that's right counts in full, one that's nearly right
              counts half, and a wrong one counts nothing. Each hint takes off one letter's share of the word. Below, anything
              under 100% shows its own score.
            </Info>
          </span>
        </div>
      )}

      <div className="transcript">
        {segments.map((s, i) => {
          const english = study.phraseAt(i)?.translation ?? s.english;
          if (mode === "study" || !study.enabled) {
            return (
              <button key={s.id} className="seg" lang={language} disabled={!study.phraseAt(i)} onClick={() => setNotes(i)}>
                <span className="written">{s.text}</span>
                {english && (
                  <span className="translation" lang="en">
                    {english}
                  </span>
                )}
              </button>
            );
          }
          if (i !== index) {
            return (
              <button key={s.id} className="seg" onClick={() => go(i)}>
                {scores[i] && <span className="pill busy score">{scores[i]}</span>}
                {done[i] ? <span lang={language}>✓ {s.text}</span> : (english ?? noEnglish)}
              </button>
            );
          }
          return (
            <Sentence
              key={s.id}
              english={english ?? noEnglish}
              blanks={sentences[i]}
              language={language}
              answers={drafts[s.id] ?? []}
              onChange={(a) => setDrafts((d) => ({ ...d, [s.id]: a }))}
              onHint={(k) => setHints((h) => ({ ...h, [s.id]: sentences[i].map((_, j) => (h[s.id]?.[j] ?? 0) + (j === k ? 1 : 0)) }))}
              active={active}
              setActive={setActive}
              done={done[i]}
              score={scores[i]}
              focus={moved}
              onNotes={() => setNotes(i)}
              onNext={i < segments.length - 1 ? () => go(i + 1) : undefined}
            />
          );
        })}
        {mode === "write" && study.enabled && segments.some((s) => drafts[s.id]?.some(Boolean) || hints[s.id]?.some(Boolean)) && (
          <button className="btn small ghost" onClick={startOver}>
            Start over
          </button>
        )}
      </div>
      {sheet && (
        <PhraseStudySheet uid={uid} episodeId={episode.id} language={language} phrase={sheet} known={study.known} onClose={() => setNotes(undefined)} />
      )}
    </div>
  );
}

/** The sentence being written: its English, and a blank for each word that's marked as it's typed. */
function Sentence(props: {
  /** Or what to say while there is none. */
  english: string;
  blanks: Blank[];
  language: string;
  answers: string[];
  onChange: (answers: string[]) => void;
  /** A hint was given for this blank. */
  onHint: (blank: number) => void;
  active: number | undefined;
  setActive: (blank: number | undefined) => void;
  done: boolean;
  /** Its score, if marks have been lost. */
  score?: string;
  /** Start in the first blank still to do. */
  focus: boolean;
  onNotes: () => void;
  onNext?: () => void;
}) {
  const { blanks, language, answers, onChange, active, setActive, done, onNext } = props;
  const box = useRef<HTMLDivElement>(null);
  /** The blank an input method is composing in. */
  const [composing, setComposing] = useState<number>();
  // What an input method shows before it's confirmed (kana, jamo) isn't the answer yet. Phone
  // keyboards compose words in every language, so elsewhere it's judged as it comes.
  const awaitsConfirming = isCharBased(language) || language === "ko";

  const unfinished = () => blanks.findIndex((b, k) => check(answers[k] ?? "", b.word, false) !== "match");
  const focusBlank = (k: number) => box.current?.querySelector<HTMLInputElement>(`[data-blank="${k}"]`)?.focus();

  useEffect(() => {
    box.current!.scrollIntoView({ block: "nearest" });
    if (props.focus) focusBlank(Math.max(0, unfinished()));
    // Only on arriving at the sentence.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const enter = (i: number, raw: string) => {
    const next = typeInto(answers, i, raw, blanks, language);
    onChange(next.answers);
    if (next.at !== i) focusBlank(next.at);
    else if (/\s$/.test(raw) && i === blanks.length - 1 && allMatch(blanks, next.answers)) onNext?.();
  };

  const giveHint = () => {
    const k = active !== undefined && check(answers[active] ?? "", blanks[active].word, false) !== "match" ? active : unfinished();
    if (k < 0) return;
    onChange(blanks.map((b, j) => (j === k ? hint(answers[k] ?? "", b.word) : (answers[j] ?? ""))));
    props.onHint(k);
    focusBlank(k);
  };

  return (
    <div ref={box} className="seg current writing">
      <p>{props.english}</p>
      <p className="blanks" lang={language}>
        {blanks.map((b, i) => {
          const value = answers[i] ?? "";
          const mark = awaitsConfirming && composing === i ? "empty" : check(value, b.word, active === i);
          const width = Math.max(Array.from(b.word).length, Array.from(value).length) * (isCharBased(language) ? 2 : 1) + 1;
          return (
            <span key={i}>
              {b.before}
              <input
                data-blank={i}
                className={`blank ${mark}`}
                style={{ width: `${width}ch` }}
                value={value}
                aria-label={`Word ${i + 1} of ${blanks.length}, ${Array.from(b.word).length} letters, ${MARK_LABEL[mark]}`}
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                spellCheck={false}
                enterKeyHint="next"
                onFocus={() => setActive(i)}
                onBlur={() => {
                  setActive(undefined);
                  setComposing(undefined);
                }}
                onCompositionStart={() => setComposing(i)}
                onCompositionEnd={(e) => {
                  setComposing(undefined);
                  enter(i, e.currentTarget.value);
                }}
                onChange={(e) => {
                  const raw = e.target.value;
                  // Changing the text mid-composition would break the input method.
                  if ((e.nativeEvent as InputEvent).isComposing) onChange(blanks.map((_, k) => (k === i ? raw : (answers[k] ?? ""))));
                  else enter(i, raw);
                }}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    if (i < blanks.length - 1) focusBlank(i + 1);
                    else if (done) onNext?.();
                  } else if (e.key === "Backspace" && !value && i > 0) {
                    e.preventDefault();
                    focusBlank(i - 1);
                  }
                }}
              />
              {b.after}
            </span>
          );
        })}
      </p>
      <div className="row">
        {done ? (
          <>
            <span className="small" role="status">
              Correct
            </span>
            <button className="btn small" onClick={props.onNotes}>
              Notes
            </button>
          </>
        ) : (
          <button className="btn small" title="Fill in one more letter" onPointerDown={(e) => e.preventDefault()} onClick={giveHint}>
            Hint
          </button>
        )}
        {props.score && <span className="pill busy">{props.score}</span>}
        <span className="spacer" />
        {onNext && (
          <button className={`btn small ${done ? "primary" : ""}`} onClick={onNext}>
            {done ? "Next" : "Skip"}
          </button>
        )}
      </div>
    </div>
  );
}
