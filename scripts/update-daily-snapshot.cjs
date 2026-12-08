#!/usr/bin/env node
"use strict";
// Multi-Provider Zero-Key Daily Market Snapshot Engine & Atomic Static Injector
// Usage:
//   node refresh-market-snapshot.cjs --dry-run
//   node refresh-market-snapshot.cjs --live
//   node refresh-market-snapshot.cjs --write-html <path-to-index.html> [--json-out <path>] [--force]
//   node refresh-market-snapshot.cjs --write-local [--force]
// Notes:
//   - HTML dashboards stay 100% air-gapped (CSP default-src 'none').
//   - Runs at build/CI time (GitHub Actions weekday cron or local CLI) with zero API keys.
//   - Primary T+0 closes: Yahoo Finance v8 JSON (^GSPC, ^NDX, ^VIX, ^TNX, GC=F).
//   - Official credit & fallbacks: FRED public CSV (SP500, NASDAQ100, VIXCLS, DGS10, BAMLH0A0HYM2, BAMLC0A0CM) + Cboe VIX CSV.

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const DAILY_START_MARKER = "/* DAILY_SNAPSHOT_START */";
const DAILY_END_MARKER = "/* DAILY_SNAPSHOT_END */";

const SERIES_BOUNDS = {
  spxClose: { min: 1000, max: 25000, maxJumpPct: 25, decimals: 2 },
  ndxClose: { min: 3000, max: 80000, maxJumpPct: 25, decimals: 2 },
  vixClose: { min: 8, max: 120, maxJumpPct: 150, decimals: 2 },
  us10yYieldPct: { min: 0.5, max: 15, maxJumpAbs: 2.5, decimals: 2 },
  goldSpotUsd: { min: 1000, max: 15000, maxJumpPct: 25, decimals: 2 },
  hyOasBps: { min: 150, max: 1500, maxJumpAbs: 300, decimals: 0 },
  igOasBps: { min: 30, max: 600, maxJumpAbs: 150, decimals: 0 },
  cdxIgBps: { min: 20, max: 500, maxJumpAbs: 120, decimals: 0 },
};

const FRED_SERIES = [
  { key: "spxClose", id: "SP500", label: "S&P 500 Close", min: 1000, max: 25000, scale: 1 },
  { key: "ndxClose", id: "NASDAQ100", label: "Nasdaq-100 Close", min: 3000, max: 80000, scale: 1 },
  { key: "vixClose", id: "VIXCLS", label: "Cboe VIX Close", min: 8, max: 120, scale: 1 },
  { key: "us10yYieldPct", id: "DGS10", label: "US 10Y Treasury Yield (%)", min: 0.5, max: 15, scale: 1 },
  { key: "hyOasBps", id: "BAMLH0A0HYM2", label: "US High-Yield OAS (bps)", min: 150, max: 1500, scale: 100 },
  { key: "igOasBps", id: "BAMLC0A0CM", label: "US Investment-Grade OAS (bps)", min: 30, max: 600, scale: 100 },
];

const YAHOO_SERIES = [
  { key: "spxClose", symbol: "^GSPC", label: "S&P 500" },
  { key: "ndxClose", symbol: "^NDX", label: "Nasdaq-100" },
  { key: "vixClose", symbol: "^VIX", label: "Cboe VIX" },
  { key: "us10yYieldPct", symbol: "^TNX", label: "US 10Y Yield", normalizeTnx: true },
  { key: "goldSpotUsd", symbol: "GC=F", label: "Gold Futures" },
];

const DEFAULT_FALLBACK_SNAPSHOT = {
  id: "latest",
  asOfDate: "2026-11-27",
  label: "Latest Daily Close (2026-11-27 · SPX 7,297.49 · VIX 23.81 · 10Y 4.89%)",
  asOf: "2026-11-27 daily close (auto-refreshed, not live ticks)",
  isLiveFeed: false,
  spxClose: 7297.49,
  ndxClose: 26726.39,
  vixClose: 23.81,
  us10yYieldPct: 4.89,
  goldSpotUsd: 3653.45,
  hyOasBps: 375,
  igOasBps: 96,
  cdxIgBps: 54,
  cdxIgSource: "Proxy from FRED BAMLC0A0CM IG OAS",
  seriesDates: {},
};

