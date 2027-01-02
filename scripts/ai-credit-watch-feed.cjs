#!/usr/bin/env node
// Zero-Key AI CapEx & Private Credit Tail-Risk Watch Fetcher & Air-Gap Static Injector
// Fetches primary official Federal Reserve / FRED credit & NBFI series plus liquid public BDC /
// AI hyperscaler / neocloud / equal-weight market proxies at build/CI time, baking static JSON
// directly into index.html (strict CSP default-src 'none', zero browser network calls).
// Zero API keys, zero npm dependencies, fail-closed on network/schema errors.
// Usage:
//   node ai-credit-watch-feed.cjs --live
//   node ai-credit-watch-feed.cjs --write-html <path-to-index.html> [--json-out <path>]
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const AI_CREDIT_WATCH_START = "/* AI_CREDIT_WATCH_START */";
const AI_CREDIT_WATCH_END = "/* AI_CREDIT_WATCH_END */";

const FRED_CSV_BASE = "https://fred.stlouisfed.org/graph/fredgraph.csv?id=";
const YAHOO_CHART_BASE = "https://query1.finance.yahoo.com/v8/finance/chart/";
const MAX_RESPONSE_BYTES = 3 * 1024 * 1024;
const TIMEOUT_MS = 9500;

const FRED_WATCH_SERIES = Object.freeze([
  {
    key: "cccOasBps",
    id: "BAMLH0A3HYC",
    label: "US CCC & Lower HY OAS (bps)",
    scale: 100,
    min: 200,
    max: 4500,
    decimals: 0,
  },
  {
    key: "hyOasBps",
    id: "BAMLH0A0HYM2",
    label: "US High-Yield OAS (bps)",
    scale: 100,
    min: 150,
    max: 2500,
    decimals: 0,
  },
  {
    key: "igOasBps",
    id: "BAMLC0A0CM",
    label: "US Investment-Grade OAS (bps)",
    scale: 100,
    min: 30,
    max: 800,
    decimals: 0,
  },
  {
    key: "bankNbfiLoansB",
    id: "LNFACBW027SBOG",
    label: "Fed H.8 Bank Loans to NBFIs ($B)",
    scale: 1,
    min: 200,
    max: 10000,
    decimals: 1,
    computeYoy: true,
  },
  {
    key: "sloosTighteningPct",
    id: "DRTSCILM",
    label: "Fed SLOOS C&I Net Tightening (%)",
    scale: 1,
    min: -60,
    max: 100,
    decimals: 1,
  },
  {
    key: "stlFsi",
    id: "STLFSI4",
    label: "St. Louis Fed Financial Stress Index",
    scale: 1,
    min: -5,
    max: 15,
    decimals: 2,
  },
  {
    key: "chicagoNfci",
    id: "NFCI",
    label: "Chicago Fed Financial Conditions Index",
    scale: 1,
    min: -3,
    max: 10,
    decimals: 2,
  },
  {
    key: "unemploymentPct",
    id: "UNRATE",
    label: "BLS US Unemployment Rate (%)",
    scale: 1,
    min: 1,
    max: 25,
    decimals: 1,
  },
  {
    key: "fedWalclT",
    id: "WALCL",
    label: "Fed H.4.1 Total Assets ($T)",
    scale: 1e-6,
    min: 2,
    max: 20,
    decimals: 2,
    computeWowB: true,
  },
]);

