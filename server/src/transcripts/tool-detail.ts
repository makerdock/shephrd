import path from 'node:path';
import type { ToolDetail } from '@shephrd/shared';

/**
 * Structured detail for a tool call, from its input (Claude Code and OpenCode tool names both), so the app can render
 * a diff, a todo list, a shell card or a file link instead of a one-line hint. Modeled on ovis's per-tool renderers
 * (github.com/devswha/ovis, `src/components/ChatView.tsx` `ToolInputView`). Text is trimmed to keep messages small.
 */

const cap = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const str = (v: unknown) => (typeof v === 'string' ? v : null);

export function toolDetail(name: string, input: Record<string, unknown> | undefined): ToolDetail | undefined {
  if (!input) return undefined;
  const n = name.toLowerCase();
  const file = str(input.file_path) ?? str(input.filePath) ?? str(input.path);
  if (n.startsWith('mcp__')) {
    const [, server = '', ...rest] = name.split('__');
    return { kind: 'mcp', server, tool: rest.join('__'), input: cap(JSON.stringify(input), 600) };
  }
  switch (n) {
    case 'bash':
      return { kind: 'shell', command: cap(str(input.command) ?? '', 2000), description: str(input.description), output: null };
    case 'edit':
    case 'multiedit': {
      if (!file) return undefined;
      const edits = Array.isArray(input.edits) ? (input.edits as Record<string, unknown>[]) : [input];
      const before = edits.map((e) => str(e.old_string) ?? str(e.oldString) ?? '').join('\n⋯\n');
      const after = edits.map((e) => str(e.new_string) ?? str(e.newString) ?? '').join('\n⋯\n');
      return { kind: 'edit', file, before: cap(before, 4000), after: cap(after, 4000) };
    }
    case 'write':
      return file ? { kind: 'write', file, lines: (str(input.content) ?? '').split('\n').length } : undefined;
    case 'read':
      return file ? { kind: 'read', file, line: typeof input.offset === 'number' ? input.offset : null } : undefined;
    case 'grep':
    case 'glob':
      return { kind: 'search', pattern: str(input.pattern) ?? '', path: str(input.path) };
    case 'todowrite': {
      const todos = Array.isArray(input.todos) ? (input.todos as Record<string, unknown>[]) : [];
      return {
        kind: 'todos',
        todos: todos.slice(0, 40).map((t) => ({
          content: cap(str(t.content) ?? str(t.activeForm) ?? '', 200),
          status: t.status === 'in_progress' || t.status === 'completed' ? t.status : 'pending',
        })),
      };
    }
    case 'task':
    case 'agent':
      return { kind: 'agent', description: str(input.description) ?? '', prompt: str(input.prompt) ? cap(str(input.prompt)!, 1500) : null, subagent: str(input.subagent_type) };
    case 'webfetch':
    case 'websearch':
      return { kind: 'web', url: str(input.url), query: str(input.query) };
    default:
      return file ? { kind: 'read', file: path.normalize(file), line: null } : undefined;
  }
}

/** A tool result's text (Claude's `tool_result` content is a string or text blocks). */
export function resultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : '')).join('\n');
  return '';
}

export const trimOutput = (s: string) => {
  const lines = s.split('\n');
  const tail = lines.length > 40 ? ['…', ...lines.slice(-40)] : lines;
  return cap(tail.join('\n'), 3000);
};
