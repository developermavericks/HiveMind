// Tests for sign-in: accounts, sessions, throttling, roles, CSRF and security headers.
import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync, mkdtempSync, mkdirSync, copyFileSync, cpSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { hashPassword, verifyPassword, passwordProblem } from "../src/auth.mjs";

process.env.HIVEMIND_LLM = "off";
process.env.HIVEMIND_AUTH_IP_LIMIT = "1000"; // generous, so ordinary tests never trip the per-IP limit (one test lowers it)
const bcg = JSON.parse(readFileSync(new URL("../config/bcg.json", import.meta.url), "utf8"));

async function boot() {
  const root = mkdtempSync(join(tmpdir(), "auth-"));
  mkdirSync(join(root, "src")); mkdirSync(join(root, "data"));
  cpSync(new URL("../config", import.meta.url), join(root, "config"), { recursive: true });
  cpSync(new URL("../src/ui", import.meta.url), join(root, "src", "ui"), { recursive: true });
  for (const f of ["dashboard.html", "login.html"]) copyFileSync(new URL(`../src/${f}`, import.meta.url), join(root, "src", f));
  const { serve } = await import("../src/server.mjs");
  const server = await serve({ root, bcg, port: 0, autoSync: false, log: () => {} });
  const base = `http://127.0.0.1:${server.address().port}`;
  const H = { "content-type": "application/json", "x-requested-with": "hivemind" };
  const call = (method, path, body, cookie, extra = {}) => fetch(base + path, { method, redirect: "manual", headers: { ...(method === "GET" ? {} : H), ...(cookie ? { cookie } : {}), ...extra }, body: body === undefined ? undefined : JSON.stringify(body) });
  const cookieOf = (r) => (r.headers.get("set-cookie") || "").split(";")[0];
  return { root, server, base, call, cookieOf, close: () => server.close() };
}
const PW = "correct horse battery staple";

test("passwords: scrypt hashes verify, differ per salt, and weak ones are refused", async () => {
  const a = await hashPassword(PW), b = await hashPassword(PW);
  assert.match(a, /^scrypt\$32768\$8\$1\$/);
  assert.notEqual(a, b);
  assert.equal(await verifyPassword(PW, a), true);
  assert.equal(await verifyPassword(PW + "x", a), false);
  assert.equal(await verifyPassword(PW, "scrypt$999999999$8$1$AA==$AA=="), false); // absurd parameters are refused, not computed
  assert.match(passwordProblem("short"), /10 characters/);
  assert.ok(passwordProblem("password123"));
  assert.ok(passwordProblem("aaaaaaaaaaaa"));
  assert.ok(passwordProblem("alexander-the-great", { email: "x@y.com", name: "Alexander" }));
  assert.equal(passwordProblem(PW, { email: "a@b.com", name: "Ann Lee" }), null);
});

