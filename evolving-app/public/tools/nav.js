// Navigation helper script for active link highlighting and mobile menu

document.addEventListener('DOMContentLoaded', () => {
  const navLinks = document.querySelectorAll('nav a');
  const currentPath = window.location.pathname;
  navLinks.forEach(link => {
    const href = link.getAttribute('href') || '';
    // Normalise paths to always end with a slash for comparison
    const normalizedLink = href.endsWith('/') ? href : `${href}/`;
    const normalizedCurrent = currentPath.endsWith('/') ? currentPath : `${currentPath}/`;
    if (normalizedLink === normalizedCurrent) {
      link.classList.add('active');
      link.setAttribute('aria-current', 'page');
    } else {
      link.setAttribute('aria-current', 'false');
    }
  });

  const toggleBtn = document.getElementById('nav-toggle');
  const navUl = document.querySelector('nav ul');
  if (toggleBtn && navUl) {
    toggleBtn.addEventListener('click', () => {
      const expanded = toggleBtn.getAttribute('aria-expanded') === 'true';
      toggleBtn.setAttribute('aria-expanded', String(!expanded));
      navUl.classList.toggle('open');
    });
    // Button is naturally keyboard‑accessible (Enter/Space) – no extra code needed
  }
});
