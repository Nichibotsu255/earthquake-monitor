const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = readFileSync(path.join(__dirname, '..', 'earthquake-monitor.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const start = Date.parse('2026-11-30T03:00:00Z');
const flush = () => new Promise(resolve => setImmediate(resolve));

function makePage(withMap = false, now = start, search = '') {
  let nextTimer = 1;
  const timers = new Map(), requests = [], sockets = [];
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id,
    Object.assign(new EventTarget(), {
      style:{}, dataset:{}, textContent:'', innerHTML:'', classList:{add(){}, remove(){}},
      contains:() => false, querySelector:() => null, focus(){}, removeAttribute(){}
    })
  ]));
  function timer(fn, delay, repeat = false) {
    const id = nextTimer++;
    timers.set(id, {fn, delay, repeat, at:now + delay});
    return id;
  }
  function advance(ms) {
    const end = now + ms;
    for (;;) {
      const due = [...timers].sort((a, b) => a[1].at - b[1].at)[0];
      if (!due || due[1].at > end) break;
      const [id, task] = due;
      now = task.at;
      if (task.repeat) task.at += task.delay;
      else timers.delete(id);
      task.fn();
    }
    now = end;
  }
  class Socket {
    static OPEN = 1;
    constructor() { this.readyState = 0; sockets.push(this); }
    open() { this.readyState = 1; this.onopen(); }
    close() { this.readyState = 3; this.onclose?.(); }
    message(report) { this.onmessage({data:JSON.stringify(report)}); }
  }
  function layer() {
    return {addTo(){return this;}, on(){}, remove(){}, setRadius(n){this.radius = n;}, setStyle(){}};
  }
  const document = Object.assign(new EventTarget(), {
    getElementById:id => elements.get(id), querySelectorAll:() => [], activeElement:null, hidden:false,
    body:{classList:{add(){}}}
  });
  elements.get('main').append = () => {};
  const windowEvents = new EventTarget();
  const scope = {
    document, location:{search,pathname:'/earthquake-monitor.html'}, navigator:{onLine:true}, CSS:{escape:String}, WebSocket:Socket, AbortController,
    Date:class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    },
    L:withMap ? {map:() => ({on(){}, setView(){}, flyTo(){}, removeLayer(){}}),
      layerGroup:layer, tileLayer:layer, circle:layer, circleMarker:layer} : undefined,
    requestAnimationFrame:() => 1, setTimeout:timer, setInterval:(fn, ms) => timer(fn, ms, true),
    clearTimeout:id => timers.delete(id), clearInterval:id => timers.delete(id),
    addEventListener:windowEvents.addEventListener.bind(windowEvents),
    fetch:(url, {signal}) => new Promise((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), {once:true});
      requests.push({url, signal, reply:data => resolve({ok:true, json:async () => data})});
    })
  };
  scope.window = scope;
  const context = vm.createContext(scope);
  const run = code => vm.runInContext(code, context);
  run(script);
  run('let chimes = 0; playEEW = beepCN = () => chimes++');
  return {run, sockets, document, elements, advance, windowEvents,
    suspend(ms) {
      now += ms;
      for (const task of timers.values()) task.at = Math.max(task.at, now);
    },
    cn:() => requests.filter(r => r.url.includes('wolfx')),
    jp:() => requests.filter(r => r.url.includes('p2pquake'))};
}

function bulletin(id, options = {}) {
  const time = new Date(options.ts ?? start).toISOString();
  return {code:551, id, issue:{time:new Date(options.issuedAt ?? start).toISOString()},
    earthquake:{time, maxScale:40, hypocenter:options.hypo || {}}, points:options.points || []};
}

const area = {pref:'鹿児島県', addr:'奄美南部', isArea:true, scale:40};
const station = {pref:'鹿児島県', addr:'瀬戸内町', isArea:false, scale:40};
const hypo = {latitude:28.1, longitude:129, depth:0, magnitude:3.8, name:'奄美大島近海'};
const cnData = {No1:{EventID:'C1', time:'2026-11-30 10:00:00', latitude:'31', longitude:'104',
  magnitude:'3.5', depth:'10', location:'测试震中'}};

async function boot(withMap = false) {
  const p = makePage(withMap);
  p.sockets[0].open();
  p.jp()[0].reply([]);
  p.cn()[0].reply(cnData);
  await flush();
  return p;
}