function sanitizeSnapStr(raw, maxLen) {
  const limit = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.floor(Number(maxLen)) : 200;
  const cleaned = String(raw == null ? "" : raw)
    .replace(/[<>&\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
    .trim();
  return cleaned.length > limit ? cleaned.slice(0, limit) : cleaned;
}

function roundTo(val, digits) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const f = Math.pow(10, digits == null ? 2 : digits);
  return Math.round(n * f) / f;
}

function clampFinite(val, lo, hi, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(lo, Math.min(hi, n));
}

function isIsoDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.trim());
}

function parseFredCsvLatest(csvText) {
  const lines = String(csvText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 1; i--) {
    const parts = lines[i].split(",");
    if (parts.length < 2) continue;
    const dateStr = parts[0].trim();
    const rawVal = parts[1].trim();
    if (!isIsoDate(dateStr)) continue;
    if (!rawVal || rawVal === ".") continue;
    const num = Number(rawVal);
    if (Number.isFinite(num)) {
      return { date: dateStr, value: num };
    }
  }
  return null;
}

function parseCboeVixCsvLatest(csvText) {
  const lines = String(csvText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 1; i--) {
    const parts = lines[i].split(",");
    if (parts.length < 5) continue;
    const m = /^(\d{2})\/(\d{2})\/(\d{4})$/.exec(parts[0].trim());
    if (!m) continue;
    const iso = `${m[3]}-${m[1]}-${m[2]}`;
    const close = Number(parts[4].trim());
    if (Number.isFinite(close) && close > 0) {
      return { date: iso, value: close };
    }
  }
  return null;
}

function parseYahooChartJson(rawText, opts) {
  const data = JSON.parse(String(rawText || "{}"));
  const result = data && data.chart && Array.isArray(data.chart.result) && data.chart.result[0];
  if (!result || !result.meta) return null;
  const meta = result.meta;
  let price = Number(meta.regularMarketPrice);
  const closes =
    result.indicators &&
    Array.isArray(result.indicators.quote) &&
    result.indicators.quote[0] &&
    Array.isArray(result.indicators.quote[0].close)
      ? result.indicators.quote[0].close.filter((v) => Number.isFinite(Number(v)) && Number(v) > 0)
      : [];
  if (!Number.isFinite(price) || price <= 0) {
    price = closes.length ? Number(closes[closes.length - 1]) : NaN;
  }
  if (!Number.isFinite(price) || price <= 0) return null;
  if (opts && opts.normalizeTnx && price > 20 && price <= 150) {
    price = price / 10;
  }
  const tsSec = Number(meta.regularMarketTime || (Array.isArray(result.timestamp) ? result.timestamp[result.timestamp.length - 1] : 0));
  const dateStr =
    Number.isFinite(tsSec) && tsSec > 1000000000
      ? new Date(tsSec * 1000).toISOString().slice(0, 10)
      : new Date().toISOString().slice(0, 10);
  return { date: dateStr, value: price };
}

function buildSnapshotAndHash(observations) {
  const obs = observations || {};
  const dates = [];
  const snapshot = {
    source: "Multi-provider free public close (Yahoo Finance v8 + FRED CSV + Cboe CSV; zero API key)",
    isLiveFeed: false,
  };
  for (const s of FRED_SERIES) {
    const item = obs[s.key];
    if (item && Number.isFinite(Number(item.value))) {
      const scaled = Math.round(Number(item.value) * s.scale * 100) / 100;
      snapshot[s.key] = clampFinite(scaled, s.min, s.max, null);
      if (isIsoDate(item.date)) dates.push(item.date);
    }
  }
  if (obs.goldSpotUsd && Number.isFinite(Number(obs.goldSpotUsd.value))) {
    snapshot.goldSpotUsd = clampFinite(roundTo(obs.goldSpotUsd.value, 2), 1000, 15000, null);
    if (isIsoDate(obs.goldSpotUsd.date)) dates.push(obs.goldSpotUsd.date);
  }
  if (snapshot.igOasBps != null) {
    snapshot.cdxIgBps = clampFinite(Math.round(snapshot.igOasBps * 0.56), 20, 500, 54);
  }
  dates.sort();
  snapshot.asOfDate = dates.length ? dates[dates.length - 1] : null;
  const sp = new URLSearchParams();
  if (snapshot.spxClose != null) sp.set("spx", String(snapshot.spxClose));
  if (snapshot.vixClose != null) sp.set("vix", String(snapshot.vixClose));
  if (snapshot.cdxIgBps != null) sp.set("ig", String(Math.round(snapshot.cdxIgBps)));
  if (snapshot.hyOasBps != null) sp.set("hy", String(Math.round(snapshot.hyOasBps)));
  return {
    ok: Boolean(snapshot.spxClose || snapshot.vixClose || snapshot.hyOasBps),
    snapshot,
    hashFragment: "#" + sp.toString(),
    manualFieldsNeeded: ["Optional: override cdxIgBps if using exact Markit CDX.NA.IG 5Y quote (auto-proxied from FRED BAMLC0A0CM IG OAS)"],
  };
}

