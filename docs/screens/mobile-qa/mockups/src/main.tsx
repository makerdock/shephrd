import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import QA from './qa'

// ?screen=project|overview|inbox
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <div id="example">
      <QA />
    </div>
  </StrictMode>,
)
