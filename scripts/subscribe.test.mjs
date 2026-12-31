import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { SIGNUP_PAGES, onRequest, onRequestGet, onRequestPost, resetSignupLimits } from "../functions/api/subscribe.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SITEKEY = "0x4AAAAAAAtestkey";
const SECRET = "turnstile-secret-value";
const SEGMENT = "78261eea-8f8b-4381-83c6-79fa7120f1cf";
const originalFetch = globalThis.fetch;

let calls;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

function installFetch(handler) {
  calls = [];
  globalThis.fetch = async (url, init) => {
    const href = String(url);
    const body = init && init.body !== undefined ? String(init.body) : "";
    calls.push({ href, method: init && init.method, body, headers: init && init.headers });
    return handler(href, body, init);
  };
}

function route(href, body) {
  if (href.includes("/siteverify")) {
    const params = new URLSearchParams(body);
    const token = params.get("response");
    if (token === "good-token") {
      return jsonResponse({ success: true, action: "subscribe", hostname: "heatpress-settings.co.uk" });
    }
    if (token === "wrong-host") {
      return jsonResponse({ success: true, action: "subscribe", hostname: "evil.example" });
    }
    if (token === "wrong-action") {
      return jsonResponse({ success: true, action: "login", hostname: "heatpress-settings.co.uk" });
    }
    if (token === "replay") {
      return jsonResponse({ success: false, "error-codes": ["timeout-or-duplicate"] });
    }
    if (token === "http-error") return jsonResponse({ success: false }, 500);
    return jsonResponse({ success: false, "error-codes": ["invalid-input-response"] });
  }
  if (href.endsWith("/emails")) return jsonResponse({ id: "email_1" });
  if (href.endsWith("/contacts")) {
    if (body.includes("duplicate@example.co.uk")) {
      return jsonResponse({ name: "validation_error", message: "A contact with this email already exists" }, 422);
    }
    if (body.includes("broken@example.co.uk")) return jsonResponse({ name: "api_error", message: "nope" }, 500);
    return jsonResponse({ object: "contact", id: "contact_1" }, 201);
  }
  if (href.includes("/segments/")) return jsonResponse({ object: "contact_segment" });
  if (href.includes("/contacts/") && (calls.at(-1) || {}).method === "PATCH") {
    return jsonResponse({ object: "contact", id: "contact_1" });
  }
  return jsonResponse({ message: "unexpected " + href }, 500);
}

beforeEach(() => {
  resetSignupLimits();
  installFetch((href, body) => route(href, body));
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function post(body, env = { RESEND_API_KEY: "re_test" }, headers = {}) {
  const page = Object.prototype.hasOwnProperty.call(body, "page") ? body.page : "/";
  const refererPath = headers.referer || (page ? `https://heatpress-settings.co.uk${page}` : "https://heatpress-settings.co.uk/");
  const request = new Request("https://heatpress-settings.co.uk/api/subscribe", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      origin: "https://heatpress-settings.co.uk",
      referer: refererPath,
      "sec-fetch-site": "same-origin",
      "sec-fetch-mode": "cors",
      "sec-fetch-dest": "empty",
      "cf-connecting-ip": "203.0.113.8",
      ...headers
    },
    body: JSON.stringify(body)
  });
  return onRequestPost({ request, env });
}

async function read(res) {
  return { status: res.status, body: await res.json(), retryAfter: res.headers.get("retry-after") };
}

function emails() {
  return calls.filter((call) => call.href.endsWith("/emails")).map((call) => JSON.parse(call.body));
}

