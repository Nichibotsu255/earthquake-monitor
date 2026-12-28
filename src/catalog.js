// Shared by the browser and collector. All dates are integer UTC milliseconds.

const CN_REFRESH = 30_000;
const DAY = 86_400_000;
const REQUEST_TIMEOUT = 15_000;

const USGS_URL = 'https://earthquake.usgs.gov/earthquakes/feed/v1.0/summary/2.5_day.geojson';
const USGS_REFRESH = 60_000;

const CENC_URL = 'https://api.wolfx.jp/cenc_eqlist.json';
const JP_SOCKET = 'wss://api.p2pquake.net/v2/ws';
const JP_HISTORY = 'https://api.p2pquake.net/v2/history?codes=551';

/* ══════════════════════════════════════
   JMA INTENSITY SCALE HELPERS
══════════════════════════════════════ */
const INT_META = {
  10: { label:'震度1', color:'#b0c8f0', bg:'#1a2840' },
  20: { label:'震度2', color:'#60aaff', bg:'#0d2050' },
  30: { label:'震度3', color:'#40cc80', bg:'#0a2818' },
  40: { label:'震度4', color:'#e8d000', bg:'#2a2400' },
  45: { label:'震度5弱', color:'#ff9900', bg:'#2a1800' },
  46: { label:'震度5弱以上（推定）', color:'#ffb955', bg:'#2a1800' },
  50: { label:'震度5強', color:'#ff6600', bg:'#2a1000' },
  55: { label:'震度6弱', color:'#ee2200', bg:'#280600' },
  60: { label:'震度6強', color:'#cc0000', bg:'#220000' },
  70: { label:'震度7',   color:'#cc00cc', bg:'#1a001a' },
};
function intMeta(scale) { return Number.isInteger(scale) ? INT_META[scale] ?? null : null; }
function intLabel(scale) { return intMeta(scale)?.label ?? ''; }
function intColor(scale) { return intMeta(scale)?.color ?? '#888'; }

function hasCoordinates(item) {
  return Number.isFinite(item.lat) && Math.abs(item.lat) <= 90 &&
    Number.isFinite(item.lon) && Math.abs(item.lon) <= 180;
}

function sourceTime(value, zone) {
  if (typeof value !== 'string' || !value) return NaN;
  const time = value.trim().replace(/\//g, '-').replace(' ', 'T');
  return Date.parse(/(?:Z|[+-]\d\d:?\d\d)$/i.test(time) ? time : time + zone);
}
function finiteNumber(value) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !value.trim())) return null;
  return Number.isFinite(Number(value)) ? Number(value) : null;
}
function numberOrNull(value) {
  const n = finiteNumber(value);
  return n !== null && n >= 0 ? n : null;
}

function distanceKm(a, b) {
  const rad = Math.PI / 180;
  const h = Math.sin((a.lat-b.lat)*rad/2)**2 +
    Math.cos(a.lat*rad)*Math.cos(b.lat*rad)*Math.sin((a.lon-b.lon)*rad/2)**2;
  return 12742 * Math.asin(Math.sqrt(Math.min(1, h)));
}

function jpPlace(item) {
  if (item.place) return item.place;
  const areas = [...new Set(item.points.map(p => p.isArea ? p.addr : p.pref).filter(Boolean))];
  return areas.slice(0, 2).join('、') || '震源待报';
}