test("auth: first account is the admin, later ones wait for approval, and the whole flow holds", async () => {
  const t = await boot();
  try {
    assert.equal((await (await t.call("GET", "/api/auth/state")).json()).setup, true);
    // weak password and bad email are rejected
    assert.equal((await t.call("POST", "/api/auth/signup", { name: "Ada", email: "ada@x.com", password: "short" })).status, 400);
    assert.equal((await t.call("POST", "/api/auth/signup", { name: "Ada", email: "nope", password: PW })).status, 400);
    const s1 = await (await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "Ada@X.com", password: PW })).json();
    assert.deepEqual([s1.status, s1.first], ["active", true]);
    assert.equal((await (await t.call("GET", "/api/auth/state")).json()).setup, false);
    // second sign-up is pending and can log in (waiting screen on UI), but data APIs return 403
    const s2 = await (await t.call("POST", "/api/auth/signup", { name: "Bob Member", email: "bob@x.com", password: PW, client: "BCG" })).json();
    assert.deepEqual([s2.status, s2.first], ["pending", false]);
    const pend = await t.call("POST", "/api/auth/login", { email: "bob@x.com", password: PW });
    assert.equal(pend.status, 200);
    const pendC = t.cookieOf(pend);
    assert.equal((await (await t.call("GET", "/api/auth/me", undefined, pendC)).json()).user.status, "pending");
    const pendApi = await t.call("GET", "/api/status", undefined, pendC);
    assert.equal(pendApi.status, 403);
    assert.equal((await pendApi.json()).code, "pending_approval");
    // wrong password gives 401; unknown email gives 404 with code not_registered
    const w1 = await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: "wrong-password-1" });
    const w2 = await t.call("POST", "/api/auth/login", { email: "ghost@x.com", password: "wrong-password-1" });
    assert.equal(w1.status, 401);
    assert.equal(w2.status, 404);
    assert.equal((await w2.json()).code, "not_registered");
    // admin logs in; cookie flags
    const li = await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW });
    assert.equal(li.status, 200);
    const raw = li.headers.get("set-cookie");
    assert.match(raw, /^hm_session=/); assert.match(raw, /HttpOnly/); assert.match(raw, /SameSite=Strict/); assert.match(raw, /Path=\//); assert.match(raw, /Max-Age=604800/);
    assert.ok(!/Secure/.test(raw)); // plain http on localhost
    const adminC = t.cookieOf(li);
    assert.equal((await (await t.call("GET", "/api/auth/me", undefined, adminC)).json()).user.role, "admin");
    // admin sees the pending user and approves
    const list = (await (await t.call("GET", "/api/users", undefined, adminC)).json()).users;
    const ada = list.find((u) => u.email === "ada@x.com");
    assert.equal(ada.online, true);
    assert.ok(ada.lastSeenAt > 0);
    const bob = list.find((u) => u.email === "bob@x.com");
    assert.equal(bob.status, "pending");
    assert.equal((await t.call("POST", "/api/users/approve", { id: bob.id }, adminC)).status, 200);
    const bl = await t.call("POST", "/api/auth/login", { email: "bob@x.com", password: PW });
    assert.equal(bl.status, 200);
    const bobC = t.cookieOf(bl);
    // member: can read, cannot do admin things
    assert.equal((await t.call("GET", "/api/status", undefined, bobC)).status, 200);
    assert.equal((await t.call("POST", "/api/run", {}, bobC)).status, 403);
    assert.equal((await t.call("POST", "/api/integrations/toggle", { name: "x", enabled: true }, bobC)).status, 403);
    assert.equal((await t.call("GET", "/api/users", undefined, bobC)).status, 403);
    assert.equal((await t.call("POST", "/api/tuning/apply", { confirm: true }, bobC)).status, 403);
    // the last admin cannot be disabled or demoted, and nobody can disable themselves
    const adminRow = list.find((u) => u.email === "ada@x.com");
    assert.equal((await t.call("POST", "/api/users/disable", { id: adminRow.id }, adminC)).status, 400);
    assert.equal((await t.call("POST", "/api/users/role", { id: adminRow.id, role: "member" }, adminC)).status, 400);
    // reset gives a one-time password, kills sessions, and the member can sign in with it
    const rs = await (await t.call("POST", "/api/users/reset", { id: bob.id }, adminC)).json();
    assert.equal(rs.temporaryPassword.length, 16);
    assert.equal((await t.call("GET", "/api/status", undefined, bobC)).status, 401);
    assert.equal((await t.call("POST", "/api/auth/login", { email: "bob@x.com", password: rs.temporaryPassword })).status, 200);
  } finally { t.close(); }
});

test("auth: five wrong passwords lock the account, even for the right password", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada", email: "ada@x.com", password: PW });
    for (let i = 0; i < 5; i++) assert.equal((await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: `wrong-password-${i}` })).status, 401);
    const locked = await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW });
    assert.equal(locked.status, 429);
    assert.ok(+locked.headers.get("retry-after") > 0);
    assert.match((await locked.json()).error, /minute/);
    // an address that does not exist locks the same way (no way to tell it apart)
    for (let i = 0; i < 5; i++) await t.call("POST", "/api/auth/login", { email: "ghost@x.com", password: `wrong-password-${i}` });
    assert.equal((await t.call("POST", "/api/auth/login", { email: "ghost@x.com", password: PW })).status, 429);
  } finally { t.close(); }
});

