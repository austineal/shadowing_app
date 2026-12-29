import { useEffect, useMemo, useRef, useState } from "react";
import { BackButton } from "../components/BackButton";
import { Link, useNavigate, useSearchParams } from "react-router-dom";
import { FolderSelect } from "../components/FolderSelect";
import { ShowMore } from "../components/ShowMore";
import { usePaged } from "../hooks/usePaged";
import { useEpisodes } from "../hooks/useEpisode";
import { LanguageSelect } from "../components/LanguageSelect";
import { Info } from "../components/Info";
import { useFolders, useSubscriptions } from "../hooks/useLibrary";
import { fetchFeed, importFeedEpisode, createWriting, importText, updateEpisode, uploadEpisode, type FeedEpisode, type FeedResult } from "../lib/episodes";
import { subscribe } from "../lib/library";
import { ROLE_LABEL, guessColumns, hasHeader, parseCsv, readCards, uploadDeck, type Columns, type Role } from "../lib/deck";
import { formatDuration, titleFromFilename } from "../lib/format";
import { languageLabel } from "../lib/languages";
import { importedLookup } from "../lib/organise";
import { loadRecentFeeds, rememberFeed } from "../lib/settings";

const LANG_KEY = "shadowing.lastLanguage";

export default function Import({ uid }: { uid: string }) {
  // Text shared from another app (the manifest's share_target). Some apps send only a link.
  const [params] = useSearchParams();
  const shared = params.get("text") || params.get("url") || "";
  const [tab, setTab] = useState<"upload" | "feed" | "deck" | "text">(shared ? "text" : "feed");
  const [language, setLanguage] = useState(() => localStorage.getItem(LANG_KEY) ?? "fr");
  useEffect(() => localStorage.setItem(LANG_KEY, language), [language]);
  const { folders } = useFolders(uid);
  const [folderId, setFolderId] = useState("");

  return (
    <div className="page">
      <header className="topbar">
        <BackButton fallback="/" />
        <h1>Import</h1>
      </header>
      <div className="tabs">
        <button className={tab === "feed" ? "active" : ""} onClick={() => setTab("feed")}>
          Podcast feed
        </button>
        <button className={tab === "upload" ? "active" : ""} onClick={() => setTab("upload")}>
          Upload file
        </button>
        <button className={tab === "deck" ? "active" : ""} onClick={() => setTab("deck")}>
          Card deck
        </button>
        <button className={tab === "text" ? "active" : ""} onClick={() => setTab("text")}>
          Text
        </button>
      </div>
      <div className="section">
        <div className="field">
          <label>Language</label>
          <LanguageSelect
            value={language}
            onChange={(v) => {
              setLanguage(v);
              setFolderId(""); // folders belong to a language
            }}
          />
        </div>
        {folders && folders.some((f) => language === "auto" || f.language === language) && (
          <div className="field">
            <label>Folder</label>
            <FolderSelect
              folders={folders}
              value={folderId}
              onChange={setFolderId}
              language={language === "auto" ? undefined : language}
            />
          </div>
        )}
        {tab === "upload" ? (
          <UploadForm uid={uid} language={language} folderId={folderId || null} />
        ) : tab === "text" ? (
          <TextForm uid={uid} language={language} folderId={folderId || null} initialText={shared} initialTitle={params.get("title") ?? ""} />
        ) : tab === "deck" ? (
          <DeckForm uid={uid} language={language} folderId={folderId || null} />
        ) : (
          <FeedForm uid={uid} language={language} folderId={folderId || null} />
        )}
      </div>
    </div>
  );
}

