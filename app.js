/* Interactive Estonian EHAK map for Waze Kinnistud Külades. */

(function () {
  "use strict";

  const STORAGE_KEY = "waze_kinnistud_edits_v2";
  const LEGACY_STORAGE_KEY = "waze_kinnistud_edits_v1";
  const PIN_STORAGE_KEY = "waze_kinnistud_pin_v1";
  const STATUS_NAMES = ["default", "yellow", "green"];
  const STATUS_LABELS = {
    default: "Unmarked",
    yellow: "Yellow (Old)",
    green: "Green (New)"
  };
  const YELLOW_HEX_SET = new Set(["FFE599", "FFF2CC", "FFD966", "FFFF00"]);
  const GREEN_HEX_SET = new Set(["B6D7A8", "D9EAD3", "93C47D", "6AA84F"]);
  const ISO_DATE_RE = /(\d{4}-\d{2}-\d{2})/;

  const CONFIG = window.WAZE_MAP_CONFIG || {};
  const APPS_SCRIPT_URL = String(CONFIG.appsScriptUrl || "").trim();

  // Application state
  const state = {
    units: {},        // ehak_kood -> { code, name, ov, mk, tyyp, cell, initialStatus, status, initialDate, checkedDate }
    cellToCode: {},   // "A2" -> ehak_kood
    layers: {},       // ehak_kood -> L.GeoJSON sublayer
    clickMode: "cycle",
    selectedCode: null,
    filterMk: "",
    filterOv: "",
    filterStatus: "",
    undoStack: [],
    sheetTemplate: null,
    liveSynced: false,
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
    selCell: document.getElementById("sel-cell"),
    selDate: document.getElementById("sel-date"),
    btnSelDateToday: document.getElementById("btn-sel-date-today"),
    btnSelDateClear: document.getElementById("btn-sel-date-clear"),
    syncBadge: document.getElementById("sync-badge"),
    btnSyncReload: document.getElementById("btn-sync-reload"),
    pinField: document.getElementById("pin-field"),
    editPin: document.getElementById("edit-pin"),
    btnExportXlsx: document.getElementById("btn-export-xlsx"),
    btnImportXlsx: document.getElementById("btn-import-xlsx"),
    fileImportXlsx: document.getElementById("file-import-xlsx"),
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

  function escapeHtml(str) {
    return String(str)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;");
  }

  function matchesFilter(unit) {
    if (state.filterMk && unit.mk !== state.filterMk) return false;
    if (state.filterOv && unit.ov !== state.filterOv) return false;
    if (state.filterStatus === "done") {
      return unit.status === "yellow" || unit.status === "green";
    }
    if (state.filterStatus && unit.status !== state.filterStatus) return false;
    return true;
  }

  function polygonStyle(unit) {
    const visible = matchesFilter(unit);
    const isSelected = state.selectedCode === unit.code;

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
    const cellText = unit.cell ? "Cell " + unit.cell : "Not in Leht1";
    const dateLine = unit.checkedDate
      ? "<br/>Checked: <strong>" + escapeHtml(unit.checkedDate) + "</strong>"
      : "";
    return (
      "<strong>" + escapeHtml(unit.name) + "</strong><br/>" +
      escapeHtml(unit.ov) + ", " + escapeHtml(unit.mk) + "<br/>" +
      "EHAK " + escapeHtml(unit.code) + " · " + escapeHtml(cellText) + "<br/>" +
      "Status: <strong>" + escapeHtml(STATUS_LABELS[unit.status]) + "</strong>" +
      dateLine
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

    for (const code in state.units) {
      const u = state.units[code];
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
      rec.done = rec.yellow + rec.green;
      rec.pct = rec.total > 0 ? (rec.done / rec.total) * 100 : 0;
      rec.state =
        rec.done === rec.total ? "done" : rec.done > 0 ? "partial" : "unstarted";
      return rec;
    };

    const ovList = Array.from(ovMap.values()).map(finalize);
    ovList.forEach(function (ov) {
      mkMap.get(ov.mk).ovs.push(ov);
    });
    const mkList = Array.from(mkMap.values()).map(finalize);

    return { mkList, ovList };
  }

  function updateStats() {
    let total = 0;
    let yellow = 0;
    let green = 0;
    let def = 0;

    for (const code in state.units) {
      const u = state.units[code];
      if (state.filterMk && u.mk !== state.filterMk) continue;
      if (state.filterOv && u.ov !== state.filterOv) continue;
      total += 1;
      if (u.status === "yellow") yellow += 1;
      else if (u.status === "green") green += 1;
      else def += 1;
    }

    const done = yellow + green;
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

    const { ovList } = computeAreaBreakdown();
    const ovDone = ovList.filter(function (o) { return o.state === "done"; }).length;
    el.ovDoneSummary.textContent =
      "Municipalities 100% done: " + ovDone + " / " + ovList.length;

    if (!el.statsModal.classList.contains("hidden")) {
      renderStatsModal();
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
    track.appendChild(yBar);
    track.appendChild(gBar);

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
    tr.appendChild(mkNum(rec.lastDate || "—"));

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
      updateStats();
      closeStatsModal();
      zoomToCurrentFilter();
    });

    return tr;
  }

  function renderStatsModal() {
    const { mkList, ovList } = computeAreaBreakdown();
    const ovDone = ovList.filter(function (o) { return o.state === "done"; }).length;
    const ovPartial = ovList.filter(function (o) { return o.state === "partial"; }).length;
    const ovUnstarted = ovList.filter(function (o) { return o.state === "unstarted"; }).length;
    const mkDone = mkList.filter(function (m) { return m.state === "done"; }).length;

    let totalUnits = 0;
    let totalDone = 0;
    for (const code in state.units) {
      totalUnits += 1;
      if (state.units[code].status !== "default") totalDone += 1;
    }

    el.kpiOvDone.textContent = ovDone + " / " + ovList.length;
    el.kpiOvPartial.textContent = ovPartial + " / " + ovList.length;
    el.kpiOvUnstarted.textContent = ovUnstarted + " / " + ovList.length;
    el.kpiAsulaDone.textContent =
      totalDone + " / " + totalUnits + " (" + ((totalDone / totalUnits) * 100).toFixed(1) + "%)";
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

  function updateSelectedCard() {
    if (!state.selectedCode || !state.units[state.selectedCode]) {
      el.selEmpty.classList.remove("hidden");
      el.selDetails.classList.add("hidden");
      return;
    }
    const u = state.units[state.selectedCode];
    el.selEmpty.classList.add("hidden");
    el.selDetails.classList.remove("hidden");
    el.selName.textContent = u.name;
    el.selMeta.textContent = u.ov + " · " + u.mk + " · EHAK " + u.code;
    el.selCell.textContent =
      (u.cell ? "Sheet cell: " + u.cell : "Sheet cell: absent from Leht1") +
      " · Status: " + STATUS_LABELS[u.status];
    el.selDate.value = u.checkedDate || "";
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

  async function pushUpdatesToSheet(changes) {
    if (!APPS_SCRIPT_URL) return { ok: true };
    const sheetChanges = changes.filter(function (c) {
      return Boolean(state.units[c.code].cell);
    });
    const skippedCount = changes.length - sheetChanges.length;
    if (sheetChanges.length === 0) {
      showToast("Saved locally only: this asula has no cell in Leht1.", 3500);
      return { ok: true };
    }

    const payload =
      sheetChanges.length === 1
        ? {
            action: "set",
            cell: state.units[sheetChanges[0].code].cell,
            status: sheetChanges[0].nextStatus,
            date: sheetChanges[0].nextDate,
            pin: el.editPin.value
          }
        : {
            action: "batch",
            updates: sheetChanges.map(function (c) {
              return {
                cell: state.units[c.code].cell,
                status: c.nextStatus,
                date: c.nextDate
              };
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
      if (skippedCount > 0) {
        showToast("Synced " + sheetChanges.length + " cells (" + skippedCount + " absent from Leht1).");
      }
      return { ok: true };
    } catch (_err) {
      return { ok: false, error: "Network error" };
    }
  }

  async function applyChanges(changes, recordUndo) {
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

      if (u.status !== nextStatus || u.checkedDate !== nextDate) {
        effective.push({
          code: c.code,
          prevStatus: u.status,
          nextStatus: nextStatus,
          prevDate: u.checkedDate,
          nextDate: nextDate
        });
      }
    });

    if (effective.length === 0) return;

    effective.forEach(function (c) {
      state.units[c.code].status = c.nextStatus;
      state.units[c.code].checkedDate = c.nextDate;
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
          refreshUnitVisual(c.code);
        });
        updateStats();
        updateSelectedCard();
        showToast("Sync error: " + result.error, 4000);
        if (result.error === "Invalid PIN") {
          el.pinField.classList.remove("hidden");
          el.editPin.focus();
        }
        return;
      }
      showToast("Saved to Google Sheet (" + effective.length + ").", 1800);
    } else {
      saveLocalOverrides();
    }

    if (recordUndo) {
      state.undoStack.push(effective);
      if (state.undoStack.length > 50) state.undoStack.shift();
      el.btnUndo.disabled = false;
    }
  }

  async function syncFromSheet() {
    if (!APPS_SCRIPT_URL) return;
    el.syncBadge.textContent = "Sync...";
    el.syncBadge.className = "badge local";
    try {
      const res = await fetch(APPS_SCRIPT_URL, { method: "GET" });
      const data = await res.json();
      if (!data || !data.ok || !data.cells) {
        throw new Error((data && data.error) || "Read failed");
      }
      const dates = data.dates || {};
      for (const code in state.units) {
        const u = state.units[code];
        if (u.cell) {
          u.status = data.cells[u.cell] || "default";
          u.checkedDate = dates[u.cell] || "";
        }
      }
      if (data.hasPin) {
        el.pinField.classList.remove("hidden");
      }
      state.liveSynced = true;
      el.syncBadge.textContent = "Live Google Sheet";
      el.syncBadge.className = "badge live";
      refreshAllVisuals();
      updateStats();
      updateSelectedCard();
      showToast("Loaded live statuses and dates from Google Sheet.");
    } catch (_err) {
      el.syncBadge.textContent = "Sync Error";
      el.syncBadge.className = "badge error";
      showToast("Could not load live Google Sheet.", 4000);
    }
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
      sub.textContent = u.ov + ", " + u.mk + (u.checkedDate ? " · " + u.checkedDate : "");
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

  function extractNoteDate(cell) {
    const note = cell.note;
    if (!note) return "";
    let text = "";
    if (typeof note === "string") {
      text = note;
    } else if (Array.isArray(note.texts)) {
      text = note.texts.map(function (t) { return t.text || ""; }).join("");
    }
    const m = ISO_DATE_RE.exec(text);
    return m ? m[1] : "";
  }

  async function exportXlsx() {
    if (!window.ExcelJS) {
      showToast("ExcelJS did not load.", 3500);
      return;
    }
    if (!state.sheetTemplate) {
      const res = await fetch("data/sheet_template.json");
      state.sheetTemplate = await res.json();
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
        if (noteDate) {
          cell.note = "Checked: " + noteDate;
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

  function classifyExcelFill(cell) {
    const fill = cell.fill;
    if (!fill || fill.type !== "pattern" || fill.pattern !== "solid" || !fill.fgColor) {
      return "default";
    }
    const argb = String(fill.fgColor.argb || "").toUpperCase();
    const hex6 = argb.length === 8 ? argb.slice(2) : argb;
    if (YELLOW_HEX_SET.has(hex6)) return "yellow";
    if (GREEN_HEX_SET.has(hex6)) return "green";
    return "default";
  }

  async function importXlsx(file) {
    if (!window.ExcelJS) {
      showToast("ExcelJS did not load.", 3500);
      return;
    }
    try {
      const wb = new ExcelJS.Workbook();
      const buf = await file.arrayBuffer();
      await wb.xlsx.load(buf);
      const ws = wb.getWorksheet("Leht1") || wb.worksheets[0];
      if (!ws) {
        showToast("No worksheet found in file.", 3500);
        return;
      }

      const changes = [];
      let yCount = 0;
      let gCount = 0;
      let dateCount = 0;

      for (const addr in state.cellToCode) {
        const code = state.cellToCode[addr];
        const cell = ws.getCell(addr);
        const nextStatus = classifyExcelFill(cell);
        const nextDate = extractNoteDate(cell);
        if (nextStatus === "yellow") yCount += 1;
        if (nextStatus === "green") gCount += 1;
        if (nextDate) dateCount += 1;
        if (
          state.units[code].status !== nextStatus ||
          state.units[code].checkedDate !== nextDate
        ) {
          changes.push({ code: code, nextStatus: nextStatus, nextDate: nextDate });
        }
      }

      if (changes.length === 0) {
        showToast(
          "Imported file matches current map (" +
            yCount + " yellow, " + gCount + " green, " + dateCount + " dates)."
        );
        return;
      }
      await applyChanges(changes, true);
      showToast(
        "Imported " + file.name + " (" +
          yCount + " yellow, " + gCount + " green, " + dateCount + " dates)."
      );
    } catch (_err) {
      showToast("Could not read .xlsx file.", 4000);
    }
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
      return { code: c.code, nextStatus: c.prevStatus, nextDate: c.prevDate };
    });
    await applyChanges(revert, false);
  });

  el.searchInput.addEventListener("input", function () {
    renderSearchResults(el.searchInput.value);
  });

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

  el.selDate.addEventListener("change", async function () {
    if (!state.selectedCode) return;
    await applyChanges([{ code: state.selectedCode, nextDate: el.selDate.value || "" }], true);
  });

  el.btnSelDateToday.addEventListener("click", async function () {
    if (!state.selectedCode) return;
    await applyChanges([{ code: state.selectedCode, nextDate: todayIso() }], true);
  });

  el.btnSelDateClear.addEventListener("click", async function () {
    if (!state.selectedCode) return;
    await applyChanges([{ code: state.selectedCode, nextDate: "" }], true);
  });

  el.btnExportXlsx.addEventListener("click", exportXlsx);
  el.btnImportXlsx.addEventListener("click", function () {
    el.fileImportXlsx.click();
  });
  el.fileImportXlsx.addEventListener("change", function () {
    const file = el.fileImportXlsx.files && el.fileImportXlsx.files[0];
    el.fileImportXlsx.value = "";
    if (file) importXlsx(file);
  });

  el.btnResetLocal.addEventListener("click", function () {
    if (!window.confirm("Reset all local edits back to the initial workbook snapshot?")) return;
    localStorage.removeItem(STORAGE_KEY);
    localStorage.removeItem(LEGACY_STORAGE_KEY);
    state.undoStack = [];
    el.btnUndo.disabled = true;
    for (const code in state.units) {
      state.units[code].status = state.units[code].initialStatus;
      state.units[code].checkedDate = state.units[code].initialDate;
    }
    refreshAllVisuals();
    updateStats();
    updateSelectedCard();
    showToast("Reset to initial snapshot.");
  });

  if (APPS_SCRIPT_URL) {
    el.btnSyncReload.classList.remove("hidden");
    el.btnResetLocal.classList.add("hidden");
    el.btnSyncReload.addEventListener("click", syncFromSheet);
    try {
      el.editPin.value = sessionStorage.getItem(PIN_STORAGE_KEY) || "";
    } catch (_err) {
      // Ignore sessionStorage errors.
    }
    el.editPin.addEventListener("input", function () {
      try {
        sessionStorage.setItem(PIN_STORAGE_KEY, el.editPin.value);
      } catch (_err) {
        // Ignore sessionStorage errors.
      }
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
          checkedDate: initDate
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

      if (APPS_SCRIPT_URL) {
        await syncFromSheet();
      }
    } catch (err) {
      el.loading.querySelector(".loading-box").textContent =
        "Failed to load map data. Serve map/ over HTTP (not file://).";
      console.error(err);
    }
  }

  boot();
})();
