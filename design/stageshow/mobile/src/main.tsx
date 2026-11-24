import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import ShephrdMobile from './index'

// ?screen=pairing|chat|chat-rich|todo|bar|add-sheet|walkthrough  ·  &theme=light
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <div id="example">
      <ShephrdMobile />
    </div>
  </StrictMode>,
)
