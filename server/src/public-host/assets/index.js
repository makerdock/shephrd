// The index page: filter the list as you type.
(() => {
  const input = document.getElementById('filter');
  const items = [...document.querySelectorAll('.item')];
  input.addEventListener('input', () => {
    const q = input.value.trim().toLowerCase();
    for (const el of items) el.hidden = !!q && !el.textContent.toLowerCase().includes(q);
  });
})();