test('intensity first, then location and ordered observations in the open detail; silent wave replay', async () => {
  const p = await boot(true);
  const socket = p.sockets[0];
  socket.message(bulletin('early', {hypo:{magnitude:-1, latitude:-200, longitude:-200, depth:-1}, points:[area]}));
  assert.match(p.elements.get('jp-list').innerHTML, /震级待报/);
  assert.equal(p.run('markers.jp.size'), 0);
  p.run("openDetail('jp', 'early', true)");
  assert.equal(p.elements.get('start-replay').disabled, true);
  assert.match(p.elements.get('detail-observations').innerHTML, /奄美南部（区域）/);

  socket.message(bulletin('detail', {hypo, issuedAt:start + 1000, points:[
    {...station, addr:'低震度测站', scale:10}, {...station, addr:'推定区域', scale:46}, station
  ]}));
  assert.equal(p.run('events.jp.size'), 1);
  assert.equal(p.run('markers.jp.size'), 1);
  assert.equal(p.run('chimes'), 1);
  assert.match(p.elements.get('detail-summary').textContent, /M3.8.*最大震度4[\s\S]*深度 0 km/);
  const readings = p.elements.get('detail-observations').innerHTML;
  assert.ok(readings.indexOf('瀬戸内町') < readings.indexOf('低震度测站'));
  assert.match(readings, /未收到观测值 · 推定[\s\S]*推定区域/);
  p.advance(3_000);
  const button = p.elements.get('start-replay');
  assert.equal(button.disabled, false);
  button.dispatchEvent(new Event('click'));
  assert.equal(p.run('replayWave.ts'), start + 3000);
  p.advance(1000);
  p.run('updateWaves()');
  assert.equal(p.run('replayWave.pCircle.radius'), 60000);
  button.dispatchEvent(new Event('click'));
  assert.equal(p.run('activeWaves.size'), 2); // One live wave, one replay.
  p.elements.get('stop-replay').dispatchEvent(new Event('click'));
  assert.equal(p.run('replayWave'), null);
  assert.equal(p.run('activeWaves.size'), 1);
  assert.equal(p.run('chimes'), 1);
});

test('same origin time and overlapping prefectures do not identify one unambiguous quake', async () => {
  const p = await boot();
  for (const r of [bulletin('a', {hypo, points:[station]}), bulletin('b', {
    hypo:{...hypo, longitude:130}, points:[station]
  }), bulletin('partial', {points:[area]})]) p.sockets[0].message(r);
  assert.equal(p.run('events.jp.size'), 3);
  p.run("openDetail('jp', 'partial', true)");
  assert.equal(p.elements.get('start-replay').disabled, true);
  assert.match(p.elements.get('detail-observations').innerHTML, /各地实测震度/);
});

// P2P 551, 2026-12-18 JST. The fixture stores ID, issue time, type and changed
// area readings. Keep just the peak station and one later addition for details.
function hokkaidoReports() {
  const areas = new Map();
  const peak = {pref:'北海道', addr:'別海町常盤', scale:50, isArea:false};
  const extra = {pref:'静岡県', addr:'小山町須走', scale:10, isArea:false};
  const location = {name:'北海道東方沖', latitude:43.7, longitude:147, magnitude:7.2, depth:40};
  return require('./hokkaido-20261218.json').map(([id, clock, type, changes], i) => {
    for (const [pref, addr, scale] of changes) areas.set(addr, {pref, addr, scale, isArea:true});
    const prompt = type === 'ScalePrompt';
    return {code:551, id, issue:{type, time:'2026/12/18 ' + clock},
      earthquake:{time:'2026/12/18 21:55:00', maxScale:type === 'Destination' ? -1 : 50,
        hypocenter:prompt ? {} : location},
      points:prompt ? [...areas.values()] : type === 'Destination' ? [] : i === 6 ? [peak] : [peak, extra]};
  });
}