function parseP2P(raw, now = Date.now(), since = now - DAY) {
  const eq = raw?.earthquake;
  const ts = sourceTime(eq?.time, '+09:00');
  if (raw?.code !== 551 || !raw.id || !Number.isFinite(ts) || ts < since || ts > now + 60_000) return null;
  const h = eq.hypocenter ?? {};
  const mag = numberOrNull(h.magnitude);
  const intScale = intMeta(eq.maxScale) ? eq.maxScale : null;
  const points = (Array.isArray(raw.points) ? raw.points : [])
    .filter(p => typeof p?.addr === 'string' && p.addr && intMeta(p.scale))
    .map(p => ({pref:typeof p.pref === 'string' ? p.pref : '', addr:p.addr, isArea:p.isArea === true, scale:p.scale}))
    .sort((a, b) => b.scale - a.scale || a.addr.localeCompare(b.addr, 'ja'));
  if (mag === null && intScale === null && !points.length) return null;
  const publishedAt = sourceTime(raw.issue?.time, '+09:00') || null;
  const report = {
    id:String(raw.id), ts, publishedAt, issuedAt:publishedAt || sourceTime(raw.time, '+09:00') || ts,
    lat:h.latitude, lon:h.longitude, depth:numberOrNull(h.depth), mag, place:typeof h.name === 'string' ? h.name : '',
    intScale, points, issueType:raw.issue?.type, correction:raw.issue?.correct,
    receivedAt:now, src:'JMA'
  };
  if (!hasCoordinates(report)) { report.lat = null; report.lon = null; }
  return report;
}

// Later bulletins may supply the hypocenter and station readings separately.
function byIssue(a, b) {
  return a.issuedAt - b.issuedAt || a.id.localeCompare(b.id);
}

function combineJP(reports) {
  const newest = [...reports].sort((a, b) => byIssue(b,a));
  const location = newest.find(hasCoordinates);
  return {
    ...newest[0], lat:location?.lat ?? null, lon:location?.lon ?? null,
    place:newest.find(r => r.place)?.place || '',
    mag:newest.find(r => r.mag !== null)?.mag ?? null,
    depth:newest.find(r => r.depth !== null)?.depth ?? null,
    intScale:newest.find(r => r.intScale !== null)?.intScale ?? null,
    points:newest.find(r => r.points.length)?.points ?? []
  };
}

// ScalePrompt updates repeat earlier areas, sometimes raising their intensity.
// A shared prefecture alone is insufficient to join two sets of observations.
function groupPendingJP(reports) {
  const chains = [];
  const ordered = [...reports].sort(byIssue);
  for (const report of ordered) {
    const isPrompt = report.issueType === 'ScalePrompt' && report.points.length > 0 &&
      report.points.every(p => p.isArea && p.pref);
    const areas = isPrompt ? new Map(report.points.map(p => [p.pref + '/' + p.addr, p.scale])) : null;
    const matches = areas ? chains.filter(c => c.areas &&
      c.group.at(-1).issuedAt < report.issuedAt &&
      [...c.areas].every(([key, scale]) => areas.get(key) >= scale)) : [];
    if (matches.length === 1) {
      matches[0].group.push(report);
      matches[0].areas = areas;
    } else {
      chains.push({group:[report], areas});
    }
  }
  return chains.map(c => c.group);
}

function groupJPAtTime(reports) {
  const located = new Map();
  const pending = [];
  for (const report of reports) {
    if (!hasCoordinates(report)) { pending.push(report); continue; }
    const key = `${report.lat}/${report.lon}`;
    if (!located.has(key)) located.set(key, []);
    located.get(key).push(report);
  }
  const groups = [...located.values()];
  // Bulletin IDs identify reports. A shared (often minute-rounded) time alone cannot identify a quake.
  const evidence = groups.map(group => ({
    group,
    names:new Set(group.map(r => r.place).filter(Boolean)),
    prefs:new Set(group.flatMap(r => r.points.map(p => p.pref)).filter(Boolean))
  }));
  const chains = groupPendingJP(pending);
  const candidates = chains.map(chain => {
    const report = chain.at(-1);
    return evidence.filter(e => {
      if (e.names.has(report.place) || report.points.some(p => e.prefs.has(p.pref))) return true;
      // A Destination bulletin can precede all station data (北海道 → 北海道東方沖).
      return report.issueType === 'ScalePrompt' && !e.prefs.size &&
        e.group.some(r => r.issueType === 'Destination' && report.points.some(p =>
          p.isArea && p.scale === report.intScale && /[都道府県]$/.test(p.pref) && r.place.startsWith(p.pref)));
    });
  });
  chains.forEach((chain, index) => {
    const matches = candidates[index];
    if (matches.length === 1 && candidates.filter(list => list.includes(matches[0])).length === 1) {
      matches[0].group.push(...chain);
    } else {
      groups.push(chain);
    }
  });
  return groups;
}

