// Resend integration tests — run with: npm test
// (or: node test/test-resend.mjs after `npm install`)
// Mocks global fetch; no real email is sent, no real Stripe calls, no real
// R2 writes. The webhook test forges a valid Stripe signature with a test
// secret, so signature verification runs for real.
// The Resend API key below is a fake placeholder, never a real credential.
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';

const { sendResendEmail } = await import('../functions/api/_shared/resend.js');
const { onRequestPost: submitFieldReport } = await import('../functions/api/submit-field-report.js');
const webhook = await import('../functions/api/webhook.js');
const { getDeliveryStatus, emailAlreadySent, markEmailSent } = await import('../functions/api/_shared/delivery-status.js');

let pass = 0, fail = 0;
function check(name, ok, extra = '') {
  if (ok) { pass++; console.log(`  PASS  ${name}`); }
  else { fail++; console.log(`  FAIL  ${name} ${extra}`); }
}

// ---- fetch mock -----------------------------------------------------------
let fetchCalls = [];
let fetchBehaviour = 'ok'; // 'ok' | 'fail-once' | 'fail-always' | 'fail-400' | 'fail-429' | 'fail-429-no-header' | 'fail-429-long' | 'throw'
function mockFetch(url, opts) {
  fetchCalls.push({ url, opts, body: opts && opts.body ? JSON.parse(opts.body) : null });
  if (typeof url === 'string' && url.includes('api.stripe.com')) {
    // Stripe listLineItems
    return Promise.resolve(new Response(JSON.stringify({
      data: [{ description: 'GridDownData Blueprint', amount_total: 2400 }],
    }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
  }
  if (fetchBehaviour === 'throw') return Promise.reject(new Error('mock network down'));
  if (fetchBehaviour === 'fail-always') {
    return Promise.resolve(new Response(JSON.stringify({ message: 'mock resend error' }), { status: 500, headers: { 'Content-Type': 'application/json' } }));
  }
  if (fetchBehaviour === 'fail-400') {
    return Promise.resolve(new Response(JSON.stringify({ message: 'mock validation error' }), { status: 400, headers: { 'Content-Type': 'application/json' } }));
  }
  if (fetchBehaviour === 'fail-429') {
    return Promise.resolve(new Response(JSON.stringify({ message: 'mock rate limited' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '1' } }));
  }
  if (fetchBehaviour === 'fail-429-no-header') {
    return Promise.resolve(new Response(JSON.stringify({ message: 'mock rate limited' }), { status: 429, headers: { 'Content-Type': 'application/json' } }));
  }
  if (fetchBehaviour === 'fail-429-long') {
    return Promise.resolve(new Response(JSON.stringify({ message: 'mock rate limited' }), { status: 429, headers: { 'Content-Type': 'application/json', 'Retry-After': '120' } }));
  }
  if (fetchBehaviour === 'fail-once' && fetchCalls.filter(c => c.url.includes('resend')).length === 1) {
    return Promise.resolve(new Response(JSON.stringify({ message: 'mock transient error' }), { status: 502, headers: { 'Content-Type': 'application/json' } }));
  }
  return Promise.resolve(new Response(JSON.stringify({ id: 're_test123' }), { status: 200, headers: { 'Content-Type': 'application/json' } }));
}
globalThis.fetch = mockFetch;

// Capture console output to prove the API key is never logged.
let logged = [];
const origWarn = console.warn, origErr = console.error, origLog = console.log;
console.warn = (...a) => { logged.push(a.map(String).join(' ')); origWarn(...a); };
console.error = (...a) => { logged.push(a.map(String).join(' ')); origErr(...a); };

const TEST_KEY = 're_TESTKEY_DO_NOT_USE_12345';
function reset() { fetchCalls = []; logged = []; fetchBehaviour = 'ok'; }

// ---- in-memory R2 mock (PDF bytes + delivery-status JSON) ------------------
const fakePdf = new TextEncoder().encode('%PDF-1.4 fake blueprint bytes');
function makeBucket() {
  const store = new Map();
  store.set('GridDown-Data-Blueprint.pdf', fakePdf);
  return {
    store,
    get: async (key) => {
      if (!store.has(key)) return null;
      const val = store.get(key);
      if (typeof val === 'string') {
        return { json: async () => JSON.parse(val), text: async () => val, arrayBuffer: async () => new TextEncoder().encode(val).buffer };
      }
      return { arrayBuffer: async () => val.buffer.slice(0), json: async () => JSON.parse(new TextDecoder().decode(val)) };
    },
    put: async (key, value) => { store.set(key, typeof value === 'string' ? value : new TextDecoder().decode(value)); },
  };
}

// ================= A. resend.js helper =================
console.log('== resend.js helper ==');
reset();
let r = await sendResendEmail({ RESEND_API_KEY: TEST_KEY }, {
  from: 'GridDownData <contact@griddowndata.com>',
  to: 'admin@example.com',
  replyTo: 'contact@griddowndata.com',
  subject: 'Hello',
  text: 'body text',
  idempotencyKey: 'test-key-1',
  attachments: [{ content: 'aGVsbG8=', filename: 'x.pdf', content_type: 'application/pdf' }],
});
check('helper returns ok + id on 200', r.ok === true && r.id === 're_test123');
{
  const c = fetchCalls[0];
  check('helper posts to api.resend.com/emails', c.url === 'https://api.resend.com/emails');
  check('helper uses POST', c.opts.method === 'POST');
  check('helper sends Bearer key', c.opts.headers.Authorization === `Bearer ${TEST_KEY}`);
  check('helper sets Content-Type json', c.opts.headers['Content-Type'] === 'application/json');
  check('helper sets Idempotency-Key', c.opts.headers['Idempotency-Key'] === 'test-key-1');
  check('helper body has from/to/subject/text', c.body.from === 'GridDownData <contact@griddowndata.com>' && c.body.to === 'admin@example.com' && c.body.subject === 'Hello' && c.body.text === 'body text');
  check('helper body has reply_to', c.body.reply_to === 'contact@griddowndata.com');
  check('helper body has attachment', Array.isArray(c.body.attachments) && c.body.attachments[0].filename === 'x.pdf' && c.body.attachments[0].content === 'aGVsbG8=');
}
check('helper never logs the API key', !logged.join('\n').includes(TEST_KEY));

reset();
r = await sendResendEmail({}, { from: 'a@b.com', to: 'c@d.com', subject: 'x', text: 'y' });
check('helper returns email_not_configured without key', r.ok === false && r.error === 'email_not_configured' && r.transient === false && fetchCalls.length === 0);

reset();
fetchBehaviour = 'fail-always';
r = await sendResendEmail({ RESEND_API_KEY: TEST_KEY }, { from: 'a@b.com', to: 'c@d.com', subject: 'x', text: 'y' });
check('helper returns ok:false + transient on 500', r.ok === false && r.error === 'resend_500' && r.transient === true);
check('helper logs status but not key on failure', logged.join('\n').includes('500') && !logged.join('\n').includes(TEST_KEY));

reset();
fetchBehaviour = 'fail-400';
r = await sendResendEmail({ RESEND_API_KEY: TEST_KEY }, { from: 'a@b.com', to: 'c@d.com', subject: 'x', text: 'y' });
check('helper returns ok:false + not transient on 400', r.ok === false && r.error === 'resend_400' && r.transient === false);

reset();
fetchBehaviour = 'fail-429';
r = await sendResendEmail({ RESEND_API_KEY: TEST_KEY }, { from: 'a@b.com', to: 'c@d.com', subject: 'x', text: 'y' });
check('helper returns ok:false + transient on 429', r.ok === false && r.error === 'resend_429' && r.transient === true);
check('helper parses Retry-After into retryAfterMs', r.retryAfterMs === 1000);

reset();
fetchBehaviour = 'fail-429-no-header';
r = await sendResendEmail({ RESEND_API_KEY: TEST_KEY }, { from: 'a@b.com', to: 'c@d.com', subject: 'x', text: 'y' });
check('helper 429 without Retry-After is transient with no retryAfterMs', r.ok === false && r.error === 'resend_429' && r.transient === true && r.retryAfterMs === undefined);

reset();
fetchBehaviour = 'fail-429-long';
r = await sendResendEmail({ RESEND_API_KEY: TEST_KEY }, { from: 'a@b.com', to: 'c@d.com', subject: 'x', text: 'y' });
check('helper caps a long Retry-After at 10s', r.retryAfterMs === 10000);

reset();
fetchBehaviour = 'throw';
r = await sendResendEmail({ RESEND_API_KEY: TEST_KEY }, { from: 'a@b.com', to: 'c@d.com', subject: 'x', text: 'y' });
check('helper returns network_error + transient on fetch throw', r.ok === false && r.error === 'network_error' && r.transient === true);

reset();
r = await sendResendEmail({ RESEND_API_KEY: TEST_KEY }, { from: 'a@b.com', to: 'c@d.com', subject: 'x', text: 'y' });
check('helper omits reply_to/attachments/idempotency when absent', fetchCalls[0].body.reply_to === undefined && fetchCalls[0].body.attachments === undefined && fetchCalls[0].opts.headers['Idempotency-Key'] === undefined);

// ================= A2. delivery-status.js =================
console.log('== delivery-status.js ==');
{
  const bucket = makeBucket();
  const env = { PDF_BUCKET: bucket };
  let st = await getDeliveryStatus(env, 'cs_x1');
  check('delivery status starts null', st === null);
  check('emailAlreadySent false when no status', emailAlreadySent(st, 'blueprint') === false);
  const marked = await markEmailSent(env, 'cs_x1', 'blueprint');
  check('markEmailSent writes', marked === true);
  st = await getDeliveryStatus(env, 'cs_x1');
  check('delivery status reads back blueprint sent', st && st.sent && st.sent.blueprint === true);
  check('emailAlreadySent true after mark', emailAlreadySent(st, 'blueprint') === true);
  check('emailAlreadySent false for other type', emailAlreadySent(st, 'order-notify') === false);
  check('delivery status stored under delivery-status/ prefix', [...bucket.store.keys()].some(k => k === 'delivery-status/cs_x1.json'));
  const noBucket = await getDeliveryStatus({}, 'cs_x1');
  check('delivery status degrades to null without bucket', noBucket === null);
  const noMark = await markEmailSent({}, 'cs_x1', 'blueprint');
  check('markEmailSent returns false without bucket', noMark === false);
}

// ================= B. submit-field-report.js =================
console.log('== submit-field-report.js ==');
const goodStory = {
  name: 'Test Reader', email: 'reader@example.com', location: 'Mississippi',
  background: '', bioLink: '', title: 'My generator story',
  story: 'When the power went out for three days we ran the generator outside, kept the fridge cold, and learned to check the oil every morning before starting it.',
  original: true, noFabrication: true, permission: true, age: true,
  formRenderedAt: Date.now() - 10000,
};
function fieldReq(body) {
  return new Request('https://griddowndata.com/api/submit-field-report', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
}
const fieldEnv = { RESEND_API_KEY: TEST_KEY, ALERT_EMAIL: 'alerts@example.com', FROM_EMAIL: 'GridDownData <contact@griddowndata.com>' };

reset();
let resp = await submitFieldReport({ request: fieldReq(goodStory), env: fieldEnv });
let j = await resp.json();
check('field report valid submission returns received:true', resp.status === 200 && j.received === true);
{
  const c = fetchCalls.find(x => x.url.includes('resend'));
  check('field report sends exactly one Resend call', fetchCalls.filter(x => x.url.includes('resend')).length === 1);
  check('field report to = ALERT_EMAIL', c.body.to === 'alerts@example.com');
  check('field report from = contact@', c.body.from.includes('contact@griddowndata.com'));
  check('field report reply_to = contributor email', c.body.reply_to === 'reader@example.com');
  check('field report subject has title', c.body.subject.includes('My generator story'));
  check('field report text contains story', c.body.text.includes('three days we ran the generator'));
  check('field report text contains contributor email', c.body.text.includes('reader@example.com'));
  check('field report sets idempotency key', typeof c.opts.headers['Idempotency-Key'] === 'string' && c.opts.headers['Idempotency-Key'].startsWith('field-report-'));
}
check('field report never logs the API key', !logged.join('\n').includes(TEST_KEY));
check('field report never calls SendGrid', !fetchCalls.some(x => x.url.includes('sendgrid')));

reset();
fetchBehaviour = 'fail-once';
resp = await submitFieldReport({ request: fieldReq(goodStory), env: fieldEnv });
j = await resp.json();
check('field report retries once and succeeds', resp.status === 200 && j.received === true && fetchCalls.filter(x => x.url.includes('resend')).length === 2);
{
  const keys = fetchCalls.filter(x => x.url.includes('resend')).map(x => x.opts.headers['Idempotency-Key']);
  check('field report retry reuses the same idempotency key', keys[0] === keys[1]);
}

reset();
fetchBehaviour = 'fail-always';
resp = await submitFieldReport({ request: fieldReq(goodStory), env: fieldEnv });
j = await resp.json();
check('field report persistent failure returns 502', resp.status === 502);
check('field report failure message names contact@ fallback', typeof j.error === 'string' && j.error.includes('contact@griddowndata.com'));
check('field report failure message says it was not saved', typeof j.error === 'string' && j.error.includes('not saved'));
check('field report failure attempts send twice (retry)', fetchCalls.filter(x => x.url.includes('resend')).length === 2);

reset();
fetchBehaviour = 'fail-429';
resp = await submitFieldReport({ request: fieldReq(goodStory), env: fieldEnv });
j = await resp.json();
check('field report 429 retries once then returns 502', resp.status === 502 && fetchCalls.filter(x => x.url.includes('resend')).length === 2);

reset();
fetchBehaviour = 'fail-400';
resp = await submitFieldReport({ request: fieldReq(goodStory), env: fieldEnv });
j = await resp.json();
check('field report 400 does not retry (1 call) then 502', resp.status === 502 && fetchCalls.filter(x => x.url.includes('resend')).length === 1);

reset();
resp = await submitFieldReport({ request: fieldReq(goodStory), env: { ALERT_EMAIL: 'alerts@example.com' } });
check('field report missing RESEND_API_KEY returns 503', resp.status === 503);
reset();
resp = await submitFieldReport({ request: fieldReq(goodStory), env: { RESEND_API_KEY: TEST_KEY } });
check('field report missing ALERT_EMAIL returns 503', resp.status === 503);

reset();
resp = await submitFieldReport({ request: fieldReq({ ...goodStory, story: 'too short' }), env: fieldEnv });
check('field report short story returns 400, no email sent', resp.status === 400 && fetchCalls.length === 0);

reset();
resp = await submitFieldReport({ request: fieldReq({ ...goodStory, website: 'http://spam.example' }), env: fieldEnv });
check('field report honeypot returns 400, no email sent', resp.status === 400 && fetchCalls.length === 0);

// ================= C. webhook.js =================
console.log('== webhook.js ==');
const WHSEC = 'whsec_testsecret123';
function makeSession(overrides = {}) {
  return {
    id: 'cs_test_session_abc123',
    payment_status: 'paid',
    amount_total: 2400,
    currency: 'usd',
    created: 1765000000,
    customer_details: { email: 'buyer@example.com', name: 'Test Buyer' },
    metadata: { product: 'diy-guide' },
    ...overrides,
  };
}
function hookReqFor(eventType, sessionObj) {
  const eventObj = { id: 'evt_test123', type: eventType, data: { object: sessionObj } };
  const payload = JSON.stringify(eventObj);
  const ts = Math.floor(Date.now() / 1000);
  const v1 = createHmac('sha256', WHSEC).update(`${ts}.${payload}`).digest('hex');
  return new Request('https://griddowndata.com/api/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': `t=${ts},v1=${v1}` },
    body: payload,
  });
}
function hookEnvFor(bucket) {
  return {
    STRIPE_SECRET_KEY: 'sk_test_123', STRIPE_WEBHOOK_SECRET: WHSEC,
    RESEND_API_KEY: TEST_KEY, ALERT_EMAIL: 'alerts@example.com',
    FROM_EMAIL: 'GridDownData <contact@griddowndata.com>',
    PDF_BUCKET: bucket, BASE_URL: 'https://griddowndata.com',
  };
}

// C1: paid completed order -> two emails, correct keys, attachment, status recorded
reset();
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env: hookEnvFor(bucket) });
  j = await resp.json().catch(() => ({}));
  check('webhook paid completed returns 200 received', resp.status === 200 && j.received === true);
  const resendCalls = fetchCalls.filter(x => x.url.includes('resend'));
  check('webhook sends two Resend emails (admin + buyer)', resendCalls.length === 2);
  const admin = resendCalls.find(x => x.body.to === 'alerts@example.com');
  const buyer = resendCalls.find(x => x.body.to === 'buyer@example.com');
  check('webhook admin email to ALERT_EMAIL', !!admin);
  check('webhook admin idempotency key = order-notify-session', admin && admin.opts.headers['Idempotency-Key'] === 'order-notify-cs_test_session_abc123');
  check('webhook admin reply_to = contact@', admin && admin.body.reply_to === 'contact@griddowndata.com');
  check('webhook admin subject has order id', admin && admin.body.subject.includes('abc123'));
  check('webhook buyer email to customer', !!buyer);
  check('webhook buyer idempotency key = blueprint-session', buyer && buyer.opts.headers['Idempotency-Key'] === 'blueprint-cs_test_session_abc123');
  check('webhook buyer reply_to = contact@', buyer && buyer.body.reply_to === 'contact@griddowndata.com');
  check('webhook buyer subject is Blueprint ready', buyer && buyer.body.subject === 'Your Grid-Down Data Blueprint is ready');
  check('webhook buyer text has download link', buyer && buyer.body.text.includes('/api/download?session_id=cs_test_session_abc123'));
  check('webhook buyer has PDF attachment', buyer && Array.isArray(buyer.body.attachments) && buyer.body.attachments[0].filename === 'GridDown-Data-Blueprint.pdf');
  check('webhook buyer attachment is base64 PDF', buyer && buyer.body.attachments[0].content === Buffer.from(fakePdf).toString('base64'));
  check('webhook buyer attachment content_type pdf', buyer && buyer.body.attachments[0].content_type === 'application/pdf');
  const st = await getDeliveryStatus({ PDF_BUCKET: bucket }, 'cs_test_session_abc123');
  check('webhook records delivery status for both emails', st && st.sent['order-notify'] === true && st.sent.blueprint === true);
  check('webhook never logs the API key', !logged.join('\n').includes(TEST_KEY));
  check('webhook never calls SendGrid', !fetchCalls.some(x => x.url.includes('sendgrid')));
}