test('Hokkaido bulletins stay on one event through area updates, location, details and redelivery', async () => {
  const reports = hokkaidoReports();
  const origin = Date.parse('2026-12-18T21:55:00+09:00');
  for (const order of [reports, [...reports].reverse(), [4, 2, 0, 5, 1, 3, 7, 6].map(i => reports[i])]) {
    const p = makePage(true, origin);
    const socket = p.sockets[0];
    socket.open();
    p.jp()[0].reply([]);
    p.cn()[0].reply({});
    await flush();
    for (const r of order) {
      const issued = Date.parse(r.issue.time.replaceAll('/', '-').replace(' ', 'T') + '+09:00');
      p.advance(Math.max(0, issued - p.run('Date.now()')));
      socket.message(r);
      assert.equal(p.run('events.jp.size'), 1, r.issue.time);
      assert.equal(p.run('chimes'), 1, r.issue.time);
      if (order === reports && r === reports[0]) p.run("openDetail('jp', [...events.jp.keys()][0], false)");
      if (order === reports && r === reports[4]) {
        assert.equal(p.run('markers.jp.size'), 1);
        assert.match(p.elements.get('detail-summary').textContent, /M7.2.*最大震度5強/);
        assert.equal(p.run('[...events.jp.values()][0].points.length'), 26);
      }
    }
    for (const r of reports) socket.message(r);
    p.run('syncJPHistory()');
    p.jp().at(-1).reply([...reports].reverse());
    await flush();
    assert.equal(p.run('events.jp.size'), 1);
    assert.equal(p.run('chimes'), 1);
    assert.equal(p.run('markers.jp.size'), 1);
    assert.equal(p.run('new Set([...jpAliases.values()]).size'), 1);
    assert.equal(p.run('[...events.jp.values()][0].bulletins.length'), 8);
    assert.equal(p.run('[...events.jp.values()][0].points.length'), 2);
  }
});

test('all 255 nonempty subsets of the Hokkaido fixture form one event in forward and reverse order', () => {
  const p = makePage(false, Date.parse('2026-12-18T22:26:00+09:00'));
  const parsed = hokkaidoReports().map(r => p.run('parseP2P(' + JSON.stringify(r) + ')'));
  const group = p.run('groupJPAtTime');
  for (let mask = 1; mask < 256; mask++) {
    const subset = parsed.filter((_, i) => mask & (1 << i));
    for (const items of [subset, [...subset].reverse()]) {
      const groups = group(items);
      assert.equal(groups.length, 1, 'mask ' + mask);
      assert.equal(groups[0].length, items.length);
    }
  }
});

test('same-prefecture prompts stay separate when the next report could extend either one', async () => {
  const p = await boot(true);
  const socket = p.sockets[0];
  const prompt = (id, points, delay) => {
    const r = bulletin(id, {points, issuedAt:start + delay});
    r.issue.type = 'ScalePrompt';
    socket.message(r);
  };
  const other = {...area, addr:'奄美北部'};
  prompt('south', [area], 0);
  prompt('north', [other], 1000);
  assert.equal(p.run('events.jp.size'), 2);
  prompt('ambiguous', [area, other], 2000);
  assert.equal(p.run('events.jp.size'), 3);
  const location = bulletin('same-pref', {hypo:{...hypo, name:'鹿児島県西方沖'}});
  location.issue.type = 'Destination';
  location.earthquake.maxScale = -1;
  socket.message(location);
  assert.equal(p.run('events.jp.size'), 4);
});

test('history example is isolated and only exposes the information available at the selected step', () => {
  const p = makePage(true, start, '?example=hokkaido');
  const el = id => p.elements.get(id);
  assert.deepEqual(JSON.parse(p.run('JSON.stringify(hokkaidoSequence)')), require('./hokkaido-20261218.json'));
  assert.match(el('report-change').textContent, /1220 个测站.*390/);
  assert.match(el('candidates').innerHTML, /千岛群岛.*[\s\S]*14 秒.*60 km/);
  el('prev-report').dispatchEvent(new Event('click'));
  assert.match(el('report-change').textContent, /830 个测站/);
  assert.equal(el('comparison').hidden, true);
  for (const [index,count] of [6,11,14,26,26,31,830,1220].entries()) {
    const range = el('report-slider');
    range.value = index + 1;
    range.dispatchEvent(new Event('input'));
    assert.equal(p.run('readingCount(selectedSnapshot())'), count);
    assert.equal(el('start-replay').disabled, index < 4);
    assert.equal(el('detail-summary').textContent.includes('M7.2'), index >= 4);
    assert.equal(el('detail-observations').innerHTML.includes('別海町常盤'), index >= 6);
  }
  p.windowEvents.dispatchEvent(new Event('online'));
  p.document.dispatchEvent(new Event('visibilitychange'));
  p.advance(120_000);
  assert.equal(p.jp().length + p.cn().length + p.sockets.length, 0);
  assert.equal(p.run('chimes'), 0);
});

