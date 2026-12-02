'use strict';
/*
 * perf-mw.js - zero-dependency Express middleware (2026-12-02, stability pass).
 *
 *  1. GZIP: text responses (HTML / JS / CSS / JSON) leave compressed when the client asks
 *     for it. The office uplink stalls in bursts; a 500 KB page that crawls for 8 s becomes
 *     ~100 KB. Nothing else about the response changes (same status, same ETag, same body).
 *  2. SLOW LOG: any request the SERVER takes >= slowMs to answer is remembered (path only,
 *     never the query string: keys travel there). Read it back with ring().
 *  3. LOOP LAG: if the event loop freezes > 1 s (a heavy sync blocking everybody), log it.
 *
 * Safe by construction: when in doubt it does NOT compress (HEAD, Range, 204/304/206,
 * already-encoded, non-text, tiny bodies, headers already sent) and the response goes out
 * exactly as before. The same file is used by the tracker and by the board.
 */
const zlib = require('zlib');

const RING = [];
const RING_MAX = 500;
function note(line) {
  RING.push(new Date().toISOString() + ' ' + line);
  if (RING.length > RING_MAX) RING.shift();
}
function ring(n) { return RING.slice(-(Number(n) > 0 ? Number(n) : 200)); }

const COMPRESSIBLE = /^(text\/|application\/(json|javascript|x-javascript|xml|manifest\+json)|image\/svg)/i;

function perf(opts) {
  opts = opts || {};
  const slowMs = opts.slowMs || 2000;
  const log = typeof opts.log === 'function' ? opts.log : null;
  const say = (l) => { note(l); if (log) { try { log(l); } catch (e) {} } };

  // event-loop lag: a 1 s timer that arrives late means something blocked the process
  let last = Date.now();
  const timer = setInterval(() => {
    const now = Date.now(), lag = now - last - 1000;
    last = now;
    if (lag > 1000) say('LOOP-LAG ' + lag + 'ms');
  }, 1000);
  if (timer.unref) timer.unref();

  return function perfMw(req, res, next) {
    const t0 = Date.now();
    let reported = false;
    const report = (how) => {
      if (reported) return; reported = true;
      const ms = Date.now() - t0;
      if (ms >= slowMs) say('SLOW ' + ms + 'ms ' + req.method + ' ' + String(req.originalUrl || req.url || '').split('?')[0] + ' ' + res.statusCode + (how ? ' ' + how : ''));
    };
    res.on('finish', () => report(''));
    res.on('close', () => report('(client left)'));

    const ae = String(req.headers['accept-encoding'] || '');
    if (opts.gzip === false || req.method === 'HEAD' || req.headers.range || !/\bgzip\b/i.test(ae)) return next();

    const _write = res.write, _end = res.end;
    let gz = null, decided = false, ended = false;

    function decide() {
      if (decided) return;
      decided = true;
      if (res.headersSent) return;                       // too late to change headers: pass through
      const sc = res.statusCode;
      const ct = String(res.getHeader('Content-Type') || '');
      const cl = res.getHeader('Content-Length');
      if (sc < 200 || sc === 204 || sc === 206 || sc === 304) return;
      if (res.getHeader('Content-Encoding') || res.getHeader('Content-Range')) return;
      if (!COMPRESSIBLE.test(ct)) return;
      if (cl != null && Number(cl) < 1024) return;       // not worth it
      const vary = String(res.getHeader('Vary') || '');
      if (!/accept-encoding/i.test(vary)) res.setHeader('Vary', vary ? vary + ', Accept-Encoding' : 'Accept-Encoding');
      res.setHeader('Content-Encoding', 'gzip');
      res.removeHeader('Content-Length');
      gz = zlib.createGzip({ level: 5 });
      gz.on('data', (c) => { if (_write.call(res, c) === false) gz.pause(); });
      gz.on('end', () => { _end.call(res); });
      gz.on('drain', () => { res.emit('drain'); });      // whoever pipes into res waits for this
      gz.on('error', () => { try { res.destroy(); } catch (e) {} });
      res.on('drain', () => { if (gz) gz.resume(); });
      res.on('close', () => { try { if (gz) gz.destroy(); } catch (e) {} });
    }

    res.write = function (chunk, enc, cb) {
      decide();
      if (!gz) return _write.call(res, chunk, enc, cb);
      if (ended) return false;
      return gz.write(chunk, enc, cb);
    };
    res.end = function (chunk, enc, cb) {
      if (typeof chunk === 'function') { cb = chunk; chunk = undefined; enc = undefined; }
      else if (typeof enc === 'function') { cb = enc; enc = undefined; }
      decide();
      if (!gz) return _end.call(res, chunk, enc, cb);
      if (ended) return res;
      ended = true;
      if (typeof cb === 'function') res.once('finish', cb);
      if (chunk != null && chunk !== '') gz.end(chunk, enc); else gz.end();
      return res;
    };
    next();
  };
}

module.exports = { perf, ring, note };