test("auth: sessions end on logout and on password change, which also keeps the current session", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada", email: "ada@x.com", password: PW });
    const c1 = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    const c2 = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    assert.notEqual(c1, c2);
    assert.equal((await t.call("GET", "/api/status", undefined, c1)).status, 200);
    // wrong current password is refused; a weak new one too
    assert.equal((await t.call("POST", "/api/auth/password", { current: "nope-nope-nope", next: "another long passphrase 1" }, c1)).status, 400);
    assert.equal((await t.call("POST", "/api/auth/password", { current: PW, next: "short" }, c1)).status, 400);
    assert.equal((await t.call("POST", "/api/auth/password", { current: PW, next: "another long passphrase 1" }, c1)).status, 200);
    assert.equal((await t.call("GET", "/api/status", undefined, c1)).status, 200); // this session stays
    assert.equal((await t.call("GET", "/api/status", undefined, c2)).status, 401); // the other one is gone
    assert.equal((await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW })).status, 401);
    const lo = await t.call("POST", "/api/auth/logout", {}, c1);
    assert.equal(lo.status, 200); assert.match(lo.headers.get("set-cookie"), /Max-Age=0/);
    assert.equal((await t.call("GET", "/api/status", undefined, c1)).status, 401);
  } finally { t.close(); }
});

test("auth: the gate - no cookie means 401 on the API, a redirect on the page, and the login page and its assets stay public", async () => {
  const t = await boot();
  try {
    assert.equal((await t.call("GET", "/api/status")).status, 401);
    assert.equal((await (await t.call("GET", "/api/status")).json()).login, "/login");
    assert.equal((await t.call("GET", "/api/auth/me")).status, 401);
    const home = await t.call("GET", "/");
    assert.equal(home.status, 302); assert.equal(home.headers.get("location"), "/login");
    const page = await t.call("GET", "/login");
    assert.equal(page.status, 200); assert.match(await page.text(), /<script src="\/ui\/login\.js/);
    for (const a of ["/ui/login.css", "/ui/login.js", "/ui/logo.png"]) assert.equal((await t.call("GET", a)).status, 200, a);
    assert.equal((await t.call("GET", "/ui/app.js")).status, 401); // the dashboard's own code needs a session
    // signed in: the page loads and /login bounces back to it
    await t.call("POST", "/api/auth/signup", { name: "Ada", email: "ada@x.com", password: PW });
    const c = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    assert.equal((await t.call("GET", "/", undefined, c)).status, 200);
    assert.equal((await t.call("GET", "/ui/app.js", undefined, c)).status, 200);
    const back = await t.call("GET", "/login", undefined, c);
    assert.equal(back.status, 302); assert.equal(back.headers.get("location"), "/");
  } finally { t.close(); }
});

test("auth: cross-site and header-less state changes are refused; every response carries the security headers", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada", email: "ada@x.com", password: PW });
    const c = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    // foreign Origin: refused by the host allowlist
    assert.equal((await t.call("POST", "/api/auth/logout", {}, c, { origin: "https://evil.example" })).status, 403);
    // no X-Requested-With and no Origin: refused
    const bare = await fetch(t.base + "/api/auth/logout", { method: "POST", headers: { "content-type": "application/json", cookie: c }, body: "{}" });
    assert.equal(bare.status, 403);
    // a same-host Origin is accepted without the header (what a browser sends from the dashboard)
    const own = await fetch(t.base + "/api/auth/password", { method: "POST", headers: { "content-type": "application/json", cookie: c, origin: t.base }, body: JSON.stringify({ current: "x", next: "y" }) });
    assert.equal(own.status, 400); // got past the CSRF check; the password itself was wrong
    const r = await t.call("GET", "/login");
    assert.match(r.headers.get("content-security-policy"), /script-src 'self'/);
    assert.match(r.headers.get("content-security-policy"), /frame-ancestors 'none'/);
    assert.equal(r.headers.get("x-frame-options"), "DENY");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    assert.equal(r.headers.get("referrer-policy"), "strict-origin-when-cross-origin");
    assert.equal(r.headers.get("cache-control"), "no-store");
    assert.ok((await t.call("GET", "/api/status")).headers.get("content-security-policy")); // on API errors too
    // a non-JSON body is not accepted for an admin write
    assert.equal((await fetch(t.base + "/api/run", { method: "POST", headers: { "content-type": "text/plain", "x-requested-with": "hivemind", cookie: c }, body: "x" })).status, 415);
  } finally { t.close(); }
});