function validateAndMergeSnapshot(incomingObs, previousSnap, opts) {
  const prev = Object.assign({}, DEFAULT_FALLBACK_SNAPSHOT, previousSnap || {});
  const force = Boolean(opts && opts.force);
  const obs = incomingObs || {};
  const merged = Object.assign({}, prev, {
    id: "latest",
    isLiveFeed: false,
    seriesDates: Object.assign({}, prev.seriesDates || {}),
  });
  const accepted = [];
  const rejected = [];

  for (const key of ["spxClose", "ndxClose", "vixClose", "us10yYieldPct", "goldSpotUsd", "hyOasBps", "igOasBps"]) {
    const spec = SERIES_BOUNDS[key];
    const item = obs[key];
    if (!item || !Number.isFinite(Number(item.value))) continue;
    const val = roundTo(Number(item.value), spec.decimals);
    if (val === null || val < spec.min || val > spec.max) {
      rejected.push(`${key}: out of bounds (${item.value}, allowed ${spec.min}..${spec.max})`);
      continue;
    }
    const prevVal = Number(prev[key]);
    if (!force && Number.isFinite(prevVal) && prevVal > 0) {
      if (spec.maxJumpPct != null) {
        const pct = (Math.abs(val - prevVal) / prevVal) * 100;
        if (pct > spec.maxJumpPct) {
          rejected.push(`${key}: jump circuit-breaker (${prevVal} -> ${val}, ${pct.toFixed(1)}% > ${spec.maxJumpPct}%)`);
          continue;
        }
      } else if (spec.maxJumpAbs != null) {
        const diff = Math.abs(val - prevVal);
        if (diff > spec.maxJumpAbs) {
          rejected.push(`${key}: jump circuit-breaker (${prevVal} -> ${val}, delta ${diff.toFixed(2)} > ${spec.maxJumpAbs})`);
          continue;
        }
      }
    }
    merged[key] = val;
    if (isIsoDate(item.date)) {
      merged.seriesDates[key] = item.date;
    }
    accepted.push(key);
  }

  if (accepted.includes("igOasBps") && Number.isFinite(merged.igOasBps)) {
    merged.cdxIgBps = clampFinite(Math.round(merged.igOasBps * 0.56), 20, 500, prev.cdxIgBps || 54);
    merged.cdxIgSource = `Proxy (${merged.cdxIgBps} bps) from FRED BAMLC0A0CM IG OAS (${merged.igOasBps} bps)`;
    if (merged.seriesDates.igOasBps) merged.seriesDates.cdxIgBps = merged.seriesDates.igOasBps;
  }

  const allDates = Object.values(merged.seriesDates).filter(isIsoDate).sort();
  const latestDate = allDates.length ? allDates[allDates.length - 1] : isIsoDate(prev.asOfDate) ? prev.asOfDate : "2026-11-27";
  merged.asOfDate = sanitizeSnapStr(latestDate, 16);
  const spxFmt = Number(merged.spxClose).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const vixFmt = Number(merged.vixClose).toFixed(2);
  const y10Fmt = Number(merged.us10yYieldPct).toFixed(2);
  merged.label = sanitizeSnapStr(
    `Latest Daily Close (${merged.asOfDate} · SPX ${spxFmt} · VIX ${vixFmt} · 10Y ${y10Fmt}%)`,
    140
  );
  merged.asOf = sanitizeSnapStr(
    `${merged.asOfDate} daily close (auto-refreshed weekdays via Yahoo+FRED+Cboe, not live ticks)`,
    160
  );
  merged.cdxIgSource = sanitizeSnapStr(merged.cdxIgSource || "Proxy from FRED BAMLC0A0CM IG OAS", 120);

  return {
    ok: accepted.length > 0,
    snapshot: merged,
    accepted,
    rejected,
  };
}