test('scrubbing stays pinned by report ID while a newer or earlier report arrives', async () => {
  const p = await boot(true);
  const send = (id, time, magnitude) => p.sockets[0].message(
    bulletin(id, {issuedAt:start+time,hypo:{...hypo,magnitude},points:[station]}));
  send('a',1000,3.8);
  send('b',2000,4.2);
  p.run("openDetail('jp','a',true); chooseReport(1)");
  send('first',0,3.6);
  send('c',3000,4.3);
  assert.equal(p.run('selectedSnapshot().mag'), 3.8);
  assert.equal(p.elements.get('report-slider').value, 2);
  p.elements.get('last-report').dispatchEvent(new Event('click'));
  assert.equal(p.run('selectedSnapshot().mag'), 4.3);
  assert.equal(p.run('chimes'), 1);
});

test('a second plausible origin separates a previously linked prompt', () => {
  const p = makePage(true, Date.parse('2026-12-18T21:55:00+09:00'));
  p.sockets[0].open();
  const reports = hokkaidoReports();
  const origin = reports[4];
  const send = r => p.sockets[0].message(r);
  send(reports[0]);
  send(origin);
  assert.equal(p.run('events.jp.size'), 1);
  send({...origin, id:'another', earthquake:{...origin.earthquake,
    hypocenter:{...origin.earthquake.hypocenter, longitude:146}}});
  assert.equal(p.run('events.jp.size'), 3);
  assert.equal(p.run('markers.jp.size'), 2);
});

// Reduced P2P sequence from 2026-12-11, 21:58 JST. 浦河沖 does not contain
// the prefecture name, so only the station report can resolve the prompt.
function urakawaReports() {
  const first = {addr:'渡島地方東部', pref:'北海道', isArea:true, scale:40};
  const second = {addr:'青森県三八上北', pref:'青森県', isArea:true, scale:30};
  const reading = {addr:'函館市泊町', pref:'北海道', isArea:false, scale:40};
  const location = {name:'浦河沖', latitude:41.7, longitude:142, magnitude:5, depth:90};
  return [
    ['6b1bf3d971973906912546fa',127,'ScalePrompt',[first]],
    ['6b1bf41571973906912546fb',187,'ScalePrompt',[first,second]],
    ['6b1bf43a71973906912546fc',226,'Destination',[]],
    ['6b1bf47b71973906912546fd',290,'DetailScale',[reading]]
  ].map(([id,seconds,type,points]) => {
    const r = bulletin(id, {issuedAt:start + seconds*1000, hypo:type === 'ScalePrompt' ? {} : location, points});
    r.issue.type = type;
    if (!points.length) r.earthquake.maxScale = -1;
    return r;
  });
}

test('浦河沖 stays unlinked and silent until stations corroborate the area report', async () => {
  for (const sameEvent of [true, false]) {
    const p = await boot(true);
    const reports = urakawaReports();
    if (!sameEvent) reports[3].points[0].pref = '岩手県';
    for (const r of reports) {
      p.advance(Date.parse(r.issue.time) - p.run('Date.now()'));
      p.sockets[0].message(r);
      p.sockets[0].message(r);
      if (r === reports[2]) {
        assert.equal(p.run('events.jp.size'), 2);
        assert.equal(p.run('chimes'), 1);
        assert.equal(p.run('markers.jp.size'), 1);
      }
    }
    assert.equal(p.run('chimes'), sameEvent ? 1 : 2);
    assert.equal(p.run('events.jp.size'), sameEvent ? 1 : 2);
    assert.equal(p.run('activeWaves.size'), 1);
  }
});

