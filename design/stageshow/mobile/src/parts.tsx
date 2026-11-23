import type { CSSProperties, ReactNode } from 'react'
import { ArrowUp, ChevronRight, Ellipsis, GitMerge, GitPullRequest, Plus } from 'lucide-react'

// Shared pieces of the Shephrd iPhone redesign. Every size is in iOS points:
// the Phone draws its screen at 402 x 874pt and the stage shows it 1:1.
// Each component maps to one SwiftUI view named in README.md (Component specs).

/** The real Shephrd mark (design/stageshow/mobile/ref/shephrd-mark.svg):
 * a crook sheltering three dots. `tile` draws the app icon (evergreen ground,
 * ivory crook, lime dots); otherwise the crook takes currentColor. */
export function Mark({ size, tile, radius }: { size: number; tile?: boolean; radius?: number }) {
  const crook = 'M8 104V58C8 26 30 8 64 8C96 8 120 32 120 64V72H96V64C96 45 83 32 64 32C44 32 32 42 32 60V104Z'
  if (tile) {
    return (
      <svg className="sm-mark" width={size} height={size} viewBox="0 0 1024 1024" aria-hidden style={{ borderRadius: radius ?? size * 0.225 }}>
        <rect width="1024" height="1024" fill="#173F38" />
        <g transform="translate(128 152) scale(6)">
          <path fill="#F4F1DE" d={crook} />
          <circle cx="52" cy="100" r="10" fill="#C7E88B" />
          <circle cx="82" cy="100" r="10" fill="#C7E88B" />
          <circle cx="112" cy="100" r="10" fill="#C7E88B" />
        </g>
      </svg>
    )
  }
  return (
    <svg className="sm-mark" width={size} height={size} viewBox="0 0 128 128" aria-hidden>
      <g transform="translate(0 4)" fill="currentColor">
        <path d={crook} />
        <circle cx="52" cy="100" r="10" className="sm-mark__dot" />
        <circle cx="82" cy="100" r="10" className="sm-mark__dot" />
        <circle cx="112" cy="100" r="10" className="sm-mark__dot" />
      </g>
    </svg>
  )
}

// Monogram tiles: the app's ProjectIcon (initials on a colour from the name).
// The redesign keeps the seam but draws from six muted, evergreen-friendly
// hues instead of the full hue wheel, so the bar reads as one family.
const TILE_HUES = ['#3F6B5F', '#7A5B3C', '#4C5D84', '#7A4C5C', '#5F6F3B', '#3D6878']
export function tileColor(name: string) {
  let h = 2166136261
  for (const c of name.toLowerCase()) h = Math.imul(h ^ c.charCodeAt(0), 16777619) >>> 0
  return TILE_HUES[h % TILE_HUES.length]
}
export function initials(name: string) {
  const words = name.split(/[^A-Za-z0-9]+/).filter(Boolean)
  return (words.length >= 2 ? words[0][0] + words[1][0] : (words[0] ?? name).slice(0, 2)).toUpperCase()
}

export function ProjectIcon({ name, size = 44, color }: { name: string; size?: number; color?: string }) {
  return (
    <span className="sm-picon" style={{ width: size, height: size, borderRadius: size * 0.27, background: color ?? tileColor(name), fontSize: size * 0.38 }}>
      {initials(name)}
    </span>
  )
}

export type Status = 'needs' | 'working' | 'review' | 'idle' | 'done'

/** StatusDot: 8pt, in the status colour. Working adds a 3pt soft halo. */
export function StatusDot({ status }: { status: Status }) {
  return <span className="sm-dot" data-s={status} aria-hidden />
}

