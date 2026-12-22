/* Interactive Estonian EHAK map for Waze Kinnistud Külades. */

(function () {
  "use strict";

  const STORAGE_KEY = "waze_kinnistud_edits_v2";
  const LEGACY_STORAGE_KEY = "waze_kinnistud_edits_v1";
  const PIN_STORAGE_KEY = "waze_kinnistud_pin_v1";
  const PIN_LOCAL_KEY = "waze_kinnistud_pin_local_v1";
  const STATUS_NAMES = ["default", "yellow", "green"];
  const STATUS_LABELS = {
    default: "Unmarked",
    yellow: "Yellow (Check)",
    green: "Green (Up to date)"
  };

  const CONFIG = window.WAZE_MAP_CONFIG || {};
  const APPS_SCRIPT_URL = String(CONFIG.appsScriptUrl || "").trim();
  const RAW_ADDR_URL = String(CONFIG.addressesDataUrl || "").trim();
  const ADDRESSES_DATA_URL = RAW_ADDR_URL ? RAW_ADDR_URL.replace(/\/?$/, "/") : "";

  // Application state
  const state = {
    units: {},        // ehak_kood -> { code, name, ov, mk, tyyp, cell, initialStatus, status, initialDate, checkedDate, stale }
    cellToCode: {},   // "A2" -> ehak_kood
    layers: {},       // ehak_kood -> L.GeoJSON sublayer
    progress: {},     // "mk|ov|name" -> { done, skipped, total, updatedAt }
    changesSummary: null,
    monthChangesCache: {},
    clickMode: "inspect",
    selectedCode: null,
    filterMk: "",
    filterOv: "",
    filterStatus: "",
    undoStack: [],
    sheetTemplate: null,
    statsView: "ov",
    statsStateFilter: "all",
    statsSort: "pct-desc",
    expandedMks: new Set()
  };

  // DOM references
  const el = {
    sidebar: document.getElementById("sidebar"),
    btnOpenSidebar: document.getElementById("btn-open-sidebar"),
    btnCloseSidebar: document.getElementById("btn-close-sidebar"),
    loading: document.getElementById("loading-overlay"),
    toast: document.getElementById("toast"),
    scopeLabel: document.getElementById("stats-scope-label"),
    statsPct: document.getElementById("stats-pct"),
    barYellow: document.getElementById("bar-yellow"),
    barGreen: document.getElementById("bar-green"),
    countYellow: document.getElementById("count-yellow"),
    countGreen: document.getElementById("count-green"),
    countDefault: document.getElementById("count-default"),
    ovDoneSummary: document.getElementById("ov-done-summary"),
    btnOpenStats: document.getElementById("btn-open-stats"),
    modeGroup: document.getElementById("mode-group"),
    modeHint: document.getElementById("mode-hint"),
    btnUndo: document.getElementById("btn-undo"),
    searchInput: document.getElementById("search-input"),
    searchResults: document.getElementById("search-results"),
    filterMk: document.getElementById("filter-maakond"),
    filterOv: document.getElementById("filter-omavalitsus"),
    filterStatus: document.getElementById("filter-status"),
    btnZoomFilter: document.getElementById("btn-zoom-filter"),
    btnClearFilter: document.getElementById("btn-clear-filter"),
    bulkBox: document.getElementById("bulk-box"),
    bulkLabel: document.getElementById("bulk-label"),
    selEmpty: document.getElementById("selected-empty"),
    selDetails: document.getElementById("selected-details"),
    selName: document.getElementById("sel-name"),
    selMeta: document.getElementById("sel-meta"),
    selStatus: document.getElementById("sel-status"),
    selProgress: document.getElementById("sel-progress"),
    selChangesSummary: document.getElementById("sel-changes-summary"),
    btnOpenWme: document.getElementById("btn-open-wme"),
    btnOpenWmeChanges: document.getElementById("btn-open-wme-changes"),
    btnShowChanges: document.getElementById("btn-show-changes"),
    selChangesList: document.getElementById("sel-changes-list"),
    syncBadge: document.getElementById("sync-badge"),
    btnSyncReload: document.getElementById("btn-sync-reload"),
    pinField: document.getElementById("pin-field"),
    editPin: document.getElementById("edit-pin"),
    rememberPin: document.getElementById("remember-pin"),
    btnExportXlsx: document.getElementById("btn-export-xlsx"),
    btnResetLocal: document.getElementById("btn-reset-local"),
    statsModal: document.getElementById("stats-modal"),
    btnCloseStats: document.getElementById("btn-close-stats"),
    kpiOvDone: document.getElementById("kpi-ov-done"),
    kpiOvPartial: document.getElementById("kpi-ov-partial"),
    kpiOvUnstarted: document.getElementById("kpi-ov-unstarted"),
    kpiAsulaDone: document.getElementById("kpi-asula-done"),
    kpiMkDone: document.getElementById("kpi-mk-done"),
    statsViewTabs: document.getElementById("stats-view-tabs"),
    statsStateFilter: document.getElementById("stats-state-filter"),
    statsSort: document.getElementById("stats-sort"),
    statsTbody: document.getElementById("stats-tbody")
  };

  let toastTimer = null;
  function showToast(msg, durationMs) {
    el.toast.textContent = msg;
    el.toast.classList.remove("hidden");
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(function () {
      el.toast.classList.add("hidden");
    }, durationMs || 2800);
  }

  function todayIso() {
    const d = new Date();
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, "0");
    const day = String(d.getDate()).padStart(2, "0");
    return y + "-" + m + "-" + day;
  }

  function formatEtDate(iso) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(iso || ""));
    return m ? m[3] + "." + m[2] + "." + m[1] : String(iso || "");
  }

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function asulaKey(unit) {
    return unit.mk + "|" + unit.ov + "|" + unit.name;
  }

  function getUnitProgress(unit) {
    const p = state.progress[asulaKey(unit)];
    if (!p || (!(p.done > 0) && !(p.skipped > 0))) return null;
    return p;
  }

  function formatProgress(prog) {
    const done = (Number(prog.done) || 0) + (Number(prog.skipped) || 0);
    const total = Number(prog.total) || 0;
    if (total > 0) {
      const pct = Math.min(100, (done / total) * 100).toFixed(1);
      return done + " / " + total + " (" + pct + "%)";
    }
    return String(done);
  }

  function getPendingChanges(unit) {
    const empty = { entries: [], months: [], added: 0, renamed: 0, deleted: 0, total: 0 };
    if (!state.changesSummary || !state.changesSummary.by_settlement) return empty;
    if (unit.status !== "yellow" || !unit.stale) return empty;
    const list = state.changesSummary.by_settlement[asulaKey(unit)];
    if (!Array.isArray(list) || list.length === 0) return empty;
    const entries = list.filter(function (e) {
      const stamp = e.published || e.date;
      return !unit.checkedDate || (stamp && stamp > unit.checkedDate);
    });
    if (entries.length === 0) return empty;
    let added = 0;
    let renamed = 0;
    let deleted = 0;
    const months = [];
    entries.forEach(function (e) {
      added += Number(e.added) || 0;
      renamed += Number(e.renamed) || 0;
      deleted += Number(e.deleted) || 0;
      if (e.month && !months.includes(e.month)) months.push(e.month);
    });
    return { entries, months, added, renamed, deleted, total: added + renamed + deleted };
  }

  function buildWmeUrl(unit, mode) {
    let lat = 58.65;
    let lon = 25.0;
    const layer = state.layers[unit.code];
    if (layer && layer.getBounds) {
      const b = layer.getBounds();
      if (b.isValid()) {
        const c = b.getCenter();
        lat = c.lat;
        lon = c.lng;
      }
    }
    const tag = encodeURIComponent(asulaKey(unit) + "|" + (mode || "full"));
    return (
      "https://www.waze.com/en-GB/editor/?env=row&lat=" +
      lat.toFixed(5) +
      "&lon=" +
      lon.toFixed(5) +
      "&zoomLevel=16#eea=" +
      tag
    );
  }

  function matchesFilter(unit) {
    if (state.filterMk && unit.mk !== state.filterMk) return false;
    if (state.filterOv && unit.ov !== state.filterOv) return false;
    if (state.filterStatus === "yellow-changed") {
      return unit.status === "yellow" && getPendingChanges(unit).total > 0;
    }
    if (state.filterStatus === "in-progress") {
      return unit.status !== "green" && Boolean(getUnitProgress(unit));
    }
    if (state.filterStatus && unit.status !== state.filterStatus) return false;
    return true;
  }

  function polygonStyle(unit) {
    const visible = matchesFilter(unit);
    const isSelected = state.selectedCode === unit.code;
    const hasProgress = unit.status !== "green" && Boolean(getUnitProgress(unit));

    let fillColor = "#94a3b8";
    let fillOpacity = 0.08;
    let color = "#64748b";
    let weight = 0.55;
    let opacity = 0.5;

    if (unit.status === "yellow") {
      fillColor = "#f5c542";
      fillOpacity = 0.66;
      color = "#a16207";
      weight = 0.75;
      opacity = 0.8;
    } else if (unit.status === "green") {
      fillColor = "#4caf50";
      fillOpacity = 0.7;
      color = "#1b5e20";
      weight = 0.75;
      opacity = 0.85;
    }

    if (hasProgress) {
      color = "#2563eb";
      weight = 1.6;
      opacity = 0.9;
      if (unit.status === "default") fillOpacity = 0.16;
    }

    if (!visible) {
      fillOpacity = 0.02;
      opacity = 0.1;
      weight = 0.35;
    }

    if (isSelected) {
      color = "#1d4ed8";
      weight = 2.6;
      opacity = 1;
      if (unit.status === "default") fillOpacity = 0.25;
    }

    return { fillColor, fillOpacity, color, weight, opacity };
  }

  function tooltipHtml(unit) {
    const dateLine = unit.checkedDate
      ? "<br/>Checked: <strong>" + escapeHtml(formatEtDate(unit.checkedDate)) + "</strong>"
      : "";
    const prog = unit.status !== "green" ? getUnitProgress(unit) : null;
    const progLine = prog
      ? "<br/>In progress: <strong>" + escapeHtml(formatProgress(prog)) + "</strong>"
      : "";
    const pend = unit.status === "yellow" ? getPendingChanges(unit) : { total: 0 };
    const changeLine = pend.total > 0
      ? "<br/>ADS changes: <strong>+" + pend.added + " / ~" + pend.renamed + " / -" + pend.deleted + "</strong>"
      : "";
    return (
      "<strong>" + escapeHtml(unit.name) + "</strong><br/>" +
      escapeHtml(unit.ov) + ", " + escapeHtml(unit.mk) + "<br/>" +
      "Status: <strong>" + escapeHtml(STATUS_LABELS[unit.status]) + "</strong>" +
      dateLine +
      progLine +
      changeLine
    );
  }

  function refreshUnitVisual(code) {
    const unit = state.units[code];
    const layer = state.layers[code];
    if (!unit || !layer) return;
    layer.setStyle(polygonStyle(unit));
    if (layer.getTooltip()) {
      layer.setTooltipContent(tooltipHtml(unit));
    }
    if (state.selectedCode === code && layer.bringToFront) {
      layer.bringToFront();
    }
  }

  function refreshAllVisuals() {
    for (const code in state.layers) {
      refreshUnitVisual(code);
    }
  }

  function computeAreaBreakdown() {
    const mkMap = new Map();
    const ovMap = new Map();
    let totalUnits = 0;
    let totalDone = 0;
    let scopeTotal = 0;
    let scopeYellow = 0;
    let scopeGreen = 0;
    let scopeDef = 0;

    for (const code in state.units) {
      const u = state.units[code];
      totalUnits += 1;
      if (u.status === "green") totalDone += 1;
      if ((!state.filterMk || u.mk === state.filterMk) && (!state.filterOv || u.ov === state.filterOv)) {
        scopeTotal += 1;
        if (u.status === "yellow") scopeYellow += 1;
        else if (u.status === "green") scopeGreen += 1;
        else scopeDef += 1;
      }
      if (!mkMap.has(u.mk)) {
        mkMap.set(u.mk, {
          name: u.mk,
          total: 0,
          yellow: 0,
          green: 0,
          def: 0,
          lastDate: "",
          ovs: []
        });
      }
      const mkRec = mkMap.get(u.mk);
      mkRec.total += 1;
      if (u.status === "yellow") mkRec.yellow += 1;
      else if (u.status === "green") mkRec.green += 1;
      else mkRec.def += 1;
      if (u.checkedDate && u.checkedDate > mkRec.lastDate) {
        mkRec.lastDate = u.checkedDate;
      }

      const ovKey = u.mk + "||" + u.ov;
      if (!ovMap.has(ovKey)) {
        ovMap.set(ovKey, {
          name: u.ov,
          mk: u.mk,
          total: 0,
          yellow: 0,
          green: 0,
          def: 0,
          lastDate: ""
        });
      }
      const ovRec = ovMap.get(ovKey);
      ovRec.total += 1;
      if (u.status === "yellow") ovRec.yellow += 1;
      else if (u.status === "green") ovRec.green += 1;
      else ovRec.def += 1;
      if (u.checkedDate && u.checkedDate > ovRec.lastDate) {
        ovRec.lastDate = u.checkedDate;
      }
    }

    const finalize = function (rec) {
      rec.done = rec.green;
      rec.pct = rec.total > 0 ? (rec.green / rec.total) * 100 : 0;
      rec.state =
        rec.green === rec.total
          ? "done"
          : (rec.green > 0 || rec.yellow > 0)
            ? "partial"
            : "unstarted";
      return rec;
    };

    const ovList = Array.from(ovMap.values()).map(finalize);
    ovList.forEach(function (ov) {
      mkMap.get(ov.mk).ovs.push(ov);
    });
    const mkList = Array.from(mkMap.values()).map(finalize);

    return {
      mkList,
      ovList,
      totalUnits,
      totalDone,
      scope: { total: scopeTotal, yellow: scopeYellow, green: scopeGreen, def: scopeDef }
    };
  }

  function updateStats() {
    const breakdown = computeAreaBreakdown();
    const { total, yellow, green, def } = breakdown.scope;
    const done = green;
    const pct = total > 0 ? ((done / total) * 100).toFixed(1) : "0.0";
    const yPct = total > 0 ? (yellow / total) * 100 : 0;
    const gPct = total > 0 ? (green / total) * 100 : 0;

    el.scopeLabel.textContent = state.filterOv
      ? state.filterOv
      : state.filterMk
        ? state.filterMk
        : "All Estonia";
    el.statsPct.textContent = pct + "% (" + done + "/" + total + ")";
    el.barYellow.style.width = yPct.toFixed(2) + "%";
    el.barGreen.style.width = gPct.toFixed(2) + "%";
    el.countYellow.textContent = String(yellow);
    el.countGreen.textContent = String(green);
    el.countDefault.textContent = String(def);

    const ovDone = breakdown.ovList.filter(function (o) { return o.state === "done"; }).length;
    el.ovDoneSummary.textContent =
      "Municipalities 100% done: " + ovDone + " / " + breakdown.ovList.length;

    if (!el.statsModal.classList.contains("hidden")) {
      renderStatsModal(breakdown);
    }
  }

  function sortAreaRows(rows) {
    const mode = state.statsSort;
    return rows.slice().sort(function (a, b) {
      if (mode === "pct-desc") {
        if (b.pct !== a.pct) return b.pct - a.pct;
        return a.name.localeCompare(b.name, "et");
      }
      if (mode === "date-desc") {
        if (b.lastDate !== a.lastDate) {
          return (b.lastDate || "").localeCompare(a.lastDate || "");
        }
        return b.pct - a.pct;
      }
      if (mode === "left-asc") {
        if (a.def !== b.def) return a.def - b.def;
        return b.pct - a.pct;
      }
      return a.name.localeCompare(b.name, "et");
    });
  }

  function buildStatsTr(rec, options) {
    const tr = document.createElement("tr");
    tr.className =
      "stats-row" +
      (rec.state === "done" ? " done-row" : "") +
      (options.isChild ? " child-row" : "");

    const tdArea = document.createElement("td");
    if (options.expandable) {
      const exp = document.createElement("button");
      exp.type = "button";
      exp.className = "expand-btn";
      exp.textContent = state.expandedMks.has(rec.name) ? "−" : "+";
      exp.setAttribute("aria-label", "Toggle municipalities in " + rec.name);
      exp.addEventListener("click", function (ev) {
        ev.stopPropagation();
        if (state.expandedMks.has(rec.name)) state.expandedMks.delete(rec.name);
        else state.expandedMks.add(rec.name);
        renderStatsModal();
      });
      tdArea.appendChild(exp);
    }

    const nameSpan = document.createElement("span");
    nameSpan.className = "area-main";
    nameSpan.textContent = rec.name;
    tdArea.appendChild(nameSpan);

    if (options.subText) {
      const sub = document.createElement("span");
      sub.className = "area-sub";
      sub.textContent = options.subText;
      tdArea.appendChild(sub);
    }

    const tdProg = document.createElement("td");
    const progWrap = document.createElement("div");
    progWrap.className = "mini-prog";
    const track = document.createElement("div");
    track.className = "mini-track";
    const yBar = document.createElement("div");
    yBar.className = "progress-fill yellow";
    yBar.style.width = ((rec.yellow / rec.total) * 100).toFixed(2) + "%";
    const gBar = document.createElement("div");
    gBar.className = "progress-fill green";
    gBar.style.width = ((rec.green / rec.total) * 100).toFixed(2) + "%";
    track.appendChild(gBar);
    track.appendChild(yBar);

    const pctSpan = document.createElement("span");
    pctSpan.className = "mini-pct";
    pctSpan.textContent = rec.pct.toFixed(1) + "%";
    progWrap.appendChild(track);
    progWrap.appendChild(pctSpan);
    tdProg.appendChild(progWrap);

    const mkNum = function (txt) {
      const td = document.createElement("td");
      td.className = "num";
      td.textContent = String(txt);
      return td;
    };

    tr.appendChild(tdArea);
    tr.appendChild(tdProg);
    tr.appendChild(mkNum(rec.done + " / " + rec.total));
    tr.appendChild(mkNum(rec.yellow));
    tr.appendChild(mkNum(rec.green));
    tr.appendChild(mkNum(rec.def));
    tr.appendChild(mkNum(rec.lastDate ? formatEtDate(rec.lastDate) : "—"));

    tr.addEventListener("click", function () {
      state.filterMk = options.targetMk || "";
      state.filterOv = options.targetOv || "";
      state.filterStatus = "";
      el.filterMk.value = state.filterMk;
      el.filterStatus.value = "";
      refreshOvDropdown();
      if (state.filterOv) {
        el.filterOv.value = state.filterOv;
      }
      updateBulkBox();
      refreshAllVisuals();
      closeStatsModal();
      updateStats();
      zoomToCurrentFilter();
    });

    return tr;
  }

  function renderStatsModal(precomputed) {
    const { mkList, ovList, totalUnits, totalDone } = precomputed || computeAreaBreakdown();
    const ovDone = ovList.filter(function (o) { return o.state === "done"; }).length;
    const ovPartial = ovList.filter(function (o) { return o.state === "partial"; }).length;
    const ovUnstarted = ovList.filter(function (o) { return o.state === "unstarted"; }).length;
    const mkDone = mkList.filter(function (m) { return m.state === "done"; }).length;

    el.kpiOvDone.textContent = ovDone + " / " + ovList.length;
    el.kpiOvPartial.textContent = ovPartial + " / " + ovList.length;
    el.kpiOvUnstarted.textContent = ovUnstarted + " / " + ovList.length;
    el.kpiAsulaDone.textContent =
      totalDone + " / " + totalUnits + " (" + (totalUnits > 0 ? ((totalDone / totalUnits) * 100).toFixed(1) : "0.0") + "%)";
    el.kpiMkDone.textContent = "Counties 100% done: " + mkDone + " / " + mkList.length;

    const matchState = function (rec) {
      return state.statsStateFilter === "all" || rec.state === state.statsStateFilter;
    };

    el.statsTbody.innerHTML = "";

    if (state.statsView === "ov") {
      const rows = sortAreaRows(ovList.filter(matchState));
      if (rows.length === 0) {
        const emptyTr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 7;
        td.className = "hint-text";
        td.textContent = "No municipalities match this filter.";
        emptyTr.appendChild(td);
        el.statsTbody.appendChild(emptyTr);
        return;
      }
      rows.forEach(function (ov) {
        el.statsTbody.appendChild(
          buildStatsTr(ov, {
            subText: ov.mk,
            targetMk: ov.mk,
            targetOv: ov.name
          })
        );
      });
    } else {
      const rows = sortAreaRows(mkList.filter(matchState));
      if (rows.length === 0) {
        const emptyTr = document.createElement("tr");
        const td = document.createElement("td");
        td.colSpan = 7;
        td.className = "hint-text";
        td.textContent = "No counties match this filter.";
        emptyTr.appendChild(td);
        el.statsTbody.appendChild(emptyTr);
        return;
      }
      rows.forEach(function (mk) {
        const ovComplete = mk.ovs.filter(function (o) { return o.state === "done"; }).length;
        el.statsTbody.appendChild(
          buildStatsTr(mk, {
            expandable: true,
            subText: ovComplete + " / " + mk.ovs.length + " municipalities 100% done",
            targetMk: mk.name,
            targetOv: ""
          })
        );
        if (state.expandedMks.has(mk.name)) {
          sortAreaRows(mk.ovs).forEach(function (ov) {
            el.statsTbody.appendChild(
              buildStatsTr(ov, {
                isChild: true,
                targetMk: mk.name,
                targetOv: ov.name
              })
            );
          });
        }
      });
    }
  }

  function openStatsModal() {
    el.statsModal.classList.remove("hidden");
    renderStatsModal();
  }

  function closeStatsModal() {
    el.statsModal.classList.add("hidden");
  }

  let changesReqSeq = 0;

  function updateSelectedCard() {
    changesReqSeq += 1;
    if (!state.selectedCode || !state.units[state.selectedCode]) {
      el.selEmpty.classList.remove("hidden");
      el.selDetails.classList.add("hidden");
      return;
    }
    const u = state.units[state.selectedCode];
    el.selEmpty.classList.add("hidden");
    el.selDetails.classList.remove("hidden");
    el.selName.textContent = u.name;
    el.selMeta.textContent = u.ov + " · " + u.mk;
    el.selStatus.textContent =
      "Status: " + STATUS_LABELS[u.status] +
      (u.checkedDate ? " · Checked: " + formatEtDate(u.checkedDate) : "");

    const prog = u.status !== "green" ? getUnitProgress(u) : null;
    if (prog) {
      el.selProgress.textContent = "In progress: " + formatProgress(prog);
      el.selProgress.classList.remove("hidden");
    } else {
      el.selProgress.classList.add("hidden");
      el.selProgress.textContent = "";
    }

    el.btnOpenWme.href = buildWmeUrl(u, "full");
    const pend = getPendingChanges(u);
    if (pend.total > 0) {
      const parts = [];
      if (pend.added) parts.push("+" + pend.added + " added");
      if (pend.renamed) parts.push(pend.renamed + " renamed");
      if (pend.deleted) parts.push("-" + pend.deleted + " deleted");
      el.selChangesSummary.textContent =
        "ADS changes" + (u.checkedDate ? " since " + formatEtDate(u.checkedDate) : "") + ": " + parts.join(", ");
      el.selChangesSummary.classList.remove("hidden");
      el.btnOpenWmeChanges.href = buildWmeUrl(u, "changes");
      el.btnOpenWmeChanges.textContent = "Open Changes in WME (+" + pend.total + ")";
      el.btnOpenWmeChanges.classList.remove("hidden");
      el.btnShowChanges.textContent = "Show Changes";
      el.btnShowChanges.classList.remove("hidden");
    } else {
      el.selChangesSummary.classList.add("hidden");
      el.selChangesSummary.textContent = "";
      el.btnOpenWmeChanges.classList.add("hidden");
      el.btnShowChanges.classList.add("hidden");
    }
    el.selChangesList.classList.add("hidden");
    el.selChangesList.innerHTML = "";
  }

  async function showSelectedChanges() {
    if (!state.selectedCode || !state.units[state.selectedCode] || !ADDRESSES_DATA_URL) return;
    const u = state.units[state.selectedCode];
    const pend = getPendingChanges(u);
    if (pend.months.length === 0) return;

    if (!el.selChangesList.classList.contains("hidden")) {
      changesReqSeq += 1;
      el.selChangesList.classList.add("hidden");
      el.btnShowChanges.textContent = "Show Changes";
      return;
    }

    const mySeq = ++changesReqSeq;
    el.btnShowChanges.textContent = "Hide Changes";
    el.selChangesList.innerHTML = "";
    const loadingRow = document.createElement("div");
    loadingRow.className = "hint-text";
    loadingRow.textContent = "Load changes...";
    el.selChangesList.appendChild(loadingRow);
    el.selChangesList.classList.remove("hidden");

    const key = asulaKey(u);
    const items = [];
    try {
      const monthDatas = await Promise.all(
        pend.months.map(async function (month) {
          if (!state.monthChangesCache[month]) {
            const res = await fetch(ADDRESSES_DATA_URL + "changes/" + month + ".json", { cache: "no-cache" });
            if (!res.ok) throw new Error("HTTP " + res.status);
            state.monthChangesCache[month] = await res.json();
          }
          return state.monthChangesCache[month];
        })
      );
      if (mySeq !== changesReqSeq || state.selectedCode !== u.code) return;

      monthDatas.forEach(function (data) {
        const matchRec = function (r) {
          return r && (r.county + "|" + r.municipality + "|" + r.settlement) === key;
        };
        (data.added || []).forEach(function (r) {
          if (matchRec(r)) items.push({ icon: "🆕", text: r.short || r.full, lat: r.lat, lon: r.lon });
        });
        (data.renamed || []).forEach(function (g) {
          const all = (g.new || []).concat(g.old || []);
          if (!all.some(matchRec)) return;
          const oldTxt = (g.old || []).map(function (r) { return r.short || r.full; }).join(", ");
          const newTxt = (g.new || []).map(function (r) { return r.short || r.full; }).join(", ");
          const pt = (g.new && g.new[0]) || (g.old && g.old[0]) || {};
          items.push({ icon: "✏️", text: oldTxt + " ➔ " + newTxt, lat: pt.lat, lon: pt.lon });
        });
        (data.deleted || []).forEach(function (r) {
          if (matchRec(r)) items.push({ icon: "🗑️", text: r.short || r.full, lat: r.lat, lon: r.lon });
        });
      });

      el.selChangesList.innerHTML = "";
      if (items.length === 0) {
        const emptyRow = document.createElement("div");
        emptyRow.className = "hint-text";
        emptyRow.textContent = "No change details found.";
        el.selChangesList.appendChild(emptyRow);
        return;
      }
      items.forEach(function (it) {
        const row = document.createElement("div");
        row.className = "change-row";
        const lbl = document.createElement("span");
        lbl.textContent = it.icon + " " + it.text;
        row.appendChild(lbl);
        if (it.lat != null && it.lon != null) {
          const link = document.createElement("a");
          link.className = "change-link";
          link.target = "_blank";
          link.rel = "noopener";
          link.href =
            "https://www.waze.com/en-GB/editor/?env=row&zoomLevel=19&lat=" +
            Number(it.lat).toFixed(5) +
            "&lon=" +
            Number(it.lon).toFixed(5);
          link.textContent = "WME";
          row.appendChild(link);
        }
        el.selChangesList.appendChild(row);
      });
    } catch (_err) {
      if (mySeq !== changesReqSeq || state.selectedCode !== u.code) return;
      el.selChangesList.innerHTML = "";
      const errRow = document.createElement("div");
      errRow.className = "hint-text";
      errRow.textContent = "Could not load change details.";
      el.selChangesList.appendChild(errRow);
    }
  }

  function clearSelection() {
    const prev = state.selectedCode;
    if (!prev) return;
    state.selectedCode = null;
    refreshUnitVisual(prev);
    updateSelectedCard();
  }

  function selectUnit(code, zoomTo) {
    const prev = state.selectedCode;
    state.selectedCode = code;
    if (prev && prev !== code) refreshUnitVisual(prev);
    refreshUnitVisual(code);
    updateSelectedCard();

    if (zoomTo && state.layers[code]) {
      const bounds = state.layers[code].getBounds();
      if (bounds.isValid()) {
        map.fitBounds(bounds, { maxZoom: 13, padding: [40, 40] });
      }
    }
  }

  function saveLocalOverrides() {
    if (APPS_SCRIPT_URL) return;
    const overrides = {};
    for (const code in state.units) {
      const u = state.units[code];
      if (u.status !== u.initialStatus || u.checkedDate !== u.initialDate) {
        overrides[code] = { s: u.status, d: u.checkedDate };
      }
    }
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(overrides));
    } catch (_err) {
      // Ignore storage quota errors.
    }
  }

  function loadLocalOverrides() {
    if (APPS_SCRIPT_URL) return;
    try {
      const raw = localStorage.getItem(STORAGE_KEY) || localStorage.getItem(LEGACY_STORAGE_KEY);
      if (!raw) return;
      const overrides = JSON.parse(raw);
      for (const code in overrides) {
        const entry = overrides[code];
        if (!state.units[code]) continue;
        if (typeof entry === "string" && STATUS_NAMES.includes(entry)) {
          state.units[code].status = entry;
        } else if (entry && typeof entry === "object") {
          if (STATUS_NAMES.includes(entry.s)) state.units[code].status = entry.s;
          if (typeof entry.d === "string") state.units[code].checkedDate = entry.d;
        }
      }
    } catch (_err) {
      // Ignore invalid local data.
    }
  }

  function nextCycleStatus(cur) {
    if (cur === "default") return "green";
    if (cur === "green") return "yellow";
    return "default";
  }

  let sheetOpChain = Promise.resolve();

  function enqueueSheetOp(fn) {
    const run = sheetOpChain.then(fn, fn);
    sheetOpChain = run.catch(function () {});
    return run;
  }

  async function pushUpdatesToSheet(changes) {
    if (!APPS_SCRIPT_URL) return { ok: true };
    const sheetChanges = changes.filter(function (c) {
      return Boolean(state.units[c.code].cell);
    });
    if (sheetChanges.length === 0) return { ok: true };

    const payload =
      sheetChanges.length === 1
        ? {
            action: "set",
            cell: state.units[sheetChanges[0].code].cell,
            status: sheetChanges[0].nextStatus,
            date: sheetChanges[0].nextDate,
            stale: sheetChanges[0].nextStale ? true : undefined,
            asula: sheetChanges[0].nextStatus === "green" ? asulaKey(state.units[sheetChanges[0].code]) : undefined,
            pin: el.editPin.value
          }
        : {
            action: "batch",
            updates: sheetChanges.map(function (c) {
              const item = {
                cell: state.units[c.code].cell,
                status: c.nextStatus,
                date: c.nextDate
              };
              if (c.nextStale) item.stale = true;
              if (c.nextStatus === "green") item.asula = asulaKey(state.units[c.code]);
              return item;
            }),
            pin: el.editPin.value
          };

    try {
      // Use text/plain so the browser sends a simple CORS request with no OPTIONS preflight.
      const res = await fetch(APPS_SCRIPT_URL, {
        method: "POST",
        headers: { "Content-Type": "text/plain;charset=utf-8" },
        body: JSON.stringify(payload)
      });
      const data = await res.json();
      if (!data || !data.ok) {
        return { ok: false, error: (data && data.error) || "Write failed" };
      }
      return { ok: true, editor: data.editor || "" };
    } catch (_err) {
      return { ok: false, error: "Network error" };
    }
  }

  function applyChanges(changes, recordUndo) {
    return enqueueSheetOp(async function () {
      const today = todayIso();
      const effective = [];

      changes.forEach(function (c) {
        const u = state.units[c.code];
        if (!u) return;
        const nextStatus = c.nextStatus !== undefined ? c.nextStatus : u.status;
        let nextDate;
        if (c.nextDate !== undefined) {
          nextDate = c.nextDate;
        } else if (nextStatus === "default") {
          nextDate = "";
        } else if (nextStatus !== u.status) {
          nextDate = today;
        } else {
          nextDate = u.checkedDate;
        }

        const nextStale =
          c.nextStale !== undefined
            ? Boolean(c.nextStale && nextStatus === "yellow")
            : (nextStatus === "yellow" && nextStatus === u.status ? Boolean(u.stale) : false);

        if (u.status !== nextStatus || u.checkedDate !== nextDate || Boolean(u.stale) !== nextStale) {
          effective.push({
            code: c.code,
            prevStatus: u.status,
            nextStatus: nextStatus,
            prevDate: u.checkedDate,
            nextDate: nextDate,
            prevStale: Boolean(u.stale),
            nextStale: nextStale
          });
        }
      });

      if (effective.length === 0) return true;

      effective.forEach(function (c) {
        state.units[c.code].status = c.nextStatus;
        state.units[c.code].checkedDate = c.nextDate;
        state.units[c.code].stale = c.nextStale;
        refreshUnitVisual(c.code);
      });
      updateStats();
      updateSelectedCard();

      if (APPS_SCRIPT_URL) {
        const result = await pushUpdatesToSheet(effective);
        if (!result.ok) {
          effective.forEach(function (c) {
            state.units[c.code].status = c.prevStatus;
            state.units[c.code].checkedDate = c.prevDate;
            state.units[c.code].stale = c.prevStale;
            refreshUnitVisual(c.code);
          });
          updateStats();
          updateSelectedCard();
          showToast("Sync error: " + result.error, 4000);
          if (result.error === "Invalid PIN") {
            el.pinField.classList.remove("hidden");
            el.editPin.focus();
          }
          return false;
        }
        effective.forEach(function (c) {
          if (c.nextStatus === "green") {
            delete state.progress[asulaKey(state.units[c.code])];
            refreshUnitVisual(c.code);
          }
        });
        updateSelectedCard();
        const byWho = result.editor && result.editor !== "Anonymous" ? " as " + result.editor : "";
        showToast("Saved" + byWho + " (" + effective.length + ").", 1800);
      } else {
        saveLocalOverrides();
      }

      if (recordUndo) {
        state.undoStack.push(effective);
        if (state.undoStack.length > 50) state.undoStack.shift();
        el.btnUndo.disabled = false;
      }
      return true;
    });
  }

  function syncFromSheet() {
    if (!APPS_SCRIPT_URL) return Promise.resolve();
    return enqueueSheetOp(async function () {
      el.syncBadge.textContent = "Sync...";
      el.syncBadge.className = "badge local";
      try {
        const res = await fetch(APPS_SCRIPT_URL, { method: "GET" });
        const data = await res.json();
        if (!data || !data.ok || !data.cells) {
          throw new Error((data && data.error) || "Read failed");
        }
        const dates = data.dates || {};
        const staleMap = (data.stale && typeof data.stale === "object") ? data.stale : {};
        state.progress = (data.progress && typeof data.progress === "object") ? data.progress : {};
        for (const code in state.units) {
          const u = state.units[code];
          if (u.cell) {
            u.status = data.cells[u.cell] || "default";
            u.checkedDate = dates[u.cell] || "";
            u.stale = u.status === "yellow" && Boolean(staleMap[u.cell]);
          }
        }
        if (data.hasPin) {
          el.pinField.classList.remove("hidden");
        }
        el.syncBadge.textContent = "Live Google Sheet";
        el.syncBadge.className = "badge live";
        showToast("Loaded live statuses and dates from Google Sheet.");
      } catch (_err) {
        el.syncBadge.textContent = "Sync Error";
        el.syncBadge.className = "badge error";
        showToast("Could not load live Google Sheet.", 4000);
      }
    });
  }

  async function loadChangesSummary() {
    if (!ADDRESSES_DATA_URL) return;
    try {
      const res = await fetch(ADDRESSES_DATA_URL + "changes-summary.json", { cache: "no-cache" });
      if (!res.ok) return;
      const data = await res.json();
      if (data && typeof data === "object" && data.by_settlement) {
        state.changesSummary = data;
      }
    } catch (_err) {
      // Optional data source; ignore network or 404 errors.
    }
  }

  async function reloadLiveData() {
    if (APPS_SCRIPT_URL) {
      await Promise.allSettled([syncFromSheet(), loadChangesSummary()]);
    } else {
      await loadChangesSummary();
    }
    refreshAllVisuals();
    updateStats();
    updateSelectedCard();
  }

  function populateFilters() {
    const mkSet = new Set();
    for (const code in state.units) {
      mkSet.add(state.units[code].mk);
    }
    Array.from(mkSet)
      .sort(function (a, b) { return a.localeCompare(b, "et"); })
      .forEach(function (mk) {
        const opt = document.createElement("option");
        opt.value = mk;
        opt.textContent = mk;
        el.filterMk.appendChild(opt);
      });
    refreshOvDropdown();
  }

  function refreshOvDropdown() {
    const prevOv = state.filterOv;
    const ovSet = new Set();
    for (const code in state.units) {
      const u = state.units[code];
      if (!state.filterMk || u.mk === state.filterMk) {
        ovSet.add(u.ov);
      }
    }
    el.filterOv.innerHTML = "";
    const allOpt = document.createElement("option");
    allOpt.value = "";
    allOpt.textContent = "All municipalities (" + ovSet.size + ")";
    el.filterOv.appendChild(allOpt);

    Array.from(ovSet)
      .sort(function (a, b) { return a.localeCompare(b, "et"); })
      .forEach(function (ov) {
        const opt = document.createElement("option");
        opt.value = ov;
        opt.textContent = ov;
        el.filterOv.appendChild(opt);
      });

    if (ovSet.has(prevOv)) {
      el.filterOv.value = prevOv;
    } else {
      state.filterOv = "";
      el.filterOv.value = "";
    }
    updateBulkBox();
  }

  function updateBulkBox() {
    if (!state.filterOv) {
      el.bulkBox.classList.add("hidden");
      return;
    }
    let count = 0;
    for (const code in state.units) {
      const u = state.units[code];
      if (u.ov === state.filterOv && (!state.filterMk || u.mk === state.filterMk)) {
        count += 1;
      }
    }
    el.bulkLabel.textContent = "Bulk update: " + state.filterOv + " (" + count + " asulad)";
    el.bulkBox.classList.remove("hidden");
  }

  function zoomToCurrentFilter() {
    const group = [];
    for (const code in state.units) {
      if (matchesFilter(state.units[code]) && state.layers[code]) {
        group.push(state.layers[code]);
      }
    }
    if (group.length === 0) {
      showToast("No matching asulad to zoom to.");
      return;
    }
    const fg = L.featureGroup(group);
    const bounds = fg.getBounds();
    if (bounds.isValid()) {
      map.fitBounds(bounds, { padding: [24, 24], maxZoom: 13 });
    }
  }

  function renderSearchResults(query) {
    const q = query.trim().toLowerCase();
    if (q.length < 2) {
      el.searchResults.classList.add("hidden");
      el.searchResults.innerHTML = "";
      return;
    }
    const hits = [];
    for (const code in state.units) {
      const u = state.units[code];
      if (
        u.name.toLowerCase().includes(q) ||
        u.code.includes(q) ||
        u.ov.toLowerCase().includes(q)
      ) {
        hits.push(u);
      }
    }
    hits.sort(function (a, b) {
      const aStarts = a.name.toLowerCase().startsWith(q) ? 0 : 1;
      const bStarts = b.name.toLowerCase().startsWith(q) ? 0 : 1;
      if (aStarts !== bStarts) return aStarts - bStarts;
      return a.name.localeCompare(b.name, "et");
    });

    el.searchResults.innerHTML = "";
    if (hits.length === 0) {
      const empty = document.createElement("div");
      empty.className = "search-item";
      empty.textContent = "No match found.";
      el.searchResults.appendChild(empty);
      el.searchResults.classList.remove("hidden");
      return;
    }

    hits.slice(0, 30).forEach(function (u) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "search-item";

      const left = document.createElement("span");
      const title = document.createElement("strong");
      title.textContent = u.name;
      const sub = document.createElement("span");
      sub.className = "search-sub";
      sub.textContent = u.ov + ", " + u.mk + (u.checkedDate ? " · " + formatEtDate(u.checkedDate) : "");
      left.appendChild(title);
      left.appendChild(sub);

      const dot = document.createElement("span");
      dot.className = "dot " + u.status;

      btn.appendChild(left);
      btn.appendChild(dot);
      btn.addEventListener("click", function () {
        selectUnit(u.code, true);
        el.searchResults.classList.add("hidden");
        el.sidebar.classList.remove("open");
      });
      el.searchResults.appendChild(btn);
    });
    el.searchResults.classList.remove("hidden");
  }

  async function exportXlsx() {
    if (!window.ExcelJS) {
      showToast("ExcelJS did not load.", 3500);
      return;
    }
    try {
      if (!state.sheetTemplate) {
        const res = await fetch("data/sheet_template.json");
        if (!res.ok) throw new Error("HTTP " + res.status);
        state.sheetTemplate = await res.json();
      }
    } catch (_err) {
      showToast("Could not load workbook template.", 3500);
      return;
    }

    const wb = new ExcelJS.Workbook();
    const ws = wb.addWorksheet("Leht1");
    ws.views = [{ state: "frozen", ySplit: 1 }];

    const fillYellow = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFFFE599" }
    };
    const fillGreen = {
      type: "pattern",
      pattern: "solid",
      fgColor: { argb: "FFB6D7A8" }
    };
    const fontRegular = { name: "Calibri", size: 11, bold: false, color: { argb: "FF000000" } };
    const fontBold = { name: "Calibri", size: 11, bold: true, color: { argb: "FF000000" } };

    state.sheetTemplate.columns.forEach(function (col, idx) {
      const colNum = idx + 1;
      let maxLen = col.maakond.length;

      const hdr = ws.getCell(1, colNum);
      hdr.value = col.maakond;
      hdr.font = fontBold;

      col.rows.forEach(function (item) {
        const rowNum = item[0];
        const text = item[1];
        const isBold = item[2] === 1;
        const defaultCode = item[3];
        const addr = col.letter + rowNum;

        const cell = ws.getCell(rowNum, colNum);
        cell.value = text;
        cell.font = isBold ? fontBold : fontRegular;
        if (text.length > maxLen) maxLen = text.length;

        const ehakCode = state.cellToCode[addr];
        const unit = ehakCode ? state.units[ehakCode] : null;
        const status = unit ? unit.status : STATUS_NAMES[defaultCode];
        const noteDate = unit ? unit.checkedDate : (item[4] || "");
        if (status === "yellow") {
          cell.fill = fillYellow;
        } else if (status === "green") {
          cell.fill = fillGreen;
        }
        const noteParts = [];
        if (noteDate) noteParts.push("Checked: " + noteDate);
        if (status === "yellow" && unit && unit.stale) noteParts.push("ADS update");
        if (noteParts.length > 0) {
          cell.note = noteParts.join("\n");
        }
      });

      ws.getColumn(colNum).width = Math.max(maxLen + 4, 18);
    });

    const buffer = await wb.xlsx.writeBuffer();
    const blob = new Blob([buffer], {
      type: "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet"
    });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = "waze_kinnistud_kulades_updated.xlsx";
    document.body.appendChild(a);
    a.click();
    a.remove();
    URL.revokeObjectURL(url);
    showToast("Exported waze_kinnistud_kulades_updated.xlsx.");
  }

  // Initialize Leaflet map with Canvas renderer for smooth 4,715-polygon display.
  const map = L.map("map", {
    center: [58.65, 25.0],
    zoom: 8,
    minZoom: 7,
    maxZoom: 16,
    preferCanvas: true
  });

  map.createPane("countyPane");
  map.getPane("countyPane").style.zIndex = 450;
  map.getPane("countyPane").style.pointerEvents = "none";

  const maaametHallkaart = L.tileLayer(
    "https://tiles.maaamet.ee/tm/tms/1.0.0/hallkaart@GMC/{z}/{x}/{y}.png",
    {
      tms: true,
      attribution: "&copy; Maa- ja Ruumiamet",
      maxZoom: 18
    }
  );
  const maaametKaart = L.tileLayer(
    "https://tiles.maaamet.ee/tm/tms/1.0.0/kaart@GMC/{z}/{x}/{y}.png",
    {
      tms: true,
      attribution: "&copy; Maa- ja Ruumiamet",
      maxZoom: 18
    }
  );
  const maaametFoto = L.layerGroup([
    L.tileLayer("https://tiles.maaamet.ee/tm/tms/1.0.0/foto@GMC/{z}/{x}/{y}.jpg", {
      tms: true,
      attribution: "&copy; Maa- ja Ruumiamet",
      maxZoom: 18
    }),
    L.tileLayer("https://tiles.maaamet.ee/tm/tms/1.0.0/hybriid@GMC/{z}/{x}/{y}.png", {
      tms: true,
      maxZoom: 18
    })
  ]);
  const osmLayer = L.tileLayer("https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png", {
    attribution: "&copy; OpenStreetMap contributors",
    maxZoom: 19
  });
  const blankLayer = L.layerGroup([]);

  maaametHallkaart.addTo(map);
  const baseLayers = {
    "Maa- ja Ruumiamet Hallkaart": maaametHallkaart,
    "Maa- ja Ruumiamet Kaart": maaametKaart,
    "Maa- ja Ruumiamet Foto": maaametFoto,
    "OpenStreetMap": osmLayer,
    "Blank": blankLayer
  };
  const layerControl = L.control.layers(baseLayers, {}, { position: "topright" }).addTo(map);
  const canvasRenderer = L.canvas({ padding: 0.5 });

  // Bind UI controls
  el.btnOpenSidebar.addEventListener("click", function () {
    el.sidebar.classList.add("open");
  });
  el.btnCloseSidebar.addEventListener("click", function () {
    el.sidebar.classList.remove("open");
  });

  el.btnOpenStats.addEventListener("click", openStatsModal);
  el.btnCloseStats.addEventListener("click", closeStatsModal);
  el.statsModal.addEventListener("click", function (ev) {
    if (ev.target === el.statsModal) closeStatsModal();
  });
  document.addEventListener("keydown", function (ev) {
    if (ev.key === "Escape" && !el.statsModal.classList.contains("hidden")) {
      closeStatsModal();
    }
  });

  el.statsViewTabs.addEventListener("click", function (ev) {
    const btn = ev.target.closest(".tab-btn");
    if (!btn) return;
    state.statsView = btn.dataset.statsView;
    el.statsViewTabs.querySelectorAll(".tab-btn").forEach(function (b) {
      b.classList.toggle("active", b === btn);
    });
    renderStatsModal();
  });

  el.statsStateFilter.addEventListener("change", function () {
    state.statsStateFilter = el.statsStateFilter.value;
    renderStatsModal();
  });

  el.statsSort.addEventListener("change", function () {
    state.statsSort = el.statsSort.value;
    renderStatsModal();
  });

  const modeHints = {
    cycle: "Click a polygon to cycle status.",
    green: "Click a polygon to mark it green.",
    yellow: "Click a polygon to mark it yellow.",
    default: "Click a polygon to clear its color.",
    inspect: "Click a polygon to inspect without edit."
  };

  el.modeGroup.addEventListener("click", function (ev) {
    const btn = ev.target.closest(".mode-btn");
    if (!btn) return;
    state.clickMode = btn.dataset.mode;
    el.modeGroup.querySelectorAll(".mode-btn").forEach(function (b) {
      b.classList.toggle("active", b === btn);
    });
    el.modeHint.textContent = modeHints[state.clickMode] || "";
  });

  el.btnUndo.addEventListener("click", async function () {
    const last = state.undoStack.pop();
    el.btnUndo.disabled = state.undoStack.length === 0;
    if (!last) return;
    const revert = last.map(function (c) {
      return { code: c.code, nextStatus: c.prevStatus, nextDate: c.prevDate, nextStale: c.prevStale };
    });
    const ok = await applyChanges(revert, false);
    if (!ok) {
      state.undoStack.push(last);
      el.btnUndo.disabled = false;
    }
  });

  function handleSearchInput() {
    const val = el.searchInput.value;
    renderSearchResults(val);
    if (!val.trim()) {
      clearSelection();
    }
  }

  el.searchInput.addEventListener("input", handleSearchInput);
  el.searchInput.addEventListener("search", handleSearchInput);

  el.filterMk.addEventListener("change", function () {
    state.filterMk = el.filterMk.value;
    refreshOvDropdown();
    refreshAllVisuals();
    updateStats();
  });

  el.filterOv.addEventListener("change", function () {
    state.filterOv = el.filterOv.value;
    updateBulkBox();
    refreshAllVisuals();
    updateStats();
  });

  el.filterStatus.addEventListener("change", function () {
    state.filterStatus = el.filterStatus.value;
    refreshAllVisuals();
    updateStats();
  });

  el.btnZoomFilter.addEventListener("click", zoomToCurrentFilter);
  el.btnClearFilter.addEventListener("click", function () {
    state.filterMk = "";
    state.filterOv = "";
    state.filterStatus = "";
    el.filterMk.value = "";
    el.filterStatus.value = "";
    refreshOvDropdown();
    refreshAllVisuals();
    updateStats();
    map.setView([58.65, 25.0], 8);
  });

  document.querySelectorAll("[data-bulk]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      if (!state.filterOv) return;
      const targetStatus = btn.dataset.bulk;
      const list = [];
      for (const code in state.units) {
        const u = state.units[code];
        if (u.ov === state.filterOv && (!state.filterMk || u.mk === state.filterMk)) {
          list.push({ code: code, nextStatus: targetStatus });
        }
      }
      const ok = window.confirm(
        "Set " + list.length + " asulad in " + state.filterOv + " to " + STATUS_LABELS[targetStatus] + "?"
      );
      if (!ok) return;
      await applyChanges(list, true);
    });
  });

  document.querySelectorAll("[data-sel-status]").forEach(function (btn) {
    btn.addEventListener("click", async function () {
      if (!state.selectedCode) return;
      await applyChanges([{ code: state.selectedCode, nextStatus: btn.dataset.selStatus }], true);
    });
  });

  el.btnShowChanges.addEventListener("click", showSelectedChanges);

  el.btnExportXlsx.addEventListener("click", exportXlsx);

  el.btnResetLocal.addEventListener("click", function () {
    if (!window.confirm("Reset all local edits back to the initial workbook snapshot?")) return;
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    state.undoStack = [];
    el.btnUndo.disabled = true;
    for (const code in state.units) {
      state.units[code].status = state.units[code].initialStatus;
      state.units[code].checkedDate = state.units[code].initialDate;
      state.units[code].stale = false;
    }
    refreshAllVisuals();
    updateStats();
    updateSelectedCard();
    showToast("Reset to initial snapshot.");
  });

  if (APPS_SCRIPT_URL) {
    el.btnSyncReload.classList.remove("hidden");
    el.btnResetLocal.classList.add("hidden");
    el.btnSyncReload.addEventListener("click", function () {
      state.monthChangesCache = {};
      void reloadLiveData();
    });

    const persistPin = function () {
      const val = el.editPin.value;
      try {
        sessionStorage.setItem(PIN_STORAGE_KEY, val);
        if (el.rememberPin.checked && val) {
          localStorage.setItem(PIN_LOCAL_KEY, val);
        } else {
          localStorage.removeItem(PIN_LOCAL_KEY);
        }
      } catch (_err) {
        // Ignore storage errors.
      }
    };

    try {
      const savedLocal = localStorage.getItem(PIN_LOCAL_KEY);
      if (savedLocal) {
        el.editPin.value = savedLocal;
        el.rememberPin.checked = true;
      } else {
        el.editPin.value = sessionStorage.getItem(PIN_STORAGE_KEY) || "";
      }
    } catch (_err) {
      // Ignore storage errors.
    }

    el.editPin.addEventListener("input", persistPin);
    el.rememberPin.addEventListener("change", function () {
      persistPin();
      if (el.rememberPin.checked && el.editPin.value) {
        showToast("PIN saved on this device.", 1800);
      } else if (!el.rememberPin.checked) {
        showToast("PIN removed from device storage.", 1800);
      }
    });
    el.pinField.addEventListener("submit", function (ev) {
      ev.preventDefault();
      persistPin();
      showToast(el.editPin.value ? "PIN ready." : "PIN cleared.", 1800);
    });
  }

  // Load initial state and TopoJSON map layers.
  async function boot() {
    try {
      const [stateRes, asulaRes, mkRes] = await Promise.all([
        fetch("data/initial_state.json"),
        fetch("data/asulad.topojson"),
        fetch("data/maakonnad.topojson")
      ]);
      const initData = await stateRes.json();
      const asulaTopo = await asulaRes.json();
      const mkTopo = await mkRes.json();

      for (const code in initData.units) {
        const arr = initData.units[code];
        const status = STATUS_NAMES[arr[5]] || "default";
        const initDate = typeof arr[6] === "string" ? arr[6] : "";
        state.units[code] = {
          code: code,
          name: arr[0],
          ov: arr[1],
          mk: arr[2],
          tyyp: arr[3],
          cell: arr[4],
          initialStatus: status,
          status: status,
          initialDate: initDate,
          checkedDate: initDate,
          stale: false
        };
        if (arr[4]) {
          state.cellToCode[arr[4]] = code;
        }
      }

      loadLocalOverrides();
      populateFilters();

      const asulaObjName = Object.keys(asulaTopo.objects)[0];
      const asulaGeo = topojson.feature(asulaTopo, asulaTopo.objects[asulaObjName]);

      const asulaLayer = L.geoJSON(asulaGeo, {
        renderer: canvasRenderer,
        style: function (feature) {
          const u = state.units[String(feature.id)];
          return u ? polygonStyle(u) : { fillOpacity: 0, weight: 0.5 };
        },
        onEachFeature: function (feature, layer) {
          const code = String(feature.id);
          const u = state.units[code];
          if (!u) return;
          state.layers[code] = layer;
          layer.bindTooltip(tooltipHtml(u), { sticky: true, direction: "top", opacity: 0.96 });
          layer.on("click", function () {
            selectUnit(code, false);
            if (state.clickMode === "inspect") return;
            const target =
              state.clickMode === "cycle" ? nextCycleStatus(u.status) : state.clickMode;
            applyChanges([{ code: code, nextStatus: target }], true);
          });
        }
      }).addTo(map);

      const mkObjName = Object.keys(mkTopo.objects)[0];
      const mkGeo = topojson.feature(mkTopo, mkTopo.objects[mkObjName]);
      const countyLayer = L.geoJSON(mkGeo, {
        pane: "countyPane",
        interactive: false,
        style: {
          fill: false,
          color: "#1e293b",
          weight: 1.4,
          opacity: 0.7
        }
      }).addTo(map);
      layerControl.addOverlay(countyLayer, "Maakond Borders");

      const bounds = asulaLayer.getBounds();
      if (bounds.isValid()) {
        map.fitBounds(bounds, { padding: [16, 16] });
      }

      updateStats();
      el.loading.classList.add("hidden");

      await reloadLiveData();
    } catch (err) {
      el.loading.querySelector(".loading-box").textContent =
        "Failed to load map data. Serve map/ over HTTP (not file://).";
      console.error(err);
    }
  }

  boot();
})();
