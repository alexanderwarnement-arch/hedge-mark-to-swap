#!/usr/bin/env node
// Zero-Key Polymarket Macro Odds Fetcher, Air-Gap Static Injector & Local /api/markets/macro-odds Helper
// Adapted under Apache-2.0 from TauricResearch/TradingAgents (src/data/polymarket/client.ts).
// Zero API keys, zero npm dependencies, fail-closed on network/schema errors.
// Usage:
//   node polymarket-macro-odds.cjs --live
//   node polymarket-macro-odds.cjs --write-html <path-to-index.html> [--json-out <path>]
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

const MACRO_ODDS_START = "/* MACRO_ODDS_START */";
const MACRO_ODDS_END = "/* MACRO_ODDS_END */";
const POLYMARKET_BASE = "https://gamma-api.polymarket.com/public-search";
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
const TIMEOUT_MS = 9000;

const DEFAULT_MACRO_QUERIES = Object.freeze([
  { bucket: "Fed Policy", query: "Fed decision 2027", maxPick: 2 },
  { bucket: "Fed Cuts", query: "Fed rate cut 2027", maxPick: 1 },
  { bucket: "US Recession", query: "US recession", maxPick: 1 },
  { bucket: "S&P 500 Bear", query: "S&P 500 bear market", maxPick: 2 },
]);

