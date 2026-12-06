import type { ReactNode } from 'react'
import { ArrowUpRight, Check, ChevronDown, ChevronUp, CircleCheck, Ellipsis, GitMerge, GitPullRequest, Inbox, LayoutGrid, Laptop, MessageSquare, PanelRight, RotateCw, X } from 'lucide-react'
import { Bar, Stage, Window } from '@stageshow/kit'
import './overview.css'

// Shephrd's Mac Overview, redesigned: Updates (one standup per project) are the
// page, and "Needs you" is a persistent right sidebar with the same deck cards
// the Workspace agent tab uses, grouped per Workspace. A design-review still,
// realistic fidelity, in Shephrd's own dark tokens (mac/Sources/Shephrd/Theme).
//
// Variants (?variant=): wide (default), clear (nothing needs you: the sidebar
// stays and says All clear), narrow (the sidebar folds into a "Needs you 3"
// toggle in the header), narrow-open (that toggle opened: the sidebar slides
// over the updates as a drawer).
//
// Real strings: the workspaces, the standup lines, the one card per group.
// Filler: the app sidebar's lower rows.

type Variant = 'wide' | 'clear' | 'narrow' | 'narrow-open'
const variant = (new URLSearchParams(location.search).get('variant') ?? 'wide') as Variant
const narrow = variant.startsWith('narrow')
const clear = variant === 'clear'

const W = narrow ? 900 : 1360
const H = 860

export default function ShephrdOverview() {
  return (
    <Stage width={W} height={H} theme="dark" initial={{}} className="so" data-variant={variant}>
      {() => (
        <Window className="so-win" title="Overview" toolbar={<Toolbar />} sidebarWidth={narrow ? 196 : 232} sidebar={<AppSidebar />}>
          <div className="so-main">
            <div className="so-split">
              <Updates />
              {!narrow && <NeedsYouSidebar />}
            </div>
            {variant === 'narrow-open' && <div className="so-scrim" />}
            {variant === 'narrow-open' && <div className="so-drawer"><NeedsYouSidebar drawer /></div>}
          </div>
        </Window>
      )}
    </Stage>
  )
}

function Toolbar() {
  return narrow ? (
    <button className="so-toggle" data-on={variant === 'narrow-open' || undefined}>
      <Inbox size={13} strokeWidth={1.8} />
      Needs you
      <span className="so-count">3</span>
    </button>
  ) : (
    <span className="so-iconbtn" title="Hide Needs you"><PanelRight size={14} strokeWidth={1.7} /></span>
  )
}

// MARK: App sidebar (unchanged; filler below the Workspaces)

function AppSidebar() {
  return (
    <nav className="so-side">
      <div className="so-side-row so-side-mac"><Laptop size={14} strokeWidth={1.7} /> This Mac</div>
      <div className="so-side-row" data-active>
        <LayoutGrid size={14} strokeWidth={1.7} /> Overview
        <span className="so-flex" />
        {!clear && <span className="so-pip">3</span>}
      </div>
      <div className="so-side-label">Today with agents <span>1</span></div>
      <div className="so-side-meet"><span className="so-faint">22:06</span><span>Standup with workspace…</span></div>
      <div className="so-side-label">Workspaces <span>4</span></div>
      <Ws mark="S" tone="#34D399" name="Shephrd" sub="6 projects" pip={clear ? 0 : 1} />
      <Ws mark="Z" tone="#A371F7" name="Zephyr" sub="2 projects" pip={clear ? 0 : 2} />
      <Ws mark="K" tone="#F97316" name="Ember Apps" sub="2 projects" />
      <Ws mark="E" tone="#ECECEE" name="Orbit" sub="1 project" />
      <div className="so-side-label">Archived <span>8</span></div>
      {[120, 96, 132, 104].map((w, i) => (
        <div key={i} className="so-side-filler"><Bar w={20} h={20} r={5} tone={2} /><span><Bar w={w} h={8} r={4} tone={2} /><Bar w={64} h={7} r={3.5} tone={1} /></span></div>
      ))}
    </nav>
  )
}

