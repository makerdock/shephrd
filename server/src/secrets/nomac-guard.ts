/**
 * `request_secret` never asks for `NOMAC_API_KEY` while this server holds a NoMac key: the server grants it to boxes itself
 * (`nomac_key`, `cloud/nomac-grant.ts`). Asking made the user paste a key the server already had, once per box (Dec 18).
 */
import { readNomacKey } from '../cloud/nomac.ts';

export const nomacKeyHeld: { fn: () => boolean } = { fn: () => readNomacKey() !== null };

export const NOMAC_REFUSAL =
  'This Shephrd server already holds a NoMac key, so do not ask the user for NOMAC_API_KEY. In a cloud box run `mac/scripts/nomac-grant.sh` (the `nomac_key` call). If it says the daily cap is reached, run `mac/scripts/nomac-grant.sh --cap` (`nomac_cap_decision`): the user gets one card to raise today\'s cap, never a key request.';

export const nomacSecretRefusal = (name: string): string | null => (name === 'NOMAC_API_KEY' && nomacKeyHeld.fn() ? NOMAC_REFUSAL : null);
