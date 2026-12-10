import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const dataFile = path.resolve(__dirname, "../../data/habits.json");

interface Habit {
  id: string;
  name: string;
  color: string;
  completions: string[];
}

function readHabits(): Habit[] {
  try {
    const raw = fs.readFileSync(dataFile, "utf-8");
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function writeHabits(habits: Habit[]): void {
  const dir = path.dirname(dataFile);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(dataFile, JSON.stringify(habits, null, 2));
}

export function addHabit(name: string, color: string): Habit {
  const habits = readHabits();
  const id = Math.random().toString(36).slice(2);
  const habit: Habit = { id, name, color, completions: [] };
  habits.push(habit);
  writeHabits(habits);
  return habit;
}

export function getAll(): Habit[] {
  return readHabits();
}

export function deleteHabit(id: string): boolean {
  const habits = readHabits();
  const filtered = habits.filter((h) => h.id !== id);
  if (filtered.length === habits.length) return false;
  writeHabits(filtered);
  return true;
}

export function toggleCompletion(id: string, date: string): Habit | undefined {
  const habits = readHabits();
  const habit = habits.find((h) => h.id === id);
  if (!habit) return undefined;
  if (habit.completions.includes(date)) {
    habit.completions = habit.completions.filter((d) => d !== date);
  } else {
    habit.completions.push(date);
  }
  writeHabits(habits);
  return habit;
}
