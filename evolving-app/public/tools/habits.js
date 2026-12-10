document.addEventListener('DOMContentLoaded', () => {
  const form = document.getElementById('habit-form');
  const list = document.getElementById('habit-list');
  const status = document.getElementById('status');

  const today = new Date().toISOString().slice(0, 10);

  function showStatus(msg, isError) {
    status.textContent = msg;
    status.style.color = isError ? 'red' : 'green';
  }

  async function loadHabits() {
    const res = await fetch('api/habits');
    if (!res.ok) return;
    const habits = await res.json();
    renderList(habits);
  }

  function formatDayCount(n) {
    return `${n}d`;
  }

  function renderList(habits) {
    list.innerHTML = '';
    habits.forEach(h => {
      const li = document.createElement('li');

      const colorBox = document.createElement('span');
      colorBox.style.display = 'inline-block';
      colorBox.style.width = '12px';
      colorBox.style.height = '12px';
      colorBox.style.backgroundColor = h.color;
      colorBox.style.marginRight = '8px';
      li.appendChild(colorBox);

      const nameSpan = document.createElement('span');
      nameSpan.textContent = h.name;
      li.appendChild(nameSpan);

      // Streak badges
      const currentBadge = document.createElement('span');
      currentBadge.className = 'streak-badge';
      currentBadge.textContent = `Current: ${formatDayCount(h.currentStreak)}`;
      currentBadge.setAttribute('aria-label', `Current streak: ${h.currentStreak} day${h.currentStreak === 1 ? '' : 's'}`);
      li.appendChild(currentBadge);

      const bestBadge = document.createElement('span');
      bestBadge.className = 'streak-badge';
      bestBadge.textContent = `Best: ${formatDayCount(h.bestStreak)}`;
      bestBadge.setAttribute('aria-label', `Best streak: ${h.bestStreak} day${h.bestStreak === 1 ? '' : 's'}`);
      li.appendChild(bestBadge);

      const toggleBtn = document.createElement('button');
      const completed = h.completions.includes(today);
      toggleBtn.setAttribute('aria-pressed', String(completed));
      toggleBtn.textContent = completed ? '✓ Done' : 'Mark Done';
      toggleBtn.addEventListener('click', async () => {
        const res = await fetch(`api/habits/${h.id}/toggle`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ date: today })
        });
        if (res.ok) {
          loadHabits();
        } else {
          const err = await res.json();
          showStatus(err.error || 'Error', true);
        }
      });
      li.appendChild(toggleBtn);

      const delBtn = document.createElement('button');
      delBtn.textContent = 'Delete';
      delBtn.addEventListener('click', async () => {
        const res = await fetch(`api/habits/${h.id}`, { method: 'DELETE' });
        if (res.ok) {
          loadHabits();
        } else {
          const err = await res.json();
          showStatus(err.error || 'Error', true);
        }
      });
      li.appendChild(delBtn);

      list.appendChild(li);
    });
  }

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const data = new FormData(form);
    const name = data.get('name');
    const color = data.get('color');
    const res = await fetch('api/habits', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, color })
    });
    if (res.ok) {
      form.reset();
      loadHabits();
      showStatus('Habit added');
    } else {
      const err = await res.json();
      showStatus(err.error || 'Error', true);
    }
  });

  loadHabits();
});
