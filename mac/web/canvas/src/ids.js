export function newId() {
  const a = new Uint8Array(6);
  globalThis.crypto.getRandomValues(a);
  return 'n_' + Array.from(a, (b) => b.toString(36).padStart(2, '0')).join('');
}