function UploadForm({ uid, language, folderId }: { uid: string; language: string; folderId: string | null }) {
  const nav = useNavigate();
  const [file, setFile] = useState<File | null>(null);
  const [title, setTitle] = useState("");
  const [transcript, setTranscript] = useState("");
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string>();
  const transcriptFileRef = useRef<HTMLInputElement>(null);

  const submit = async () => {
    if (!file) return;
    setError(undefined);
    setProgress(0);
    try {
      const id = await uploadEpisode(uid, {
        file,
        title: title || titleFromFilename(file.name),
        language,
        folderId,
        transcriptText: transcript.trim() || undefined,
        onProgress: setProgress,
      });
      nav(`/episode/${id}`, { replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setProgress(null);
    }
  };

  return (
    <div>
      <div className="field">
        <label>Audio or video file</label>
        <input
          className="input"
          type="file"
          accept="audio/*,video/*,.mp3,.m4a,.ogg,.opus,.wav,.flac,.mp4,.m4v,.mov,.mkv,.webm"
          onChange={(e) => {
            const f = e.target.files?.[0] ?? null;
            setFile(f);
            if (f && !title) setTitle(titleFromFilename(f.name));
          }}
        />
      </div>
      <div className="field">
        <label>Title</label>
        <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Episode title" />
      </div>
      <div className="field">
        <div className="row">
          <label>Transcript (optional)</label>
          <span className="spacer" />
          <button className="btn ghost small" onClick={() => transcriptFileRef.current?.click()}>
            Load file
          </button>
          <input
            ref={transcriptFileRef}
            type="file"
            accept=".txt,.srt,.vtt,text/plain"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (f) setTranscript(stripSubtitleMarkup(await f.text()));
            }}
          />
        </div>
        <textarea
          className="input"
          value={transcript}
          onChange={(e) => setTranscript(e.target.value)}
          placeholder="Paste the transcript if you have one."
        />
      </div>
      {progress !== null && (
        <div className="field">
          <div className="progress">
            <div style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
          <span className="small muted">Uploading… {Math.round(progress * 100)}%</span>
        </div>
      )}
      {error && <p className="error small" style={{ marginBottom: 10 }}>{error}</p>}
      <button className="btn primary" disabled={!file || progress !== null} onClick={() => void submit()}>
        Upload
      </button>
    </div>
  );
}

/** Match MAX_TEXT_CHARS and the VOICES table in functions/src/text.ts. */
const MAX_TEXT_CHARS = 20_000;
const TTS_LANGUAGES = new Set(["no", "fr", "cy", "ja"]);

