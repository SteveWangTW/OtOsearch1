/* =========================================================
   OtO 光譜儀選型工具
   資料：data/oto-data.js（打包 series / bands / applications / models）
         沒有打包檔時改用 fetch 讀 data/*.json
   兩種檢視：
   - 依波段：波段範圍必須「完整涵蓋」使用者輸入範圍；解析度 / SNR 取適用系列中的最佳值
   - 機型規格：每個機型的感測器、波長範圍、光學解析度、SNR（來源：17.產品手冊）
   篩選條件會寫進網址 #hash，可直接複製連結分享。
   ========================================================= */
(function () {
  "use strict";

  const root = document.getElementById("oto-selector");
  if (!root) return;

  const DATA_BASE = root.dataset.base || "data/";
  const SCALE = { min: 150, max: 2500 };
  const TICKS = [200, 700, 1300, 1900, 2500];
  const PAGE = 60;
  const MAX_COMPARE = 4;
  const PRESETS = [
    { id: "fuv", label: "深紫外", from: 180, to: 400 },
    { id: "uvvis", label: "紫外-可見", from: 200, to: 850 },
    { id: "vis", label: "可見光", from: 380, to: 780 },
    { id: "uvvisnir", label: "紫外-近紅外", from: 200, to: 1050 },
    { id: "nir", label: "近紅外", from: 900, to: 1700 },
    { id: "swir", label: "延伸近紅外", from: 1600, to: 2200 },
  ];

  const $ = (sel) => root.querySelector(sel);
  const form = $("#filter-form");
  const state = {
    view: "bands",
    sort: { key: "min", dir: "asc" },
    msort: { key: "series", dir: "asc" },
    shown: PAGE,
    compare: [],
  };
  const DB = { series: {}, families: {}, bands: [], bandById: {}, domains: [], apps: {}, models: [], seriesRes: {}, bandRes: {}, modelsBySeries: {}, mfg: {} };

  /* ---------- 小工具 ---------- */
  function h(tag, attrs, ...children) {
    const el = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs || {})) {
      if (v === null || v === undefined || v === false) continue;
      if (k === "class") el.className = v;
      else if (k === "style") el.style.cssText = v;
      else if (k.startsWith("on")) el.addEventListener(k.slice(2), v);
      else el.setAttribute(k, v === true ? "" : v);
    }
    for (const c of children.flat()) if (c !== null && c !== undefined && c !== false) el.append(c);
    return el;
  }
  const pct = (nm) => ((Math.min(Math.max(nm, SCALE.min), SCALE.max) - SCALE.min) / (SCALE.max - SCALE.min)) * 100;
  const seriesName = (code) => (DB.series[code] ? `${DB.series[code].en}（${DB.series[code].zh}）` : code);
  const fmtNum = (n) => (n >= 1000 ? n.toLocaleString("en-US") : String(n));
  const fmtRange = (r, unit = "") => (r.min === r.max ? `${fmtNum(r.min)}${unit}` : `${fmtNum(r.min)}–${fmtNum(r.max)}${unit}`);

  /* ---------- 規格計算 ---------- */
  // ---- MFG_Spec 解析度表：{ 機型: { 波段: { 狹縫(μm): [min, max] } } } ----
  const rangeOf = (vals) => (vals.length ? { min: Math.min(...vals), max: Math.max(...vals) } : null);
  // 機型在指定波段（或全部波段）、所有狹縫的解析度範圍
  function mfgRange(m, bandIds) {
    const t = DB.mfg[m.id];
    if (!t) return null;
    const vals = [];
    for (const [band, slits] of Object.entries(t)) {
      if (bandIds && !bandIds.includes(band)) continue;
      for (const [lo, hi] of Object.values(slits)) vals.push(lo, hi);
    }
    return rangeOf(vals);
  }
  // 機型有 MFG 資料、且波段範圍涵蓋使用者需求的波段
  function mfgBandsFor(m, c) {
    const t = DB.mfg[m.id];
    if (!t) return [];
    return Object.keys(t).filter((id) => {
      const b = DB.bandById[id];
      return b && (!c || c.lo === null || (b.min <= c.lo && b.max >= c.hi));
    });
  }
  // 機型的解析度（依目前波長條件）：優先用 MFG_Spec；沒有才用規格書（res / 系列範圍）
  function modelRes(m, c) {
    if (DB.mfg[m.id]) {
      const ids = mfgBandsFor(m, c);
      return ids.length ? mfgRange(m, ids) : (c && c.lo !== null ? null : mfgRange(m));
    }
    if (m.res === null) return null;
    return m.res || DB.seriesRes[m.series] || null;
  }
  // 某波段在某系列上的解析度：
  // 1) 規格書有依波段標示（bandRes）→ 用它
  // 2) 否則取「適用此波段的機型」的解析度聯集（例如 PH 的 UV 機型 2.2–12 nm，不會混入 PH-NIR 的 5–30 nm）
  // 3) 系列沒有機型資料 → 用系列範圍
  function bandSeriesRes(band, code) {
    // MFG_Spec 有此波段資料的機型 → 取其各狹縫解析度範圍
    const mfgVals = (DB.modelsBySeries[code] || []).map((m) => mfgRange(m, [band.id])).filter(Boolean);
    if (mfgVals.length) return { min: Math.min(...mfgVals.map((r) => r.min)), max: Math.max(...mfgVals.map((r) => r.max)) };
    if (DB.bandRes[band.id] && DB.bandRes[band.id][code]) return DB.bandRes[band.id][code];
    const models = seriesModels(code, null, band);
    if (!models.length) return DB.seriesRes[code] || null;
    const list = models.map(modelRes).filter(Boolean);
    if (!list.length) return null;
    return { min: Math.min(...list.map((r) => r.min)), max: Math.max(...list.map((r) => r.max)), text: list.length === 1 ? list[0].text : undefined };
  }
  // 系列中適用某波段的機型：
  //   優先取波長範圍完整涵蓋該波段者（容許 10 nm 誤差），
  //   沒有的話取與波段重疊 50% 以上者；都沒有則視為無資料。
  // c 可再套用製冷 / SNR 門檻。
  function seriesModels(code, c, band) {
    let list = DB.modelsBySeries[code] || [];
    if (band) {
      const cover = list.filter((m) => m.wl[0] <= band.min + 10 && m.wl[1] >= band.max - 10);
      const overlap = (m) => Math.max(0, Math.min(m.wl[1], band.max) - Math.max(m.wl[0], band.min)) / Math.max(band.max - band.min, 1);
      list = cover.length ? cover : list.filter((m) => overlap(m) >= 0.5);
    }
    return list.filter((m) =>
      (!c || !c.cooled || m.tec) && (!c || c.snr === null || (m.snr && m.snr.max >= c.snr)));
  }
  // 型號比對：去掉尾碼字母（ES / E / S / G / C）後比較，例如 SE6080 ↔ SE6080ES
  const baseCode = (s) => s.trim().replace(/[A-Z]+$/, "");
  function bestSnr(models) {
    return models.reduce((best, m) => (m.snr && (!best || m.snr.max > best.max) ? m.snr : best), null);
  }

  /* ---------- 載入資料 ---------- */
  const bundled = window.OTO_DATA;
  const load = bundled
    ? Promise.resolve([bundled.series, bundled.bands, bundled.applications, bundled.models, bundled.resolution])
    : Promise.all(["series.json", "bands.json", "applications.json", "models.json", "resolution.json"].map((f) =>
        fetch(DATA_BASE + f).then((r) => { if (!r.ok) throw new Error(f + " HTTP " + r.status); return r.json(); })
          .catch((e) => { if (f === "resolution.json") return null; throw e; })
      ));

  load.then(([s, b, a, m, res]) => {
    DB.families = s.families;
    DB.series = Object.fromEntries(Object.entries(s.series).filter(([, v]) => v.public));
    DB.bands = b.bands.map((x) => ({ ...x, width: x.max - x.min }));
    DB.bands.forEach((x) => (DB.bandById[x.id] = x));
    DB.mfg = (res && res.models) || {};
    DB.domains = a.domains;
    a.domains.forEach((d) => {
      DB.apps["D:" + d.id] = { name: `${d.zh}（全部）`, domain: d, series: [...new Set(d.items.flatMap((i) => i.series))], models: [...new Set(d.items.flatMap((i) => i.models))] };
      d.items.forEach((i) => { DB.apps[i.id] = { ...i, domain: d }; });
    });
    if (m) {
      DB.seriesRes = m.seriesRes || {};
      DB.bandRes = m.bandRes || {};
      DB.models = (m.models || []).filter((x) => DB.series[x.series]);
      DB.models.forEach((x) => (DB.modelsBySeries[x.series] = DB.modelsBySeries[x.series] || []).push(x));
    }
    buildControls();
    readHash();
    render();
  }).catch((err) => {
    console.error("[OtO selector]", err);
    $("#result-count").textContent = "資料載入失敗：請確認 data/oto-data.js 存在，或透過網頁伺服器開啟。";
  });

  /* ---------- 建立篩選控制項 ---------- */
  function buildControls() {
    $("#hero-count").textContent = DB.bands.length;

    const presetBox = $("#preset-group");
    PRESETS.forEach((p) => presetBox.append(
      h("button", { type: "button", class: "chip-btn", "data-preset": p.id, title: `${p.from}–${p.to} nm`, onclick: () => togglePreset(p) }, p.label)
    ));

    const appSel = $("#app-select");
    DB.domains.forEach((d) => {
      const g = h("optgroup", { label: `${d.id}. ${d.zh}` });
      g.append(h("option", { value: "D:" + d.id }, `${d.zh}（全部）`));
      d.items.forEach((i) => g.append(h("option", { value: i.id }, i.name)));
      appSel.append(g);
    });

    const famBox = $("#family-group");
    Object.entries(DB.families).forEach(([k, f]) =>
      famBox.append(h("label", { class: "chip" }, h("input", { type: "checkbox", name: "family", value: k }), h("span", {}, f.zh)))
    );

    const count = {};
    DB.bands.forEach((b) => b.series.forEach((c) => (count[c] = (count[c] || 0) + 1)));
    const serBox = $("#series-group");
    Object.entries(DB.series).filter(([c]) => count[c]).sort((a, b) => count[b[0]] - count[a[0]]).forEach(([c, s]) =>
      serBox.append(h("label", { class: "chip", title: `${s.zh}，${count[c]} 個波段` },
        h("input", { type: "checkbox", name: "series", value: c }),
        h("span", {}, s.en, h("small", {}, c))))
    );

    root.querySelectorAll("[data-axis]").forEach((axis) =>
      TICKS.forEach((t) => axis.append(h("span", { style: `left:${pct(t)}%` }, t))));

    form.addEventListener("input", onChange);
    form.addEventListener("change", onChange);
    form.addEventListener("reset", () => setTimeout(() => { state.sort = { key: "min", dir: "asc" }; onChange(); }, 0));
    root.querySelectorAll(".sort[data-sort]").forEach((btn) => btn.addEventListener("click", () => {
      const key = btn.dataset.sort;
      state.sort = { key, dir: state.sort.key === key && state.sort.dir === "asc" ? "desc" : "asc" };
      render(); writeHash();
    }));
    root.querySelectorAll(".sort[data-msort]").forEach((btn) => btn.addEventListener("click", () => {
      const key = btn.dataset.msort;
      state.msort = { key, dir: state.msort.key === key && state.msort.dir === "asc" ? "desc" : "asc" };
      render(); writeHash();
    }));
    root.querySelectorAll(".view-tab").forEach((tab) => tab.addEventListener("click", () => {
      state.view = tab.dataset.view; state.shown = PAGE; render(); writeHash();
    }));
    $("#more-btn").addEventListener("click", () => { state.shown += PAGE; render(); });
    $("#share-btn").addEventListener("click", copyLink);
    $("#compare-clear").addEventListener("click", () => { state.compare = []; render(); });
    $("#compare-open").addEventListener("click", openCompare);
    $("#compare-close").addEventListener("click", () => $("#compare-dialog").close());
    $("#res-close").addEventListener("click", () => $("#res-dialog").close());
    [$("#res-dialog"), $("#compare-dialog")].forEach((d) =>
      d.addEventListener("click", (e) => { if (e.target === d) d.close(); }));   // 點視窗外側關閉
    window.addEventListener("hashchange", () => { readHash(); render(); });
  }

  function onChange() { state.shown = PAGE; render(); writeHash(); }

  function togglePreset(p) {
    const same = form.elements.from.value == p.from && form.elements.to.value == p.to;
    form.elements.from.value = same ? "" : p.from;
    form.elements.to.value = same ? "" : p.to;
    onChange();
  }

  /* ---------- 讀取條件 ---------- */
  function criteria() {
    const fd = new FormData(form);
    const n = (v) => (v === null || v === "" || isNaN(+v) || +v <= 0 ? null : +v);
    let from = n(fd.get("from")), to = n(fd.get("to"));
    if (from !== null && to !== null && from > to) [from, to] = [to, from];
    return {
      lo: from ?? to, hi: to ?? from,
      app: fd.get("app") || "",
      families: fd.getAll("family"),
      series: fd.getAll("series"),
      optics: fd.getAll("optics"),
      raman: fd.has("raman"),
      cooled: fd.has("cooled"),
      res: n(fd.get("res")),
      snr: n(fd.get("snr")),
    };
  }

  function appSeriesOf(c) {
    const app = DB.apps[c.app];
    return app && app.series.length ? app.series : null;
  }

  function seriesBaseOk(code, c, appSeries) {
    const s = DB.series[code];
    if (!s) return false;
    if (c.series.length && !c.series.includes(code)) return false;
    if (c.families.length && !s.families.some((f) => c.families.includes(f))) return false;
    if (c.cooled && !s.cooled) return false;
    if (appSeries && !appSeries.includes(code)) return false;
    return true;
  }

  /* ---------- 依波段 ---------- */
  function filterBands(c) {
    const appSeries = appSeriesOf(c);
    const seriesFilter = c.series.length || c.families.length || c.cooled || appSeries || c.res !== null || c.snr !== null;
    return DB.bands.reduce((out, b) => {
      if (c.lo !== null && (b.min > c.lo || b.max < c.hi)) return out;
      if (c.optics.length && !c.optics.includes(b.optics)) return out;
      if (c.raman && !b.raman) return out;
      const hits = b.series.filter((code) => {
        if (!seriesBaseOk(code, c, appSeries)) return false;
        if (c.res !== null) { const r = bandSeriesRes(b, code); if (!r || r.min > c.res) return false; }
        if (c.snr !== null && !seriesModels(code, c, b).length) return false;
        return true;
      });
      if (!hits.length) return out;
      const pool = seriesFilter ? hits : b.series;
      const resList = pool.map((code) => bandSeriesRes(b, code)).filter(Boolean);
      const res = resList.length ? { min: Math.min(...resList.map((r) => r.min)), max: Math.max(...resList.map((r) => r.max)) } : null;
      const snr = bestSnr(pool.flatMap((code) => seriesModels(code, c, b)));
      out.push({ band: b, hits: seriesFilter ? hits : [], res, snr });
      return out;
    }, []);
  }

  function sortBands(rows) {
    const { key, dir } = state.sort;
    const mul = dir === "asc" ? 1 : -1;
    const val = (r) => key === "res" ? (r.res ? r.res.min : null) : key === "snr" ? (r.snr ? r.snr.max : null) : r.band[key];
    return rows.sort((a, b) => {
      if (key === "id") return a.band.id.localeCompare(b.band.id, "en", { numeric: true }) * mul;
      const x = val(a), y = val(b);
      if (x === null && y === null) return 0;
      if (x === null) return 1;          // 沒有數值的永遠排最後
      if (y === null) return -1;
      return ((x - y) || (a.band.max - b.band.max)) * mul;
    });
  }

  /* ---------- 機型規格 ---------- */
  function filterModels(c) {
    const appSeries = appSeriesOf(c);
    const app = DB.apps[c.app];
    return DB.models.filter((m) => {
      if (!seriesBaseOk(m.series, c, appSeries)) return false;
      if (c.cooled && !m.tec) return false;
      if (c.lo !== null && (m.wl[0] > c.lo || m.wl[1] < c.hi)) return false;
      if (c.res !== null) { const r = modelRes(m, c); if (!r || r.min > c.res) return false; }
      if (c.snr !== null && !(m.snr && m.snr.max >= c.snr)) return false;
      return true;
    }).map((m) => {
      const parts = m.id.split("/").map(baseCode);
      return { m, reco: !!(app && app.models.some((code) => parts.includes(baseCode(code)))) };
    });
  }

  function sortModels(rows) {
    const { key, dir } = state.msort;
    const mul = dir === "asc" ? 1 : -1;
    const c = criteria();
    const val = (m) => key === "wl" ? m.wl[0] : key === "res" ? (modelRes(m, c) ? modelRes(m, c).min : null) : key === "snr" ? (m.snr ? m.snr.max : null) : null;
    return rows.sort((a, b) => {
      if (key === "id") return a.m.id.localeCompare(b.m.id, "en", { numeric: true }) * mul;
      if (key === "series") return (a.m.series.localeCompare(b.m.series) || a.m.id.localeCompare(b.m.id, "en", { numeric: true })) * mul;
      const x = val(a.m), y = val(b.m);
      if (x === null && y === null) return 0;
      if (x === null) return 1;
      if (y === null) return -1;
      return (x - y) * mul;
    });
  }

  /* ---------- 渲染 ---------- */
  function render() {
    const c = criteria();
    const isBands = state.view === "bands";

    root.querySelectorAll(".view-tab").forEach((t) => t.setAttribute("aria-selected", String(t.dataset.view === state.view)));
    $("#bands-view").hidden = !isBands;
    $("#models-view").hidden = isBands;
    root.querySelectorAll(".sort[data-sort]").forEach((btn) => {
      if (btn.dataset.sort === state.sort.key) btn.dataset.dir = state.sort.dir; else delete btn.dataset.dir;
    });
    root.querySelectorAll(".sort[data-msort]").forEach((btn) => {
      if (btn.dataset.msort === state.msort.key) btn.dataset.dir = state.msort.dir; else delete btn.dataset.dir;
    });
    root.querySelectorAll("[data-preset]").forEach((btn) => {
      const p = PRESETS.find((x) => x.id === btn.dataset.preset);
      btn.classList.toggle("is-active", c.lo === p.from && c.hi === p.to);
    });

    const hint = $("#view-hint");
    hint.hidden = isBands || !(c.optics.length || c.raman);
    hint.textContent = "「光路設計」與「拉曼專用」條件只套用在「依波段」檢視。";

    renderReco(c);

    let total, shownRows;
    if (isBands) {
      const rows = sortBands(filterBands(c));
      total = rows.length;
      $("#result-count").replaceChildren("共 ", h("b", {}, total), ` 個波段符合條件（全部 ${DB.bands.length} 個）`);
      const body = $("#result-body");
      body.replaceChildren();
      if (!total) body.append(emptyRow(8));
      shownRows = rows.slice(0, state.shown);
      shownRows.forEach((r) => body.append(renderBandRow(r, c)));
    } else {
      const rows = sortModels(filterModels(c));
      total = rows.length;
      $("#result-count").replaceChildren("共 ", h("b", {}, total), ` 個機型符合條件（全部 ${DB.models.length} 個）`);
      const body = $("#model-body");
      body.replaceChildren();
      if (!total) body.append(emptyRow(5));
      shownRows = rows.slice(0, state.shown);
      shownRows.forEach((r) => body.append(renderModelRow(r, c)));
    }
    const more = $("#more-btn");
    more.hidden = total <= state.shown;
    more.textContent = `顯示更多（還有 ${total - state.shown} 個）`;

    renderTray();
  }

  function emptyRow(cols) {
    return h("tr", {}, h("td", { colspan: cols, class: "empty-state" },
      "沒有符合所有條件的項目。請放寬波長範圍或效能門檻、減少篩選條件，或直接聯絡我們討論客製化配置。"));
  }

  function renderReco(c) {
    const box = $("#app-reco");
    const app = DB.apps[c.app];
    if (!app) { box.hidden = true; return; }
    box.hidden = false;
    box.replaceChildren(
      h("h3", {}, `${app.domain.zh}：${app.name}`),
      app.models.length
        ? h("p", {}, "此應用的 OtO 主要機種如下，清單已依這些機種所屬系列篩選。切換到「機型規格」可查看建議機種的規格（以亮藍色標示）。")
        : h("p", {}, "此應用目前尚未列出建議機種，清單不依系列篩選。歡迎聯絡我們取得建議。"),
      h("div", { class: "model-list" }, app.models.map((m) => h("span", { class: "model-tag", title: seriesName(m.slice(0, 2)) }, m)))
    );
  }

  function coverageBar(min, max, c) {
    const L = pct(min), R = 100 - pct(max);
    const bar = h("div", { class: "cov", role: "img", "aria-label": `${min} 至 ${max} nm` },
      h("div", { class: "cov-fill", style: `clip-path: inset(0 ${R}% 0 ${L}%)` }));
    if (c && c.lo !== null) {
      bar.append(h("div", { class: "cov-need", style: `left:${pct(c.lo)}%; width:${Math.max(pct(c.hi) - pct(c.lo), .4)}%` }));
    }
    return bar;
  }

  function resCell(r, sub) {
    if (!r) return h("span", { class: "spec-na", title: "規格書未提供數值" }, "依配置");
    return h("span", { class: "spec" }, r.text ? `${r.text} nm` : fmtRange(r, " nm"), sub ? h("span", { class: "spec-sub" }, sub) : null);
  }
  function snrCell(s, prefix) {
    if (!s) return h("span", { class: "spec-na" }, "—");
    const txt = s.text || (prefix ? fmtNum(s.max) : fmtRange(s));
    return h("span", { class: "spec" }, txt);
  }

  function renderBandRow({ band: b, hits, res, snr }, c) {
    const tags = b.series.map((code) => {
      const models = seriesModels(code, null, b);
      const tip = `${seriesName(code)}\n點擊查看此波段各機型的狹縫解析度與 SNR`;
      return h("button", {
        type: "button", class: "series-tag series-btn" + (hits.includes(code) ? " is-hit" : ""), title: tip,
        "aria-label": `${b.id} 的 ${seriesName(code)} 解析度與 SNR`,
        onclick: () => openBandSeries(b, code),
      }, code);
    });
    const badges = [];
    if (b.optics === "transmission") badges.push(h("span", { class: "badge badge-trans", title: "穿透式光路" }, "穿透式"));
    if (b.raman) badges.push(h("span", { class: "badge badge-raman", title: "使用拉曼專用濾光片" }, "RAMAN"));
    if (b.series.some((x) => DB.series[x] && DB.series[x].cooled)) badges.push(h("span", { class: "badge badge-tec", title: "有製冷機種可選" }, "TEC"));
    if (b.specialSensor) badges.push(h("span", { class: "badge badge-sensor", title: "部分機種使用特殊感測器，請洽業務確認" }, "特殊感測器"));

    const checked = state.compare.includes(b.id);
    return h("tr", {},
      h("td", {}, h("span", { class: "band-id" }, b.id), h("span", { class: "band-sub" }, b.optics === "transmission" ? "穿透式" : "反射式")),
      h("td", {}, coverageBar(b.min, b.max, c), h("div", { class: "cov-label" }, `${b.min}–${b.max} nm`)),
      h("td", {}, h("span", { class: "mono" }, `${b.width} nm`)),
      h("td", {}, resCell(res)),
      h("td", { title: "適用系列中最高的 SNR" }, snr ? h("span", { class: "spec" }, snr.text || ("最高 " + fmtNum(snr.max))) : h("span", { class: "spec-na" }, "—")),
      h("td", {}, h("div", { class: "series-tags" }, tags)),
      h("td", {}, h("div", { class: "badges" }, badges.length ? badges : h("span", { class: "band-sub" }, "—"))),
      h("td", { class: "col-cmp" }, h("input", {
        type: "checkbox", class: "cmp-box", checked, "aria-label": `加入比較 ${b.id}`,
        disabled: !checked && state.compare.length >= MAX_COMPARE,
        onchange: (e) => toggleCompare(b.id, e.target.checked),
      }))
    );
  }

  function renderModelRow({ m, reco }, c) {
    const s = DB.series[m.series];
    const r = modelRes(m, c);
    const hasMfg = !!DB.mfg[m.id];
    const snrSub = m.snr && m.snr.min !== m.snr.max ? "高增益–低增益" : null;
    let resTd;
    if (hasMfg) {
      const nb = mfgBandsFor(m, c).length || Object.keys(DB.mfg[m.id]).length;
      resTd = h("button", { type: "button", class: "res-btn", title: "查看不同狹縫的解析度與 SNR", onclick: () => openRes(m) },
        h("span", { class: "spec" }, r ? fmtRange(r, " nm") : "—"),
        h("span", { class: "spec-sub" }, `${nb} 個波段 · 看各狹縫 ›`));
    } else {
      const note = m.res === undefined && DB.seriesRes[m.series] ? DB.seriesRes[m.series].note : null;
      resTd = resCell(r, note);
    }
    return h("tr", {},
      h("td", {},
        h("span", { class: "model-id" + (reco ? " is-reco" : ""), title: reco ? "此應用的建議機種" : null }, m.id),
        m.note ? h("span", { class: "band-sub" }, m.note) : null,
        m.tec ? h("div", { class: "badges", style: "margin-top:4px" }, h("span", { class: "badge badge-tec" }, "TEC")) : null),
      h("td", {}, h("span", { class: "series-tag", title: seriesName(m.series) }, m.series),
        h("span", { class: "band-sub" }, s ? s.en : "")),
      h("td", {}, coverageBar(m.wl[0], m.wl[1], c), h("div", { class: "cov-label" }, `${m.wl[0]}–${m.wl[1]} nm`)),
      h("td", {}, resTd),
      h("td", {}, m.snr ? h("span", { class: "spec" }, m.snr.text || fmtRange(m.snr), snrSub ? h("span", { class: "spec-sub" }, snrSub) : null) : h("span", { class: "spec-na" }, "未提供"))
    );
  }

  /* ---------- 依波段：某波段 × 某系列 → 各機型 × 各狹縫 ---------- */
  function openBandSeries(b, code) {
    const series = DB.series[code];
    const all = DB.modelsBySeries[code] || [];
    // 有 MFG_Spec 此波段資料的機型；沒有的話列出規格書上適用此波段的機型
    const withMfg = all.filter((m) => DB.mfg[m.id] && DB.mfg[m.id][b.id]);
    const models = withMfg.length ? withMfg : seriesModels(code, null, b);
    const slits = [...new Set(withMfg.flatMap((m) => Object.keys(DB.mfg[m.id][b.id])))].map(Number).sort((x, y) => x - y);
    const fmtCell = (v) => (v ? (v[0] === v[1] ? String(v[0]) : `${v[0]}–${v[1]}`) : "");
    const snrOf = (m) => (m.snr ? (m.snr.text || fmtRange(m.snr)) : "未提供");
    const r = bandSeriesRes(b, code);
    const best = bestSnr(models);

    const head = h("div", { class: "res-head" },
      h("div", {},
        h("div", { class: "res-model" }, `${b.id}　·　${series ? series.en : code}`),
        h("div", { class: "band-sub" }, `${b.min}–${b.max} nm　·　${b.optics === "transmission" ? "穿透式" : "反射式"}${b.raman ? "　·　拉曼專用" : ""}　·　${seriesName(code)}`),
        series && series.url ? h("a", { class: "res-link", href: series.url, target: "_blank", rel: "noopener" }, "查看產品頁 ›") : null),
      h("div", { class: "res-kpis" },
        h("div", { class: "res-kpi" }, h("span", {}, "最高 SNR"), h("b", {}, best ? (best.text || fmtNum(best.max)) : "—"),
          h("small", {}, `${models.length} 個適用機型`)),
        h("div", { class: "res-kpi" }, h("span", {}, "解析度範圍"), h("b", {}, r ? (r.text ? `${r.text} nm` : fmtRange(r, " nm")) : "依配置"),
          h("small", {}, slits.length ? `${slits.length} 種狹縫` : "規格書數值"))));

    let body;
    if (withMfg.length) {
      body = h("div", { class: "res-wrap" }, h("table", { class: "res-table" },
        h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "機型"), h("th", { scope: "col", class: "num" }, "SNR"),
          slits.map((sl) => h("th", { scope: "col", class: "num" }, `${sl} μm`)))),
        h("tbody", {}, withMfg.map((m) => h("tr", {},
          h("th", { scope: "row" }, m.id, m.tec ? h("span", { class: "badge badge-tec", style: "margin-left:6px" }, "TEC") : null),
          h("td", { class: "num snr-cell" }, snrOf(m),
            m.snr && m.snr.min !== m.snr.max ? h("span", { class: "spec-sub" }, "高–低增益") : null),
          slits.map((sl) => h("td", { class: "num" }, fmtCell(DB.mfg[m.id][b.id][String(sl)]))))))));
    } else if (models.length) {
      body = h("div", { class: "res-wrap" }, h("table", { class: "res-table" },
        h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "機型"), h("th", { scope: "col", class: "num" }, "SNR"), h("th", { scope: "col", class: "num" }, "光學解析度"))),
        h("tbody", {}, models.map((m) => { const mr = (DB.bandRes[b.id] && DB.bandRes[b.id][code]) || modelRes(m); return h("tr", {},
          h("th", { scope: "row" }, m.id),
          h("td", { class: "num snr-cell" }, snrOf(m)),
          h("td", { class: "num" }, mr ? (mr.text ? `${mr.text} nm` : fmtRange(mr, " nm")) : "依配置")); }))));
    } else {
      body = h("p", { class: "empty-state" }, "此系列目前沒有機型規格資料，歡迎聯絡我們取得此波段的詳細規格。");
    }

    const note = !models.length ? null : h("p", { class: "res-note" },
      withMfg.length
        ? "表中數值為光學解析度 FWHM (nm)；空白表示該機型未提供此狹縫。SNR 依機型而定，與狹縫無關。"
        : "此波段尚無各狹縫的解析度資料，以上為規格書數值。",
      "數值僅供選型參考，正式規格以承認書為準。");

    $("#res-title").textContent = `解析度與 SNR — ${b.id} / ${code}`;
    $("#res-content").replaceChildren(head, body, note);
    $("#res-dialog").showModal();
  }

  /* ---------- 解析度彈出視窗：各波段 × 各狹縫 ---------- */
  function openRes(m) {
    const c = criteria();
    const t = DB.mfg[m.id] || {};
    const fits = new Set(mfgBandsFor(m, c));
    const filtering = c.lo !== null;
    let bandIds = Object.keys(t).filter((id) => DB.bandById[id]);
    // 符合目前波長條件的波段排前面，其次依起始波長
    bandIds.sort((a, b) => (fits.has(b) - fits.has(a)) || (DB.bandById[a].min - DB.bandById[b].min) || DB.bandById[a].max - DB.bandById[b].max);
    const slits = [...new Set(bandIds.flatMap((id) => Object.keys(t[id])))].map(Number).sort((a, b) => a - b);
    const fmtCell = (v) => (v ? (v[0] === v[1] ? String(v[0]) : `${v[0]}–${v[1]}`) : "");

    const snrText = m.snr ? (m.snr.text || fmtRange(m.snr)) : "未提供";
    const head = h("div", { class: "res-head" },
      h("div", {}, h("div", { class: "res-model" }, m.id),
        h("div", { class: "band-sub" }, seriesName(m.series), m.tec ? "　·　製冷機型" : "")),
      h("div", { class: "res-kpis" },
        h("div", { class: "res-kpi" }, h("span", {}, "SNR"), h("b", {}, snrText),
          m.snr && m.snr.min !== m.snr.max ? h("small", {}, "高增益–低增益") : h("small", {}, "單次量測")),
        h("div", { class: "res-kpi" }, h("span", {}, "解析度範圍"), h("b", {}, fmtRange(mfgRange(m), " nm")),
          h("small", {}, `${bandIds.length} 個波段 · ${slits.length} 種狹縫`))));

    const table = h("table", { class: "res-table" },
      h("thead", {}, h("tr", {}, h("th", { scope: "col" }, "波段"), h("th", { scope: "col" }, "範圍 (nm)"),
        slits.map((sl) => h("th", { scope: "col", class: "num" }, `${sl} μm`)))),
      h("tbody", {}, bandIds.map((id) => {
        const b = DB.bandById[id];
        const dim = filtering && !fits.has(id);
        return h("tr", { class: dim ? "is-dim" : (filtering ? "is-fit" : null) },
          h("th", { scope: "row" }, id, b.raman ? h("span", { class: "badge badge-raman", style: "margin-left:6px" }, "RAMAN") : null),
          h("td", { class: "mono-muted" }, `${b.min}–${b.max}`),
          slits.map((sl) => h("td", { class: "num" }, fmtCell(t[id][String(sl)]))));
      })));

    const note = h("p", { class: "res-note" },
      filtering ? `亮色列為涵蓋您輸入範圍（${c.lo}–${c.hi} nm）的波段。` : "",
      "表中數值為光學解析度 FWHM (nm)；空白表示該狹縫未提供此波段。SNR 依機型而定，與狹縫無關。數值僅供選型參考，正式規格以承認書為準。");

    $("#res-title").textContent = `解析度與 SNR — ${m.id}`;
    $("#res-content").replaceChildren(head, h("div", { class: "res-wrap" }, table), note);
    $("#res-dialog").showModal();
  }

  /* ---------- 比較 ---------- */
  function toggleCompare(id, on) {
    state.compare = on ? [...new Set([...state.compare, id])].slice(0, MAX_COMPARE) : state.compare.filter((x) => x !== id);
    render();
  }

  function renderTray() {
    const tray = $("#compare-tray");
    tray.hidden = !state.compare.length;
    $("#compare-n").textContent = state.compare.length;
    $("#compare-items").replaceChildren(...state.compare.map((id) =>
      h("span", { class: "compare-pill" }, id, h("button", { type: "button", "aria-label": `移除 ${id}`, onclick: () => toggleCompare(id, false) }, "✕"))
    ));
  }

  function openCompare() {
    const bands = state.compare.map((id) => DB.bands.find((b) => b.id === id)).filter(Boolean);
    const axis = h("div", { class: "axis" }, TICKS.map((t) => h("span", { style: `left:${pct(t)}%` }, t)));
    const chart = h("div", { class: "cmp-chart" },
      bands.map((b) => h("div", { class: "cmp-chart-row" }, b.id, coverageBar(b.min, b.max))),
      h("div", { class: "cmp-chart-row" }, h("span"), axis));
    const row = (label, fn) => h("tr", {}, h("th", {}, label), bands.map((b) => h("td", {}, fn(b))));
    const seriesLines = (b, fn) => h("div", {}, b.series.map((code) => h("div", {}, `${code}：`, fn(code))));
    const table = h("table", { class: "cmp-table" },
      h("tr", {}, h("th", {}, ""), bands.map((b) => h("th", { style: "color:#fff;font-weight:700" }, b.id))),
      row("波段範圍", (b) => `${b.min}–${b.max} nm`),
      row("頻寬", (b) => `${b.width} nm`),
      row("光路設計", (b) => (b.optics === "transmission" ? "穿透式" : "反射式")),
      row("拉曼專用", (b) => (b.raman ? "是" : "—")),
      row("光學解析度", (b) => seriesLines(b, (code) => { const r = bandSeriesRes(b, code); return r ? (r.text ? `${r.text} nm` : fmtRange(r, " nm")) : "依配置"; })),
      row("最高 SNR", (b) => seriesLines(b, (code) => { const s = bestSnr(seriesModels(code, null, b)); return s ? (s.text || fmtNum(s.max)) : "—"; })),
      row("適用系列", (b) => h("div", {}, b.series.map((c) => h("div", {}, seriesName(c))))));
    $("#compare-content").replaceChildren(chart, table);
    $("#compare-dialog").showModal();
  }

  /* ---------- 網址狀態 ---------- */
  function writeHash() {
    const c = criteria();
    const f = form.elements;
    const p = new URLSearchParams();
    if (state.view !== "bands") p.set("view", state.view);
    if (f.from.value) p.set("from", f.from.value);
    if (f.to.value) p.set("to", f.to.value);
    if (c.app) p.set("app", c.app);
    if (c.families.length) p.set("family", c.families.join(","));
    if (c.series.length) p.set("series", c.series.join(","));
    if (c.optics.length) p.set("optics", c.optics.join(","));
    if (c.raman) p.set("raman", "1");
    if (c.cooled) p.set("cooled", "1");
    if (c.res !== null) p.set("res", c.res);
    if (c.snr !== null) p.set("snr", c.snr);
    if (state.sort.key !== "min" || state.sort.dir !== "asc") p.set("sort", `${state.sort.key}.${state.sort.dir}`);
    if (state.msort.key !== "series" || state.msort.dir !== "asc") p.set("msort", `${state.msort.key}.${state.msort.dir}`);
    const hash = p.toString();
    history.replaceState(null, "", hash ? "#" + hash : location.pathname + location.search);
  }

  function readHash() {
    const p = new URLSearchParams(location.hash.slice(1));
    const f = form.elements;
    state.view = p.get("view") === "models" ? "models" : "bands";
    f.from.value = p.get("from") || "";
    f.to.value = p.get("to") || "";
    f.app.value = DB.apps[p.get("app")] ? p.get("app") : "";
    f.res.value = p.get("res") || "";
    f.snr.value = p.get("snr") || "";
    const list = (k) => (p.get(k) || "").split(",").filter(Boolean);
    ["family", "series", "optics"].forEach((k) => {
      const vals = list(k);
      form.querySelectorAll(`input[name="${k}"]`).forEach((i) => (i.checked = vals.includes(i.value)));
    });
    f.raman.checked = p.get("raman") === "1";
    f.cooled.checked = p.get("cooled") === "1";
    const [sk, sd] = (p.get("sort") || "min.asc").split(".");
    state.sort = { key: ["id", "min", "width", "res", "snr"].includes(sk) ? sk : "min", dir: sd === "desc" ? "desc" : "asc" };
    const [mk, md] = (p.get("msort") || "series.asc").split(".");
    state.msort = { key: ["id", "series", "wl", "res", "snr"].includes(mk) ? mk : "series", dir: md === "desc" ? "desc" : "asc" };
  }

  function copyLink() {
    const btn = $("#share-btn");
    const done = (ok) => { btn.textContent = ok ? "已複製 ✓" : "請手動複製網址"; setTimeout(() => (btn.textContent = "複製連結"), 1800); };
    try { navigator.clipboard.writeText(location.href).then(() => done(true), () => done(false)); }
    catch (e) { done(false); }
  }
})();