// C2: same order delivered again -> no duplicate emails (delivery status)
reset();
{
  const bucket = makeBucket();
  const env = hookEnvFor(bucket);
  await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env });
  fetchCalls = []; logged = [];
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env });
  j = await resp.json().catch(() => ({}));
  check('webhook second delivery for same order returns 200', resp.status === 200 && j.received === true);
  check('webhook second delivery sends zero emails (status dedup)', fetchCalls.filter(x => x.url.includes('resend')).length === 0);
}

// C3: unpaid completed session -> no delivery (payment gate)
reset();
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession({ payment_status: 'unpaid' })), env: hookEnvFor(bucket) });
  j = await resp.json().catch(() => ({}));
  check('webhook unpaid completed returns 200', resp.status === 200 && j.received === true);
  check('webhook unpaid completed sends no email', fetchCalls.filter(x => x.url.includes('resend')).length === 0);
  const st = await getDeliveryStatus({ PDF_BUCKET: bucket }, 'cs_test_session_abc123');
  check('webhook unpaid completed records no delivery status', st === null);
}

// C4: async_payment_succeeded with paid status -> delivery happens
reset();
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.async_payment_succeeded', makeSession({ payment_status: 'paid' })), env: hookEnvFor(bucket) });
  j = await resp.json().catch(() => ({}));
  check('webhook async_payment_succeeded returns 200', resp.status === 200 && j.received === true);
  check('webhook async_payment_succeeded delivers (2 emails)', fetchCalls.filter(x => x.url.includes('resend')).length === 2);
}