function sanitizeOddsStr(raw, maxLen) {
  const lim = Number.isFinite(Number(maxLen)) && Number(maxLen) > 0 ? Math.floor(Number(maxLen)) : 180;
  const cleaned = String(raw == null ? "" : raw)
    .replace(/<[^>]*>/g, "")
    .replace(/[<>`\u0000-\u001F\u007F\u200B-\u200F\u2028\u2029\u202A-\u202E\u2066-\u2069\uFEFF]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return cleaned.length > lim ? cleaned.slice(0, lim) : cleaned;
}

function parseJsonStringArray(raw) {
  if (Array.isArray(raw)) {
    return raw.every((x) => typeof x === "string" && x.trim() !== "") ? raw : null;
  }
  if (typeof raw !== "string") return null;
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.every((x) => typeof x === "string" && x.trim() !== "")) {
      return parsed;
    }
  } catch (_err) {
    return null;
  }
  return null;
}

function roundTo(val, digits) {
  const n = Number(val);
  if (!Number.isFinite(n)) return null;
  const f = Math.pow(10, digits == null ? 1 : digits);
  const out = Math.round(n * f) / f;
  return out === 0 ? 0 : out;
}

function extractActiveMarketsFromGamma(payload, bucketLabel, nowDate) {
  if (!payload || typeof payload !== "object" || !Array.isArray(payload.events)) {
    return [];
  }
  const nowMs = nowDate instanceof Date ? nowDate.getTime() : Date.now();
  const out = [];
  const seen = Object.create(null);

  for (const ev of payload.events) {
    if (!ev || typeof ev !== "object" || ev.closed === true) continue;
    const evTitle = sanitizeOddsStr(ev.title || "", 120);
    const evSlug = sanitizeOddsStr(ev.slug || "", 120);
    const markets = Array.isArray(ev.markets) ? ev.markets : [];

    for (const mk of markets) {
      if (!mk || typeof mk !== "object") continue;
      if (mk.closed === true || mk.archived === true) continue;
      if (mk.active === false) continue;

      const endMs = Date.parse(String(mk.endDate || ev.endDate || ""));
      if (!Number.isFinite(endMs) || endMs <= nowMs) continue;

      const outcomes = parseJsonStringArray(mk.outcomes);
      const prices = parseJsonStringArray(mk.outcomePrices);
      if (!outcomes || !prices || outcomes.length !== prices.length || outcomes.length < 2) continue;

      let yesIdx = outcomes.findIndex((o) => /^yes$/i.test(o.trim()));
      if (yesIdx < 0) yesIdx = 0;
      const yesRaw = Number(prices[yesIdx]);
      if (!Number.isFinite(yesRaw) || yesRaw < 0 || yesRaw > 1) continue;

      // Skip near-resolved trivial contracts (< 1% or > 99%) unless no others exist
      const vol = Number(mk.volumeNum);
      const safeVol = Number.isFinite(vol) && vol >= 0 ? Math.round(vol) : 0;
      const hasShift =
        mk.oneWeekPriceChange !== null &&
        mk.oneWeekPriceChange !== undefined &&
        String(mk.oneWeekPriceChange).trim() !== "";
      const shiftRaw = hasShift ? Number(mk.oneWeekPriceChange) : NaN;
      const shiftPct =
        hasShift && Number.isFinite(shiftRaw) && Math.abs(shiftRaw) <= 1
          ? roundTo(shiftRaw * 100, 1)
          : null;

      const q = sanitizeOddsStr(mk.question || evTitle, 140);
      if (!q || seen[q]) continue;
      seen[q] = true;

      out.push({
        bucket: sanitizeOddsStr(bucketLabel || "Macro", 40),
        eventTitle: evTitle,
        slug: evSlug,
        question: q,
        outcomeLabel: sanitizeOddsStr(outcomes[yesIdx], 24),
        yesProbPct: roundTo(yesRaw * 100, 1),
        oneWeekShiftPct: shiftPct,
        volumeUsd: safeVol,
        endDate: new Date(endMs).toISOString().slice(0, 10),
      });
    }
  }

  out.sort((a, b) => b.volumeUsd - a.volumeUsd);
  return out;
}

function sanitizeMarketEntry(mk) {
  if (!mk || typeof mk !== "object") return null;
  const question = sanitizeOddsStr(mk.question || mk.eventTitle || "", 140);
  if (!question) return null;

  const yesRaw = Number(mk.yesProbPct);
  if (!Number.isFinite(yesRaw) || yesRaw < 0 || yesRaw > 100) return null;

  const hasShift =
    mk.oneWeekShiftPct !== null &&
    mk.oneWeekShiftPct !== undefined &&
    String(mk.oneWeekShiftPct).trim() !== "";
  const shiftRaw = hasShift ? Number(mk.oneWeekShiftPct) : NaN;
  const oneWeekShiftPct =
    hasShift && Number.isFinite(shiftRaw) && Math.abs(shiftRaw) <= 100 ? roundTo(shiftRaw, 1) : null;

  const volRaw = Number(mk.volumeUsd);
  const volumeUsd = Number.isFinite(volRaw) && volRaw >= 0 ? Math.round(volRaw) : 0;

  const rawEnd = typeof mk.endDate === "string" ? mk.endDate.trim() : "";
  let endDate = "";
  if (/^\d{4}-\d{2}-\d{2}$/.test(rawEnd)) {
    endDate = rawEnd;
  } else if (rawEnd) {
    const endMs = Date.parse(rawEnd);
    if (Number.isFinite(endMs)) {
      endDate = new Date(endMs).toISOString().slice(0, 10);
    }
  }

  return {
    bucket: sanitizeOddsStr(mk.bucket || "Macro", 40) || "Macro",
    eventTitle: mk.eventTitle != null ? sanitizeOddsStr(mk.eventTitle, 120) : "",
    slug: mk.slug != null ? sanitizeOddsStr(mk.slug, 120) : "",
    question,
    outcomeLabel:
      mk.outcomeLabel != null && String(mk.outcomeLabel).trim() !== ""
        ? sanitizeOddsStr(mk.outcomeLabel, 24) || "Yes"
        : "Yes",
    yesProbPct: roundTo(yesRaw, 1),
    oneWeekShiftPct,
    volumeUsd,
    endDate,
  };
}

function buildMacroOddsSnapshot(markets, asOfDateIso, errors) {
  const list = Array.isArray(markets)
    ? markets.map(sanitizeMarketEntry).filter(Boolean).slice(0, 8)
    : [];
  const iso =
    typeof asOfDateIso === "string" && /^\d{4}-\d{2}-\d{2}$/.test(asOfDateIso.trim())
      ? asOfDateIso.trim()
      : new Date().toISOString().slice(0, 10);
  return {
    available: list.length > 0,
    isForecast: false,
    asOfDate: iso,
    source: "Polymarket Gamma Public Search (zero-key)",
    framing: "Market-implied prices from open prediction markets — not forecasts or investment advice.",
    markets: list,
    errors: Array.isArray(errors) ? errors.slice(0, 6).map((e) => sanitizeOddsStr(e, 120)) : [],
  };
}

async function fetchJsonWithGuard(url, fetchImpl) {
  const fn = fetchImpl || globalThis.fetch;
  if (typeof fn !== "function") throw new Error("fetch unavailable in runtime");
  if (!String(url).startsWith(POLYMARKET_BASE + "?")) {
    throw new Error("URL outside allowed Polymarket public-search host");
  }
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), TIMEOUT_MS);
  try {
    const res = await fn(url, {
      signal: ac.signal,
      headers: { "User-Agent": "Mozilla/5.0 (compatible; HedgeMacroOddsBot/1.0)" },
    });
    if (!res.ok) throw new Error("HTTP " + res.status);
    const txt = await res.text();
    if (txt.length > MAX_RESPONSE_BYTES) throw new Error("Response exceeded 2MB cap");
    return JSON.parse(txt);
  } finally {
    clearTimeout(timer);
  }
}

async function fetchLivePolymarketMacroOdds(opts) {
  const options = opts || {};
  const queries = Array.isArray(options.queries) && options.queries.length ? options.queries : DEFAULT_MACRO_QUERIES;
  const now = options.now instanceof Date ? options.now : new Date();
  const picked = [];
  const seenQ = Object.create(null);
  const errors = [];

  for (const qSpec of queries) {
    const url =
      POLYMARKET_BASE +
      "?" +
      new URLSearchParams({
        q: qSpec.query,
        events_status: "active",
        limit_per_type: "8",
      }).toString();
    try {
      const payload = await fetchJsonWithGuard(url, options.fetchImpl);
      const candidates = extractActiveMarketsFromGamma(payload, qSpec.bucket, now);
      // Prefer informative active contracts (1%..99%) with volume >= $1,000, falling back to highest volume
      const informative = candidates.filter((m) => m.yesProbPct >= 1.5 && m.yesProbPct <= 98.5 && m.volumeUsd >= 1000);
      const pool = informative.length > 0 ? informative : candidates;
      let added = 0;
      const limit = Math.max(1, Number(qSpec.maxPick) || 1);
      for (const m of pool) {
        if (seenQ[m.question]) continue;
        seenQ[m.question] = true;
        picked.push(m);
        added += 1;
        if (added >= limit) break;
      }
    } catch (err) {
      errors.push(qSpec.bucket + ": " + sanitizeOddsStr(err && err.message ? err.message : String(err), 90));
    }
  }

  const snap = buildMacroOddsSnapshot(picked, now.toISOString().slice(0, 10), errors);
  return Object.assign({ ok: snap.available }, snap);
}

function injectMacroOddsIntoHtml(htmlText, snapshotObj) {
  const sIdx = htmlText.indexOf(MACRO_ODDS_START);
  const eIdx = htmlText.indexOf(MACRO_ODDS_END);
  if (sIdx < 0 || eIdx < 0 || eIdx <= sIdx) {
    throw new Error("Missing MACRO_ODDS_START / MACRO_ODDS_END markers in HTML");
  }
  const safeSnap = buildMacroOddsSnapshot(
    snapshotObj && snapshotObj.markets,
    snapshotObj && snapshotObj.asOfDate,
    snapshotObj && snapshotObj.errors,
  );
  const payloadJson = JSON.stringify(safeSnap, null, 2)
    .replace(/</g, "\\u003c")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
  const nextBlock = MACRO_ODDS_START + "\n" + payloadJson + "\n          " + MACRO_ODDS_END;
  const existing = htmlText.slice(sIdx, eIdx + MACRO_ODDS_END.length);
  if (existing === nextBlock) {
    return { changed: false, updatedText: htmlText, snapshot: safeSnap };
  }
  const updatedText = htmlText.slice(0, sIdx) + nextBlock + htmlText.slice(eIdx + MACRO_ODDS_END.length);
  return { changed: true, updatedText, snapshot: safeSnap };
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
  let count = 0;
  while ((m = re.exec(htmlText)) !== null) {
    count += 1;
    new vm.Script(m[1], { filename: "inline-script-" + count + ".js" });
  }
  if (count === 0) throw new Error("Safety gate failed: no inline script blocks found");
  return true;
}

/**
 * Drop-in cached server handler for local serve-dashboard.cjs GET /api/markets/macro-odds (post-PR #3320).
 */
function createMacroOddsRouteHandler(opts) {
  const ttlMs = Math.max(60000, Number((opts && opts.cacheTtlMs) || 15 * 60 * 1000));
  let cached = null;
  let cachedAt = 0;
  let inFlight = null;

  function buildFailClosedPayload(errs) {
    return {
      ok: false,
      available: false,
      cached: false,
      isForecast: false,
      asOfDate: new Date().toISOString().slice(0, 10),
      source: "Polymarket Gamma Public Search (zero-key)",
      framing: "Market-implied prices from open prediction markets — not forecasts or investment advice.",
      markets: [],
      reason: "Polymarket macro odds currently unavailable (fail-closed).",
      errors: Array.isArray(errs) ? errs.slice(0, 6).map((e) => sanitizeOddsStr(e, 120)) : [],
    };
  }

  return async function getMacroOddsPayload() {
    const nowMs = Date.now();
    if (cached && nowMs - cachedAt < ttlMs) {
      return Object.assign({ cached: true }, cached);
    }
    if (inFlight) {
      return inFlight;
    }
    inFlight = (async () => {
      try {
        const res = await fetchLivePolymarketMacroOdds(opts);
        if (res && res.ok) {
          cached = res;
          cachedAt = Date.now();
          return Object.assign({ cached: false }, res);
        }
        if (cached) {
          return Object.assign({ cached: true, stale: true }, cached);
        }
        return buildFailClosedPayload(res && res.errors);
      } catch (err) {
        if (cached) {
          return Object.assign({ cached: true, stale: true }, cached);
        }
        return buildFailClosedPayload([
          err && err.message ? err.message : String(err || "fetch failed"),
        ]);
      } finally {
        inFlight = null;
      }
    })();
    return inFlight;
  };
}

async function runWriteHtml(htmlPath, jsonOutPath, opts) {
  const absHtml = path.resolve(htmlPath);
  const src = fs.readFileSync(absHtml, "utf8");
  const live = await fetchLivePolymarketMacroOdds(opts);
  if (!live.ok) {
    return Object.assign({ mode: "write-html", changed: false, target: absHtml }, live);
  }
  const inj = injectMacroOddsIntoHtml(src, live);
  verifyHtmlSafety(inj.updatedText);
  if (inj.changed) {
    fs.writeFileSync(absHtml, inj.updatedText, "utf8");
  }
  if (jsonOutPath) {
    const absJson = path.resolve(jsonOutPath);
    const payload = JSON.stringify(inj.snapshot, null, 2) + "\n";
    if (!fs.existsSync(absJson) || fs.readFileSync(absJson, "utf8") !== payload) {
      fs.writeFileSync(absJson, payload, "utf8");
    }
  }
  return Object.assign({ mode: "write-html", changed: inj.changed, target: absHtml }, live);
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
    fetchLivePolymarketMacroOdds()
      .then((res) => {
        console.log(JSON.stringify(res, null, 2));
        process.exit(res.ok ? 0 : 1);
      })
      .catch((err) => {
        console.error(err && err.message ? err.message : String(err));
        process.exit(1);
      });
  } else {
    console.log(JSON.stringify({ mode: "dry-run", queries: DEFAULT_MACRO_QUERIES }, null, 2));
  }
}

module.exports = {
  MACRO_ODDS_START,
  MACRO_ODDS_END,
  DEFAULT_MACRO_QUERIES,
  sanitizeOddsStr,
  extractActiveMarketsFromGamma,
  buildMacroOddsSnapshot,
  fetchLivePolymarketMacroOdds,
  injectMacroOddsIntoHtml,
  verifyHtmlSafety,
  createMacroOddsRouteHandler,
  runWriteHtml,
};
