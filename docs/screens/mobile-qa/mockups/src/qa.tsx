import { Phone, Stage } from 'kit'
import { ArrowLeft, Ellipsis, GitPullRequest, LayoutGrid, Plus } from 'lucide-react'
import { Composer, Mark, ProjectIcon, StatusDot, type Status } from 'design/parts'
import 'design/mobile.css'
import './qa.css'

// The iPhone QA pass: the three screens the audit found broken (docs/screens/mobile-qa/README.md), drawn as they
// should be in the real iPhone 17 Pro frame (402 x 874pt, 1:1, filmed at 2x). The tokens and shared parts are the
// redesign's (design/stageshow/mobile); what is new here is the bar with the Overview tile at its natural height, the
// three-segment switch, and the Needs-you card in the Mac right panel's shape.

type Tile = { name: string; color?: string; needs?: number }
const TILES: Tile[] = [{ name: 'AgentVods', color: '#3550A8' }, { name: 'Sidequest', color: '#2A2550' }, { name: 'Moneta' }, { name: 'Shephrd', needs: 1 }]

/** The bottom bar at its natural height: the pinned Overview tile, a hairline, three project tiles to the width. */
function Bar({ selected }: { selected: string }) {
  const start = Math.max(0, TILES.findIndex((t) => t.name === selected) - 1)
  return (
    <nav className="qa-bar">
      <span className="qa-tile qa-tile--pinned" data-on={selected === 'Overview' || undefined}>
        <span className="qa-tile__icon qa-tile__icon--overview">
          <LayoutGrid size={20} strokeWidth={2.25} />
          <span className="qa-badge">1</span>
        </span>
        <span className="qa-tile__name">Overview</span>
      </span>
      <span className="qa-bar__rule" />
      <div className="qa-bar__track">
        {[...TILES, { name: 'Add' } as Tile].slice(start, start + 3).map((t) => (
          <span key={t.name} className="qa-tile" data-on={t.name === selected || undefined}>
            <span className="qa-tile__icon">
              {t.name === 'Add' ? <span className="qa-tile__add"><Plus size={20} strokeWidth={2.25} /></span> : <ProjectIcon name={t.name} size={44} color={t.color} />}
              {t.needs ? <span className="qa-badge">{t.needs}</span> : null}
            </span>
            <span className="qa-tile__name">{t.name}</span>
          </span>
        ))}
      </div>
    </nav>
  )
}

/** A project page header: the centred title block, one ⋯ circle (no second glass ring), Chat / Todo / Artifacts. */
function Header({ title, todo }: { title: string; todo: number }) {
  return (
    <header className="sm-head">
      <div className="sm-nav">
        <span className="sm-nav__side" />
        <div className="sm-nav__title">
          <span className="sm-nav__name">{title}</span>
          <span className="sm-nav__sub">
            <span className="sm-live" />
            Live<span className="sm-nav__sep">·</span>
            <span data-tone="idle">Agent idle</span>
          </span>
        </div>
        <span className="sm-nav__side sm-nav__side--end">
          <span className="sm-circle"><Ellipsis size={18} strokeWidth={2.5} /></span>
        </span>
      </div>
      <div className="qa-seg">
        <span className="qa-seg__opt" data-on>Chat</span>
        <span className="qa-seg__opt">Todo<span className="sm-seg__count">{todo}</span></span>
        <span className="qa-seg__opt">Artifacts</span>
      </div>
    </header>
  )
}

function ProjectScreen() {
  return (
    <div className="sm-app">
      <Header title="Sidequest" todo={1} />
      <div className="sm-scroll sm-scroll--chat">
        <div className="sm-thread">
          <div className="sm-agent">
            <p>
              The Eve app Session finished the Expo HeroUI port. It builds for iOS and Android, and the PR is merged.
            </p>
          </div>
          <div className="sm-report">
            <StatusDot status="done" />
            <span className="sm-report__text"><b>turborepo: Eve app</b> ended a turn</span>
            <span className="sm-report__time">12:30</span>
          </div>
          <div className="sm-me"><div className="sm-me__bubble">Ship a TestFlight build from main and put it on my phone.</div></div>
          <div className="sm-agent">
            <p>Building <code>c0cf467</code> with your team and installing it over the TestFlight copy.</p>
          </div>
          <div className="sm-me"><div className="sm-me__bubble">Is the TestFlight build on my phone?</div></div>
          <div className="sm-agent">
            <div className="sm-byline">
              <Mark size={20} tile radius={6} />
              <span className="sm-byline__name">Workspace agent</span>
              <span className="sm-byline__time">12:41</span>
            </div>
            <p>
              Yes. The latest main (<code>c0cf467</code>, the first TestFlight build) is on your iPhone 17, and Sidequest is
              open on the phone.
            </p>
            <p className="qa-p">The tab is idle and waiting for your next instruction.</p>
          </div>
        </div>
      </div>
      <Composer />
      <Bar selected="Sidequest" />
    </div>
  )
}

