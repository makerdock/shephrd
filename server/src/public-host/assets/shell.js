// The artifact page's shell. It owns the viewer's token and name (localStorage) and the comment POST; the artifact itself
// runs in the sandboxed frame below and can only post annotation messages up to here. The first comment asks for a name.
(() => {
  const TOKEN = 'shephrd.viewer.token';
  const NAME = 'shephrd.viewer.name';
  const frame = document.getElementById('frame');
  const { artifact, version } = document.body.dataset;
  const modal = document.getElementById('name-modal');
  const nameInput = document.getElementById('name');
  const who = document.getElementById('who-name');
  const toast = document.getElementById('toast');
  const store = {
    get: (k) => { try { return localStorage.getItem(k); } catch { return null; } },
    set: (k, v) => { try { localStorage.setItem(k, v); } catch {} },
  };

  // A browser that came back with a token in localStorage but no cookie (cleared cookies): put the cookie back.
  const token = store.get(TOKEN);
  if (token) fetch('/api/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify({ token }) }).catch(() => {});

  const show = (text, bad) => {
    toast.textContent = text;
    toast.className = `toast show${bad ? ' bad' : ''}`;
    setTimeout(() => { toast.className = 'toast'; }, 3500);
  };
  const paintName = () => { who.textContent = store.get(NAME) ? `Commenting as ${store.get(NAME)}` : 'Click the toolbar to comment'; };
  paintName();

  function askName() {
    return new Promise((resolve) => {
      nameInput.value = store.get(NAME) || '';
      modal.classList.add('open');
      nameInput.focus();
      const form = document.getElementById('name-form');
      const done = (e) => {
        e.preventDefault();
        const v = nameInput.value.trim().slice(0, 60);
        if (!v) return;
        form.removeEventListener('submit', done);
        modal.classList.remove('open');
        store.set(NAME, v);
        paintName();
        resolve(v);
      };
      form.addEventListener('submit', done);
    });
  }
  document.getElementById('change-name').addEventListener('click', (e) => { e.preventDefault(); askName(); });

  async function send(a) {
    const name = store.get(NAME) || (await askName());
    const body = {
      artifactId: artifact,
      name,
      comment: a.comment,
      element: a.element,
      elementPath: a.elementPath,
      selectedText: a.selectedText,
      nearbyText: a.nearbyText,
      page: a.page,
    };
    try {
      const r = await fetch('/api/comment', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Viewer-Token': store.get(TOKEN) || '' },
        credentials: 'same-origin',
        body: JSON.stringify(body),
      });
      if (r.ok) return show('Comment sent ✓');
      const err = await r.json().catch(() => ({}));
      if (r.status === 401) return show('Your session expired: reload and enter the password again.', true);
      if (r.status === 429) return show(`Slow down: try again in ${err.retryAfter || 60} s.`, true);
      show(err.error || 'The comment was not accepted.', true);
    } catch {
      show('Could not reach the server.', true);
    }
  }

  // One at a time, so two quick annotations don't open two name prompts.
  let queue = Promise.resolve();
  window.addEventListener('message', (e) => {
    if (e.source !== frame.contentWindow) return;
    const d = e.data;
    if (!d || d.source !== 'shephrd-agentation' || d.type !== 'annotation' || !d.annotation || typeof d.annotation.comment !== 'string') return;
    queue = queue.then(() => send(d.annotation)).catch(() => {});
  });
  void version;
})();
