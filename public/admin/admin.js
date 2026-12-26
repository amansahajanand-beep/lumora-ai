"use strict";
const app = document.getElementById("app");
let token = sessionStorage.getItem("admin_token") || "";
let tab = "templates";
let features = [], categories = [], templates = [], apiUsers = [];
let rawJson = ""; // last "View video API JSON" result
let mytrendCats = null; // last "Check Mytrend categories" result
let mtTpl = null; // last "Check Mytrend templates" result
let mtConn = null, mtSync = null, mtTasks = null, mtTaskFilter = ""; // Mytrend tab
const mtPick = new Set(); // remote template ids ticked for import
let mtOpts = { category: "", cost: "20", activate: false };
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

// Mytrend previews are short videos (no file extension); everything else is an image.
const isVideoPreview = (t) => t.feature === "video_api" || /\.(mp4|webm|mov)(\?|$)/i.test(t.preview_url || "");
const VIDEO_STYLE = "width:72px;max-height:128px;border-radius:6px;background:#000";
// A plain-http video cannot play on an https admin page (browsers upgrade or block it), so the server fetches it on request.
function proxiedVideo(url, props) {
  const box = h("div", {});
  const btn = h("button", { type: "button", onclick: async () => {
    btn.disabled = true; btn.textContent = "Loading…";
    try {
      const res = await fetch("/admin/api/video/preview?url=" + encodeURIComponent(url), { headers: token ? { Authorization: "Bearer " + token } : {} });
      if (!res.ok) throw new Error("preview failed");
      box.replaceChildren(h("video", { src: URL.createObjectURL(await res.blob()), muted: true, controls: true, autoplay: true, loop: true, playsInline: true, style: VIDEO_STYLE, ...props }));
    } catch { btn.disabled = false; btn.textContent = "Play (retry)"; }
  } }, "Play");
  box.append(btn);
  return box;
}
const previewEl = (t, props = {}) => (isVideoPreview(t)
  ? (/^http:\/\//i.test(t.preview_url || "")
    ? proxiedVideo(t.preview_url, props)
    : h("video", { src: t.preview_url, muted: true, controls: true, preload: "metadata", playsInline: true, style: VIDEO_STYLE, ...props }))
  : h("img", { src: t.preview_url, alt: "", ...props }));
const photosLabel = (faces, labels) => (faces === 2 ? `2 photos (${(labels || []).join(" / ") || "two people"})` : "1 photo");
const videoSize = (t) => [t.duration_s ? t.duration_s + "s" : "", t.width && t.height ? `${t.width}x${t.height}` : ""].filter(Boolean).join(" · ");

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
  try { await fn(); await load(); if (success) say(typeof success === "function" ? success() : success, true); }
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
  return h("div", { class: "login-bg" }, h("div", { class: "login" }, h("div", { class: "brand" }, h("span", { class: "dot" }), "Lumora"), h("div", { class: "hint" }, "Admin panel. Enter your password to continue."), err, pw, h("button", { class: "primary", onclick: go }, "Log in")));
}

const NAV = [["templates", "Templates", "▦"], ["categories", "Categories", "☰"], ["mytrend", "Mytrend", "▶"], ["coins", "Coins", "●"], ["rewards", "Rewards", "★"], ["api users", "API users", "⚿"]];
function shell(content) {
  const go = (t) => () => { tab = t; editing = null; notice = null; newKey = null; coinDevice = null; if (t === "coins") openCoins(); else if (t === "rewards") openRewards(); else if (t === "mytrend") openMytrend(); else render(); };
  const cur = NAV.find((n) => n[0] === tab);
  return [
    h("div", { class: "app" },
      h("aside", { class: "nav" },
        h("div", { class: "brand" }, h("span", { class: "dot" }), "Lumora"),
        h("nav", {}, NAV.map(([id, label, ico]) => h("button", { class: "nav-item" + (tab === id ? " on" : ""), onclick: go(id) }, h("span", { class: "ico" }, ico), label))),
        h("button", { class: "nav-item logout", onclick: logout }, h("span", { class: "ico" }, "⎋"), "Log out")),
      h("main", {}, h("div", { class: "page-title" }, cur ? cur[1] : ""), content)),
    notice && h("div", { class: "toast " + (notice.ok ? "ok" : "err"), onclick: (e) => e.currentTarget.remove() }, notice.text),
  ];
}

