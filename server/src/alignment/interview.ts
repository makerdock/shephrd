import type { Alignment, Orchestrator, ServerEvent } from '@shephrd/shared';
import { promptAgent } from '../herdr/client.ts';
import { AlignmentError, addQuestion, answerQuestion, getAlignment, newAlignment, saveAlignment } from '../store/alignments.ts';
import { systemTurn } from '../transcripts/notice.ts';

/**
 * Alignment interviews: the agent asks, you answer by voice. Shephrd never writes the questions; it tells the agent
 * the protocol, relays each spoken answer as a Message, and keeps the record the voice UI draws ("Alignment so far").
 *
 * Flow: `start` prompts the agent with the protocol → the agent calls `ask_alignment_question` (MCP) → an
 * `alignment` event reaches the app, which speaks it → `answer` stores it and types it into the agent → … →
 * `end` asks the agent to save, and the agent calls `finish_alignment`.
 */

type Emit = (ev: ServerEvent) => void;

export function protocolPrompt(a: Alignment): string {
  return [
    systemTurn('shephrd', `Alignment interview ${a.id} — topic: ${a.topic}`),
    '',
    'I am on a voice call with you. Interview me to align on this topic before any work starts:',
    `1. Ask ONE question at a time with the shephrd MCP tool \`ask_alignment_question\` (alignmentId "${a.id}"). Give 2–4 short answer options when the answer is a choice, and say how many questions you expect in total.`,
    '2. Do not ask in chat. After each tool call, stop and wait: my answer arrives as a message starting with "[shephrd] Answer".',
    '3. Keep questions short enough to be read aloud. Skip anything you can find out from the code yourself.',
    `4. When you have enough, or when I end the call, write the answers where they belong (the PRD, the plan, or the ticket), then call \`finish_alignment\` with alignmentId "${a.id}" and one line saying where they went.`,
  ].join('\n');
}

export class Interviews {
  private emit: Emit;

  constructor(emit: Emit) {
    this.emit = emit;
  }

  private publish(a: Alignment): Alignment {
    this.emit({ type: 'alignment', alignment: a });
    return a;
  }

  async start(o: Orchestrator, topic: string, meetingId: string | null): Promise<Alignment> {
    const a = newAlignment({ workspaceId: o.workspaceId, orchestratorId: o.id, paneId: o.leadPaneId, topic, meetingId });
    await promptAgent(a.paneId, protocolPrompt(a));
    return this.publish(a);
  }

  /** The agent's next question (MCP `ask_alignment_question`). */
  ask(id: string, callerPane: string, text: string, options: string[], expected: number | null): Alignment {
    const a = this.mustGet(id);
    if (a.paneId !== callerPane) throw new AlignmentError('only the agent being interviewed can ask in this interview');
    addQuestion(a, text, options, expected);
    return this.publish(a);
  }

  /** Your spoken (or tapped) answer: stored, then typed into the agent. */
  async answer(id: string, questionId: string, answer: string): Promise<Alignment> {
    const a = this.mustGet(id);
    if (a.status !== 'live') throw new AlignmentError(`the interview is ${a.status}`);
    const q = answerQuestion(a, questionId, answer.trim());
    const n = a.questions.indexOf(q) + 1;
    await promptAgent(a.paneId, systemTurn('shephrd', `Answer ${n} (alignment ${a.id}) to “${q.text}”: ${q.answer}`));
    return this.publish(a);
  }

  pause(id: string): Alignment {
    const a = this.mustGet(id);
    if (a.status === 'live') a.status = 'paused';
    return this.publish(saveAlignment(a));
  }

  resume(id: string): Alignment {
    const a = this.mustGet(id);
    if (a.status === 'paused') a.status = 'live';
    return this.publish(saveAlignment(a));
  }

  /** "End and save": the agent writes the answers down and calls `finish_alignment`. */
  async end(id: string): Promise<Alignment> {
    const a = this.mustGet(id);
    if (a.status === 'done' || a.status === 'cancelled') return a;
    a.status = 'done';
    a.endedAt = Date.now();
    saveAlignment(a);
    const answered = a.questions.filter((q) => q.answer).length;
    await promptAgent(
      a.paneId,
      systemTurn(
        'shephrd',
        `I ended alignment interview ${a.id} after ${answered} answer${answered === 1 ? '' : 's'}. Save the answers where they belong now, then call \`finish_alignment\` with alignmentId "${a.id}" and where you put them.`,
      ),
    );
    return this.publish(a);
  }

  /** The agent says where the answers went (MCP `finish_alignment`). */
  finish(id: string, callerPane: string, outcome: string): Alignment {
    const a = this.mustGet(id);
    if (a.paneId !== callerPane) throw new AlignmentError('only the agent being interviewed can finish this interview');
    a.outcome = outcome.slice(0, 400);
    a.status = 'done';
    a.endedAt ??= Date.now();
    return this.publish(saveAlignment(a));
  }

  private mustGet(id: string): Alignment {
    const a = getAlignment(id);
    if (!a) throw new AlignmentError('unknown alignment');
    return a;
  }
}
