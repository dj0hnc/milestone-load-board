'use strict';
/*
 * 🎫 INVALID TICKETS DESK — full mirror of NewMile tickets that need attention, so Juan / Mary / Jimmy
 * can chase them by dispatcher zone, fleet (Cactus / CKJ / subs) and truck owner, and jump straight
 * into NewMile to fix them.
 *
 * Sources (NewMile connector, cheap on the shared rate budget):
 *   - waiting  = review status invalid_pending_driver  → Load Ticket Report CSV (1 report call + 1 download)
 *   - updated  = pending_driver_updated (driver fixed it, our team must re-review) → same report
 *   - final    = invalid (terminal; the report excludes it) → load list pages, at most every 6 h
 *   - reason   = load.current_review_reason / notes / photo flags → get_resource per load, trickled
 * Tickets that vanish from NewMile's list are stamped gone_at = "cleared" → the desk shows progress.
 */
const { all, get, run, metaGet, metaSet, nowISO } = require('./db');
const { normNum, canonicalTruckNumber } = require('./util');

let ready = false;
function ensure() {
  if (ready) return;
  run(`CREATE TABLE IF NOT EXISTS invalid_tix (
    load_id INTEGER PRIMARY KEY, status TEXT, order_date TEXT, order_id INTEGER, order_ref TEXT, customer TEXT,
    project TEXT, pickup TEXT, dropoff TEXT, truck_number TEXT, fleet TEXT, owner_name TEXT, driver TEXT,
    ticket_no TEXT, qty TEXT, uom TEXT, ticket_type TEXT, manual INTEGER DEFAULT 0, notes TEXT, reason TEXT,
    reason_at TEXT, photo_p TEXT, photo_d TEXT, has_pp INTEGER, has_pd INTEGER, completed_at TEXT,
    org_id TEXT, number TEXT, first_seen TEXT, last_seen TEXT, gone_at TEXT, gone_from TEXT,
    material TEXT, pay REAL, freight REAL, lnotes TEXT, hauler TEXT)`);
  run('CREATE INDEX IF NOT EXISTS idx_invtix_truck ON invalid_tix (org_id, number)');
  run('CREATE INDEX IF NOT EXISTS idx_invtix_gone ON invalid_tix (gone_at)');
  run(`CREATE TABLE IF NOT EXISTS invalid_notes (
    id INTEGER PRIMARY KEY AUTOINCREMENT, ts TEXT NOT NULL, scope TEXT NOT NULL, key TEXT NOT NULL,
    author TEXT DEFAULT '', kind TEXT DEFAULT 'note', text TEXT NOT NULL)`);
  run('CREATE INDEX IF NOT EXISTS idx_invnotes ON invalid_notes (scope, key, id)');
  ready = true;
}

