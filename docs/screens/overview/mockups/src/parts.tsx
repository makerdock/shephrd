import { Bar } from '@kit'
import type { ReactNode } from 'react'

// Faux Shephrd parts drawn after the app's own SwiftUI (Theme.swift colours, NeedsYouCard, the sidebar).
// Real words only where the direction is about them; the rest is bars.

export type Project = { id: string; name: string; mono: string; hue: string }
export const P: Record<string, Project> = {
  ca: { id: 'ca', name: 'capacitr-app', mono: 'CA', hue: '#9b4fb0' },
  sh: { id: 'sh', name: 'shephrd', mono: 'SH', hue: '#2f7d5b' },
  lv: { id: 'lv', name: 'levanto', mono: 'LV', hue: '#b8642a' },
  wf: { id: 'wf', name: 'wallet-fe', mono: 'WF', hue: '#3a63b8' },
}

export function Logo({ p, size = 20 }: { p: Project; size?: number }) {
  return (
    <span className="sh-logo" style={{ width: size, height: size, background: p.hue, fontSize: size * 0.42, borderRadius: size * 0.26 }}>
      {p.mono}
    </span>
  )
}

export function Sidebar() {
  return (
    <div className="sh-side">
      <div className="sh-side-row sh-side-row--on">
        <span className="sh-glyph">▦</span>
        <span>Overview</span>
        <span className="sh-badge">5</span>
      </div>
      <div className="sh-side-h">Today with agents</div>
      <div className="sh-side-row sh-dim"><Bar w={70} h={5} tone={2} /></div>
      <div className="sh-side-h">Workspaces</div>
      {Object.values(P).map((p, i) => (
        <div key={p.id} className="sh-side-row">
          <Logo p={p} size={18} />
          <span>{p.name}</span>
          {i < 3 && <span className="sh-badge sh-badge--quiet">{[2, 2, 1][i]}</span>}
        </div>
      ))}
    </div>
  )
}

/** The right panel's Needs-you card (NeedsYouCard): header with n/N and paging, title, age, summary, a body, footer. */
export function NeedsCard({
  index, count, title, age, summary, children, footer, compact,
}: { index: number; count: number; title: string; age: string; summary?: number[]; children?: ReactNode; footer: ReactNode; compact?: boolean }) {
  return (
    <div className={`sh-card${compact ? ' sh-card--compact' : ''}`}>
      <div className="sh-card-h">
        <b>Needs you</b>
        <span className="sh-faint">{index}/{count}</span>
        <span className="sh-grow" />
        <span className="sh-ic">⌃</span><span className="sh-ic">⌄</span><span className="sh-ic">···</span><span className="sh-ic">✕</span>
      </div>
      <div className="sh-card-b">
        <div className="sh-card-t">{title}</div>
        <div className="sh-faint sh-small">{age}</div>
        {summary && <div className="sh-lines">{summary.map((w, i) => <Bar key={i} w={w} h={5} tone={2} />)}</div>}
        {children}
      </div>
      <div className="sh-card-f">{footer}</div>
    </div>
  )
}

export const Options = ({ who, opts }: { who: string; opts: string[] }) => (
  <div className="sh-opts">
    <div className="sh-asks"><i />{who} asks</div>
    {opts.map((o) => <div key={o} className="sh-opt">{o}</div>)}
  </div>
)

export const PRMini = ({ title, num }: { title: string; num: string }) => (
  <div className="sh-pr">
    <div className="sh-pr-t">{title}</div>
    <div className="sh-pr-m"><span className="sh-ok">⑂</span> {num} <span className="sh-ok">+104</span> <span className="sh-bad">−18</span></div>
    <span className="sh-checks">● Checks passing</span>
  </div>
)

export const Footer = ({ merge, open }: { merge?: boolean; open?: boolean }) => (
  <>
    <span className="sh-ic sh-ic--sq">↗</span>
    <span className="sh-grow" />
    <span className="sh-btn">Dismiss <span className="sh-faint">⌄</span></span>
    {merge && <span className="sh-btn sh-btn--primary">🔒 Merge</span>}
    {open && <span className="sh-btn sh-btn--primary">Open</span>}
  </>
)

