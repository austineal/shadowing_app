import { describe, expect, it } from "vitest";
import { check, formatStats, hint, splitSentences, toBlanks, typeInto, wordScore, writingStats } from "./blanks";

const words = (s: string, lang: string) => toBlanks(s, lang).map((b) => b.word);

describe("blanks", () => {
  it("splits sentences and words, giving the punctuation", () => {
    expect(splitSentences("Il pleut. Tu viens ?\n\nOui !", "fr")).toEqual(["Il pleut.", "Tu viens ?", "Oui !"]);
    expect(splitSentences("« Quelle vue ! » dit-elle.", "fr")).toEqual(["« Quelle vue ! »", "dit-elle."]);
    expect(words("« Bonjour ! » dit-il — l’été…", "fr")).toEqual(["Bonjour", "dit-il", "l’été"]);
    expect(words("私は学生です。", "ja").join("")).toBe("私は学生です");
    for (const [s, l] of [["« Bonjour ! » dit-il — l’été…", "fr"], ["「はい」と言った。", "ja"]]) {
      expect(toBlanks(s, l).map((b) => b.before + b.word + b.after).join("")).toBe(s);
    }
  });

  it("marks what's typed so far", () => {
    expect(check("", "maison", true)).toBe("empty");
    expect(check("mai", "maison", true)).toBe("going");
    expect(check("mai", "maison", false)).toBe("wrong");
    expect(check("Maison,", "maison", false)).toBe("match");
    expect(check("l'été", "l’été", false)).toBe("match");
    expect(check("ete", "été", false)).toBe("near");
    expect(check("et", "été", true)).toBe("near");
    expect(check("maisn", "maison", false)).toBe("near");
    expect(check("maqs", "maison", true)).toBe("near");
    expect(check("voi", "maison", true)).toBe("wrong");
    expect(check("la", "le", false)).toBe("wrong");
    expect(check("maisons", "maison", true)).toBe("near");
  });

  it("flows typing into the next blanks without overwriting", () => {
    const b = toBlanks("Il pleut beaucoup.", "fr");
    expect(typeInto([], 0, "Il ", b, "fr")).toEqual({ answers: ["Il", "", ""], at: 1 });
    expect(typeInto([], 0, "Il pleut beaucoup.", b, "fr")).toEqual({ answers: ["Il", "pleut", "beaucoup."], at: 2 });
    expect(typeInto(["Il", "pleut"], 0, "I l", b, "fr")).toEqual({ answers: ["Il", "pleut", ""], at: 0 });
    expect(typeInto(["Il"], 1, " ", b, "fr")).toEqual({ answers: ["Il", "", ""], at: 1 });
    const ja = toBlanks("私は学生です。", "ja");
    const all = typeInto([], 0, "私は学生です。", ja, "ja");
    expect(all.answers.every((a, i) => check(a, ja[i].word, false) === "match")).toBe(true);
  });

  it("scores words, less for each hint", () => {
    const scores = [0, 1, 2, 6, 9].map((h) => wordScore("maison", "maison", h));
    expect(scores[0]).toBe(1);
    expect(scores[1]).toBeCloseTo(5 / 6);
    expect(scores[2]).toBeCloseTo(4 / 6);
    expect(scores.slice(3)).toEqual([0, 0]);
    expect(wordScore("ete", "été", 0)).toBe(0.5);
    expect(wordScore("voiture", "maison", 0)).toBe(0);
  });

  it("adds up progress and score", () => {
    const blanks = toBlanks("Il pleut beaucoup.", "fr");
    const rest = { blanks: toBlanks("Tu viens ?", "fr") };
    const of = (s: object) => formatStats(writingStats([{ blanks, ...s }, rest]));
    expect(of({})).toBe("0 of 5 words");
    expect(of({ answers: ["Il", "", ""] })).toBe("1 of 5 words · Score 100%");
    expect(of({ answers: ["Il", "neige", ""] })).toBe("2 of 5 words · Score 50%");
    expect(of({ answers: ["Il", "pl", ""], active: 1 })).toBe("1 of 5 words · Score 100%");
    expect(of({ answers: ["Il", "pleut", ""], hints: [0, 1], active: 1 })).toBe("2 of 5 words · Score 90%");
  });

  it("hints one letter at a time", () => {
    expect(hint("", "été")).toBe("é");
    expect(hint("ét", "été")).toBe("été");
    expect(hint("mqi", "maison")).toBe("ma");
    expect(hint("l", "l’eau")).toBe("l’");
    expect(hint("l’", "l’eau")).toBe("l’e");
  });
});
