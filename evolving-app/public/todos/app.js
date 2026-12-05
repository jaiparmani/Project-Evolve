// Todo List client‑side logic using the server API

const API_TODOS = "/api/todos";
const API_KANBAN = "/api/kanban";

/** Fetch all todos from the server */
async function loadTodos() {
  const res = await fetch(API_TODOS);
  if (!res.ok) throw new Error("Failed to load todos");
  return await res.json();
}

/** Render the todo list */
async function renderTodos() {
  const listEl = document.getElementById("todo-list");
  listEl.innerHTML = "";
  try {
    const todos = await loadTodos();
    todos.forEach((todo) => {
      const li = document.createElement("li");
      li.setAttribute("role", "listitem");
      if (todo.completed) li.classList.add("completed");

      const span = document.createElement("span");
      span.textContent = todo.text;
      span.tabIndex = 0;
      span.addEventListener("click", () => toggleTodo(todo.id));
      span.addEventListener("keypress", (e) => {
        if (e.key === "Enter" || e.key === " ") toggleTodo(todo.id);
      });

      const delBtn = document.createElement("button");
      delBtn.textContent = "Delete";
      delBtn.setAttribute("aria-label", `Delete todo ${todo.text}`);
      delBtn.addEventListener("click", () => deleteTodo(todo.id));

      li.appendChild(span);
      li.appendChild(delBtn);
      listEl.appendChild(li);
    });
  } catch (err) {
    console.error(err);
    listEl.innerHTML = "<li>Error loading todos</li>";
  }
}

/** Add a new todo via POST */
async function addTodo(text) {
  const res = await fetch(API_TODOS, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text })
  });
  if (!res.ok) throw new Error("Failed to add todo");
  await renderTodos();
}

/** Delete a todo via DELETE */
async function deleteTodo(id) {
  const res = await fetch(`${API_TODOS}/${id}`, { method: "DELETE" });
  if (!res.ok && res.status !== 204) throw new Error("Failed to delete todo");
  await renderTodos();
}

/** Toggle completed state via PUT */
async function toggleTodo(id) {
  // Retrieve current state
  const getRes = await fetch(`${API_TODOS}/${id}`);
  if (!getRes.ok) throw new Error("Failed to fetch todo");
  const todo = await getRes.json();

  const res = await fetch(`${API_TODOS}/${id}`, {
    method: "PUT",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ completed: !todo.completed })
  });
  if (!res.ok) throw new Error("Failed to toggle todo");
  await renderTodos();
}

/** Kanban API helpers */
async function loadBoard() {
  const res = await fetch(API_KANBAN);
  if (!res.ok) throw new Error("Failed to load kanban board");
  return await res.json();
}

async function renderKanban() {
  const boardContainer = document.getElementById("kanban-board");
  boardContainer.innerHTML = "";
  try {
    const board = await loadBoard();
    board.columns.forEach((col) => {
      const colDiv = document.createElement("div");
      colDiv.style.border = "1px solid #ccc";
      colDiv.style.padding = "0.5rem";
      colDiv.style.minWidth = "200px";

      const title = document.createElement("h3");
      title.textContent = col.title;
      colDiv.appendChild(title);

      const list = document.createElement("ul");
      list.style.listStyle = "none";
      list.style.padding = "0";

      col.cards.forEach((card) => {
        const li = document.createElement("li");
        li.textContent = card.text;
        li.style.border = "1px solid #999";
        li.style.margin = "4px 0";
        li.style.padding = "2px 4px";
        list.appendChild(li);
      });

      colDiv.appendChild(list);
      boardContainer.appendChild(colDiv);
    });
  } catch (e) {
    console.error(e);
    boardContainer.innerHTML = "<p>Error loading board</p>";
  }
}

async function addKanbanCard(text) {
  const res = await fetch(API_KANBAN, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ text })
  });
  if (!res.ok) throw new Error("Failed to add kanban card");
  await renderKanban();
}

/** Form handling */
const todoForm = document.getElementById("todo-form");
if (todoForm) {
  todoForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("todo-input");
    const text = input.value.trim();
    if (text) {
      await addTodo(text);
      input.value = "";
    }
  });
}

const kanbanForm = document.getElementById("kanban-form");
if (kanbanForm) {
  kanbanForm.addEventListener("submit", async (e) => {
    e.preventDefault();
    const input = document.getElementById("kanban-input");
    const text = input.value.trim();
    if (text) {
      await addKanbanCard(text);
      input.value = "";
    }
  });
}

// Initial render for both Todo and Kanban
renderTodos();
renderKanban();