function extractCurrentDailySnapshot(sourceText) {
  const sIdx = sourceText.indexOf(DAILY_START_MARKER);
  const eIdx = sourceText.indexOf(DAILY_END_MARKER);
  if (sIdx < 0 || eIdx < 0 || eIdx <= sIdx) return null;
  const block = sourceText.slice(sIdx + DAILY_START_MARKER.length, eIdx);
  const m = /"latest"\s*:\s*(\{[\s\S]*\})\s*,?\s*$/.exec(block.trim());
  if (!m) return null;
  try {
    return JSON.parse(m[1]);
  } catch (_e) {
    return null;
  }
}

function serializeDailySnapshotBlock(snapshotObj, indent) {
  const pad = typeof indent === "string" ? indent : "    ";
  const ordered = {
    id: "latest",
    asOfDate: sanitizeSnapStr(snapshotObj.asOfDate, 16),
    label: sanitizeSnapStr(snapshotObj.label, 140),
    asOf: sanitizeSnapStr(snapshotObj.asOf, 160),
    isLiveFeed: false,
    spxClose: Number(snapshotObj.spxClose),
    ndxClose: Number(snapshotObj.ndxClose),
    vixClose: Number(snapshotObj.vixClose),
    us10yYieldPct: Number(snapshotObj.us10yYieldPct),
    goldSpotUsd: Number(snapshotObj.goldSpotUsd),
    hyOasBps: Math.round(Number(snapshotObj.hyOasBps)),
    igOasBps: Math.round(Number(snapshotObj.igOasBps || 96)),
    cdxIgBps: Math.round(Number(snapshotObj.cdxIgBps)),
    cdxIgSource: sanitizeSnapStr(snapshotObj.cdxIgSource || "Proxy from FRED BAMLC0A0CM IG OAS", 120),
    seriesDates: snapshotObj.seriesDates || {},
  };
  const jsonLines = JSON.stringify(ordered, null, 2)
    .split("\n")
    .map((line, idx) => (idx === 0 ? `${pad}"latest": ${line}` : `${pad}${line}`));
  return `${DAILY_START_MARKER}\n${jsonLines.join("\n")},\n${pad}${DAILY_END_MARKER}`;
}

function injectDailySnapshotIntoSource(sourceText, snapshotObj) {
  const sIdx = sourceText.indexOf(DAILY_START_MARKER);
  const eIdx = sourceText.indexOf(DAILY_END_MARKER);
  if (sIdx < 0 || eIdx < 0 || eIdx <= sIdx) {
    throw new Error("Missing DAILY_SNAPSHOT_START / DAILY_SNAPSHOT_END markers in target source");
  }
  const lineStart = sourceText.lastIndexOf("\n", sIdx) + 1;
  const indent = sourceText.slice(lineStart, sIdx);
  const existingBlock = sourceText.slice(sIdx, eIdx + DAILY_END_MARKER.length);
  const nextBlock = serializeDailySnapshotBlock(snapshotObj, indent);
  if (existingBlock === nextBlock) {
    return { changed: false, updatedText: sourceText };
  }
  const updatedText = sourceText.slice(0, sIdx) + nextBlock + sourceText.slice(eIdx + DAILY_END_MARKER.length);
  return { changed: true, updatedText };
}

