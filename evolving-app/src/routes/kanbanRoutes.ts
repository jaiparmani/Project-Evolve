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

// Helper to create a fresh board. This is used only when the board does not yet exist.
function createFreshBoard(): Board {
  return {
    columns: [
      { title: "To Do", cards: [] },
      { title: "In Progress", cards: [] },
      { title: "Done", cards: [] },
    ],
  };
}

// Ensure a single board instance lives in app.locals for the lifetime of the server.
router.use((req: Request, res: Response, next) => {
  if (!req.app.locals.board) {
    req.app.locals.board = createFreshBoard();
    req.app.locals.nextId = 1;
  }
  next();
});

router.get("/", (req: Request, res: Response) => {
  const board: Board = req.app.locals.board;
  res.json(board);
});

router.post("/", (req: Request, res: Response) => {
  const { text } = req.body ?? {};
  if (!text) {
    return res
      .status(400)
      .json({ error: "Missing \"text\" in request body" });
  }

  const board: Board = req.app.locals.board;
  const todoColumn = board.columns.find((c) => c.title === "To Do");
  if (!todoColumn) {
    return res.status(500).json({ error: "To Do column not found" });
  }

  const newCard: Card = { id: req.app.locals.nextId++, text };
  todoColumn.cards.push(newCard);

  res.status(201).json(board);
});

export default router;
