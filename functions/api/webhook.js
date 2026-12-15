import { getStripe } from './_shared/stripe.js';
import { sendResendEmail } from './_shared/resend.js';
import { getDeliveryStatus, emailAlreadySent, markEmailSent } from './_shared/delivery-status.js';
import { DIGITAL_PRODUCTS, arrayBufferToBase64 } from './_shared/digital.js';
import { watermarkPdf } from './_shared/watermark.js';
import { presignR2Get, r2Configured } from './_shared/r2-presign.js';
import { OS_PACK_FILES } from './_shared/os-pack-manifest.js';
import { OS_PACK_PAUSED } from './_shared/os-pack-pause.js';

// Payment is confirmed only when Stripe says the session is paid, or when
// no payment was required (a 100%-off coupon). Any other status means the
// money has not cleared — never deliver a product for it.
const PAYMENT_CONFIRMED = ['paid', 'no_payment_required'];

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json' },
  });
}

function formatAddress(addr) {
  if (!addr) return 'Not provided';
  const parts = [
    addr.line1,
    addr.line2,
    addr.city,
    addr.state,
    addr.postal_code,
    addr.country,
  ].filter(Boolean);
  return parts.join(', ');
}

function formatEmailBody(order) {
  const lines = [
    `New GridDownData order received`,
    ``,
    `Stripe Session: ${order.orderId}`,
    `Status: ${order.status}`,
    `Created: ${order.created}`,
    ``,
    `Customer: ${order.customer_name || 'Not provided'}`,
    `Email: ${order.customer_email || 'Not provided'}`,
    ``,
    `Product: ${order.product || 'N/A'}`,
    `Total: ${(order.amount_total / 100).toFixed(2)} ${order.currency.toUpperCase()}`,
    ``,
    `Shipping address:`,
    formatAddress(order.shipping),
    ``,
    `Items:`,
    ...order.items.map((i) => ` - ${i.name}: ${(i.amount / 100).toFixed(2)} ${order.currency.toUpperCase()}`),
  ];
  return lines.join('\n');
}

// Downstream order webhook (ORDER_WEBHOOK_URL — a Zapier / Make / own
// endpoint, optional, set in the Cloudflare dashboard). A Stripe retry
// must not duplicate the downstream action, so this call is gated on the
// same durable delivery status as the emails: it fires once per order and
// is skipped on a retry. Best-effort: a failed call is logged, NOT marked
// sent, and does NOT fail the webhook — the order is still fulfilled by
// email. A later Stripe retry (for any reason) re-attempts it. See
// delivery-status.js: this is best-effort deduplication, not a guarantee.
async function notifyOrderWebhook(order, env) {
  if (!env.ORDER_WEBHOOK_URL) return { ok: true, skipped: true };
  try {
    const status = await getDeliveryStatus(env, order.orderId);
    if (emailAlreadySent(status, 'order-webhook')) {
      console.log('Order webhook already sent for', order.orderId, '; skipping');
      return { ok: true, skipped: true };
    }
    const res = await fetch(env.ORDER_WEBHOOK_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(order),
    });
    if (!res.ok) {
      console.warn(`ORDER_WEBHOOK_URL returned ${res.status}`);
      return { ok: false };
    }
    await markEmailSent(env, order.orderId, 'order-webhook');
    return { ok: true };
  } catch (err) {
    console.error('Failed to call ORDER_WEBHOOK_URL:', err);
    return { ok: false };
  }
}

