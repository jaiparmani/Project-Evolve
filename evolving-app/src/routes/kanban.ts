import { Router, Request, Response } from "express";

interface Card {
  id: number;
  text: string;
}

interface Column {
  title: string;
  cards: Card[];
}

interface Board {
  columns: Column[];
}

const router = Router();

// In‑memory board state
let board: Board = {
  columns: [
    { title: "To Do", cards: [] },
    { title: "In Progress", cards: [] },
    { title: "Done", cards: [] }
  ]
};
let nextId = 1;

/** GET /api/kanban – return the board */
router.get("/", (req: Request, res: Response) => {
  res.json(board);
});

/** POST /api/kanban – add a card to the "To Do" column */
router.post("/", (req: Request, res: Response) => {
  const { text } = req.body as { text?: string };
  if (!text || typeof text !== "string") {
    return res.status(400).json({ error: "Missing or invalid 'text'" });
  }
  const newCard: Card = { id: nextId++, text };
  board.columns[0].cards.push(newCard);
  res.status(201).json(board);
});

// Export router and a reset helper used by the server
export { router as kanbanRouter };
export function resetKanbanBoard(): void {
  board = {
    columns: [
      { title: "To Do", cards: [] },
      { title: "In Progress", cards: [] },
      { title: "Done", cards: [] }
    ]
  };
  nextId = 1;
}