function verifyHtmlSafety(htmlText) {
  if (/<script[^>]+src=/i.test(htmlText)) throw new Error("Safety gate failed: external script src forbidden");
  if (/\.innerHTML\b|\.outerHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b/i.test(htmlText)) {
    throw new Error("Safety gate failed: HTML injection sink detected");
  }
  if (/\/api\//i.test(htmlText)) throw new Error("Safety gate failed: backend /api/ reference forbidden");
  if (!/Content-Security-Policy/i.test(htmlText) || !/default-src 'none'/i.test(htmlText)) {
    throw new Error("Safety gate failed: strict default-src 'none' CSP required");
  }
  if (!/examples for learning and not investment,\s*legal,\s*or tax advice/i.test(htmlText)) {
    throw new Error("Safety gate failed: non-advisory disclaimer missing");
  }
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let scriptCount = 0;
  while ((m = re.exec(htmlText)) !== null) {
    scriptCount += 1;
    new vm.Script(m[1], { filename: `inline-script-${scriptCount}.js` });
  }
  if (scriptCount === 0) throw new Error("Safety gate failed: no inline script blocks found");
  return true;
}

function pickFresherSnapshot(localSnap, remoteSnap) {
  if (!remoteSnap || !isIsoDate(remoteSnap.asOfDate)) return localSnap || null;
  if (!localSnap || !isIsoDate(localSnap.asOfDate)) return remoteSnap;
  if (remoteSnap.asOfDate > localSnap.asOfDate) return remoteSnap;
  if (remoteSnap.asOfDate < localSnap.asOfDate) return localSnap;
  const remoteDates = Object.values(remoteSnap.seriesDates || {}).filter(isIsoDate).sort();
  const localDates = Object.values(localSnap.seriesDates || {}).filter(isIsoDate).sort();
  const rMax = remoteDates.length ? remoteDates[remoteDates.length - 1] : remoteSnap.asOfDate;
  const lMax = localDates.length ? localDates[localDates.length - 1] : localSnap.asOfDate;
  return rMax > lMax ? remoteSnap : localSnap;
}

async function fetchTextWithGuard(url, timeoutMs) {
  const maxBytes = 2 * 1024 * 1024;
  let lastErr = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs || 9000);
    try {
      const res = await fetch(url, {
        signal: ac.signal,
        headers: { "User-Agent": "Mozilla/5.0 (compatible; HedgeDailySnapshotBot/2.0)" },
      });
      if (!res.ok) {
        clearTimeout(timer);
        lastErr = new Error(`HTTP ${res.status} for ${url}`);
        if (res.status >= 500 && attempt === 0) continue;
        throw lastErr;
      }
      const txt = await res.text();
      clearTimeout(timer);
      if (txt.length > maxBytes) throw new Error(`Response exceeded 2MB cap for ${url}`);
      return txt;
    } catch (err) {
      clearTimeout(timer);
      lastErr = err && err.name === "AbortError" ? new Error(`Timeout fetching ${url}`) : err;
      if (attempt === 0) continue;
      throw lastErr;
    }
  }
  throw lastErr || new Error(`Failed to fetch ${url}`);
}