test("auth: a per-IP limit stops floods of sign-in and sign-up attempts", async () => {
  const keep = process.env.HIVEMIND_AUTH_IP_LIMIT;
  process.env.HIVEMIND_AUTH_IP_LIMIT = "4";
  const t = await boot();
  try {
    let last;
    for (let i = 0; i < 6; i++) last = await t.call("POST", "/api/auth/login", { email: `u${i}@x.com`, password: "wrong-password" });
    assert.equal(last.status, 429);
    assert.ok(+last.headers.get("retry-after") > 0);
  } finally { t.close(); process.env.HIVEMIND_AUTH_IP_LIMIT = keep; }
});

test("auth: sign-in can be switched off explicitly, and then behaves as before", async () => {
  const root = mkdtempSync(join(tmpdir(), "noauth-"));
  mkdirSync(join(root, "src")); mkdirSync(join(root, "data"));
  cpSync(new URL("../config", import.meta.url), join(root, "config"), { recursive: true });
  copyFileSync(new URL("../src/dashboard.html", import.meta.url), join(root, "src", "dashboard.html"));
  const { serve } = await import("../src/server.mjs");
  const warnings = [];
  const server = await serve({ root, bcg, port: 0, autoSync: false, auth: false, log: (m) => warnings.push(m) });
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    assert.equal((await fetch(base + "/api/status")).status, 200);
    assert.ok(warnings.some((m) => /sign-in is switched OFF/.test(m)));
    assert.ok((await fetch(base + "/api/status")).headers.get("x-frame-options")); // headers still apply
  } finally { server.close(); }
});

test("members: pages and data meant for administrators are closed to normal accounts, and the status they get carries no service details", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "ada@x.com", password: PW });
    await t.call("POST", "/api/auth/signup", { name: "Bob Member", email: "bob@x.com", password: PW, client: "BCG" });
    const adminC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    const bob = (await (await t.call("GET", "/api/users", undefined, adminC)).json()).users.find((u) => u.email === "bob@x.com");
    await t.call("POST", "/api/users/approve", { id: bob.id }, adminC);
    const memC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "bob@x.com", password: PW }));
    for (const p of ["/api/integrations", "/api/usage", "/api/logs", "/api/quality", "/api/sources", "/api/journalists", "/api/journalists/status", "/api/notifications", "/api/system", "/api/companies", "/api/audit/queue", "/api/backtest", "/api/tuning"]) {
      assert.equal((await t.call("GET", p, undefined, memC)).status, 403, `${p} should be closed to members`);
      assert.notEqual((await t.call("GET", p, undefined, adminC)).status, 403, `${p} should be open to admins`);
    }
    // what a member may read still works
    for (const p of ["/api/overview", "/api/opportunities", "/api/labels?level=topic", "/api/entities", "/api/sentiment"]) assert.equal((await t.call("GET", p, undefined, memC)).status, 200, p);
    const ms = await (await t.call("GET", "/api/status", undefined, memC)).json(), as = await (await t.call("GET", "/api/status", undefined, adminC)).json();
    assert.deepEqual(ms.integrations, []); assert.ok(as.integrations.length > 0);
    assert.equal(ms.journalists, undefined);
  } finally { t.close(); }
});

