/**
 * Loading and planning a schedule's next drill session: its excerpts, their episodes' phrases and
 * English, the plan for the time available, and the English the plan needs spoken. Used by the
 * session page and by the background preparation of English clips.
 */
import { ensureAudioUrl, getEpisodeOnce, getSegmentsOnce } from "../episodes";
import { isSaved, savedAudioUrls } from "../offline";
import { loadDefaultSettings } from "../settings";
import { normalizePhrase } from "../study";
import { DEFAULT_ENGLISH_VOICE } from "../tts/client";
import type { Drill, DrillPrefs, DrillSchedule } from "../../types";
import { sessionDays } from "./forecast";
import { DEFAULT_SCHEDULE } from "./labels";
import { phrasesIn } from "./passages";
import { drillScheduleKey, scheduleLanguage } from "./schedules";
import { CARD_BATCH, frontier, planSession, type PlanDrill, type SessionPlan } from "./plan";
import { sessionEnglish, type Block } from "./session";
import { DAY_MS, isDue } from "./srs";
import { canCue, drillOptions, type DrillOptions, type SessionPhrase } from "./steps";
import { getDrillPrefs, getDrills, getRecentSessions, loadTranslations } from "./store";

export interface Prepared {
  /** The schedule's key, and the language it drills. */
  key: string;
  language: string;
  schedule: DrillSchedule;
  opts: DrillOptions;
  plan: SessionPlan;
  drills: Drill[];
  /** The voice that reads the English. */
  voice: string;
  /** Audio URL of each episode the plan plays from (empty when not asked for). */
  sources: Record<string, string>;
  /** English the plan needs spoken: its cues and announcements. */
  english: string[];
  /** Phrases in the plan with no translation yet; they can only be heard and repeated. */
  untranslated: number;
  /** The earliest upcoming review, to mention when there's nothing to do now. */
  nextDue?: number;
  /** Excerpts left out while offline because their episode isn't saved on this device. */
  notSaved: number;
}

/** The voice for drills: the one chosen for them, else the practice player's default. */
export function drillVoice(prefs: DrillPrefs | undefined): string {
  return prefs?.voice ?? loadDefaultSettings().englishVoice ?? DEFAULT_ENGLISH_VOICE;
}

/** How a language's drills play: its learning style and answer time, with the player's pauses and padding. */
export function scheduleOptions(schedule: DrillSchedule): DrillOptions {
  return drillOptions(schedule.plays, loadDefaultSettings(), schedule.answerTime ?? 0);
}

interface PrepareOptions {
  /** Also resolve the episodes' audio URLs (default true). */
  withAudio?: boolean;
  /** Start new passages even if their reviews won't fit in the coming week (see planSession). */
  learnAnyway?: boolean;
  /** Use this plan, from an interrupted session, instead of making one. */
  plan?: SessionPlan;
}

/** The phrases a block drills: a learning block may cover only part of its passage. */
function blockPhrases(b: Block): SessionPhrase[] {
  if (b.kind === "review" || b.wrapUp) return b.phrases;
  return b.phrases.slice(Math.max(0, b.from - 1), b.to);
}

/** Loads and plans the session of the schedule with this key (a language code for its main one) as it would run at `now`. */
export async function prepareSession(uid: string, key: string, now: number, options: PrepareOptions = {}): Promise<Prepared> {
  const { withAudio = true, learnAnyway = false } = options;
  const prefs = await getDrillPrefs(uid);
  const language = scheduleLanguage(key, prefs.schedules[key]);
  const [all, recent] = await Promise.all([getDrills(uid, language), getRecentSessions(uid, now - 8 * DAY_MS).catch(() => [])]);
  const drills = all.filter((d) => drillScheduleKey(d, prefs) === key);
  const schedule = prefs.schedules[key] ?? DEFAULT_SCHEDULE;
  const opts = scheduleOptions(schedule);
  // Offline, only excerpts whose episode is saved on this device can play.
  const saved = typeof navigator !== "undefined" && !navigator.onLine ? await savedAudioUrls() : undefined;
  const loaded = (
    await Promise.all(
      drills.map(async (drill) => {
        // Offline, an episode never opened on this device has no documents to read.
        const [episode, segDoc] = await Promise.all([getEpisodeOnce(uid, drill.episodeId), getSegmentsOnce(uid, drill.episodeId)]).catch(
          () => [null, null],
        );
        if (saved && !isSaved(saved, episode?.audioUrl)) return undefined;
        return episode && segDoc ? { drill, episode, segments: segDoc.segments } : undefined;
      }),
    )
  ).filter((x) => x !== undefined);

  // English for the passages this session could use: every due one and the next few to learn.
  // A deck brings its own, so it only needs Claude's for cards that came without.
  const texts: string[] = [];
  for (const { drill, segments } of loaded) {
    const f = frontier(drill);
    const ahead = drill.kind === "cards" ? CARD_BATCH * 6 : 3;
    drill.passages.forEach((p, i) => {
      if (isDue(p, now) || (f >= 0 && i >= f && i < f + ahead)) texts.push(...phrasesIn(segments, p.start, p.end).map((s) => s.text));
    });
  }
  const english = await loadTranslations(uid, language, texts);
  const planDrills: PlanDrill[] = loaded.map(({ drill, segments }) => ({
    drill,
    phrases: segments.map((s) => ({
      start: s.start,
      end: s.end,
      text: s.text,
      english: s.english ?? english.get(normalizePhrase(s.text)),
      ...(s.enStart !== undefined && s.enEnd !== undefined ? { englishAt: { start: s.enStart, end: s.enEnd } } : {}),
    })),
  }));
  // The schedule's sessions after this one, which a new passage's reviews have to fit in.
  const counted = recent.filter((l) => drillScheduleKey(l, prefs) === key && l.progress > 0);
  const later = learnAnyway ? undefined : sessionDays(schedule, [...counted, { startedAt: now, endedAt: now }], now, 9);
  const plan = options.plan ?? planSession({
    now,
    budgetSec: schedule.minutes * 60,
    newMaterial: schedule.newMaterial,
    opts,
    drills: planDrills,
    upcoming: later,
  });

  const sources: Record<string, string> = {};
  if (withAudio) {
    for (const { episode } of loaded) {
      if (plan.blocks.some((b) => b.episodeId === episode.id)) sources[episode.id] = await ensureAudioUrl(uid, episode);
    }
  }
  const untranslated = plan.blocks.reduce((n, b) => n + blockPhrases(b).filter((p) => !canCue(p)).length, 0);
  const upcoming = loaded.flatMap(({ drill }) => drill.passages.flatMap((p) => (p.level !== undefined && p.due ? [p.due] : [])));
  return {
    key,
    language,
    schedule,
    opts,
    plan,
    drills: loaded.map((l) => l.drill),
    voice: drillVoice(prefs),
    sources,
    english: sessionEnglish(plan.blocks, opts),
    untranslated,
    nextDue: upcoming.length ? Math.min(...upcoming) : undefined,
    notSaved: saved ? drills.length - loaded.length : 0,
  };
}