// Email helpers return a result object so the caller can decide the HTTP
// response: { ok:true, skipped? } when the email went out, was already sent,
// or was not applicable; { ok:false, transient, error } when a send was
// attempted and failed, or when a required configuration/binding is
// missing. A skipped email is a success — it was sent by an earlier
// webhook invocation for the same order, or it does not apply to this
// order. A missing configuration is NOT a skip: it is a failure, and a
// transient one — the webhook returns 500 so the failure is visible in
// Stripe and a retry after the config is fixed can succeed. Returning 200
// for a missing config would silently classify an unfulfilled order as a
// success.
async function notifyEmail(order, env) {
  try {
    if (!env.RESEND_API_KEY || !env.ALERT_EMAIL) {
      console.error('Email not configured; cannot send order notification', {
        hasResendKey: !!env.RESEND_API_KEY,
        hasAlertEmail: !!env.ALERT_EMAIL,
      });
      return { ok: false, transient: true, error: 'email_not_configured' };
    }
    const status = await getDeliveryStatus(env, order.orderId);
    if (emailAlreadySent(status, 'order-notify')) {
      console.log('Order notification already sent for', order.orderId, '; skipping');
      return { ok: true, skipped: true };
    }
    const fromEmail = env.FROM_EMAIL || 'GridDownData <contact@griddowndata.com>';
    // Idempotency key is the Stripe session id: a retried webhook for the
    // same order cannot send the admin a duplicate notification.
    // One retry on a transient failure, reusing the same idempotency key.
    // The retry waits the Retry-After Resend asked for (429), if any.
    let result = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      result = await sendResendEmail(env, {
        from: fromEmail,
        to: env.ALERT_EMAIL,
        replyTo: 'contact@griddowndata.com',
        subject: `New GridDownData order ${order.orderId.slice(-6)}`,
        text: formatEmailBody(order),
        idempotencyKey: `order-notify-${order.orderId}`,
      });
      if (result.ok || !result.transient) break;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, result.retryAfterMs ?? 500));
      }
    }
    if (!result.ok) {
      console.warn('Order notification email failed:', result.error);
      return { ok: false, transient: !!result.transient, error: result.error };
    }
    await markEmailSent(env, order.orderId, 'order-notify');
    return { ok: true };
  } catch (err) {
    console.error('Failed to send email notification:', err);
    return { ok: false, transient: true, error: 'notification_error' };
  }
}

// Deliver the purchased PDF to the customer, attached to an email, when the
// order is a digital product. Pulls the file from the private R2 bucket.
async function deliverDigitalProduct(order, env) {
  try {
    const item = DIGITAL_PRODUCTS[order.product];
    if (!item) return { ok: true, skipped: true }; // not a digital product — nothing to deliver
    // A missing email configuration or R2 binding is a deployment failure,
    // not a successful fulfillment: return a transient failure so the
    // webhook answers 500 (visible in Stripe, retried after the config is
    // fixed) instead of a silent 200. The buyer email is order data, not
    // configuration — if it is absent the email cannot be sent, but the
    // buyer still has the thank-you-page download link and the admin
    // notification alerts Chad, so that case stays a skip.
    if (!env.RESEND_API_KEY) { console.error('RESEND_API_KEY not set; cannot deliver PDF'); return { ok: false, transient: true, error: 'email_not_configured' }; }
    if (!env.PDF_BUCKET) { console.error('PDF_BUCKET not bound; cannot deliver PDF'); return { ok: false, transient: true, error: 'pdf_bucket_not_configured' }; }
    if (!order.customer_email) { console.warn('No customer email on order; cannot deliver PDF'); return { ok: true, skipped: true }; }

    const status = await getDeliveryStatus(env, order.orderId);
    if (emailAlreadySent(status, 'blueprint')) {
      console.log('Blueprint email already sent for', order.orderId, '; skipping');
      return { ok: true, skipped: true };
    }

    const object = await env.PDF_BUCKET.get(item.key);
    if (!object) { console.error('PDF missing from R2:', item.key); return { ok: false, transient: true, error: 'pdf_missing' }; }
    const original = await object.arrayBuffer();
    let bytes = new Uint8Array(original);
    try {
      bytes = await watermarkPdf(original, { email: order.customer_email, orderId: order.orderId });
    } catch (err) {
      console.error('Watermarking failed for email delivery, sending original:', err);
    }
    const base64 = arrayBufferToBase64(bytes);

    const fromEmail = env.FROM_EMAIL || 'GridDownData <contact@griddowndata.com>';
    const baseUrl = env.BASE_URL || 'https://griddowndata.com';
    const downloadUrl = `${baseUrl}/api/download?session_id=${order.orderId}`;

    // One retry on a transient failure, reusing the same idempotency key so
    // a retry after a lost response cannot send a second copy. The key is
    // the Stripe session id: a retried webhook for the same order cannot
    // email the buyer a second copy of the Blueprint. The retry waits the
    // Retry-After Resend asked for (429), if any.
    let result = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      result = await sendResendEmail(env, {
        from: fromEmail,
        to: order.customer_email,
        replyTo: 'contact@griddowndata.com',
        subject: 'Your Grid-Down Data Blueprint is ready',
        text:
          `Thanks for your order.\n\n` +
          `Your Grid-Down Data Blueprint is attached to this email as a PDF.\n` +
          `You can also download it here (link tied to your purchase): ${downloadUrl}\n\n` +
          `Save it somewhere safe — once downloaded it works with no internet.\n\n` +
          `— GridDownData`,
        attachments: [{
          content: base64,
          filename: item.filename,
          content_type: 'application/pdf',
        }],
        idempotencyKey: `blueprint-${order.orderId}`,
      });
      if (result.ok || !result.transient) break;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, result.retryAfterMs ?? 500));
      }
    }
    if (!result.ok) {
      console.warn('Digital delivery email failed:', result.error);
      return { ok: false, transient: !!result.transient, error: result.error };
    }
    await markEmailSent(env, order.orderId, 'blueprint');
    return { ok: true };
  } catch (err) {
    console.error('Failed to deliver digital product:', err);
    return { ok: false, transient: true, error: 'delivery_error' };
  }
}

