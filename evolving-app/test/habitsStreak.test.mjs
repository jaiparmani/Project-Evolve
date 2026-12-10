import { test, describe } from "node:test";
import assert from "node:assert/strict";
import { computeStreaks } from "../dist/habits/streak.js";

function iso(offsetDays) {
  const d = new Date(Date.now() + offsetDays * 86400000);
  return d.toISOString().slice(0, 10);
}

describe("computeStreaks", () => {
  test("consecutive three days including today", () => {
    const today = iso(0);
    const yesterday = iso(-1);
    const dayBefore = iso(-2);
    const { currentStreak, bestStreak } = computeStreaks(
      [today, yesterday, dayBefore],
      today
    );
    assert.equal(currentStreak, 3);
    assert.equal(bestStreak, 3);
  });

  test("yesterday only – streak alive", () => {
    const today = iso(0);
    const yesterday = iso(-1);
    const { currentStreak, bestStreak } = computeStreaks([yesterday], today);
    assert.equal(currentStreak, 1);
    assert.equal(bestStreak, 1);
  });

  test("gap breaks current streak but best persists", () => {
    const today = iso(0);
    const threeDaysAgo = iso(-3);
    const { currentStreak, bestStreak } = computeStreaks([threeDaysAgo], today);
    assert.equal(currentStreak, 0);
    assert.equal(bestStreak, 1);
  });

  test("duplicates and unsorted input are handled", () => {
    const today = iso(0);
    const yesterday = iso(-1);
    const dayBefore = iso(-2);
    const { currentStreak, bestStreak } = computeStreaks(
      [yesterday, today, dayBefore, today, dayBefore],
      today
    );
    assert.equal(currentStreak, 3);
    assert.equal(bestStreak, 3);
  });

  test("empty completions", () => {
    const today = iso(0);
    const { currentStreak, bestStreak } = computeStreaks([], today);
    assert.equal(currentStreak, 0);
    assert.equal(bestStreak, 0);
  });

  test("leap day crossing", () => {
    // 2024 is a leap year. Feb 28, Feb 29, Mar 1
    const completions = ["2024-02-28", "2024-02-29", "2024-03-01"];
    const today = "2024-03-01";
    const { currentStreak, bestStreak } = computeStreaks(completions, today);
    assert.equal(currentStreak, 3);
    assert.equal(bestStreak, 3);
  });
});
