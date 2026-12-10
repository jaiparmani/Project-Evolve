import { Router, Request, Response } from "express";
import { addHabit, getAll, deleteHabit, toggleCompletion } from "../habits/store.js";
import { computeStreaks } from "../habits/streak.js";

const router = Router();

function augmentHabit(habit: any) {
  const today = new Date().toISOString().slice(0, 10);
  const { currentStreak, bestStreak } = computeStreaks(habit.completions ?? [], today);
  return { ...habit, currentStreak, bestStreak };
}

// GET /api/habits – list all habits
router.get("/", (req: Request, res: Response) => {
  const habits = getAll().map(augmentHabit);
  res.json(habits);
});

// POST /api/habits – create a new habit
router.post("/", (req: Request, res: Response) => {
  const { name, color } = req.body as { name?: string; color?: string };
  if (typeof name !== "string") {
    return res.status(400).json({ error: "Name required" });
  }
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 80) {
    return res.status(400).json({ error: "Invalid name" });
  }
  const habitColor = typeof color === "string" && color.trim()
    ? color.trim()
    : "#" + Math.floor(Math.random() * 0xffffff).toString(16).padStart(6, "0");
  const habit = addHabit(trimmed, habitColor);
  res.status(201).json(augmentHabit(habit));
});

// DELETE /api/habits/:id – delete a habit
router.delete("/:id", (req: Request, res: Response) => {
  const id = String(req.params.id);
  if (!deleteHabit(id)) {
    return res.status(404).json({ error: "Habit not found" });
  }
  res.status(204).send();
});

// POST /api/habits/:id/toggle – toggle today's (or supplied) completion
router.post("/:id/toggle", (req: Request, res: Response) => {
  const id = String(req.params.id);
  const { date } = req.body as { date?: string };
  const today = new Date().toISOString().slice(0, 10);
  const target = typeof date === "string" && date.trim() ? date.trim() : today;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(target)) {
    return res.status(400).json({ error: "Invalid date format" });
  }
  // Strict calendar-date validation (rejects e.g. 2023-13-01 or 2023-02-30)
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(target);
  if (!parts) {
    return res.status(400).json({ error: "Invalid date" });
  }
  const year = Number(parts[1]);
  const month = Number(parts[2]);
  const day = Number(parts[3]);
  if (month < 1 || month > 12 || day < 1) {
    return res.status(400).json({ error: "Invalid date" });
  }
  const daysInMonth = new Date(year, month, 0).getDate();
  if (day > daysInMonth) {
    return res.status(400).json({ error: "Invalid date" });
  }
  const habit = toggleCompletion(id, target);
  if (!habit) {
    return res.status(404).json({ error: "Habit not found" });
  }
  res.json(augmentHabit(habit));
});

export default router;
