import { promises as fs } from "fs";
import path from "path";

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

// Path to the JSON file that holds the board data
const dataFilePath = path.join(process.cwd(), "data", "kanban.json");

// Default empty board structure
const defaultBoard: Board = {
  columns: [
    { title: "To Do", cards: [] },
    { title: "In Progress", cards: [] },
    { title: "Done", cards: [] },
  ],
};

let nextId = 1;

/** Ensure the data directory and file exist, creating them with an empty board if necessary */
async function ensureDataFile(): Promise<void> {
  const dir = path.dirname(dataFilePath);
  await fs.mkdir(dir, { recursive: true });
  try {
    await fs.access(dataFilePath);
  } catch {
    // File does not exist – create it with the default board
    await fs.writeFile(dataFilePath, JSON.stringify(defaultBoard, null, 2), "utf-8");
  }
}

/** Load the board from disk */
async function loadBoard(): Promise<Board> {
  await ensureDataFile();
  const raw = await fs.readFile(dataFilePath, "utf-8");
  const board: Board = JSON.parse(raw);
  // Compute nextId based on the highest existing id (numeric string)
  const maxId = board.columns
    .flatMap((c) => c.cards)
    .reduce((max, card) => {
      const num = parseInt(card.id, 10);
      return isNaN(num) ? max : Math.max(max, num);
    }, 0);
  nextId = maxId + 1;
  return board;
}

/** Persist the board to disk */
async function saveBoard(board: Board): Promise<void> {
  await fs.writeFile(dataFilePath, JSON.stringify(board, null, 2), "utf-8");
}

/** Return a deep‑cloned copy of the board so callers cannot mutate the internal state */
export async function getBoard(): Promise<Board> {
  const board = await loadBoard();
  // Deep clone to avoid external mutation of the in‑memory representation
  return JSON.parse(JSON.stringify(board));
}

/** Add a new card to the "To Do" column and persist the change */
export async function addCard(text: string): Promise<Board> {
  const board = await loadBoard();
  const card: Card = { id: String(nextId++), text };
  // Ensure the To Do column exists (index 0)
  if (!board.columns[0]) {
    board.columns.unshift({ title: "To Do", cards: [] });
  }
  board.columns[0].cards.push(card);
  await saveBoard(board);
  // Return a fresh deep clone
  return JSON.parse(JSON.stringify(board));
}
