import { onObjectFinalized } from "firebase-functions/v2/storage";
import { onCall, HttpsError } from "firebase-functions/v2/https";
import { randomUUID } from "node:crypto";
import { FieldValue } from "firebase-admin/firestore";
import * as logger from "firebase-functions/logger";
import { db, bucket, claimIsStale } from "./admin.js";
import { REGION, elevenLabsApiKey, scribeModelId } from "./config.js";
import { transcribeAudio } from "./elevenlabs.js";
import { isVbrMp3, toCbrMp3 } from "./audio.js";
import { assertAllowed } from "./auth.js";
import { UserError, userMessage } from "./errors.js";

/** An episode's audio, or its video (whose audio track becomes audio.mp3). */
const MEDIA_PATH_RE = /^users\/([^/]+)\/episodes\/([^/]+)\/(audio|video)\.[A-Za-z0-9]+$/;

/** Statuses from which a transcription run may claim the episode. */
const CLAIMABLE = new Set(["uploading", "uploaded", "error"]);

/**
 * Largest video whose audio can be extracted: the download goes to /tmp, which is held in the
 * function's memory (4 GiB).
 */
const MAX_VIDEO_BYTES = 3 * 1024 ** 3;

/**
 * Transcribes the audio for one episode and writes words.json to Storage.
 * Idempotent: only one run claims the episode; others exit early.
 */
async function runTranscription(uid: string, episodeId: string): Promise<void> {
  const ref = db.doc(`users/${uid}/episodes/${episodeId}`);

  const claimed = await db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return null;
    const data = snap.data()!;
    if (!CLAIMABLE.has(data.status) && !(data.status === "transcribing" && claimIsStale(data.updatedAt))) return null;
    tx.update(ref, {
      status: "transcribing",
      error: FieldValue.delete(),
      updatedAt: FieldValue.serverTimestamp(),
    });
    return data;
  });

  if (!claimed) {
    logger.info("Episode not claimable, skipping", { uid, episodeId });
    return;
  }

  try {
    const audioPath: string = claimed.audioPath;
    const file = bucket.file(audioPath);
    let audio: Buffer;
    let contentType = "audio/mpeg";
    if (claimed.videoPath && !(await file.exists())[0]) {
      // A video: its audio track is extracted once into audio.mp3, which is transcribed, played
      // and drilled like any other episode's audio. Saving it re-fires the upload trigger, which
      // skips because this run holds the claim.
      const video = bucket.file(claimed.videoPath);
      const [meta] = await video.getMetadata();
      if (Number(meta.size) > MAX_VIDEO_BYTES) throw new UserError("The video is too large (over 3 GB) to extract its audio.");
      const started = Date.now();
      audio = await toCbrMp3(video);
      await file.save(audio, {
        contentType,
        resumable: false,
        metadata: { metadata: { uid, episodeId, firebaseStorageDownloadTokens: randomUUID() } },
      });
      logger.info("Extracted audio from video", { ms: Date.now() - started, videoBytes: meta.size, bytes: audio.length });
    } else {
      const [meta] = await file.getMetadata();
      contentType = (meta.contentType as string | undefined) ?? contentType;
      logger.info("Downloading audio", { audioPath, size: meta.size, contentType });
      [audio] = await file.download();

      if (isVbrMp3(audio)) {
        // Replace the file before transcribing so the timings come from the audio that is played.
        // Rewriting it re-fires the upload trigger, which skips because this run holds the claim.
        // A new download token gives it a new URL, so no stale copy is served from the offline cache.
        const started = Date.now();
        audio = await toCbrMp3(audio);
        contentType = "audio/mpeg";
        await file.save(audio, {
          contentType,
          resumable: false,
          metadata: { metadata: { ...meta.metadata, firebaseStorageDownloadTokens: randomUUID() } },
        });
        await ref.update({ audioUrl: FieldValue.delete() });
        logger.info("Re-encoded VBR MP3 as CBR", { ms: Date.now() - started, bytes: audio.length });
      }
    }

    const language: string | undefined =
      claimed.language && claimed.language !== "auto" ? claimed.language : undefined;

    logger.info("Calling ElevenLabs", { modelId: scribeModelId.value(), language, bytes: audio.length });
    const started = Date.now();
    const result = await transcribeAudio({
      apiKey: elevenLabsApiKey.value(),
      modelId: scribeModelId.value(),
      audio,
      filename: audioPath.split("/").pop() ?? "audio",
      contentType,
      languageCode: language,
    });
    logger.info("Transcription complete", {
      ms: Date.now() - started,
      words: result.words.length,
      detected: result.language_code,
    });

    const wordsPath = `users/${uid}/episodes/${episodeId}/words.json`;
    await bucket.file(wordsPath).save(JSON.stringify(result), {
      contentType: "application/json",
      resumable: false,
    });

    let durationSec = 0;
    let wordCount = 0;
    for (const w of result.words) {
      if (w.end > durationSec) durationSec = w.end;
      if (w.type === "word") wordCount++;
    }

    await ref.update({
      status: "ready",
      wordsPath,
      detectedLanguage: result.language_code,
      languageProbability: result.language_probability,
      durationSec,
      wordCount,
      transcribedAt: FieldValue.serverTimestamp(),
      updatedAt: FieldValue.serverTimestamp(),
    });
  } catch (err) {
    logger.error("Transcription failed", { uid, episodeId, err: String(err) });
    await ref.update({
      status: "error",
      error: userMessage(err),
      updatedAt: FieldValue.serverTimestamp(),
    });
  }
}