// Deliver the OS Pack when the order is that product. Unlike the single
// watermarked PDF, this bundle is ~86GB across many files — far too large to
// attach to an email or stream through this Worker. Instead we generate
// time-limited, direct-to-R2 links (one per file, see os-pack-manifest.js)
// and email those links. The same links are also fetched live by
// thank-you.html so the buyer isn't purely dependent on the email arriving.
async function deliverOsPack(order, env) {
  try {
    if (order.product !== 'os-pack') return { ok: true, skipped: true }; // not this product — nothing to do

    // TEMPORARY PAUSE (2026-11-20): OsmAnd content licensing review — see
    // _shared/os-pack-pause.js. Do NOT generate or email new OS Pack
    // download links while the review is in progress, even if a checkout
    // session created before the pause completes afterwards. The order is
    // still recorded by the admin notification (notifyEmail) above, so a
    // stray completed OS Pack payment is visible and can be handled
    // (refund or manual fulfillment once licensing is resolved).
    if (OS_PACK_PAUSED) {
      console.warn('OS Pack delivery paused (licensing review): no links generated for order', order.orderId);
      return { ok: true, skipped: true };
    }

    if (!env.RESEND_API_KEY) { console.error('RESEND_API_KEY not set; cannot email OS Pack links'); return { ok: false, transient: true, error: 'email_not_configured' }; }
    if (!order.customer_email) { console.warn('No customer email on order; cannot deliver OS Pack'); return { ok: true, skipped: true }; }
    if (!r2Configured(env)) { console.error('R2_* env vars not set; cannot generate OS Pack links'); return { ok: false, transient: true, error: 'r2_not_configured' }; }

    const status = await getDeliveryStatus(env, order.orderId);
    if (emailAlreadySent(status, 'ospack')) {
      console.log('OS Pack email already sent for', order.orderId, '; skipping');
      return { ok: true, skipped: true };
    }

    const files = await Promise.all(
      OS_PACK_FILES.map(async (f) => ({
        label: f.label,
        url: await presignR2Get(env, f.key, { filename: f.filename }),
      }))
    );

    const baseUrl = env.BASE_URL || 'https://griddowndata.com';
    const downloadPageUrl = `${baseUrl}/thank-you.html?session_id=${encodeURIComponent(order.orderId)}&product=os-pack`;
    const fromEmail = env.FROM_EMAIL || 'GridDownData <contact@griddowndata.com>';

    const linkLines = files.map((f) => `- ${f.label}: ${f.url}`).join('\n');
    const body =
      `Thanks for your order.\n\n` +
      `Your OS Pack is a large bundle (multiple files), so it's delivered as direct download ` +
      `links below instead of an email attachment. Each link works on its own — download them one at a time, ` +
      `and if one is interrupted you only need to retry that file, not the whole bundle.\n\n` +
      `These links expire in 48 hours. You can also revisit your download page any time before then:\n` +
      `${downloadPageUrl}\n\n` +
      `${linkLines}\n\n` +
      `Optional free resource: Download iFixit for personal use from https://library.kiwix.org/. Search for iFixit and save the ZIM file in your 01_Kiwix_Offline_Wikis folder.\n\n` +
      `Save everything somewhere safe — once downloaded it all works with no internet.\n\n` +
      `— GridDownData`;

    // One retry on a transient failure, reusing the same idempotency key.
    // The key is the Stripe session id: a retried webhook for the same
    // order cannot email the buyer a second set of OS Pack links. The
    // retry waits the Retry-After Resend asked for (429), if any.
    let result = null;
    for (let attempt = 0; attempt < 2; attempt++) {
      result = await sendResendEmail(env, {
        from: fromEmail,
        to: order.customer_email,
        replyTo: 'contact@griddowndata.com',
        subject: 'Your GridDownData OS Pack downloads are ready',
        text: body,
        idempotencyKey: `ospack-${order.orderId}`,
      });
      if (result.ok || !result.transient) break;
      if (attempt === 0) {
        await new Promise((resolve) => setTimeout(resolve, result.retryAfterMs ?? 500));
      }
    }
    if (!result.ok) {
      console.warn('OS Pack delivery email failed:', result.error);
      return { ok: false, transient: !!result.transient, error: result.error };
    }
    await markEmailSent(env, order.orderId, 'ospack');
    return { ok: true };
  } catch (err) {
    console.error('Failed to deliver OS Pack:', err);
    return { ok: false, transient: true, error: 'ospack_error' };
  }
}

