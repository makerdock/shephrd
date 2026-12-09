/**
 * The todo workflow every Session follows (sessions.ts `briefFor`; the shephrd-project skill says the same). The list is
 * server state (store/session-todos.ts) the Session keeps through the `todo_*` MCP tools, and the Workspace agent may
 * edit it too, so a request like "add X to that Session's todo list" lands in the Session itself.
 */
export const TODO_WORKFLOW = [
  'Todo list (required): whenever you start something (a request, a plan), your first interim step is to write the todo list for it with the shephrd tool `todo_add` (`titles`: every step you can see). Then keep it true as you go:',
  'mark an item `in_progress` (`todo_update`) when you start it and `done` as soon as it is, not at the end; add what you discover on the way (a detour) with `todo_add`; split an item that turns out to be several steps with `todo_split`, and when a subtask did the work say so in `todo_update` (`subtask` + `note`);',
  'an item you will not do is declined with a written reason (`todo_decline`), never dropped silently; items the user or the Workspace agent add to your list appear in `todo_list` (you are told), so look before you report.',
  'You may not report `delivered` or `done` while an item is still pending or in progress: finish or decline it first.',
].join('\n');
