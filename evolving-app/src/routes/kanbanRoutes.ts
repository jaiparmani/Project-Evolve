import { Router } from "express";
import { getBoard, addCard } from "../kanban/store.js";

const router = Router();

router.get("/", async (_req, res) => {
  try {
    const board = await getBoard();
    res.json(board);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

router.post("/", async (req, res) => {
  const { text } = req.body ?? {};
  if (!text || typeof text !== "string") {
    return res.status(400).json({ error: 'Missing "text" in request body' });
  }
  try {
    const board = await addCard(text);
    res.status(201).json(board);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

export default router;
