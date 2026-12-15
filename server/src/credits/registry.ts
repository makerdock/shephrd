import { github } from './providers/github.ts';
import { instabox } from './providers/instabox.ts';
import { llm } from './providers/llm.ts';
import { nomac } from './providers/nomac.ts';
import type { CreditProvider } from './types.ts';

/** Every provider, in display order. Adding one = a file in `providers/` and a line here. */
export const PROVIDERS: CreditProvider[] = [github, llm, instabox, nomac];
