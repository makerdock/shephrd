import { createRoot } from 'react-dom/client'
import { DirA, DirB, DirC, Phone_ } from './directions'

const pick = new URLSearchParams(location.search).get('capture') ?? 'a'
const C = { a: DirA, b: DirB, c: DirC, phone: Phone_ }[pick] ?? DirA
createRoot(document.getElementById('example')!).render(<C />)
