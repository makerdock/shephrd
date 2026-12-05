import { Phone, Stage, Window } from '@kit'
import { Check, ChevronRight, Ellipsis, KeyRound, Lock, Smartphone } from 'lucide-react'
import { KEYS, type Row } from './data'
import './mock.css'

const sets = KEYS.filter((k) => k.set === true)
const unknown = KEYS.filter((k) => k.set === null)
const missing = KEYS.filter((k) => k.set === false)

/* ---------- Mac: before (the shipped page) ---------- */
function OldRow({ k }: { k: Row }) {
  const badge = k.set === true ? ['Set ' + (k.hint ?? ''), 'ok'] : k.set === false ? ['Not set', 'off'] : ['Unknown', 'warn']
  return (
    <div className="kb-row">
      <div className="kb-top">
        <div>
          <b className="kb-t">{k.title}</b> {k.name && <span className="kb-mono">{k.name}</span>}
          <div className="kb-caps">{k.used.map((u) => <span key={u} className="kb-cap">{u}</span>)}</div>
        </div>
        <span className={`kb-badge kb-badge--${badge[1]}`}>{badge[0]}</span>
      </div>
      <div className="kb-d">{k.set ? `${k.where} · changed ${k.changed}` : 'Looked for in Server environment and 2 more'}</div>
      {k.note && <div className="kb-n">{k.note}</div>}
      {(k.set === true || k.set === false) && <div className="kb-btns"><span className="kb-b">{k.set ? 'Replace…' : 'Set…'}</span>{k.remove && <span className="kb-b">Remove</span>}</div>}
    </div>
  )
}
export function MacBefore() {
  return (
    <Stage width={680} height={1560} theme="dark" palette="mono" fidelity="realistic" className="mk">
      {() => (
        <Window title="Settings" className="kx-win">
          <div className="kb">
            <h1>Keys &amp; secrets</h1>
            <p className="sh-faint sh-small">Every key this server uses. Values are write-only: they go to the server once and never come back.</p>
            <h2>Keys <span className="sh-faint sh-small">5 of 12 set</span></h2>
            <div className="kb-card">{KEYS.map((k) => <OldRow key={k.title} k={k} />)}</div>
            <h2>Paired devices <span className="sh-faint sh-small">0</span></h2>
            <div className="kb-card sh-faint sh-small">No phone or Mac is paired. Pair one in Settings → Phone.</div>
          </div>
        </Window>
      )}
    </Stage>
  )
}

/* ---------- Mac: after ---------- */
const Dot = ({ s }: { s: boolean | null }) => (
  <span className={`ka-ic ka-ic--${s === true ? 'ok' : s === null ? 'warn' : 'off'}`}>{s === true ? <Check size={13} strokeWidth={3} /> : s === null ? '?' : null}</span>
)

function SetRow({ k, editing }: { k: Row; editing?: boolean }) {
  return (
    <div className="ka-row">
      <Dot s />
      <div className="ka-main">
        <div className="ka-line"><b>{k.title}</b>{k.name && <span className="ka-mono">{k.name}</span>}</div>
        <div className="ka-used">Used by {k.used.join(', ')}</div>
        <div className="ka-where">{k.where}{k.changed && <> · changed {k.changed}</>}</div>
        {k.note && <div className="ka-note">{k.note}</div>}
        {editing && (
          <div className="ka-edit">
            <div className="ka-field"><Lock size={12} /><span>New value (replaces the current one)</span></div>
            <span className="ka-btn ka-btn--solid">Save</span><span className="ka-btn">Cancel</span>
          </div>
        )}
      </div>
      {k.hint && <span className="ka-hint">{k.hint}</span>}
      {!editing && <span className="ka-btn">Replace…</span>}
      <span className="ka-more"><Ellipsis size={15} /></span>
    </div>
  )
}
function UnknownRow({ k }: { k: Row }) {
  return (
    <div className="ka-row">
      <Dot s={null} />
      <div className="ka-main">
        <div className="ka-line"><b>{k.title}</b>{k.name && <span className="ka-mono">{k.name}</span>}</div>
        <div className="ka-used">Used by {k.used.join(', ')}</div>
        <div className="ka-note ka-note--warn">{k.note}</div>
      </div>
      <span className="ka-pill ka-pill--warn">Can’t tell</span>
    </div>
  )
}
function MissingRow({ k }: { k: Row }) {
  return (
    <div className="ka-row ka-row--miss">
      <Dot s={false} />
      <div className="ka-main">
        <div className="ka-line"><b>{k.title}</b>{k.name && <span className="ka-mono">{k.name}</span>}</div>
        <div className="ka-used">Without it: {k.breaks.charAt(0).toLowerCase() + k.breaks.slice(1)}</div>
        {k.note && <div className="ka-note">{k.note}</div>}
      </div>
      {k.note?.startsWith('Set in the server') || k.note?.startsWith('Your own') ? <span className="ka-pill">Managed elsewhere</span> : <span className="ka-btn ka-btn--accent">Set…</span>}
    </div>
  )
}
const Group = ({ title, n, tone, children }: { title: string; n: number; tone?: string; children: React.ReactNode }) => (
  <section className="ka-group">
    <div className="ka-gh"><span className={`ka-gd ka-gd--${tone ?? 'off'}`} /><b>{title}</b><span className="sh-faint">{n}</span></div>
    <div className="ka-card">{children}</div>
  </section>
)
function Summary({ phone }: { phone?: boolean }) {
  const t = KEYS.length
  return (
    <div className={`ka-sum${phone ? ' ka-sum--phone' : ''}`}>
      <div className="ka-sum-n"><b>{sets.length}</b> of {t} set</div>
      <div className="ka-meter">
        <i className="ok" style={{ flex: sets.length }} /><i className="warn" style={{ flex: unknown.length }} /><i className="off" style={{ flex: missing.length }} />
      </div>
      <div className="ka-legend"><span className="ok">{sets.length} set</span><span className="warn">{unknown.length} can’t tell</span><span>{missing.length} not set</span></div>
    </div>
  )
}
export function MacAfter({ editing }: { editing?: boolean }) {
  return (
    <Stage width={680} height={editing ? 330 : 1420} theme="dark" palette="mono" fidelity="realistic" className="mk">
      {() => (
        <Window title="Settings" className="kx-win">
          <div className="ka">
            <div className="ka-head">
              <div><h1>Keys &amp; secrets</h1><p>Every key this server uses. Values are write-only: they go to the server once and never come back.</p></div>
            </div>
            {editing ? (
              <Group title="Set" n={sets.length} tone="ok"><SetRow k={sets[1]} editing /></Group>
            ) : (
              <>
                <Summary />
                <Group title="Set" n={sets.length} tone="ok">{sets.map((k) => <SetRow key={k.title} k={k} />)}</Group>
                <Group title="Can’t tell" n={unknown.length} tone="warn">{unknown.map((k) => <UnknownRow key={k.title} k={k} />)}</Group>
                <Group title="Not set" n={missing.length}>{missing.map((k) => <MissingRow key={k.title} k={k} />)}</Group>
                <section className="ka-group">
                  <div className="ka-gh"><b>Paired devices</b><span className="sh-faint">0</span></div>
                  <div className="ka-empty"><Smartphone size={18} /><div><b>No phone or Mac is paired</b><span>Pair one in Settings → Phone to see these keys from your iPhone.</span></div></div>
                </section>
              </>
            )}
          </div>
        </Window>
      )}
    </Stage>
  )
}