function Ws({ mark, tone, name, sub, pip = 0 }: { mark: string; tone: string; name: string; sub: string; pip?: number }) {
  return (
    <div className="so-ws">
      <span className="so-logo" style={{ color: tone }}>{mark}</span>
      <span className="so-ws-text"><b>{name}</b><span>{sub}</span></span>
      <span className="so-flex" />
      {pip > 0 ? <span className="so-pip">{pip}</span> : <span className="so-faint so-small">Idle</span>}
    </div>
  )
}

// MARK: Updates (the page)

type StandupT = { ws: string; mark: string; tone: string; meta: string; needs?: boolean; done?: string[]; doing?: string[]; blocked?: string[]; next?: string[]; prs?: { n: number; s: 'open' | 'merged' | 'failing' | 'draft' }[] }

const STANDUPS: StandupT[] = [
  { ws: 'Shephrd', mark: 'S', tone: '#34D399', meta: '7 agents · 1m', needs: !clear,
    done: ['Chat no longer snaps to the bottom while a reply streams, Mac and iPhone (#72)', 'Server, Mac app and iPhone redeployed on 198e853'],
    doing: ['Overview: Needs you moves to a right sidebar', 'System chips in Needs-you cards (#73)'],
    next: ['Hook-question cards land after #73'], prs: [{ n: 72, s: 'merged' }, { n: 73, s: 'open' }] },
  { ws: 'Zephyr', mark: 'Z', tone: '#A371F7', meta: '3 agents · 1m', needs: !clear,
    done: ['PR #400 restores 23 pnpm-lock.yaml lines lost in #390 and #386'],
    doing: ['iOS TestFlight release of main 0d6ff2a, held until the production key is found'],
    blocked: clear ? [] : ['DOTENV_PRIVATE_KEY_PRODUCTION is on neither Railway nor EAS'], prs: [{ n: 400, s: 'open' }] },
  { ws: 'Ember Apps', mark: 'K', tone: '#F97316', meta: '3 agents · 12m',
    doing: ['App rename: candidates proposed, none checked against the App Store yet'],
    blocked: ['Local Ember server (:8787) is off, so the simulator app can\'t load'],
    next: ['Pick a name, then trademark search'] },
  { ws: 'Orbit', mark: 'E', tone: '#ECECEE', meta: '1 agent · 3h',
    done: ['Gate rules plan approved and parked'], next: ['Wave 2 once the verdict table lands'], prs: [{ n: 18, s: 'draft' }] },
]

function Updates() {
  return (
    <section className="so-updates">
      <div className="so-sec-head">
        <span className="so-h2">Updates</span>
        <span className="so-faint">4 projects</span>
        <span className="so-flex" />
        <span className="so-iconbtn"><RotateCw size={12} strokeWidth={1.8} /></span>
      </div>
      <div className="so-grid">
        {STANDUPS.map(s => <StandupCard key={s.ws} s={s} />)}
      </div>
    </section>
  )
}

function StandupCard({ s }: { s: StandupT }) {
  const secs: [string, string[] | undefined, string?][] = [
    ['Done since last standup', s.done], ['Doing now', s.doing], ['Needs you / blocked', s.blocked, 'warn'], ['Next', s.next, 'dim'],
  ]
  return (
    <article className="so-card so-standup" data-needs={s.needs || undefined}>
      <div className="so-card-head">
        <span className="so-logo so-logo-sm" style={{ color: s.tone }}>{s.mark}</span>
        <b>{s.ws}</b><span className="so-faint">{s.meta}</span>
        <span className="so-flex" />
        {s.needs && <span className="so-pill so-pill-warn">Needs you</span>}
      </div>
      {secs.filter(([, l]) => l && l.length).map(([t, lines, tone]) => (
        <div key={t} className="so-sec" data-tone={tone}>
          <div className="so-caps">{t}</div>
          {lines!.map(l => <div key={l} className="so-line">{lines!.length > 1 && <i>•</i>}<span>{l}</span></div>)}
        </div>
      ))}
      {s.prs && <div className="so-chips">{s.prs.map(p => <PRChip key={p.n} {...p} />)}</div>}
    </article>
  )
}

