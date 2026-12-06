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
// - Failures return { ok:false } with a short error code and a `transient`
//   flag (true for network errors, Resend 5xx, and HTTP 429 rate limiting —
//   worth retrying; false for 4xx validation errors and missing config).
//   A 429 also carries `retryAfterMs` when Resend sends a Retry-After
//   header (seconds, capped at 10s — a longer wait is deferred to the
//   platform retry, e.g. Stripe re-delivering the webhook). Callers use
//   retryAfterMs as the delay before their one retry, falling back to
//   500ms. Callers decide what the user sees and whether to retry. Only
//   the HTTP status and a truncated provider message are logged — never
//   the request body.

const RESEND_URL = 'https://api.resend.com/emails';

export async function sendResendEmail(env, options) {
  const { from, to, replyTo, subject, text, attachments, idempotencyKey } = options;

  if (!env.RESEND_API_KEY) {
    console.warn('RESEND_API_KEY not set; cannot send email');
    return { ok: false, error: 'email_not_configured', transient: false };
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
    return { ok: false, error: 'network_error', transient: true };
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
    // 5xx and 429 are transient (worth a retry); other 4xx are permanent.
    // A 429 is rate limiting, not a rejection — the request may succeed
    // after the wait Resend asks for (Retry-After, in seconds).
    const isTransient = res.status >= 500 || res.status === 429;
    let retryAfterMs;
    if (res.status === 429) {
      const raw = res.headers.get('retry-after');
      const secs = raw ? parseInt(raw, 10) : NaN;
      if (!Number.isNaN(secs) && secs >= 0) {
        // Cap the in-function wait at 10s; a longer Retry-After is
        // deferred to the platform retry (the webhook's 500, or the
        // user's retry) rather than holding this function open.
        retryAfterMs = Math.min(secs * 1000, 10000);
      }
    }
    return {
      ok: false,
      error: `resend_${res.status}`,
      transient: isTransient,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    };
  }

  let data = {};
  try {
    data = await res.json();
  } catch {
    data = {};
  }
  return { ok: true, id: data.id || null };
}