const YAHOO_WATCH_PROXIES = Object.freeze([
  { symbol: "BIZD", group: "bdc", label: "VanEck BDC Income ETF" },
  { symbol: "ARCC", group: "bdc", label: "Ares Capital (Flagship Public BDC)" },
  { symbol: "OBDC", group: "bdc", label: "Blue Owl Capital Corp (Public BDC)" },
  {
    symbol: "OWL",
    group: "bdc",
    label: "Blue Owl Capital (Private Credit Manager)",
  },
  { symbol: "BKLN", group: "credit", label: "Invesco Senior Loan ETF" },
  { symbol: "CRWV", group: "ai_capex", label: "CoreWeave (GPU-SPV Neocloud)" },
  {
    symbol: "ORCL",
    group: "ai_capex",
    label: "Oracle (High-CapEx Cloud Hyperscaler)",
  },
  {
    symbol: "NVDA",
    group: "ai_capex",
    label: "Nvidia (AI Silicon & Vendor-Backstop Hub)",
  },
  {
    symbol: "SMH",
    group: "ai_infra",
    label: "VanEck Semiconductor ETF (AI Hardware Sellers)",
  },
  {
    symbol: "IGV",
    group: "ai_buyers",
    label: "iShares Expanded Tech-Software ETF (Token Buyers)",
  },
  { symbol: "SPY", group: "breadth", label: "S&P 500 Cap-Weighted ETF" },
  { symbol: "RSP", group: "breadth", label: "S&P 500 Equal-Weight ETF" },
]);

// Explicitly dated institutional benchmarks (report-level figures, NOT daily ticks)
const INSTITUTIONAL_BENCHMARKS = Object.freeze({
  fitchPrivateCreditDefaultPct: 5.8,
  fitchPrivateCreditPeakPct: 6.3,
  fitchDefaultAsOf: "Nov 2026 (Q3-26 peak 6.3%)",
  fitchPikSharePct: 44,
  fitchExtensionSharePct: 40,
  fitchLiquidationSharePct: 0.5,
  fitchSmallBorrowerDefaultPct: 9.0,
  hyperscalerCapexToOcfRange: "90%-100%+",
  hyperscalerDebtShare2024Pct: 9,
  hyperscalerDebtShare2026Pct: 32,
  hyperscalerBenchmarkSource: "S&P Global Ratings / PIMCO (2026)",
  privateCreditGlobalSizeRangeT: "$1.5T-$2.5T",
  privateCreditFundLeverageRange: "0.2x-0.8x (<=1.5x portfolio)",
  gfc2008BankLeverageRange: "30x-40x overnight wholesale",
  structuralSource:
    "IMF GFSR / BIS NBFI & AI Financing / Federal Reserve FSR (2026)",
  tokenDeflationAnnualRate: "10x-13x/yr",
  frontierUncachedOutputRangeUsd: "$40-$50/M (Chamath cited $56)",
  frontierCachedInputRangeUsd: "$0.10-$0.25/M (95%-97.5% cache discount)",
  openWeightBudgetRangeUsd: "$0.15-$1.50/M (DeepSeek/Qwen/Flash/Luna)",
  tokenPriceElasticityNote:
    "~1.0 (Fading Jevons: volume surge offsets price drops, flattening infra dollar revenue)",
  tokenEconSource:
    "Epoch AI / Jan 2027 Provider Rate Cards / CNBC Squawk Box (fact-checked)",
});