/** Text with no recording: read aloud by ElevenLabs and practised like any episode, written back, or both. */
function TextForm({
  uid,
  language,
  folderId,
  initialText,
  initialTitle,
}: {
  uid: string;
  language: string;
  folderId: string | null;
  initialText: string;
  initialTitle: string;
}) {
  const nav = useNavigate();
  const [use, setUse] = useState<"listen" | "write" | "both">("listen");
  const [text, setText] = useState(initialText);
  const [title, setTitle] = useState(initialTitle);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const fileRef = useRef<HTMLInputElement>(null);
  const tooLong = text.trim().length > MAX_TEXT_CHARS;
  /** For writing alone, so no audio is made. */
  const writing = use === "write";
  const available = writing ? language !== "auto" : TTS_LANGUAGES.has(language);

  const submit = async () => {
    setError(undefined);
    setBusy(true);
    try {
      const params = { text, title: title.trim() || text.trim().split("\n")[0].slice(0, 60), language, folderId };
      const id = await (writing ? createWriting(uid, params) : importText(params));
      // The episode exists by now, and writing can also be turned on in its settings.
      if (use === "both") await updateEpisode(uid, id, { writingOn: true }).catch((e: unknown) => console.error("Turning on writing failed", e));
      nav(`/episode/${id}`, { replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setBusy(false);
    }
  };

  return (
    <div>
      <div className="field">
        <label htmlFor="text-use">Use it for</label>
        <select id="text-use" className="input" value={use} onChange={(e) => setUse(e.target.value as typeof use)}>
          <option value="listen">Listening and speaking</option>
          <option value="write">Writing</option>
          <option value="both">Both</option>
        </select>
      </div>
      <div className="field">
        <div className="row">
          <label>
            Text
            <Info>
              {writing
                ? "Study the text with its translation and notes, then write it back from the English, a word at a time."
                : `The text is read aloud by an AI voice, then practised like any other episode.${use === "both" ? " You can also write it back from its English, a phrase at a time." : ""}`}
            </Info>
          </label>
          <span className="spacer" />
          <button className="btn ghost small" onClick={() => fileRef.current?.click()}>
            Load file
          </button>
          <input
            ref={fileRef}
            type="file"
            accept=".txt,text/plain"
            hidden
            onChange={async (e) => {
              const f = e.target.files?.[0];
              if (!f) return;
              setText(await f.text());
              if (!title) setTitle(titleFromFilename(f.name));
            }}
          />
        </div>
        <textarea className="input" rows={10} value={text} onChange={(e) => setText(e.target.value)} placeholder="Paste the text to practise." />
        <span className={`small ${tooLong ? "error" : "muted"}`}>
          {text.trim().length.toLocaleString()} / {MAX_TEXT_CHARS.toLocaleString()} characters
        </span>
      </div>
      <div className="field">
        <label>Title</label>
        <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={writing ? "First line of the text" : "Episode title"} />
      </div>
      {language === "auto" && <p className="small muted">Choose the text's language first.</p>}
      {!writing && !available && language !== "auto" && (
        <p className="small muted">
          Text can't be read aloud in {languageLabel(language)} yet, only in {[...TTS_LANGUAGES].map(languageLabel).join(", ")}. You can still
          import it for writing.
        </p>
      )}
      {busy && !writing && <p className="small muted">Creating the audio… this can take a minute or two for long texts.</p>}
      {error && <p className="error small" style={{ marginBottom: 10 }}>{error}</p>}
      <button className="btn primary" disabled={!text.trim() || tooLong || busy || !available} onClick={() => void submit()}>
        {busy ? <span className="spinner" style={{ width: 16, height: 16 }} /> : writing ? "Create" : "Create episode"}
      </button>
    </div>
  );
}

const ROLES: Role[] = ["audio", "text", "englishAudio", "english"];

/** A deck of audio flashcards: a CSV with a row per card, and the audio files it names. */
function DeckForm({ uid, language, folderId }: { uid: string; language: string; folderId: string | null }) {
  const nav = useNavigate();
  const [csv, setCsv] = useState<{ name: string; rows: string[][] } | null>(null);
  const [files, setFiles] = useState<File[]>([]);
  const [title, setTitle] = useState("");
  /** Columns chosen by hand; cleared when the CSV or files change, so the guess applies again. */
  const [chosen, setChosen] = useState<Columns | null>(null);
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState<string>();

  const names = useMemo(() => new Set(files.map((f) => f.name.toLowerCase())), [files]);
  const header = csv && hasHeader(csv.rows, names) ? csv.rows[0] : null;
  const body = csv ? csv.rows.slice(header ? 1 : 0) : [];
  const guessed = useMemo(() => {
    if (!csv) return null;
    const h = hasHeader(csv.rows, names) ? csv.rows[0] : null;
    return guessColumns(h, csv.rows.slice(h ? 1 : 0), names);
  }, [csv, names]);
  const cols = chosen ?? guessed;
  const read = cols ? readCards(body, cols, files, header ? 1 : 0) : null;
  const width = Math.max(header?.length ?? 0, ...body.slice(0, 50).map((r) => r.length));
  const columnName = (i: number) => header?.[i] || `Column ${i + 1}: ${body[0]?.[i] ?? ""}`.slice(0, 40);
  const withEnglish = read ? read.cards.filter((c) => c.englishAudio || c.english).length : 0;

  const submit = async () => {
    if (!read || read.cards.length === 0) return;
    setError(undefined);
    setProgress(0);
    try {
      const id = await uploadDeck(uid, { title, language, folderId, cards: read.cards, onProgress: setProgress });
      nav(`/episode/${id}`, { replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setProgress(null);
    }
  };

  if (language === "auto") return <p className="small muted">Choose the deck's language first.</p>;
  return (
    <div>
      <div className="field">
        <label>
          Card list (CSV or TSV)
          <Info>
            A CSV with a row per card (its audio file, the sentence, and optionally English audio and English text), and the
            audio files it names. The cards are added to your drills, to learn card by card.
          </Info>
        </label>
        <input
          className="input"
          type="file"
          accept=".csv,.tsv,.txt,text/csv,text/plain"
          onChange={async (e) => {
            const f = e.target.files?.[0];
            setChosen(null);
            if (!f) return setCsv(null);
            setCsv({ name: f.name, rows: parseCsv(await f.text()) });
            if (!title) setTitle(titleFromFilename(f.name));
          }}
        />
      </div>
      <div className="field">
        <label>Audio files</label>
        <input
          className="input"
          type="file"
          multiple
          accept="audio/*,.mp3,.m4a,.ogg,.opus,.wav,.flac"
          onChange={(e) => {
            setChosen(null);
            setFiles([...(e.target.files ?? [])]);
          }}
        />
      </div>
      <div className="field">
        <label>Title</label>
        <input className="input" value={title} onChange={(e) => setTitle(e.target.value)} placeholder="Deck title" />
      </div>
      {csv && cols && (
        <div className="field">
          <label>Columns</label>
          {ROLES.map((role) => (
            <div key={role} className="row" style={{ marginBottom: 6 }}>
              <span className="small" style={{ width: 110 }}>
                {ROLE_LABEL[role]}
              </span>
              <select
                className="input"
                value={cols[role] ?? ""}
                onChange={(e) => setChosen({ ...cols, [role]: e.target.value === "" ? null : Number(e.target.value) })}
              >
                <option value="">{role === "audio" || role === "text" ? "Choose…" : "None"}</option>
                {Array.from({ length: width }, (_, i) => (
                  <option key={i} value={i}>
                    {columnName(i)}
                  </option>
                ))}
              </select>
            </div>
          ))}
        </div>
      )}
      {read && (
        <div className="field small">
          <p style={{ margin: "0 0 6px" }}>
            <b>{read.cards.length}</b> {read.cards.length === 1 ? "card" : "cards"}
            {read.cards.length > 0 && withEnglish < read.cards.length && (
              <span className="muted"> · {read.cards.length - withEnglish} without English (AI can translate them)</span>
            )}
          </p>
          {read.cards.slice(0, 3).map((c, i) => (
            <div key={i} className="muted" style={{ marginBottom: 4 }}>
              {c.text}
              {c.english && <span> — {c.english}</span>}
              <span>
                {" "}
                ({c.audio.name}
                {c.englishAudio ? `, ${c.englishAudio.name}` : ""})
              </span>
            </div>
          ))}
          {read.skipped.length > 0 && (
            <p className="error" style={{ margin: "6px 0 0" }}>
              {read.skipped.length} {read.skipped.length === 1 ? "row" : "rows"} left out:{" "}
              {read.skipped
                .slice(0, 3)
                .map((s) => `row ${s.row}, ${s.why}`)
                .join("; ")}
              {read.skipped.length > 3 ? "; …" : ""}
            </p>
          )}
        </div>
      )}
      {progress !== null && (
        <div className="field">
          <div className="progress">
            <div style={{ width: `${Math.round(progress * 100)}%` }} />
          </div>
          <span className="small muted">Uploading… {Math.round(progress * 100)}%</span>
        </div>
      )}
      {error && <p className="error small" style={{ marginBottom: 10 }}>{error}</p>}
      <button className="btn primary" disabled={!read?.cards.length || progress !== null} onClick={() => void submit()}>
        Upload deck
      </button>
    </div>
  );
}

/** Reduces .srt/.vtt content to plain text so it aligns like a transcript. */
function stripSubtitleMarkup(text: string): string {
  if (!/-->/.test(text)) return text;
  return text
    .split(/\r?\n/)
    .filter((l) => !/-->/.test(l) && !/^\d+$/.test(l.trim()) && !/^WEBVTT/.test(l) && !/^NOTE/.test(l))
    .map((l) => l.replace(/<[^>]+>/g, ""))
    .join("\n")
    .replace(/\n{2,}/g, "\n");
}

function FeedForm({ uid, language, folderId }: { uid: string; language: string; folderId: string | null }) {
  const nav = useNavigate();
  const [url, setUrl] = useState("");
  const [feed, setFeed] = useState<FeedResult | null>(null);
  const [busy, setBusy] = useState(false);
  const [importing, setImporting] = useState<string | null>(null);
  const [error, setError] = useState<string>();
  const { subscriptions } = useSubscriptions(uid);
  const [subscribing, setSubscribing] = useState(false);
  const subscribedUrls = new Set(subscriptions?.map((s) => s.feedUrl));
  const recent = loadRecentFeeds().filter((f) => !subscribedUrls.has(f.url));
  // The URL the current feed was loaded from (the input may since have been edited).
  const [feedUrl, setFeedUrl] = useState("");
  const currentSub = subscriptions?.find((s) => s.feedUrl === feedUrl);
  const paged = usePaged("import-feed", feed?.episodes ?? []);
  const { episodes } = useEpisodes(uid);
  const findImported = useMemo(() => importedLookup(episodes ?? [], feedUrl), [episodes, feedUrl]);

  const load = async (u: string) => {
    setUrl(u);
    setError(undefined);
    setBusy(true);
    setFeed(null);
    try {
      const result = await fetchFeed(u.trim());
      setFeed(result);
      setFeedUrl(u.trim());
      rememberFeed({ url: u.trim(), title: result.title });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  const doImport = async ({ audioUrl, title, guid }: FeedEpisode) => {
    setImporting(audioUrl);
    setError(undefined);
    try {
      const id = await importFeedEpisode({ audioUrl, title, guid, language, folderId, feedTitle: feed?.title, feedUrl });
      nav(`/episode/${id}`, { replace: true });
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
      setImporting(null);
    }
  };

  const doSubscribe = async () => {
    if (!feed) return;
    setSubscribing(true);
    setError(undefined);
    try {
      await subscribe(uid, feedUrl, feed, language);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setSubscribing(false);
    }
  };

  return (
    <div>
      <div className="field">
        <label>RSS feed URL</label>
        <div className="row">
          <input
            className="input"
            value={url}
            onChange={(e) => setUrl(e.target.value)}
            placeholder="https://example.com/feed.xml"
            inputMode="url"
            onKeyDown={(e) => e.key === "Enter" && url && void load(url)}
          />
          <button className="btn primary" disabled={!url || busy} onClick={() => void load(url)}>
            Load
          </button>
        </div>
      </div>
      {subscriptions && subscriptions.length > 0 && !feed && (
        <div className="field">
          <label>Your podcasts</label>
          <div className="row wrap">
            {subscriptions.map((s) => (
              <Link key={s.id} to={`/podcast/${s.id}`} className="btn small">
                {s.title}
              </Link>
            ))}
          </div>
        </div>
      )}
      {recent.length > 0 && !feed && (
        <div className="field">
          <label>Recent feeds</label>
          <div className="row wrap">
            {recent.map((f) => (
              <button key={f.url} className="btn small" onClick={() => void load(f.url)}>
                {f.title}
              </button>
            ))}
          </div>
        </div>
      )}
      {busy && (
        <div className="center">
          <div className="spinner" />
        </div>
      )}
      {error && <p className="error small">{error}</p>}
      {feed && (
        <div>
          <div className="row" style={{ margin: "6px 0 10px" }}>
            <h2 style={{ fontSize: "1rem", flex: 1 }}>
              {feed.title} <span className="muted small">· {feed.episodes.length} episodes</span>
            </h2>
            {currentSub ? (
              <Link to={`/podcast/${currentSub.id}`} className="btn small">
                ✓ Subscribed
              </Link>
            ) : (
              <button
                className="btn primary"
                disabled={subscribing || subscriptions === undefined}
                onClick={() => void doSubscribe()}
              >
                + Subscribe
              </button>
            )}
          </div>
          <div className="list" style={{ padding: 0 }}>
            {paged.shown.map((ep) => {
              const imported = findImported(ep);
              return (
                <div key={ep.audioUrl} className="card">
                  <div className="body">
                    <div className="title">{ep.title}</div>
                    <div className="meta">
                      {ep.pubDate ? <span>{new Date(ep.pubDate).toLocaleDateString()}</span> : null}
                      {ep.durationSec ? <span>{formatDuration(ep.durationSec)}</span> : null}
                    </div>
                    {ep.description ? <p className="small muted feed-desc">{ep.description}</p> : null}
                  </div>
                  {imported ? (
                    <Link to={`/episode/${imported.id}`} className="btn small">
                      Open
                    </Link>
                  ) : (
                    <button
                      className="btn small primary"
                      disabled={importing !== null || episodes === undefined}
                      onClick={() => void doImport(ep)}
                    >
                      {importing === ep.audioUrl ? <span className="spinner" style={{ width: 16, height: 16 }} /> : "Import"}
                    </button>
                  )}
                </div>
              );
            })}
            <ShowMore paged={paged} />
          </div>
        </div>
      )}
    </div>
  );
}