/** Fires when an episode's audio or video file lands in Storage. */
export const transcribeOnUpload = onObjectFinalized(
  {
    region: REGION,
    memory: "4GiB",
    cpu: 1,
    timeoutSeconds: 540,
    secrets: [elevenLabsApiKey],
    retry: false,
  },
  async (event) => {
    const name = event.data.name;
    const m = MEDIA_PATH_RE.exec(name);
    if (!m) return;
    const [, uid, episodeId] = m;
    await runTranscription(uid, episodeId);
  },
);

/**
 * Manual retry from the client, e.g. after an API error, or (with `language`) a change of the
 * episode's language. Runs synchronously.
 */
export const retranscribeEpisode = onCall(
  {
    region: REGION,
    memory: "4GiB",
    cpu: 1,
    timeoutSeconds: 540,
    secrets: [elevenLabsApiKey],
  },
  async (req) => {
    const uid = await assertAllowed(req);
    const episodeId = (req.data as { episodeId?: unknown })?.episodeId;
    if (typeof episodeId !== "string" || !episodeId) {
      throw new HttpsError("invalid-argument", "episodeId is required.");
    }
    const language = (req.data as { language?: unknown }).language;
    if (language !== undefined && (typeof language !== "string" || !/^[a-z]{2,3}$/.test(language))) {
      throw new HttpsError("invalid-argument", "language must be a language code.");
    }
    const ref = db.doc(`users/${uid}/episodes/${episodeId}`);
    const snap = await ref.get();
    if (!snap.exists) throw new HttpsError("not-found", "Episode not found.");
    const data = snap.data()!;
    if (typeof data.audioPath !== "string") {
      throw new HttpsError("failed-precondition", "Episode has no audio.");
    }
    if (data.status === "transcribing" && !claimIsStale(data.updatedAt)) {
      throw new HttpsError("failed-precondition", "Transcription already in progress.");
    }
    const batch = db.batch();
    batch.update(ref, { status: "uploaded", updatedAt: FieldValue.serverTimestamp() });
    if (language !== undefined) {
      const drills = await db.collection(`users/${uid}/drills`).where("episodeId", "==", episodeId).limit(1).get();
      if (!drills.empty) throw new HttpsError("failed-precondition", "Remove this episode's drills before changing its language.");
      // Everything made from the old transcript goes; the app rebuilds the phrases when the episode
      // is next opened. Folders belong to a language, so it leaves its folder too.
      batch.update(ref, { language, folderId: null, lastSegmentIndex: 0, "study.enabled": false });
      batch.delete(ref.collection("data").doc("segments"));
      batch.delete(ref.collection("data").doc("excerpts"));
    }
    await batch.commit();
    await runTranscription(uid, episodeId);
    const after = await ref.get();
    return { status: after.get("status"), error: after.get("error") ?? null };
  },
);