function parseCENC(raw, now = Date.now(), {since = now-DAY, versions = false} = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw new Error('目录格式异常');
  const rows = Object.entries(raw).filter(([key]) => /^No\d+$/.test(key));
  if (!rows.length && Object.keys(raw).length && !('md5' in raw)) throw new Error('目录缺少条目');
  const cutoff = since;
  const records = new Map();
  let validRows = 0;
  for (const [, eq] of rows) {
    if (!eq) continue;
    const lat = finiteNumber(eq.latitude), lon = finiteNumber(eq.longitude);
    const mag = numberOrNull(eq.magnitude), ts = sourceTime(eq.time, '+08:00');
    if (!hasCoordinates({lat, lon})) continue;
    if (mag === null || !Number.isFinite(ts) || ts > now+60_000) continue;
    validRows++;
    if (mag < 1 || ts < cutoff) continue;
    const id = String(eq.EventID || `${ts}/${lat}/${lon}`);
    const issuedAt = sourceTime(eq.ReportTime, '+08:00') || null;
    if (!versions && records.has(id) && records.get(id).issuedAt >= issuedAt) continue;
    records.set(versions ? records.size : id, {
      id, ts, issuedAt, publishedAt:issuedAt, mag, lat, lon, depth:numberOrNull(eq.depth),
      place:String(eq.location || eq.placeName || '未知'), intScale:null, src:'CENC', issueType:eq.type
    });
  }
  if (rows.length && !validRows) throw new Error('目录记录异常');
  return [...records.values()].sort((a, b) => b.ts - a.ts);
}

// The summary is a full snapshot. 'updated' orders revisions, never first publication.
function parseUSGS(raw, now = Date.now(), {since = now-DAY, withdrawals = false} = {}) {
  const meta = raw?.metadata, limit = now + 60_000;
  if (raw?.type !== 'FeatureCollection' || !Array.isArray(raw.features) ||
      (meta?.status !== undefined && meta.status !== 200) ||
      (meta?.count !== undefined && meta.count !== raw.features.length) ||
      (meta?.generated !== undefined && (!Number.isSafeInteger(meta.generated) ||
        meta.generated < now - DAY || meta.generated > limit))) throw new Error('目录格式异常');
  const latest = new Map();
  for (const feature of raw.features) {
    const id = feature?.id, p = feature?.properties, geometry = feature?.geometry;
    if (feature?.type !== 'Feature' || typeof id !== 'string' || !/^[a-z0-9_-]+$/i.test(id) || !p) continue;
    const ts = p.time, updatedAt = p.updated ?? null, issuedAt = updatedAt ?? ts;
    if (!Number.isSafeInteger(issuedAt) || issuedAt <= 0 || issuedAt > limit) continue;
    const previous = latest.get(id);
    if (previous && previous.issuedAt > issuedAt) continue;
    // A deletion or reclassification wins even if an older earthquake follows it.
    if (p.status === 'deleted' || (typeof p.type === 'string' && p.type && p.type !== 'earthquake')) {
      const removed = {id,src:'USGS',ts:Number.isSafeInteger(ts) && ts > 0 ? ts : issuedAt,
        issuedAt,updatedAt,removed:true};
      latest.set(id, {issuedAt,item:withdrawals ? removed : null});
      continue;
    }
    if (p.type !== 'earthquake' || !Number.isSafeInteger(ts) || ts <= 0 || ts > issuedAt ||
        geometry?.type !== 'Point' || !Array.isArray(geometry.coordinates)) continue;
    const [lon, lat, z] = geometry.coordinates, mag = p.mag;
    if (!hasCoordinates({lat, lon}) || !Number.isFinite(mag) || mag < 0 || mag > 10) continue;
    if (previous?.issuedAt === issuedAt) continue;
    // USGS includes raw magnitudes such as 2.48 in its M2.5+ feed.
    const item = ts < since || Math.round(mag * 10) < 25 ?
      (withdrawals && ts >= since ? {id,src:'USGS',ts,issuedAt,updatedAt,removed:true} : null) : {
      id, ts, issuedAt, publishedAt:null, updatedAt, lat, lon, mag,
      depth:Number.isFinite(z) && z >= -100 && z <= 1000 ? z : null,
      place:typeof p.place === 'string' && p.place.trim() || '未知',
      src:'USGS', intScale:null, points:[],
      url:'https://earthquake.usgs.gov/earthquakes/eventpage/' + id
    };
    if (item && withdrawals && !item.removed) item.magType = typeof p.magType === 'string' ? p.magType : null;
    latest.set(id, {issuedAt, item});
  }
  if (raw.features.length && !latest.size) throw new Error('目录记录异常');
  return [...latest.values()].map(row => row.item).filter(Boolean).sort((a,b) => b.ts - a.ts);
}

