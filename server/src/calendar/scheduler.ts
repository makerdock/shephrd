import type { Alignment, Meeting, Orchestrator, ServerEvent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { promptAgent } from '../herdr/client.ts';
import type { Interviews } from '../alignment/interview.ts';
import { dayRange, getMeeting, listMeetings, setMeetingStatus } from '../store/meetings.ts';
import { systemTurn } from '../transcripts/notice.ts';

/**
 * Starts meetings when they're due. Every 30 s it looks at today's occurrences:
 * - `run`: sends the meeting's prompt to its agent, then marks it done.
 * - `review`: asks its agent for a short read-out of where the Project stands, then marks it done.
 * - `alignment`: turns `live` (the app shows "Now" and a Join button); it starts only when you join. One left
 *   unjoined past its end turns `missed`.
 * A meeting whose agent is gone (tab closed, no Workspace agent) turns `missed` and says so in the Group chat.
 */

const TICK_MS = 30_000;
/** A meeting found up to this late (the server was down) still starts. */
const GRACE_MS = 10 * 60_000;

export const REVIEW_PROMPT = systemTurn(
  'shephrd',
  'Scheduled review: in five lines or fewer, say where this project stands — what merged, what is running, what is blocked, and what you need from me. Then call the shephrd MCP tool `report_plan` so the dashboard is current.',
);

export class Scheduler {
  private fleet: Fleet;
  private interviews: Interviews;
  private emit: (ev: ServerEvent) => void;
  private timer: NodeJS.Timeout | null = null;

  constructor(fleet: Fleet, interviews: Interviews, emit: (ev: ServerEvent) => void) {
    this.fleet = fleet;
    this.interviews = interviews;
    this.emit = emit;
  }

  start() {
    const loop = () => {
      this.tick()
        .catch((err) => console.error('[calendar] tick failed:', (err as Error).message))
        .finally(() => {
          this.timer = setTimeout(loop, TICK_MS);
        });
    };
    this.timer = setTimeout(loop, 5_000);
  }

  stop() {
    if (this.timer) clearTimeout(this.timer);
  }

  /** Today's meetings, pushed to the app whenever one changes. */
  publish() {
    const { from, to } = dayRange();
    this.emit({ type: 'meetings', meetings: listMeetings(from, to) });
  }

  /** The agent a meeting is with: its Orchestrator's Lead, or the Workspace agent when it names none. */
  target(m: Meeting): Orchestrator | null {
    const ws = this.fleet.state.workspaces.find((w) => w.id === m.workspaceId);
    if (!ws) return null;
    const id = m.orchestratorId ?? ws.workspaceAgentId;
    return ws.orchestrators.find((o) => o.id === id) ?? null;
  }

  async tick() {
    if (!this.fleet.state.herdrConnected) return;
    const now = Date.now();
    let changed = false;
    for (const m of listMeetings(now - GRACE_MS - 8 * 3_600_000, now + 1)) {
      const end = m.startsAt + m.durationMin * 60_000;
      if (m.status === 'scheduled' && m.startsAt <= now) {
        if (now - m.startsAt > GRACE_MS && m.kind !== 'alignment') {
          setMeetingStatus(m.id, 'missed');
        } else {
          await this.begin(m).catch((err) => console.error(`[calendar] ${m.title} failed to start:`, (err as Error).message));
        }
        changed = true;
      } else if (m.status === 'live' && m.kind === 'alignment' && now > end) {
        setMeetingStatus(m.id, 'missed');
        changed = true;
      }
    }
    if (changed) this.publish();
  }

  /** Start a meeting now (due, or "Start now" from the app). Returns the Alignment for alignment meetings. */
  async begin(m: Meeting, join = false): Promise<Alignment | null> {
    const o = this.target(m);
    if (!o) {
      setMeetingStatus(m.id, 'missed');
      const ws = this.fleet.state.workspaces.find((w) => w.id === m.workspaceId);
      const lead = ws?.orchestrators[0];
      if (lead) this.fleet.post(lead, 'progress', `Missed “${m.title}”: its agent isn't running.`);
      this.publish();
      return null;
    }
    if (m.kind === 'run') {
      await promptAgent(o.leadPaneId, systemTurn('shephrd', `Scheduled run “${m.title}”:\n${m.prompt ?? ''}`));
      setMeetingStatus(m.id, 'done');
      this.fleet.post(o, 'progress', `Started scheduled run “${m.title}”.`);
    } else if (m.kind === 'review') {
      await promptAgent(o.leadPaneId, REVIEW_PROMPT);
      setMeetingStatus(m.id, 'done');
    } else {
      setMeetingStatus(m.id, 'live');
      if (join) {
        const a = await this.interviews.start(o, m.prompt?.trim() || m.title, m.id);
        this.publish();
        return a;
      }
    }
    this.publish();
    return null;
  }

  /** Start a meeting by id (POST /meetings/:id/start). */
  async startNow(id: string): Promise<{ meeting: Meeting; alignment: Alignment | null } | null> {
    const m = getMeeting(id);
    if (!m) return null;
    const alignment = await this.begin(m, true);
    return { meeting: getMeeting(id) ?? m, alignment };
  }
}
