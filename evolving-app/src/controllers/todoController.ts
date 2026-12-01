import { Request, Response } from "express";

/**
 * Simple in‑memory Todo model. In a real app this would be backed by a database.
 */
type Todo = {
  id: number;
  title: string;
  completed: boolean;
};

let todos: Todo[] = [
  { id: 1, title: "Sample Todo", completed: false }
];

/** Get all todos */
export const getTodos = (req: Request, res: Response) => {
  res.json(todos);
};

/** Get a single todo by id */
export const getTodo = (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const todo = todos.find(t => t.id === id);
  if (!todo) {
    return res.status(404).json({ error: "Todo not found" });
  }
  res.json(todo);
};

/** Create a new todo */
export const createTodo = (req: Request, res: Response) => {
  const { title } = req.body;
  if (!title) {
    return res.status(400).json({ error: "Title is required" });
  }
  const newTodo: Todo = {
    id: todos.length ? Math.max(...todos.map(t => t.id)) + 1 : 1,
    title,
    completed: false,
  };
  todos.push(newTodo);
  res.status(201).json(newTodo);
};

/** Update an existing todo */
export const updateTodo = (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const { title, completed } = req.body;
  const todo = todos.find(t => t.id === id);
  if (!todo) {
    return res.status(404).json({ error: "Todo not found" });
  }
  if (title !== undefined) todo.title = title;
  if (completed !== undefined) todo.completed = completed;
  res.json(todo);
};

/** Delete a todo */
export const deleteTodo = (req: Request, res: Response) => {
  const id = Number(req.params.id);
  const index = todos.findIndex(t => t.id === id);
  if (index === -1) {
    return res.status(404).json({ error: "Todo not found" });
  }
  const [deleted] = todos.splice(index, 1);
  res.json(deleted);
};