// ---------- helpers ----------
function parseCSV(s) {                                   // RFC-4180 (quoted commas / newlines)
  const rows = []; let row = [], f = '', q = false;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (q) { if (c === '"') { if (s[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ',') { row.push(f); f = ''; }
    else if (c === '\n') { row.push(f); rows.push(row); row = []; f = ''; }
    else if (c !== '\r') f += c;
  }
  if (f || row.length) { row.push(f); rows.push(row); }
  return rows;
}
function isoFromUS(s) {                                   // "12/08/26" or "12/08/26 9:01pm CST" → 2026-12-08
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{2,4})/.exec(String(s || '').trim());
  if (!m) return String(s || '').slice(0, 10);
  const y = m[3].length === 2 ? '20' + m[3] : m[3];
  return y + '-' + m[1].padStart(2, '0') + '-' + m[2].padStart(2, '0');
}
const clip = (v, n) => String(v == null ? '' : v).trim().slice(0, n || 200);
function todayISO() { return new Date(Date.now() - 6 * 3600e3).toISOString().slice(0, 10); }

// tracker truck resolver (same rules as the per-truck chip counts + "CKJ7041" = Kennemer "KT-7041")
function makeResolver() {
  const trucks = all('SELECT org_id, number, display_number FROM trucks WHERE archived = 0');
  const byDisp = new Map(), byKey = new Map();
  for (const t of trucks) {
    const k = t.org_id + '|' + t.number;
    if (t.display_number) byDisp.set(normNum(t.display_number).replace(/\s+/g, ''), k);
    byKey.set(k.toUpperCase(), k);
  }
  return (raw, fleet) => {
    const compact = normNum(raw).replace(/\s+/g, ''); if (!compact) return null;
    if (byDisp.has(compact)) return byDisp.get(compact);
    const dig = (compact.match(/\d{2,}/) || [''])[0];
    if (/ARANGO|^AT\d/.test(compact) && dig) { for (const k of byKey.keys()) if (/^KT\|(ARANGO|AT)/.test(k) && (k.match(/\d+/) || [''])[0] === dig) return byKey.get(k); }
    for (const org of ['KT', 'CACTUS']) {
      if (org === 'CACTUS' && /^(KT|CKJ)/.test(compact)) continue;
      const c = canonicalTruckNumber(org, compact.replace(/^CKJ(?=\d{4})/, 'KT-'));
      if (byKey.has((org + '|' + c).toUpperCase())) return byKey.get((org + '|' + c).toUpperCase());
    }
    if (/^CKJ\d+$/.test(compact) && byKey.has('KT|' + compact)) return byKey.get('KT|' + compact);
    if (/^C\d+$/.test(compact) && byKey.has('CACTUS|' + compact.slice(1))) return byKey.get('CACTUS|' + compact.slice(1));
    if (dig && /CKJ/i.test(fleet || '') && byKey.has('KT|CKJ' + dig)) return byKey.get('KT|CKJ' + dig);
    return null;
  };
}

// ---------- report download ----------
async function reportRows(client, status) {
  const r = await client.callTool('query_report', {
    report_name: 'load_tickets',
    filters: { date_type: 'absolute', order_date_from: '2024-01-01', order_date_to: todayISO(), current_review_status: status },
    columns: ['order_date', 'truck_number'], page_size: 1
  });
  const url = r && r.download_url;
  if (!url) throw new Error('no download_url for ' + status);
  const resp = await fetch(url);
  if (!resp.ok) throw new Error('report download ' + status + ' http ' + resp.status);
  const rows = parseCSV((await resp.text()).replace(/^﻿/, ''));
  const H = rows.shift() || [];
  const ix = {}; H.forEach((h, i) => { ix[h] = i; });
  return { total: r.total_entries, rows: rows.filter(x => x.length > 5).map(x => (k) => (ix[k] == null ? '' : x[ix[k]])) };
}

async function finalRows(client) {                       // terminal invalid — not in the report
  const out = []; let page = 1, pages = 1;
  do {
    const r = await client.callTool('list_resources', { resource_type: 'load', filters: { review_status: 'invalid', page, page_size: 100 } });
    for (const l of ((r && (r.loads || r.results || r.rows)) || [])) out.push(l);
    pages = (r && (r.total_pages || r.pages)) || 1; page++;
  } while (page <= pages && page <= 60);
  return out;
}

let busy = null;
async function sync(client, opts) {
  ensure();
  if (busy) return busy;
  busy = (async () => {
    const o = opts || {};
    const started = nowISO();
    const sum = { waiting: 0, updated: 0, final: null, cleared: 0, matched: 0, unmatched: 0, at: started };
    const resolve = makeResolver();
    const seen = new Set();
    const upsertFull = (g, status) => {
      const id = Number(g('Load Number')); if (!id) return;
      seen.add(id);
      const key = resolve(g('Truck Number'), g('Fleet'));
      if (key) sum.matched++; else sum.unmatched++;
      const [org, num] = key ? key.split('|') : [null, null];
      const prev = get('SELECT load_id FROM invalid_tix WHERE load_id = ?', id);
      const vals = [status, isoFromUS(g('Order Date')), Number(g('Order ID')) || null, clip(g('Order Ref'), 120), clip(g('Customer'), 120),
        clip(g('Project'), 160), clip(g('Pickup Location'), 120), clip(g('Dropoff Location'), 120), clip(g('Truck Number'), 40), clip(g('Fleet'), 80),
        clip(g('Truck Owner'), 120), clip(g('Driver Name'), 80), clip(g('Pickup Ticket Number'), 40), clip(g('Pickup Ticket Quantity') || g('Quantity'), 20),
        clip(g('UOM') || g('Quantity UOM'), 10), clip(g('Ticket Type'), 40), /^true$/i.test(g('Manually Created')) ? 1 : 0, clip(g('Current Review Notes'), 300),
        clip(g('Pickup Ticket Photo'), 400), clip(g('Delivery Ticket Photo'), 400), clip(g('Load Completed'), 40), org, num, started,
        clip(g('Material') || g('Alt Material Name'), 80), Number(g('Truck Pay Extended')) || 0, Number(g('Freight Rate Extended')) || 0, clip(g('Load Notes'), 300), clip(g('Hauler'), 80)];
      if (prev) run(`UPDATE invalid_tix SET status=?, order_date=?, order_id=?, order_ref=?, customer=?, project=?, pickup=?, dropoff=?, truck_number=?, fleet=?,
          owner_name=?, driver=?, ticket_no=?, qty=?, uom=?, ticket_type=?, manual=?, notes=CASE WHEN ?<>'' THEN ? ELSE notes END, photo_p=?, photo_d=?, completed_at=?,
          org_id=?, number=?, last_seen=?, gone_at=NULL, gone_from=NULL, material=?, pay=?, freight=?, lnotes=?, hauler=? WHERE load_id=?`,
        ...vals.slice(0, 17), vals[17], vals[17], ...vals.slice(18), id);
      else run(`INSERT INTO invalid_tix (status, order_date, order_id, order_ref, customer, project, pickup, dropoff, truck_number, fleet, owner_name, driver,
          ticket_no, qty, uom, ticket_type, manual, notes, photo_p, photo_d, completed_at, org_id, number, last_seen, material, pay, freight, lnotes, hauler, first_seen, load_id)
          VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, ...vals, started, id);
    };
    const w = await reportRows(client, 'invalid_pending_driver');
    for (const g of w.rows) upsertFull(g, 'waiting'); sum.waiting = w.rows.length;
    const u = await reportRows(client, 'pending_driver_updated');
    for (const g of u.rows) upsertFull(g, 'updated'); sum.updated = u.rows.length;

    const lastFinal = Date.parse(metaGet('invalid_final_at', '') || 0) || 0;
    const doFinal = o.full || Date.now() - lastFinal > 6 * 3600e3;
    if (doFinal) {
      const f = await finalRows(client);
      for (const l of f) {
        const id = Number(l.id); if (!id) continue; seen.add(id);
        const key = resolve(l.truck_number || '', '');
        const [org, num] = key ? key.split('|') : [null, null];
        const prev = get('SELECT load_id FROM invalid_tix WHERE load_id = ?', id);
        if (prev) run(`UPDATE invalid_tix SET status='final', last_seen=?, gone_at=NULL, gone_from=NULL, org_id=COALESCE(?, org_id), number=COALESCE(?, number) WHERE load_id=?`, started, org, num, id);
        else run(`INSERT INTO invalid_tix (load_id, status, order_date, order_id, order_ref, truck_number, driver, ticket_type, org_id, number, first_seen, last_seen)
                  VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, id, 'final', String(l.inserted_at || '').slice(0, 10), l.order_id || null, clip(l.order_reference_number, 120),
          clip(l.truck_number, 40), clip(l.driver_name, 80), l.type === 'consolidated' ? 'End-of-job' : 'Single load', org, num, started, started);
      }
      sum.final = f.length; metaSet('invalid_final_at', started);
    }
    // vanished since the last pass = cleared (validated, fixed, or deleted in NewMile)
    const scope = doFinal ? "('waiting','updated','final')" : "('waiting','updated')";
    for (const r of all(`SELECT load_id, status FROM invalid_tix WHERE gone_at IS NULL AND status IN ${scope} AND last_seen < ?`, started)) {
      run('UPDATE invalid_tix SET gone_at = ?, gone_from = ? WHERE load_id = ?', started, r.status, r.load_id); sum.cleared++;
    }
    // keep the per-truck chip counts (tracker 🎫, zones) in step: waiting + final, newest 25 for the old modal
    const per = new Map();
    for (const r of all(`SELECT load_id, status, order_date, order_id, order_ref, driver, ticket_type, org_id, number FROM invalid_tix
                         WHERE gone_at IS NULL AND status IN ('waiting','final') AND org_id IS NOT NULL ORDER BY order_date DESC`)) {
      const k = r.org_id + '|' + r.number; const e = per.get(k) || []; e.push(r); per.set(k, e);
    }
    run(`UPDATE trucks SET invalid_tickets = 0, invalid_tickets_json = '[]', invalid_tickets_at = ? WHERE archived = 0`, started);
    for (const [k, list] of per) {
      const [org, num] = k.split('|');
      const js = list.slice(0, 25).map(r => ({ id: r.load_id, order_id: r.order_id, order: r.order_ref || '', driver: r.driver || '', at: r.order_date, status: r.status === 'final' ? 'invalid' : 'invalid_pending_driver', type: /end-of-job/i.test(r.ticket_type || '') ? 'consolidated' : 'single' }));
      run('UPDATE trucks SET invalid_tickets = ?, invalid_tickets_json = ?, invalid_tickets_at = ? WHERE org_id = ? AND number = ?', list.length, JSON.stringify(js), started, org, num);
    }
    sum.trucks = per.size;
    metaSet('invalid_desk_sync', JSON.stringify(sum));
    metaSet('invalid_tickets_last', JSON.stringify(Object.assign({ at: started, source: 'desk' }, sum)));
    return sum;
  })();
  try { return await busy; } finally { busy = null; }
}

