// Simple in‑memory store for the Kanban board
// The store is intentionally minimal for the test suite – it always starts
// with three empty columns and holds cards only for the lifetime of the
// server process.

export interface Card {
  id: string;
  text: string;
}

export interface Column {
  title: string;
  cards: Card[];
}

export interface Board {
  columns: Column[];
}

// Initialise the board with the required three columns.
const board: Board = {
  columns: [
    { title: "To Do", cards: [] },
    { title: "In Progress", cards: [] },
    { title: "Done", cards: [] },
  ],
};

/** Retrieve the current board. The same object is returned each call so
 * modifications (e.g., adding a card) persist for the lifetime of the
 * server instance.
 */
export async function getBoard(): Promise<Board> {
  return board;
}
