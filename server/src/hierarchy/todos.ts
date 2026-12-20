import type { Orchestrator, SessionTodo, SessionTodoAuthor } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import { promptPane } from '../cloud/prompt.ts';
import { type TodoOp, changeTodos, getTodos, openTodos, saveTodos } from '../store/session-todos.ts';
import { systemTurn } from '../transcripts/notice.ts';
import { sessionStates } from '../workspace-agent/session-state.ts';

/**
 * One write to a Session's todo list, from the `todo_*` MCP tools (http/mcp-routes.ts) or the Workspace agent's own
 * tools (workspace-agent/orchestrator-tools.ts): saved, published to the apps, and, when someone other than the Session's
 * agent made it, typed into the Session's pane and announced in the Group chat so its agent doesn't overwrite it blind.
 */
export function writeTodos(fleet: Fleet, target: Orchestrator, op: TodoOp, body: Record<string, unknown>, by: SessionTodoAuthor, callerPaneId: string | undefined, foreign: boolean) {
  const out = changeTodos(op, getTodos(target.id), body, by);
  target.todos = saveTodos(target.id, out.list);
  sessionStates.todosChanged(target.id);
  fleet.publishStateSoon();
  if (foreign) {
    void promptPane(target.leadPaneId, systemTurn('from the Workspace agent', `${by === 'user' ? 'The user asked: ' : ''}${out.note} Call todo_list to see your list.`)).catch(() => {});
    fleet.post(target, 'message', `Workspace agent → ${target.name}: ${out.note}`, null, callerPaneId);
  }
  return { ok: true, session: target.id, name: target.name, ...out.result, open: openTodos(out.list).length, todos: out.list as SessionTodo[] };
}
