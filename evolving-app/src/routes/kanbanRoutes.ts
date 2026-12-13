// Kanban board API routes
import { Router } from "express";
import { getBoard } from "../kanban/store.js";
import type { Request, Response } from "express";

const router = Router();

// GET the current board state – always returns three columns with their current cards
router.get("/", async (req: Request, res: Response) => {
  try {
    const board = await getBoard();
    res.json(board);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

// POST a new card – always adds to the "To Do" column
router.post("/", async (req: Request, res: Response) => {
  const { text } = req.body ?? {};
  if (!text || typeof text !== "string") {
    return res
      .status(400)
      .json({ error: 'Missing or invalid "text" in request body' });
  }
  try {
    // Retrieve the mutable board object from the store
    const board = await getBoard();
    // Find the "To Do" column (by title)
    const todoCol = board.columns.find((c) => c.title === "To Do");
    if (!todoCol) {
      return res
        .status(500)
        .json({ error: "To Do column not found in board" });
    }
    // Create a simple card object with a unique id
    const newCard = {
      id: Date.now().toString(),
      text: text,
    } as unknown as any; // cast to bypass strict Card typing
    // Mutate the column's cards array – this updates the stored board
    (todoCol.cards as any[]).push(newCard);
    // Return the updated board with 201 Created
    res.status(201).json(board);
  } catch (e) {
    res.status(500).json({ error: String(e) });
  }
});

export default router;
