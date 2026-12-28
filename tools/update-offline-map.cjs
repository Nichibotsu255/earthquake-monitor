// Usage: node tools/update-offline-map.cjs /path/to/verified-input-files
// Requires the four upstream files described in README.md. No network access.
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const {readFileSync,writeFileSync} = require('node:fs');
const {join} = require('node:path');
const input = process.argv[2];
assert(input,'Supply a directory containing Leaflet 1.9.4 and world-atlas 2.0.2 inputs');

function load(name, sha256) {
  const bytes = readFileSync(join(input,name));
  assert.equal(createHash('sha256').update(bytes).digest('base64'),sha256,'Unexpected upstream file: ' + name);
  return bytes.toString('utf8').replace(/\r\n/g,'\n').trim();
}
const license = load('LICENSE','U+jcJYYgFOQyR0HKGPvjYR4R1C72n1n4bqjFOJZH1Ms=');
const js = load('leaflet.js','20nQCchB9co0qIjJZRGuk2/Z9VM+kNiyxNV1lvTlZBo=').replace(/\n\/\/# sourceMappingURL=.*/,'');
const css = load('leaflet.css','p4NxAoJBhIIN+hmNHrzRCf9tD/miZyoHS5obTRR9BMY=')
  .replace(/url\(images\/[^)]+\)/g,'none') // The app uses vector circles and custom controls.
  .replace(/[ \t]+$/gm,'');
assert(!/<\/script/i.test(js) && !/<\/style/i.test(css) && !license.includes('*/'));
const land = JSON.parse(load('land-50m.json','YZR3/2kMCGiF5Fy5FwfXg4BVYb11ro5De31GlLAgTg8='));
const geom = land.objects.land.geometries;
assert(geom.length === 1 && geom[0].type === 'MultiPolygon');
const rings = geom[0].arcs.flat();
const bytes = [];
function uint(n) {
  assert(Number.isSafeInteger(n) && n >= 0 && n < 0x80000000);
  do {
    const octet = n & 127;
    n >>>= 7;
    bytes.push(octet | (n ? 128 : 0));
  } while (n);
}
function delta(n) { uint(n < 0 ? -2*n-1 : 2*n); }
let count = 0;
for (const ring of rings) {
  const points = [];
  for (const index of ring) {
    let x = 0,y = 0;
    const arc = land.arcs[index < 0 ? ~index : index].map(([dx,dy]) => [x+=dx,y+=dy]);
    if (index < 0) arc.reverse();
    if (points.length) assert.deepEqual(arc.shift(),points.at(-1));
    for (const point of arc) points.push(point);
  }
  assert.deepEqual(points.pop(),points[0]);
  assert(points.length >= 3);
  uint(points.length);
  let x = 0,y = 0;
  for (const [u,v] of points) {
    delta(u-x); delta(v-y);
    x = u; y = v;
  }
  count += points.length;
}
const data = Buffer.from(bytes).toString('base64').match(/.{1,120}/g).join('\n');
const file = join(__dirname,'..','earthquake-monitor.html');
let html = readFileSync(file,'utf8');
function embed(name,body) {
  const start = '<!-- bundled ' + name + ' -->', end = '<!-- end ' + name + ' -->';
  const i = html.indexOf(start), j = html.indexOf(end,i);
  assert(i >= 0 && j > i && i === html.lastIndexOf(start));
  html = html.slice(0,i+start.length) + '\n' + body + '\n' + html.slice(j);
}
embed('map styles', '<style data-library="leaflet">\n' + css + '\n</style>');
embed('map library', '<script data-library="leaflet">\n/*\n' + license + '\n*/\n' + js + '\n</script>');
embed('land', '<script type="application/octet-stream" id="local-land" data-transform=\'' +
  JSON.stringify(land.transform) + '\'>\n' + data + '\n</script>');
writeFileSync(file,html);
console.log('Leaflet 1.9.4, ' + rings.length + ' Natural Earth outlines, ' + count + ' coordinates');
