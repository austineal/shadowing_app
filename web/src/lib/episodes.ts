import {
  collection,
  deleteDoc,
  deleteField,
  doc,
  getDoc,
  getDocs,
  onSnapshot,
  orderBy,
  query,
  runTransaction,
  serverTimestamp,
  setDoc,
  updateDoc,
  where,
  writeBatch,
  type DocumentData,
  type QueryDocumentSnapshot,
  type Unsubscribe,
} from "firebase/firestore";
import {
  deleteObject,
  getBytes,
  getDownloadURL,
  listAll,
  ref,
  uploadBytes,
  uploadBytesResumable,
  uploadString,
} from "firebase/storage";
import { httpsCallable } from "firebase/functions";
import { savedAnswers, savedHints, splitSentences, toBlanks, writingStats } from "./blanks";
import { episodeLanguage } from "./organise";
import { auth, db, functions, storage } from "../firebase";
import {
  cacheAudio,
  cachedText,
  putCachedText,
  removeCachedAudio,
  removeCachedText,
  storageMediaUrl,
  type ProgressFn,
} from "./offline";
import type { Episode, PracticeSettings, Segment, SegmentsDoc, TimedToken, WordsFile } from "../types";

export function episodesCollection(uid: string) {
  return collection(db, "users", uid, "episodes");
}

function episodeDoc(uid: string, episodeId: string) {
  return doc(db, "users", uid, "episodes", episodeId);
}

function segmentsDoc(uid: string, episodeId: string) {
  return doc(db, "users", uid, "episodes", episodeId, "data", "segments");
}

function toEpisode(snap: QueryDocumentSnapshot<DocumentData> | { id: string; data: () => DocumentData | undefined }): Episode {
  const d = snap.data() ?? {};
  return { id: snap.id, ...(d as Omit<Episode, "id">) };
}

export function subscribeEpisodes(uid: string, cb: (episodes: Episode[]) => void, onError?: (e: Error) => void): Unsubscribe {
  const q = query(episodesCollection(uid), orderBy("createdAt", "desc"));
  return onSnapshot(q, (snap) => cb(snap.docs.map(toEpisode)), onError);
}

export function subscribeEpisode(
  uid: string,
  episodeId: string,
  cb: (episode: Episode | null) => void,
  onError?: (e: Error) => void,
): Unsubscribe {
  return onSnapshot(
    episodeDoc(uid, episodeId),
    (snap) => cb(snap.exists() ? toEpisode({ id: snap.id, data: () => snap.data() }) : null),
    onError,
  );
}

export function subscribeSegments(
  uid: string,
  episodeId: string,
  cb: (docData: SegmentsDoc | null) => void,
  onError?: (e: Error) => void,
): Unsubscribe {
  return onSnapshot(
    segmentsDoc(uid, episodeId),
    (snap) => cb(snap.exists() ? (snap.data() as SegmentsDoc) : null),
    onError,
  );
}

/**
 * Waits for a Firestore write, but not for long. Its promise settles only once the server has the
 * write, which offline is never, while the change has applied locally at once and syncs later: so
 * a screen that waited for it would hang. A refusal that comes back quickly is still thrown.
 */
async function applied(write: Promise<void>): Promise<void> {
  write.catch(() => undefined); // a failure after we've stopped waiting has nowhere to go
  const wait = typeof navigator !== "undefined" && !navigator.onLine ? 0 : 2000;
  await Promise.race([write, new Promise<void>((resolve) => setTimeout(resolve, wait))]);
}

/** Saves a new set of phrases. What was written belonged to the old ones, so it goes. */
export async function saveSegments(uid: string, episodeId: string, data: Omit<SegmentsDoc, "updatedAt">): Promise<void> {
  const batch = writeBatch(db);
  batch.set(segmentsDoc(uid, episodeId), { ...data, updatedAt: serverTimestamp() });
  const gone = deleteField();
  batch.update(episodeDoc(uid, episodeId), { writing: gone, writingHints: gone, writingIndex: gone, writingStats: gone });
  await applied(batch.commit());
}

/** Saves the phrases after a split or merge. The library works the writing score out again. */
export async function updateSegmentList(uid: string, episodeId: string, segments: Segment[]): Promise<void> {
  const batch = writeBatch(db);
  batch.update(segmentsDoc(uid, episodeId), { segments, updatedAt: serverTimestamp() });
  batch.update(episodeDoc(uid, episodeId), { writingStats: deleteField() });
  await applied(batch.commit());
}

export async function updateEpisode(uid: string, episodeId: string, patch: Partial<Episode> & Record<string, unknown>): Promise<void> {
  await applied(updateDoc(episodeDoc(uid, episodeId), { ...patch, updatedAt: serverTimestamp() }));
}

