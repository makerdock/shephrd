import { Check, ChevronDown, CornerDownRight, Folder, Lock, RotateCcw, ScanLine } from 'lucide-react'
import { Chevron, Composer, Mark, Pill, ProjectBar, ProjectHeader, ProjectIcon, Section, StatusDot, type Project, type Status } from './parts'

// The six screens of the Shephrd iPhone redesign. Real strings are kept to
// what a reviewer reads to understand the screen; the conversation and the
// Session names are plausible Shephrd content, not live data.

export const PROJECTS: Project[] = [
  { name: 'Lumen', needs: true },
  { name: 'Shephrd' },
  { name: 'Sidetrack' },
  { name: 'Orbit' },
  { name: 'Zephyr', needs: true },
  { name: 'Ember' },
]

/* ------------------------------------------------------------------ chat */

function AgentByline({ time }: { time: string }) {
  return (
    <div className="sm-byline">
      <Mark size={20} tile radius={6} />
      <span className="sm-byline__name">Workspace agent</span>
      <span className="sm-byline__time">{time}</span>
    </div>
  )
}

/** A Session's report to the Workspace agent ("[report] Session … ended a
 * turn"), folded to one line instead of a full-width user bubble. */
function ReportRow({ name, what, status, time }: { name: string; what: string; status: Status; time: string }) {
  return (
    <div className="sm-report">
      <CornerDownRight className="sm-report__icon" size={14} strokeWidth={2.25} />
      <StatusDot status={status} />
      <span className="sm-report__text">
        <b>{name}</b> {what}
      </span>
      <span className="sm-report__time">{time}</span>
    </div>
  )
}

function UserBubble({ children }: { children: React.ReactNode }) {
  return (
    <div className="sm-me">
      <div className="sm-me__bubble">{children}</div>
    </div>
  )
}

// `covered`: drawn under a sheet, so the composer and bar (hidden by it) are left out
export function ChatScreen({ title = 'Shephrd', selected = 'Shephrd', offset = 0, draft, covered }: { title?: string; selected?: string; offset?: number; draft?: string; covered?: boolean }) {
  return (
    <div className="sm-app">
      <ProjectHeader title={title} agent={{ text: 'Agent working', tone: 'working' }} mode="chat" todo={6} needs={2} />
      <div className="sm-scroll sm-scroll--chat" data-covered={covered || undefined}>
        <div className="sm-thread">
          <div className="sm-agent">
            <p>
              The ingest Session is idle, and the news feed PR is waiting on CI. Nothing needs you right now.
            </p>
          </div>
          <ReportRow name="Realtime news source" what="ended a turn" status="review" time="2:29" />
          <UserBubble>Is the live X feed on the official API now?</UserBubble>
          <div className="sm-agent">
            <AgentByline time="2:31" />
            <p>
              Yes. Since <b>Aug 13</b> the feed reads the <b>official X API v2</b> (ADR 0027), and twitterapi.io is retired.
            </p>
            <ul>
              <li>
                <code>apps/ingest</code> keeps one filtered stream open.
              </li>
              <li>Cost dropped from about $149/mo to the Basic tier.</li>
            </ul>
            <div className="sm-refs">
              <Pill tone="merged" icon="merged">
                #418 Retire twitterapi.io
              </Pill>
            </div>
          </div>
          <UserBubble>Good. Start a Session to add backoff when the stream drops.</UserBubble>
          <div className="sm-agent">
            <AgentByline time="2:33" />
            <p>
              Started <b>Stream backoff</b> in its own worktree. I’ll tell you when it has a PR.
            </p>
            <div className="sm-sref">
              <StatusDot status="working" />
              <span className="sm-sref__name">Stream backoff</span>
              <span className="sm-sref__meta">Working</span>
              <Chevron />
            </div>
          </div>
        </div>
      </div>
      {!covered && <Composer draft={draft} />}
      {!covered && <ProjectBar projects={PROJECTS} selected={selected} offset={offset} />}
    </div>
  )
}

/* ------------------------------------------------------------- chat-rich */

const NEEDS: { name: string; ask: string; status: Status; tag: string }[] = [
  { name: 'Stream backoff', ask: 'Cap retries at 5 or 10?', status: 'needs', tag: 'Question' },
  { name: 'Pairing QR v2', ask: 'PR #421 is ready for you', status: 'review', tag: 'Review' },
  { name: 'Docs sweep', ask: 'Blocked on a Mintlify key', status: 'needs', tag: 'Blocked' },
]