/** Chip / Pill: a tinted capsule, 22pt tall. tone picks the status colour. */
export function Pill({ tone = 'neutral', icon, mono, children }: { tone?: Status | 'neutral' | 'merged' | 'accent'; icon?: 'pr' | 'merged'; mono?: boolean; children: ReactNode }) {
  return (
    <span className="sm-pill" data-tone={tone} data-mono={mono || undefined}>
      {icon === 'pr' && <GitPullRequest size={12} strokeWidth={2.25} />}
      {icon === 'merged' && <GitMerge size={12} strokeWidth={2.25} />}
      <span>{children}</span>
    </span>
  )
}

export type Project = { name: string; needs?: boolean }

/** ProjectBar: three tiles to the width (134pt each), "+" last. */
export function ProjectBar({ projects, selected, offset = 0 }: { projects: Project[]; selected: string; offset?: number }) {
  const tiles = [...projects.map((p) => ({ ...p, add: false })), { name: 'Add', add: true, needs: false }]
  return (
    <nav className="sm-bar">
      <div className="sm-bar__track" style={{ transform: `translateX(${-offset * 134}px)` }}>
        {tiles.map((p) => (
          <span key={p.name} className="sm-tile" data-on={p.name === selected || undefined} data-target={p.add ? 'add' : `tile-${p.name}`}>
            <span className="sm-tile__icon">
              {p.add ? (
                <span className="sm-tile__add">
                  <Plus size={20} strokeWidth={2.25} />
                </span>
              ) : (
                <ProjectIcon name={p.name} size={44} />
              )}
              {p.needs && <span className="sm-tile__needs" aria-label="needs you" />}
            </span>
            <span className="sm-tile__name">{p.name}</span>
          </span>
        ))}
      </div>
    </nav>
  )
}

/** The project page header: title, live + agent line, the ⋯ menu, Chat/Todo. */
export function ProjectHeader({ title, agent, mode, todo, needs, scrolled = true }: { title: string; agent: { text: string; tone: Status }; mode: 'chat' | 'todo'; todo: number; needs: number; scrolled?: boolean }) {
  return (
    <header className="sm-head" data-scrolled={scrolled || undefined}>
      <div className="sm-nav">
        <span className="sm-nav__side" />
        <div className="sm-nav__title">
          <span className="sm-nav__name">{title}</span>
          <span className="sm-nav__sub">
            <span className="sm-live" />
            Live
            <span className="sm-nav__sep">·</span>
            <span data-tone={agent.tone}>{agent.text}</span>
          </span>
        </div>
        <span className="sm-nav__side sm-nav__side--end">
          <span className="sm-circle" data-target="menu">
            <Ellipsis size={18} strokeWidth={2.5} />
          </span>
        </span>
      </div>
      <div className="sm-seg" data-mode={mode}>
        <span className="sm-seg__thumb" />
        <span className="sm-seg__opt" data-on={mode === 'chat' || undefined} data-target="seg-chat">
          Chat
        </span>
        <span className="sm-seg__opt" data-on={mode === 'todo' || undefined} data-target="seg-todo">
          Todo
          {/* Needs-you count in amber when anything waits on you, else the open count */}
          <span className="sm-seg__count" data-needs={needs > 0 || undefined}>{needs > 0 ? needs : todo}</span>
        </span>
      </div>
    </header>
  )
}

export function Composer({ draft }: { draft?: string }) {
  return (
    <div className="sm-composer">
      <div className="sm-composer__field" data-filled={draft ? true : undefined}>
        <span className="sm-composer__text">{draft || 'Message the Workspace agent'}</span>
        <span className="sm-composer__send">
          <ArrowUp size={18} strokeWidth={2.75} />
        </span>
      </div>
    </div>
  )
}

export function Chevron() {
  return <ChevronRight className="sm-chev" size={15} strokeWidth={2.5} />
}

export function Section({ title, count, children, style }: { title: string; count?: number; children: ReactNode; style?: CSSProperties }) {
  return (
    <section className="sm-sec" style={style}>
      <div className="sm-sec__head">
        <span>{title}</span>
        {count !== undefined && <span className="sm-sec__count">{count}</span>}
      </div>
      <div className="sm-group">{children}</div>
    </section>
  )
}