async function fetchLiveMultiProviderSnapshot(previousSnap, opts) {
  const obs = {};
  const providersUsed = {};
  const errors = [];

  // 1. Primary T+0 closes from Yahoo Finance v8 JSON (zero-key)
  await Promise.all(
    YAHOO_SERIES.map(async (s) => {
      const url = `https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(s.symbol)}?range=5d&interval=1d`;
      try {
        const raw = await fetchTextWithGuard(url, 9000);
        const parsed = parseYahooChartJson(raw, s);
        if (parsed) {
          obs[s.key] = parsed;
          providersUsed[s.key] = `Yahoo:${s.symbol}`;
        }
      } catch (err) {
        errors.push(`Yahoo ${s.symbol}: ${err && err.message ? err.message : String(err)}`);
      }
    })
  );

  // 2. Official FRED CSV for HY/IG OAS + fallback for any missing equity/vol/rate series
  await Promise.all(
    FRED_SERIES.map(async (s) => {
      const isCredit = s.key === "hyOasBps" || s.key === "igOasBps";
      if (!isCredit && obs[s.key]) return;
      const url = `https://fred.stlouisfed.org/graph/fredgraph.csv?id=${s.id}`;
      try {
        const csv = await fetchTextWithGuard(url, 9000);
        const parsed = parseFredCsvLatest(csv);
        if (parsed) {
          obs[s.key] = { date: parsed.date, value: parsed.value * s.scale };
          providersUsed[s.key] = `FRED:${s.id}`;
        }
      } catch (err) {
        errors.push(`FRED ${s.id}: ${err && err.message ? err.message : String(err)}`);
      }
    })
  );

  // 3. Secondary Cboe CSV fallback for VIX if both Yahoo and FRED missed
  if (!obs.vixClose) {
    try {
      const csv = await fetchTextWithGuard("https://cdn.cboe.com/api/global/us_indices/daily_prices/VIX_History.csv", 9000);
      const parsed = parseCboeVixCsvLatest(csv);
      if (parsed) {
        obs.vixClose = parsed;
        providersUsed.vixClose = "Cboe:VIX_History";
      }
    } catch (err) {
      errors.push(`Cboe VIX: ${err && err.message ? err.message : String(err)}`);
    }
  }

  const mergedRes = validateAndMergeSnapshot(obs, previousSnap, opts);
  const hashRes = buildSnapshotAndHash({
    spxClose: { date: mergedRes.snapshot.seriesDates.spxClose || mergedRes.snapshot.asOfDate, value: mergedRes.snapshot.spxClose },
    ndxClose: { date: mergedRes.snapshot.seriesDates.ndxClose || mergedRes.snapshot.asOfDate, value: mergedRes.snapshot.ndxClose },
    vixClose: { date: mergedRes.snapshot.seriesDates.vixClose || mergedRes.snapshot.asOfDate, value: mergedRes.snapshot.vixClose },
    us10yYieldPct: { date: mergedRes.snapshot.seriesDates.us10yYieldPct || mergedRes.snapshot.asOfDate, value: mergedRes.snapshot.us10yYieldPct },
    goldSpotUsd: { date: mergedRes.snapshot.seriesDates.goldSpotUsd || mergedRes.snapshot.asOfDate, value: mergedRes.snapshot.goldSpotUsd },
    hyOasBps: { date: mergedRes.snapshot.seriesDates.hyOasBps || mergedRes.snapshot.asOfDate, value: mergedRes.snapshot.hyOasBps / 100 },
    igOasBps: { date: mergedRes.snapshot.seriesDates.igOasBps || mergedRes.snapshot.asOfDate, value: (mergedRes.snapshot.igOasBps || 96) / 100 },
  });

  return {
    ok: mergedRes.ok,
    snapshot: mergedRes.snapshot,
    hashFragment: hashRes.hashFragment,
    accepted: mergedRes.accepted,
    rejected: mergedRes.rejected,
    providersUsed,
    errors,
  };
}

async function runWriteHtml(htmlPath, jsonOutPath, opts) {
  const absHtml = path.resolve(htmlPath);
  const src = fs.readFileSync(absHtml, "utf8");
  const prevSnap = extractCurrentDailySnapshot(src) || DEFAULT_FALLBACK_SNAPSHOT;
  const live = await fetchLiveMultiProviderSnapshot(prevSnap, opts);
  if (!live.ok) {
    return Object.assign({ mode: "write-html", changed: false, target: absHtml }, live);
  }
  const inj = injectDailySnapshotIntoSource(src, live.snapshot);
  verifyHtmlSafety(inj.updatedText);
  if (inj.changed) {
    fs.writeFileSync(absHtml, inj.updatedText, "utf8");
  }
  if (jsonOutPath) {
    const absJson = path.resolve(jsonOutPath);
    const jsonPayload = JSON.stringify(
      {
        asOfDate: live.snapshot.asOfDate,
        isLiveFeed: false,
        snapshot: live.snapshot,
        providersUsed: live.providersUsed,
        hashFragment: live.hashFragment,
      },
      null,
      2
    ) + "\n";
    const existingJson = fs.existsSync(absJson) ? fs.readFileSync(absJson, "utf8") : "";
    if (existingJson !== jsonPayload) {
      fs.writeFileSync(absJson, jsonPayload, "utf8");
    }
  }
  return Object.assign({ mode: "write-html", changed: inj.changed, target: absHtml }, live);
}

