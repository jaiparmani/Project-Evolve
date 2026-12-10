// src/habits/streak.ts
export interface StreakResult {
  currentStreak: number;
  bestStreak: number;
}

/**
 * Compute current and best streaks from a list of completion dates (ISO YYYY-MM-DD).
 * Uses UTC dates to avoid timezone issues.
 *
 * @param completions array of date strings (may be unsorted, contain duplicates)
 * @param todayISO ISO string for "today" (YYYY-MM-DD) – injected for testability
 * @returns {currentStreak, bestStreak}
 */
export function computeStreaks(
  completions: string[],
  todayISO: string
): StreakResult {
  // Normalise to a Set of numeric day values (ms since epoch / ms per day)
  const dayMs = 24 * 60 * 60 * 1000;
  const uniq = new Set<number>();

  for (const d of completions) {
    const [y, m, day] = d.split("-").map(Number);
    if (!y || !m || !day) continue;
    const utc = Date.UTC(y, m - 1, day);
    uniq.add(Math.floor(utc / dayMs));
  }

  const days = Array.from(uniq).sort((a, b) => a - b);
  if (days.length === 0) {
    return { currentStreak: 0, bestStreak: 0 };
  }

  // Best streak – longest consecutive run
  let best = 0;
  let run = 1;
  for (let i = 1; i < days.length; i++) {
    if (days[i] === days[i - 1] + 1) {
      run++;
    } else {
      if (run > best) best = run;
      run = 1;
    }
  }
  if (run > best) best = run;

  // Current streak – anchored at today or yesterday if today not yet completed
  const [ty, tm, td] = todayISO.split("-").map(Number);
  const todayNum = Math.floor(Date.UTC(ty, tm - 1, td) / dayMs);
  let anchor: number | null = null;
  if (uniq.has(todayNum)) {
    anchor = todayNum;
  } else if (uniq.has(todayNum - 1)) {
    anchor = todayNum - 1;
  }

  let current = 0;
  if (anchor !== null) {
    let n = anchor;
    while (uniq.has(n)) {
      current++;
      n--;
    }
  }

  return { currentStreak: current, bestStreak: best };
}