// ---------- templates ----------
let editing = null; // null | {} (new) | template (edit)
let tplCat = localStorage.getItem("admin_tpl_cat") || ""; // sidebar category; also the default for "+ New template"
let tplQ = ""; // name search
const setTplCat = (v) => { tplCat = v; localStorage.setItem("admin_tpl_cat", v); };

function templatesView() {
  const catName = (id) => categories.find((c) => c.id === id)?.name || id;
  const feat = (id) => features.find((f) => f.id === id)?.name || id;
  if (tplCat && !categories.some((c) => c.id === tplCat)) setTplCat("");
  const q = tplQ.trim().toLowerCase();
  const shown = templates.filter((t) => (!tplCat || t.category === tplCat) && (!q || (t.name + " " + t.id).toLowerCase().includes(q)));
  const count = (id) => templates.filter((t) => !id || t.category === id).length;
  const pick = (id) => () => { setTplCat(id); render(); };
  const side = h("aside", { class: "side" }, h("div", { class: "side-title" }, "Categories"),
    h("button", { class: "cat" + (!tplCat ? " on" : ""), onclick: pick("") }, "All", h("span", { class: "n" }, String(count("")))),
    ...categories.map((c) => h("button", { class: "cat" + (c.id === tplCat ? " on" : ""), onclick: pick(c.id) }, c.name, h("span", { class: "n" }, String(count(c.id))))));
  const search = h("input", { type: "search", placeholder: "Search templates…", value: tplQ, class: "search",
    oninput: () => { tplQ = search.value; const pos = search.selectionStart; render(); const el = document.querySelector(".search"); el?.focus(); el?.setSelectionRange(pos, pos); } });
  const toggle = (t) => {
    const cb = h("input", { type: "checkbox", checked: t.active, onchange: () => run(() => api("PUT", "/templates/" + t.id, { active: cb.checked }), `"${t.name}" is now ${cb.checked ? "active (visible in the app)" : "hidden from the app"}`) });
    return h("label", { class: "switch", title: t.active ? "Active: tap to hide" : "Hidden: tap to show" }, cb, h("span", { class: "sl" }));
  };
  const card = (t) => h("div", { class: "card" + (t.active ? "" : " off") },
    h("div", { class: "thumb" }, t.preview_url ? previewEl(t) : h("span", { class: "hint" }, "no preview")),
    h("div", { class: "card-body" },
      h("div", { class: "card-top" }, h("b", {}, t.name), toggle(t)),
      h("div", { class: "hint" }, t.id + (t.tagline ? " · " + t.tagline : "")),
      h("div", { class: "tags" }, h("span", { class: "tag" }, catName(t.category)), h("span", { class: "tag" }, feat(t.feature)), h("span", { class: "tag" }, t.cost_coins + " coins"),
        t.feature === "video_api" && h("span", { class: "tag" }, photosLabel(t.min_people === 2 ? 2 : 1, t.slot_labels))),
      h("div", { class: "card-actions" },
        h("button", { onclick: () => { editing = structuredClone(t); notice = null; render(); } }, "Edit"),
        h("button", { class: "danger", onclick: () => confirm(`Delete "${t.name}"?`) && run(() => api("DELETE", "/templates/" + t.id), `Deleted "${t.name}"`) }, "Delete"))));
  return [
    h("div", { class: "tpl-layout" }, side,
      h("section", { class: "tpl-main" },
        h("div", { class: "row" }, h("h2", {}, (tplCat ? catName(tplCat) : "All templates") + ` (${shown.length})`), search,
          h("button", { class: "primary", onclick: () => { editing = { isNew: true, category: tplCat || categories[0]?.id, options: {}, active: true, cost_coins: 10, gender: "all", aspect_ratio: "9:16", min_people: 1 }; notice = null; render(); } }, "+ New template")),
        shown.length ? h("div", { class: "grid" }, shown.map(card)) : h("p", { class: "hint" }, templates.length ? "No templates match." : "No templates yet. Click “+ New template”."))),
    editing && templateForm(),
  ];
}

