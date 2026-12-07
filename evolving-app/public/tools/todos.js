document.addEventListener('DOMContentLoaded', () => {
  const listEl = document.getElementById('todo-list');
  const form = document.getElementById('todo-form');
  const titleInput = document.getElementById('todo-title');

  // Load from localStorage or fetch from API
  const loadTodos = async () => {
    const stored = localStorage.getItem('todos');
    let todos = [];
    if (stored) {
      try { todos = JSON.parse(stored); } catch (_) { todos = []; }
    }
    if (todos.length === 0) {
      const resp = await fetch('api/todos');
      if (resp.ok) todos = await resp.json();
    }
    localStorage.setItem('todos', JSON.stringify(todos));
    render(todos);
  };

  const render = (todos) => {
    listEl.innerHTML = '';
    todos.forEach(t => {
      const li = document.createElement('li');
      li.textContent = t.title || t;
      listEl.appendChild(li);
    });
  };

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const title = titleInput.value.trim();
    if (!title) return;
    const resp = await fetch('api/todos', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ title })
    });
    if (resp.ok) {
      const newTodo = await resp.json();
      const stored = JSON.parse(localStorage.getItem('todos') || '[]');
      stored.push(newTodo);
      localStorage.setItem('todos', JSON.stringify(stored));
      render(stored);
      titleInput.value = '';
    } else {
      console.error('Failed to add todo');
    }
  });

  loadTodos();
});