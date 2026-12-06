// The password page. A token saved in localStorage by an earlier visit unlocks this one without asking again.
(() => {
  const KEY = 'shephrd.viewer.token';
  const form = document.getElementById('gate');
  const input = document.getElementById('pw');
  const err = document.getElementById('err');
  const post = (body) => fetch('/api/unlock', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'same-origin', body: JSON.stringify(body) });

  async function tryStored() {
    let token = null;
    try { token = localStorage.getItem(KEY); } catch {}
    // One automatic retry per 10 s: with cookies blocked the server says yes and the page would reload forever.
    const last = Number(sessionStorage.getItem('shephrd.gate.at') || 0);
    if (!token || Date.now() - last < 10000) return;
    sessionStorage.setItem('shephrd.gate.at', String(Date.now()));
    const r = await post({ token });
    if (r.ok) location.reload();
    else if (r.status === 401) localStorage.removeItem(KEY);
  }
  tryStored().catch(() => {});

  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    err.textContent = '';
    form.querySelector('button').disabled = true;
    try {
      const r = await post({ password: input.value });
      const body = await r.json().catch(() => ({}));
      if (r.ok) {
        try { localStorage.setItem(KEY, body.token); } catch {}
        location.reload();
        return;
      }
      err.textContent = r.status === 429 ? `Too many wrong tries. Try again in ${body.retryAfter || 60} s.` : 'That is not the password.';
      input.select();
    } catch {
      err.textContent = 'Could not reach the server.';
    }
    form.querySelector('button').disabled = false;
  });
})();