export type Std = { p: Project; name: string; ws?: boolean; status: 'needs' | 'working' | 'idle' | 'done'; line: string; ago: string; prs?: string[]; open?: boolean }

export const STANDUPS: Std[] = [
  { p: P.ca, name: 'Coinbase schema fix', status: 'needs', line: 'Waiting on you: backfill the 41,208 old rows, or only new writes?', ago: '18m', prs: ['#2481'], open: true },
  { p: P.sh, name: 'Overview redesign', status: 'needs', line: 'Plan ready for review: one vertical page, no carousel', ago: '4m' },
  { p: P.ca, name: 'Share links staging', status: 'working', line: 'Wave 2 of 3: two Workers on the preview API', ago: '1m', prs: ['#2477', '#2479'] },
  { p: P.lv, name: 'Gate verdicts', status: 'working', line: 'Writing the verdict table migration', ago: '6m' },
  { p: P.sh, name: 'Workspace agent', ws: true, status: 'working', line: 'Watching 4 Sessions; nothing new since 10:20', ago: '9m' },
  { p: P.wf, name: 'Wallet connect retry', status: 'done', line: 'Merged #318; ready to close', ago: '2h', prs: ['#318'] },
  { p: P.ca, name: 'Candle chart polish', status: 'idle', line: 'Idle since the PR went up', ago: '1d' },
]

const STATUS = { needs: ['Needs you', 'var(--sh-warn)'], working: ['Working', 'var(--sh-accent)'], idle: ['Idle', 'var(--sh-faint)'], done: ['Done', 'var(--sh-ok)'] } as const

export function Status({ s }: { s: Std['status'] }) {
  const [t, c] = STATUS[s]
  return <span className="sh-status" style={{ color: c }}><i style={{ background: c }} />{t}</span>
}

/** One compact standup row: logo, agent, one-line status, PR chips, status, last active, disclosure. */
export function StandupRow({ s, showProject = true, expanded }: { s: Std; showProject?: boolean; expanded?: boolean }) {
  return (
    <div className={`sh-row${expanded ? ' sh-row--open' : ''}`}>
      <div className="sh-row-main">
        <span className="sh-chev">{expanded ? '⌄' : '›'}</span>
        {showProject && <Logo p={s.p} size={18} />}
        <span className={`sh-pill${s.ws ? ' sh-pill--ws' : ''}`}>{s.name}</span>
        <span className="sh-row-line">{s.line}</span>
        {s.prs?.map((n) => <span key={n} className="sh-prchip">⑂ {n}</span>)}
        <Status s={s.status} />
        <span className="sh-faint sh-small sh-ago">{s.ago}</span>
      </div>
      {expanded && (
        <div className="sh-row-detail">
          <div><div className="sh-cap">Done since last standup</div><Bar w={64} h={5} tone={3} /><Bar w={48} h={5} tone={3} /></div>
          <div><div className="sh-cap">Doing now</div><Bar w={70} h={5} tone={3} /></div>
          <div><div className="sh-cap sh-warn">Blocked / needs you</div><span className="sh-small">Backfill or new writes only</span></div>
          <div className="sh-branch">fleet/coinbase-schema</div>
        </div>
      )}
    </div>
  )
}

export const SectionH = ({ title, count, right }: { title: string; count: number; right?: ReactNode }) => (
  <div className="sh-sec-h"><b>{title}</b><span className={title === 'Needs you' ? 'sh-badge' : 'sh-faint'}>{count}</span><span className="sh-grow" />{right}</div>
)

export const GroupH = ({ p, n, extra }: { p: Project; n: number; extra?: string }) => (
  <div className="sh-group-h"><Logo p={p} size={18} /><b>{p.name}</b><span className="sh-faint">{extra ?? `${n} waiting`}</span></div>
)