/** Saves the phrase the learner is on, and that they practised just now. */
export async function savePosition(
  uid: string,
  episodeId: string,
  index: number,
  field: "lastSegmentIndex" | "writingIndex" = "lastSegmentIndex",
): Promise<void> {
  const now = serverTimestamp();
  await applied(updateDoc(episodeDoc(uid, episodeId), { [field]: index, practicedAt: now, updatedAt: now }));
}

export async function saveEpisodeSettings(uid: string, episodeId: string, settings: PracticeSettings): Promise<void> {
  await updateDoc(episodeDoc(uid, episodeId), { settings });
}

interface UploadParams {
  file: File;
  title: string;
  language: string;
  folderId?: string | null;
  transcriptText?: string;
  onProgress?: (fraction: number) => void;
  /** Extra episode fields, e.g. feed details when the browser downloaded a feed episode itself. */
  extra?: Record<string, unknown>;
}

function extensionOf(file: File): string {
  const m = /\.([A-Za-z0-9]{2,5})$/.exec(file.name);
  if (m) return m[1].toLowerCase();
  if (file.type === "audio/mpeg") return "mp3";
  if (file.type === "audio/mp4" || file.type === "audio/x-m4a") return "m4a";
  return "mp3";
}

/**
 * Creates the episode document, uploads the audio or video (and optional transcript), and hands off to the
 * transcription trigger, which extracts a video's audio into audio.mp3.
 */
export async function uploadEpisode(uid: string, params: UploadParams): Promise<string> {
  const episodeRef = doc(episodesCollection(uid));
  const episodeId = episodeRef.id;
  const ext = extensionOf(params.file);
  const video = params.file.type.startsWith("video/") || (!params.file.type && /^(mp4|m4v|mov|mkv|webm|avi)$/.test(ext));
  const dir = `users/${uid}/episodes/${episodeId}`;
  const audioPath = `${dir}/audio.${video ? "mp3" : ext}`;
  const videoPath = video ? `${dir}/video.${ext}` : undefined;
  const transcriptPath = params.transcriptText?.trim() ? `users/${uid}/episodes/${episodeId}/transcript.txt` : undefined;

  await setDoc(episodeRef, {
    title: params.title.trim() || params.file.name,
    language: params.language,
    status: "uploading",
    source: "upload",
    folderId: params.folderId ?? null,
    audioPath,
    ...(videoPath ? { videoPath } : {}),
    ...(transcriptPath ? { transcriptPath } : {}),
    ...params.extra,
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });

  if (transcriptPath) {
    await uploadString(ref(storage, transcriptPath), params.transcriptText!, "raw", { contentType: "text/plain; charset=utf-8" });
  }

  await new Promise<void>((resolve, reject) => {
    const task = uploadBytesResumable(ref(storage, videoPath ?? audioPath), params.file, {
      contentType: params.file.type || "audio/mpeg",
      customMetadata: { uid, episodeId },
    });
    task.on(
      "state_changed",
      (s) => params.onProgress?.(s.totalBytes ? s.bytesTransferred / s.totalBytes : 0),
      reject,
      () => resolve(),
    );
  });

  // Signal completion, but never clobber a state the transcription function has already set.
  await runTransaction(db, async (tx) => {
    const snap = await tx.get(episodeRef);
    if (snap.exists() && snap.get("status") === "uploading") {
      tx.update(episodeRef, { status: "uploaded", updatedAt: serverTimestamp() });
    }
  });

  return episodeId;
}

/** Creates a text to study and write back. It has no audio, so there's nothing to transcribe. */
export async function createWriting(
  uid: string,
  params: { text: string; title: string; language: string; folderId?: string | null },
): Promise<string> {
  const episodeRef = doc(episodesCollection(uid));
  const segments: Segment[] = splitSentences(params.text, params.language).map((text, i) => ({ id: `s${i}`, text, start: 0, end: 0 }));
  if (segments.length === 0) throw new Error("There are no words in this text.");
  const batch = writeBatch(db);
  batch.set(episodeRef, {
    title: params.title,
    language: params.language,
    status: "ready",
    source: "text",
    kind: "writing",
    folderId: params.folderId ?? null,
    audioPath: "",
    createdAt: serverTimestamp(),
    updatedAt: serverTimestamp(),
  });
  batch.set(segmentsDoc(uid, episodeRef.id), { segments, source: "transcript", tokensPath: "", maxPhraseSec: 0, updatedAt: serverTimestamp() });
  await applied(batch.commit());
  return episodeRef.id;
}

