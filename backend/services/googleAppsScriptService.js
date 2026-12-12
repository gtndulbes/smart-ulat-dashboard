/**
 * ============================================================
 * googleAppsScriptService.js
 * ------------------------------------------------------------
 * Service untuk komunikasi dengan Google Apps Script Web App.
 *
 * Fitur:
 *   - POST JSON (appendRow) dengan retry + exponential backoff
 *   - GET JSON (readSheet) dengan redirect handling
 *   - Deteksi auth-redirect (deployment bukan anonim) → fail fast
 *   - Deteksi 405 (POST ke halaman login) → fail fast
 *   - Klasifikasi error permanen vs transien (retry hanya transien)
 *   - GAS 2-step flow: POST /exec → 302 → GET googleusercontent
 *     (user_content_key single-use, HARUS di-fetch via GET)
 *   - Simulation mode support
 * ============================================================
 */

'use strict';

const https = require('https');
const http = require('http');
const { URL } = require('url');

const config = require('../config/config');
const logger = require('../utils/logger');

const log = logger.scope('GAS');

// ============================================================
// Stats
// ============================================================
const stats = {
  sent: 0,
  success: 0,
  failed: 0,
  timeouts: 0,
  retries: 0,
  reads: 0,
  redirects: 0,
  lastSuccessAt: null,
  lastErrorAt: null,
  lastErrorMessage: null,
  consecutiveFails: 0
};

// ============================================================
// Redirect classification helpers
// ============================================================

/**
 * Redirect ke halaman login Google → deployment GAS BUKAN anonim.
 * Penyebab: "Execute as" ≠ "Me", atau "Who has access" ≠ "Anyone".
 */
function _isAuthRedirect(location) {
  if (!location) return false;
  const loc = location.toLowerCase();
  return (
    loc.includes('accounts.google.com') ||
    loc.includes('/servicelogin') ||
    loc.includes('/signin') ||
    loc.includes('/consent')
  );
}

/**
 * Redirect GAS data — hasil doPost() di-fetch dari endpoint ini.
 * WAJIB di-follow dengan GET, bukan POST.
 *
 * Pola: POST /exec → 302 → script.googleusercontent.com/macros/echo?user_content_key=...
 * Endpoint googleusercontent hanya menerima GET dengan user_content_key (single-use).
 */
function _isGASDataRedirect(location) {
  if (!location) return false;
  const loc = location.toLowerCase();
  return (
    loc.includes('script.googleusercontent.com') ||
    loc.includes('googleusercontent.com/macros/')
  );
}

/**
 * Bangun error "permanen" — retry tidak akan menolong.
 */
function _permanentError(msg) {
  const err = new Error(msg);
  err.permanent = true;
  return err;
}