export async function onRequestPost(context) {
  const { request, env } = context;

  if (!env.STRIPE_SECRET_KEY) {
    return jsonResponse({ error: 'Stripe secret key not configured.' }, 500);
  }
  if (!env.STRIPE_WEBHOOK_SECRET) {
    return jsonResponse({ error: 'Stripe webhook secret not configured.' }, 500);
  }

  const payload = await request.text();
  const sig = request.headers.get('stripe-signature');
  const stripe = getStripe(env);

  let event;
  try {
    event = await stripe.webhooks.constructEventAsync(
      payload,
      sig,
      env.STRIPE_WEBHOOK_SECRET
    );
  } catch (err) {
    console.error('Webhook signature verification failed:', err.message);
    return jsonResponse({ error: 'Invalid signature.' }, 400);
  }

  // Both events mean "this order is now paid": checkout.session.completed
  // fires when checkout finishes (card payments are already paid here), and
  // checkout.session.async_payment_succeeded fires later when an
  // asynchronous payment method (bank transfer, some wallets) clears.
  // Anything else is not a paid order and gets no delivery.
  if (event.type === 'checkout.session.completed' || event.type === 'checkout.session.async_payment_succeeded') {
    const session = event.data.object;

    // Never deliver a product before the money has cleared. A completed
    // session with an async method reports payment_status 'unpaid' — the
    // async_payment_succeeded event will arrive later and deliver then.
    if (!PAYMENT_CONFIRMED.includes(session.payment_status)) {
      console.warn('Payment not confirmed for session', session.id, 'status:', session.payment_status, '; skipping delivery');
      return jsonResponse({ received: true });
    }

    // Pull line items so we know exactly what was purchased.
    let items = [];
    try {
      const lineItems = await stripe.checkout.sessions.listLineItems(session.id, { limit: 10 });
      items = lineItems.data.map((i) => ({
        name: i.description,
        amount: i.amount_total,
      }));
    } catch (err) {
      console.error('Failed to list line items:', err);
    }

    const order = {
      orderId: session.id,
      status: session.payment_status,
      amount_total: session.amount_total,
      currency: session.currency,
      customer_email: session.customer_details?.email || null,
      customer_name: session.customer_details?.name || null,
      shipping: session.shipping_details?.address || session.customer_details?.shipping?.address || null,
      product: session.metadata?.product || null,
      items,
      created: new Date(session.created * 1000).toISOString(),
    };

    // The downstream order webhook is deduped by the delivery status and
    // best-effort: a failed call is logged and re-attempted on a later
    // retry, but it does not fail the webhook on its own.
    await notifyOrderWebhook(order, env);
    const notification = await notifyEmail(order, env);        // admin notification
    const delivery = await deliverDigitalProduct(order, env); // customer PDF delivery (diy-guide)
    const osPack = await deliverOsPack(order, env);         // customer download links (os-pack)

    // Recovery for a failed step: return 500 so Stripe retries this
    // webhook. Already-sent emails and the downstream webhook call are
    // skipped via the durable delivery status, so a retry cannot
    // duplicate them — it only re-attempts the ones that failed. A
    // missing email configuration or R2 binding is a deployment problem,
    // not a successful fulfillment: it returns 500 (visible in Stripe,
    // retried after the config is fixed) instead of a silent 200.
    // Permanent failures (bad address, validation) return 200 instead:
    // retrying cannot fix them, and the buyer still has the thank-you-
    // page download link as the recovery path.
    const failures = [];
    if (notification && notification.ok === false && notification.transient) failures.push(`order-notify: ${notification.error || 'failed'}`);
    if (delivery && delivery.ok === false && delivery.transient) failures.push(`blueprint: ${delivery.error || 'failed'}`);
    if (osPack && osPack.ok === false && osPack.transient) failures.push(`ospack: ${osPack.error || 'failed'}`);
    if (failures.length > 0) {
      return jsonResponse({ error: `Order processing failed (${failures.join('; ')}). Stripe will retry.` }, 500);
    }
  }

  return jsonResponse({ received: true });
}
