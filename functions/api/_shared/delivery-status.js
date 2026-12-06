// Durable per-order email delivery status.
//
// Resend's idempotency keys expire after 24 hours. This module records
// which transactional emails were actually sent for each Stripe order, so a
// webhook retried days later (or re-triggered by hand) can skip emails that
// already went out instead of sending a duplicate.
//
// BEST-EFFORT DEDUPLICATION, NOT GUARANTEED EXACTLY-ONCE DELIVERY.
// This record makes a duplicate send unlikely, but it cannot rule one out:
// - Two concurrent webhook deliveries for the same order can both read
//   "not sent" before either one writes the record.
// - The record is written AFTER the send succeeds. If the function is
//   interrupted between the send and the write, a retry sends again.
// - A failed status read returns null (treated as "not sent"), and a
//   failed status write is logged and ignored, so a retry after either
//   failure can resend.
// Resend's own 24h idempotency key covers the concurrent case inside that
// window; this record covers the long-term case. Net effect: at-least-once
// delivery with best-effort deduplication. A duplicate email is possible
// in a narrow race, and must be treated as a tolerable outcome, not a bug
// in the caller.
//
// Storage: the existing R2 bucket already bound as env.PDF_BUCKET — no new
// infrastructure, no KV namespace. One small JSON object per order, under
// the `delivery-status/` prefix (kept apart from the product PDFs):
//   delivery-status/<stripe-session-id>.json
//   { orderId, sent: { "order-notify": true, "blueprint": true, "order-webhook": true }, updatedAt }
//
// Callers check the status BEFORE sending each email (and before the
// downstream order webhook) and mark it AFTER a successful send. The same
// record also gates the ORDER_WEBHOOK_URL call, so a Stripe retry cannot
// fire the downstream Zapier/Make hook twice for one order.
//
// Graceful degradation: if the bucket is not bound, or a read/write fails,
// the helpers return null/false and log a warning — the caller proceeds
// and Resend idempotency still covers the 24h window. A failed status
// write never blocks an email that already sent.

const PREFIX = 'delivery-status/';

function statusKey(orderId) {
  return `${PREFIX}${orderId}.json`;
}

export async function getDeliveryStatus(env, orderId) {
  if (!env.PDF_BUCKET) return null;
  try {
    const obj = await env.PDF_BUCKET.get(statusKey(orderId));
    if (!obj) return null;
    return await obj.json();
  } catch (err) {
    console.warn('Delivery status read failed:', err && err.message ? err.message : err);
    return null;
  }
}

export function emailAlreadySent(status, emailType) {
  return !!(status && status.sent && status.sent[emailType]);
}

export async function markEmailSent(env, orderId, emailType) {
  if (!env.PDF_BUCKET) {
    console.warn('PDF_BUCKET not bound; cannot record delivery status');
    return false;
  }
  try {
    const current = (await getDeliveryStatus(env, orderId)) || { orderId, sent: {} };
    current.sent[emailType] = true;
    current.updatedAt = new Date().toISOString();
    await env.PDF_BUCKET.put(statusKey(orderId), JSON.stringify(current), {
      httpMetadata: { contentType: 'application/json' },
    });
    return true;
  } catch (err) {
    console.warn('Delivery status write failed:', err && err.message ? err.message : err);
    return false;
  }
}
