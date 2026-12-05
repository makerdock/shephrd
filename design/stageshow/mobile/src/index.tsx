import { Phone, Stage } from 'kit'
import { AddSheetScreen, ChatRichScreen, ChatScreen, PairScreen, TodoScreen } from './screens'
import './mobile.css'

// Shephrd for iPhone, redesigned: one still per screen, drawn in a real
// iPhone 17 Pro frame (402 x 874pt) at exactly 1:1 (a 428px phone is the
// 402pt screen plus its 13pt band and glass), filmed at 2x.
//
// Pick the screen with ?screen= and the theme with &theme=light (dark is the
// main set). These are design targets for SwiftUI, not marketing shots: the
// whole phone is shown so every safe area, bar and inset can be measured.

type Screen = 'pairing' | 'chat' | 'chat-rich' | 'todo' | 'bar' | 'add-sheet'
const SCREENS: Record<Screen, () => JSX.Element> = {
  pairing: PairScreen,
  chat: () => <ChatScreen />,
  'chat-rich': ChatRichScreen,
  todo: TodoScreen,
  // The bar scrolled to its end: Zephyr (needs you), Ember selected, "+" last
  bar: () => <ChatScreen title="Ember" selected="Ember" offset={4} draft="Ship the release notes when CI is green" />,
  'add-sheet': AddSheetScreen,
}

const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)
const screen = (params.get('screen') as Screen) in SCREENS ? (params.get('screen') as Screen) : 'chat'
const light = params.get('theme') === 'light'

export default function ShephrdMobile() {
  const Body = SCREENS[screen]
  return (
    <Stage width={452} height={924} theme={light ? 'light' : 'dark'} initial={{}} className="sm">
      {() => (
        <Phone width={428} dark={!light} time="9:41" className="sm-phone" data-theme={light ? 'light' : 'dark'}>
          <Body />
        </Phone>
      )}
    </Stage>
  )
}
