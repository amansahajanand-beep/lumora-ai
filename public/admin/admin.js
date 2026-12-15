"use strict";
const app = document.getElementById("app");
let token = sessionStorage.getItem("admin_token") || "";
let tab = "templates";
let features = [], categories = [], templates = [], apiUsers = [];
let rawJson = ""; // last "View video API JSON" result
let newKey = null; // shown once after creating an API user
let notice = null;

const h = (tag, props = {}, ...kids) => {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
    else if (k === "class") el.className = v;
    else if (v !== undefined && v !== null && v !== false) el[k] = v;
  }
  for (const kid of kids.flat()) if (kid !== null && kid !== undefined && kid !== false) el.append(kid);
  return el;
};

async function api(method, url, body) {
  const isForm = body instanceof FormData;
  const res = await fetch("/admin/api" + url, {
    method,
    headers: { ...(token ? { Authorization: "Bearer " + token } : {}), ...(body && !isForm ? { "Content-Type": "application/json" } : {}) },
    body: body ? (isForm ? body : JSON.stringify(body)) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401 && token) { logout(); throw new Error("Session expired"); }
  if (!res.ok) throw new Error(typeof data.error === "string" ? data.error : data.error?.message || "Request failed");
  return data;
}

function logout() { token = ""; sessionStorage.removeItem("admin_token"); render(); }
const say = (text, ok) => { notice = { text, ok }; };

async function load() {
  [features, categories, templates, apiUsers] = (await Promise.all([api("GET", "/features"), api("GET", "/categories"), api("GET", "/templates"), api("GET", "/api-users")])).map((r) => r.data);
}

async function run(fn, success) {
  try { await fn(); await load(); if (success) say(success, true); }
  catch (e) { say(e.message, false); }
  render();
}

function loginView() {
  const pw = h("input", { type: "password", placeholder: "Admin password", autofocus: true });
  const err = h("div", { class: "msg err", hidden: true });
  const go = async () => {
    try {
      token = (await api("POST", "/login", { password: pw.value })).token;
      sessionStorage.setItem("admin_token", token);
      await load(); render();
    } catch (e) { err.textContent = e.message; err.hidden = false; }
  };
  pw.addEventListener("keydown", (e) => e.key === "Enter" && go());
  return h("div", { class: "login" }, h("h1", { style: "color:#c6f432" }, "Lumora Admin"), err, pw, h("button", { class: "primary", onclick: go }, "Log in"));
}

function shell(content) {
  return [
    h("header", {}, h("h1", {}, "Lumora Admin"),
      h("nav", {}, ...["templates", "categories", "coins", "api users"].map((t) => h("button", { class: tab === t ? "on" : "", onclick: () => { tab = t; editing = null; notice = null; newKey = null; coinDevice = null; if (t === "coins") openCoins(); else render(); } }, t[0].toUpperCase() + t.slice(1)))),
      h("button", { onclick: logout }, "Log out")),
    h("main", {}, notice && h("div", { class: "msg " + (notice.ok ? "ok" : "err") }, notice.text), content),
  ];
}

// ---------- templates ----------
let editing = null; // null | {} (new) | template (edit)

function templatesView() {
  if (editing) return templateForm();
  const catName = (id) => categories.find((c) => c.id === id)?.name || id;
  const feat = (id) => features.find((f) => f.id === id)?.name || id;
  return [
    h("div", { class: "row" }, h("h2", {}, `Templates (${templates.length})`),
      h("button", { onclick: async () => {
        const c = prompt("Video platform category id (empty = list of categories):", "");
        if (c === null) return;
        try { rawJson = JSON.stringify((await api("GET", "/video/raw" + (c ? "?category=" + encodeURIComponent(c.trim()) : ""))), null, 2); say("Video API response below", true); }
        catch (e) { rawJson = ""; say(e.message, false); }
        render();
      } }, "View video API JSON"), " ",
      h("button", { onclick: () => confirm("Import all categories and templates from the video platform? Existing ones are kept.") && run(async () => { const r = await api("POST", "/video/import", {}); say(`Imported ${r.templates} templates, ${r.categories} categories (${r.skipped} skipped)`, true); }) }, "Import from video platform"), " ",
      h("button", { class: "primary", onclick: () => { editing = { isNew: true, options: {}, active: true, cost_coins: 10, gender: "all", aspect_ratio: "9:16", min_people: 1 }; notice = null; render(); } }, "+ New template")),
    rawJson && h("pre", { style: "background:#111;color:#c6f432;padding:12px;border-radius:8px;overflow:auto;max-height:420px;user-select:all" }, rawJson),
    h("table", {},
      h("thead", {}, h("tr", {}, ...["", "Name", "Category", "AILab API", "Preset", "Coins", "Active", ""].map((t) => h("th", {}, t)))),
      h("tbody", {}, templates.map((t) => h("tr", { class: t.active ? "" : "off" },
        h("td", {}, t.preview_url ? h("img", { src: t.preview_url, alt: "" }) : h("span", { class: "hint" }, "no image")),
        h("td", {}, h("b", {}, t.name), h("div", { class: "hint" }, t.id + (t.tagline ? " · " + t.tagline : ""))),
        h("td", {}, catName(t.category)), h("td", {}, feat(t.feature)),
        h("td", { class: "hint" }, Object.entries(t.options || {}).map(([k, v]) => `${k}=${v}`).join(", ") || "-"),
        h("td", {}, String(t.cost_coins)), h("td", {}, t.active ? "yes" : "no"),
        h("td", {}, h("button", { onclick: () => { editing = structuredClone(t); notice = null; render(); } }, "Edit"), " ",
          h("button", { class: "danger", onclick: () => confirm(`Delete "${t.name}"?`) && run(() => api("DELETE", "/templates/" + t.id), "Deleted") }, "Delete")))))),
  ];
}

function templateForm() {
  const t = editing;
  const f = {}; // inputs by name
  const input = (name, label, props = {}) => (f[name] = h("input", { value: t[name] ?? "", ...props })) && h("label", {}, label, f[name]);
  const catSel = (f.category = h("select", {}, categories.map((c) => h("option", { value: c.id, selected: c.id === t.category }, c.name))));
  const featSel = (f.feature = h("select", { onchange: () => { for (const k of Object.keys(f)) if (k !== "feature") t[k] = f[k].value; t.active = active.checked; t.feature = featSel.value; t.options = {}; render(); } },
    features.map((x) => h("option", { value: x.id, selected: x.id === (t.feature || features[0]?.id) }, x.name))));
  const feature = features.find((x) => x.id === featSel.value) || features[0];
  t.feature = feature?.id;
  const preset = {};
  const presetFields = (feature?.params || []).map((p) => {
    const cur = t.options?.[p.name] ?? "";
    preset[p.name] = p.type === "select"
      ? h("select", {}, h("option", { value: "" }, "— user chooses / default —"), p.options.map((o) => h("option", { value: o, selected: String(cur) === o }, o)))
      : p.type === "text" ? h("input", { type: "text", value: cur })
      : h("input", { type: "number", min: p.min, max: p.max, value: cur });
    return h("label", {}, p.label + (p.hint ? ` (${p.hint})` : ""), preset[p.name]);
  });
  const file = h("input", { type: "file", accept: "image/jpeg,image/png,image/webp" });
  const previewUrl = h("input", { type: "url", placeholder: "https://lumoraai.blr1.digitaloceanspaces.com/templates/x.jpg", value: t.preview_url || "" });
  const active = h("input", { type: "checkbox", checked: t.active !== false });

  const save = () => run(async () => {
    const body = {
      id: f.id?.value, name: f.name.value, tagline: f.tagline.value, category: f.category.value, feature: f.feature.value,
      cost_coins: f.cost_coins.value, gender: f.gender.value, aspect_ratio: f.aspect_ratio.value, min_people: f.min_people.value,
      order: f.order.value, active: active.checked, preview_url: previewUrl.value,
      options: Object.fromEntries(Object.entries(preset).map(([k, el]) => [k, el.value])),
    };
    if (t.isNew) await api("POST", "/templates", body); else await api("PUT", "/templates/" + t.id, body);
    if (file.files[0]) { const fd = new FormData(); fd.append("image", file.files[0]); await api("POST", `/templates/${t.isNew ? body.id : t.id}/preview`, fd); }
    editing = null;
  }, "Saved");

  return [
    h("div", { class: "row" }, h("h2", {}, t.isNew ? "New template" : "Edit " + t.name)),
    h("div", { class: "form" },
      t.isNew ? input("id", "ID (a-z, 0-9, _ — cannot change later)", { placeholder: "old_you" }) : h("label", {}, "ID", h("input", { value: t.id, disabled: true })),
      input("name", "Name", { placeholder: "Old You" }), input("tagline", "Tagline", { placeholder: "See yourself at 70" }),
      h("label", {}, "Category", catSel),
      h("label", {}, "AILab API", featSel, h("span", { class: "hint" }, feature?.description || "")),
      input("cost_coins", "Coins per generation", { type: "number", min: 0 }),
      h("fieldset", {}, h("legend", {}, "Preset values (fixed for this template; leave empty if the app lets the user choose)"),
        presetFields.length ? presetFields : h("span", { class: "hint" }, "This API has no options.")),
      input("order", "Sort order", { type: "number" }), input("gender", "Gender"), input("aspect_ratio", "Aspect ratio"), input("min_people", "Min people", { type: "number" }),
      h("fieldset", { class: "wide" }, h("legend", {}, "Preview image"),
        t.preview_url && h("img", { class: "prev", src: t.preview_url }),
        h("label", {}, "Upload image (JPEG/PNG/WebP, max 3 MB) — saved to DigitalOcean Spaces", file),
        h("label", {}, "…or paste a Preview URL (an uploaded image overrides this)", previewUrl)),
      h("label", {}, "Active (visible in the app)", active),
      h("div", { class: "wide" }, h("button", { class: "primary", onclick: save }, "Save"), " ", h("button", { onclick: () => { editing = null; render(); } }, "Cancel"))),
  ];
}

// ---------- categories ----------
function categoriesView() {
  const id = h("input", { placeholder: "id (e.g. portrait)" });
  const name = h("input", { placeholder: "Name" });
  const sub = h("input", { placeholder: "Subtitle" });
  const add = () => run(async () => { await api("POST", "/categories", { id: id.value, name: name.value, subTitle: sub.value, order: categories.length }); }, "Category added");
  return [
    h("div", { class: "row" }, h("h2", {}, "Categories")),
    h("div", { class: "form" }, id, name, sub, h("button", { class: "primary", onclick: add }, "+ Add category")),
    h("table", {},
      h("thead", {}, h("tr", {}, ...["ID", "Name", "Subtitle", "Order", "Active", ""].map((x) => h("th", {}, x)))),
      h("tbody", {}, categories.map((c) => {
        const n = h("input", { value: c.name }), s = h("input", { value: c.subTitle }), o = h("input", { type: "number", value: c.order, style: "width:70px" });
        const a = h("input", { type: "checkbox", checked: c.active });
        return h("tr", {}, h("td", {}, c.id), h("td", {}, n), h("td", {}, s), h("td", {}, o), h("td", {}, a),
          h("td", {}, h("button", { onclick: () => run(() => api("PUT", "/categories/" + c.id, { name: n.value, subTitle: s.value, order: o.value, active: a.checked }), "Saved") }, "Save"), " ",
            h("button", { class: "danger", onclick: () => confirm(`Delete "${c.name}"?`) && run(() => api("DELETE", "/categories/" + c.id), "Deleted") }, "Delete")));
      }))),
  ];
}

// ---------- coins: app devices, give / take coins, history ----------
let coinQ = "", coinDevices = [], coinRecent = [], coinDevice = null; // coinDevice = { data, history }
let coinReqId = ""; // one id per form: a double click or retry never applies twice
let coinBusy = false;
let coinForm = { amount: "", reason: "" }; // kept across re-renders
const newReqId = () => (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + "-" + Math.random().toString(36).slice(2, 12));
const when = (d) => (d ? new Date(d).toLocaleString() : "-");
const signed = (n) => (n > 0 ? "+" + n : String(n));

async function openCoins() {
  try {
    const [d, t] = await Promise.all([api("GET", "/devices?q=" + encodeURIComponent(coinQ)), api("GET", "/coin-transactions?limit=50")]);
    coinDevices = d.data; coinRecent = t.data;
  } catch (e) { say(e.message, false); }
  render();
}
async function openDevice(id) {
  if (coinDevice?.data.device_id !== id) coinForm = { amount: "", reason: "" };
  try { const r = await api("GET", "/devices/" + encodeURIComponent(id)); coinDevice = { data: r.data, history: r.history }; coinReqId = newReqId(); }
  catch (e) { say(e.message, false); }
  render();
}

function txTable(list, showDevice) {
  if (!list.length) return h("p", { class: "hint" }, "No coin changes yet.");
  return h("table", {},
    h("thead", {}, h("tr", {}, ...["Time", ...(showDevice ? ["Device"] : []), "Coins", "Balance", "Reason", "By", "Status"].map((x) => h("th", {}, x)))),
    h("tbody", {}, list.map((t) => h("tr", { class: t.status === "applied" ? "" : "off" },
      h("td", { class: "hint" }, when(t.created_at)),
      ...(showDevice ? [h("td", {}, h("a", { href: "#", style: "color:#c6f432", onclick: (e) => { e.preventDefault(); openDevice(t.device_id); } }, t.device_id))] : []),
      h("td", { style: "color:" + (t.amount > 0 ? "#b6f0c4" : "#ffb3b3") + ";font-weight:600" }, signed(t.amount)),
      h("td", {}, t.balance_before === null ? "-" : `${t.balance_before} → ${t.balance_after}`),
      h("td", {}, t.reason), h("td", { class: "hint" }, t.by || "-"),
      h("td", {}, h("span", { class: "tag" }, t.status), t.error ? h("div", { class: "hint" }, t.error) : null)))));
}

function coinsView() {
  if (coinDevice) return deviceView();
  const q = h("input", { placeholder: "device_id (or its beginning)", value: coinQ, style: "flex:1" });
  const go = () => { coinQ = q.value.trim(); notice = null; openCoins(); };
  q.addEventListener("keydown", (e) => e.key === "Enter" && go());
  return [
    h("div", { class: "row" }, h("h2", {}, "Coins: find a device")),
    h("div", { class: "row" }, q, h("button", { class: "primary", onclick: go }, "Search")),
    coinDevices.length ? h("table", {},
      h("thead", {}, h("tr", {}, ...["Device ID", "Coins", "Platform", "Registered", "Last used", ""].map((x) => h("th", {}, x)))),
      h("tbody", {}, coinDevices.map((d) => h("tr", {},
        h("td", {}, d.device_id), h("td", {}, h("b", {}, String(d.tokens))), h("td", {}, [d.platform, d.app_version].filter(Boolean).join(" ") || "-"),
        h("td", { class: "hint" }, when(d.created_at)), h("td", { class: "hint" }, when(d.last_used_at)),
        h("td", {}, h("button", { onclick: () => { notice = null; openDevice(d.device_id); } }, "Open")))))) :
      h("p", { class: "hint" }, coinQ ? "No device found." : "No devices yet."),
    h("div", { class: "row", style: "margin-top:24px" }, h("h2", {}, "Latest coin changes (all devices)")),
    txTable(coinRecent, true),
  ];
}

function deviceView() {
  const d = coinDevice.data;
  const amount = h("input", { type: "number", min: 1, step: 1, placeholder: "30", value: coinForm.amount, oninput: () => (coinForm.amount = amount.value) });
  const reason = h("input", { placeholder: "e.g. complaint compensation", maxLength: 200, value: coinForm.reason, oninput: () => (coinForm.reason = reason.value) });
  const by = h("input", { placeholder: "your name (optional)", maxLength: 60, value: localStorage.getItem("admin_name") || "" });
  const change = async (sign) => {
    if (coinBusy) return;
    const n = Number(amount.value);
    if (!Number.isInteger(n) || n <= 0) { say("Enter a whole number of coins greater than 0", false); return render(); }
    if (reason.value.trim().length < 3) { say("Write a reason (at least 3 characters)", false); return render(); }
    const delta = sign * n;
    if (!confirm(`${delta > 0 ? "Add" : "Remove"} ${n} coins ${delta > 0 ? "to" : "from"} ${d.device_id}?\nBalance: ${d.tokens} → ${d.tokens + delta}\nReason: ${reason.value.trim()}`)) return;
    localStorage.setItem("admin_name", by.value.trim());
    coinBusy = true;
    try {
      const r = await api("POST", "/devices/" + encodeURIComponent(d.device_id) + "/coins", { amount: delta, reason: reason.value.trim(), by: by.value.trim(), request_id: coinReqId });
      coinForm = { amount: "", reason: "" };
      say(r.duplicate ? "Already applied (not added twice). Balance: " + r.tokens : `Done: ${signed(delta)} coins. New balance: ${r.tokens}`, true);
    } catch (e) { say(e.message, false); }
    coinBusy = false;
    await openDevice(d.device_id); // new request id for the next change
  };
  return [
    h("div", { class: "row" }, h("button", { onclick: () => { coinDevice = null; notice = null; openCoins(); } }, "← Back"), h("h2", {}, "Device " + d.device_id)),
    h("div", { class: "form" },
      h("label", {}, "Coins now", h("b", { style: "font-size:28px;color:#c6f432" }, String(d.tokens))),
      h("label", {}, "Platform", h("span", {}, [d.platform, d.app_version].filter(Boolean).join(" ") || "-")),
      h("label", {}, "Registered", h("span", {}, when(d.created_at))),
      h("label", {}, "Last used", h("span", {}, when(d.last_used_at))),
      h("label", {}, "Welcome coins given", h("span", {}, d.welcome_tokens_granted === null ? "-" : String(d.welcome_tokens_granted)))),
    h("div", { class: "form" },
      h("label", {}, "Coins", amount), h("label", {}, "Reason (saved in history)", reason), h("label", {}, "Your name", by),
      h("div", { class: "wide" },
        h("button", { class: "primary", onclick: () => change(1) }, "+ Add coins"), " ",
        h("button", { class: "danger", onclick: () => change(-1) }, "− Remove coins"),
        h("span", { class: "hint" }, "  The balance can never go below 0. Every change is saved in the history below."))),
    h("div", { class: "row" }, h("h2", {}, "History")),
    txTable(coinDevice.history, false),
  ];
}

// ---------- API users (partner companies calling /v1 with X-API-Key) ----------
function apiUsersView() {
  const name = h("input", { placeholder: "Company / platform name" });
  const startCredits = h("input", { type: "number", min: 0, step: 1, placeholder: "Starting credits (0)" });
  const create = () => {
    if (!name.value.trim()) { say("Enter a name", false); return render(); }
    return run(async () => {
      const r = await api("POST", "/api-users", { name: name.value.trim(), credits: startCredits.value === "" ? 0 : startCredits.value });
      newKey = { name: r.data.name, key: r.key };
    }, "API user created. Copy the key now: it is shown only once.");
  };
  return [
    h("div", { class: "row" }, h("h2", {}, `API users (${apiUsers.length})`)),
    h("p", { class: "hint" }, "Companies that call the partner API (/v1) with the header X-API-Key. Each generation spends the template's coins from their credits. See docs/API_V1.md."),
    newKey && h("div", { class: "msg ok" },
      h("div", {}, `API key for ${newKey.name} (shown only once, store it safely):`),
      h("div", { class: "row", style: "margin:8px 0 0" },
        h("input", { value: newKey.key, readOnly: true, style: "flex:1;font-family:monospace", onfocus: (e) => e.target.select() }),
        h("button", { onclick: async (e) => { try { await navigator.clipboard.writeText(newKey.key); e.target.textContent = "Copied"; } catch { e.target.textContent = "Select and copy manually"; } } }, "Copy"))),
    h("div", { class: "form" }, h("label", {}, "Name", name), h("label", {}, "Starting credits", startCredits),
      h("div", { class: "wide" }, h("button", { class: "primary", onclick: create }, "+ Create API user"))),
    apiUsers.length ? h("table", {},
      h("thead", {}, h("tr", {}, ...["Name", "Key", "Credits", "Add / remove credits", "Requests", "Last used", "Active", ""].map((x) => h("th", {}, x)))),
      h("tbody", {}, apiUsers.map((u) => {
        const n = h("input", { value: u.name });
        const a = h("input", { type: "checkbox", checked: u.active });
        const add = h("input", { type: "number", step: 1, placeholder: "+100 / -50", style: "width:110px" });
        const addCredits = () => {
          const v = Number(add.value);
          if (!Number.isInteger(v) || v === 0) { say("Enter a whole number (negative to remove)", false); return render(); }
          if (!confirm(`${v > 0 ? "Add" : "Remove"} ${Math.abs(v)} credits ${v > 0 ? "to" : "from"} ${u.name}?\nCredits: ${u.credits} → ${u.credits + v}`)) return;
          newKey = null; // the full key is shown only right after it was created
          return run(() => api("PUT", "/api-users/" + u.id, { add_credits: v }), `Credits updated for ${u.name}`);
        };
        return h("tr", { class: u.active ? "" : "off" },
          h("td", {}, n), h("td", { class: "hint", style: "font-family:monospace" }, u.key_preview),
          h("td", {}, h("b", {}, String(u.credits))),
          h("td", {}, add, " ", h("button", { onclick: addCredits }, "Apply")),
          h("td", {}, String(u.requests)), h("td", { class: "hint" }, u.last_used_at ? new Date(u.last_used_at).toLocaleString() : "-"),
          h("td", {}, a),
          h("td", {}, h("button", { onclick: () => { newKey = null; run(() => api("PUT", "/api-users/" + u.id, { name: n.value, active: a.checked }), "Saved"); } }, "Save"), " ",
            h("button", { class: "danger", onclick: () => confirm(`Delete "${u.name}"? Their key stops working immediately.`) && (newKey = null, true) && run(() => api("DELETE", "/api-users/" + u.id), "Deleted") }, "Delete")));
      }))) : h("p", { class: "hint" }, "No API users yet."),
  ];
}

function render() {
  app.replaceChildren(...(token ? shell(tab === "templates" ? templatesView() : tab === "coins" ? coinsView() : tab === "api users" ? apiUsersView() : categoriesView()) : [loginView()]));
}

if (token) load().then(render).catch(() => logout()); else render();
