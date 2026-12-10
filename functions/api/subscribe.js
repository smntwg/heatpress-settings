// POST /api/subscribe — emails the cheat sheet via Resend.
// Real sign-ups are stored on a Resend segment when RESEND_SEGMENT_ID
// (or RESEND_AUDIENCE_ID) is set. Otherwise hello@ is emailed, which is
// the only record until that list exists.
// Turnstile runs only when both TURNSTILE_SITE_KEY and TURNSTILE_SECRET_KEY
// are set. Needs the Pages secret RESEND_API_KEY.

const FROM = "Heat Press Settings <hello@heatpress-settings.co.uk>";
const OWNER = "hello@heatpress-settings.co.uk";
const SITE_ORIGIN = "https://heatpress-settings.co.uk";
const SITE_HOST = "heatpress-settings.co.uk";
const TURNSTILE_ACTION = "subscribe";
const PDF_URL = "https://heatpress-settings.co.uk/downloads/heat-press-settings-cheat-sheet.pdf";
const EMAIL_RE = /^[^\s@<>()",;:]+@[^\s@<>()",;:]+\.[a-z]{2,}$/i;
const SITEKEY_RE = /^[0-9A-Za-z_-]{10,200}$/;
const SEGMENT_RE = /^[0-9A-Za-z_-]{8,80}$/;
const MAX_BODY = 4096;
// Best-effort brake inside one isolate. A distributed bot is stopped by
// Turnstile once both keys are set, not by this map.
const RATE_WINDOW_MS = 10 * 60 * 1000;
const RATE_MAX = 8;

// Pages that render the cheat-sheet form. Keep this in step with signupBox()
// in scripts/build.mjs (home, methods, fabrics, troubleshooting).
export const SIGNUP_PAGES = [
  "/",
  "/methods/standard-htv/",
  "/methods/glitter-htv/",
  "/methods/flock-htv/",
  "/methods/stretch-metallic-holographic-htv/",
  "/methods/sublimation-polyester/",
  "/methods/sublimation-mugs/",
  "/methods/sublimation-hard-blanks/",
  "/methods/dtf/",
  "/fabrics/cotton/",
  "/fabrics/polyester/",
  "/fabrics/poly-cotton/",
  "/fabrics/nylon/",
  "/fabrics/childrens-clothing/",
  "/fabrics/tote-bags/",
  "/fabrics/hoodies/",
  "/troubleshooting/vinyl-peeling/",
  "/troubleshooting/scorch-marks/",
  "/troubleshooting/sublimation-ghosting/",
  "/troubleshooting/faded-sublimation/"
];

const SIGNUP_PAGE_SET = new Set(SIGNUP_PAGES);
const recentSends = new Map();

export function resetSignupLimits() {
  recentSends.clear();
}

function json(body, status = 200, extra) {
  const headers = {
    "content-type": "application/json; charset=utf-8",
    "cache-control": "no-store",
    ...extra
  };
  return new Response(JSON.stringify(body), { status, headers });
}

