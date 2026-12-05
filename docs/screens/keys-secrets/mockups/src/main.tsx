import { createRoot } from 'react-dom/client'
import { MacAfter, MacBefore, PhoneAfter, PhoneBefore } from './screens'

// ?capture=mac-before|mac-after|mac-replace|phone-before|phone-after
const c = new URLSearchParams(location.search).get('capture') ?? 'mac-after'
const S: Record<string, JSX.Element> = {
  'mac-before': <MacBefore />, 'mac-after': <MacAfter />, 'mac-replace': <MacAfter editing />,
  'phone-before': <PhoneBefore />, 'phone-after': <PhoneAfter />,
}
createRoot(document.getElementById('example')!).render(S[c])
