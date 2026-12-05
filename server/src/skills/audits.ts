import type { SkillAudits, SkillAuditVerdict } from '@shephrd/shared';

/**
 * Parse a skills.sh skill page (untrusted HTML, no documented format) into the few facts Shephrd shows. It reads the
 * page as a list of text tokens (tags dropped) and takes the token after a label, so a markup change loses a field
 * instead of throwing: a missing field is absent. Nothing here executes or follows anything in the page.
 */

export interface SkillPageFacts {
  installs?: number;
  stars?: number;
  firstSeen?: string;
  audits?: SkillAudits;
}

const MAX_HTML = 2_000_000;
const AUDIT_LABELS = { genTrust: 'Gen Agent Trust Hub', socket: 'Socket', snyk: 'Snyk' } as const;

const ENTITIES: Record<string, string> = { '&amp;': '&', '&lt;': '<', '&gt;': '>', '&quot;': '"', '&#39;': "'", '&nbsp;': ' ' };

/** The page's visible text as trimmed, non-empty tokens, scripts and styles dropped. */
export function textTokens(html: string): string[] {
  return html
    .slice(0, MAX_HTML)
    .replace(/<(script|style|svg)\b[\s\S]*?<\/\1>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<[^>]*>/g, '\n')
    .replace(/&(?:amp|lt|gt|quot|#39|nbsp);/g, (e) => ENTITIES[e] ?? e)
    .split('\n')
    .map((t) => t.trim())
    .filter((t) => t.length > 0 && t.length <= 200);
}

/** `35.5K` → 35500, `1.2M` → 1200000, `812` → 812; undefined for anything else. */
export function parseCount(s: string | undefined): number | undefined {
  const m = /^(\d+(?:[.,]\d+)?)\s*([KMB])?$/i.exec((s ?? '').trim());
  if (!m) return undefined;
  const n = Number(m[1]!.replace(',', '.'));
  const mult = { K: 1e3, M: 1e6, B: 1e9 }[(m[2] ?? '').toUpperCase() as 'K' | 'M' | 'B'] ?? 1;
  return Number.isFinite(n) ? Math.round(n * mult) : undefined;
}

function after(tokens: string[], label: string): string | undefined {
  const i = tokens.findIndex((t) => t.toLowerCase() === label.toLowerCase());
  return i >= 0 ? tokens[i + 1] : undefined;
}

function verdict(raw: string | undefined): SkillAuditVerdict | undefined {
  if (!raw || raw.length > 40 || /^(Gen Agent Trust Hub|Socket|Snyk|Browse)$/i.test(raw)) return undefined;
  const alerts = /^(.*?)\s*[(·-]?\s*(\d+)\s+alerts?\)?$/i.exec(raw);
  return alerts ? { verdict: alerts[1]!.trim() || 'Alerts', alerts: Number(alerts[2]) } : { verdict: raw };
}

export function parseSkillPage(html: string, now: number = Date.now()): SkillPageFacts {
  const tokens = textTokens(html);
  const out: SkillPageFacts = {};
  const installs = parseCount(after(tokens, 'Installs'));
  if (installs !== undefined) out.installs = installs;
  const stars = parseCount(after(tokens, 'GitHub Stars'));
  if (stars !== undefined) out.stars = stars;
  const first = after(tokens, 'First Seen');
  if (first && /\d/.test(first)) out.firstSeen = first;

  // The audits sit after the "Security Audits" heading; only look there so a skill named "Socket" can't be misread.
  const h = tokens.findIndex((t) => t.toLowerCase() === 'security audits');
  if (h >= 0) {
    const audits: SkillAudits = { fetchedAt: now };
    let found = false;
    for (const [key, label] of Object.entries(AUDIT_LABELS) as [keyof typeof AUDIT_LABELS, string][]) {
      const i = tokens.findIndex((t, j) => j > h && t.toLowerCase() === label.toLowerCase());
      const v = i >= 0 ? verdict(tokens[i + 1]) : undefined;
      if (v) {
        audits[key] = v;
        found = true;
      }
    }
    if (found) out.audits = audits;
  }
  return out;
}