function cleanEnv(value) {
  return String(value ?? "").trim().replace(/^["']|["']$/g, "");
}

function turnstileConfig(env) {
  const sitekey = cleanEnv(env && env.TURNSTILE_SITE_KEY);
  const secret = cleanEnv(env && env.TURNSTILE_SECRET_KEY);
  const siteOk = SITEKEY_RE.test(sitekey);
  const secretOk = secret.length > 0;
  if (siteOk && secretOk) return { mode: "on", sitekey, secret };
  if (!sitekey && !secret) return { mode: "off" };
  return { mode: "misconfigured" };
}

function segmentId(env) {
  const id = cleanEnv(env && env.RESEND_SEGMENT_ID) || cleanEnv(env && env.RESEND_AUDIENCE_ID);
  return SEGMENT_RE.test(id) ? id : "";
}

function normalisePage(value) {
  if (typeof value !== "string") return "";
  const raw = value.trim();
  if (!raw.startsWith("/") || raw.length > 200) return "";
  if (/[?#\\\s]/.test(raw) || raw.includes("//") || raw.includes("..")) return "";
  const path = raw === "/" ? "/" : (raw.endsWith("/") ? raw : raw + "/");
  return SIGNUP_PAGE_SET.has(path) ? path : "";
}

function clientIp(request) {
  return (request.headers.get("cf-connecting-ip") || "").trim();
}

function formProvenance(request, page) {
  if (request.headers.get("origin") !== SITE_ORIGIN) return "origin";
  const referer = request.headers.get("referer") || "";
  let refererUrl;
  try { refererUrl = new URL(referer); } catch { return "referer"; }
  if (refererUrl.origin !== SITE_ORIGIN) return "referer";
  if (normalisePage(refererUrl.pathname) !== page) return "referer";
  if (request.headers.get("sec-fetch-site") !== "same-origin") return "fetch-metadata";
  if (request.headers.get("sec-fetch-mode") !== "cors") return "fetch-metadata";
  if (request.headers.get("sec-fetch-dest") !== "empty") return "fetch-metadata";
  return "";
}

function tooMany(ip) {
  const now = Date.now();
  const key = ip || "unknown";
  const stamps = (recentSends.get(key) || []).filter((t) => now - t < RATE_WINDOW_MS);
  if (stamps.length >= RATE_MAX) {
    recentSends.set(key, stamps);
    return true;
  }
  stamps.push(now);
  recentSends.set(key, stamps);
  if (recentSends.size > 5000) {
    const oldest = recentSends.keys().next().value;
    recentSends.delete(oldest);
  }
  return false;
}

async function readJson(request) {
  const type = (request.headers.get("content-type") || "").toLowerCase().split(";")[0].trim();
  if (type !== "application/json") return { error: "type" };
  const declared = Number(request.headers.get("content-length") || "0");
  if (Number.isFinite(declared) && declared > MAX_BODY) return { error: "size" };
  const reader = request.body && request.body.getReader();
  if (!reader) return { error: "shape" };
  const chunks = [];
  let total = 0;
  while (true) {
    const step = await reader.read();
    if (step.done) break;
    total += step.value.byteLength;
    if (total > MAX_BODY) {
      await reader.cancel();
      return { error: "size" };
    }
    chunks.push(step.value);
  }
  const buf = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buf.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let data;
  try { data = JSON.parse(new TextDecoder().decode(buf)); } catch { return { error: "shape" }; }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { error: "shape" };
  return { data };
}

async function fetchTimeout(url, init) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 10000);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function resend(key, method, path, payload) {
  const init = {
    method,
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" }
  };
  if (payload !== undefined) init.body = JSON.stringify(payload);
  const res = await fetchTimeout("https://api.resend.com" + path, init);
  const text = await res.text();
  let body = null;
  try { body = text ? JSON.parse(text) : null; } catch { body = null; }
  return { ok: res.ok, status: res.status, body };
}

function duplicateContact(result) {
  if (!result || (result.status !== 409 && result.status !== 422)) return false;
  const name = String(result.body && result.body.name || "").toLowerCase();
  const message = String(result.body && result.body.message || "").toLowerCase();
  return name.includes("already") || name.includes("duplicate") || message.includes("already") || message.includes("duplicate");
}

async function storeContact(key, id, email) {
  const created = await resend(key, "POST", "/contacts", {
    email,
    unsubscribed: false,
    segments: [{ id }]
  });
  const encodedEmail = encodeURIComponent(email);
  const encodedId = encodeURIComponent(id);
  if (created.ok) {
    const added = await resend(key, "POST", `/contacts/${encodedEmail}/segments/${encodedId}`);
    if (!added.ok && !duplicateContact(added)) {
      console.log("resend segment add failed", added.status, added.body && added.body.name || "");
    }
    return { ok: true };
  }
  if (!duplicateContact(created)) {
    console.log("resend contact failed", created.status, created.body && created.body.name || "");
    return { ok: false };
  }
  const added = await resend(key, "POST", `/contacts/${encodedEmail}/segments/${encodedId}`);
  if (!added.ok && !duplicateContact(added)) {
    console.log("resend segment add failed", added.status, added.body && added.body.name || "");
    return { ok: false };
  }
  const patched = await resend(key, "PATCH", `/contacts/${encodedEmail}`, { unsubscribed: false });
  if (!patched.ok) console.log("resend contact update failed", patched.status, patched.body && patched.body.name || "");
  return { ok: true };
}

async function verifyTurnstile(secret, token, ip) {
  if (typeof token !== "string" || token.length === 0 || token.length > 2048) return false;
  const body = new URLSearchParams({ secret, response: token });
  if (ip) body.set("remoteip", ip);
  let result;
  try {
    const res = await fetchTimeout("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body
    });
    if (!res.ok) return false;
    result = await res.json();
  } catch (err) {
    console.log("turnstile siteverify failed", err && err.name || "error");
    return false;
  }
  return result.success === true && result.action === TURNSTILE_ACTION && result.hostname === SITE_HOST;
}

export function subscriberEmail(to) {
  return {
    from: FROM,
    to: [to],
    reply_to: OWNER,
    subject: "Your heat press settings cheat sheet",
    headers: { "List-Unsubscribe": `<mailto:${OWNER}?subject=unsubscribe>` },
    text: `Thanks for asking for the cheat sheet.\n\nDownload the PDF here:\n${PDF_URL}\n\nIt lists the temperatures, times, pressures and peels from the manufacturer charts quoted on heatpress-settings.co.uk. Always test on a scrap first, and follow the instructions for the film or blank in your hand.\n\nWe will only email you about heatpress-settings.co.uk. To unsubscribe, just reply with "unsubscribe" and we will delete your address.\n\nHeat Press Settings\nhttps://heatpress-settings.co.uk/`,
    html: `<div style="font-family:Arial,Helvetica,sans-serif;color:#1c1b19;max-width:520px;line-height:1.5">
<div style="background:#242220;color:#f7f4ef;padding:14px 18px;font-family:Georgia,serif;font-size:18px">Heat press settings</div>
<div style="padding:18px;border:1px solid #d5d8db;border-top:0">
<p>Thanks for asking for the cheat sheet.</p>
<p><a href="${PDF_URL}" style="display:inline-block;background:#f0a04a;color:#1c1b19;padding:10px 16px;text-decoration:none;font-weight:bold;border-radius:4px">Download the cheat sheet (PDF)</a></p>
<p>It lists the temperatures, times, pressures and peels from the manufacturer charts quoted on the site. Always test on a scrap first, and follow the instructions for the film or blank in your hand.</p>
<p style="font-size:13px;color:#4e4b47">We will only email you about heatpress-settings.co.uk. To unsubscribe, reply with &ldquo;unsubscribe&rdquo; and we will delete your address. <a href="https://heatpress-settings.co.uk/privacy/" style="color:#9a4e08">Privacy notice</a>.</p>
</div></div>`
  };
}

function ownerNotice(email, page, time, why) {
  return {
    from: FROM,
    to: [OWNER],
    reply_to: email,
    subject: `New cheat sheet subscriber: ${email}`,
    text: `New cheat sheet signup\n\nEmail: ${email}\nPage: ${page}\nTime: ${time}\nRecord: ${why}\n\nKeep this email as your record of consent. If they reply "unsubscribe", delete this email and remove the address from Resend if it is there.`
  };
}

async function send(key, payload) {
  const cleaned = cleanEnv(key);
  const result = await resend(cleaned, "POST", "/emails", payload);
  if (!result.ok) {
    const err = new Error(`Resend ${result.status}`);
    err.status = result.status;
    err.reason = result.body && result.body.name;
    throw err;
  }
  return result.body;
}

export async function onRequestGet({ env }) {
  const turnstile = turnstileConfig(env || {});
  if (turnstile.mode === "on") return json({ ok: true, turnstile: true, sitekey: turnstile.sitekey });
  return json({ ok: true, turnstile: false });
}

export async function onRequestPost({ request, env }) {
  const config = env || {};
  let parsed;
  try { parsed = await readJson(request); } catch { return json({ ok: false, error: "Bad request." }, 400); }
  if (parsed.error) return json({ ok: false, error: "Bad request." }, 400);
  const data = parsed.data;
  // Honeypot: bots fill the hidden "website" field. Pretend success.
  if (data.website) return json({ ok: true });

  const page = normalisePage(data.page);
  const provenance = page ? formProvenance(request, page) : "page";
  if (!page || provenance) {
    console.log("subscribe rejected", provenance || "page");
    return json({ ok: false, error: "Please use the sign-up form on the site." }, 403);
  }

  const email = String(data.email || "").trim().toLowerCase();
  if (email.length > 254 || !EMAIL_RE.test(email)) {
    return json({ ok: false, error: "Please enter a valid email address." }, 400);
  }

  const turnstile = turnstileConfig(config);
  if (turnstile.mode === "misconfigured") {
    console.log("turnstile misconfigured");
    return json({ ok: false, error: "Signup is not set up yet. Please try again later." }, 503);
  }
  if (turnstile.mode === "on") {
    const passed = await verifyTurnstile(turnstile.secret, data["cf-turnstile-response"], clientIp(request));
    if (!passed) return json({ ok: false, error: "The spam check failed. Please try again." }, 403);
  }

  const ip = clientIp(request);
  if (tooMany(ip)) {
    return json({ ok: false, error: "Too many attempts. Please wait a few minutes and try again." }, 429, { "retry-after": "600" });
  }

  const key = cleanEnv(config.RESEND_API_KEY);
  if (!key) return json({ ok: false, error: "Signup is not set up yet. Please try again later." }, 503);

  try {
    await send(key, subscriberEmail(email));
  } catch (err) {
    console.log("subscriber send failed", err.status || "fetch", err.reason || "");
    return json({ ok: false, error: "Sorry, we could not send the email just now. Please try again later." }, 500);
  }

  const id = segmentId(config);
  const time = new Date().toISOString();
  if (id) {
    try {
      const stored = await storeContact(key, id, email);
      if (stored.ok) return json({ ok: true });
    } catch (err) {
      console.log("resend contact failed", err && err.name || "error");
    }
    try {
      await send(key, ownerNotice(email, page, time, "Resend contact storage failed, so this inbox copy is the list."));
    } catch (err) {
      console.log("owner notify failed", err.status || "fetch");
    }
    return json({ ok: true });
  }

  const rawSegment = cleanEnv(config.RESEND_SEGMENT_ID) || cleanEnv(config.RESEND_AUDIENCE_ID);
  if (rawSegment) console.log("subscribe segment id ignored");
  try {
    await send(key, ownerNotice(email, page, time, "Resend segment is not configured, so this inbox copy is the list."));
  } catch (err) {
    console.log("owner notify failed", err.status || "fetch");
  }
  return json({ ok: true });
}

export function onRequest() {
  return json({ ok: false, error: "Use POST." }, 405);
}