test("members: every read endpoint the Trends and Opportunities pages call answers them (no 403 and no missing status fields)", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "ada@x.com", password: PW });
    await t.call("POST", "/api/auth/signup", { name: "Pooja Rana", email: "pooja@x.com", password: PW, client: "BCG" });
    const adminC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    const id = (await (await t.call("GET", "/api/users", undefined, adminC)).json()).users.find((u) => u.email === "pooja@x.com").id;
    await t.call("POST", "/api/users/approve", { id }, adminC);
    const memC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "pooja@x.com", password: PW }));
    const st = await (await t.call("GET", "/api/status", undefined, memC)).json();
    assert.ok(st.searchInterest && "configured" in st.searchInterest, "the page reads searchInterest.configured");
    for (const p of ["/api/labels?level=topic", "/api/labels?level=bracket", "/api/series?keys=b:economy", "/api/social?name=economy", "/api/entities", "/api/sentiment", "/api/origins?key=all", "/api/dates", "/api/config"]) {
      const r = await t.call("GET", p, undefined, memC);
      assert.notEqual(r.status, 403, `${p} must stay open to members`); assert.notEqual(r.status, 401, p);
    }
  } finally { t.close(); }
});

test("auth: forgot password only emails the link, and the new password must differ from the old one", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada", email: "ada@x.com", password: PW });
    const unk = await t.call("POST", "/api/auth/forgot-password", { email: "nobody@x.com" });
    assert.equal(unk.status, 404);
    assert.equal((await unk.json()).code, "not_registered");
    const f = await t.call("POST", "/api/auth/forgot-password", { email: "ada@x.com" });
    assert.equal(f.status, 200);
    const fj = await f.json();
    assert.equal(fj.resetUrl, undefined); // the link never comes back to the browser, only by email
    assert.match(fj.message, /A password reset link has been sent/);
    // stand in for the emailed link: put a known token in place of the one that was mailed
    const { DatabaseSync } = await import("node:sqlite");
    const { createHash } = await import("node:crypto");
    const db = new DatabaseSync(join(t.root, "data", "hivemind.db"));
    const token = "a".repeat(48);
    db.prepare("UPDATE password_resets SET token_hash = ? WHERE email = ? AND used = 0").run(createHash("sha256").update(token).digest("hex"), "ada@x.com");
    db.close();
    assert.equal((await t.call("POST", "/api/auth/reset-password", { token, password: PW })).status, 400); // same as the old one
    assert.equal((await t.call("POST", "/api/auth/reset-password", { token, password: "a brand new passphrase 7" })).status, 200);
    assert.equal((await t.call("POST", "/api/auth/reset-password", { token, password: "another new passphrase 8" })).status, 400); // a link works once
    assert.equal((await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW })).status, 401);
    const c = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: "a brand new passphrase 7" }));
    assert.ok(c);
    // change password: the new one must differ from the current one
    assert.equal((await t.call("POST", "/api/auth/password", { current: "a brand new passphrase 7", next: "a brand new passphrase 7" }, c)).status, 400);
    assert.equal((await t.call("POST", "/api/auth/password", { current: "a brand new passphrase 7", next: "third fresh passphrase 9" }, c)).status, 200);
    assert.equal((await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: "third fresh passphrase 9" })).status, 200);
  } finally { t.close(); }
});

test("auth: approved member with an unknown client = 403 client_not_configured and never BCG data", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "ada@x.com", password: PW });
    const adminC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));

    await t.call("POST", "/api/auth/signup", { name: "Charlie Unknown", email: "charlie@x.com", password: PW, client: "Acme Corp" });
    const list = (await (await t.call("GET", "/api/users", undefined, adminC)).json()).users;
    const charlie = list.find((u) => u.email === "charlie@x.com");
    assert.ok(charlie);
    assert.equal(charlie.clientRequested, "Acme Corp");

    assert.equal((await t.call("POST", "/api/users/approve", { id: charlie.id }, adminC)).status, 200);

    const cl = await t.call("POST", "/api/auth/login", { email: "charlie@x.com", password: PW });
    assert.equal(cl.status, 200);
    const charlieC = t.cookieOf(cl);

    const me = (await (await t.call("GET", "/api/auth/me", undefined, charlieC)).json()).user;
    assert.equal(me.status, "active");
    assert.equal(me.clientConfigured, false);

    const st = await t.call("GET", "/api/status", undefined, charlieC);
    assert.equal(st.status, 403);
    assert.equal((await st.json()).code, "client_not_configured");

    const ov = await t.call("GET", "/api/overview", undefined, charlieC);
    assert.equal(ov.status, 403);
    assert.equal((await ov.json()).code, "client_not_configured");
  } finally { t.close(); }
});