// ---------- Mytrend video templates (main categories only) ----------
function mytrendTemplatesPanel() {
  const check = async () => {
    try {
      mtTpl = await api("GET", "/video/templates/preview" + (mtOpts.category ? "?category=" + encodeURIComponent(mtOpts.category) : ""));
      mtPick.clear();
      say(`Mytrend: ${mtTpl.items.length} main templates found`, true);
    } catch (e) { mtTpl = null; say(e.message, false); }
    render();
  };
  const doImport = (ids) => run(async () => {
    const r = await api("POST", "/video/templates/import", { ...(mtOpts.category ? { category: mtOpts.category } : {}), ...(ids ? { ids } : {}), cost_coins: mtOpts.cost, activate: mtOpts.activate });
    mtTpl = await api("GET", "/video/templates/preview" + (mtOpts.category ? "?category=" + encodeURIComponent(mtOpts.category) : ""));
    mtPick.clear();
    say(`Mytrend import: ${r.created.length} added${mtOpts.activate ? " (active)" : " (inactive: switch them on when ready)"}, ${r.existing.length} already existed, ${r.skipped.length} skipped, ${r.excluded_private.length} private excluded, previews copied to our storage: ${r.previews_copied}${r.previews_failed ? ` | ${r.previews_failed} previews NOT copied (${(r.preview_failures || []).map((f) => f.slug + ": " + f.reason).join("; ")}). Mytrend tab, Check for changes, Apply tries again` : ""}`, true);
  });
  const catSel = h("select", { onchange: () => { mtOpts.category = catSel.value; mtTpl = null; mtPick.clear(); render(); } },
    h("option", { value: "" }, "All main categories"),
    ...categories.map((c) => h("option", { value: c.id, selected: c.id === mtOpts.category }, c.name)));
  const cost = h("input", { type: "number", min: 0, step: 1, value: mtOpts.cost, style: "width:80px", oninput: () => (mtOpts.cost = cost.value) });
  const act = h("input", { type: "checkbox", checked: mtOpts.activate, onchange: () => (mtOpts.activate = act.checked) });
  const fresh = mtTpl ? mtTpl.items.filter((i) => i.status === "new") : [];
  const label = (i) => photosLabel(i.faces, i.slot_labels);
  return h("div", { style: "border:1px solid #333;border-radius:10px;padding:12px;margin-bottom:20px" },
    h("div", { class: "row" }, h("h2", {}, "Mytrend video templates"), h("span", { class: "hint" }, "Main (public) categories only. Private and 18+ templates are never imported.")),
    h("div", { class: "row" }, h("label", {}, "Category ", catSel), " ", h("button", { onclick: check }, "Check Mytrend templates"), " ",
      h("label", {}, "Coins per video ", cost), " ", h("label", {}, act, " Activate in the app"),
      fresh.length > 0 && h("button", { class: "primary", onclick: () => mtPick.size && confirm(`Import ${mtPick.size} selected templates${mtOpts.activate ? " as ACTIVE" : " (inactive)"}?`) && doImport([...mtPick]) }, "Import selected"),
      fresh.length > 0 && h("button", { class: "primary", onclick: () => confirm(`Import all ${fresh.length} new templates${mtOpts.activate ? " as ACTIVE" : " (inactive)"}? Existing ones are not changed.`) && doImport(null) }, `Import all new (${fresh.length})`)),
    !mtOpts.activate && h("p", { class: "hint" }, "Imported templates start inactive so the app does not list them until you switch them on."),
    mtTpl && mtTpl.failed_categories.length > 0 && h("p", { class: "msg err" }, "Could not read: " + mtTpl.failed_categories.map((f) => `${f.category} (${f.error})`).join(", ")),
    mtTpl && mtTpl.excluded_private.length > 0 && h("p", { class: "hint" }, `Excluded (private, 18+ or test, never imported): ${mtTpl.excluded_private.join(", ")}`),
    mtTpl && h("table", {},
      h("thead", {}, h("tr", {}, ...["", "Preview", "Template", "Category", "Photos", "Video", "Status"].map((x) => h("th", {}, x)))),
      h("tbody", {}, mtTpl.items.map((i) => h("tr", { class: i.status === "new" ? "" : "off" },
        h("td", {}, i.status === "new" ? h("input", { type: "checkbox", checked: mtPick.has(i.id), onchange: (e) => (e.target.checked ? mtPick.add(i.id) : mtPick.delete(i.id)) }) : null),
        h("td", {}, i.preview_url ? h("div", {}, previewEl({ feature: "video_api", preview_url: i.preview_url }), h("div", {}, h("a", { href: i.preview_url, target: "_blank", rel: "noopener", class: "hint" }, "open"))) : h("span", { class: "hint" }, "none")),
        h("td", {}, h("b", {}, i.name), h("div", { class: "hint" }, i.id)),
        h("td", {}, i.category), h("td", {}, label(i)),
        h("td", { class: "hint" }, videoSize(i) || "-"),
        h("td", {}, h("span", { class: "tag" }, i.status === "category_missing" ? "import its category first" : i.status)))))));
}