// ============================================================
// POST JSON
// ------------------------------------------------------------
// Alur GAS:
//   1. POST /exec (dengan body JSON) → 302
//   2. GET <redirect-location>      → 200 + JSON hasil doPost()
//
// Kalau redirect-nya ke googleusercontent.com, kita WAJIB pakai
// GET. Kalau pakai POST, googleusercontent akan balas HTML error
// (ppConfig / 405 / 411).
// ============================================================
function postJSON(url, body, timeoutMs, depth = 0) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); }
    catch { return reject(_permanentError('URL tidak valid: ' + url)); }

    const lib = parsed.protocol === 'https:' ? https : http;
    const payload = JSON.stringify(body);

    const options = {
      method: 'POST',
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
        'User-Agent': 'SmartUlat-Backend/1.0'
      },
      timeout: timeoutMs
    };

    const req = lib.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        const status = res.statusCode;
        const location = res.headers.location;

        // ─── Redirect handling ───────────────────────────────
        if (status >= 300 && status < 400 && location) {
          stats.redirects += 1;

          // ❌ Auth redirect → deployment bukan anonim. Fail fast.
          if (_isAuthRedirect(location)) {
            return reject(_permanentError(
              'GAS_DEPLOYMENT_NOT_ANONYMOUS: Redirect ke login Google. ' +
              'Fix: Manage deployments → Execute as = "Me", Who has access = "Anyone". ' +
              `Location: ${location.slice(0, 100)}`
            ));
          }

          // ✅ GAS data redirect → follow dengan GET (BUKAN POST!)
          // googleusercontent.com/macros/echo hanya menerima GET.
          // user_content_key single-use; POST/retry akan ditolak.
          if (_isGASDataRedirect(location)) {
            if (depth >= 3) {
              return reject(_permanentError(
                `Terlalu banyak redirect GAS data (${depth}). Kemungkinan loop.`
              ));
            }
            return getJSON(location, timeoutMs, depth + 1)
              .then(resolve).catch(reject);
          }

          // ⚠️ Redirect lain — follow dengan POST, max 3x
          if (depth >= 3) {
            return reject(_permanentError(
              `Terlalu banyak redirect (${depth}): ${location.slice(0, 100)}`
            ));
          }
          return postJSON(location, body, timeoutMs, depth + 1)
            .then(resolve).catch(reject);
        }

        // ─── 405: POST ditolak ───────────────────────────────
        if (status === 405) {
          return reject(_permanentError(
            'GAS_405: POST ditolak. Kemungkinan: ' +
            '(1) deployment bukan anonim, ' +
            '(2) URL pakai /dev bukan /exec, ' +
            '(3) URL dari "Test deployment" bukan "Manage deployments". ' +
            `Body: ${data.slice(0, 120)}`
          ));
        }

        // ─── 4xx lain: permanen (kecuali 408/429) ────────────
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          return reject(_permanentError(
            `HTTP ${status}: ${data.slice(0, 200)}`
          ));
        }

        // ─── 5xx atau status aneh: transien (boleh retry) ────
        if (status < 200 || status >= 300) {
          return reject(new Error(`HTTP ${status}: ${data.slice(0, 200)}`));
        }

        // ─── Sukses: parse JSON ──────────────────────────────
        try { resolve(JSON.parse(data)); }
        catch {
          reject(_permanentError(
            'Response bukan JSON: ' + data.slice(0, 200)
          ));
        }
      });
    });

    req.on('timeout', () => {
      const err = new Error(`Timeout ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
      reject(err);
    });
    req.on('error', reject);
    req.write(payload);
    req.end();
  });
}

// ============================================================
// GET JSON
// ------------------------------------------------------------
// Dipakai untuk:
//   1. readSheet() query langsung
//   2. fetch hasil doPost() setelah redirect (user_content_key)
// ============================================================
function getJSON(url, timeoutMs, depth = 0) {
  return new Promise((resolve, reject) => {
    let parsed;
    try { parsed = new URL(url); }
    catch { return reject(_permanentError('URL tidak valid: ' + url)); }

    const lib = parsed.protocol === 'https:' ? https : http;

    const options = {
      method: 'GET',
      hostname: parsed.hostname,
      port: parsed.port || (parsed.protocol === 'https:' ? 443 : 80),
      path: parsed.pathname + parsed.search,
      headers: { 'User-Agent': 'SmartUlat-Backend/1.0' },
      timeout: timeoutMs
    };

    const req = lib.request(options, (res) => {
      let data = '';
      res.on('data', (chunk) => { data += chunk; });
      res.on('end', () => {
        const status = res.statusCode;
        const location = res.headers.location;

        // ─── Redirect handling ───────────────────────────────
        if (status >= 300 && status < 400 && location) {
          stats.redirects += 1;

          if (_isAuthRedirect(location)) {
            return reject(_permanentError(
              'GAS_DEPLOYMENT_NOT_ANONYMOUS (GET): Redirect ke login Google. ' +
              'Fix: Manage deployments → Execute as = "Me", Who has access = "Anyone". ' +
              `Location: ${location.slice(0, 100)}`
            ));
          }
          if (depth >= 3) {
            return reject(_permanentError(
              `Terlalu banyak redirect (${depth}): ${location.slice(0, 100)}`
            ));
          }
          // GET → GET (aman untuk semua redirect)
          return getJSON(location, timeoutMs, depth + 1)
            .then(resolve).catch(reject);
        }

        // ─── 4xx: permanen (kecuali 408/429) ─────────────────
        if (status >= 400 && status < 500 && status !== 408 && status !== 429) {
          return reject(_permanentError(
            `HTTP ${status}: ${data.slice(0, 200)}`
          ));
        }

        // ─── 5xx atau aneh: transien ─────────────────────────
        if (status < 200 || status >= 300) {
          return reject(new Error(`HTTP ${status}: ${data.slice(0, 200)}`));
        }

        // ─── Sukses: parse JSON ──────────────────────────────
        try { resolve(JSON.parse(data)); }
        catch {
          reject(_permanentError(
            'Response bukan JSON: ' + data.slice(0, 200)
          ));
        }
      });
    });

    req.on('timeout', () => {
      const err = new Error(`Timeout ${timeoutMs}ms`);
      err.code = 'ETIMEDOUT';
      req.destroy(err);
      reject(err);
    });
    req.on('error', reject);
    req.end();
  });
}

// ============================================================
// appendRow
// ------------------------------------------------------------
// Retry loop dengan backoff eksponensial. Error permanen
// (auth-redirect, 4xx, 405) langsung break — tidak retry.
// ============================================================
async function appendRow(sheetName, row, opts = {}) {
  if (!config.gas.enabled) {
    return { success: false, skipped: true, reason: 'GAS_WEB_APP_URL belum diisi' };
  }

  if (config.simulationMode) {
    log.debug(`[SIM] POST GAS (${sheetName}): ${row.length} kolom`);
    return { success: true, simulated: true, sheet: sheetName };
  }

  const maxRetries = opts.maxRetries ?? config.gas.maxRetries ?? 3;
  const retryDelayMs = opts.retryDelayMs ?? config.gas.retryDelayMs ?? 2000;
  const timeoutMs = config.gas.timeoutMs ?? 15000;

  const body = {
    token: config.gas.webAppToken || '',
    sheet: sheetName,
    action: 'append',
    row
  };

  stats.sent += 1;
  let lastErr = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      const resp = await postJSON(config.gas.webAppUrl, body, timeoutMs);

      if (resp && resp.success === true) {
        stats.success += 1;
        stats.consecutiveFails = 0;
        stats.lastSuccessAt = new Date().toISOString();
        if (attempt > 0) stats.retries += attempt;
        return { success: true, sheet: sheetName, response: resp };
      }

      // GAS balas success:false — biasanya error validasi
      // (token salah, row bukan array, sheet tidak ada). Permanen.
      lastErr = _permanentError(resp?.error || 'GAS balas success:false');
      break;

    } catch (err) {
      lastErr = err;

      // Cek timeout untuk stats
      if (err.code === 'ETIMEDOUT' || /timeout/i.test(err.message)) {
        stats.timeouts += 1;
      }

      // ═══ Error permanen → JANGAN retry ═══
      if (err.permanent === true) {
        log.error(`✗ GAS error PERMANEN (skip retry): ${err.message}`);
        break;
      }

      // ═══ Error transien → retry dengan backoff ═══
      if (attempt < maxRetries) {
        stats.retries += 1;
        const delay = retryDelayMs * Math.pow(2, attempt);
        log.warn(
          `GAS retry ${attempt + 1}/${maxRetries} (${err.message}) in ${delay}ms`
        );
        await new Promise((r) => setTimeout(r, delay));
      }
    }
  }

  stats.failed += 1;
  stats.consecutiveFails += 1;
  stats.lastErrorAt = new Date().toISOString();
  stats.lastErrorMessage = lastErr ? lastErr.message : 'unknown';
  log.error(`✗ GAS appendRow gagal: ${stats.lastErrorMessage}`);

  return { success: false, sheet: sheetName, error: stats.lastErrorMessage };
}

// ============================================================
// readSheet — query ke GAS
// ------------------------------------------------------------
// @param {object} opts — { sheet, limit, offset, from, to, search }
// ============================================================
async function readSheet(opts = {}) {
  const sheet = opts.sheet || 'Log';
  const limit = Math.max(1, Math.min(opts.limit || 100, 1000));
  const offset = Math.max(0, opts.offset || 0);
  const from = opts.from || '';
  const to = opts.to || '';
  const search = opts.search || '';

  // ─── Guard: GAS belum dikonfigurasi ───
  if (!config.gas.enabled) {
    log.debug('readSheet: GAS belum dikonfigurasi — return empty');
    return {
      success: true,
      sheet,
      headers: [],
      rows: [],
      total: 0,
      offset,
      limit,
      hasMore: false,
      empty: true,
      reason: 'GAS_WEB_APP_URL belum diisi'
    };
  }

  // ─── Simulation mode ───
  if (config.simulationMode) {
    log.debug('readSheet: SIMULATION_MODE — return empty (no dummy)');
    return {
      success: true,
      sheet,
      headers: [],
      rows: [],
      total: 0,
      offset,
      limit,
      hasMore: false,
      empty: true,
      reason: 'SIMULATION_MODE aktif'
    };
  }

  // ─── GET request ke GAS ───
  const params = new URLSearchParams({
    action: 'read',
    token: config.gas.webAppToken || '',
    sheet,
    limit: String(limit),
    offset: String(offset),
    from,
    to,
    search
  });

  const url = `${config.gas.webAppUrl}?${params.toString()}`;

  try {
    stats.reads += 1;
    const resp = await getJSON(url, config.gas.timeoutMs || 15000);

    if (!resp || resp.success !== true) {
      return { success: false, error: resp?.error || 'GAS balas success:false' };
    }

    return {
      success: true,
      sheet: resp.sheet,
      headers: resp.headers || [],
      rows: resp.rows || [],
      total: resp.total || 0,
      offset: resp.offset || offset,
      limit: resp.limit || limit,
      hasMore: Boolean(resp.hasMore)
    };
  } catch (err) {
    log.error('readSheet error:', err.message);
    return { success: false, error: err.message };
  }
}

// ============================================================
// ping
// ============================================================
async function ping() {
  if (!config.gas.enabled) {
    return { ok: false, error: 'GAS_WEB_APP_URL belum diisi' };
  }
  try {
    const url = `${config.gas.webAppUrl}?action=ping`;
    const resp = await getJSON(url, 8000);
    return { ok: true, response: resp };
  } catch (err) {
    return { ok: false, error: err.message };
  }
}

// ============================================================
// getStats
// ============================================================
function getStats() {
  return {
    ...stats,
    enabled: config.gas.enabled,
    urlConfigured: Boolean(config.gas.webAppUrl),
    tokenConfigured: Boolean(config.gas.webAppToken)
  };
}

// ============================================================
// Export
// ============================================================
module.exports = {
  appendRow,
  readSheet,
  ping,
  getStats
};