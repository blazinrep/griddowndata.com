// Shared Resend client for Cloudflare Pages Functions.
//
// Sends transactional website email via the Resend HTTP API
// (POST https://api.resend.com/emails). Resend is used EXCLUSIVELY for
// automated website email — the human inbox lives in Zoho Mail at
// contact@griddowndata.com and is untouched by this code.
//
// Rules:
// - The API key comes from env.RESEND_API_KEY at call time. It is sent only
//   in the Authorization header and is NEVER logged, never echoed, and never
//   included in any error text.
// - An idempotency key (Resend keeps it 24h, max 256 chars) deduplicates a
//   send when a webhook is retried or a request is repeated after a lost
//   response. Callers pass a stable per-event key (e.g. a Stripe session id).
// - Failures return { ok:false } with a short error code; callers decide
//   what the user sees. Only the HTTP status and a truncated provider
//   message are logged — never the request body.

const RESEND_URL = 'https://api.resend.com/emails';

export async function sendResendEmail(env, options) {
  const { from, to, replyTo, subject, text, attachments, idempotencyKey } = options;

  if (!env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY not set; cannot send email');
    return { ok: false, error: 'email_not_configured' };
  }

  const headers = {
    Authorization: `Bearer ${env.RESEND_API_KEY}`,
    'Content-Type': 'application/json',
  };
  if (idempotencyKey) {
    headers['Idempotency-Key'] = idempotencyKey;
  }

  const body = { from, to, subject, text };
  if (replyTo) body.reply_to = replyTo;
  if (attachments) body.attachments = attachments;

  let res;
  try {
    res = await fetch(RESEND_URL, {
      method: 'POST',
      headers,
      body: JSON.stringify(body),
    });
  } catch (err) {
    // Network failure before Resend saw the request. Log the message only —
    // never the key, never the body.
    console.error('Resend request failed:', err && err.message ? err.message : 'network error');
    return { ok: false, error: 'network_error' };
  }

  if (!res.ok) {
    let detail = '';
    try {
      const data = await res.json();
      detail = data && data.message ? String(data.message) : '';
    } catch {
      try {
        detail = (await res.text()).slice(0, 200);
      } catch {
        detail = '';
      }
    }
    console.error('Resend send failed:', res.status, detail.slice(0, 200));
    return { ok: false, error: `resend_${res.status}` };
  }

  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { ok: true, id: data.id || null };
}