test("auth: forgot password works for pending accounts", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "ada@x.com", password: PW });
    await t.call("POST", "/api/auth/signup", { name: "Pending Dan", email: "dan@x.com", password: PW, client: "BCG" });

    const f = await t.call("POST", "/api/auth/forgot-password", { email: "dan@x.com" });
    assert.equal(f.status, 200);

    const { DatabaseSync } = await import("node:sqlite");
    const { createHash } = await import("node:crypto");
    const db = new DatabaseSync(join(t.root, "data", "hivemind.db"));
    const token = "b".repeat(48);
    db.prepare("UPDATE password_resets SET token_hash = ? WHERE email = ? AND used = 0").run(createHash("sha256").update(token).digest("hex"), "dan@x.com");
    db.close();

    const r = await t.call("POST", "/api/auth/reset-password", { token, password: "a fresh new password 123" });
    assert.equal(r.status, 200);

    const li = await t.call("POST", "/api/auth/login", { email: "dan@x.com", password: "a fresh new password 123" });
    assert.equal(li.status, 200);
    const danC = t.cookieOf(li);
    assert.equal((await (await t.call("GET", "/api/auth/me", undefined, danC)).json()).user.status, "pending");
  } finally { t.close(); }
});

test("auth: Google sign-in complete creates a pending user", async () => {
  const origClientId = process.env.GOOGLE_CLIENT_ID;
  const origClientSecret = process.env.GOOGLE_CLIENT_SECRET;
  process.env.GOOGLE_CLIENT_ID = "mock-client-id";
  process.env.GOOGLE_CLIENT_SECRET = "mock-client-secret";

  const realFetch = globalThis.fetch;
  globalThis.fetch = async (url, opts) => {
    if (typeof url === "string" && url.includes("oauth2.googleapis.com/token")) {
      const claims = {
        iss: "https://accounts.google.com",
        aud: "mock-client-id",
        email: "google-pending@example.com",
        email_verified: true,
        name: "Google Pending User",
        exp: Math.floor(Date.now() / 1000) + 3600
      };
      const id_token = "mockHeader." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".mockSig";
      return new Response(JSON.stringify({ id_token }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return realFetch(url, opts);
  };

  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "ada@x.com", password: PW });

    const startRes = await t.call("GET", "/api/auth/google/start");
    assert.equal(startRes.status, 302);
    const loc = new URL(startRes.headers.get("location"));
    const state = loc.searchParams.get("state");
    const stateCookie = (startRes.headers.get("set-cookie") || "").split(";")[0];

    const cbRes = await t.call("GET", `/api/auth/google/callback?state=${state}&code=mock-code`, undefined, stateCookie);
    assert.equal(cbRes.status, 200);
    const signCookie = (cbRes.headers.get("set-cookie") || "").split(";")[0];
    assert.match(signCookie, /^hm_gsign=/);

    const pendRes = await t.call("GET", "/api/auth/google/pending", undefined, signCookie);
    assert.equal(pendRes.status, 200);
    const pendInfo = await pendRes.json();
    assert.equal(pendInfo.email, "google-pending@example.com");

    const compRes = await t.call("POST", "/api/auth/google/complete", { client: "BCG" }, signCookie);
    assert.equal(compRes.status, 200);
    const compCookie = t.cookieOf(compRes);
    assert.ok(compCookie);

    const meRes = await t.call("GET", "/api/auth/me", undefined, compCookie);
    assert.equal(meRes.status, 200);
    const me = (await meRes.json()).user;
    assert.equal(me.email, "google-pending@example.com");
    assert.equal(me.status, "pending");
    assert.equal(me.role, "member");

    const stRes = await t.call("GET", "/api/status", undefined, compCookie);
    assert.equal(stRes.status, 403);
    assert.equal((await stRes.json()).code, "pending_approval");
  } finally {
    globalThis.fetch = realFetch;
    process.env.GOOGLE_CLIENT_ID = origClientId || "";
    process.env.GOOGLE_CLIENT_SECRET = origClientSecret || "";
    t.close();
  }
});