async function runWriteLocal(opts) {
  const repoRoot = path.resolve(__dirname, "..", "..");
  const canonicalPath = path.join(repoRoot, "docs", "workspace", "dashboard", "hedge-engine.js");
  const ossPath = path.join(repoRoot, "docs", "workspace", "dashboard", "oss-domain-engines.js");
  const idxPath = path.join(repoRoot, "spikes", "markets-hedge-standalone-responsive", "index.html");
  const buildPath = path.join(repoRoot, "build", "markets-hedge-standalone.html");

  const canonicalSrc = fs.readFileSync(canonicalPath, "utf8");
  const prevSnap = extractCurrentDailySnapshot(canonicalSrc) || DEFAULT_FALLBACK_SNAPSHOT;
  const live = await fetchLiveMultiProviderSnapshot(prevSnap, opts);
  if (!live.ok) {
    return Object.assign({ mode: "write-local", changed: false }, live);
  }

  const canInj = injectDailySnapshotIntoSource(canonicalSrc, live.snapshot);
  if (/https?:\/\//i.test(canInj.updatedText)) {
    throw new Error("Safety gate failed: external URL detected in hedge-engine.js");
  }
  new vm.Script(canInj.updatedText, { filename: "hedge-engine.js" });
  if (canInj.changed) {
    fs.writeFileSync(canonicalPath, canInj.updatedText, "utf8");
  }

  const syncer = require("./sync-hedge-engine.cjs");
  const syncRes = syncer.syncHedgeEngine({ checkOnly: false });
  verifyHtmlSafety(fs.readFileSync(idxPath, "utf8"));

  return Object.assign(
    {
      mode: "write-local",
      changed: canInj.changed || syncRes.ossChanged || syncRes.standaloneChanged,
      canonicalSha256: syncRes.canonicalSha256,
      updatedFiles: [canInj.changed ? canonicalPath : null, syncRes.ossChanged ? ossPath : null, syncRes.standaloneChanged ? idxPath : null, buildPath].filter(Boolean),
    },
    live
  );
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const force = args.includes("--force");
  const writeHtmlIdx = args.indexOf("--write-html");
  const jsonOutIdx = args.indexOf("--json-out");
  const jsonOut = jsonOutIdx >= 0 && args[jsonOutIdx + 1] ? args[jsonOutIdx + 1] : null;

  if (writeHtmlIdx >= 0 && args[writeHtmlIdx + 1]) {
    runWriteHtml(args[writeHtmlIdx + 1], jsonOut, { force })
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.ok ? 0 : 1);
      })
      .catch((err) => {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
      });
  } else if (args.includes("--write-local")) {
    runWriteLocal({ force })
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.ok ? 0 : 1);
      })
      .catch((err) => {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
      });
  } else if (args.includes("--live")) {
    fetchLiveMultiProviderSnapshot(DEFAULT_FALLBACK_SNAPSHOT, { force })
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.ok ? 0 : 1);
      })
      .catch((err) => {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
      });
  } else {
    const dry = buildSnapshotAndHash({
      spxClose: { date: "2026-11-27", value: 7297.49 },
      vixClose: { date: "2026-11-27", value: 23.81 },
      us10yYieldPct: { date: "2026-11-27", value: 4.89 },
      hyOasBps: { date: "2026-11-27", value: 3.75 },
      igOasBps: { date: "2026-11-27", value: 0.96 },
    });
    console.log(JSON.stringify(Object.assign({ mode: "dry-run" }, dry), null, 2));
  }
}

module.exports = {
  DAILY_START_MARKER,
  DAILY_END_MARKER,
  SERIES_BOUNDS,
  FRED_SERIES,
  YAHOO_SERIES,
  DEFAULT_FALLBACK_SNAPSHOT,
  sanitizeSnapStr,
  parseFredCsvLatest,
  parseCboeVixCsvLatest,
  parseYahooChartJson,
  buildSnapshotAndHash,
  validateAndMergeSnapshot,
  extractCurrentDailySnapshot,
  injectDailySnapshotIntoSource,
  verifyHtmlSafety,
  pickFresherSnapshot,
  fetchLiveMultiProviderSnapshot,
  fetchLiveFredSnapshot: fetchLiveMultiProviderSnapshot,
  runWriteHtml,
  runWriteLocal,
};
