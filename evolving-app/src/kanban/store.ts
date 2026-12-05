import { promises as fs } from "fs";
import { join } from "path";

export interface Card {
  id: number;
  text: string;
}

export interface Column {
  id: string;
  title: string;
  cards: Card[];
}

export interface KanbanBoard {
  columns: Column[];
}

// Data file will be created under a "data" folder at the project root.
const DATA_FILE = join(process.cwd(), "data", "kanban.json");

async function ensureFile() {
  try {
    await fs.access(DATA_FILE);
  } catch {
    const initial: KanbanBoard = {
      columns: [
        { id: "todo", title: "To Do", cards: [] },
        { id: "inprogress", title: "In Progress", cards: [] },
        { id: "done", title: "Done", cards: [] }
      ]
    };
    await fs.mkdir(join(process.cwd(), "data"), { recursive: true });
    await fs.writeFile(DATA_FILE, JSON.stringify(initial, null, 2));
  }
}

/** Retrieve the current board state */
export async function getBoard(): Promise<KanbanBoard> {
  await ensureFile();
  const raw = await fs.readFile(DATA_FILE, "utf-8");
  return JSON.parse(raw) as KanbanBoard;
}

/** Add a new card to the "To Do" column and persist the board */
export async function addCard(text: string): Promise<KanbanBoard> {
  const board = await getBoard();
  const todoColumn = board.columns.find(c => c.id === "todo");
  if (!todoColumn) throw new Error("Todo column not found");

  const newId = (todoColumn.cards.reduce((max, c) => Math.max(max, c.id), 0) + 1) || 1;
  todoColumn.cards.push({ id: newId, text });

  await fs.writeFile(DATA_FILE, JSON.stringify(board, null, 2));
  return board;
}
