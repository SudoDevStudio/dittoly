/*
 * Dittoly's service worker: shows the notifications the server pushes to a connected phone
 * (src/devices/push.ts). A sign-off comes with an Approve button where the phone supports
 * notification buttons (Android, desktop); it says yes with this phone's own session, to that
 * one offer. Tapping the notification opens the phone page, where the Yes is waiting too.
 * Nothing is cached: the phone page always loads from the server.
 */
'use strict';

self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (event) => event.waitUntil(self.clients.claim()));

self.addEventListener('push', (event) => {
  let d = {};
  try {
    d = event.data ? event.data.json() : {};
  } catch {
    d = {};
  }
  const offer = d.offer && typeof d.offer.id === 'string' ? d.offer : null;
  event.waitUntil(
    self.registration.showNotification(typeof d.title === 'string' ? d.title : 'Dittoly', {
      body: typeof d.body === 'string' ? d.body : 'There is something new for you in Dittoly.',
      tag: typeof d.tag === 'string' ? d.tag : undefined,
      icon: '/icons/icon-192.png',
      badge: '/icons/badge-96.png',
      data: { open: typeof d.open === 'string' && d.open.startsWith('/m') ? d.open : '/m', offer },
      actions: offer ? [{ action: 'approve', title: 'Approve' }, { action: 'open', title: 'Open' }] : [],
      requireInteraction: Boolean(offer),
    }),
  );
});

/** Focus an open phone page (or open one) at this address. */
function openPage(url) {
  return self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((list) => {
    for (const c of list) {
      if (new URL(c.url).pathname.startsWith('/m') && 'focus' in c) {
        return ('navigate' in c ? c.navigate(url).catch(() => c) : Promise.resolve(c)).then((w) => (w || c).focus());
      }
    }
    return self.clients.openWindow(url);
  });
}

self.addEventListener('notificationclick', (event) => {
  const n = event.notification;
  const data = n.data || {};
  n.close();
  if (event.action === 'approve' && data.offer) {
    event.waitUntil(
      fetch('/api/m/confirm', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', 'x-dittoly-request': '1' },
        body: JSON.stringify({ id: data.offer.id, yes: true }),
      })
        .then((r) => (r.ok ? r.json() : Promise.reject(new Error(String(r.status)))))
        .then((r) => self.registration.showNotification('Dittoly', { body: r.say, tag: n.tag, icon: '/icons/icon-192.png', badge: '/icons/badge-96.png' }))
        // Not signed in here, or the offer expired: the phone page shows what is waiting.
        .catch(() => openPage(data.open || '/m')),
    );
    return;
  }
  event.waitUntil(openPage(data.open || '/m'));
});
