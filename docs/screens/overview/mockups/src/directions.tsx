import { Stage, Window, Phone } from '@kit'
import { Footer, GroupH, Logo, NeedsCard, Options, P, PRMini, SectionH, Sidebar, STANDUPS, StandupRow } from './parts'
import './mock.css'

// Three directions for the Overview page, at the Mac window's real size, cropped to the content.

const ByProject = () => (
  <>
    <div>
      <GroupH p={P.ca} n={2} />
      <NeedsCard index={1} count={2} title="Backfill the 41,208 old rows, or only fix new writes?" age="18 minutes ago" summary={[88, 60]} footer={<Footer />}>
        <Options who="Coinbase schema fix" opts={['Backfill old rows', 'New writes only']} />
      </NeedsCard>
    </div>
    <div>
      <GroupH p={P.sh} n={2} />
      <NeedsCard index={1} count={2} title="fix(mac): calm Identity layout while keyboard is open" age="2 hours ago" summary={[92, 70]} footer={<Footer merge />}>
        <PRMini title="fix(mac): calm Identity layout" num="shephrd#24" />
      </NeedsCard>
    </div>
    <div>
      <GroupH p={P.lv} n={1} />
      <NeedsCard index={1} count={1} title="Gate verdicts is done" age="50 minutes ago" summary={[84, 52]} footer={<Footer open />} />
    </div>
  </>
)

const Header = ({ sub }: { sub: string }) => (
  <div className="sh-page-h"><b>Overview</b><span className="sh-faint">{sub}</span></div>
)

/** A: one column. Needs you grouped by project (the right panel's paged card per project, in a grid), then a compact Standups list. */
export function DirA() {
  return (
    <Stage width={1100} height={760} theme="dark" palette="mono" fidelity="realistic" className="mk">
      {() => (
        <Window sidebar={<Sidebar />} sidebarWidth={232} className="sh-win">
          <div className="sh-page">
            <Header sub="4 projects · 7 active agents" />
            <SectionH title="Needs you" count={5} />
            <div className="sh-grid3"><ByProject /></div>
            <SectionH title="Standups" count={7} right={<span className="sh-ic">↻</span>} />
            <div className="sh-list">
              {STANDUPS.map((s, i) => <StandupRow key={i} s={s} expanded={i === 0} />)}
            </div>
          </div>
        </Window>
      )}
    </Stage>
  )
}

/** B: two columns, as the Workspace tab: Standups is the main column, Needs you is the right column (same cards, grouped). */
export function DirB() {
  return (
    <Stage width={1100} height={760} theme="dark" palette="mono" fidelity="realistic" className="mk">
      {() => (
        <Window sidebar={<Sidebar />} sidebarWidth={232} className="sh-win">
          <div className="sh-split">
            <div className="sh-page">
              <Header sub="4 projects · 7 active agents" />
              <SectionH title="Standups" count={7} right={<span className="sh-ic">↻</span>} />
              <div className="sh-list">
                {STANDUPS.map((s, i) => <StandupRow key={i} s={s} expanded={i === 0} />)}
              </div>
            </div>
            <div className="sh-rail">
              <SectionH title="Needs you" count={5} />
              <ByProject />
            </div>
          </div>
        </Window>
      )}
    </Stage>
  )
}

/** C: one section per project: its Needs-you card on the right, its agents' standup rows on the left. */
export function DirC() {
  const sec = (p: typeof P.ca, card: JSX.Element | null) => (
    <div className="sh-proj">
      <div className="sh-proj-h"><Logo p={p} size={22} /><b>{p.name}</b><span className="sh-faint">{STANDUPS.filter((s) => s.p === p).length} agents</span></div>
      <div className="sh-proj-b">
        <div className="sh-list">{STANDUPS.filter((s) => s.p === p).map((s, i) => <StandupRow key={i} s={s} showProject={false} />)}</div>
        {card}
      </div>
    </div>
  )
  return (
    <Stage width={1100} height={760} theme="dark" palette="mono" fidelity="realistic" className="mk">
      {() => (
        <Window sidebar={<Sidebar />} sidebarWidth={232} className="sh-win">
          <div className="sh-page">
            <Header sub="5 need you · 7 active agents" />
            {sec(P.ca, <NeedsCard compact index={1} count={2} title="Backfill the 41,208 old rows, or only fix new writes?" age="18 minutes ago" footer={<Footer />}><Options who="Coinbase schema fix" opts={['Backfill old rows', 'New writes only']} /></NeedsCard>)}
            {sec(P.sh, <NeedsCard compact index={1} count={2} title="fix(mac): calm Identity layout while keyboard is open" age="2 hours ago" footer={<Footer merge />}><PRMini title="fix(mac): calm Identity layout" num="shephrd#24" /></NeedsCard>)}
            {sec(P.lv, null)}
          </div>
        </Window>
      )}
    </Stage>
  )
}

/** The chosen direction on the iPhone: the same order, one column. */
export function Phone_() {
  return (
    <Stage width={420} height={860} theme="dark" palette="mono" fidelity="realistic" className="mk mk-phone">
      {() => (
        <Phone width={400} dark>
          <div className="ph">
            <div className="ph-h"><span className="ph-live">● Live</span><div><b>Overview</b><div className="sh-faint sh-small">4 projects · 7 active agents</div></div><span>···</span></div>
            <SectionH title="Needs you" count={5} />
            <GroupH p={P.ca} n={2} />
            <div className="ph-card">
              <div className="ph-row"><span className="sh-warn">●</span><span className="sh-pill">Coinbase schema fix</span><span className="sh-faint sh-small">18m</span></div>
              <div className="ph-t">Backfill the 41,208 old rows, or only fix new writes?</div>
              <div className="ph-acts"><span className="sh-btn">Reply</span><span className="sh-btn sh-btn--primary">Open</span></div>
              <div className="ph-sep" />
              <div className="ph-row"><span className="sh-accent">⑂</span><span className="sh-pill">Share links staging</span><span className="sh-faint sh-small">1h</span></div>
              <div className="ph-t">feat: share links preview API</div>
            </div>
            <GroupH p={P.sh} n={2} />
            <div className="ph-card">
              <div className="ph-row"><span className="sh-accent">▤</span><span className="sh-pill">Overview redesign</span><span className="sh-faint sh-small">4m</span></div>
              <div className="ph-t">Review plan: one vertical page</div>
              <div className="ph-acts"><span className="sh-btn">Request changes</span><span className="sh-btn sh-btn--primary">Approve</span></div>
            </div>
            <SectionH title="Standups" count={7} />
            <div className="sh-list ph-list">
              {STANDUPS.slice(0, 6).map((s, i) => (
                <div key={i} className="ph-std">
                  <Logo p={s.p} size={26} />
                  <div className="ph-std-m">
                    <div className="ph-row"><b className="sh-small">{s.name}</b><span className="sh-grow" /><span className="sh-faint sh-small">{s.ago}</span></div>
                    <div className="ph-std-l">{s.line}</div>
                  </div>
                </div>
              ))}
            </div>
          </div>
        </Phone>
      )}
    </Stage>
  )
}