function assembleJP(reports) {
  const buckets = new Map(), items = new Map(), aliases = new Map();
  for (const report of reports) {
    if (!buckets.has(report.ts)) buckets.set(report.ts, []);
    buckets.get(report.ts).push(report);
  }
  for (const bucket of buckets.values()) {
    for (const group of groupJPAtTime(bucket)) {
      const item = combineJP(group);
      item.bulletins = group.sort(byIssue).map(r => r.id);
      item.place = jpPlace(item);
      items.set(item.id, item);
      group.forEach(r => aliases.set(r.id, item.id));
    }
  }
  return {items,aliases};
}

// First observation is the lower bound even for records with an older issue
// time. A USGS update timestamp never substitutes for a first publication.
function availableAt(report) {
  return Math.max(report.receivedAt, report.issuedAt || 0, report.ts);
}
function revisionOrder(a,b) {
  return (a.issuedAt || 0)-(b.issuedAt || 0) || a.receivedAt-b.receivedAt ||
    (a.sequence || 0)-(b.sequence || 0);
}

// Rebuild from the prefix alone. A later bulletin can resolve an ambiguous
// association, so even report grouping must be recomputed when rewinding.
function projectReports(rows, at) {
  const series = {JMA:new Map(),CENC:new Map(),USGS:new Map()};
  for (const r of rows) {
    if (!(availableAt(r) <= at)) continue;
    const catalog = series[r.src];
    if (!catalog.has(r.id)) catalog.set(r.id,[]);
    catalog.get(r.id).push(r);
  }
  const reports = new Map(), cn = new Map(), us = new Map();
  for (const [src,index] of Object.entries(series)) {
    for (const [id,versions] of index) {
      versions.sort(revisionOrder);
      const latest = versions.at(-1);
      if (latest.ts < at-DAY || latest.removed) continue;
      if (src === 'JMA') reports.set(id,combineJP([...versions].reverse()));
      else (src === 'CENC' ? cn : us).set(id, {...latest,versions:versions.filter(v => !v.removed)});
    }
  }
  const {items:jp,aliases} = assembleJP(reports.values());
  for (const item of jp.values()) {
    item.versions = item.bulletins.flatMap(id => series.JMA.get(id)).sort((a,b) => byIssue(a,b) || revisionOrder(a,b));
  }
  return {jp,cn,us,aliases};
}

if (typeof module !== 'undefined' && module.exports) module.exports = {
  DAY, REQUEST_TIMEOUT, USGS_URL, USGS_REFRESH, CN_REFRESH, CENC_URL, JP_HISTORY, JP_SOCKET,
  sourceTime, hasCoordinates, parseP2P, parseCENC, parseUSGS, groupJPAtTime, combineJP, jpPlace, byIssue,
  assembleJP, projectReports, availableAt
};
