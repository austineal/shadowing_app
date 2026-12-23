import { beforeEach, expect, test, vi } from "vitest";
import { episodeSettings, loadDefaultSettings, saveChangedDefaults } from "./settings";

beforeEach(() => {
  const store = new Map<string, string>();
  vi.stubGlobal("localStorage", {
    getItem: (k: string) => store.get(k) ?? null,
    setItem: (k: string, v: string) => void store.set(k, v),
  });
});

test("changing one setting in an episode leaves its other settings out of the defaults", () => {
  const defaults = loadDefaultSettings();
  const before = episodeSettings({ rate: 0.6, repeats: 10 });
  saveChangedDefaults(before, { ...before, gapFactor: 2.5 });
  expect(loadDefaultSettings()).toEqual({ ...defaults, gapFactor: 2.5 });
});