// C5: transient customer delivery failure -> 500 (Stripe retries); permanent -> 200
reset();
fetchBehaviour = 'fail-always';
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env: hookEnvFor(bucket) });
  check('webhook transient delivery failure returns 500', resp.status === 500);
  const resendCalls = fetchCalls.filter(x => x.url.includes('resend'));
  check('webhook transient failure retried each email once', resendCalls.length === 4); // admin x2 + blueprint x2
  const st = await getDeliveryStatus({ PDF_BUCKET: bucket }, 'cs_test_session_abc123');
  check('webhook transient failure records no delivery status', st === null || Object.keys(st.sent || {}).length === 0);
}
reset();
fetchBehaviour = 'fail-400';
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env: hookEnvFor(bucket) });
  j = await resp.json().catch(() => ({}));
  check('webhook permanent (400) delivery failure returns 200', resp.status === 200 && j.received === true);
}

// C5b: 429 rate limiting is transient -> 500 (Stripe retries), retries once
reset();
fetchBehaviour = 'fail-429';
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env: hookEnvFor(bucket) });
  check('webhook 429 rate limiting returns 500', resp.status === 500);
  const resendCalls = fetchCalls.filter(x => x.url.includes('resend'));
  check('webhook 429 retried each email once', resendCalls.length === 4); // admin x2 + blueprint x2
}