function PRChip({ n, s }: { n: number; s: string }) {
  return <span className="so-chip" data-s={s}>{s === 'merged' ? <GitMerge size={10} /> : <GitPullRequest size={10} />}#{n}</span>
}

// MARK: Needs you sidebar

function NeedsYouSidebar({ drawer }: { drawer?: boolean }) {
  return (
    <aside className="so-needs" data-drawer={drawer || undefined}>
      <div className="so-sec-head">
        <span className="so-h2">Needs you</span>
        {!clear && <span className="so-badge">3</span>}
        <span className="so-flex" />
        {drawer && <span className="so-iconbtn"><X size={13} /></span>}
      </div>
      {clear ? <AllClear /> : (
        <div className="so-needs-scroll">
          <Group mark="Z" tone="#A371F7" name="Zephyr" detail="2 waiting">
            <DeckCard index={1} count={2} title="The production key isn't on Railway or EAS. How do we get it?" age="20 minutes ago"
              body="DOTENV_PRIVATE_KEY_PRODUCTION isn't stored on either hosting provider, so I've stopped as briefed. Nothing was deployed or uploaded."
              options={[['Ask a teammate', 'Fastest; keeps the encrypted .env.production.'], ['Rotate the key', 'New key pair, every value re-set with pnpm env:set.'], ['Stop for now', 'Nothing was changed. Resume later.']]} />
          </Group>
          <Group mark="S" tone="#34D399" name="Shephrd" detail="1 waiting">
            <DeckCard index={1} count={1} title="System chips in Needs-you cards" age="4 minutes ago" pr
              body="PR is green and mergeable. Cards now show the Session's system chips." />
          </Group>
        </div>
      )}
    </aside>
  )
}

function Group({ mark, tone, name, detail, children }: { mark: string; tone: string; name: string; detail: string; children: ReactNode }) {
  return (
    <div className="so-group">
      <div className="so-group-head"><span className="so-logo so-logo-sm" style={{ color: tone }}>{mark}</span><b>{name}</b><span className="so-faint">{detail}</span></div>
      <div className="so-deck" data-stacked={children && true}>{children}</div>
    </div>
  )
}

function DeckCard({ index, count, title, age, body, options, pr }: { index: number; count: number; title: string; age: string; body: string; options?: [string, string][]; pr?: boolean }) {
  return (
    <div className="so-deck-wrap" data-behind={count > 1 || undefined}>
      <div className="so-nycard">
        <div className="so-ny-head">
          <b>Needs you</b><span className="so-faint">{index}/{count}</span>
          <span className="so-flex" />
          <ChevronUp size={13} className="so-dimicon" /><ChevronDown size={13} className="so-dimicon" /><Ellipsis size={13} className="so-dimicon" /><X size={12} className="so-dimicon" />
        </div>
        <div className="so-ny-body">
          <div className="so-ny-title">{title}</div>
          <div className="so-faint so-small">{age}</div>
          <div className="so-ny-text">{body}</div>
          {pr && (
            <div className="so-pr">
              <GitPullRequest size={12} className="so-ok" />
              <span><b>feat: system chips on Needs-you cards</b><span className="so-faint">shephrd#73 · <span className="so-ok">+212</span> <span className="so-red">−48</span></span></span>
              <span className="so-checks"><Check size={10} /> 6/6</span>
            </div>
          )}
          {options && <div className="so-opts">{options.map(([l, d]) => <div key={l} className="so-opt"><b>{l}</b><span>{d}</span></div>)}</div>}
        </div>
        <div className="so-ny-foot">
          <MessageSquare size={13} className="so-dimicon" />
          {pr && <ArrowUpRight size={13} className="so-dimicon" />}
          <span className="so-flex" />
          <span className="so-split-btn">Dismiss<i /><ChevronDown size={11} /></span>
          {pr && <span className="so-merge"><GitMerge size={11} /> Merge</span>}
        </div>
      </div>
    </div>
  )
}

function AllClear() {
  return (
    <div className="so-clear">
      <span className="so-clear-mark"><CircleCheck size={22} strokeWidth={1.6} /></span>
      <b>All clear</b>
      <span>Nothing is waiting on you. New questions, plans and PRs to merge land here.</span>
    </div>
  )
}

