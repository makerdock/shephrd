import './shim.js';
import React from 'react';
import { createRoot } from 'react-dom/client';
import { Agentation } from 'agentation';

// Runs inside the sandboxed artifact frame. It never talks to the network: each annotation goes to the shell page
// (the frame's parent, same origin as the viewer password gate) with postMessage, and the shell sends it, with the
// viewer's name, to the comment endpoint. See src/public-host/assets/shell.js.
const text = (v, max) => (typeof v === 'string' ? v.slice(0, max) : undefined);

function send(a) {
  const box = a.boundingBox;
  parent.postMessage(
    {
      source: 'shephrd-agentation',
      type: 'annotation',
      annotation: {
        id: text(a.id, 80),
        comment: text(a.comment, 4000),
        element: text(a.element, 300),
        elementPath: text(a.elementPath, 1000),
        selectedText: text(a.selectedText, 600),
        nearbyText: text(a.nearbyText, 600),
        intent: text(a.intent, 20),
        severity: text(a.severity, 20),
        x: Number.isFinite(a.x) ? a.x : undefined,
        y: Number.isFinite(a.y) ? a.y : undefined,
        boundingBox: box && ['x', 'y', 'width', 'height'].every((k) => Number.isFinite(box[k])) ? { x: box.x, y: box.y, width: box.width, height: box.height } : undefined,
        page: location.pathname,
      },
    },
    '*',
  );
}

function mount() {
  const host = document.createElement('div');
  host.setAttribute('data-shephrd-agentation', '');
  document.body.appendChild(host);
  createRoot(host).render(<Agentation copyToClipboard={false} onAnnotationAdd={send} />);
}

if (document.body) mount();
else document.addEventListener('DOMContentLoaded', mount);
