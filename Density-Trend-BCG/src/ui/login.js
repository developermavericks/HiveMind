// Sign-in page logic. No inline script (the page's Content-Security-Policy forbids it). Talks only to /api/auth/*.
(() => {
  const $ = (id) => document.getElementById(id);
  const form = $("form"), msg = $("msg"), submit = $("submit"), tabs = $("tabs"), pw = $("password"), eye = $("eye");
  const btnForgot = $("btn-forgot"), btnBack = $("btn-back-signin"), altAction = $("alt-action");
  const fName = $("f-name"), fEmail = $("f-email"), fPassword = $("f-password"), fConfirm = $("f-confirm"), confirmPw = $("confirm-password");
  
  let mode = "signin", setup = false, busy = false, resetToken = "", google = false, gUser = null;
  if (location.hash === "#/google-client") mode = "gclient"; // back from Google, first time: ask for the client

  // Check URL query and hash for password reset token
  const urlParams = new URLSearchParams(window.location.search);
  resetToken = urlParams.get("token") || "";
  if (!resetToken && window.location.hash.includes("token=")) {
    const hashQuery = window.location.hash.split("?")[1] || "";
    resetToken = new URLSearchParams(hashQuery).get("token") || "";
  }
  if (resetToken) {
    mode = "reset";
    // Opened from the email link: no intro video, and the browser must not fill in the saved (old) password.
    document.body.classList.remove("intro");
    const pwIn = document.getElementById("password");
    pwIn.autocomplete = "new-password";
    pwIn.value = "";
    let typed = false;
    pwIn.addEventListener("input", () => { typed = true; }, { once: true });
    for (const ms of [100, 500, 1500]) setTimeout(() => { if (!typed) pwIn.value = ""; }, ms);
  }

  // The intro video plays once a day with the card hidden, then the card fades in over its last frame. Returning from Google,
  // password-reset links, reduced motion, Data Saver, or later visits the same day open the card straight away.
  const bg = $("bg"), START = 0.6;
  const today = new Date().toLocaleDateString("en-CA");
  let seenToday = false;
  try { seenToday = localStorage.getItem("hm_intro_day") === today; } catch { /* storage blocked */ }
  const skipIntro = !bg || !!resetToken || mode === "gclient" || urlParams.has("google") || seenToday;
  let shown = false;
  const reveal = () => { if (shown) return; shown = true; document.body.classList.remove("intro"); document.body.classList.add("after"); };
  const off = () => { if (bg) { bg.pause?.(); bg.classList.add("off"); } reveal(); };
  if (skipIntro) { off(); }
  else {
    const calm = matchMedia("(prefers-reduced-motion: reduce)").matches || navigator.connection?.saveData;
    if (calm) off();
    else {
      try { localStorage.setItem("hm_intro_day", today); } catch { /* storage blocked */ }
      bg.addEventListener("ended", reveal);
      bg.addEventListener("error", off);
      // The first 0.6 s of the clip is skipped (the #t=0.6 in the address does it; this covers a browser that ignores it).
      bg.addEventListener("loadedmetadata", () => { if (bg.currentTime < START) bg.currentTime = START; if (isFinite(bg.duration)) setTimeout(reveal, bg.duration * 1000 + 3000); });
      setTimeout(() => { if (bg.paused || bg.currentTime <= START) off(); }, 6000); // nothing has played after 6 s: do not keep people waiting
      bg.play?.().catch(off);
    }
  }

  const say = (text, ok = false, html = false) => {
    if (html) msg.innerHTML = text || "";
    else msg.textContent = text || "";
    msg.hidden = !text;
    msg.classList.toggle("ok", !!ok);
  };

  const post = async (path, body) => {
    const r = await fetch(path, { method: "POST", credentials: "same-origin", headers: { "content-type": "application/json", "x-requested-with": "hivemind" }, body: JSON.stringify(body) });
    let data = {}; try { data = await r.json(); } catch { /* not json */ }
    return { ok: r.ok, status: r.status, data };
  };

  function render() {
    const up = mode === "signup";
    const isForgot = mode === "forgot";
    const isReset = mode === "reset";
    const isG = mode === "gclient";

    fName.hidden = !up;
    const fClient = $("f-client");
    if (fClient) fClient.hidden = !(up || isG) || setup; // the administrator's own first account has no client
    fEmail.hidden = isReset || isG;
    fPassword.hidden = isForgot || isG;
    fConfirm.hidden = !isReset;
    $("meter").hidden = !(up || isReset || setup);
    if (btnForgot) btnForgot.hidden = (up || isForgot || isReset || setup || isG);
    if (altAction) altAction.hidden = !(isForgot || isReset);
    const gBox = $("google-box");
    if (gBox) gBox.hidden = !google || setup || isForgot || isReset || isG;

    pw.autocomplete = (up || isReset) ? "new-password" : "current-password";
    const pwLabel = fPassword.querySelector(".field-header span");
    if (pwLabel) pwLabel.textContent = isReset ? "New password" : "Password";
    pw.placeholder = (up || isReset) ? "At least 10 characters" : "Your password";
    
    $("tab-in").setAttribute("aria-selected", String(mode === "signin"));
    $("tab-up").setAttribute("aria-selected", String(up));
    tabs.hidden = setup || isForgot || isReset || isG;

    if (isG) {
      $("title").textContent = "One more step";
      $("sub").textContent = gUser ? `Signed in with Google as ${gUser.email}. Enter your client name to request access.` : "Enter your client name to request access.";
      submit.textContent = "Request access";
      $("foot").textContent = "Your request is reviewed by an administrator.";
    } else if (setup) {
      $("title").textContent = "Create the administrator account";
      $("sub").textContent = "This is the first sign-in on this system. The account you create here manages everyone else.";
      submit.textContent = "Create administrator account";
      $("foot").textContent = "You will use this email and password to sign in.";
    } else if (isForgot) {
      $("title").textContent = "Reset password";
      $("sub").textContent = "Enter your account email and we'll send you instructions to choose a new password.";
      submit.textContent = "Send reset instructions";
      $("foot").textContent = "An email with a reset link will be sent to your inbox.";
    } else if (isReset) {
      $("title").textContent = "Choose a new password";
      $("sub").textContent = "Set a strong password for your HiveMind account.";
      submit.textContent = "Update password";
      $("foot").textContent = "Use at least 10 characters with a mix of letters and numbers.";
    } else if (up) {
      $("title").textContent = "Request access";
      $("sub").textContent = "Create your account. An administrator approves it before you can use HiveMind.";
      submit.textContent = "Create account";
      $("foot").textContent = "Your request is reviewed by an administrator.";
    } else {
      $("title").textContent = "Welcome back";
      $("sub").textContent = "Sign in to see what the market is about to talk about.";
      submit.textContent = "Sign in";
      $("foot").textContent = "Access is by invitation. New accounts are approved by an administrator.";
    }

    document.title = (isG ? "Request access" : setup ? "Set up" : isForgot ? "Reset password" : isReset ? "New password" : up ? "Create account" : "Sign in") + " · HiveMind";
    say("");
  }

  function strength(v) {
    let s = 0;
    if (v.length >= 10) s++; if (v.length >= 14) s++;
    if (/[a-z]/.test(v) && /[A-Z]/.test(v)) s++;
    if (/\d/.test(v)) s++;
    if (/[^A-Za-z0-9]/.test(v)) s++;
    if (v.length < 10) s = Math.min(s, 1);
    return Math.min(4, s);
  }
  const LEVELS = [["8%", "var(--bad)", "Use at least 10 characters. A short phrase works well."], ["25%", "var(--bad)", "Too short or too simple."], ["50%", "#e0a100", "Getting there. Add length or a number."], ["75%", "#6fb436", "Good."], ["100%", "var(--ok)", "Strong."]];
  pw.addEventListener("input", () => {
    if (mode !== "signup" && mode !== "reset" && !setup) return;
    const l = LEVELS[pw.value ? strength(pw.value) : 0];
    $("bar").style.width = pw.value ? l[0] : "0"; $("bar").style.background = l[1]; $("hint").textContent = pw.value ? l[2] : LEVELS[0][2];
  });

  eye.addEventListener("click", () => {
    const show = pw.type === "password";
    pw.type = show ? "text" : "password";
    eye.textContent = show ? "Hide" : "Show";
    eye.setAttribute("aria-pressed", String(show));
    eye.setAttribute("aria-label", show ? "Hide password" : "Show password");
  });

  tabs.addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]");
    if (b && !busy) {
      mode = b.dataset.mode;
      render();
    }
  });

  if (btnForgot) {
    btnForgot.addEventListener("click", () => {
      mode = "forgot";
      render();
    });
  }

  if (btnBack) {
    btnBack.addEventListener("click", () => {
      mode = "signin";
      render();
    });
  }

  async function login(email, password) {
    const r = await post("/api/auth/login", { email, password });
    if (r.ok) {
      // Restore destination hash if user originally visited an app route
      let dest = "/";
      const h = window.location.hash;
      if (h && h.startsWith("#/") && !h.includes("reset")) {
        dest = "/" + h;
      }
      location.replace(dest);
      return;
    }
    if (r.data.code === "not_registered") {
      say(`${r.data.error.replace(/ Please sign up\.?$/, "")} <button type="button" class="text-link" id="go-signup">Sign up</button>`, false, true);
      $("go-signup")?.addEventListener("click", () => { mode = "signup"; render(); $("name").focus(); });
      return;
    }
    say(r.data.error || "Could not sign in. Please try again.");
  }

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    if (busy) return;

    const email = $("email").value.trim();
    const password = pw.value;
    const name = $("name").value.trim();
    const client = $("client") ? $("client").value.trim() : "";
    const confirm = confirmPw ? confirmPw.value : "";

    if (mode === "gclient") {
      if (client.replace(/[^a-z0-9]/gi, "").length < 2) return say("Enter your client name.");
      busy = true; submit.disabled = true; say(""); submit.textContent = "Please wait…";
      try {
        const r = await post("/api/auth/google/complete", { client });
        if (r.ok) { location.replace("/"); return; }
        say(r.data.error || "Could not create the account.");
        if (r.data.code === "google_expired") { mode = "signin"; history.replaceState(null, "", "/login"); render(); say(r.data.error); }
      } catch { say("Can't reach the server. Check your connection."); }
      finally { busy = false; submit.disabled = false; if (submit.textContent === "Please wait…") submit.textContent = "Request access"; }
      return;
    }

    if (mode === "forgot") {
      if (!email) return say("Please enter your account email address.");
      busy = true; submit.disabled = true; say("");
      submit.textContent = "Sending…";
      try {
        const r = await post("/api/auth/forgot-password", { email });
        if (r.ok) {
          say(r.data.message || "A password reset link has been sent to your email. Check your inbox.", true);
        } else if (r.data.code === "not_registered") {
          say(`${r.data.error} <button type="button" class="text-link" id="go-signup">Sign up</button>`, false, true);
          $("go-signup")?.addEventListener("click", () => { mode = "signup"; render(); $("name").focus(); });
        } else {
          say(r.data.error || "Could not request password reset. Please try again.");
        }
      } catch {
        say("Can't reach the server. Check your connection.");
      } finally {
        busy = false; submit.disabled = false; submit.textContent = "Send reset instructions";
      }
      return;
    }

    if (mode === "reset") {
      if (!password || password.length < 10) return say("Password must be at least 10 characters.");
      if (password !== confirm) return say("Passwords do not match. Please re-enter.");
      busy = true; submit.disabled = true; say("");
      submit.textContent = "Updating…";
      try {
        const r = await post("/api/auth/reset-password", { token: resetToken, password });
        if (r.ok) {
          say("Password changed. Taking you to sign in…", true);
          setTimeout(() => location.replace("/login?reset=done"), 1500); // drops the used link from the address bar
        } else {
          say(r.data.error || "Reset link expired or invalid. Please request a new link.");
        }
      } catch {
        say("Can't reach the server. Check your connection.");
      } finally {
        busy = false; submit.disabled = false; submit.textContent = "Update password";
      }
      return;
    }

    const up = mode === "signup" || setup;
    if (!email || !password) return say("Enter your email and password.");
    if (up && !name) return say("Enter your full name.");
    if (up && !setup && client.replace(/[^a-z0-9]/gi, "").length < 2) return say("Enter your client name.");

    busy = true; submit.disabled = true; say("");
    const label = submit.textContent; submit.textContent = "Please wait…";
    try {
      if (up) {
        const r = await post("/api/auth/signup", { name, email, password, client });
        if (!r.ok) {
          say(r.data.error || "Could not create the account.");
        } else {
          await login(email, password); // a new (waiting) account opens on the "waiting for approval" screen
        }
      } else {
        await login(email, password);
      }
    } catch {
      say("Can't reach the server. Check your connection and try again.");
    } finally {
      busy = false; submit.disabled = false; if (submit.textContent === "Please wait…") submit.textContent = label;
    }
  });

  (async () => {
    try {
      const r = await fetch("/api/auth/state", { credentials: "same-origin" });
      if (r.ok) { const st = await r.json(); setup = !!st.setup; google = !!st.google; }
    } catch { /* assume normal sign-in */ }
    if (setup) mode = "signup";
    if (mode === "gclient") {
      try { const g = await fetch("/api/auth/google/pending", { credentials: "same-origin" }); if (g.ok) gUser = await g.json(); else { mode = "signin"; history.replaceState(null, "", "/login"); } } catch { mode = "signin"; }
    }
    render();
    const gq = urlParams.get("google");
    if (gq) { say(gq === "disabled" ? "This account is disabled. Contact the administrator." : "Google sign-in didn't finish. Please try again."); history.replaceState(null, "", "/login"); }
    if (mode === "gclient") { $("client").focus(); return; }
    if (urlParams.get("reset") === "done") { say("Password updated. Sign in with your new password.", true); history.replaceState(null, "", "/login"); }
    if (mode === "reset") pw.focus();
    else $("email").focus();
  })();
})();
