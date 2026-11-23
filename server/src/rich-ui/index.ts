// Rich agent UI in chat: parse ```ui blocks out of message text and validate them against the catalog
// (packages/shared/src/rich-ui.ts). `parseRich` is the entry point for message production.
export { mightBeRich, withRich } from './attach.ts';
export { parseRich, upgradeMarkdown } from './parse.ts';
export { upgradeSegments, upgradeText } from './upgrade.ts';
export { LIMITS, cellEqual, coerceCell, fallbackNode, normalizeBeforeAfter, validateBlock, validateNode } from './validate.ts';
