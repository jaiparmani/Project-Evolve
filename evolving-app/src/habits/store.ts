import { readFileSync, writeFileSync, existsSync } from "fs";
import { resolve, dirname } from "path";
import { fileURLToPath } from "url";

export interface Habit {
  id: string;
  name: string;
  color: string;
  createdAt: string; // ISO string
  completions: string[]; // YYYY-MM-DD strings sorted asc
}

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
const DATA_PATH = resolve(__dirname, "../../data/habits.json");

// Ensure the data file exists
if (!existsSync(DATA_PATH)) {
  writeFileSync(DATA_PATH, "[]", "utf-8");
}

function load(): Habit[] {
  try {
    const raw = readFileSync(DATA_PATH, "utf-8");
    const arr = JSON.parse(raw) as Habit[];
    // Normalise completions: unique and sorted
    arr.forEach(h => {
      const set = new Set(h.completions);
      h.completions = Array.from(set).sort();
    });
    return arr;
  } catch {
    return [];
  }
}

function save(habits: Habit[]): void {
  writeFileSync(DATA_PATH, JSON.stringify(habits, null, 2), "utf-8");
}

export function getAll(): Habit[] {
  return load();
}

export function addHabit(name: string, color: string): Habit {
  const habits = load();
  const habit: Habit = {
    id: crypto.randomUUID(),
    name,
    color,
    createdAt: new Date().toISOString(),
    completions: []
  };
  habits.push(habit);
  save(habits);
  return habit;
}

export function deleteHabit(id: string): boolean {
  const habits = load();
  const idx = habits.findIndex(h => h.id === id);
  if (idx === -1) return false;
  habits.splice(idx, 1);
  save(habits);
  return true;
}

export function toggleCompletion(id: string, date: string): Habit | null {
  const habits = load();
  const habit = habits.find(h => h.id === id);
  if (!habit) return null;
  const pos = habit.completions.indexOf(date);
  if (pos === -1) {
    habit.completions.push(date);
  } else {
    habit.completions.splice(pos, 1);
  }
  habit.completions.sort();
  save(habits);
  return habit;
}