/** The Mac right panel's Needs-you card at phone width: a header line (kind, Session, PR, age), a hairline, the
 * title in full (two lines, not one cut short), then Open / Reply. No empty icon column. */
function NeedsCard() {
  return (
    <div className="qa-card">
      <div className="qa-card__head">
        <span className="qa-kind" data-tone="review"><GitPullRequest size={12} strokeWidth={2.5} />Review</span>
        <span className="qa-chip">Inline images in chat</span>
        <span className="qa-chip qa-chip--mono">#27</span>
        <span className="qa-card__age">1 hr</span>
      </div>
      <div className="qa-card__body">
        <p className="qa-card__title">Show images inline in the chat (Workspace agent and Sessions)</p>
        <div className="qa-card__actions">
          <span className="qa-btn qa-btn--fill">Open</span>
          <span className="qa-btn">Reply</span>
        </div>
      </div>
    </div>
  )
}

const STANDUPS: { name: string; doing: string; status: Status; ago: string; icon: string }[] = [
  { name: 'iPhone app QA', doing: 'Fixing the half-screen project bar.', status: 'working', ago: 'now', icon: 'Shephrd' },
  { name: 'Inline images in chat', doing: 'PR #27 is ready for review.', status: 'review', ago: '11 min', icon: 'Shephrd' },
  { name: 'turborepo: Eve app', doing: 'Idle, waiting for your next instruction.', status: 'idle', ago: '5 min', icon: 'Sidequest' },
  { name: 'Clip exporter', doing: 'Rendering the 9:16 preset in CI.', status: 'working', ago: '8 min', icon: 'AgentVods' },
  { name: 'Weekly digest', doing: 'Merged #112; the digest ships Mondays.', status: 'done', ago: '22 min', icon: 'Moneta' },
]

const COLORS: Record<string, string | undefined> = { Shephrd: '#173F38', Sidequest: '#2A2550', AgentVods: '#3550A8' }

function OverviewScreen() {
  return (
    <div className="sm-app">
      <header className="sm-head">
        <div className="sm-nav">
          <span className="qa-live"><span className="sm-live" />Live</span>
          <div className="sm-nav__title">
            <span className="sm-nav__name">Overview</span>
            <span className="sm-nav__sub">11 projects · 16 active agents</span>
          </div>
          <span className="sm-nav__side sm-nav__side--end">
            <span className="sm-circle"><Ellipsis size={18} strokeWidth={2.5} /></span>
          </span>
        </div>
      </header>
      <div className="sm-scroll qa-scroll">
        <div className="qa-sec__head"><span>Needs you <b>1</b></span><span className="qa-link">See all</span></div>
        <div className="qa-proj"><ProjectIcon name="Shephrd" size={24} color="#173F38" /><span>Shephrd</span></div>
        <NeedsCard />
        <div className="qa-sec__head qa-sec__head--gap"><span>Standups <b>16</b></span></div>
        <div className="sm-group">
          {STANDUPS.map((s) => (
            <div key={s.name} className="qa-standup">
              <ProjectIcon name={s.icon} size={32} color={s.icon === 'Shephrd' ? '#173F38' : '#2A2550'} />
              <div className="qa-standup__body">
                <span className="qa-standup__name">{s.name}<StatusDot status={s.status} /></span>
                <span className="qa-standup__doing">{s.doing}</span>
              </div>
              <span className="qa-standup__ago">{s.ago}</span>
            </div>
          ))}
        </div>
      </div>
      <Bar selected="Overview" />
    </div>
  )
}

function InboxScreen() {
  return (
    <div className="sm-app">
      <header className="sm-head">
        <div className="sm-nav">
          <span className="sm-circle"><ArrowLeft size={18} strokeWidth={2.5} /></span>
          <div className="sm-nav__title"><span className="sm-nav__name">Needs you</span></div>
          <span />
        </div>
      </header>
      <div className="sm-scroll qa-scroll">
        <div className="qa-proj"><ProjectIcon name="Shephrd" size={24} color="#173F38" /><span>Shephrd</span></div>
        <NeedsCard />
        <p className="qa-foot">Merge, dismiss and answering a prompt stay on your Mac. Plans, ops results and answers can be decided here.</p>
      </div>
      <Bar selected="Overview" />
    </div>
  )
}

type Screen = 'project' | 'overview' | 'inbox'
const SCREENS: Record<Screen, () => JSX.Element> = { project: ProjectScreen, overview: OverviewScreen, inbox: InboxScreen }
const params = new URLSearchParams(typeof location === 'undefined' ? '' : location.search)
const screen = (params.get('screen') as Screen) in SCREENS ? (params.get('screen') as Screen) : 'project'

export default function QA() {
  const Body = SCREENS[screen]
  return (
    <Stage width={452} height={924} theme="dark" initial={{}} className="sm">
      {() => (
        <Phone width={428} dark time="12:48" className="sm-phone" data-theme="dark">
          <Body />
        </Phone>
      )}
    </Stage>
  )
}
