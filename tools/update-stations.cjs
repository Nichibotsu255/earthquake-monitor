// Usage: node tools/update-stations.cjs /path/to/code_p.dat
// JMA: https://www.data.jma.go.jp/eqev/data/bulletin/shindo.html
const {readFileSync, writeFileSync} = require('node:fs');
const {join} = require('node:path');
const assert = require('node:assert/strict');
const file = join(__dirname, '..', 'earthquake-monitor.html');
const html = readFileSync(file, 'utf8');
const data = readFileSync(process.argv[2], 'utf8');
const stations = new Map();
for (const line of data.split(/\r?\n/)) {
  if (!line.trim()) continue;
  const [id, rawName, lat, lon, start, end] = line.split('\t');
  assert(end !== undefined && start && /^\d+$/.test(id), 'Expected tab-separated code_p.dat');
  if (end) continue;
  const name = rawName.replace(/[＊*]$/, '');
  assert(name && !/[<`$\\\uFFFD]/.test(name), 'Invalid station name or encoding');
  assert(/^\d{2}[0-5]\d$/.test(lat) && /^\d{3}[0-5]\d$/.test(lon), name);
  const key = name.normalize('NFKC');
  // Never guess between two stations with the same normalized name.
  stations.set(key, stations.has(key) ? null : [name,lat,lon].join('\t'));
}
const rows = [...stations.values()].filter(Boolean);
assert(rows.length > 3000, 'Incomplete station table');
const marker = /function stationRows\(\) \{ return `[\s\S]*?`; \}/;
assert(marker.test(html), 'Missing table marker');
writeFileSync(file, html.replace(marker, () => 'function stationRows() { return `' + rows.join('\n') + '`; }'));
console.log(rows.length, 'unique active stations');
