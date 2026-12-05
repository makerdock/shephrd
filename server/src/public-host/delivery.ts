/**
 * How a public comment reaches an agent. The Workspace agents live inside `workspace-agent/routes.ts`
 * (`WorkspaceAgents`), so that router registers itself here when it is built, and the public host calls through.
 * Before it is registered (or in a test that doesn't start agents) nothing is delivered and the comment stays stored.
 */
type Deliver = (workspaceId: string, text: string) => boolean;

let deliverFn: Deliver | null = null;

export function setCommentDelivery(fn: Deliver | null): void {
  deliverFn = fn;
}

/** Hand `text` to the Workspace agent of `workspaceId` as a `[report]`. False when nothing could take it. */
export function deliverToWorkspaceAgent(workspaceId: string, text: string): boolean {
  if (!deliverFn) return false;
  try {
    return deliverFn(workspaceId, text);
  } catch (err) {
    console.error('[public-host] delivery failed:', (err as Error).message);
    return false;
  }
}