// C6: OS Pack order while paused -> admin notified, no OS Pack email
reset();
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession({ metadata: { product: 'os-pack' }, amount_total: 4900 })), env: hookEnvFor(bucket) });
  j = await resp.json().catch(() => ({}));
  check('webhook OS Pack paused order returns 200', resp.status === 200 && j.received === true);
  const resendCalls = fetchCalls.filter(x => x.url.includes('resend'));
  check('webhook OS Pack paused sends only the admin email', resendCalls.length === 1 && resendCalls[0].body.to === 'alerts@example.com');
  check('webhook OS Pack paused sends no ospack email', !resendCalls.some(x => (x.opts.headers['Idempotency-Key'] || '').startsWith('ospack-')));
}

// C7: missing config -> 500 (visible, recoverable), not a silent 200; bad signature -> 400, no email
reset();
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env: { ...hookEnvFor(bucket), RESEND_API_KEY: undefined } });
  j = await resp.json().catch(() => ({}));
  check('webhook without RESEND_API_KEY returns 500 (not a silent 200)', resp.status === 500);
  check('webhook 500 names the missing config', typeof j.error === 'string' && j.error.includes('email_not_configured'));
  check('webhook without RESEND_API_KEY sends no email', fetchCalls.filter(x => x.url.includes('resend')).length === 0);
}
reset();
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env: { ...hookEnvFor(bucket), ALERT_EMAIL: undefined } });
  j = await resp.json().catch(() => ({}));
  check('webhook without ALERT_EMAIL returns 500', resp.status === 500);
  const resendCalls = fetchCalls.filter(x => x.url.includes('resend'));
  check('webhook without ALERT_EMAIL still sends the buyer email', resendCalls.length === 1 && resendCalls[0].body.to === 'buyer@example.com');
  const st = await getDeliveryStatus({ PDF_BUCKET: bucket }, 'cs_test_session_abc123');
  check('webhook without ALERT_EMAIL records the buyer delivery only', st && st.sent.blueprint === true && !st.sent['order-notify']);
}
reset();
{
  const bucket = makeBucket();
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env: { ...hookEnvFor(bucket), PDF_BUCKET: undefined } });
  j = await resp.json().catch(() => ({}));
  check('webhook without PDF_BUCKET returns 500', resp.status === 500);
  const resendCalls = fetchCalls.filter(x => x.url.includes('resend'));
  check('webhook without PDF_BUCKET still sends the admin email', resendCalls.length === 1 && resendCalls[0].body.to === 'alerts@example.com');
  check('webhook without PDF_BUCKET sends no buyer email', !resendCalls.some(x => x.body.to === 'buyer@example.com'));
}
reset();
{
  const bucket = makeBucket();
  bucket.store.delete('GridDown-Data-Blueprint.pdf');
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env: hookEnvFor(bucket) });
  j = await resp.json().catch(() => ({}));
  check('webhook with PDF missing from R2 returns 500', resp.status === 500);
  check('webhook PDF-missing 500 names pdf_missing', typeof j.error === 'string' && j.error.includes('pdf_missing'));
}

