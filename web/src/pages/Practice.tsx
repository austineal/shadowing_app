import { Fragment, memo, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Link, useParams, useSearchParams } from "react-router-dom";
import { BackButton, useBeforeLeave } from "../components/BackButton";
import { useEpisode, useSegmentsDoc } from "../hooks/useEpisode";
import { useDrills, useExcerptSuggestions, useNow } from "../hooks/useDrills";
import { useAutosave } from "../hooks/useAutosave";
import { useSegmentPlayer } from "../hooks/useSegmentPlayer";
import { useStudy, type Study } from "../hooks/useStudy";
import { alignTranscript } from "../lib/align";
import { transcriptMarks } from "../lib/drill/progress";
import {
  ensureAudioUrl,
  loadText,
  loadTokens,
  loadWordsFile,
  retranscribe,
  saveAlignedTokens,
  saveEpisodeSettings,
  saveSegments,
  savePosition,
  saveTranscript,
  setDeckLanguage,
  updateEpisode,
  updateSegmentList,
  videoUrl,
} from "../lib/episodes";
import { formatTime } from "../lib/format";
import { isCharBased, languageLabel, normalizeLanguageCode } from "../lib/languages";
import { mergeSegments, segmentTokens, splitSegment } from "../lib/segmenter";
import { episodeSettings, loadDefaultSettings, saveChangedDefaults } from "../lib/settings";
import { useOnline } from "../lib/offline";
import { ExcerptPicker } from "../components/ExcerptPicker";
import { DeckDrill } from "../components/DeckDrill";
import { DrillNeedsStudy } from "../components/DrillNeedsStudy";
import { buildDeck } from "../lib/deck";
import { ExcerptSuggestionsSheet } from "../components/ExcerptSuggestions";
import { LanguageSelect } from "../components/LanguageSelect";
import { OfflineButton } from "../components/OfflineButton";
import { Icon } from "../components/Icon";
import { Info } from "../components/Info";
import { PassageLabel } from "../components/PassageMap";
import { StudySection } from "../components/StudySection";
import Writing from "./Writing";
import { Sheet } from "../components/Sheet";
import { PhraseStudyContent, PhraseStudySheet } from "../components/PhraseStudySheet";
import { prepareStudy } from "../lib/study";
import { DEFAULT_ENGLISH_VOICE } from "../lib/tts/client";
import { MAX_REPEATS, REPEAT_PRESETS, type Episode, type PracticeSettings, type Segment, type SegmentsDoc, type TimedToken } from "../types";

/** Set once the learner has said "Not now" to the study-mode offer, so it isn't made again. */
const STUDY_OFFERED_KEY = "shadowing.studyOffered";

/** Screens wide enough (tablets, desktops) to keep the study notes open beside the player. */
const WIDE = window.matchMedia("(min-width: 720px)");
const onWideChange = (cb: () => void) => {
  WIDE.addEventListener("change", cb);
  return () => WIDE.removeEventListener("change", cb);
};

export default function Practice({ uid }: { uid: string }) {
  const { id = "" } = useParams();
  const { episode, error: epError } = useEpisode(uid, id);
  const { segDoc, error: segError } = useSegmentsDoc(uid, id);
  const [searchParams] = useSearchParams();

  if (epError || segError) {
    return <Shell title="Error">{<p className="error section">{epError ?? segError}</p>}</Shell>;
  }
  if (episode === undefined || segDoc === undefined) {
    return (
      <Shell title="Loading…">
        <div className="center">
          <div className="spinner" />
        </div>
      </Shell>
    );
  }
  if (episode === null) {
    return (
      <Shell title="Not found">
        <p className="section muted">This episode no longer exists.</p>
      </Shell>
    );
  }
  if (episode.status !== "ready") return <StatusView episode={episode} />;
  const language = effectiveLanguage(episode);
  // ?write opens the writing of an episode with audio, so Back returns to its player.
  if (segDoc && (episode.kind === "writing" || (episode.writingOn && searchParams.has("write") && language !== "auto"))) {
    return <Writing key={episode.id} uid={uid} episode={episode} segments={segDoc.segments} language={language} />;
  }
  if (segDoc === null) return <Generate uid={uid} episode={episode} />;
  return <Player uid={uid} episode={episode} segDoc={segDoc} />;
}

function Shell({ title, children, right }: { title: string; children: React.ReactNode; right?: React.ReactNode }) {
  return (
    <div className="page practice">
      <header className="topbar">
        <BackButton fallback="/" />
        <h1>{title}</h1>
        {right}
      </header>
      {children}
    </div>
  );
}

/** An episode whose status hasn't moved for this long is stuck. Must match STALE_CLAIM_MS in functions/src/admin.ts. */
const STALE_MS = 10 * 60_000;

