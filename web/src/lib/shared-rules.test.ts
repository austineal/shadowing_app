/**
 * Rules the web app and the Cloud Functions each have a copy of, as they're built separately.
 * Compares the source, so this fails when one copy is changed without the other.
 */
import { expect, it } from "vitest";
import serverAdmin from "../../../functions/src/admin.ts?raw";
import serverClaude from "../../../functions/src/claude.ts?raw";
import serverStudy from "../../../functions/src/study.ts?raw";
import serverText from "../../../functions/src/text.ts?raw";
import webImport from "../pages/Import.tsx?raw";
import webPractice from "../pages/Practice.tsx?raw";
import webNotes from "./notes.ts?raw";
import webStudy from "./study.ts?raw";

/** The first match's captured text, without differences in spacing. */
function part(source: string, pattern: RegExp): string {
  const m = pattern.exec(source);
  if (!m) throw new Error(`Not found, so update this test: ${pattern}`);
  return m[1].replace(/\s+/g, " ").trim();
}

const body = (name: string) => new RegExp(`function ${name}\\([\\s\\S]*?\\): \\w+ \\{\\n([\\s\\S]*?)\\n\\}`);

it("normalises and hashes phrases the same way", () => {
  expect(part(serverStudy, body("normalizePhrase"))).toBe(part(webStudy, body("normalizePhrase")));
  // study.test.ts checks the web's key against values this line gave.
  expect(part(serverStudy, body("phraseKey"))).toBe(
    'return createHash("sha256").update(`${language}\\n${normalizePhrase(text)}`).digest("hex").slice(0, 32);',
  );
});

it("recognises known notes the same way", () => {
  const normalize = /const normalize = ([^\n]*)/;
  expect(part(serverClaude, normalize)).toBe(part(webNotes, normalize));
  expect(part(serverClaude, body("isKnownNote"))).toBe(part(webNotes, body("isKnownNote")));
});

it("gives up on a stuck transcription after the same time", () => {
  expect(part(serverAdmin, /const STALE_CLAIM_MS = ([^;]*)/)).toBe(part(webPractice, /const STALE_MS = ([^;]*)/));
});

it("offers text import for the languages that have a voice, up to the same length", () => {
  const voices = [...part(serverText, /const VOICES[^{]*\{([^}]*)\}/).matchAll(/(\w+):/g)].map((m) => m[1]);
  const offered = [...part(webImport, /const TTS_LANGUAGES[^=]*=([^;]*)/).matchAll(/"(\w+)"/g)].map((m) => m[1]);
  expect(offered.sort()).toEqual(voices.sort());
  expect(part(webImport, /const MAX_TEXT_CHARS = ([^;]*)/)).toBe(part(serverText, /const MAX_TEXT_CHARS = ([^;]*)/));
});