test('higher observed intensity alerts once even after revision, replay and older updates', async () => {
  const p = await boot();
  const send = (id, scale, delay) => {
    const r = bulletin(id, {hypo, issuedAt:start + delay, points:[{...station,scale}]});
    r.earthquake.maxScale = scale;
    p.sockets[0].message(r);
  };
  send('initial', 30, 0);
  send('upgrade', 45, 1000);
  assert.equal(p.run('chimes'), 2);
  send('upgrade', 45, 1000);
  send('older', 50, 500);
  send('correction', 40, 2000);
  send('restored', 45, 3000);
  assert.equal(p.run('chimes'), 2);
  send('stronger', 50, 4000);
  assert.equal(p.run('chimes'), 3);
});

test('reconnect backfills all pages quietly and preserves simultaneous live data', async () => {
  const p = await boot(true), first = p.sockets[0];
  first.close();
  assert.equal(p.elements.get('jp-status').dataset.state, 'error');
  assert.equal(p.elements.get('cn-status').dataset.state, 'ok');
  p.advance(1000);
  const current = p.sockets[1];
  current.open();
  current.message(bulletin('live', {hypo, issuedAt:start + 1000}));
  const page = Array.from({length:99}, (_, i) =>
    bulletin(`old-${i}`, {hypo, ts:start - (i+1)*60_000, issuedAt:start - (i+1)*60_000}));
  p.jp()[1].reply([bulletin('live', {hypo:{...hypo, magnitude:2}}), ...page]);
  await flush();
  assert.match(p.jp()[2].url, /offset=100/);
  p.jp()[2].reply([bulletin('tail', {hypo, ts:start - 101*60_000})]);
  await flush();
  assert.equal(p.run('events.jp.size'), 101);
  assert.equal(p.run("eventFor('jp','live').mag"), 3.8);
  assert.equal(p.run('chimes'), 1);
  assert.equal(p.run('activeWaves.size'), 1);
});

test('chronological view keeps same-ID reports from different sources distinct and sorted', async () => {
  const p = await boot(true);
  p.sockets[0].message(bulletin('C1', {hypo}));
  p.run("openDetail('cn','C1',false)");
  p.elements.get('by-time').dispatchEvent(new Event('click'));
  const rows = p.elements.get('all-list').innerHTML;
  assert.match(rows, /data-region="jp"\s+aria-controls="event-detail" aria-pressed="false"[\s\S]*data-region="cn"\s+aria-controls="event-detail" aria-pressed="true"/);
  p.elements.get('by-source').dispatchEvent(new Event('click'));
  assert.equal(p.run('selectedSnapshot().src'), 'CENC');
  assert.equal(p.run('chimes'), 1);
});

test('slow Chinese poll stays single-flight; timeout keeps last catalog and retries after 30 seconds', async () => {
  const p = await boot();
  p.advance(34_000);
  assert.equal(p.cn().length, 2);
  assert.equal(p.cn()[1].signal.aborted, false);
  p.advance(11_000);
  await flush();
  assert.equal(p.cn()[1].signal.aborted, true);
  assert.match(p.elements.get('cn-status').textContent, /超时/);
  assert.equal(p.elements.get('jp-status').dataset.state, 'ok');
  assert.equal(p.run('events.cn.size'), 1);
  p.advance(29_999);
  assert.equal(p.cn().length, 2);
  p.advance(1);
  p.cn()[2].reply(cnData);
  await flush();
  assert.equal(p.elements.get('cn-status').dataset.state, 'ok');
});

test('stalled WebSocket handshake is replaced and REST stays active until live recovery', async () => {
  const p = makePage(true);
  p.cn()[0].reply(cnData);
  p.advance(1000);
  p.jp()[0].reply([bulletin('first', {hypo})]);
  await flush();
  p.advance(14_000);
  assert.equal(p.sockets[0].readyState, 3);
  p.advance(1000);
  assert.equal(p.sockets.length, 2);
  p.advance(45_000);
  assert.equal(p.jp().length, 2);
  const next = bulletin('second', {ts:start+55_000, issuedAt:start+60_000, hypo});
  p.jp()[1].reply([next]);
  await flush();
  assert.equal(p.run('events.jp.size'), 2);
  p.sockets.at(-1).open();
  p.jp().at(-1).reply([next]);
  await flush();
  p.sockets.at(-1).message(next);
  assert.equal(p.run('chimes'), 0);
  const count = p.jp().length;
  p.advance(60_000);
  assert.equal(p.jp().length, count);
  p.sockets.at(-1).close();
  p.advance(60_000);
  assert.equal(p.jp().length, count + 1);
});

