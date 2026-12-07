document.addEventListener('DOMContentLoaded', () => {
  const input = document.getElementById('json-input');
  const output = document.getElementById('json-output');
  const btn = document.getElementById('format-btn');

  btn.addEventListener('click', () => {
    const raw = input.value.trim();
    if (!raw) {
      output.textContent = '';
      return;
    }
    try {
      const parsed = JSON.parse(raw);
      const pretty = JSON.stringify(parsed, null, 2);
      output.textContent = pretty;
      output.style.color = 'black';
    } catch (e) {
      output.textContent = 'Invalid JSON: ' + e.message;
      output.style.color = 'red';
    }
  });
});