/* ---------- iPhone ---------- */
function PhoneFrame({ children }: { children: React.ReactNode }) {
  return (
    <Stage width={452} height={924} theme="dark" initial={{}} className="mk kp">
      {() => <Phone width={428} dark time="9:41" className="kp-phone">{children}</Phone>}
    </Stage>
  )
}
const Nav = () => <div className="kp-nav"><span className="kp-back">‹</span><b>Keys &amp; secrets</b><span /></div>

export function PhoneBefore() {
  return (
    <PhoneFrame>
      <div className="kp-screen"><Nav />
        <div className="kp-oh">Keys · 4 of 5 set</div>
        <div className="kp-ol">{KEYS.slice(0, 5).map((k, i) => (
          <div key={k.title} className="kp-or"><div className="kp-or-t"><span>{k.title}</span><span className={i === 2 ? 'sh-faint' : 'sh-ok'}>{i === 2 ? 'Not set' : 'Set'}</span></div><div className="sh-faint">{k.used.join(' · ')}</div><div className="sh-faint sh-small">{k.where} · changed {k.changed}</div></div>
        ))}</div>
      </div>
    </PhoneFrame>
  )
}
function PRow({ k }: { k: Row }) {
  const s = k.set
  return (
    <div className={`kp-row${s === false ? ' kp-row--miss' : ''}`}>
      <Dot s={s} />
      <div className="kp-main">
        <div className="kp-t">{k.title}</div>
        <div className="kp-u">{s === false ? 'Without it: ' + k.breaks.charAt(0).toLowerCase() + k.breaks.slice(1) : k.used.join(' · ')}</div>
        {s === true && <div className="kp-w">{k.where} · {k.changed}</div>}
        {s === null && <div className="kp-w kp-w--warn">Couldn’t ask Instabox</div>}
      </div>
      <span className={`kp-st kp-st--${s === true ? 'ok' : s === null ? 'warn' : 'off'}`}>{s === true ? 'Set' : s === null ? 'Unknown' : 'Not set'}</span>
    </div>
  )
}
export function PhoneAfter() {
  const show = [sets[0], sets[2], sets[4], unknown[0], missing[1]]
  return (
    <PhoneFrame>
      <div className="kp-screen"><Nav />
        <Summary phone />
        <div className="kp-gh"><span className="ka-gd ka-gd--ok" />Set<span className="sh-faint">{sets.length}</span></div>
        <div className="kp-card">{show.slice(0, 3).map((k) => <PRow key={k.title} k={k} />)}</div>
        <div className="kp-gh"><span className="ka-gd ka-gd--warn" />Can’t tell<span className="sh-faint">{unknown.length}</span></div>
        <div className="kp-card"><PRow k={show[3]} /></div>
        <div className="kp-gh"><span className="ka-gd" />Not set<span className="sh-faint">{missing.length}</span></div>
        <div className="kp-card">{show.slice(4).map((k) => <PRow key={k.title} k={k} />)}</div>
        <div className="kp-foot"><Lock size={12} />Read-only here. Set, replace, remove and revoke on the Mac: Settings → Keys.</div>
      </div>
    </PhoneFrame>
  )
}