test('invalid CN rows cannot clear a healthy catalog or advance its successful sync time', async () => {
  const p = await boot();
  p.advance(30_000);
  p.cn()[1].reply({No1:{latitude:null,longitude:115}});
  await flush();
  assert.equal(p.elements.get('cn-status').dataset.state, 'error');
  assert.equal(p.run('events.cn.size'), 1);
  assert.equal(p.run('lastCNSuccess'), start);
});

test('waking during a poll coalesces recovery and backfills without issuing duplicate alerts', async () => {
  const p = await boot();
  p.advance(30_000);
  p.document.dispatchEvent(new Event('visibilitychange'));
  p.windowEvents.dispatchEvent(new Event('online'));
  assert.equal(p.cn().length, 2);
  p.cn()[1].reply(cnData);
  await flush();
  assert.equal(p.cn().length, 3);
  p.cn()[2].reply({...cnData, No2:{...cnData.No1, EventID:'C2'}});
  await flush();
  assert.equal(p.run('events.cn.size'), 2);
  assert.equal(p.run('chimes'), 0);
  p.sockets.at(-1).open();
  assert.match(p.jp().at(-1).url, /offset=0/);
});

test('system sleep while the tab remains visible replaces a half-open socket and quiets queued reports', async () => {
  const p = await boot(true);
  p.suspend(3600_000);
  const buffered = bulletin('buffered', {hypo, ts:start + 60_000, issuedAt:start + 65_000});
  p.sockets[0].message(buffered);
  assert.equal(p.run('chimes'), 0);
  p.advance(0); // The first clock tick after sleep.
  assert.equal(p.sockets[0].readyState, 3);
  assert.equal(p.sockets.length, 2);
  p.sockets[1].open();
  p.jp().at(-1).reply([buffered, bulletin('missed', {hypo, ts:start + 120_000})]);
  p.cn().at(-1).reply(cnData);
  await flush();
  assert.equal(p.run('events.jp.size'), 2);
  assert.equal(p.run('chimes'), 0);
  assert.equal(p.run('activeWaves.size'), 0);
});

test('both catalogs expire old records even while offline', async () => {
  const p = await boot();
  p.sockets[0].message(bulletin('before-sleep', {hypo}));
  p.run("openDetail('jp', 'before-sleep', true); navigator.onLine = false");
  p.windowEvents.dispatchEvent(new Event('offline'));
  p.suspend(86_400_001);
  p.advance(0);
  assert.equal(p.run('events.jp.size + events.cn.size'), 0);
  assert.equal(p.elements.get('event-detail').hidden, true);
  assert.equal(p.elements.get('cn-status').dataset.state, 'error');
});

test('a first empty CN catalog arms live alerts; moving a slot or updating a place does not repeat them', async () => {
  const p = makePage(true);
  p.sockets[0].open();
  p.jp()[0].reply([]);
  p.cn()[0].reply({});
  await flush();
  assert.equal(p.elements.get('cn-status').dataset.state, 'ok');
  const quake = {...cnData.No1, EventID:'', depth:null};
  p.advance(30_000);
  p.cn()[1].reply({No1:quake});
  await flush();
  p.advance(0);
  assert.equal(p.run('chimes'), 1);
  assert.equal(p.run('[...events.cn.values()][0].ts'), Date.parse('2026-11-30T02:00:00Z'));
  assert.match(p.elements.get('cn-list').innerHTML, /深度待报/);
  p.advance(30_000);
  p.cn()[2].reply({No2:{...quake, location:'更新震中名称'}});
  await flush();
  p.advance(0);
  assert.equal(p.run('chimes'), 1);
  assert.match(p.elements.get('cn-list').innerHTML, /更新震中名称/);
});