test("auth: reminders pick only pending users older than 4 h and repeat after 4 h", async () => {
  const root = mkdtempSync(join(tmpdir(), "remind-"));
  mkdirSync(join(root, "data"));
  const { DatabaseSync } = await import("node:sqlite");
  const { createAuth } = await import("../src/auth.mjs");
  const db = new DatabaseSync(join(root, "data", "hivemind.db"));
  const store = { db };
  const auth = createAuth({ store, root });

  const now = Date.now(), h = 3600e3;
  db.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u0', 'admin@x.com', 'Admin', 'hash', 'admin', 'active', ?)").run(now - 10 * h);
  db.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u1', 'fresh@x.com', 'Fresh', 'hash', 'member', 'pending', ?)").run(now - 1 * h);
  db.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at) VALUES ('u2', 'due@x.com', 'Due', 'hash', 'member', 'pending', ?)").run(now - 5 * h);
  db.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, reminded_at) VALUES ('u3', 'recent@x.com', 'Recent', 'hash', 'member', 'pending', ?, ?)").run(now - 8 * h, now - 1 * h);
  db.prepare("INSERT INTO users (id, email, name, pw_hash, role, status, created_at, reminded_at) VALUES ('u4', 'repeat@x.com', 'Repeat', 'hash', 'member', 'pending', ?, ?)").run(now - 10 * h, now - 5 * h);

  auth.remindPending();

  const getReminded = (id) => db.prepare("SELECT reminded_at FROM users WHERE id = ?").get(id)?.reminded_at;
  assert.equal(getReminded("u1"), null, "fresh user (< 4h) should not be reminded");
  assert.ok(getReminded("u2") >= now, "due user (> 4h) should be reminded");
  assert.equal(getReminded("u3"), now - 1 * h, "user reminded 1h ago should not be reminded again");
  assert.ok(getReminded("u4") >= now, "user reminded 5h ago should be reminded again");

  auth.stop();
  db.close();
});

test("auth: ping updates currentPage, kick/kick-all end sessions, and audit logs support days & CSV export", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "ada@x.com", password: PW });
    const adminC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    await t.call("POST", "/api/auth/signup", { name: "Bob Member", email: "bob@x.com", password: PW, client: "BCG" });
    const bobId = (await (await t.call("GET", "/api/users", undefined, adminC)).json()).users.find((u) => u.email === "bob@x.com").id;
    await t.call("POST", "/api/users/approve", { id: bobId }, adminC);
    const bobC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "bob@x.com", password: PW }));

    // Bob sends heartbeat with current screen. It shows him online but is NOT activity: last_seen (the 30-minute idle sign-out) does not move.
    const { DatabaseSync } = await import("node:sqlite");
    const seen = () => { const d = new DatabaseSync(join(t.root, "data", "hivemind.db")); try { return d.prepare("SELECT s.last_seen, s.ping_at FROM sessions s JOIN users u ON u.id = s.user_id WHERE u.email = ?").get("bob@x.com"); } finally { d.close(); } };
    const before = seen();
    await new Promise((r) => setTimeout(r, 20));
    assert.equal((await t.call("POST", "/api/auth/ping", { page: "Opportunities" }, bobC)).status, 200);
    const after = seen();
    assert.equal(after.last_seen, before.last_seen, "the heartbeat must not keep an idle session alive");
    assert.ok(after.ping_at > before.last_seen, "the heartbeat is recorded for the online list");
    const users = (await (await t.call("GET", "/api/users", undefined, adminC)).json()).users;
    const bobRow = users.find((u) => u.email === "bob@x.com");
    assert.equal(bobRow.online, true);
    assert.equal(bobRow.currentPage, "Opportunities");

    // Admin kicks Bob -> Bob's session immediately returns 401
    assert.equal((await t.call("POST", "/api/users/kick", { id: bobId }, adminC)).status, 200);
    assert.equal((await t.call("GET", "/api/status", undefined, bobC)).status, 401);

    // Bob logs back in, then admin runs kick-all -> Bob's session ends, admin's session stays valid
    const bobC2 = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "bob@x.com", password: PW }));
    const ka = await t.call("POST", "/api/users/kick-all", {}, adminC);
    assert.equal(ka.status, 200);
    assert.equal((await ka.json()).count, 1);
    assert.equal((await t.call("GET", "/api/status", undefined, bobC2)).status, 401);
    assert.equal((await t.call("GET", "/api/status", undefined, adminC)).status, 200);

    // Audit logs date filter & CSV export
    const csv = await t.call("GET", "/api/admin/audit-logs?days=1&export=csv", undefined, adminC);
    assert.equal(csv.status, 200);
    assert.match(csv.headers.get("content-type"), /text\/csv/);
    const csvText = await csv.text();
    assert.match(csvText, /"Timestamp \(IST\)","Name","Email"/);
    // a typed name that starts like a spreadsheet formula is exported as text
    await t.call("POST", "/api/auth/signup", { name: "=HYPERLINK(1)", email: "eve@x.com", password: PW, client: "BCG" });
    const eveId = (await (await t.call("GET", "/api/users", undefined, adminC)).json()).users.find((u) => u.email === "eve@x.com").id;
    await t.call("POST", "/api/users/approve", { id: eveId }, adminC);
    const eveC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "eve@x.com", password: PW }));
    await t.call("GET", "/api/overview?company=bcg", undefined, eveC);
    const csv2 = await (await t.call("GET", "/api/admin/audit-logs?export=csv", undefined, adminC)).text();
    assert.ok(!/(^|,)"=HYPERLINK/m.test(csv2), "no cell may start with =");
    if (csv2.includes("HYPERLINK")) assert.match(csv2, /"'=HYPERLINK\(1\)"/);
  } finally { t.close(); }
});

