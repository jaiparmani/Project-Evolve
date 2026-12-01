import { Router } from "express";
import {
  getTodos,
  getTodo,
  createTodo,
  updateTodo,
  deleteTodo,
} from "../controllers/todoController";

const router = Router();

// List all todos
router.get("/", getTodos);

// Get a specific todo
router.get("/:id", getTodo);

// Create a new todo
router.post("/", createTodo);

// Update an existing todo
router.put("/:id", updateTodo);

// Delete a todo
router.delete("/:id", deleteTodo);

export default router;