/** Works out the progress and score of an episode's writing, for the library to show when none are saved: before any is written, or after its phrases change. */
export async function fillWritingStats(uid: string, episode: Episode): Promise<void> {
  const doc = await getSegmentsOnce(uid, episode.id);
  if (!doc) return;
  const language = episodeLanguage(episode);
  const stats = writingStats(
    doc.segments.map((s) => ({
      blanks: toBlanks(s.text, language),
      answers: savedAnswers(episode.writing?.[s.id] ?? [], s.text, language),
      hints: savedHints(episode.writingHints?.[s.id] ?? [], s.text, language),
    })),
  );
  await updateEpisode(uid, episode.id, { writingStats: stats });
}

/** Attaches (or replaces) a user transcript for an existing episode. */
export async function saveTranscript(uid: string, episodeId: string, text: string): Promise<string> {
  const transcriptPath = `users/${uid}/episodes/${episodeId}/transcript.txt`;
  await uploadString(ref(storage, transcriptPath), text, "raw", { contentType: "text/plain; charset=utf-8" });
  await updateEpisode(uid, episodeId, { transcriptPath });
  return transcriptPath;
}

/**
 * Reads a text/JSON object from Storage. Falls back to the offline cache when the
 * network (or the auth token refresh it needs) is unavailable.
 */
export async function loadText(path: string): Promise<string> {
  const key = storageMediaUrl(path);
  if (typeof navigator !== "undefined" && !navigator.onLine) {
    const cached = await cachedText(key);
    if (cached !== null) return cached;
  }
  try {
    const bytes = await getBytes(ref(storage, path));
    const text = new TextDecoder().decode(bytes);
    void putCachedText(key, text).catch(() => undefined);
    return text;
  } catch (err) {
    const cached = await cachedText(key);
    if (cached !== null) return cached;
    throw err;
  }
}

export async function loadWordsFile(path: string): Promise<WordsFile> {
  return JSON.parse(await loadText(path)) as WordsFile;
}

export async function loadTokens(path: string): Promise<TimedToken[]> {
  const json = JSON.parse(await loadText(path)) as WordsFile | TimedToken[];
  return Array.isArray(json) ? json : json.words;
}

export async function saveAlignedTokens(uid: string, episodeId: string, tokens: TimedToken[]): Promise<string> {
  const path = `users/${uid}/episodes/${episodeId}/aligned.json`;
  await uploadBytes(ref(storage, path), new Blob([JSON.stringify(tokens)], { type: "application/json" }));
  return path;
}

/** Returns the audio download URL, persisting it on the episode so later (offline) opens need no lookup. */
export async function ensureAudioUrl(uid: string, episode: Episode): Promise<string> {
  if (episode.audioUrl) return episode.audioUrl;
  const url = await getDownloadURL(ref(storage, episode.audioPath));
  await updateEpisode(uid, episode.id, { audioUrl: url }).catch(() => undefined);
  return url;
}

/** A video episode's video URL. Not cached: videos are watched online, while the audio is saved for offline. */
export function videoUrl(path: string): Promise<string> {
  return getDownloadURL(ref(storage, path));
}

/** Downloads the audio and the word timings the episode depends on into the offline caches. */
export async function cacheEpisodeForOffline(
  uid: string,
  episode: Episode,
  url: string,
  onProgress?: ProgressFn,
): Promise<void> {
  await cacheAudio(url, onProgress);
  // Word timings: words.json always (needed to build phrases), plus aligned.json if phrases came from a transcript.
  const paths = new Set<string>();
  if (episode.wordsPath) paths.add(episode.wordsPath);
  const seg = await getDoc(segmentsDoc(uid, episode.id)).catch(() => null);
  const tokensPath = seg?.exists() ? (seg.data() as SegmentsDoc).tokensPath : undefined;
  if (tokensPath) paths.add(tokensPath);
  for (const p of paths) {
    await loadText(p).catch(() => undefined); // loadText writes through to the cache
  }
  // The phrases' translations, for drill cues. Reading them puts them in Firestore's offline cache.
  await getDocs(query(collection(db, "users", uid, "phrases"), where("episodeIds", "array-contains", episode.id))).catch(() => null);
}

export async function removeEpisodeOfflineData(uid: string, episode: Episode): Promise<void> {
  await removeCachedAudio(episode.audioUrl);
  for (const p of [episode.wordsPath, `users/${uid}/episodes/${episode.id}/aligned.json`]) {
    if (p) await removeCachedText(storageMediaUrl(p)).catch(() => undefined);
  }
}

/** Deletes everything in a Storage folder. What's already gone is fine; any other failure is thrown. */
async function deleteFolderFiles(path: string): Promise<void> {
  const { items } = await listAll(ref(storage, path));
  await Promise.all(
    items.map((item) =>
      deleteObject(item).catch((e: unknown) => {
        if ((e as { code?: string }).code !== "storage/object-not-found") throw e;
      }),
    ),
  );
}