describe("subscribe", () => {
  it("sends the cheat sheet and keeps the inbox fallback when no segment is set", async () => {
    const res = await read(await post({ email: "Ada@Example.co.uk", website: "", page: "/" }));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(emails().length, 2);
    assert.deepEqual(emails()[0].to, ["ada@example.co.uk"]);
    assert.equal(emails()[0].subject, "Your heat press settings cheat sheet");
    assert.match(emails()[0].text, /unsubscribe/);
    assert.deepEqual(emails()[1].to, ["hello@heatpress-settings.co.uk"]);
    assert.match(emails()[1].text, /not configured/);
    assert.match(emails()[1].text, /Page: \//);
    assert.equal(calls[0].headers.authorization, "Bearer re_test");
  });

  it("stores a Resend contact and does not email hello@ when a segment id is set", async () => {
    const res = await read(await post(
      { email: "ada@example.co.uk", website: "", page: "/methods/dtf" },
      { RESEND_API_KEY: "re_test", RESEND_SEGMENT_ID: SEGMENT }
    ));
    assert.equal(res.status, 200);
    assert.equal(emails().length, 1);
    const created = calls.find((call) => call.href.endsWith("/contacts"));
    assert.equal(created.method, "POST");
    const payload = JSON.parse(created.body);
    assert.equal(payload.email, "ada@example.co.uk");
    assert.equal(payload.unsubscribed, false);
    assert.deepEqual(payload.segments, [{ id: SEGMENT }]);
    assert.ok(calls.some((call) => call.href.endsWith(`/contacts/ada%40example.co.uk/segments/${SEGMENT}`)));
    assert.equal(emails().some((mail) => mail.to[0].startsWith("hello@")), false);
  });

  it("accepts RESEND_AUDIENCE_ID as the segment id", async () => {
    const res = await read(await post(
      { email: "ada@example.co.uk", page: "/" },
      { RESEND_API_KEY: '"re_test"', RESEND_AUDIENCE_ID: `'${SEGMENT}'` }
    ));
    assert.equal(res.status, 200);
    assert.equal(emails().length, 1);
    assert.equal(calls[0].headers.authorization, "Bearer re_test");
  });

  it("adds an existing contact to the segment without emailing hello@", async () => {
    const res = await read(await post(
      { email: "duplicate@example.co.uk", page: "/" },
      { RESEND_API_KEY: "re_test", RESEND_SEGMENT_ID: SEGMENT }
    ));
    assert.equal(res.status, 200);
    assert.equal(emails().length, 1);
    assert.ok(calls.some((call) => call.method === "POST" && call.href.includes("/segments/")));
    assert.ok(calls.some((call) => call.method === "PATCH"));
  });

  it("keeps the inbox copy when contact storage fails", async () => {
    const res = await read(await post(
      { email: "broken@example.co.uk", page: "/" },
      { RESEND_API_KEY: "re_test", RESEND_SEGMENT_ID: SEGMENT }
    ));
    assert.equal(res.body.ok, true);
    assert.equal(emails().length, 2);
    assert.match(emails()[1].text, /storage failed/);
  });

  it("still treats the contact as stored when segment attach fails after create", async () => {
    installFetch((href, body) => {
      if (href.includes("/segments/")) return jsonResponse({ name: "api_error" }, 500);
      return route(href, body);
    });
    const res = await read(await post(
      { email: "ada@example.co.uk", page: "/" },
      { RESEND_API_KEY: "re_test", RESEND_SEGMENT_ID: SEGMENT }
    ));
    assert.equal(res.body.ok, true);
    assert.equal(emails().length, 1);
  });

  it("rejects the bot shape: no page, no origin", async () => {
    const request = new Request("https://heatpress-settings.co.uk/api/subscribe", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ email: "person@example.co.uk", page: "unknown" })
    });
    const res = await read(await onRequestPost({ request, env: { RESEND_API_KEY: "re_test" } }));
    assert.equal(res.status, 403);
    assert.equal(calls.length, 0);
  });

  it("rejects a missing page, a wrong origin, a mismatched referer, and non-browser fetch metadata", async () => {
    const env = { RESEND_API_KEY: "re_test" };
    const missing = await read(await post({ email: "ada@example.co.uk", page: "" }, env));
    const unknown = await read(await post({ email: "ada@example.co.uk", page: "unknown" }, env));
    const otherSite = await read(await post({ email: "ada@example.co.uk", page: "/" }, env, { origin: "https://evil.example" }));
    const www = await read(await post({ email: "ada@example.co.uk", page: "/" }, env, { origin: "https://www.heatpress-settings.co.uk" }));
    const mismatch = await read(await post(
      { email: "ada@example.co.uk", page: "/" },
      env,
      { referer: "https://heatpress-settings.co.uk/methods/dtf/" }
    ));
    const noFetchMeta = await read(await post(
      { email: "ada@example.co.uk", page: "/" },
      env,
      { "sec-fetch-site": "", "sec-fetch-mode": "", "sec-fetch-dest": "" }
    ));
    for (const res of [missing, unknown, otherSite, www, mismatch, noFetchMeta]) {
      assert.equal(res.status, 403);
    }
    assert.equal(calls.length, 0);
  });

  it("accepts a signup page with or without a trailing slash when the referer matches", async () => {
    const res = await read(await post(
      { email: "ada@example.co.uk", page: "/fabrics/cotton" },
      { RESEND_API_KEY: "re_test" },
      { referer: "https://heatpress-settings.co.uk/fabrics/cotton?ref=1" }
    ));
    assert.equal(res.status, 200);
    assert.match(emails()[1].text, /Page: \/fabrics\/cotton\//);
  });

  it("pretends the honeypot succeeded and sends nothing", async () => {
    const res = await read(await post({ email: "ada@example.co.uk", website: "https://spam.example", page: "unknown" }));
    assert.equal(res.status, 200);
    assert.equal(res.body.ok, true);
    assert.equal(calls.length, 0);
  });

  it("rejects a bad email, a non-JSON post, and an oversized body before calling Resend", async () => {
    const badEmail = await read(await post({ email: "not-an-email", page: "/" }));
    assert.equal(badEmail.status, 400);
    const request = new Request("https://heatpress-settings.co.uk/api/subscribe", {
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        origin: "https://heatpress-settings.co.uk"
      },
      body: "email=ada@example.co.uk"
    });
    const form = await read(await onRequestPost({ request, env: { RESEND_API_KEY: "re_test" } }));
    assert.equal(form.status, 400);
    const huge = await read(await post({ email: "ada@example.co.uk", page: "/", pad: "x".repeat(5000) }));
    assert.equal(huge.status, 400);
    assert.equal(calls.length, 0);
  });

  it("limits repeat sends from one IP and still allows another IP", async () => {
    const env = { RESEND_API_KEY: "re_test" };
    for (let i = 0; i < 8; i += 1) {
      const res = await read(await post({ email: `p${i}@example.co.uk`, page: "/" }, env, { "cf-connecting-ip": "203.0.113.50" }));
      assert.equal(res.status, 200);
    }
    const blocked = await read(await post(
      { email: "ninth@example.co.uk", page: "/" },
      env,
      { "cf-connecting-ip": "203.0.113.50" }
    ));
    assert.equal(blocked.status, 429);
    assert.equal(blocked.retryAfter, "600");
    const other = await read(await post(
      { email: "other@example.co.uk", page: "/" },
      env,
      { "cf-connecting-ip": "203.0.113.51" }
    ));
    assert.equal(other.status, 200);
    assert.equal(emails().some((mail) => mail.to[0] === "ninth@example.co.uk"), false);
  });

  it("leaves Turnstile off until both keys are set", async () => {
    const off = await read(await onRequestGet({ env: {} }));
    assert.deepEqual(off.body, { ok: true, turnstile: false });
    const half = await read(await onRequestGet({ env: { TURNSTILE_SITE_KEY: SITEKEY } }));
    assert.equal(half.body.turnstile, false);
    assert.equal(half.body.sitekey, undefined);
    const posted = await read(await post(
      { email: "ada@example.co.uk", page: "/" },
      { RESEND_API_KEY: "re_test", TURNSTILE_SECRET_KEY: SECRET }
    ));
    assert.equal(posted.status, 503);
    assert.equal(calls.length, 0);
  });

  it("requires a siteverify pass for the production host and subscribe action", async () => {
    const env = {
      RESEND_API_KEY: "re_test",
      RESEND_SEGMENT_ID: SEGMENT,
      TURNSTILE_SITE_KEY: `"${SITEKEY}"`,
      TURNSTILE_SECRET_KEY: SECRET
    };
    const config = await read(await onRequestGet({ env }));
    assert.equal(config.body.turnstile, true);
    assert.equal(config.body.sitekey, SITEKEY);
    assert.equal(JSON.stringify(config.body).includes(SECRET), false);

    const missing = await read(await post({ email: "ada@example.co.uk", page: "/" }, env));
    assert.equal(missing.status, 403);
    assert.equal(calls.length, 0);

    const badHost = await read(await post({ email: "ada@example.co.uk", page: "/", "cf-turnstile-response": "wrong-host" }, env));
    assert.equal(badHost.status, 403);
    const badAction = await read(await post({ email: "ada@example.co.uk", page: "/", "cf-turnstile-response": "wrong-action" }, env));
    assert.equal(badAction.status, 403);
    const replay = await read(await post({ email: "ada@example.co.uk", page: "/", "cf-turnstile-response": "replay" }, env));
    assert.equal(replay.status, 403);
    const down = await read(await post({ email: "ada@example.co.uk", page: "/", "cf-turnstile-response": "http-error" }, env));
    assert.equal(down.status, 403);
    assert.equal(emails().length, 0);

    const ok = await read(await post(
      { email: "ada@example.co.uk", page: "/", "cf-turnstile-response": "good-token" },
      env,
      { "cf-connecting-ip": "203.0.113.77" }
    ));
    assert.equal(ok.status, 200);
    const verify = calls.find((call) => call.href.includes("/siteverify") && call.body.includes("good-token"));
    const params = new URLSearchParams(verify.body);
    assert.equal(params.get("secret"), SECRET);
    assert.equal(params.get("response"), "good-token");
    assert.equal(params.get("remoteip"), "203.0.113.77");
    assert.equal(emails().length, 1);
  });

  it("fails closed when siteverify cannot be reached", async () => {
    installFetch(() => { throw new Error("network"); });
    const res = await read(await post(
      { email: "ada@example.co.uk", page: "/", "cf-turnstile-response": "good-token" },
      { RESEND_API_KEY: "re_test", TURNSTILE_SITE_KEY: SITEKEY, TURNSTILE_SECRET_KEY: SECRET }
    ));
    assert.equal(res.status, 403);
    assert.equal(calls.filter((call) => call.href.endsWith("/emails")).length, 0);
  });

  it("rejects other methods", async () => {
    const res = await read(await onRequest());
    assert.equal(res.status, 405);
  });

  it("lists exactly the pages that render the cheat-sheet form", () => {
    const found = [];
    function walk(dir) {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name === "node_modules" || entry.name === "scripts" || entry.name === "functions") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full);
        else if (entry.name.endsWith(".html")) {
          const html = fs.readFileSync(full, "utf8");
          const rel = path.relative(root, full).split(path.sep).join("/");
          const urlPath = rel === "index.html" ? "/" : `/${rel.slice(0, -"index.html".length)}`;
          if (html.includes('class="signup-form"')) found.push(urlPath);
        }
      }
    }
    walk(root);
    assert.deepEqual(found.sort(), [...SIGNUP_PAGES].sort());
    for (const urlPath of found) {
      const rel = urlPath === "/" ? "index.html" : `${urlPath.slice(1)}index.html`;
      const html = fs.readFileSync(path.join(root, rel), "utf8");
      assert.match(html, /class="signup-turnstile"/);
      assert.match(html, /We keep your email address so we can send the cheat sheet/);
      assert.doesNotMatch(html, /Only your email address is kept/);
    }
  });
});
