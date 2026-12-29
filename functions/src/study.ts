/**
 * Study mode: translations and study notes for an episode's phrases. (English audio is generated
 * on the user's device; see web/src/lib/tts.)
 *
 * Results are stored per phrase text, not per segment, at users/{uid}/phrases/{key} where key
 * hashes the language and normalised text. Segment ids change whenever phrases are split, merged
 * or rebuilt; keying by text means only genuinely new phrases need generating, and a line that
 * recurs across episodes is only done once. Each phrase doc lists the episodes that use it so the
 * client can subscribe to one episode's material with a single query.
 *
 * Where speech recognition misheard a phrase, Claude's correction replaces it in the episode's
 * phrases, and the material is stored under the corrected text.
 *
 * prepareStudy (callable) works out what is missing and queues the work. Drills need study mode
 * on, since their English cues are its translations. studyChunk runs one Claude batch as a task-queue function,
 * so long episodes don't hit request timeouts and failed batches retry on their own.
 */
import { createHash } from "node:crypto";
import { onCall, HttpsError, type CallableRequest } from "firebase-functions/v2/https";
import { onTaskDispatched } from "firebase-functions/v2/tasks";
import { getFunctions } from "firebase-admin/functions";
import { FieldValue, type DocumentReference } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { db } from "./admin.js";
import {
  REGION,
  anthropicApiKey,
  claudeModelId,
} from "./config.js";
import { assertAllowed } from "./auth.js";
import { CEFR_LEVELS, explain, studyPhrases, type CefrLevel, type KnownPoint, type StudyNote, type ThreadEntry } from "./claude.js";
import { userMessage } from "./errors.js";

/** Phrases per Claude request. */
const STUDY_BATCH = 25;

/** Most recently marked known points sent to Claude with each batch. */
const KNOWN_LIMIT = 400;

/** Points the learner has marked as known in a language, most recent last. */
async function loadKnown(uid: string, language: string): Promise<KnownPoint[]> {
  const snap = await db.collection(`users/${uid}/knownNotes`).where("lang", "==", language).get();
  return snap.docs
    .map((d) => d.data())
    .sort((a, b) => (a.at ?? 0) - (b.at ?? 0))
    .slice(-KNOWN_LIMIT)
    .map((d) => ({ kind: d.kind, span: String(d.span ?? ""), title: String(d.title ?? "") }));
}

/** Must match phraseKey in web/src/lib/study.ts. */
export function normalizePhrase(text: string): string {
  return text.normalize("NFC").replace(/\s+/g, " ").trim();
}

export function phraseKey(language: string, text: string): string {
  return createHash("sha256").update(`${language}\n${normalizePhrase(text)}`).digest("hex").slice(0, 32);
}

interface PhraseItem {
  key: string;
  text: string;
}

interface StudyChunkTask {
  uid: string;
  episodeId: string;
  language: string;
  level: CefrLevel;
  items: PhraseItem[];
}

const phraseRef = (uid: string, key: string) => db.doc(`users/${uid}/phrases/${key}`);
const episodeRef = (uid: string, episodeId: string) => db.doc(`users/${uid}/episodes/${episodeId}`);

/** Whether the episode is a text to write back (see createWriting in web/src/lib/episodes.ts). */
async function isWritten(uid: string, episodeId: string): Promise<boolean> {
  return (await episodeRef(uid, episodeId).get()).get("kind") === "writing";
}

async function getAll(refs: DocumentReference[]) {
  const out = [];
  for (const c of chunk(refs, 300)) out.push(...(await db.getAll(...c)));
  return out;
}

function chunk<T>(list: T[], size: number): T[][] {
  const out: T[][] = [];
  for (let i = 0; i < list.length; i += size) out.push(list.slice(i, i + size));
  return out;
}

/**
 * Enqueues a task. The id makes an identical request a no-op while the first is still queued.
 * Cloud Tasks also refuses a name for about an hour after its task is deleted, so explicit
 * retries pass a nonce to get fresh ids.
 */
async function enqueue(fn: "studyChunk", data: StudyChunkTask, idSource: string) {
  const id = `${fn}-${createHash("sha256").update(idSource).digest("hex").slice(0, 40)}`;
  const queue = getFunctions().taskQueue(`locations/${REGION}/functions/${fn}`);
  try {
    await queue.enqueue(data, { id, dispatchDeadlineSeconds: 1800 });
  } catch (err) {
    if ((err as { code?: string }).code === "functions/task-already-exists") return;
    throw err;
  }
}

function isDone(data: FirebaseFirestore.DocumentData | undefined, level: CefrLevel, recognised: boolean): boolean {
  if (!data || data.level !== level || typeof data.translation !== "string") return false;
  // Studied before corrections were applied: the note says what was misheard, but the phrase still has it wrong.
  // Must match the check in web/src/hooks/useStudy.ts.
  return !recognised || !!data.checked || !(data.notes as StudyNote[]).some((n) => n.kind === "transcription");
}