// C8: ORDER_WEBHOOK_URL fires once per order; a Stripe retry does not duplicate it
reset();
{
  const bucket = makeBucket();
  const env = { ...hookEnvFor(bucket), ORDER_WEBHOOK_URL: 'https://hooks.zapier.com/hooks/catch/test/abc123/' };
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env });
  j = await resp.json().catch(() => ({}));
  check('webhook with ORDER_WEBHOOK_URL returns 200', resp.status === 200 && j.received === true);
  const zapCalls = fetchCalls.filter(x => x.url.includes('hooks.zapier.com'));
  check('webhook calls ORDER_WEBHOOK_URL once on first delivery', zapCalls.length === 1);
  check('webhook order webhook payload has the order id', zapCalls[0] && zapCalls[0].body && zapCalls[0].body.orderId === 'cs_test_session_abc123');
  const st = await getDeliveryStatus({ PDF_BUCKET: bucket }, 'cs_test_session_abc123');
  check('webhook records order-webhook in delivery status', st && st.sent['order-webhook'] === true);
  // Second delivery for the same order (Stripe retry): no duplicate Zapier call, no duplicate emails.
  fetchCalls = []; logged = [];
  resp = await webhook.onRequestPost({ request: hookReqFor('checkout.session.completed', makeSession()), env });
  j = await resp.json().catch(() => ({}));
  check('webhook retry returns 200', resp.status === 200 && j.received === true);
  check('webhook retry does not call ORDER_WEBHOOK_URL again', fetchCalls.filter(x => x.url.includes('hooks.zapier.com')).length === 0);
  check('webhook retry sends no duplicate emails', fetchCalls.filter(x => x.url.includes('resend')).length === 0);
}
reset();
{
  const bucket = makeBucket();
  const badReq = new Request('https://griddowndata.com/api/webhook', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'stripe-signature': 't=1,v1=badbadbadbad' },
    body: JSON.stringify({ id: 'evt_test123', type: 'checkout.session.completed', data: { object: makeSession() } }),
  });
  resp = await webhook.onRequestPost({ request: badReq, env: hookEnvFor(bucket) });
  check('webhook bad signature returns 400', resp.status === 400);
  check('webhook bad signature sends no email', fetchCalls.filter(x => x.url.includes('resend')).length === 0);
}

// ================= D. share-your-story form (static checks) =================
console.log('== share-your-story form ==');
{
  const html = readFileSync(new URL('../share-your-story/index.html', import.meta.url), 'utf-8');
  const resetCount = (html.match(/form\.reset\(\)/g) || []).length;
  check('form has exactly one form.reset() call', resetCount === 1);
  const successIdx = html.indexOf('if (res.ok && data && data.received)');
  const resetIdx = html.indexOf('form.reset()');
  check('form.reset() is inside the success branch only', successIdx !== -1 && resetIdx > successIdx && resetIdx < html.indexOf('return;', resetIdx));
  check('form error path surfaces the server error message', html.includes("data.error"));
  check('form error path tells the user text is preserved', html.includes('Your entry is still in the form below'));
  check('form never clears fields on failure', !html.slice(html.indexOf("} else {", successIdx)).includes('form.reset()'));
}

// ---- summary ----
console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