function sanitizeWatchStr(raw, maxLen) {
  const lim =
    Number.isFinite(Number(maxLen)) && Number(maxLen) > 0
      ? Math.floor(Number(maxLen))
      : 200;
  const cleaned = String(raw == null ? "" : raw)
    .replace(/<[^>]*>/g, "")
    .replace(
      /[<>`\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g,
      "",
    )
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > lim ? cleaned.slice(0, lim) : cleaned;
}

function roundTo(val, digits) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const f = Math.pow(10, digits == null ? 2 : digits);
  const out = Math.round(n * f) / f;
  return out === 0 ? 0 : out;
}

function isIsoDate(s) {
  return typeof s === "string" && /^\d{4}-\d{2}-\d{2}$/.test(s.trim());
}

function parseFredSeriesHistory(csvText) {
  const lines = String(csvText || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const points = [];
  for (let i = 1; i < lines.length; i++) {
    const parts = lines[i].split(",");
    if (parts.length < 2) continue;
    const dt = parts[0].trim();
    const raw = parts[1].trim();
    if (!isIsoDate(dt) || !raw || raw === ".") continue;
    const v = Number(raw);
    if (Number.isFinite(v)) {
      points.push({ date: dt, value: v });
    }
  }
  if (points.length === 0) return null;
  const latest = points[points.length - 1];
  const prev = points.length >= 2 ? points[points.length - 2] : null;
  const latestMs = Date.parse(latest.date + "T00:00:00Z");
  let yearAgo = null;
  let bestDiff = Infinity;
  for (let j = points.length - 2; j >= 0; j--) {
    const ms = Date.parse(points[j].date + "T00:00:00Z");
    const diffDays = Math.abs((latestMs - ms) / 86400000 - 365);
    if (diffDays < bestDiff && diffDays <= 35) {
      bestDiff = diffDays;
      yearAgo = points[j];
    }
  }
  return { latest, prev, yearAgo };
}

function parseYahooProxyChart(payload, metaSpec) {
  const r =
    payload && payload.chart && Array.isArray(payload.chart.result)
      ? payload.chart.result[0]
      : null;
  if (
    !r ||
    !Array.isArray(r.timestamp) ||
    !r.indicators ||
    !Array.isArray(r.indicators.quote) ||
    !r.indicators.quote[0]
  ) {
    return null;
  }
  const ts = r.timestamp;
  const rawCloses = Array.isArray(r.indicators.quote[0].close)
    ? r.indicators.quote[0].close
    : [];
  const valid = [];
  const n = Math.min(ts.length, rawCloses.length);
  for (let i = 0; i < n; i++) {
    const c = Number(rawCloses[i]);
    const t = Number(ts[i]);
    if (Number.isFinite(c) && c > 0 && Number.isFinite(t) && t > 0) {
      valid.push({
        date: new Date(t * 1000).toISOString().slice(0, 10),
        close: c,
      });
    }
  }
  if (valid.length < 5) return null;
  const last = valid[valid.length - 1];
  let high52w = last.close;
  for (let k = 0; k < valid.length; k++) {
    if (valid[k].close > high52w) high52w = valid[k].close;
  }
  const ddPct = (last.close / high52w - 1) * 100;
  const base20 =
    valid.length > 20 ? valid[valid.length - 21].close : valid[0].close;
  const ret20Pct = (last.close / base20 - 1) * 100;

  return {
    symbol: sanitizeWatchStr(metaSpec.symbol, 16),
    group: sanitizeWatchStr(metaSpec.group, 24),
    label: sanitizeWatchStr(metaSpec.label, 80),
    asOfDate: last.date,
    close: roundTo(last.close, 2),
    high52w: roundTo(high52w, 2),
    drawdownFrom52wPct: roundTo(ddPct, 1),
    ret20dPct: roundTo(ret20Pct, 1),
    sessions: valid.length,
  };
}

function sanitizeFredEntry(entry, spec) {
  if (!entry || typeof entry !== "object") return null;
  const val = Number(entry.value);
  if (!Number.isFinite(val) || val < spec.min || val > spec.max) return null;
  const dt = isIsoDate(entry.date) ? entry.date.trim() : "";
  if (!dt) return null;
  const out = {
    id: spec.id,
    label: spec.label,
    date: dt,
    value: roundTo(val, spec.decimals),
  };
  if (entry.prevValue != null && Number.isFinite(Number(entry.prevValue))) {
    out.prevValue = roundTo(Number(entry.prevValue), spec.decimals);
  }
  if (entry.prevDate && isIsoDate(entry.prevDate)) {
    out.prevDate = entry.prevDate.trim();
  }
  if (
    entry.yoyPct != null &&
    Number.isFinite(Number(entry.yoyPct)) &&
    Math.abs(Number(entry.yoyPct)) <= 500
  ) {
    out.yoyPct = roundTo(Number(entry.yoyPct), 1);
  }
  if (
    entry.wowDeltaB != null &&
    Number.isFinite(Number(entry.wowDeltaB)) &&
    Math.abs(Number(entry.wowDeltaB)) <= 5000
  ) {
    out.wowDeltaB = roundTo(Number(entry.wowDeltaB), 1);
  }
  return out;
}

function sanitizeProxyEntry(entry, spec) {
  if (!entry || typeof entry !== "object") return null;
  const close = Number(entry.close);
  const high52w = Number(entry.high52w);
  const dd = Number(entry.drawdownFrom52wPct);
  if (
    !Number.isFinite(close) ||
    close <= 0 ||
    !Number.isFinite(high52w) ||
    high52w <= 0
  )
    return null;
  if (!Number.isFinite(dd) || dd < -100 || dd > 5) return null;
  const dt = isIsoDate(entry.asOfDate) ? entry.asOfDate.trim() : "";
  if (!dt) return null;
  const ret20 =
    entry.ret20dPct != null && Number.isFinite(Number(entry.ret20dPct))
      ? roundTo(Number(entry.ret20dPct), 1)
      : null;
  const sessions =
    Number.isFinite(Number(entry.sessions)) && Number(entry.sessions) > 0
      ? Math.round(Number(entry.sessions))
      : null;
  return {
    symbol: spec.symbol,
    group: spec.group,
    label: spec.label,
    asOfDate: dt,
    close: roundTo(close, 2),
    high52w: roundTo(high52w, 2),
    drawdownFrom52wPct: roundTo(dd, 1),
    ret20dPct: ret20,
    sessions,
  };
}

function buildAiCreditWatchSnapshot(
  rawFredMap,
  rawProxyMap,
  asOfDateIso,
  errors,
) {
  const fred = {};
  let fredCount = 0;
  let newestDate = "";
  for (const spec of FRED_WATCH_SERIES) {
    const clean = sanitizeFredEntry(rawFredMap && rawFredMap[spec.key], spec);
    if (clean) {
      fred[spec.key] = clean;
      fredCount += 1;
      if (clean.date > newestDate) newestDate = clean.date;
    }
  }

  const proxies = {};
  let proxyCount = 0;
  for (const spec of YAHOO_WATCH_PROXIES) {
    const clean = sanitizeProxyEntry(
      rawProxyMap && rawProxyMap[spec.symbol],
      spec,
    );
    if (clean) {
      proxies[spec.symbol] = clean;
      proxyCount += 1;
      if (clean.asOfDate > newestDate) newestDate = clean.asOfDate;
    }
  }

  const iso =
    newestDate ||
    (isIsoDate(asOfDateIso)
      ? asOfDateIso.trim()
      : new Date().toISOString().slice(0, 10));

  return {
    available: fredCount >= 3 || proxyCount >= 4,
    isForecast: false,
    asOfDate: iso,
    source:
      "Federal Reserve FRED CSV + Yahoo Finance v8 Public Charts (zero-key, baked at build time)",
    framing:
      "Primary macro/credit telemetry and market prices paired with dated institutional benchmarks — examples for learning, not forecasts or investment advice.",
    fredCount,
    proxyCount,
    fred,
    proxies,
    benchmarks: Object.assign({}, INSTITUTIONAL_BENCHMARKS),
    errors: Array.isArray(errors)
      ? errors.slice(0, 10).map((e) => sanitizeWatchStr(e, 140))
      : [],
  };
}

async function fetchTextWithGuard(url, allowedPrefix, fetchImpl) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== "function") throw new Error("fetch unavailable in runtime");
  if (!String(url).startsWith(allowedPrefix)) {
    throw new Error("URL outside allowed zero-key data host");
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fn(url, {
      signal: ac.signal,
      headers: {
        "User-Agent": "Mozilla/5.0 (compatible; HedgeAiCreditWatchBot/1.0)",
      },
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const txt = await res.text();
    if (txt.length > MAX_RESPONSE_BYTES)
      throw new Error("Response exceeded 3MB cap");
    return txt;
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLiveAiCreditWatch(opts) {
  const options = opts || {};
  const now = options.now instanceof Date ? options.now : new Date();
  const rawFred = {};
  const rawProxies = {};
  const errors = [];

  for (const spec of FRED_WATCH_SERIES) {
    const url = FRED_CSV_BASE + encodeURIComponent(spec.id);
    try {
      const csv = await fetchTextWithGuard(
        url,
        FRED_CSV_BASE,
        options.fetchImpl,
      );
      const parsed = parseFredSeriesHistory(csv);
      if (!parsed) {
        errors.push("FRED " + spec.id + ": empty CSV");
        continue;
      }
      const scaled = parsed.latest.value * spec.scale;
      const entry = {
        date: parsed.latest.date,
        value: scaled,
        prevDate: parsed.prev ? parsed.prev.date : null,
        prevValue: parsed.prev ? parsed.prev.value * spec.scale : null,
      };
      if (spec.computeYoy && parsed.yearAgo && parsed.yearAgo.value > 0) {
        entry.yoyPct = (parsed.latest.value / parsed.yearAgo.value - 1) * 100;
      }
      if (spec.computeWowB && parsed.prev) {
        // WALCL raw values are in $Millions -> divide by 1000 for $Billions delta
        entry.wowDeltaB = (parsed.latest.value - parsed.prev.value) / 1000;
      }
      rawFred[spec.key] = entry;
    } catch (err) {
      errors.push(
        "FRED " +
          spec.id +
          ": " +
          sanitizeWatchStr(err && err.message ? err.message : String(err), 90),
      );
    }
  }

  for (const spec of YAHOO_WATCH_PROXIES) {
    const url =
      YAHOO_CHART_BASE +
      encodeURIComponent(spec.symbol) +
      "?range=1y&interval=1d";
    try {
      const txt = await fetchTextWithGuard(
        url,
        YAHOO_CHART_BASE,
        options.fetchImpl,
      );
      const parsed = parseYahooProxyChart(JSON.parse(txt), spec);
      if (!parsed) {
        errors.push("Yahoo " + spec.symbol + ": insufficient chart bars");
        continue;
      }
      rawProxies[spec.symbol] = parsed;
    } catch (err) {
      errors.push(
        "Yahoo " +
          spec.symbol +
          ": " +
          sanitizeWatchStr(err && err.message ? err.message : String(err), 90),
      );
    }
  }

  const snap = buildAiCreditWatchSnapshot(
    rawFred,
    rawProxies,
    now.toISOString().slice(0, 10),
    errors,
  );
  return Object.assign({ ok: snap.available }, snap);
}

function injectAiCreditWatchIntoHtml(htmlText, snapshotObj) {
  const sIdx = htmlText.indexOf(AI_CREDIT_WATCH_START);
  const eIdx = htmlText.indexOf(AI_CREDIT_WATCH_END);
  if (sIdx < 0 || eIdx < 0 || eIdx <= sIdx) {
    throw new Error(
      "Missing AI_CREDIT_WATCH_START / AI_CREDIT_WATCH_END markers in HTML",
    );
  }
  const safeSnap = buildAiCreditWatchSnapshot(
    snapshotObj && snapshotObj.fred,
    snapshotObj && snapshotObj.proxies,
    snapshotObj && snapshotObj.asOfDate,
    snapshotObj && snapshotObj.errors,
  );
  const payloadJson = JSON.stringify(safeSnap, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const nextBlock =
    AI_CREDIT_WATCH_START +
    "\n" +
    payloadJson +
    "\n          " +
    AI_CREDIT_WATCH_END;
  const existing = htmlText.slice(sIdx, eIdx + AI_CREDIT_WATCH_END.length);
  if (existing === nextBlock) {
    return { changed: false, updatedText: htmlText, snapshot: safeSnap };
  }
  const updatedText =
    htmlText.slice(0, sIdx) +
    nextBlock +
    htmlText.slice(eIdx + AI_CREDIT_WATCH_END.length);
  return { changed: true, updatedText, snapshot: safeSnap };
}

function verifyHtmlSafety(htmlText) {
  if (/<script[^>]+src=/i.test(htmlText))
    throw new Error("Safety gate failed: external script src forbidden");
  if (
    /\.innerHTML\b|\.outerHTML\b|\binsertAdjacentHTML\b|\bdocument\.write\b/i.test(
      htmlText,
    )
  ) {
    throw new Error("Safety gate failed: HTML injection sink detected");
  }
  if (/\/api\//i.test(htmlText))
    throw new Error("Safety gate failed: backend /api/ reference forbidden");
  if (
    !/Content-Security-Policy/i.test(htmlText) ||
    !/default-src 'none'/i.test(htmlText)
  ) {
    throw new Error(
      "Safety gate failed: strict default-src 'none' CSP required",
    );
  }
  if (
    !/examples for learning and not investment,\s*legal,\s*or tax advice/i.test(
      htmlText,
    )
  ) {
    throw new Error("Safety gate failed: non-advisory disclaimer missing");
  }
  const re = /<script\b[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let count = 0;
  while ((m = re.exec(htmlText)) !== null) {
    count += 1;
    new vm.Script(m[1], { filename: "inline-script-" + count + ".js" });
  }
  if (count === 0)
    throw new Error("Safety gate failed: no inline script blocks found");
  return true;
}

async function runWriteHtml(htmlPath, jsonOutPath, opts) {
  const absHtml = path.resolve(htmlPath);
  const src = fs.readFileSync(absHtml, "utf8");
  const live = await fetchLiveAiCreditWatch(opts);
  if (!live.ok) {
    return Object.assign(
      { mode: "write-html", changed: false, target: absHtml },
      live,
    );
  }
  const inj = injectAiCreditWatchIntoHtml(src, live);
  verifyHtmlSafety(inj.updatedText);
  if (inj.changed) {
    fs.writeFileSync(absHtml, inj.updatedText, "utf8");
  }
  if (jsonOutPath) {
    const absJson = path.resolve(jsonOutPath);
    const payload = JSON.stringify(inj.snapshot, null, 2) + "\n";
    if (
      !fs.existsSync(absJson) ||
      fs.readFileSync(absJson, "utf8") !== payload
    ) {
      fs.writeFileSync(absJson, payload, "utf8");
    }
  }
  return Object.assign(
    { mode: "write-html", changed: inj.changed, target: absHtml },
    live,
  );
}

if (require.main === module) {
  const args = process.argv.slice(2);
  const wIdx = args.indexOf("--write-html");
  const jIdx = args.indexOf("--json-out");
  const jsonOut = jIdx >= 0 && args[jIdx + 1] ? args[jIdx + 1] : null;
  if (wIdx >= 0 && args[wIdx + 1]) {
    runWriteHtml(args[wIdx + 1], jsonOut)
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.ok ? 0 : 1);
      })
      .catch((err) => {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
      });
  } else if (args.includes("--live")) {
    fetchLiveAiCreditWatch()
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.ok ? 0 : 1);
      })
      .catch((err) => {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
      });
  } else {
    console.log(
      JSON.stringify(
        {
          mode: "dry-run",
          fredSeries: FRED_WATCH_SERIES.map((s) => s.id),
          yahooProxies: YAHOO_WATCH_PROXIES.map((p) => p.symbol),
        },
        null,
        2,
      ),
    );
  }
}

module.exports = {
  AI_CREDIT_WATCH_START,
  AI_CREDIT_WATCH_END,
  FRED_WATCH_SERIES,
  YAHOO_WATCH_PROXIES,
  INSTITUTIONAL_BENCHMARKS,
  sanitizeWatchStr,
  parseFredSeriesHistory,
  parseYahooProxyChart,
  buildAiCreditWatchSnapshot,
  fetchLiveAiCreditWatch,
  injectAiCreditWatchIntoHtml,
  verifyHtmlSafety,
  runWriteHtml,
};