export interface SegmentText {
  text: string;
  /** What speech recognition made of it, once `text` has been corrected. */
  heard?: string;
}

/** Puts corrections (by normalised phrase text) into an episode's phrases. */
export function correctSegments<S extends SegmentText>(segments: S[], corrections: Map<string, string>): S[] {
  return segments.map((s) => {
    const text = corrections.get(normalizePhrase(s.text));
    return text ? { ...s, text, heard: s.heard ?? s.text } : s;
  });
}

export function languageName(code: string): string {
  try {
    return new Intl.DisplayNames(["en"], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

async function recordError(uid: string, episodeId: string, err: unknown) {
  await episodeRef(uid, episodeId)
    .update({ "study.error": userMessage(err, "Some phrases couldn't be translated.") })
    .catch(() => undefined);
}

interface StudyRequest {
  uid: string;
  episodeId: string;
  language: string;
  level: CefrLevel;
  segments: { text: string; start: number; end: number }[];
  /** The phrases are speech recognition's own, not from a transcript or deck. */
  recognised: boolean;
  /** Appended to task ids so an explicit retry isn't refused as a duplicate. */
  nonce: string;
}

/** Checks a study request and loads the episode's phrases and the learner's level. */
async function loadStudyRequest(req: CallableRequest<unknown>): Promise<StudyRequest> {
  const uid = await assertAllowed(req);
  const data = (req.data ?? {}) as { episodeId?: unknown; language?: unknown; retry?: unknown; recheck?: unknown };
  const episodeId = typeof data.episodeId === "string" ? data.episodeId : "";
  const language = typeof data.language === "string" ? data.language : "";
  if (!/^[A-Za-z0-9]{1,64}$/.test(episodeId)) throw new HttpsError("invalid-argument", "episodeId is required.");
  if (!/^[a-z]{2,3}(-[A-Za-z0-9]{2,8})?$/.test(language)) {
    throw new HttpsError("invalid-argument", "A specific language is required (not auto-detect).");
  }

  const epSnap = await episodeRef(uid, episodeId).get();
  if (!epSnap.exists) throw new HttpsError("not-found", "Episode not found.");
  const r = await studyRequest(uid, episodeId, language, data.retry === true);
  if (r.segments.length === 0) throw new HttpsError("failed-precondition", "This episode has no phrases yet.");
  // A recheck only corrects misheard phrases, so a level changed since mustn't redo the whole episode.
  const level = data.recheck === true ? (epSnap.get("study.level") as CefrLevel | undefined) : r.level;
  if (!level) throw new HttpsError("failed-precondition", "Set your level for this language first.");
  return { ...r, level };
}

/** Loads an episode's phrases and the learner's level for the language (undefined when not set). */
async function studyRequest(uid: string, episodeId: string, language: string, retry: boolean) {
  const segSnap = await db.doc(`users/${uid}/episodes/${episodeId}/data/segments`).get();
  const segments = (segSnap.get("segments") ?? []) as StudyRequest["segments"];
  const prefs = await db.doc(`users/${uid}/prefs/study`).get();
  const level = prefs.get("levels")?.[language] as CefrLevel | undefined;
  return {
    uid,
    episodeId,
    language,
    level: level && CEFR_LEVELS.includes(level) ? level : undefined,
    segments,
    recognised: segSnap.get("source") === "asr",
    nonce: retry ? `/${Date.now()}` : "",
  };
}

/**
 * Sorts phrases into those already done at the learner's level, which are linked to the episode
 * here, and those still missing. Returns all distinct phrases and the missing ones.
 */
async function linkDone(r: StudyRequest, segments: { text: string }[]): Promise<{ items: PhraseItem[]; missing: PhraseItem[] }> {
  const seen = new Set<string>();
  const items: PhraseItem[] = [];
  for (const s of segments) {
    const text = normalizePhrase(s.text);
    if (!text) continue;
    const key = phraseKey(r.language, text);
    if (seen.has(key)) continue;
    seen.add(key);
    items.push({ key, text });
  }

  const snaps = await getAll(items.map((it) => phraseRef(r.uid, it.key)));
  const missing: PhraseItem[] = [];
  const link: string[] = [];
  items.forEach((it, i) => {
    const d = snaps[i].data();
    if (!isDone(d, r.level, r.recognised)) {
      missing.push(it);
      return;
    }
    if (!(d!.episodeIds as string[] | undefined)?.includes(r.episodeId)) link.push(it.key);
  });

  for (const keys of chunk(link, 400)) {
    const batch = db.batch();
    for (const key of keys) batch.update(phraseRef(r.uid, key), { episodeIds: FieldValue.arrayUnion(r.episodeId) });
    await batch.commit();
  }
  return { items, missing };
}

/** Queues Claude batches for missing phrases. */
async function queueMissing(r: StudyRequest, missing: PhraseItem[]) {
  const { uid, episodeId, language, level } = r;
  for (const items25 of chunk(missing, STUDY_BATCH)) {
    await enqueue(
      "studyChunk",
      { uid, episodeId, language, level, items: items25 },
      `${uid}/${episodeId}/${level}/${items25.map((it) => it.key).join(",")}${r.nonce}`,
    );
  }
}

/** Turns study mode on for an episode and queues whatever is missing. */
async function startStudy(r: StudyRequest) {
  const { items, missing } = await linkDone(r, r.segments);

  await episodeRef(r.uid, r.episodeId).update({
    "study.enabled": true,
    "study.language": r.language,
    "study.level": r.level,
    "study.error": null,
    "study.requestedAt": FieldValue.serverTimestamp(),
  });

  await queueMissing(r, missing);
  logger.info("Study queued", { uid: r.uid, episodeId: r.episodeId, total: items.length, missing: missing.length });
  return { total: items.length, missing: missing.length };
}

/**
 * Turns study mode on for an episode and queues whatever is
 * missing. Safe to call repeatedly, e.g. after phrases are split or merged.
 */
export const prepareStudy = onCall({ region: REGION, timeoutSeconds: 120 }, async (req) => startStudy(await loadStudyRequest(req)));

/**
 * Turns study mode on for a freshly built deck, which drills need. Returns false, leaving it off,
 * when the learner hasn't set their level for the language.
 */
export async function startDeckStudy(uid: string, episodeId: string, language: string): Promise<boolean> {
  const r = await studyRequest(uid, episodeId, language, false);
  const { level } = r;
  if (!level || r.segments.length === 0) return false;
  await startStudy({ ...r, level });
  return true;
}

/** One Claude batch: translations and notes for up to STUDY_BATCH phrases. */
export const studyChunk = onTaskDispatched<StudyChunkTask>(
  {
    region: REGION,
    retryConfig: { maxAttempts: 3, minBackoffSeconds: 60 },
    rateLimits: { maxConcurrentDispatches: 3 },
    timeoutSeconds: 1200,
    memory: "512MiB",
    secrets: [anthropicApiKey],
  },
  async (req) => {
    const { uid, episodeId, language, level, items } = req.data;
    try {
      const segRef = db.doc(`users/${uid}/episodes/${episodeId}/data/segments`);
      const segSnap = await segRef.get();
      const segments = (segSnap.get("segments") ?? []) as SegmentText[];
      const recognised = segSnap.get("source") === "asr";
      // Phrases split, merged or corrected since this was queued aren't in the episode any more.
      const present = new Set(segments.map((s) => phraseKey(language, s.text)));
      const current = items.filter((it) => present.has(it.key));

      const snaps = await getAll(current.map((it) => phraseRef(uid, it.key)));
      const todo = current.filter((_, i) => !isDone(snaps[i].data(), level, recognised));
      const already = current.filter((_, i) => isDone(snaps[i].data(), level, recognised));
      const threads = new Map(current.map((it, i) => [it.key, (snaps[i].get("thread") ?? []) as ThreadEntry[]]));

      const batch = db.batch();
      for (const it of already) batch.update(phraseRef(uid, it.key), { episodeIds: FieldValue.arrayUnion(episodeId) });
      await batch.commit();

      if (todo.length > 0) {
        // As it was heard, so that a batch's corrections don't stop the next one using the cached transcript.
        const transcript = segments.map((s) => normalizePhrase(s.heard ?? s.text)).join("\n");
        const model = claudeModelId.value();
        const started = Date.now();
        const results = await studyPhrases({
          apiKey: anthropicApiKey.value(),
          model,
          languageName: languageName(language),
          level,
          written: await isWritten(uid, episodeId),
          recognised,
          transcript,
          phrases: todo.map((it) => it.text),
          known: await loadKnown(uid, language),
        });
        logger.info("Study batch done", { uid, episodeId, phrases: todo.length, ms: Date.now() - started });
        const corrections = new Map<string, string>();
        todo.forEach((it, i) => {
          const text = normalizePhrase(results[i].corrected);
          if (text && text !== it.text) corrections.set(it.text, text);
        });
        // Together, so no phrase is ever without its material.
        await db.runTransaction(async (tx) => {
          const now = corrections.size > 0 ? await tx.get(segRef) : undefined;
          todo.forEach((it, i) => {
            const { corrected: _, ...study } = results[i];
            const text = corrections.get(it.text) ?? it.text;
            const thread = text === it.text ? [] : threads.get(it.key)!;
            tx.set(
              phraseRef(uid, phraseKey(language, text)),
              {
                lang: language,
                text,
                level,
                ...study,
                checked: recognised,
                model,
                ...(thread.length > 0 ? { thread: FieldValue.arrayUnion(...thread) } : {}),
                episodeIds: FieldValue.arrayUnion(episodeId),
                updatedAt: FieldValue.serverTimestamp(),
              },
              { merge: true },
            );
          });
          if (now?.get("source") === "asr") {
            tx.update(segRef, { segments: correctSegments(now.get("segments") as SegmentText[], corrections) });
            // The library works these out again from the corrected words.
            tx.update(episodeRef(uid, episodeId), { writingStats: FieldValue.delete() });
          }
        });
      }
    } catch (err) {
      logger.error("Study batch failed", { uid, episodeId, err: String(err) });
      await recordError(uid, episodeId, err);
      throw err; // let Cloud Tasks retry
    }
  },
);

/** Earlier questions and answers sent back to Claude with a new question. */
const THREAD_LIMIT = 20;
/** Transcript lines either side of the phrase given as context. */
const CONTEXT_LINES = 4;

/**
 * Follow-up on one phrase: more detail on a note, a different explanation, or a free question.
 * The exchange is appended to the phrase doc's `thread` so it's there next time.
 */
export const explainPhrase = onCall(
  { region: REGION, timeoutSeconds: 180, secrets: [anthropicApiKey] },
  async (req) => {
    const uid = await assertAllowed(req);
    const data = (req.data ?? {}) as { key?: unknown; episodeId?: unknown; mode?: unknown; note?: unknown; question?: unknown };
    const key = typeof data.key === "string" && /^[0-9a-f]{32}$/.test(data.key) ? data.key : "";
    const episodeId = typeof data.episodeId === "string" ? data.episodeId : "";
    const mode = data.mode;
    if (!key || !/^[A-Za-z0-9]{1,64}$/.test(episodeId)) throw new HttpsError("invalid-argument", "key and episodeId are required.");
    if (mode !== "detail" && mode !== "different" && mode !== "question") throw new HttpsError("invalid-argument", "Unknown mode.");

    const snap = await phraseRef(uid, key).get();
    if (!snap.exists) throw new HttpsError("not-found", "No study material for this phrase yet.");
    const p = snap.data()!;
    const notes = (p.notes ?? []) as StudyNote[];
    const note = typeof data.note === "number" ? notes[data.note] : undefined;

    let label: string;
    let request: string;
    if (mode === "question") {
      const q = typeof data.question === "string" ? data.question.trim().slice(0, 1000) : "";
      if (!q) throw new HttpsError("invalid-argument", "Question is empty.");
      label = q;
      request = q;
    } else if (note) {
      const about = `"${note.span}" (${note.title})`;
      label = mode === "detail" ? `More detail: ${note.span}` : `Explain differently: ${note.span}`;
      request =
        mode === "detail"
          ? `Please explain ${about} in more depth: how it works, when it's used, and a couple more examples.`
          : `I didn't quite get the explanation of ${about}. Could you explain it another way, from a different angle or with different examples?`;
    } else {
      label = mode === "detail" ? "Explain this phrase" : "Explain it differently";
      request =
        mode === "detail"
          ? "Please walk me through this phrase: how it's put together and anything in it I might find tricky."
          : "Could you explain this phrase another way?";
    }

    const segSnap = await db.doc(`users/${uid}/episodes/${episodeId}/data/segments`).get();
    const lines = ((segSnap.get("segments") ?? []) as { text: string }[]).map((s) => normalizePhrase(s.text));
    const at = lines.indexOf(p.text as string);
    const context = at < 0 ? p.text : lines.slice(Math.max(0, at - CONTEXT_LINES), at + CONTEXT_LINES + 1).join("\n");

    const history = ((p.thread ?? []) as ThreadEntry[]).slice(-THREAD_LIMIT);
    let answer: string;
    try {
      answer = await explain({
        apiKey: anthropicApiKey.value(),
        model: claudeModelId.value(),
        languageName: languageName(p.lang as string),
        level: p.level as CefrLevel,
        written: await isWritten(uid, episodeId),
        phrase: p.text as string,
        translation: p.translation as string,
        context,
        notes,
        history: history.map((t) => ({ role: t.role, text: t.role === "user" ? (t as ThreadEntry & { request?: string }).request ?? t.text : t.text })),
        request,
      });
    } catch (err) {
      logger.error("Explain failed", { uid, key, err: String(err) });
      throw new HttpsError("internal", userMessage(err));
    }

    const now = Date.now();
    const entries = [
      { role: "user", text: label, request, at: now },
      { role: "assistant", text: answer, at: now + 1 },
    ];
    await phraseRef(uid, key).update({ thread: FieldValue.arrayUnion(...entries) });
    return { answer };
  },
);