test('CENC keeps signed coordinates, filters the view only and never announces toggles or reappearing IDs', async () => {
  const p = await boot(true);
  const outside = {...cnData.No1,EventID:'west',location:'冰岛',latitude:'64.65',longitude:'-17.25'};
  const south = {...outside,EventID:'south',location:'南半球',latitude:'-9.80',longitude:'121.40'};
  const catalog = {...cnData,No2:outside,No3:south,No4:{...outside,EventID:'bad',latitude:'-191'}};
  async function poll(data) {
    p.advance(30_000);
    p.cn().at(-1).reply(data);
    await flush();
    p.advance(0);
  }
  await poll(catalog);
  assert.equal(p.run('events.cn.size'), 3);
  assert.equal(p.run('markers.cn.size'), 1);
  const scope = p.elements.get('cn-scope');
  scope.value = 'all';
  scope.dispatchEvent(new Event('change'));
  assert.equal(p.run('markers.cn.size'), 3);
  assert.match(p.elements.get('cn-list').innerHTML, /冰岛/);
  await poll(cnData);
  await poll(catalog);
  assert.equal(p.run('chimes'), 0);
  assert.equal(p.run("events.cn.get('south').lat"), -9.8);
  p.run("openDetail('cn','west',true)");
  scope.value = 'region';
  scope.dispatchEvent(new Event('change'));
  assert.equal(p.elements.get('event-detail').hidden, true);
  assert.equal(p.run('markers.cn.size'), 1);
});

test('cross-agency comparison updates in both directions without merging, even across the date line', async () => {
  const p = await boot();
  p.sockets[0].message(bulletin('jp', {hypo:{...hypo,latitude:43.7,longitude:179.75}}));
  p.run("openDetail('jp','jp',true)");
  assert.equal(p.elements.get('comparison').hidden, true);
  const near = {...cnData.No1,EventID:'near',time:'2026-11-30 10:59:46',latitude:'43.7',longitude:'-179.5',
    location:'<img src=x>',ReportTime:'2026-11-30 11:00:04'};
  p.advance(30_000);
  p.cn()[1].reply({No1:near,No2:{...near,EventID:'far',longitude:170},
    No3:{...near,EventID:'old',time:'2026-11-30 10:58:29'}});
  await flush();
  assert.equal(p.run('relatedReports(selectedSnapshot()).length'), 1);
  assert.equal(p.elements.get('comparison').hidden, false);
  assert.match(p.elements.get('candidates').innerHTML, /&lt;img src=x&gt;.*[\s\S]*14 秒.*60 km/);
  assert.equal(p.run('events.jp.size + events.cn.size'), 4);
  p.run("showAllCN = true; renderCatalog('cn'); openDetail('cn','near',false)");
  assert.match(p.elements.get('candidates').innerHTML, /JMA/);
  assert.equal(p.run('selectedSnapshot().publishedAt'), start + 4000);
  assert.equal(p.run('selectedSnapshot().receivedAt'), start + 30000);
});

test('CENC revisions preserve the selected version and do not roll back on a late snapshot', async () => {
  const p = await boot(true);
  const element = id => p.elements.get(id);
  const poll = async (magnitude, depth, clock) => {
    p.advance(30_000);
    p.cn().at(-1).reply({No2:{...cnData.No1,magnitude,depth,ReportTime:'2026-11-30 '+clock}});
    await flush();
    p.advance(0);
  };
  p.run("openDetail('cn','C1',true)");
  await poll(4.1, 12, '10:05:00');
  assert.match(element('report-change').textContent, /深度 10 km → 深度 12 km.*M3.5 → M4.1/);
  element('prev-report').dispatchEvent(new Event('click'));
  assert.match(element('detail-summary').textContent, /M3.5/);
  assert.match(element('detail-times').textContent, /发布 未提供/);
  await poll(3.7, 11, '10:03:00');
  assert.equal(p.run('selectedSnapshot().mag'), 3.5);
  assert.equal(p.run("events.cn.get('C1').mag"), 4.1);
  element('next-report').dispatchEvent(new Event('click'));
  assert.equal(p.run('selectedSnapshot().mag'), 3.7);
  element('last-report').dispatchEvent(new Event('click'));
  await poll(4.1, 12, '10:05:00');
  assert.equal(p.run('selectedSnapshot().receivedAt'), start+30_000);
  assert.equal(p.run("cnVersions.get('C1').length"), 3);
  assert.equal(p.run('chimes'), 0);
  p.run('navigator.onLine = false');
  p.windowEvents.dispatchEvent(new Event('offline'));
  p.suspend(86_400_001);
  p.advance(0);
  assert.equal(p.run('cnVersions.size'), 0);
});