// reason / review notes / photo flags from the load itself (one call per load — trickled)
const REASON_LABEL = { duplicate_ticket: 'Duplicate ticket', duplicate_ticket_photo: 'Duplicate ticket photo', wrong_ticket_photo: 'Wrong ticket photo',
  missing_ticket_photo: 'Missing ticket photo', poor_image_quality: 'Poor image quality', missing_location: 'Missing location',
  missing_quantity: 'Missing quantity', wrong_order: 'Wrong order', other: 'Other' };
async function enrich(client, ids, gapMs) {
  ensure();
  const done = [];
  for (const id of ids) {
    try {
      const l = await client.callTool('get_resource', { resource_type: 'load', id: Number(id) });
      if (!l || !l.id) continue;
      const pt = l.pickup_ticket || {}, dt = l.delivery_ticket || {};
      run(`UPDATE invalid_tix SET reason = ?, reason_at = ?, notes = CASE WHEN ? <> '' THEN ? ELSE notes END, has_pp = ?, has_pd = ?,
             ticket_no = CASE WHEN COALESCE(ticket_no,'') = '' THEN ? ELSE ticket_no END WHERE load_id = ?`,
        REASON_LABEL[l.current_review_reason] || clip(l.current_review_reason, 40) || '', nowISO(), clip(l.current_review_notes, 300), clip(l.current_review_notes, 300),
        pt.has_photo ? 1 : 0, dt.has_photo ? 1 : 0, clip(pt.ticket_number || dt.ticket_number, 40), l.id);
      // a load that is no longer invalid in NewMile is cleared right away
      const st = String(l.current_review_status || '');
      if (st && !/invalid|pending_driver_updated/.test(st)) run(`UPDATE invalid_tix SET gone_at = COALESCE(gone_at, ?), gone_from = COALESCE(gone_from, status) WHERE load_id = ?`, nowISO(), l.id);
      done.push(l.id);
    } catch (e) { /* skip; retried on a later pass */ }
    if (gapMs) await new Promise(r => setTimeout(r, gapMs));
  }
  return done;
}
async function enrichBatch(client, max, gapMs) {
  ensure();
  const ids = all(`SELECT load_id FROM invalid_tix WHERE gone_at IS NULL AND reason_at IS NULL
                   ORDER BY CASE status WHEN 'updated' THEN 0 WHEN 'waiting' THEN 1 ELSE 2 END, order_date DESC LIMIT ?`, max).map(r => r.load_id);
  return enrich(client, ids, gapMs);
}

