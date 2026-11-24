import type { AttentionNotification, ServerEvent } from '@shephrd/shared';
import type { Fleet } from '../fleet.ts';
import type { LanDevices, PushTarget } from '../lan/devices.ts';
import { Apns, collapseId, deadToken, type ApnsEnvironment } from './apns.ts';
import { Notifier } from './notifier.ts';

/**
 * Needs-you notifications: every `attention` event goes through the `Notifier` (one notification per new card), and
 * each new card is sent two ways: a `notify` event on the same SSE stream (the Mac posts it with
 * UNUserNotificationCenter) and an APNs push to every paired phone that registered a token and isn't muted.
 * `attention.ts` itself is untouched: this listens to what it publishes.
 */
export function wireNotifications(fleet: Fleet, devices: LanDevices, apns = new Apns()): Notifier {
  const notifier = new Notifier();
  fleet.on('event', (ev: ServerEvent) => {
    if (ev.type !== 'attention') return;
    for (const n of notifier.observe(ev.workspaceId, ev.items, { snoozed: ev.snoozed, quiet: ev.quiet })) {
      fleet.emit('event', { type: 'notify', notification: n } satisfies ServerEvent);
      void pushAll(n, devices, apns);
    }
  });
  return notifier;
}

/**
 * The iPhone's Needs-you notification category (`mobile/Sources/Push.swift` registers it): it carries the "Call about
 * this" action, which starts a call with the card as its opening topic.
 */
export const NEEDS_YOU_CATEGORY = 'NEEDS_YOU';

/** The APNs payload: the alert, plus the card to open on tap. */
export function apnsPayload(n: AttentionNotification): object {
  return {
    aps: { alert: { title: n.title, body: n.body }, sound: 'default', 'thread-id': n.workspaceId, category: NEEDS_YOU_CATEGORY },
    cardId: n.cardId,
    workspaceId: n.workspaceId,
  };
}

async function pushAll(n: AttentionNotification, devices: LanDevices, apns: Apns): Promise<void> {
  const targets = devices.pushTargets();
  if (!targets.length || !apns.configured()) return;
  await Promise.all(targets.map((t) => pushOne(n, t, devices, apns)));
}

async function pushOne(n: AttentionNotification, t: PushTarget, devices: LanDevices, apns: Apns): Promise<void> {
  const payload = apnsPayload(n);
  const opts = { collapseId: collapseId(n.cardId) };
  let r = await apns.send(t.token, t.environment, payload, opts);
  if (!r.ok && r.reason === 'BadDeviceToken') {
    // A token is only good on its own gateway: a development build's token on production (or back) is "bad".
    const other: ApnsEnvironment = t.environment === 'sandbox' ? 'production' : 'sandbox';
    const again = await apns.send(t.token, other, payload, opts);
    if (again.ok) devices.setPush(t.deviceId, { environment: other });
    r = again.ok ? again : r;
  }
  if (r.ok) return;
  // The device id only: never the token or the key.
  console.warn(`[shephrd] push to device ${t.deviceId} failed: ${r.reason}`);
  if (deadToken(r)) devices.setPush(t.deviceId, { token: null });
}
