document.addEventListener('DOMContentLoaded', () => {
  const display = document.getElementById('timer-display');
  const startBtn = document.getElementById('start-btn');
  const pauseBtn = document.getElementById('pause-btn');
  const resetBtn = document.getElementById('reset-btn');

  const WORK_MIN = 25;
  let remaining = WORK_MIN * 60; // seconds
  let interval = null;

  const format = (sec) => {
    const m = String(Math.floor(sec / 60)).padStart(2, '0');
    const s = String(sec % 60).padStart(2, '0');
    return `${m}:${s}`;
  };

  const updateDisplay = () => {
    display.textContent = format(remaining);
  };

  const tick = () => {
    if (remaining > 0) {
      remaining--;
      updateDisplay();
    } else {
      clearInterval(interval);
      interval = null;
      startBtn.disabled = false;
      pauseBtn.disabled = true;
      resetBtn.disabled = false;
    }
  };

  startBtn.addEventListener('click', () => {
    if (interval) return;
    interval = setInterval(tick, 1000);
    startBtn.disabled = true;
    pauseBtn.disabled = false;
    resetBtn.disabled = false;
  });

  pauseBtn.addEventListener('click', () => {
    if (!interval) return;
    clearInterval(interval);
    interval = null;
    startBtn.disabled = false;
    pauseBtn.disabled = true;
  });

  resetBtn.addEventListener('click', () => {
    if (interval) clearInterval(interval);
    interval = null;
    remaining = WORK_MIN * 60;
    updateDisplay();
    startBtn.disabled = false;
    pauseBtn.disabled = true;
    resetBtn.disabled = true;
  });

  // initialise
  updateDisplay();
});