// ---------- read API ----------
function snapshot(opts) {
  ensure();
  const zones = require('./zones');
  const trucks = all(`SELECT org_id, number, display_number, division, driver, phone, owner_name, owner_id, nm_truck_id, is_sub, tags, dispatcher, archived,
                             last_load_date, star, status FROM trucks`);
  zones.decorateAll(trucks);
  const tmap = {};
  for (const t of trucks) {
    tmap[t.org_id + '|' + t.number] = { dn: t.display_number || t.number, org: t.org_id, div: t.division || '', disp: t.dispatcher_eff || t.dispatcher_home || '',
      home: t.dispatcher_home || '', why: t.dispatcher_why || '', drv: t.driver || '', ph: t.phone || '', ow: t.owner_name || '', oi: t.owner_id || null,
      nt: t.nm_truck_id || null, sub: t.is_sub ? 1 : 0, arch: t.archived ? 1 : 0 };
  }
  const since = (opts && opts.goneDays) || 14;
  const rows = all(`SELECT * FROM invalid_tix WHERE gone_at IS NULL OR gone_at >= datetime('now', ?) ORDER BY order_date DESC, load_id DESC`, '-' + since + ' days');
  const usedKeys = new Set(rows.map(r => r.org_id ? r.org_id + '|' + r.number : null).filter(Boolean));
  const trucksOut = {}; for (const k of usedKeys) if (tmap[k]) trucksOut[k] = tmap[k];
  const tix = rows.map(r => ({
    id: r.load_id, s: r.status, g: r.gone_at ? r.gone_at.slice(0, 10) : '', d: r.order_date || '', o: r.order_id, r: r.order_ref || '', c: r.customer || '',
    pk: r.pickup || '', dr: r.dropoff || '', tn: r.truck_number || '', fl: r.fleet || '', ow: r.owner_name || '', dv: r.driver || '', tk: r.ticket_no || '',
    q: r.qty || '', u: r.uom || '', tt: r.ticket_type || '', m: r.manual ? 1 : 0, n: r.notes || '', rs: r.reason || '', ra: r.reason_at ? 1 : 0,
    pp: r.photo_p || '', pd: r.photo_d || '', mt: r.material || '', py: r.pay || 0, fr: r.freight || 0, ln: r.lnotes || '', hl: r.hauler || '', hp: r.has_pp, hd: r.has_pd, k: r.org_id ? r.org_id + '|' + r.number : '', fs: (r.first_seen || '').slice(0, 10)
  }));
  const notes = all(`SELECT n.scope, n.key, n.ts, n.author, n.kind, n.text, c.cnt FROM invalid_notes n
                     JOIN (SELECT scope, key, MAX(id) mid, COUNT(*) cnt FROM invalid_notes WHERE kind <> 'claim' GROUP BY scope, key) c ON c.mid = n.id`);
  // 🙋 owner → dispatcher claims (for owners the tracker doesn't zone, e.g. ATCO): last claim wins, '' = release
  const claims = {}; for (const c of all(`SELECT key, text FROM invalid_notes WHERE kind = 'claim' ORDER BY id`)) { if (c.text) claims[c.key] = c.text; else delete claims[c.key]; }
  const noteMap = {}; for (const n of notes) noteMap[n.scope + ':' + n.key] = { ts: n.ts, by: n.author, kind: n.kind, text: n.text, cnt: n.cnt };
  let syncInfo = null; try { syncInfo = JSON.parse(metaGet('invalid_desk_sync', '') || 'null'); } catch (e) {}
  return { tix, trucks: trucksOut, notes: noteMap, claims, sync: syncInfo, dispatchers: zones.dispatchers() };
}
function addNote(scope, key, author, kind, text) {
  ensure();
  run('INSERT INTO invalid_notes (ts, scope, key, author, kind, text) VALUES (?,?,?,?,?,?)', nowISO(), clip(scope, 10), clip(key, 160), clip(author, 40), ['notified', 'claim'].includes(kind) ? kind : 'note', kind === 'claim' ? clip(text, 20) : clip(text, 600));
}
function notesOf(scope, key) { ensure(); return all('SELECT ts, author, kind, text FROM invalid_notes WHERE scope = ? AND key = ? ORDER BY id DESC LIMIT 100', scope, key); }

module.exports = { ensure, sync, enrich, enrichBatch, snapshot, addNote, notesOf, REASON_LABEL };
