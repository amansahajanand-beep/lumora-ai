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
      h("nav", {}, ...["templates", "categories", "api users"].map((t) => h("button", { class: tab === t ? "on" : "", onclick: () => { tab = t; editing = null; notice = null; newKey = null; render(); } }, t[0].toUpperCase() + t.slice(1)))),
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

function render() {
  app.replaceChildren(...(token ? shell(tab === "templates" ? templatesView() : categoriesView()) : [loginView()]));
}

if (token) load().then(render).catch(() => logout()); else render();