const slugify = (v) => String(v || "").trim().toLowerCase().replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 40);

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

  let doneText = "";
  const save = () => run(async () => {
    doneText = "";
    const body = {
      id: f.id ? slugify(f.id.value) : undefined, name: f.name.value, tagline: f.tagline.value, category: f.category.value, feature: f.feature.value,
      cost_coins: f.cost_coins.value, gender: f.gender.value, aspect_ratio: f.aspect_ratio.value, min_people: f.min_people.value,
      order: f.order.value, active: active.checked, preview_url: previewUrl.value,
      options: Object.fromEntries(Object.entries(preset).map(([k, el]) => [k, el.value])),
    };
    if (t.isNew) setTplCat(body.category); // next "+ New template" starts in this category
    let savedId = t.id;
    if (t.isNew) savedId = (await api("POST", "/templates", body)).data?.id || body.id; else await api("PUT", "/templates/" + t.id, body);
    if (file.files[0]) { const fd = new FormData(); fd.append("image", file.files[0]); await api("POST", `/templates/${savedId}/preview`, fd); }
    editing = null;
    if (t.isNew && savedId !== body.id) doneText = `Template "${body.name}" added with id "${savedId}" (${body.id} was already taken)`;
  }, () => doneText || (t.isNew ? `Template "${f.name.value}" added` : `Saved "${f.name.value}"`));

  const close = () => { editing = null; render(); };
  const sec = (title, ...kids) => h("section", { class: "fsec" }, h("h3", {}, title), h("div", { class: "form2" }, ...kids));
  return h("div", { class: "drawer-wrap" },
    h("div", { class: "scrim", onclick: close }),
    h("div", { class: "drawer" },
      h("div", { class: "drawer-head" }, h("h2", {}, t.isNew ? "New template" : "Edit " + t.name), h("button", { onclick: close }, "✕")),
      h("div", { class: "drawer-body" },
        sec("Basic",
          t.isNew ? input("id", "ID (auto from the name; a-z, 0-9, _ — cannot change later)", { placeholder: "old_you", oninput: () => { f.id.dataset.manual = "1"; } }) : h("label", {}, "ID", h("input", { value: t.id, disabled: true })),
          input("name", "Name", { placeholder: "Old You", oninput: () => { if (t.isNew && f.id && !f.id.dataset.manual) f.id.value = slugify(f.name.value); } }), input("tagline", "Tagline", { placeholder: "See yourself at 70" }),
          h("label", {}, "Category", catSel)),
        sec("Engine & settings",
          h("label", { class: "wide" }, "Engine", featSel, h("span", { class: "hint" }, feature?.description || "")),
          input("cost_coins", "Coins per generation", { type: "number", min: 0 }),
          h("fieldset", { class: "wide" }, h("legend", {}, "Preset values (fixed for this template; leave empty if the app lets the user choose)"),
            presetFields.length ? presetFields : h("span", { class: "hint" }, "This API has no options."))),
        sec("Preview",
          t.preview_url && previewEl(t, { class: "prev" }),
          h("label", { class: "wide" }, "Upload image (JPEG/PNG/WebP, max 3 MB) — saved to DigitalOcean Spaces. For a video template this replaces its preview video.", file),
          h("label", { class: "wide" }, "…or paste a Preview URL (an uploaded image overrides this)", previewUrl)),
        h("details", { class: "more" }, h("summary", {}, "More options (sort order, gender, aspect ratio, min people)"),
          h("div", { class: "form2" }, input("order", "Sort order", { type: "number" }), input("gender", "Gender"), input("aspect_ratio", "Aspect ratio"), input("min_people", "Min people", { type: "number" }))),
        h("label", { class: "check" }, active, " Active (visible in the app)")),
      h("div", { class: "drawer-foot" }, h("button", { class: "primary", onclick: save }, "Save"), " ", h("button", { onclick: close }, "Cancel"))));
}