/** Deletes an episode and its files. The episode itself goes last, so if anything fails it's still there to try again. */
export async function deleteEpisode(uid: string, episode: Episode): Promise<void> {
  const episodeId = episode.id;
  await removeEpisodeOfflineData(uid, episode).catch(() => undefined);
  const folder = `users/${uid}/episodes/${episodeId}`;
  // A deck whose build didn't finish still has its clips in a subfolder.
  await Promise.all([deleteFolderFiles(folder), deleteFolderFiles(`${folder}/clips`)]);
  await deleteDoc(segmentsDoc(uid, episodeId));
  await deleteDoc(doc(db, "users", uid, "episodes", episodeId, "data", "excerpts"));
  // Drill excerpts of the episode go with it.
  const drills = await getDocs(query(collection(db, "users", uid, "drills"), where("episodeId", "==", episodeId)));
  await Promise.all(drills.docs.map((d) => deleteDoc(d.ref)));
  await deleteDoc(episodeDoc(uid, episodeId));
}

export async function getEpisodeOnce(uid: string, episodeId: string): Promise<Episode | null> {
  const snap = await getDoc(episodeDoc(uid, episodeId));
  return snap.exists() ? toEpisode({ id: snap.id, data: () => snap.data() }) : null;
}

export async function getSegmentsOnce(uid: string, episodeId: string): Promise<SegmentsDoc | null> {
  const snap = await getDoc(segmentsDoc(uid, episodeId));
  return snap.exists() ? (snap.data() as SegmentsDoc) : null;
}

// ---- Cloud Functions ----

export interface FeedEpisode {
  title: string;
  audioUrl: string;
  guid?: string;
  mimeType?: string;
  pubDate?: string;
  durationSec?: number;
  description?: string;
}

export interface FeedResult {
  title: string;
  language?: string;
  image?: string;
  episodes: FeedEpisode[];
}

const fetchFeedFn = httpsCallable<{ url: string }, FeedResult>(functions, "fetchFeed");
const importEpisodeFn = httpsCallable<
  { audioUrl: string; title: string; guid?: string; language: string; feedTitle?: string; feedUrl?: string; folderId?: string | null },
  { episodeId: string }
>(functions, "importEpisode");
// Runs the whole transcription before answering, which takes minutes: far past the default 70 s.
const retranscribeFn = httpsCallable<{ episodeId: string; language?: string }, { status: string; error: string | null }>(functions, "retranscribeEpisode", {
  timeout: 540_000,
});

// Waits for ElevenLabs to read the whole text aloud, which can take minutes.
const importTextFn = httpsCallable<
  { text: string; title: string; language: string; folderId?: string | null },
  { episodeId: string }
>(functions, "importText", { timeout: 540_000 });

/** Creates an episode whose audio is the text read aloud; it is then transcribed like an upload. */
export async function importText(params: { text: string; title: string; language: string; folderId?: string | null }): Promise<string> {
  return (await importTextFn(params)).data.episodeId;
}

export async function fetchFeed(url: string): Promise<FeedResult> {
  return (await fetchFeedFn({ url })).data;
}

export async function importFeedEpisode(params: {
  audioUrl: string;
  title: string;
  guid?: string;
  language: string;
  feedTitle?: string;
  feedUrl?: string;
  folderId?: string | null;
}): Promise<string> {
  try {
    return (await importEpisodeFn(params)).data.episodeId;
  } catch (err) {
    // Some hosts (e.g. NRK's CDN) refuse Google Cloud's IPs but serve browsers, with open CORS.
    // Then the browser downloads the file and uploads it like a local file.
    const uid = auth.currentUser?.uid;
    if (!uid || !/Audio URL returned HTTP 4\d\d/.test(String((err as Error)?.message))) throw err;
    const res = await fetch(params.audioUrl).catch(() => null);
    if (!res?.ok) throw err;
    const blob = await res.blob();
    const name = new URL(params.audioUrl).pathname.split("/").pop() || "episode.mp3";
    return uploadEpisode(uid, {
      file: new File([blob], name, { type: blob.type }),
      title: params.title,
      language: params.language,
      folderId: params.folderId,
      extra: {
        source: "rss",
        sourceUrl: params.audioUrl,
        guid: params.guid ?? null,
        feedTitle: params.feedTitle ?? null,
        feedUrl: params.feedUrl ?? null,
      },
    });
  }
}

/** Transcribes an episode again. With `language`, as that language: its phrases are then rebuilt and study mode is off. */
export async function retranscribe(episodeId: string, language?: string): Promise<{ status: string; error: string | null }> {
  return (await retranscribeFn({ episodeId, ...(language ? { language } : {}) })).data;
}

/** Changes a deck's language. Its cards came with their text, so there's nothing to transcribe. */
export async function setDeckLanguage(uid: string, episodeId: string, language: string): Promise<void> {
  // Folders belong to a language, and study material is per language.
  await updateEpisode(uid, episodeId, { language, folderId: null, "study.enabled": false });
}
