// Notifications for customers: inbox + live event + Web Push.
//
//   notifier.notify(userId, { type, title, body, url, data, dedupe })
//
// 1. Saved to the inbox (notifications table). `dedupe` makes repeats a no-op, so a webhook that is
//    delivered twice still notifies once.
// 2. Emitted as 'notification' -> the server sends it over WebSocket to every open app of that user.
// 3. Sent as Web Push to every device the user allowed, so it shows on the lock screen with the app
//    closed. Dead subscriptions (404/410 from the push service) are deleted; others are retried next time.
//
// VAPID keys (identify this server to push services) are created once and kept in the settings table:
// changing them would silently break every existing subscription.

import { EventEmitter } from 'node:events';
import webpush from 'web-push';

// The endpoint comes from the user's browser. Only real browser push services are accepted, so nobody
// can make this server POST to an address of their choosing (SSRF), e.g. an internal service.
const PUSH_HOSTS = ['fcm.googleapis.com', 'android.googleapis.com', 'updates.push.services.mozilla.com', 'push.apple.com', 'notify.windows.com'];

export class Notifier extends EventEmitter {
  constructor({ store, now = Date.now, subject = 'mailto:ops@example.com', sendPush = null, extraPushOrigins = [] } = {}) {
    super();
    this.extraPushOrigins = extraPushOrigins; // tests only: a local fake push service
    this.store = store;
    this.now = now;
    let vapid = store.setting('vapid');
    if (!vapid) { vapid = webpush.generateVAPIDKeys(); store.saveSetting('vapid', vapid); }
    this.vapid = { ...vapid, subject };
    // injectable for tests; production uses the web-push library (encrypts and signs the message)
    this.sendPush = sendPush ?? ((sub, payload) => webpush.sendNotification(sub, payload, {
      TTL: 24 * 3600, urgency: 'high', vapidDetails: { subject, publicKey: vapid.publicKey, privateKey: vapid.privateKey },
    }));
    this.pending = new Set(); // in-flight pushes, so shutdown/tests can wait for them
  }

  get publicKey() { return this.vapid.publicKey; }

  notify(userId, { type, title, body, url = null, data = null, dedupe }) {
    if (this.store.closed) return null; // shutting down
    const n = this.store.addNotification({ userId, type, title, body, url, data, dedupe: dedupe ?? `${type}:${this.now()}`, createdAt: this.now() });
    if (!n) return null; // already notified for this event
    const unread = this.store.unreadCount(userId);
    this.emit('notification', { userId, notification: n, unread });
    for (const sub of this.store.pushSubscriptions(userId)) {
      const payload = JSON.stringify({ title, body, url, tag: `${type}:${n.id}`, unread });
      const p = Promise.resolve().then(() => this.sendPush(sub, payload))
        .then(() => this.store.closed || this.store.pushOk(sub.endpoint))
        .catch((err) => {
          if (this.store.closed) return;
          // 404/410: the browser dropped this subscription (uninstalled, permission revoked)
          if (err?.statusCode === 404 || err?.statusCode === 410 || sub.failures >= 9) this.store.deletePushSubscription(sub.endpoint);
          else this.store.pushFailed(sub.endpoint);
        })
        .finally(() => this.pending.delete(p));
      this.pending.add(p);
    }
    return n;
  }

  async flush() { await Promise.allSettled([...this.pending]); }

  list(userId, limit = 50) { return { unread: this.store.unreadCount(userId), items: this.store.notifications(userId, limit) }; }
  markRead(userId, id = null) { this.store.markRead(userId, id, this.now()); return this.store.unreadCount(userId); }

  subscribe(userId, sub) {
    if (!(sub && typeof sub.endpoint === 'string' && sub.endpoint.length < 2000 && typeof sub.keys?.p256dh === 'string'
          && typeof sub.keys?.auth === 'string' && sub.keys.p256dh.length < 200 && sub.keys.auth.length < 100)) return false;
    let u;
    try { u = new URL(sub.endpoint); } catch { return false; }
    const known = u.protocol === 'https:' && PUSH_HOSTS.some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
    if (!known && !this.extraPushOrigins.includes(u.origin)) return false;
    this.store.savePushSubscription(userId, sub, this.now());
    return true;
  }

  unsubscribe(userId, endpoint) { return this.store.deletePushSubscription(endpoint, userId) > 0; }
}
