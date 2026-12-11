/**
 * In‑memory Kanban board store.
 *
 * The board always consists of three columns: "To Do", "In Progress", and "Done".
 * Each column holds an array of cards. A card has an `id` (number) and `text` (string).
 *
 * The store is deliberately simple – it lives only for the lifetime of the server
 * process, which is sufficient for the unit‑tests that spin up a fresh server for
 * each test case.
 */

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

// Initialise the board with empty columns.
const board: Board = {
  columns: [
    { title: "To Do", cards: [] },
    { title: "In Progress", cards: [] },
    { title: "Done", cards: [] },
  ],
};

let nextId = 1;

/** Return the current board state. */
export async function getBoard(): Promise<Board> {
  // Return a shallow copy to avoid accidental external mutation.
  return {
    columns: board.columns.map((col) => ({
      title: col.title,
      cards: col.cards.map((c) => ({ id: c.id, text: c.text })),
    })),
  };
}

/** Add a new card to the "To Do" column and return the updated board. */
export async function addCard(text: string): Promise<Board> {
  const card: Card = { id: nextId++, text };
  // "To Do" is always the first column in our static layout.
  board.columns[0].cards.push(card);
  return getBoard();
}
