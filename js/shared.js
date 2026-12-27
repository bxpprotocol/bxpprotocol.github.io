// BXP Shared Module — production-grade core logic shared by breathe.html & exposure.html
// Frontend remains identical; only underlying code is consolidated.
// Built on BXP v2.0 spec (bxp-spec/sdk). Apache 2.0.

"use strict";

// ─── Config (page-specific values passed via init) ──────────────────────────
const CONFIG_DEFAULTS = {
  db: "breathe",
  store: "readings",
  intervalMs: 15 * 60 * 1000,
  whoPm25: 15,
  whoPm10: 45,
  whoNo2: 25,
};

const SOURCES = [
  { id: "open-meteo", name: "Open-Meteo", kind: "modelled + station blend", modelled: true },
  { id: "bxp-node",   name: "Local BXP node", kind: "measured (your own node)", modelled: false },
];

// ─── SHA-256 ────────────────────────────────────────────────────────────────
async function sha256hex(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

// ─── Stable JSON for hash computation (matches Python/TS SDK exactly) ───────
function stableSort(value) {
  if (value === null || typeof value !== "object") return value;
  if (Array.isArray(value)) return value.map(stableSort);
  const sorted = {};
  for (const key of Object.keys(value).sort()) sorted[key] = stableSort(value[key]);
  return sorted;
}
function stableStringify(obj) { return JSON.stringify(stableSort(obj)); }

// ─── Entry hash (proof-carrying ledger) ─────────────────────────────────────
async function entryHash(entry) {
  const check = { ...entry }; delete check.entryHash;
  return "sha256:" + await sha256hex(stableStringify(check));
}

// ─── Storage (IndexedDB) ────────────────────────────────────────────────────
const store = {
  db: null,
  config: null,
  open(cfg) {
    this.config = cfg;
    return new Promise((res, rej) => {
      const r = indexedDB.open(cfg.db, 1);
      r.onupgradeneeded = e => {
        const db = e.target.result;
        if (!db.objectStoreNames.contains(cfg.store)) {
          const s = db.createObjectStore(cfg.store, { keyPath: "id" });
          s.createIndex("ts", "ts");
        }
      };
      r.onsuccess = () => { this.db = r.result; res(); };
      r.onerror = () => rej(r.error);
    });
  },
  put(rec) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(this.config.store, "readwrite");
      t.objectStore(this.config.store).put(rec);
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  },
  recent(limit = 500) {
    return new Promise((res, rej) => {
      const out = [];
      const t = this.db.transaction(this.config.store, "readonly");
      const cur = t.objectStore(this.config.store).index("ts").openCursor(null, "prev");
      cur.onsuccess = e => {
        const c = e.target.result;
        if (c && out.length < limit) { out.push(c.value); c.continue(); }
        else res(out);
      };
      cur.onerror = () => rej(cur.error);
    });
  },
  async count() { return (await this.recent(100000)).length; },
  delete(id) {
    return new Promise((res, rej) => {
      const t = this.db.transaction(this.config.store, "readwrite");
      t.objectStore(this.config.store).delete(id);
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  },
  async clear() {
    return new Promise((res, rej) => {
      const t = this.db.transaction(this.config.store, "readwrite");
      t.objectStore(this.config.store).clear();
      t.oncomplete = res; t.onerror = () => rej(t.error);
    });
  },
};

// ─── Ledger file (.bxp.json, append-only, hash-chained) ─────────────────────
async function loadLedger(ledgerName) {
  try {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(ledgerName, { create: false });
    const file = await handle.getFile();
    const data = JSON.parse(await file.text());
    return Array.isArray(data) ? data : (data.entries || []);
  } catch { return []; }
}
async function saveLedger(ledgerName, entries) {
  try {
    const root = await navigator.storage.getDirectory();
    const handle = await root.getFileHandle(ledgerName, { create: true });
    const writable = await handle.createWritable();
    await writable.write(new Blob([JSON.stringify(entries, null, 2)], { type: "application/json" }));
    await writable.close();
  } catch {
    const blob = new Blob([JSON.stringify(entries, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url; a.download = ledgerName; a.click();
    URL.revokeObjectURL(url);
  }
}
async function appendLedgerEntry(ledgerName, entry) {
  const entries = await loadLedger(ledgerName);
  entry.previousHash = entries.length ? entries[entries.length - 1].entryHash : null;
  entry.entryHash = await entryHash(entry);
  entries.push(entry);
  await saveLedger(ledgerName, entries);
  return entry;
}
async function validateLedgerChain(ledgerName) {
  const entries = await loadLedger(ledgerName);
  if (!entries.length) return { valid: true, errors: [], firstBrokenIndex: null };
  for (let i = 0; i < entries.length; i++) {
    const e = entries[i];
    const expected = await entryHash({ ...e, entryHash: "" });
    if (e.entryHash !== expected) return { valid: false, errors: [`Entry ${i}: entryHash mismatch`], firstBrokenIndex: i };
    if (i === 0) {
      if (e.previousHash !== null) return { valid: false, errors: ["Entry 0: genesis must have previousHash: null"], firstBrokenIndex: 0 };
    } else {
      if (e.previousHash !== entries[i - 1].entryHash) return { valid: false, errors: [`Entry ${i}: previousHash mismatch`], firstBrokenIndex: i };
    }
  }
  return { valid: true, errors: [], firstBrokenIndex: null };
}

// ─── Location / Privacy ─────────────────────────────────────────────────────
const PRECISION = [
  { decimals: null, label: "location not stored" },
  { decimals: 1,    label: "city (~10 km)"  },
  { decimals: 2,    label: "area (~1 km)"   },
  { decimals: 6,    label: "exact"          },
];
function precIndex(storageKey) {
  const p = parseInt(localStorage.getItem(storageKey) ?? "2", 10);
  return Number.isInteger(p) && p >= 0 && p <= 3 ? p : 2;
}
function location_() {
  return new Promise(res => {
    if (!navigator.geolocation) return res(null);
    navigator.geolocation.getCurrentPosition(
      p => res({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy }),
      () => res(null),
      { enableHighAccuracy: false, timeout: 8000, maximumAge: 300000 }
    );
  });
}
function applyPrivacy(lat, lon, storageKey) {
  const idx = precIndex(storageKey);
  const { decimals, label } = PRECISION[idx];
  if (decimals === null) return { lat: null, lon: null, label };
  return { lat: +lat.toFixed(decimals), lon: +lon.toFixed(decimals), label };
}

// ─── Fetch air quality ──────────────────────────────────────────────────────
async function fetchOpenMeteo(lat, lon) {
  const url = "https://air-quality-api.open-meteo.com/v1/air-quality"
    + `?latitude=${lat}&longitude=${lon}`
    + "&current=pm10,pm2_5,carbon_monoxide,nitrogen_dioxide,sulphur_dioxide,ozone"
    + "&timezone=UTC";
  const res = await fetch(url);
  if (!res.ok) throw new Error("Open-Meteo HTTP " + res.status);
  const d = await res.json();
  const c = d.current || {};
  const out = [];
  const push = (param, value, unit) => {
    if (value == null || Number.isNaN(value)) return;
    out.push({ param, value, unit, source: "Open-Meteo", modelled: true, station: "regional model" });
  };
  push("pm25", c.pm2_5, "µg/m³");
  push("pm10", c.pm10, "µg/m³");
  push("no2",  c.nitrogen_dioxide, "µg/m³");
  push("o3",   c.ozone, "µg/m³");
  push("so2",  c.sulphur_dioxide, "µg/m³");
  push("co",   c.carbon_monoxide, "µg/m³");
  return out;
}
async function fetchBXPNode(lat, lon, nodeStorageKey) {
  const base = (localStorage.getItem(nodeStorageKey) || "").replace(/\/+$/, "") || "http://localhost:5000";
  const url = `${base}/bxp/v2/nearby?lat=${lat}&lon=${lon}&radiusKm=25&limit=5`;
  const res = await fetch(url, { headers: { Accept: "application/json" } });
  if (!res.ok) throw new Error("BXP node HTTP " + res.status);
  const d = await res.json();
  const list = d.readings || d.data || [];
  const out = [];
  for (const r of list) {
    for (const a of (r.agents || [])) {
      if (a.value == null) continue;
      const id = String(a.agentId || "").toLowerCase();
      const param = id === "pm2_5" ? "pm25" : id;
      out.push({
        param,
        value: a.value,
        unit: a.unit || "µg/m³",
        source: "Local BXP node",
        modelled: false,
        station: r.source || "bxp",
      });
    }
  }
  return out;
}
async function fetchAll(lat, lon, nodeStorageKey) {
  const results = await Promise.allSettled([fetchOpenMeteo(lat, lon), fetchBXPNode(lat, lon, nodeStorageKey)]);
  const vals = [], errors = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      vals.push(...r.value);
      if (!r.value.length) errors.push(SOURCES[i].name + " (no data)");
    } else {
      errors.push(SOURCES[i].name);
    }
  });
  if (!vals.length) return { vals, errors: errors.length ? errors : ["no source returned data"] };
  return { vals, errors };
}

// ─── Score / WHO band ───────────────────────────────────────────────────────
function score(pm25, whoPm25) {
  if (pm25 == null) return null;
  if (pm25 <= whoPm25) return { value: Math.round(pm25 / whoPm25 * 25), label: "Good", cls: "good" };
  if (pm25 <= 35) return { value: 25 + Math.round((pm25 - whoPm25) / 20 * 25), label: "Moderate", cls: "warn" };
  if (pm25 <= 55) return { value: 50 + Math.round((pm25 - 35) / 20 * 25), label: "Poor", cls: "warn" };
  return { value: Math.min(100, 75 + Math.round((pm25 - 55) / 45 * 25)), label: "Very poor", cls: "bad" };
}
function pm25Band(pm25, whoPm25) {
  if (pm25 == null) return { value: null, label: "—", cls: "" };
  if (pm25 <= whoPm25) return { value: Math.round(pm25 / whoPm25 * 25), label: "Good", cls: "good" };
  if (pm25 <= 35) return { value: 25 + Math.round((pm25 - whoPm25) / 20 * 25), label: "Moderate", cls: "warn" };
  if (pm25 <= 55) return { value: 50 + Math.round((pm25 - 35) / 20 * 25), label: "Poor", cls: "warn" };
  return { value: Math.min(100, 75 + Math.round((pm25 - 55) / 45 * 25)), label: "Very poor", cls: "bad" };
}

// ─── DOM helpers ────────────────────────────────────────────────────────────
const $ = id => document.getElementById(id);
window.$ = $; // backward-compat for inline HTML onclick handlers
const esc = s => String(s ?? "").replace(/[&<>"]/g, c => ({ "&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;" }[c]));
const ago = ts => {
  const m = Math.round((Date.now() - ts) / 60000);
  if (m < 1) return "just now";
  if (m < 60) return m + " min ago";
  const h = Math.round(m / 60);
  return h < 24 ? h + "h ago" : Math.round(h / 24) + "d ago";
};

// ─── Export / Import ────────────────────────────────────────────────────────
function exportBxp(store, filename) {
  store.recent(100000).then(all => {
    const payload = {
      bxpVersion: "2.0",
      fileType: "reading",
      source: "imported",
      exportedAt: new Date().toISOString(),
      readings: all,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    a.click();
    URL.revokeObjectURL(a.href);
  });
}
function importBxp(store, onImported) {
  const input = document.createElement("input");
  input.type = "file";
  input.accept = "application/json,.json";
  input.onchange = e => {
    const file = e.target.files[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = async () => {
      let n = 0;
      try {
        const parsed = JSON.parse(reader.result);
        const rows = Array.isArray(parsed) ? parsed : (parsed.readings || []);
        for (const r of rows) {
          if (!r || typeof r.ts !== "number") continue;
          await store.put({ id: r.id || `${r.ts}`, ts: r.ts, agents: r.agents || [], sources: r.sources || [] });
          n++;
        }
        onImported(n);
      } catch {
        alert("That file could not be read as a Breathe export.");
      }
    };
    reader.readAsText(file);
  };
  input.click();
}

// ─── Retention cleanup ──────────────────────────────────────────────────────
async function applyRetention(store, retentionKey, defaultDays = 30) {
  const days = parseInt(localStorage.getItem(retentionKey) || defaultDays, 10);
  if (days > 0) {
    const all = await store.recent();
    const cutoff = Date.now() - days * 86400000;
    const stale = all.filter(r => r.ts < cutoff);
    for (const r of stale) await store.delete(r.id);
  }
}

// Expose public API
window.BXPShared = {
  CONFIG_DEFAULTS, SOURCES, sha256hex, stableSort, stableStringify, entryHash,
  store, loadLedger, saveLedger, appendLedgerEntry, validateLedgerChain,
  PRECISION, precIndex, location_, applyPrivacy,
  fetchOpenMeteo, fetchBXPNode, fetchAll,
  score, pm25Band,
  $, esc, ago,
  exportBxp, importBxp, applyRetention,
};
