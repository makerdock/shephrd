import { Check, MessageSquare, FileDiff, ChevronLeft, ArrowUpRight, CornerDownLeft } from 'lucide-react'
import { Bar, Button, Segmented, Stage, Toggle, Window, Kbd } from 'kit'
import './review-bar.css'

// The PR viewer's review bar, redesigned: a still. The window fades in from the top over the diff (filler), the
// review composer is the focal object at the foot. One primary (Submit review, ink capsule), the verdict a quiet
// small segmented control inside the composer's footer, the summary given two lines of room, Send to Session a
// secondary switch with the Session name truncated in the middle.
type S = { kind: number }

const DIFF = [
  [0, 220], [1, 340], [1, 180], [2, 280], [0, 200],
] as const

export default function ReviewBar() {
  return (
    <Stage<S> width={1000} height={420} theme="dark" initial={{ kind: 1 }} poster={{ kind: 1 }} play="once" className="rb">
      {(s) => (
          <Window className="rb-win"
            lead={<div className="rb-lead">
              <span className="rb-back" title="Back (Esc)"><ChevronLeft size={15} strokeWidth={2.2} /></span>
              <span className="rb-state">Open</span>
              <span className="rb-titles"><span className="rb-title">Cap reconnect backoff for cloud mirrors</span><span className="rb-sub">#412 · shephrd · fix/mirror-backoff → main</span></span>
            </div>}
            toolbar={<div className="rb-tools">
              <span className="rb-chip"><i />Mirror reconnect</span>
              <span className="rb-merge">Merge</span>
              <span className="rb-gh"><ArrowUpRight size={13} />GitHub</span>
            </div>}>
            <div className="rb-body">
              <div className="rb-diff">
                <div className="rb-file"><FileDiff size={13} /><span>server/src/cloud/reconnect.ts</span><Bar w={60} h={7} r={3.5} tone={2} /></div>
                {DIFF.map(([k, w], i) => (
                  <div key={i} className="rb-line" data-k={k}>
                    <span className="rb-ln">{118 + i}</span>
                    <Bar w={w} h={7} r={3.5} tone={k === 0 ? 2 : 3} />
                  </div>
                ))}
              </div>
              <div className="rb-bar">
                <div className="rb-composer">
                  <div className="rb-text">Looks good. One nit: cap the retry backoff at 30s so a dead box doesn't wait forever.</div>
                  <div className="rb-foot">
                    <Segmented className="rb-seg" value={s.kind} items={[
                      <span className="rb-opt"><MessageSquare size={11} />Comment</span>,
                      <span className="rb-opt rb-opt--ok"><Check size={11} strokeWidth={2.6} />Approve</span>,
                      <span className="rb-opt">Request changes</span>,
                    ]} />
                    <span className="rb-pending">2 line comments</span>
                    <span className="rb-spacer" />
                    <label className="rb-send">
                      <Toggle on />
                      <span className="rb-send-label">Send to</span>
                      <span className="rb-session">Mirror reconnect: back…ff fix</span>
                    </label>
                    <span className="rb-sep" />
                    <Button variant="primary" size="large" className="rb-submit">Submit review</Button>
                  </div>
                </div>
              </div>
            </div>
          </Window>
      )}
    </Stage>
  )
}