// ---------- categories ----------
function categoriesView() {
  const id = h("input", { placeholder: "id (e.g. portrait)" });
  const name = h("input", { placeholder: "Name" });
  const sub = h("input", { placeholder: "Subtitle" });
  const add = () => run(async () => { await api("POST", "/categories", { id: id.value, name: name.value, subTitle: sub.value, order: categories.length }); }, "Category added");
  const check = async () => {
    try { mytrendCats = await api("GET", "/video/categories/preview"); say(`Mytrend: ${mytrendCats.items.length} main categories found`, true); }
    catch (e) { mytrendCats = null; say(e.message, false); }
    render();
  };
  const importNew = () => run(async () => {
    const r = await api("POST", "/video/categories/import", {});
    mytrendCats = await api("GET", "/video/categories/preview");
    say(`Mytrend import: ${r.created.length} added, ${r.existing.length} already existed, ${r.skipped.length} skipped, ${r.excluded_private.length} private excluded`, true);
  });
  const newCount = mytrendCats ? mytrendCats.items.filter((i) => i.status === "new").length : 0;
  return [
    h("div", { class: "row" }, h("h2", {}, "Mytrend video categories"),
      h("button", { onclick: check }, "Check Mytrend categories"), " ",
      mytrendCats && newCount > 0 && h("button", { class: "primary", onclick: () => confirm(`Add ${newCount} new categories from Mytrend? Existing categories are not changed.`) && importNew() }, `Import ${newCount} new`)),
    h("p", { class: "hint" }, "Only main (public) categories are listed. Private and 18+ categories are never imported. Templates are not imported here."),
    mytrendCats && h("table", {},
      h("thead", {}, h("tr", {}, ...["Mytrend id", "Name", "Templates", "Status"].map((x) => h("th", {}, x)))),
      h("tbody", {}, mytrendCats.items.map((i) => h("tr", {}, h("td", {}, i.id), h("td", {}, i.name), h("td", {}, i.templates ?? "-"), h("td", {}, h("span", { class: "tag" }, i.status)))))),
    mytrendCats && mytrendCats.excluded_private.length > 0 && h("p", { class: "hint" }, `Excluded (private, 18+ or test, never imported): ${mytrendCats.excluded_private.join(", ")}`),
    h("div", { class: "row", style: "margin-top:24px" }, h("h2", {}, "Categories")),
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

// ---------- rewards: coins given when a user watches a rewarded ad ----------
let rewardSettings = null, rewardHistory = [];
async function openRewards() {
  try {
    const [s, hst] = await Promise.all([api("GET", "/rewards/settings"), api("GET", "/rewards/history?limit=50")]);
    rewardSettings = s.data; rewardHistory = hst.data;
  } catch (e) { say(e.message, false); }
  render();
}

function rewardsView() {
  const s = rewardSettings;
  if (!s) return [h("div", { class: "row" }, h("h2", {}, "Rewards")), h("p", { class: "hint" }, "Loading...")];
  const enabled = h("input", { type: "checkbox", checked: s.enabled });
  const coins = h("input", { type: "number", min: 1, step: 1, value: s.coins_per_reward });
  const daily = h("input", { type: "number", min: 1, step: 1, value: s.daily_limit });
  const save = () => run(async () => {
    const r = await api("PUT", "/rewards/settings", { enabled: enabled.checked, coins_per_reward: coins.value, daily_limit: daily.value });
    rewardSettings = r.data;
    rewardHistory = (await api("GET", "/rewards/history?limit=50")).data;
  }, "Reward settings saved");
  return [
    h("div", { class: "row" }, h("h2", {}, "Rewards (watch an ad, get coins)")),
    h("p", { class: "hint" }, "When a user finishes a rewarded ad, AdMob confirms it to the server and the coins below are added to that device. Each device can earn at most the daily limit in any 24 hours."),
    h("div", { class: "form" },
      h("label", {}, "Coins for one ad", coins),
      h("label", {}, "Ads per day (per device)", daily),
      h("label", {}, "Rewards on", enabled),
      h("div", { class: "wide" }, h("button", { class: "primary", onclick: save }, "Save"))),
    h("div", { class: "row", style: "margin-top:24px" }, h("h2", {}, "Latest rewards paid")),
    txTable(rewardHistory, true),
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

// ---------- Mytrend: connection, template sync, video tasks ----------
async function openMytrend() {
  await loadTasks();
  render();
}
async function loadTasks() {
  try { mtTasks = await api("GET", "/video/tasks" + (mtTaskFilter ? "?status=" + mtTaskFilter : "")); }
  catch (e) { mtTasks = null; say(e.message, false); }
}

// Preview report of a sync: what each template has now, what it would get, and why. Shown before and after Apply.
const PREVIEW_STATUS = {
  will_copy: "will be copied", unreachable: "Mytrend preview not reachable", will_link: "will use the Mytrend link", not_attempted: "not tried (stopped after failures)",
  copied: "copied", failed: "copy FAILED", linked: "Mytrend link stored", not_on_mytrend: "not on Mytrend: cannot repair", no_preview_at_mytrend: "Mytrend has no preview",
};
function previewReport(sync) {
  const rows = sync.previews || [];
  const kept = sync.previews_kept || 0;
  const summary = Object.entries(sync.previews_summary || {}).map(([k, v]) => `${PREVIEW_STATUS[k] || k}: ${v}`).join(" · ");
  const short = (u) => (u ? (u.length > 70 ? u.slice(0, 34) + "…" + u.slice(-30) : u) : "(empty)");
  return h("div", { style: "margin-top:12px" },
    h("div", { class: "row" }, h("h3", {}, sync.applied ? "Preview result" : "Previews: review before applying"),
      h("span", { class: "hint" }, `${rows.length} need attention${kept ? ` · ${kept} working previews are kept as they are` : ""}`)),
    summary && h("p", { class: "hint" }, summary),
    rows.length > 0 && h("table", {},
      h("thead", {}, h("tr", {}, ...["Template", "Old URL", "New URL", "Status"].map((x) => h("th", {}, x)))),
      h("tbody", {}, rows.map((p) => h("tr", { class: ["copied", "will_copy", "linked", "will_link"].includes(p.status) ? "" : "off" },
        h("td", {}, h("b", {}, p.name || p.slug), h("div", { class: "hint" }, p.slug)),
        h("td", { class: "hint", title: p.old_url }, short(p.old_url)),
        h("td", { class: "hint", title: p.new_url }, p.new_url ? short(p.new_url) : "-"),
        h("td", {}, h("span", { class: "tag" }, PREVIEW_STATUS[p.status] || p.status), h("div", { class: "hint" }, p.detail || "")))))));
}

function mytrendView() {
  const test = async () => {
    try { mtConn = await api("GET", "/video/test"); say(mtConn.ok ? "Mytrend connection OK" : mtConn.message, mtConn.ok); }
    catch (e) { mtConn = null; say(e.message, false); }
    render();
  };
  const sync = async (apply) => {
    const dm = document.getElementById("mt-deactivate")?.checked === true;
    try { mtSync = await api("POST", "/video/templates/sync", { apply, deactivate_missing: dm }); say(apply ? "Sync applied" : "Sync checked (nothing was changed)", true); if (apply) await load(); }
    catch (e) { mtSync = null; say(e.message, false); }
    render();
  };
  const reconcile = () => confirm("Resume running videos and finish any unfinished refunds?") && run(async () => {
    const r = await api("POST", "/video/tasks/reconcile", {});
    say(`Reconciled: ${r.resumed} resumed, ${r.failed} failed and refunded, ${r.refunds_completed} refunds completed`, true);
    await loadTasks();
  });
  const tag = (t) => h("span", { class: "tag" }, t);
  return [
    mytrendTemplatesPanel(),
    h("div", { class: "row" }, h("h2", {}, "Mytrend connection"), h("button", { onclick: test }, "Test connection"), " ",
      h("button", { onclick: async () => {
        const c = prompt("Video platform category id (empty = list of categories):", "");
        if (c === null) return;
        try { rawJson = JSON.stringify((await api("GET", "/video/raw" + (c ? "?category=" + encodeURIComponent(c.trim()) : ""))), null, 2); say("Video API response below", true); }
        catch (e) { rawJson = ""; say(e.message, false); }
        render();
      } }, "View video API JSON")),
    rawJson && h("pre", { style: "background:#111;color:#c6f432;padding:12px;border-radius:8px;overflow:auto;max-height:420px;user-select:all" }, rawJson),
    h("p", { class: "hint" }, "The API key lives only in the server's .env. It is never shown here and never sent to the apps."),
    mtConn && h("div", { class: "msg " + (mtConn.ok ? "ok" : "err") },
      h("div", {}, `${mtConn.ok ? "Connected" : "Not connected"}: ${mtConn.message}${mtConn.http_status ? ` (HTTP ${mtConn.http_status})` : ""}`),
      mtConn.ok && h("div", {}, `Main categories (${mtConn.count}): ${mtConn.categories.join(", ")}`),
      mtConn.ok && mtConn.private_scope_warning && h("div", {}, "WARNING: a private 18+ category is visible to this key. Ask the provider to limit it to main categories."),
      mtConn.ok && mtConn.expected_missing.length > 0 && h("div", { class: "hint" }, `Not returned right now: ${mtConn.expected_missing.join(", ")}`)),

    h("div", { class: "row", style: "margin-top:24px" }, h("h2", {}, "Template sync"),
      h("button", { onclick: () => sync(false) }, "Check for changes"), " ",
      h("button", { class: "primary", disabled: !(mtSync && !mtSync.applied), title: "Press Check for changes first and review the list", onclick: () => confirm(`Apply the changes listed below? ${(mtSync?.previews_summary?.will_copy || 0)} previews are copied to our storage and ${mtSync?.updated?.length || 0} templates are updated. Names, prices, order and active are not touched, working https previews are kept, and nothing is deleted.`) && sync(true) }, "Apply changes"), " ",
      h("label", {}, h("input", { type: "checkbox", id: "mt-deactivate" }), " also switch off templates Mytrend no longer lists")),
    mtSync && h("div", { class: "msg ok" },
      h("div", {}, `${mtSync.applied ? "Applied" : "Would change"}: ${mtSync.updated.length} templates, unchanged ${mtSync.unchanged}, new on Mytrend ${mtSync.new_available}${mtSync.applied ? `, previews copied ${mtSync.previews_copied || 0}${mtSync.previews_failed ? `, not copied ${mtSync.previews_failed}` : ""}` : ""}`),
      mtSync.updated.length > 0 && h("div", { class: "hint" }, mtSync.updated.map((u) => `${u.slug} (${u.fields.join(", ")})`).join("; ")),
      mtSync.removed.length > 0 && h("div", {}, `No longer on Mytrend: ${mtSync.removed.map((r) => r.slug + (r.active ? "" : " (off)")).join(", ")}${mtSync.deactivated.length ? ` | switched off: ${mtSync.deactivated.join(", ")}` : ""}`),
      mtSync.failed_categories.length > 0 && h("div", {}, "Could not read: " + mtSync.failed_categories.map((f) => f.category).join(", "))),
    mtSync && previewReport(mtSync),

    h("div", { class: "row", style: "margin-top:24px" }, h("h2", {}, "Video tasks"),
      h("select", { onchange: async (e) => { mtTaskFilter = e.target.value; await loadTasks(); render(); } },
        ...["", "queued", "processing", "completed", "failed"].map((v) => h("option", { value: v, selected: v === mtTaskFilter }, v || "all"))), " ",
      h("button", { onclick: async () => { await loadTasks(); render(); } }, "Refresh"), " ",
      h("button", { onclick: reconcile }, "Reconcile stuck tasks")),
    mtTasks && h("p", { class: "hint" }, Object.entries(mtTasks.counts).map(([k, v]) => `${k}: ${v}`).join(" · ") || "No video tasks yet."),
    mtTasks && mtTasks.data.length > 0 && h("table", {},
      h("thead", {}, h("tr", {}, ...["Time", "Device", "Template", "Status", "Photos", "Consent", "Coins", "Result", ""].map((x) => h("th", {}, x)))),
      h("tbody", {}, mtTasks.data.map((t) => h("tr", { class: t.status === "failed" ? "off" : "" },
        h("td", { class: "hint" }, when(t.created_at)), h("td", {}, t.device_id), h("td", {}, h("b", {}, t.template), h("div", { class: "hint" }, t.remote)),
        h("td", {}, tag(t.status + (t.stage ? " / " + t.stage : "")), t.status === "processing" || t.status === "queued" ? h("div", { class: "hint" }, `${t.progress}% ${t.message}`) : null),
        h("td", {}, String(t.faces)),
        h("td", {}, t.consent.age && t.consent.rights ? tag("18+ & agreed") : tag("MISSING")),
        h("td", {}, t.cost ? `${t.cost} ${t.refunded ? (t.refund_done ? "(refunded)" : "(refund pending)") : "(charged)"}` : "free"),
        h("td", {}, t.video_url ? h("a", { href: t.video_url, target: "_blank", rel: "noopener", style: "color:#c6f432" }, "open video") : t.error ? h("span", { class: "hint" }, `${t.error.category}: ${t.error.message}`) : "-"),
        h("td", { class: "hint" }, t.attempts > 1 ? `${t.attempts} tries` : ""))))),
  ];
}

function render() {
  app.replaceChildren(...(token ? shell(tab === "templates" ? templatesView() : tab === "coins" ? coinsView() : tab === "rewards" ? rewardsView() : tab === "api users" ? apiUsersView() : tab === "mytrend" ? mytrendView() : categoriesView()) : [loginView()]));
}

if (token) load().then(render).catch(() => logout()); else render();
