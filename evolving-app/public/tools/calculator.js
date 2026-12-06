export function add(a, b) {
  return Number(a) + Number(b);
}

function init() {
  const aInput = document.getElementById('a');
  const bInput = document.getElementById('b');
  const btn = document.getElementById('addBtn');
  const resultDiv = document.getElementById('result');

  if (btn) {
    btn.addEventListener('click', () => {
      const sum = add(aInput?.value, bInput?.value);
      if (resultDiv) {
        resultDiv.textContent = `Result: ${sum}`;
      }
    });
  }
}

if (typeof window !== 'undefined') {
  // expose for potential external use
  window.add = add;
  document.addEventListener('DOMContentLoaded', init);
}