test("server: a page helper that stops is started again by itself", async () => {
  const t = await boot();
  try {
    const waitFor = async (ok, ms = 20000) => { const end = Date.now() + ms; while (Date.now() < end) { if (ok()) return true; await new Promise((r) => setTimeout(r, 100)); } return false; };
    assert.ok(await waitFor(() => t.server.helpers().some((h) => h.ready)), "a helper starts");
    const before = t.server.helpers().length;
    await t.server.helpers()[0].worker.terminate(); // what an out-of-memory stop looks like to the server
    assert.ok(await waitFor(() => t.server.helpers().length === before && t.server.helpers().every((h) => h.ready)), "the helper is back and ready");
  } finally { t.close(); }
});

test("leadership search: typing a news topic returns the best BCG partners for it (BCG only, partner ids from the list)", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "ada@x.com", password: PW });
    const adminC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    const r = await t.call("GET", "/api/pitch/suggest?company=bcg&q=" + encodeURIComponent("green hydrogen tenders"), undefined, adminC);
    assert.equal(r.status, 200);
    const j = await r.json();
    assert.ok(Array.isArray(j.partners) && j.partners.length >= 1, "at least one partner suggested");
    assert.ok(j.partners[0].name && j.partners[0].reason, "name and a plain reason");
    const short = await (await t.call("GET", "/api/pitch/suggest?company=bcg&q=ab", undefined, adminC)).json();
    assert.deepEqual(short.partners, []);
  } finally { t.close(); }
});

test("leadership search: the practice follows what was typed (green hydrogen -> Energy), not a word in one of the stories", async () => {
  const t = await boot();
  try {
    await t.call("POST", "/api/auth/signup", { name: "Ada Admin", email: "ada@x.com", password: PW });
    const adminC = t.cookieOf(await t.call("POST", "/api/auth/login", { email: "ada@x.com", password: PW }));
    const j = await (await t.call("GET", "/api/pitch/suggest?company=bcg&q=" + encodeURIComponent("green hydrogen"), undefined, adminC)).json();
    assert.equal(j.practice, "Energy");
    assert.equal(j.partners[0].practice, "Energy");
  } finally { t.close(); }
});