/** Shown while the episode is uploading/transcribing or after an error. */
function StatusView({ episode }: { episode: Episode }) {
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string>();
  const retry = async () => {
    setBusy(true);
    setMsg(undefined);
    try {
      const r = episode.kind === "deck" ? await buildDeck(episode.id) : await retranscribe(episode.id);
      if (r.status === "error") setMsg(r.error ?? "Failed again.");
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };
  const now = useNow();
  const updated = episode.updatedAt?.toMillis();
  const stale = updated !== undefined && now - updated > STALE_MS;
  const failed = episode.status === "error";
  // The server run was killed (time limit, memory) before it could record an error, or never started.
  const stuck = stale && (episode.status === "transcribing" || episode.status === "uploaded");
  const deck = episode.kind === "deck";
  return (
    <Shell title={episode.title}>
      <div className="center" style={{ flex: 1 }}>
        {failed || stuck ? (
          <>
            <p className="error">
              {stuck ? "This has taken too long and has probably stopped." : deck ? "Building the deck failed" : "Transcription failed"}
            </p>
            {failed && <p className="small muted" style={{ maxWidth: 480 }}>{episode.error}</p>}
            <button className="btn primary" disabled={busy} onClick={() => void retry()}>
              {busy ? "Retrying…" : deck ? "Try again" : "Retry transcription"}
            </button>
            {msg && <p className="error small">{msg}</p>}
          </>
        ) : (
          <>
            <div className="spinner" />
            <p>{episode.status === "transcribing" ? (deck ? "Building the deck…" : "Transcribing…") : "Uploading…"}</p>
            <p className="small muted">
              Long episodes can take a few minutes. You can leave this page; it will be ready when you come back.
            </p>
            {stale && episode.status === "uploading" && (
              <p className="small muted">
                Still here after a long while? If the upload was interrupted, delete this {deck ? "deck" : "episode"} in the library
                and import it again.
              </p>
            )}
          </>
        )}
      </div>
    </Shell>
  );
}

/** Builds the phrase list the first time an episode is opened. */
function Generate({ uid, episode }: { uid: string; episode: Episode }) {
  const [error, setError] = useState<string>();
  const started = useRef(false);
  useEffect(() => {
    if (started.current) return;
    started.current = true;
    void generateSegments(uid, episode, loadDefaultSettings()).catch((e) =>
      setError(e instanceof Error ? e.message : String(e)),
    );
  }, [uid, episode]);
  return (
    <Shell title={episode.title}>
      <div className="center" style={{ flex: 1 }}>
        {error ? <p className="error">{error}</p> : <div className="spinner" />}
        {!error && <p className="muted">Preparing phrases…</p>}
      </div>
    </Shell>
  );
}

/** Older saved settings have no `repeats`; anything odd collapses to the 1–MAX_REPEATS range. */
function clampRepeats(n: number | undefined): number {
  if (!Number.isFinite(n)) return 1;
  return Math.min(MAX_REPEATS, Math.max(1, Math.round(n as number)));
}

function effectiveLanguage(episode: Episode): string {
  if (episode.language !== "auto") return episode.language;
  return normalizeLanguageCode(episode.detectedLanguage) ?? "auto";
}

async function generateSegments(uid: string, episode: Episode, settings: PracticeSettings): Promise<void> {
  if (!episode.wordsPath) throw new Error("No transcription available.");
  const words = await loadWordsFile(episode.wordsPath);
  const language = effectiveLanguage(episode);
  let tokens: TimedToken[] = words.words;
  let tokensPath = episode.wordsPath;
  let source: SegmentsDoc["source"] = "asr";
  let matchRatio: number | undefined;

  if (episode.transcriptPath) {
    const transcript = await loadText(episode.transcriptPath);
    const aligned = alignTranscript(transcript, words.words, language);
    if (aligned.tokens.length > 0) {
      tokens = aligned.tokens;
      tokensPath = await saveAlignedTokens(uid, episode.id, tokens);
      source = "transcript";
      matchRatio = aligned.matchRatio;
    }
  }

  const segments = segmentTokens(tokens, { maxPhraseSec: settings.maxPhraseSec, minPhraseSec: settings.minPhraseSec });
  await saveSegments(uid, episode.id, {
    segments,
    source,
    tokensPath,
    maxPhraseSec: settings.maxPhraseSec,
    ...(matchRatio !== undefined ? { matchRatio } : {}),
  });
}

function Player({ uid, episode, segDoc }: { uid: string; episode: Episode; segDoc: SegmentsDoc }) {
  const segments = segDoc.segments;
  const language = effectiveLanguage(episode);
  const isDeck = episode.kind === "deck";
  const charBased = isCharBased(language);

  const [settings, setSettings] = useState<PracticeSettings>(() => episodeSettings(episode.settings));
  const [src, setSrc] = useState<string>();
  const [showSettings, setShowSettings] = useState(false);
  /** Phrase whose study sheet is open. */
  const [studyIndex, setStudyIndex] = useState<number>();
  const [editing, setEditing] = useState(false);
  /** Choosing an excerpt to drill: the first and last phrases tapped so far. */
  // ?drill=suggest (from the library's drill list) opens the picker with Claude's suggestions showing.
  const [searchParams, setSearchParams] = useSearchParams();
  const [picking, setPicking] = useState<{ first?: number; last?: number; title?: string } | null>(() =>
    searchParams.get("drill") && language !== "auto" ? {} : null,
  );
  const [suggesting, setSuggesting] = useState(() => searchParams.get("drill") === "suggest" && language !== "auto" && !isDeck);
  /** The deck's drill sheet is open (decks are drilled whole, card by card, rather than by excerpt). */
  const [deckDrilling, setDeckDrilling] = useState(false);
  const [studyOffered, setStudyOffered] = useState(() => localStorage.getItem(STUDY_OFFERED_KEY) !== null);
  const [tokens, setTokens] = useState<TimedToken[] | null>(null);
  const [busy, setBusy] = useState<string>();
  const [notice, setNotice] = useState<string>();
  /** What went wrong with an action in the settings sheet, which covers `notice`. */
  const [sheetError, setSheetError] = useState<string>();

  const online = useOnline();
  useEffect(() => {
    let cancelled = false;
    ensureAudioUrl(uid, episode).then(
      (u) => !cancelled && setSrc(u),
      (e) =>
        !cancelled &&
        setNotice(
          navigator.onLine
            ? String(e)
            : "Connect to the internet to play this episode.",
        ),
    );
    return () => {
      cancelled = true;
    };
    // Only re-run when the path changes; audioUrl arriving later is handled by ensureAudioUrl's early return.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uid, episode.id, episode.audioPath]);

  const videoRef = useRef<HTMLVideoElement>(null);
  const [videoSrc, setVideoSrc] = useState<string>();
  useEffect(() => {
    if (!episode.videoPath) return;
    let cancelled = false;
    // Offline the URL can't be looked up, and the audio plays without the picture.
    videoUrl(episode.videoPath).then((u) => !cancelled && setVideoSrc(u), () => undefined);
    return () => {
      cancelled = true;
    };
  }, [episode.videoPath]);

  const study = useStudy(uid, episode, segments, language, settings.englishVoice ?? DEFAULT_ENGLISH_VOICE);
  const player = useSegmentPlayer(src, { segments, settings, title: episode.title, getClip: study.getClip, video: videoRef });
  /** Study notes follow playback in a side panel instead of the Study sheet. */
  const panel = useSyncExternalStore(onWideChange, () => WIDE.matches) && study.enabled;
  const allDrills = useDrills(uid);
  const episodeDrills = useMemo(() => (allDrills ?? []).filter((d) => d.episodeId === episode.id), [allDrills, episode.id]);
  // The drilled excerpts as a map over the transcript: each passage coloured by how well it's known.
  const now = useNow();
  const marks = useMemo(() => transcriptMarks(segments, episodeDrills, now), [segments, episodeDrills, now]);
  const suggestions = useExcerptSuggestions(uid, episode.id);

  // Download English clips for the next few phrases so they're decoded before they're due.
  useEffect(() => {
    if (settings.english && settings.english !== "off") study.prefetch(player.index);
  }, [player.index, settings.english, study]);

  /** Queues study material for new phrase texts after the phrases change. */
  const refreshStudy = () => {
    if (episode.study?.enabled && language !== "auto") void prepareStudy(episode.id, language).catch(() => undefined);
  };

  // Resume where the user left off (once).
  const resumed = useRef(false);
  useEffect(() => {
    if (resumed.current || segments.length === 0) return;
    resumed.current = true;
    const i = Math.min(episode.lastSegmentIndex ?? 0, segments.length - 1);
    if (i > 0) player.select(i);
  }, [segments.length, episode.lastSegmentIndex, player]);

  useAutosave(player.index, 1500, (index) => {
    if (index !== (episode.lastSegmentIndex ?? 0)) void savePosition(uid, episode.id, index).catch(() => undefined);
  });

  // Changes apply to this episode and become the defaults for new ones.
  useAutosave(settings, 800, (next, before) => {
    saveChangedDefaults(before, next);
    void saveEpisodeSettings(uid, episode.id, next).catch(() => undefined);
  });

  // Keep the current phrase in view.
  const listRef = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = listRef.current?.querySelector<HTMLElement>(`[data-i="${player.index}"]`);
    el?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [player.index]);

  // Keyboard shortcuts (desktop).
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.target as HTMLElement)?.tagName === "TEXTAREA" || (e.target as HTMLElement)?.tagName === "INPUT") return;
      if (document.querySelector(".sheet")) return; // a settings or study sheet is open
      if (e.key === " ") {
        e.preventDefault();
        player.toggle();
      } else if (e.key === "ArrowRight") player.next();
      else if (e.key === "ArrowLeft") player.prev();
      else if (e.key === "r") player.replay();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [player]);

  const ensureTokens = useCallback(async (): Promise<TimedToken[]> => {
    if (tokens) return tokens;
    const t = await loadTokens(segDoc.tokensPath);
    setTokens(t);
    return t;
  }, [tokens, segDoc.tokensPath]);

  const persistSegments = async (next: Segment[], keepIndex: number) => {
    await updateSegmentList(uid, episode.id, next);
    player.select(Math.max(0, Math.min(keepIndex, next.length - 1)));
    refreshStudy();
  };

  const onSplit = async (i: number) => {
    setBusy("split");
    try {
      const t = await ensureTokens();
      const parts = splitSegment(t, segments[i]);
      if (!parts) {
        setNotice("This phrase is a single word and cannot be split.");
        return;
      }
      const next = [...segments.slice(0, i), ...parts, ...segments.slice(i + 1)];
      await persistSegments(next, i);
    } catch (e) {
      setNotice(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  const onMerge = async (i: number) => {
    if (i + 1 >= segments.length) return;
    const next = [...segments.slice(0, i), mergeSegments(segments[i], segments[i + 1], charBased), ...segments.slice(i + 2)];
    await persistSegments(next, i).catch((e) => setNotice(e instanceof Error ? e.message : String(e)));
  };

  const rebuildLoses = episode.writing
    ? "Manual splits and merges, and everything you've written, will be lost."
    : "Manual splits and merges will be lost.";

  const onRegenerate = async (maxPhraseSec: number) => {
    if (!confirm(`Rebuild all phrases? ${rebuildLoses}`)) return;
    setBusy("regen");
    setSheetError(undefined);
    try {
      const t = await ensureTokens();
      const next = segmentTokens(t, { maxPhraseSec, minPhraseSec: settings.minPhraseSec });
      await saveSegments(uid, episode.id, { ...segDoc, segments: next, maxPhraseSec });
      setSettings((s) => ({ ...s, maxPhraseSec }));
      player.select(0);
      setShowSettings(false);
      refreshStudy();
    } catch (e) {
      setSheetError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  const onAttachTranscript = async (text: string) => {
    if (!confirm(`Rebuild all phrases from this transcript? ${rebuildLoses}`)) return;
    setBusy("transcript");
    setSheetError(undefined);
    try {
      await saveTranscript(uid, episode.id, text);
      await generateSegments(uid, { ...episode, transcriptPath: `users/${uid}/episodes/${episode.id}/transcript.txt` }, settings);
      setTokens(null);
      player.select(0);
      setShowSettings(false);
      refreshStudy();
    } catch (e) {
      setSheetError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  const onChangeLanguage = async (next: string) => {
    const label = languageLabel(next);
    if (
      !confirm(
        isDeck
          ? `Change this deck's language to ${label}? It leaves its folder, and study mode is turned off.`
          : `Transcribe this episode again as ${label}? Its phrases are rebuilt, so splits, merges and anything you've written are lost. It leaves its folder, and study mode is turned off.`,
      )
    )
      return;
    player.stop();
    setBusy("language");
    setSheetError(undefined);
    try {
      // Transcribing takes over the screen as soon as the server starts on it.
      if (isDeck) await setDeckLanguage(uid, episode.id, next);
      else await retranscribe(episode.id, next);
    } catch (e) {
      setSheetError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(undefined);
    }
  };

  const current = segments[player.index];
  const currentStudy = study.phraseAt(player.index);
  /** Whether closing the study sheet carries on playing. */
  const resumeAfterStudy = useRef(false);
  const openStudy = () => {
    resumeAfterStudy.current = player.phase !== "idle";
    player.stop();
    setStudyIndex(player.index);
  };
  const closeStudy = () => {
    setStudyIndex(undefined);
    if (resumeAfterStudy.current) player.replay();
    resumeAfterStudy.current = false;
  };
  const sheetPhrase = studyIndex === undefined ? undefined : study.phraseAt(studyIndex);
  // Back closes an open sheet rather than leaving the episode.
  const sheetOpen = (suggesting && study.enabled) || !!sheetPhrase || showSettings;
  useBeforeLeave(
    sheetOpen
      ? () => {
          setSuggesting(false);
          if (sheetPhrase) closeStudy();
          setShowSettings(false);
          return false;
        }
      : undefined,
  );
  const repeats = clampRepeats(settings.repeats);

  /** The phrases picked for an excerpt so far: first and last, inclusive. */
  const picked = useMemo<readonly [number, number] | null>(() => {
    if (picking?.first === undefined) return null;
    const last = picking.last ?? picking.first;
    return [Math.min(picking.first, last), Math.max(picking.first, last)];
  }, [picking]);
  /** First tap sets the start of the excerpt, the second its end; a third starts again. */
  const pick = useCallback(
    (i: number) => setPicking((p) => (!p || p.first === undefined || p.last !== undefined ? { first: i } : { first: p.first, last: i })),
    [],
  );
  // What the transcript needs, kept the same from one render to the next so that it only redraws
  // when something in it changes, not on every step of the progress bar.
  const { phraseAt, shownNotes } = study;
  const noted = useMemo(
    () =>
      segments.map((_, i) => {
        const p = phraseAt(i);
        return !!p && shownNotes(p).length > 0;
      }),
    [segments, phraseAt, shownNotes],
  );
  const edit = useRef({ onSplit, onMerge });
  useEffect(() => {
    edit.current = { onSplit, onMerge };
  });
  const split = useCallback((i: number) => void edit.current.onSplit(i), []);
  const merge = useCallback((i: number) => void edit.current.onMerge(i), []);
  const stopPicking = () => {
    setPicking(null);
    setSuggesting(false);
    if (searchParams.has("drill")) setSearchParams({}, { replace: true });
  };
  const togglePicking = () => {
    if (isDeck) {
      player.stop();
      setDeckDrilling((v) => !v);
      return;
    }
    if (picking) {
      stopPicking();
      return;
    }
    player.stop();
    setEditing(false);
    setPicking({});
  };
  /** A suggested section: pick its phrases and bring them into view. */
  const chooseSuggestion = (s: { first: number; last: number; title: string }) => {
    setPicking(s);
    setSuggesting(false);
    listRef.current?.querySelector<HTMLElement>(`[data-i="${s.first}"]`)?.scrollIntoView({ block: "start", behavior: "smooth" });
  };

  return (
    <div className={`page practice ${panel ? "with-panel" : ""} ${player.phase === "gap" ? "gap" : ""}`}>
      <header className="topbar">
        <BackButton fallback="/" />
        <div style={{ flex: 1, minWidth: 0 }}>
          <h1>{episode.title}</h1>
          <div className="sub">
            {!online && <span className="pill busy" style={{ marginRight: 6 }}>Offline</span>}
            {languageLabel(language)} · {segments.length} {isDeck ? "cards" : "phrases"}
          </div>
        </div>
        {language !== "auto" && !editing && (
          <button
            className={`btn small ${picking || deckDrilling ? "primary" : ""}`}
            onClick={togglePicking}
            title={isDeck ? "Learn to say the cards from their English" : "Choose an excerpt to learn to say from its English"}
          >
            + Drill
          </button>
        )}
        {episode.writingOn && language !== "auto" && !editing && (
          <Link className="btn small" to="?write" title="Write it back from its English">
            Write
          </Link>
        )}
        {editing && (
          <button className="btn small primary" onClick={() => setEditing(false)}>
            Done
          </button>
        )}
        <button className="btn ghost icon" aria-label="Settings" onClick={() => {
            setSheetError(undefined);
            setShowSettings(true);
          }}>
          <Icon name="settings" />
        </button>
      </header>

      {!study.enabled && !studyOffered && !picking && !deckDrilling && language !== "auto" && (
        <div className="study-offer">
          <DrillNeedsStudy
            uid={uid}
            episode={episode}
            language={language}
            why={`Study mode adds an AI translation and notes to each ${isDeck ? "card" : "phrase"}, and lets you drill this ${isDeck ? "deck" : "episode"}. You can also turn it on later in settings.`}
            cancelLabel="Not now"
            onClose={() => {
              localStorage.setItem(STUDY_OFFERED_KEY, "1");
              setStudyOffered(true);
            }}
          />
        </div>
      )}

      {videoSrc && (
        <video
          ref={videoRef}
          className="video"
          src={videoSrc}
          muted
          playsInline
          preload="auto"
          // An audio-only file has no picture to show.
          onLoadedMetadata={(e) => e.currentTarget.videoWidth === 0 && setVideoSrc(undefined)}
          onError={() => {
            setVideoSrc(undefined);
            setNotice("This video can't play in this browser, so only its audio plays.");
          }}
        />
      )}

      <Transcript
        listRef={listRef}
        segments={segments}
        marks={marks}
        noted={noted}
        index={player.index}
        mode={picking ? "pick" : editing ? "edit" : "play"}
        picked={picked}
        busy={!!busy}
        onPick={pick}
        onSelect={player.select}
        onPlay={player.playSegment}
        onSplit={split}
        onMerge={merge}
      />

      <div className="dock">
        {(deckDrilling || picking) && !study.enabled ? (
          <DrillNeedsStudy
            uid={uid}
            episode={episode}
            language={language}
            onClose={() => {
              setDeckDrilling(false);
              stopPicking();
            }}
          />
        ) : deckDrilling ? (
          <DeckDrill
            uid={uid}
            episode={episode}
            language={language}
            segments={segments}
            drill={episodeDrills.find((d) => d.kind === "cards")}
            onClose={() => setDeckDrilling(false)}
          />
        ) : picking ? (
          <ExcerptPicker
            uid={uid}
            episode={episode}
            language={language}
            segments={segments}
            first={picking.first}
            last={picking.last}
            title={picking.title}
            existing={episodeDrills}
            suggestions={suggestions?.sections.length ?? 0}
            onSuggest={() => setSuggesting(true)}
            onClose={stopPicking}
          />
        ) : (
          <>
            {notice && (
              <p className="small error" onClick={() => setNotice(undefined)}>
                {notice}
              </p>
            )}
            {player.error && <p className="small error">{player.error}</p>}
            {settings.showTranslation && (currentStudy?.translation ?? current?.english) && (
              <div className="translation">{currentStudy?.translation ?? current?.english}</div>
            )}
            <div className="progress">
              <div style={{ width: `${Math.round(player.progress * 100)}%` }} />
            </div>
            <div className="row small muted" style={{ justifyContent: "space-between" }}>
              <span>
                {player.index + 1} / {segments.length}
                {settings.mode === "auto" && repeats > 1 && (
                  <span className="muted"> · play {Math.min(player.plays + 1, repeats)} of {repeats}</span>
                )}
              </span>
              <span>
                {player.phase === "loading"
                  ? "loading…"
                  : player.phase === "gap"
                    ? "your turn…"
                    : player.phase === "clip"
                      ? "English…"
                      : current
                        ? `${(current.end - current.start).toFixed(1)}s`
                        : ""}
              </span>
              <span>{formatTime(current?.start)}</span>
            </div>
            <div className="controls">
              <button className="btn icon" onClick={player.prev} disabled={player.index === 0} aria-label="Previous phrase">
                <Icon name="previous" />
              </button>
              <button className="btn icon" onClick={player.replay} aria-label="Repeat phrase" disabled={!src}>
                <Icon name="repeat" />
              </button>
              <button className={`btn primary icon big ${player.phase === "loading" ? "loading" : ""}`} onClick={player.toggle} disabled={!src} aria-label="Play or pause">
                <Icon name={player.phase === "idle" ? "play" : "pause"} />
              </button>
              <button
                className="btn icon"
                onClick={player.next}
                disabled={player.index + 1 >= segments.length}
                aria-label="Next phrase"
              >
                <Icon name="next" />
              </button>
              {study.enabled && !panel && (
                <button className="btn small" disabled={!currentStudy} onClick={openStudy} title="Translation, notes and questions">
                  Study{currentStudy && study.shownNotes(currentStudy).length > 0 ? ` · ${study.shownNotes(currentStudy).length}` : ""}
                </button>
              )}
            </div>
            <div className="modes">
              {(["manual", "auto", "loop"] as const).map((m) => (
                <button
                  key={m}
                  className={`btn small ${settings.mode === m ? "active" : ""}`}
                  onClick={() => setSettings((s) => ({ ...s, mode: m }))}
                >
                  {{ manual: "Manual", auto: "Auto", loop: "Loop" }[m]}
                </button>
              ))}
              {settings.mode === "auto" && (
                <select
                  className="input"
                  value={repeats}
                  onChange={(e) => setSettings((s) => ({ ...s, repeats: Number(e.target.value) }))}
                  aria-label="Repeats per phrase"
                  title="How many times each phrase plays before moving on"
                >
                  {(REPEAT_PRESETS.includes(repeats as (typeof REPEAT_PRESETS)[number])
                    ? REPEAT_PRESETS
                    : [...REPEAT_PRESETS, repeats].sort((a, b) => a - b)
                  ).map((n) => (
                    <option key={n} value={n}>
                      {n === 1 ? "once" : `${n}× each`}
                    </option>
                  ))}
                </select>
              )}
              <select
                className="input"
                value={settings.rate}
                onChange={(e) => setSettings((s) => ({ ...s, rate: Number(e.target.value) }))}
                aria-label="Playback speed"
              >
                {[0.6, 0.7, 0.8, 0.9, 1, 1.1, 1.25].map((r) => (
                  <option key={r} value={r}>
                    {r}×
                  </option>
                ))}
              </select>
            </div>
          </>
        )}
      </div>

      {panel && (
        <aside className="study-panel study-sheet">
          {currentStudy ? (
            <PhraseStudyContent
              key={currentStudy.key}
              uid={uid}
              episodeId={episode.id}
              language={language}
              phrase={currentStudy}
              known={study.known}
            />
          ) : (
            <p className="small muted">No study notes for this {isDeck ? "card" : "phrase"} yet.</p>
          )}
        </aside>
      )}

      {suggesting && study.enabled && (
        <ExcerptSuggestionsSheet
          uid={uid}
          episode={episode}
          language={language}
          segments={segments}
          existing={episodeDrills}
          onChoose={chooseSuggestion}
          onClose={() => setSuggesting(false)}
        />
      )}

      {sheetPhrase && (
        <PhraseStudySheet
          uid={uid}
          episodeId={episode.id}
          language={language}
          phrase={sheetPhrase}
          known={study.known}
          onClose={closeStudy}
        />
      )}

      {showSettings && (
        <SettingsSheet
          uid={uid}
          settings={settings}
          segDoc={segDoc}
          episode={episode}
          language={language}
          study={study}
          drilled={episodeDrills.length > 0}
          busy={busy}
          error={sheetError}
          onChange={setSettings}
          onClose={() => setShowSettings(false)}
          onEditPhrases={() => {
            setPicking(null);
            setEditing(true);
            setShowSettings(false);
          }}
          onRegenerate={onRegenerate}
          onAttachTranscript={onAttachTranscript}
          onChangeLanguage={onChangeLanguage}
        />
      )}
    </div>
  );
}

/**
 * The episode's phrases. Memoised, with props that stay the same while a phrase plays, so the
 * whole list isn't redrawn for every step of the progress bar.
 */
const Transcript = memo(function Transcript(props: {
  listRef: React.Ref<HTMLDivElement>;
  segments: Segment[];
  marks: ReturnType<typeof transcriptMarks>;
  /** By phrase: whether it has study notes to show. */
  noted: boolean[];
  /** The current phrase. */
  index: number;
  /** What a tap on a phrase does. */
  mode: "pick" | "edit" | "play";
  picked: readonly [number, number] | null;
  busy: boolean;
  onPick: (i: number) => void;
  onSelect: (i: number) => void;
  onPlay: (i: number) => void;
  onSplit: (i: number) => void;
  onMerge: (i: number) => void;
}) {
  const { listRef, segments, marks, index, mode, picked, busy } = props;
  const onTap = mode === "pick" ? props.onPick : mode === "edit" ? props.onSelect : props.onPlay;
  return (
    <div className="transcript" ref={listRef}>
      {segments.map((s, i) => {
        const mark = marks.get(i);
        return (
          <Fragment key={s.id}>
            {mark?.first && <PassageLabel mark={mark} />}
            <div className="seg-row">
              <button
                data-i={i}
                className={`seg ${i === index && mode !== "pick" ? "current" : ""} ${i < index ? "done" : ""} ${
                  mark ? `in-drill st-${mark.stage} ${mark.due ? "drill-due" : ""}` : ""
                } ${picked && i >= picked[0] && i <= picked[1] ? "picked" : ""}`}
                onClick={() => onTap(i)}
              >
                <span className="t">{formatTime(s.start)}</span>
                {s.text}
                {props.noted[i] && <span className="note-dot" aria-label="Has notes" />}
              </button>
              {mode === "edit" && (
                <div className="seg-tools">
                  <button className="btn small" disabled={busy} onClick={() => props.onSplit(i)} title="Split at the longest pause">
                    Split
                  </button>
                  <button
                    className="btn small"
                    disabled={busy || i + 1 >= segments.length}
                    onClick={() => props.onMerge(i)}
                    title="Merge with next phrase"
                  >
                    Merge ↓
                  </button>
                </div>
              )}
            </div>
            {mark?.learnedTo && <div className="learned-line">learned up to here</div>}
          </Fragment>
        );
      })}
    </div>
  );
});

function SettingsSheet(props: {
  uid: string;
  settings: PracticeSettings;
  segDoc: SegmentsDoc;
  episode: Episode;
  language: string;
  study: Study;
  /** The episode has excerpts (or, for a deck, its cards) in the drills. */
  drilled: boolean;
  busy?: string;
  error?: string;
  onChange: (s: PracticeSettings) => void;
  onClose: () => void;
  onEditPhrases: () => void;
  onRegenerate: (maxPhraseSec: number) => void;
  onAttachTranscript: (text: string) => void;
  onChangeLanguage: (language: string) => void;
}) {
  const { settings, onChange } = props;
  const repeats = clampRepeats(settings.repeats);
  const [maxPhrase, setMaxPhrase] = useState(props.segDoc.maxPhraseSec);
  const [transcript, setTranscript] = useState("");
  const [showTranscript, setShowTranscript] = useState(false);
  const [language, setLanguage] = useState(props.language);
  const online = useOnline();
  const set = (patch: Partial<PracticeSettings>) => onChange({ ...settings, ...patch });

  return (
    <Sheet label="Practice settings" onClose={props.onClose}>
      <h2>Practice settings</h2>

      <div className="slider">
        <div className="row">
          <span>Padding around phrases</span>
          <span className="muted">{settings.paddingMs} ms</span>
        </div>
        <input type="range" min={0} max={400} step={20} value={settings.paddingMs} onChange={(e) => set({ paddingMs: Number(e.target.value) })} />
      </div>
      <div className="slider">
        <div className="row">
          <span>Pause after each phrase (Auto and Loop)</span>
          <span className="muted">{settings.gapFactor.toFixed(1)}× phrase length</span>
        </div>
        <input type="range" min={0.5} max={3} step={0.1} value={settings.gapFactor} onChange={(e) => set({ gapFactor: Number(e.target.value) })} />
      </div>
      <div className="slider">
        <div className="row">
          <span>
            Repeats per phrase (Auto)
            <Info>In Auto mode each phrase plays this many times, with a pause after each, before moving to the next one.</Info>
          </span>
          <span className="muted">{repeats === 1 ? "once" : `${repeats}×`}</span>
        </div>
        <input type="range" min={1} max={MAX_REPEATS} step={1} value={repeats} onChange={(e) => set({ repeats: Number(e.target.value) })} />
      </div>

      {props.episode.kind !== "deck" && (
        <>
          <hr />
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span>Split or merge phrases</span>
            <button className="btn small" onClick={props.onEditPhrases}>
              Edit phrases
            </button>
          </div>

          <hr />
          <div className="slider">
            <div className="row">
              <span>Maximum phrase length</span>
              <span className="muted">{maxPhrase} s</span>
            </div>
            <input type="range" min={3} max={20} step={1} value={maxPhrase} onChange={(e) => setMaxPhrase(Number(e.target.value))} />
            <div className="row" style={{ marginTop: 6 }}>
              <button
                className="btn small"
                disabled={props.busy !== undefined}
                onClick={() => props.onRegenerate(maxPhrase)}
              >
                {props.busy === "regen" ? "Rebuilding…" : "Rebuild phrases"}
              </button>
            </div>
          </div>

          <hr />
          <div className="row" style={{ justifyContent: "space-between" }}>
            <span>
              Text source: <b>{props.segDoc.source === "transcript" ? "your transcript" : "speech recognition"}</b>
              {props.segDoc.source === "transcript" && props.segDoc.matchRatio !== undefined && (
                <span className="small muted"> ({Math.round(props.segDoc.matchRatio * 100)}% matches the audio)</span>
              )}
            </span>
            <button className="btn small" onClick={() => setShowTranscript((v) => !v)}>
              {props.episode.transcriptPath ? "Replace transcript" : "Attach transcript"}
            </button>
          </div>
          {showTranscript && (
            <div style={{ marginTop: 10 }}>
              <textarea className="input" value={transcript} onChange={(e) => setTranscript(e.target.value)} placeholder="Paste the transcript text" />
              <button
                className="btn primary small"
                style={{ marginTop: 8 }}
                disabled={!transcript.trim() || props.busy !== undefined}
                onClick={() => props.onAttachTranscript(transcript)}
              >
                {props.busy === "transcript" ? "Updating phrases…" : "Use this transcript"}
              </button>
            </div>
          )}
        </>
      )}

      <hr />
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span>
          Language
          {props.drilled && <Info>Remove this {props.episode.kind === "deck" ? "deck" : "episode"}'s drills before changing its language.</Info>}
        </span>
        <div style={{ maxWidth: "62%" }}>
          <LanguageSelect value={language} onChange={setLanguage} disabled={props.drilled || props.busy !== undefined} />
        </div>
      </div>
      {language !== props.language && language !== "auto" && (
        <button
          className="btn primary small"
          style={{ marginTop: 8 }}
          disabled={!online || props.busy !== undefined}
          onClick={() => props.onChangeLanguage(language)}
        >
          {props.busy === "language" ? "Changing…" : props.episode.kind === "deck" ? "Change language" : `Transcribe again as ${languageLabel(language)}`}
        </button>
      )}
      {props.error && (
        <p className="small error" role="alert" style={{ marginTop: 8 }}>
          {props.error}
        </p>
      )}

      <hr />
      <label className="row">
        <input
          type="checkbox"
          checked={!!props.episode.writingOn}
          disabled={props.language === "auto"}
          onChange={(e) => void updateEpisode(props.uid, props.episode.id, { writingOn: e.target.checked }).catch(() => undefined)}
        />
        Writing
        <Info>
          Adds a Write button at the top, to write each {props.episode.kind === "deck" ? "card" : "phrase"} back from its English. Turning
          it off keeps what you've written.
        </Info>
      </label>

      <hr />
      <h2>Study</h2>
      <StudySection
        uid={props.uid}
        episode={props.episode}
        language={props.language}
        study={props.study}
        drilled={props.drilled}
        settings={settings}
        onChange={set}
      />

      <hr />
      <div className="row" style={{ justifyContent: "space-between" }}>
        <span>
          Offline copy
          <Info>Saves the audio on this device so the episode plays without a connection.</Info>
        </span>
        <OfflineButton uid={props.uid} episode={props.episode} />
      </div>

      <hr />
      <p className="small muted">
        Keyboard shortcuts
        <Info>Space play/pause · ← → previous/next · r repeat. Lock-screen next/previous buttons also work.</Info>
      </p>
      <button className="btn" style={{ marginTop: 14, width: "100%" }} onClick={props.onClose}>
        Close
      </button>
    </Sheet>
  );
}
