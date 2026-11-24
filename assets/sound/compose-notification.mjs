// "Shephrd chime": the one notification sound for every Shephrd notification (iPhone pushes and the Mac's banners).
// Original, synthesized from scratch (no samples), in the same way as the promo video's music: additive mallet voices,
// a soft sine body and a small Schroeder reverb. Two notes rising a fourth (A5 → D6, a gentle "you have a moment?"),
// with a quiet octave shimmer on the second, ringing out in about 1.2 s. Calm, never an alarm, but bright enough
// (peak -1 dBFS, most energy at 0.9–2.4 kHz) to be heard at normal volume.
//
//   node assets/sound/compose-notification.mjs            # writes the files below
//
// Writes:
//   assets/sound/shephrd-notify.wav      preview (44.1 kHz mono 16-bit)
//   mac/Resources/shephrd-notify.caf     the bundled sound: Linear PCM 16-bit LE in CAF, which both iOS and macOS play
//                                        (`afconvert`, macOS only). The Mac's bundle.sh copies it into
//                                        Shephrd.app/Contents/Resources; mobile/project.yml bundles the same file.
// Apple's limit for a notification sound is 30 s; this is ~1.3 s.
import { writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const root = join(here, '..', '..');
const WAV = join(here, 'shephrd-notify.wav');
const CAF = join(root, 'mac', 'Resources', 'shephrd-notify.caf');

const SR = 44100;
const LEN = 1.3;
const N = Math.round(LEN * SR);
const dry = new Float32Array(N);
const send = new Float32Array(N);
const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);

function add(t0, buf, gain, rev = 0.3) {
  const s0 = Math.round(t0 * SR);
  for (let i = 0; i < buf.length; i++) {
    const j = s0 + i;
    if (j >= N) break;
    dry[j] += buf[i] * gain;
    send[j] += buf[i] * gain * rev;
  }
}

// A soft mallet: a 4 ms attack (no click), the fundamental ringing, and two inharmonic partials that die fast and give
// it a wooden/glassy "tok" without any harshness.
function mallet(m, decay) {
  const f = mtof(m);
  const n = Math.round(LEN * SR), b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR, a = Math.min(1, t / 0.004);
    b[i] = a * (Math.sin(2 * Math.PI * f * t) * Math.exp(-t * decay)
      + 0.22 * Math.sin(2 * Math.PI * f * 2.76 * t) * Math.exp(-t * 14)
      + 0.06 * Math.sin(2 * Math.PI * f * 5.4 * t) * Math.exp(-t * 30));
  }
  return b;
}

// A warm sine body an octave down, swelling in under the second note so the chime doesn't sound thin on a phone.
function body(m, t1) {
  const f = mtof(m);
  const n = Math.round(LEN * SR), b = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const t = i / SR, a = Math.min(1, t / 0.03) * Math.exp(-t * (3 / t1));
    b[i] = a * Math.sin(2 * Math.PI * f * t);
  }
  return b;
}

add(0.0, mallet(81, 7), 0.55, 0.25); //  A5, short: the pickup
add(0.14, mallet(86, 3.6), 0.75, 0.35); // D6, the note that rings
add(0.14, mallet(98, 6), 0.12, 0.5); //   D7 shimmer
add(0.14, body(74, 0.9), 0.18, 0.2); //   D5 body

// Small Schroeder reverb on the send (a room, not a hall): 4 combs, 2 all-passes.
function reverb(inp) {
  const s = SR / 48000;
  const combs = [[1557, 0.78], [1617, 0.78], [1491, 0.78], [1422, 0.78]].map(([d, g]) => [Math.round(d * s), g]);
  const aps = [[225, 0.5], [556, 0.5]].map(([d, g]) => [Math.round(d * s), g]);
  const out = new Float32Array(inp.length);
  for (const [d, g] of combs) {
    const buf = new Float32Array(d); let k = 0, lp = 0;
    for (let i = 0; i < inp.length; i++) {
      const y = buf[k]; lp = y * 0.6 + lp * 0.4; buf[k] = inp[i] + lp * g; k = (k + 1) % d; out[i] += y / combs.length;
    }
  }
  for (const [d, g] of aps) {
    const buf = new Float32Array(d); let k = 0;
    for (let i = 0; i < out.length; i++) {
      const b = buf[k], y = -out[i] + b; buf[k] = out[i] + b * g; k = (k + 1) % d; out[i] = y;
    }
  }
  return out;
}
const wet = reverb(send);

// Mix, fade the last 150 ms to true silence, normalize to -1 dBFS.
const mix = new Float32Array(N);
let peak = 0;
for (let i = 0; i < N; i++) {
  const t = i / SR, fade = t > LEN - 0.15 ? Math.max(0, (LEN - t) / 0.15) : 1;
  mix[i] = (dry[i] + wet[i] * 0.6) * fade;
  peak = Math.max(peak, Math.abs(mix[i]));
}
const norm = Math.pow(10, -1 / 20) / peak;

const out = Buffer.alloc(44 + N * 2);
out.write('RIFF', 0); out.writeUInt32LE(36 + N * 2, 4); out.write('WAVE', 8); out.write('fmt ', 12);
out.writeUInt32LE(16, 16); out.writeUInt16LE(1, 20); out.writeUInt16LE(1, 22); out.writeUInt32LE(SR, 24);
out.writeUInt32LE(SR * 2, 28); out.writeUInt16LE(2, 32); out.writeUInt16LE(16, 34); out.write('data', 36);
out.writeUInt32LE(N * 2, 40);
for (let i = 0; i < N; i++) out.writeInt16LE(Math.round(Math.max(-1, Math.min(1, mix[i] * norm)) * 32767), 44 + i * 2);
writeFileSync(WAV, out);
console.log(`wrote ${WAV} (${LEN} s)`);

// CAF, Linear PCM 16-bit little-endian: what UNNotificationSound(named:) plays on both platforms.
execFileSync('afconvert', ['-f', 'caff', '-d', 'LEI16@44100', WAV, CAF], { stdio: 'inherit' });
console.log(`wrote ${CAF}`);