export function ChatRichScreen() {
  return (
    <div className="sm-app">
      <ProjectHeader title="Shephrd" agent={{ text: 'Agent waiting on you', tone: 'needs' }} mode="chat" todo={6} needs={2} />
      <div className="sm-scroll sm-scroll--chat">
        <div className="sm-thread">
          <div className="sm-agent">
            {/* Card > Table: the running plan, status as pills */}
            <div className="sm-card">
              <div className="sm-card__head">
                <span className="sm-card__title">Onboarding revamp</span>
                <span className="sm-card__sub">Wave 2 of 3 · 3 of 5 todos</span>
              </div>
              <div className="sm-table">
                <div className="sm-table__row sm-table__row--head">
                  <span>Todo</span>
                  <span>Worker</span>
                  <span>Status</span>
                </div>
                <div className="sm-table__row">
                  <span>Welcome sheet</span>
                  <span className="sm-mono">w-2a</span>
                  <span>
                    <Pill tone="done">Merged</Pill>
                  </span>
                </div>
                <div className="sm-table__row">
                  <span>Pair from QR</span>
                  <span className="sm-mono">w-2b</span>
                  <span>
                    <Pill tone="review">Review</Pill>
                  </span>
                </div>
                <div className="sm-table__row">
                  <span>Empty states</span>
                  <span className="sm-mono">w-2c</span>
                  <span>
                    <Pill tone="working">Running</Pill>
                  </span>
                </div>
              </div>
            </div>
          </div>
          <UserBubble>What needs me before I head out?</UserBubble>
          <div className="sm-agent">
            <AgentByline time="5:02" />
            <p>Two Sessions need an answer, and one PR is ready for review. Everything else is moving.</p>

            {/* Card > StatusList of SessionRefs; the footer button is the
                phone's own navigation (switch to Todo), not a wire node */}
            <div className="sm-card">
              <div className="sm-card__head">
                <span className="sm-card__title">2 need you · 1 to review</span>
                <span className="sm-card__sub">Shephrd · updated just now</span>
              </div>
              <div className="sm-card__rows">
                {NEEDS.map((n) => (
                  <div key={n.name} className="sm-crow">
                    <StatusDot status={n.status} />
                    <span className="sm-crow__text">
                      <span className="sm-crow__name">{n.name}</span>
                      <span className="sm-crow__ask">{n.ask}</span>
                    </span>
                    <Pill tone={n.status}>{n.tag}</Pill>
                  </div>
                ))}
              </div>
              <div className="sm-card__foot">
                <span className="sm-btn sm-btn--fill" data-target="open-todo">
                  Open Todo
                </span>
              </div>
            </div>

          </div>
        </div>
      </div>
      <Composer />
      <ProjectBar projects={PROJECTS} selected="Shephrd" />
    </div>
  )
}

/* ------------------------------------------------------------------ todo */

type Row = { name: string; status: Status; branch?: string; wave?: string; done?: number; total?: number; pr?: string; ask?: string }

const WORKING: Row[] = [
  { name: 'Onboarding revamp', status: 'working', branch: 'feat/onboarding', wave: 'Wave 2/3', done: 3, total: 5 },
  { name: 'Realtime news source', status: 'working', branch: 'feat/realtime-news', wave: 'Wave 1/1', done: 2, total: 3 },
]

function Progress({ done, total }: { done: number; total: number }) {
  return (
    <span className="sm-prog">
      <span className="sm-prog__track">
        <span className="sm-prog__fill" style={{ width: `${(done / total) * 100}%` }} />
      </span>
      <span className="sm-prog__n">
        {done}/{total}
      </span>
    </span>
  )
}

function SessionRow({ r }: { r: Row }) {
  return (
    <div className="sm-srow">
      <StatusDot status={r.status} />
      <span className="sm-srow__body">
        <span className="sm-srow__name">{r.name}</span>
        <span className="sm-srow__meta">
          {r.branch && <span className="sm-mono sm-srow__branch">{r.branch}</span>}
          {r.pr && (
            <Pill tone="review" icon="pr">
              {r.pr}
            </Pill>
          )}
        </span>
      </span>
      {r.total ? <Progress done={r.done!} total={r.total} /> : null}
      <Chevron />
    </div>
  )
}

export function TodoScreen() {
  return (
    <div className="sm-app">
      <ProjectHeader title="Shephrd" agent={{ text: 'Agent working', tone: 'working' }} mode="todo" todo={6} needs={2} scrolled={false} />
      <div className="sm-scroll sm-scroll--todo">
        <div className="sm-needs">
          <div className="sm-needs__head">
            <span className="sm-needs__title">Needs you</span>
            <span className="sm-needs__count">2</span>
          </div>
          <div className="sm-needs__item">
            <div className="sm-needs__top">
              <StatusDot status="needs" />
              <span className="sm-needs__name">Stream backoff</span>
              <Pill tone="needs">Question</Pill>
            </div>
            <p className="sm-needs__ask">“Cap reconnect retries at 5 or 10? 10 rides out a deploy, 5 alerts sooner.”</p>
            <div className="sm-needs__meta">
              <span className="sm-mono">feat/stream-backoff</span>
              <span className="sm-needs__ago">4 min</span>
            </div>
          </div>
          <div className="sm-needs__item">
            <div className="sm-needs__top">
              <StatusDot status="needs" />
              <span className="sm-needs__name">Docs sweep</span>
              <Pill tone="needs">Blocked</Pill>
            </div>
            <p className="sm-needs__ask">“I need a Mintlify API key to publish the preview.”</p>
            <div className="sm-needs__meta">
              <span className="sm-mono">docs/sweep</span>
              <span className="sm-needs__ago">22 min</span>
            </div>
          </div>
          <div className="sm-needs__foot">
            <span>Answer in Chat: the Workspace agent passes it on.</span>
          </div>
        </div>

        <Section title="Working" count={2}>
          {WORKING.map((r) => (
            <SessionRow key={r.name} r={r} />
          ))}
        </Section>
        <Section title="Ready for review" count={1}>
          <SessionRow r={{ name: 'Pairing QR v2', status: 'review', pr: '#421 open' }} />
        </Section>
        <Section title="Idle" count={1}>
          <SessionRow r={{ name: 'Sidebar ACP integration', status: 'idle', branch: 'claude-sidebar-acpx' }} />
        </Section>
        <div className="sm-done">
          <Check size={15} strokeWidth={2.5} />
          <span>Done</span>
          <span className="sm-done__n">4</span>
          <ChevronDown size={15} strokeWidth={2.5} className="sm-done__chev" />
        </div>
      </div>
      <ProjectBar projects={PROJECTS} selected="Shephrd" />
    </div>
  )
}

