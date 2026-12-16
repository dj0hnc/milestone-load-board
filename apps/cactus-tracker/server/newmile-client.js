'use strict';
/*
 * Server-side NewMile MCP client for the Cactus Tracker.
 *
 * Trimmed from the desktop's mcp-client.js (verified live against app.newmile.com
 * 2026-06-10): OAuth 2.1 with RFC 8414 discovery + RFC 7591 dynamic registration +
 * PKCE, MCP streamable HTTP where tool responses arrive on an SSE stream that stays
 * open (read incrementally, resolve on our id, abort).
 *
 * The interactive step is WEB based instead of an Electron window: routes.js sends
 * the phone/browser to beginAuth().authUrl and NewMile redirects back to
 * <publicBase>/cactus-tracker/api/newmile/callback, which calls finishAuth().
 * After the first sign-in the refresh token keeps the server connected unattended.
 */
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const PROTOCOL_VERSION = '2025-06-18';
const DEFAULT_SCOPES = 'mcp:read mcp:write claudeai';

function b64url(buf) {
  return buf.toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

class NewMileClient {
  constructor(opts) {
    this.cfg = opts.config || {};
    this.mcpUrl = this.cfg.mcpUrl || 'https://app.newmile.com/mcp';
    this.origin = new URL(this.mcpUrl).origin;
    this.tokenPath = opts.tokenPath || path.join(__dirname, '..', 'data', 'newmile-tokens.json');
    this.onLog = opts.onLog || (() => {});
    const saved = this._load();
    this.tokens = saved.tokens || null;
    this.clientId = (this.cfg.oauth && this.cfg.oauth.clientId) || saved.clientId || null;
    this.clientSecret = saved.clientSecret || null;
    this.meta = null;
    this.sessionId = null;
    this.connected = false;
    this.lastError = null;
    this.profile = null;
    this._pending = new Map(); // state -> { verifier, redirectUri, at }
    this._refreshing = null;
    // remote diagnostics (shown by /api/health only with the machine key; never holds tokens)
    this.diag = { bootAt: new Date().toISOString(), refreshOk: 0, lastRefreshOk: null, refreshFails: 0, lastRefreshFail: null, diskHeals: 0, lastDiskHeal: null };
  }

  log(s) { try { this.onLog(String(s)); } catch (e) {} }

  status() {
    return {
      connected: this.connected,
      hasToken: !!(this.tokens && this.tokens.access_token),
      hasRefresh: !!(this.tokens && this.tokens.refresh_token),
      user: (this.profile && (this.profile.name || this.profile.user_name || this.profile.email)) || null,
      lastError: this.lastError
    };
  }

  // ---------- persistence ----------
  _load() {
    try { return JSON.parse(fs.readFileSync(this.tokenPath, 'utf8')) || {}; } catch (e) { return {}; }
  }
  _persist() {
    try { fs.mkdirSync(path.dirname(this.tokenPath), { recursive: true }); } catch (e) {}
    try {
      fs.writeFileSync(this.tokenPath, JSON.stringify({ tokens: this.tokens, clientId: this.clientId, clientSecret: this.clientSecret }, null, 2));
    } catch (e) { this.log('persist failed: ' + e.message); }
  }

  // ---------- OAuth ----------
  async _discover() {
    if (this.meta) return;
    let asBase = this.origin;
    try {
      const prm = await fetch(this.origin + '/.well-known/oauth-protected-resource', { headers: { Accept: 'application/json' } });
      if (prm.ok) {
        const j = await prm.json();
        if (Array.isArray(j.authorization_servers) && j.authorization_servers[0]) {
          asBase = j.authorization_servers[0].replace(/\/$/, '');
        }
      }
    } catch (e) { /* fall through */ }
    for (const u of [asBase + '/.well-known/oauth-authorization-server', asBase + '/.well-known/openid-configuration']) {
      try {
        const r = await fetch(u, { headers: { Accept: 'application/json' } });
        if (r.ok) { this.meta = await r.json(); this.log('discovered AS at ' + u); return; }
      } catch (e) { /* next */ }
    }
    // verified fallback endpoints
    this.meta = {
      authorization_endpoint: this.origin + '/oauth/authorize',
      token_endpoint: this.origin + '/oauth/token',
      registration_endpoint: this.origin + '/oauth/register'
    };
    this.log('discovery failed; using known NewMile endpoints');
  }

  _scopes() {
    const o = this.cfg.oauth || {};
    if (o.scopes) return o.scopes;
    if (this.meta && Array.isArray(this.meta.scopes_supported)) return this.meta.scopes_supported.join(' ');
    return DEFAULT_SCOPES;
  }

  async _registerClient(redirectUri) {
    if (this.clientId) return;
    if (!this.meta.registration_endpoint) throw new Error('No dynamic registration and no oauth.clientId configured.');
    const r = await fetch(this.meta.registration_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        client_name: 'Cactus Truck Tracker',
        redirect_uris: [redirectUri],
        grant_types: ['authorization_code', 'refresh_token'],
        response_types: ['code'],
        token_endpoint_auth_method: 'client_secret_post',
        scope: this._scopes(),
        application_type: 'web'
      })
    });
    if (!r.ok) throw new Error('Dynamic client registration failed: ' + r.status + ' ' + (await r.text()));
    const j = await r.json();
    this.clientId = j.client_id;
    this.clientSecret = j.client_secret || null;
    this._persist();
    this.log('registered client_id ' + this.clientId);
  }

  // Step 1 of the web sign-in: build the authorize URL for a browser redirect.
  async beginAuth(redirectUri) {
    await this._discover();
    // (2026-12-15) FRESH client on every sign-in, same as the board (web-client.js, 2026-11-09):
    // a saved client can go stale on NewMile's side and then the sign-in page answers
    // "invalid_client" forever. The fresh client is only adopted when the sign-in completes, so
    // an abandoned sign-in never breaks the current tokens' refresh.
    const fixedId = this.cfg.oauth && this.cfg.oauth.clientId;
    let fresh = null;
    if (!fixedId && this.meta.registration_endpoint) {
      const keep = { id: this.clientId, secret: this.clientSecret };
      this.clientId = null; this.clientSecret = null;
      try { await this._registerClient(redirectUri); fresh = { id: this.clientId, secret: this.clientSecret }; }
      finally { this.clientId = keep.id; this.clientSecret = keep.secret; this._persist(); }
    } else {
      await this._registerClient(redirectUri);
    }
    const verifier = b64url(crypto.randomBytes(32));
    const challenge = b64url(crypto.createHash('sha256').update(verifier).digest());
    const state = b64url(crypto.randomBytes(16));
    this._pending.set(state, { verifier, redirectUri, at: Date.now(), client: fresh });
    // drop stale attempts (10 min)
    for (const [k, v] of this._pending) if (Date.now() - v.at > 600000) this._pending.delete(k);
    const p = new URLSearchParams({
      response_type: 'code', client_id: (fresh && fresh.id) || this.clientId, redirect_uri: redirectUri,
      state, scope: this._scopes(), code_challenge: challenge, code_challenge_method: 'S256'
    });
    return { authUrl: this.meta.authorization_endpoint + '?' + p.toString(), state };
  }

  // Step 2: NewMile redirected back with ?code&state.
  async finishAuth(query) {
    if (query.error) throw new Error('Authorization denied: ' + (query.error_description || query.error));
    const pend = this._pending.get(query.state);
    if (!pend) throw new Error('OAuth state mismatch or expired — start the sign-in again.');
    this._pending.delete(query.state);
    if (!query.code) throw new Error('No authorization code returned from NewMile.');
    const prevClient = { id: this.clientId, secret: this.clientSecret };
    if (pend.client && pend.client.id) { this.clientId = pend.client.id; this.clientSecret = pend.client.secret || null; }
    const p = this._tokenAuthParams(new URLSearchParams({
      grant_type: 'authorization_code', code: query.code,
      redirect_uri: pend.redirectUri, code_verifier: pend.verifier
    }));
    const r = await fetch(this.meta.token_endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
      body: p.toString()
    });
    if (!r.ok) {
      // sign-in did not complete: keep the client the saved tokens belong to
      this.clientId = prevClient.id; this.clientSecret = prevClient.secret;
      throw new Error('Token exchange failed: ' + r.status + ' ' + (await r.text()));
    }
    this._storeTokenResponse(await r.json());
    await this._initializeSession();
    await this._loadProfile();
    this.connected = true;
    this.lastError = null;
    this.log('connected to NewMile as ' + (this.status().user || '?'));
    return this.status();
  }

  // Silent resume with the saved refresh token — used at boot and by the cron jobs.
  async resume() {
    if (!(this.tokens && (this.tokens.refresh_token || Date.now() < (this.tokens.expires_at || 0)))) return null;
    try {
      await this._initializeSession();
      await this._loadProfile();
      this.connected = true;
      return this.status();
    } catch (e) {
      this.log('silent resume failed: ' + (e.message || e));
      return null;
    }
  }

  disconnect() {
    this.tokens = null; this.sessionId = null; this.connected = false; this.profile = null;
    this._persist(); // keeps clientId/secret so reconnect is one tap
    return this.status();
  }

  _tokenAuthParams(p) {
    p.set('client_id', this.clientId || '');
    if (this.clientSecret) p.set('client_secret', this.clientSecret);
    return p;
  }

  _storeTokenResponse(j) {
    const expires_at = Date.now() + ((j.expires_in || 3600) - 90) * 1000;
    this.tokens = {
      access_token: j.access_token,
      refresh_token: j.refresh_token || (this.tokens && this.tokens.refresh_token) || null,
      expires_at, token_type: j.token_type || 'Bearer'
    };
    this._persist();
  }

  async _ensureToken() {
    if (this._tokenFresh()) return;
    // single flight: many jobs hit the expiry at once; ONE refresh, everyone waits for it
    if (!this._refreshing) this._refreshing = this._refreshOnce().finally(() => { this._refreshing = null; });
    return this._refreshing;
  }

  _tokenFresh() {
    return !!(this.tokens && this.tokens.access_token && Date.now() < this.tokens.expires_at);
  }

  // (2026-12-16) The tracker dropped NewMile every day at the token's expiry while the saved file
  // still held GOOD tokens (a restart reconnected by itself): the copy in memory had gone stale.
  // So before giving up, look at the saved file — if it holds newer tokens, use those.
  _adoptDiskTokens() {
    const saved = this._load();
    const st = saved && saved.tokens;
    if (!(st && (st.refresh_token || st.access_token))) return false;
    const mem = this.tokens || {};
    if (st.access_token === mem.access_token && st.refresh_token === mem.refresh_token) return false;
    if (!((st.expires_at || 0) > (mem.expires_at || 0))) return false; // only ever move FORWARD
    this.tokens = st;
    if (!(this.cfg.oauth && this.cfg.oauth.clientId) && saved.clientId) {
      this.clientId = saved.clientId; this.clientSecret = saved.clientSecret || null;
    }
    this.diag.diskHeals++; this.diag.lastDiskHeal = new Date().toISOString();
    this.log('saved tokens are newer than the ones in memory - using the saved ones');
    return true;
  }

  async _refreshOnce() {
    if (this._adoptDiskTokens() && this._tokenFresh()) return;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (!(this.tokens && this.tokens.refresh_token)) break;
      // NewMile already said this exact refresh token is dead: do not ask again every few
      // seconds (every job retries on its own). One new try every 5 minutes is plenty.
      if (this._deadRt === this.tokens.refresh_token && Date.now() - this._deadAt < 5 * 60 * 1000) break;
      await this._discover();
      const p = this._tokenAuthParams(new URLSearchParams({
        grant_type: 'refresh_token', refresh_token: this.tokens.refresh_token
      }));
      const r = await fetch(this.meta.token_endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded', Accept: 'application/json' },
        body: p.toString()
      });
      if (r.ok) { this._storeTokenResponse(await r.json()); this.diag.refreshOk++; this.diag.lastRefreshOk = new Date().toISOString(); return; }
      let why = '';
      try { why = String(await r.text()).replace(/\s+/g, ' ').slice(0, 160); } catch (e) {}
      this.diag.refreshFails++;
      this.diag.lastRefreshFail = { at: new Date().toISOString(), status: r.status, why };
      this.log('refresh failed: ' + r.status + ' ' + why);
      if (r.status === 400 || r.status === 401) { this._deadRt = this.tokens.refresh_token; this._deadAt = Date.now(); }
      if (!this._adoptDiskTokens()) break;      // nothing newer saved: really signed out
      if (this._tokenFresh()) return;           // saved copy is still good
    }
    this.connected = false;
    throw new Error('NOT_CONNECTED');
  }

  // ---------- MCP transport (SSE stream stays open after the response — abort after our id) ----------
  // Retry REJECTED calls (429 = too many calls this minute, 5xx, aborted/network) with 2s/4s/8s
  // back-off, same as the board's mcp-client. A rejected call never executed, so retrying cannot
  // double-apply anything. 2026-09-13: Juan changed 927's trailer → first click "error", second OK.
  async _rpc(method, params, opts) {
    opts = opts || {};
    for (let attempt = 0; ; attempt++) {
      try { return await this._rpcOnce(method, params, opts); }
      catch (e) {
        const m = String((e && e.message) || '');
        const transient = /failed:\s*(429|502|503|504)\b/.test(m) || /aborted|ECONNRESET|ETIMEDOUT|fetch failed|socket hang up/i.test(m);
        if (!transient || opts.notification || attempt >= 3) throw e;
        const waitMs = 2000 * Math.pow(2, attempt);
        this.log('NewMile ' + (/429/.test(m) ? 'rate limit (429)' : 'transient error') + ' — waiting ' + (waitMs / 1000) + 's, retry ' + (attempt + 1) + '/3 for ' + method);
        await new Promise(res => setTimeout(res, waitMs));
      }
    }
  }
  async _rpcOnce(method, params, opts) {
    opts = opts || {};
    await this._ensureToken();
    const isNotification = !!opts.notification;
    const id = isNotification ? null : crypto.randomUUID();
    const body = { jsonrpc: '2.0', method, params };
    if (!isNotification) body.id = id;

    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
      'Authorization': 'Bearer ' + this.tokens.access_token,
      'MCP-Protocol-Version': PROTOCOL_VERSION
    };
    if (this.sessionId) headers['Mcp-Session-Id'] = this.sessionId;

    const ac = new AbortController();
    const timer = setTimeout(() => { try { ac.abort(); } catch (e) {} }, opts.timeoutMs || 90000);
    try {
      const r = await fetch(this.mcpUrl, { method: 'POST', headers, body: JSON.stringify(body), signal: ac.signal });
      const sid = r.headers.get('mcp-session-id');
      if (sid) this.sessionId = sid;
      if (r.status === 401) { this.connected = false; this.sessionId = null; throw new Error('NOT_CONNECTED'); }
      if (!r.ok) throw new Error('MCP ' + method + ' failed: ' + r.status + ' ' + (await r.text()));
      if (isNotification) { try { ac.abort(); } catch (e) {} return null; }

      const ct = r.headers.get('content-type') || '';
      let msg;
      if (!ct.includes('text/event-stream')) {
        msg = await r.json();
      } else {
        const reader = r.body.getReader();
        const dec = new TextDecoder();
        let buf = '';
        outer:
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          buf += dec.decode(value, { stream: true });
          let idx;
          while ((idx = buf.indexOf('\n\n')) >= 0) {
            const chunk = buf.slice(0, idx); buf = buf.slice(idx + 2);
            const datas = chunk.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim());
            for (const d of datas) {
              try {
                const o = JSON.parse(d);
                if (o.id === id || o.error) { msg = o; break outer; }
              } catch (e) {}
            }
          }
        }
        try { ac.abort(); } catch (e) {}
      }
      if (!msg) throw new Error('Empty MCP response for ' + method);
      if (msg.error) throw new Error('MCP error (' + method + '): ' + (msg.error.message || JSON.stringify(msg.error)));
      return msg.result;
    } catch (e) {
      if (e && e.name === 'AbortError') throw new Error('MCP ' + method + ' timed out');
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async _initializeSession() {
    this.sessionId = null;
    await this._rpc('initialize', {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'CactusTracker', version: '1.0.0' }
    }, { timeoutMs: 30000 });
    try { await this._rpc('notifications/initialized', {}, { notification: true, timeoutMs: 10000 }); } catch (e) {}
  }

  async callTool(name, args) {
    const res = await this._rpc('tools/call', { name, arguments: args || {} });
    if (res && res.isError) {
      const t = Array.isArray(res.content) ? (res.content.find(c => c.type === 'text') || {}).text : '';
      throw new Error('Tool ' + name + ' error: ' + (t || 'unknown'));
    }
    if (res && res.structuredContent) return res.structuredContent;
    if (res && Array.isArray(res.content)) {
      const t = res.content.find(c => c.type === 'text');
      if (t) { try { return JSON.parse(t.text); } catch (e) { return t.text; } }
    }
    return res;
  }

  async _loadProfile() {
    try { this.profile = await this.callTool('get_user_profile', {}); } catch (e) { this.profile = null; }
    return this.profile;
  }

  // ---------- read helpers (same verified shapes as the desktop) ----------
  // OJO: NewMile trae ~1,500 trucks en total. El tope viejo de 10 páginas (1,000) dejaba
  // fuera cientos — entre ellos ICs de CKJ que jamás llegaban al board. 40 páginas cubren
  // 4,000 con margen; el corte real lo pone total_pages.
  async listTrucksAll() {
    let rows = [], page = 1, totalPages = 1;
    do {
      const r = await this.callTool('list_resources', { resource_type: 'truck', filters: { page, page_size: 100 } });
      rows = rows.concat((r && (r.trucks || r.results || r.rows)) || []);
      totalPages = (r && (r.total_pages || r.pages)) || 1;
      page++;
    } while (page <= totalPages && page <= 40);
    return rows;
  }

  // Búsqueda puntual por número/nombre — para dar de alta un truck nuevo al momento.
  async findTrucks(q) {
    const r = await this.callTool('list_resources', { resource_type: 'truck', filters: { search: String(q), page_size: 20 } });
    return (r && (r.trucks || r.results || r.rows)) || [];
  }

  // Trucks de UNA flota, filtrado en el servidor (2 páginas para CKJ en vez de 15).
  async listTrucksByFleet(fleetId) {
    let rows = [], page = 1, totalPages = 1;
    do {
      const r = await this.callTool('list_resources', { resource_type: 'truck', filters: { fleet_id: fleetId, page, page_size: 100 } });
      rows = rows.concat((r && (r.trucks || r.results || r.rows)) || []);
      totalPages = (r && (r.total_pages || r.pages)) || 1;
      page++;
    } while (page <= totalPages && page <= 20);
    return rows;
  }

  // Today's orders + their assignments → trucks already planned in NewMile (covered even
  // before their first load lands). Same shapes the desktop uses for its full-day refresh.
  async listOrdersAllPages(dateISO) {
    let rows = [], page = 1, totalPages = 1;
    do {
      const r = await this.callTool('list_resources', {
        resource_type: 'order',
        filters: { order_date_from: dateISO, order_date_to: dateISO, page, page_size: 100 }
      });
      rows = rows.concat((r && (r.orders || r.results || r.rows)) || []);
      totalPages = (r && (r.total_pages || r.pages)) || 1;
      page++;
    } while (page <= totalPages && page <= 5);
    return rows;
  }

  // Cargas de una orden — para saber en qué va la carga EN CURSO de cada truck.
  async loadsForOrder(orderId) {
    const r = await this.callTool('list_resources', { resource_type: 'load', filters: { order_id: orderId, page_size: 100 } });
    return (r && (r.loads || r.results || r.rows)) || [];
  }

  async orderAssignments(orderId) {
    const r = await this.callTool('list_resources', {
      resource_type: 'order_assignment',
      filters: { order_id: orderId, page_size: 100 }
    });
    return (r && (r.order_assignments || r.assignments || r.results || r.rows)) || [];
  }

  // Órdenes del día CON sus asignaciones (para el panel de despacho).
  async ordersForDate(dateISO) {
    const orders = await this.listOrdersAllPages(dateISO);
    const assigns = await this._pool(orders, 3, (o) => this.orderAssignments(o.id));   // 6 -> 3: leave NewMile room for the board
    return orders.map((o, i) => ({ order: o, assignments: assigns[i] || [] }));
  }

  async callUtility(name, args) {
    return this.callTool('call_utility', { utility_name: name, args: args || {} });
  }

  // Crea asignaciones en lote (nacen en DRAFT) y las confirma (draft → pending, visibles
  // para los drivers). entries: [{order_id, truck_id, load_limit?}]. Shapes verificados
  // contra list_utilities en vivo (8/10/26).
  async bulkCreateAssignments(entries, defaults) {
    return this.callUtility('bulk_create_assignments', Object.assign({ assignments: entries }, defaults || {}));
  }
  async confirmAssignments(ids) {
    return this.callUtility('confirm_assignments', { order_assignment_ids: ids });
  }
  async deleteAssignment(id) {
    return this.callTool('delete_resource', { resource_type: 'order_assignment', id });
  }

  async _pool(items, limit, fn) {
    const out = new Array(items.length); let i = 0;
    const workers = Array.from({ length: Math.min(limit, items.length) || 1 }, async () => {
      while (i < items.length) { const idx = i++; try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = null; this.log('pool item failed: ' + e.message); } }
    });
    await Promise.all(workers);
    return out;
  }

  // Every assignment of today's orders, flattened (order fan-out capped at 6 parallel).
  async assignmentsToday(dateISO) {
    const orders = await this.listOrdersAllPages(dateISO);
    const ids = orders.map(o => o.id != null ? o.id : o.order_id).filter(x => x != null);
    const lists = await this._pool(ids, 6, id => this.orderAssignments(id));
    return lists.filter(Boolean).flat();
  }

  // Load tickets WITH material columns (keys verified live via describe_report 2026-07-10:
  // 'material' + 'alternative_material_name') — powers the RIP RAP capability scan.
  async loadTicketsMaterialsAll(fromISO, toISO) {
    let rows = [], page = 1, totalPages = 1;
    do {
      const r = await this.callTool('query_report', {
        report_name: 'load_tickets',
        filters: { order_date_from: fromISO, order_date_to: toISO },
        columns: ['truck_number', 'fleet', 'material', 'alternative_material_name', 'order_date'],
        page_size: 200, page
      });
      rows = rows.concat((r && (r.rows || r.results || r.data)) || []);
      totalPages = (r && (r.total_pages || r.pages)) || 1;
      page++;
    } while (page <= totalPages && page <= 40);
    return rows;
  }

  // Multi-day load_tickets with order_date (returns MM/DD/YY) — activity + rotation driver.
  async loadTicketsRangeAll(fromISO, toISO) {
    let rows = [], page = 1, totalPages = 1;
    do {
      const r = await this.callTool('query_report', {
        report_name: 'load_tickets',
        filters: { order_date_from: fromISO, order_date_to: toISO },
        columns: ['truck_number', 'driver_name', 'fleet', 'truck_owner', 'order_date', 'freight_rate_extended', 'freight_rate', 'freight_rate_uom', 'quantity', 'pickup_ticket_quantity'],
        page_size: 200, page
      });
      rows = rows.concat((r && (r.rows || r.results || r.data)) || []);
      totalPages = (r && (r.total_pages || r.pages)) || 1;
      page++;
    } while (page <= totalPages && page <= 25);
    return rows;
  }
}

module.exports = { NewMileClient };
