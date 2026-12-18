// Kanban client‑side logic using the server API

const API_KANBAN = "api/kanban";

/** Fetch the board from the server */
async function loadBoard() {
  const res = await fetch(API_KANBAN);
  if (!res.ok) throw new Error("Failed to load kanban board");
  return await res.json();
}

/** Render the kanban board */
async function renderKanban() {
  const boardContainer = document.getElementById("kanban-board");
  boardContainer.innerHTML = "";
  try {
    const board = await loadBoard();
    board.columns.forEach(col => {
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

      col.cards.forEach(card => {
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

/** Add a new card to the To Do column */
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
const kanbanForm = document.getElementById("kanban-form");
if (kanbanForm) {
  kanbanForm.addEventListener("submit", async e => {
    e.preventDefault();
    const input = document.getElementById("kanban-input");
    const text = input.value.trim();
    if (text) {
      await addKanbanCard(text);
      input.value = "";
    }
  });
}

// Initial render
renderKanban();