/* --------------------------------------------------------------- pairing */

export function PairScreen() {
  return (
    <div className="sm-app sm-pair">
      <div className="sm-pair__hero">
        <Mark size={84} tile radius={19} />
        <div className="sm-pair__title">Pair with your Mac</div>
        <p className="sm-pair__lede">Shephrd on your phone talks to Shephrd on your Mac over the same Wi‑Fi.</p>
      </div>

      <div className="sm-pair__found">
        <Check size={14} strokeWidth={3} />
        Pairing link read from the QR code
      </div>
      <div className="sm-group sm-group--form">
        <div className="sm-kv">
          <span>Mac</span>
          <span className="sm-mono">192.168.1.194:4849</span>
        </div>
        <div className="sm-kv">
          <span>Code</span>
          <span className="sm-mono sm-kv__strong">HNFD‑BM17‑YX</span>
        </div>
        <div className="sm-kv">
          <span>Certificate</span>
          <span className="sm-kv__pin">
            <Lock size={12} strokeWidth={2.5} />
            <span className="sm-mono">dc86…ed22</span>
          </span>
        </div>
      </div>
      <div className="sm-label">This phone</div>
      <div className="sm-group sm-group--form">
        <div className="sm-kv sm-kv--field">
          <span>iPhone 17</span>
        </div>
      </div>
      <p className="sm-foot sm-pair__note">
        The connection is pinned to this Mac’s certificate. Your phone can read projects and message the Workspace agent; closing, merging and spawning stay on the Mac.
      </p>

      <div className="sm-pair__actions">
        <span className="sm-btn sm-btn--fill sm-btn--large">Pair</span>
        <span className="sm-btn sm-btn--plain">
          <ScanLine size={17} strokeWidth={2.25} />
          Scan a different code
        </span>
      </div>
      <p className="sm-pair__how">On the Mac: Shephrd → Settings → Phone → Pair a phone.</p>
    </div>
  )
}

/* ------------------------------------------------------------- add sheet */

const KNOWN = [
  { name: 'ledgerly', path: '~/Documents/code/ledgerly' },
  { name: 'lumen-web', path: '~/code/lumen-web' },
]

export function AddSheetScreen() {
  return (
    <>
      <div className="sm-behind">
        <span className="sm-dim" />
        <ChatScreen covered />
      </div>
      <div className="sm-sheet">
        <span className="sm-sheet__grabber" />
        <div className="sm-sheet__nav">
          <span />
          <span className="sm-sheet__title">Add a project</span>
          <span className="sm-sheet__done">Done</span>
        </div>
        <div className="sm-sheet__body">
          <div className="sm-label">Bring back</div>
          <div className="sm-group">
            {KNOWN.map((k) => (
              <div key={k.name} className="sm-known">
                <ProjectIcon name={k.name} size={36} />
                <span className="sm-known__text">
                  <span className="sm-known__name">{k.name}</span>
                  <span className="sm-known__path sm-mono">{k.path}</span>
                </span>
                <span className="sm-btn sm-btn--tint sm-btn--small">
                  <RotateCcw size={13} strokeWidth={2.5} />
                  Reopen
                </span>
              </div>
            ))}
          </div>
          <p className="sm-foot">Projects that had a Workspace on your Mac and aren’t open now.</p>

          <div className="sm-label">New project</div>
          <div className="sm-group">
            <div className="sm-path">
              <Folder size={17} strokeWidth={2.25} />
              <span className="sm-mono sm-path__text">
                ~/code/ember<span className="sm-caret" />
              </span>
            </div>
          </div>
          <p className="sm-foot">A git repo that already exists in your home folder on the Mac. Shephrd doesn’t clone or create repos from your phone.</p>
          <span className="sm-btn sm-btn--fill sm-btn--large sm-sheet__go">
            Open on my Mac
          </span>
        </div>
      </div>
    </>
  )
}
