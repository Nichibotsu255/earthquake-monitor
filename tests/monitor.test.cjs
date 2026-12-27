const {test} = require('node:test');
const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const html = readFileSync(path.join(__dirname, '..', 'earthquake-monitor.html'), 'utf8');
const script = html.match(/<script>([\s\S]*?)<\/script>/)[1];
const start = Date.parse('2026-11-30T03:00:00Z');
const flush = () => new Promise(resolve => setImmediate(resolve));

function makePage(withMap = false, now = start, search = '', storage = new Map()) {
  let nextTimer = 1;
  const timers = new Map(), requests = [], sockets = [];
  const elements = new Map([...html.matchAll(/\bid="([^"]+)"/g)].map(([, id]) => [id,
    Object.assign(new EventTarget(), {
      id, value:'', style:{}, dataset:{}, textContent:'', innerHTML:'', classList:{add(){},remove(){},toggle(){}},
      showModal(){this.open = true;}, close(){this.open = false;},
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
    return {addTo(){this.visible = true; return this;}, on(){}, remove(){this.visible = false;},
      openTooltip(){this.opened = true;}, setRadius(n){this.radius = n;}, setStyle(){}};
  }
  const document = Object.assign(new EventTarget(), {
    getElementById:id => elements.get(id), querySelectorAll:() => [], activeElement:null, hidden:false,
    body:{dataset:{},classList:{add(){}}}
  });
  elements.get('main').append = () => {};
  const windowEvents = new EventTarget();
  const scope = {
    document, location:{search,pathname:'/earthquake-monitor.html'}, navigator:{onLine:true}, CSS:{escape:String}, WebSocket:Socket, AbortController, TextDecoder,
    Date:class extends Date {
      constructor(...args) { super(...(args.length ? args : [now])); }
      static now() { return now; }
    },
    localStorage:{getItem:key => storage.get(key) ?? null, setItem:(k,v) => storage.set(k,v)},
    L:withMap ? {map:() => ({handlers:{}, on(name,fn){
        const previous = this.handlers[name];
        this.handlers[name] = (...args) => { previous?.(...args); fn(...args); };
      },
      setView(){this.views = (this.views || 0) + 1;}, flyTo(){}, removeLayer(){}, getContainer:() => elements.get('map'),
      fitBounds(coords, options){this.fitCount = (this.fitCount || 0) + 1; this.bounds = coords; this.fit = options;}}),
      Layer:layer, tooltip:() => ({setLatLng(){return this;}, setContent(text){scope.tip = text; return this;}, addTo(){return this;},remove(){scope.tip = '';}}),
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
    us:() => requests.filter(r => r.url.includes('usgs.gov')),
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
  assert.equal(p.elements.get('stat-mag').textContent, 'M3.8');
  assert.equal(p.elements.get('stat-int').textContent, '4');
  assert.equal(p.elements.get('stat-depth').textContent, '0 km');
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
        assert.equal(p.elements.get('stat-mag').textContent,'M7.2');
        assert.equal(p.elements.get('stat-int').textContent,'5強');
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
    assert.equal(el('stat-mag').textContent === 'M7.2', index >= 4);
    assert.equal(el('detail-observations').innerHTML.includes('別海町常盤'), index >= 6);
    assert.equal(p.run('plotted.length'), index < 6 ? 0 : count);
    assert.equal(p.run('[...markers.jp.values()][0].visible'), index >= 4);
    assert.equal(p.run('[...markers.cn.values()][0].visible'), index === 7);
  }
  p.windowEvents.dispatchEvent(new Event('online'));
  p.document.dispatchEvent(new Event('visibilitychange'));
  p.advance(120_000);
  assert.equal(p.jp().length + p.cn().length + p.sockets.length, 0);
  assert.equal(p.run('chimes'), 0);
});

test('station coordinates use degrees and minutes, exclude estimates, areas and unknown names', () => {
  const p = makePage(false, start, '?example=hokkaido');
  const coords = point => p.run('stationCoordinates(' + JSON.stringify(point) + ')');
  const known = {addr:'別海町常盤＊', scale:50, isArea:false};
  assert.deepEqual([...coords(known)], [43.4,145 + 7/60]);
  assert.deepEqual([...coords({...known,addr:'標津町北2条'})], [...coords({...known,addr:'標津町北２条'})]);
  assert.equal(coords({...known,isArea:true}), null);
  assert.equal(coords({...known,scale:46}), null);
  assert.equal(coords({...known,addr:'別海町'}), null);
  assert.equal(p.elements.get('station-fit').disabled, true);
  assert.match(p.elements.get('detail-observations').innerHTML, /別海町常盤/);
  assert.doesNotMatch(p.elements.get('detail-observations').innerHTML, /data-point/);
});

test('complete station distribution, paged rows and combined filters share one map selection', () => {
  const p = makePage(true, start, '?example=hokkaido');
  const el = id => p.elements.get(id);
  const listSize = () => (el('detail-observations').innerHTML.match(/data-point=/g) || []).length;
  assert.deepEqual([...el('distribution').innerHTML.matchAll(/<b>(\d+)<\/b>/g)].map(m => +m[1]), [622,407,148,34,8,1]);
  assert.equal(p.run('new Set(plotted.map(r => r.p.addr)).size'), 1220);
  assert.equal(p.run('map.bounds.length'), 1222); // Includes both sources.
  assert.equal(listSize(), 20);
  p.run('const firstLayer = stationLayer');
  el('more-readings').dispatchEvent(new Event('click'));
  assert.equal(listSize(), 70);
  assert.equal(p.run('stationLayer === firstLayer && firstLayer.visible'), true);
  p.run('filterReadings(45)');
  assert.equal(p.run('map.bounds.length'), 8);
  assert.equal(listSize(), 8);
  assert.equal(p.run('firstLayer === stationLayer && firstLayer.visible'), true);
  el('station-query').value = '北海道 別海町常盤';
  el('station-query').dispatchEvent(new Event('input'));
  assert.equal(listSize(), 0);
  assert.equal(p.run('stationLayer'), null);
  assert.match(el('detail-observations').innerHTML, /没有匹配/);
  p.run('filterReadings(50); focusStations(plotted[0].index)');
  assert.equal(p.run('map.bounds.length'), 1);
  assert.match(p.run('tip'), /別海町常盤.*震度5強/);
  el('station-reset').dispatchEvent(new Event('click'));
  assert.equal(el('station-query').value, '');
  assert.equal(p.run('plotted.length'), 1220);
  assert.equal(listSize(), 20);
});

test('silent report playback pauses on input and backgrounding, ends on the final report', () => {
  const p = makePage(true, start, '?example=hokkaido');
  const click = id => p.elements.get(id).dispatchEvent(new Event('click'));
  const step = () => Number(p.elements.get('report-slider').value);
  click('play-reports');
  assert.equal(step(), 1);
  p.advance(2499);
  assert.equal(step(), 1);
  p.advance(1);
  assert.equal(step(), 2);
  click('play-reports');
  p.advance(5000);
  assert.equal(step(), 2);
  click('play-reports');
  click('next-report');
  p.advance(5000);
  assert.equal(step(), 3);
  click('play-reports');
  p.document.hidden = true;
  p.document.dispatchEvent(new Event('visibilitychange'));
  p.document.hidden = false;
  p.advance(5000);
  assert.equal(step(), 3);
  click('play-reports');
  p.advance(12500);
  assert.equal(step(), 8);
  assert.equal(p.run('reportTimer'), null);
  assert.equal(p.run('plotted.length'), 1220);
  click('play-reports');
  p.run('openDetail("cn", [...events.cn.keys()][0], true)');
  p.advance(20000);
  assert.equal(p.run('reportTimer'), null);
  assert.equal(p.run('stationLayer'), null);
  assert.equal(p.run('selectedSnapshot().src'), 'CENC');
  assert.equal(p.run('chimes'), 0);
});

test('live station map leaves unmatched readings visible and closes cleanly on narrow screens', async () => {
  const p = await boot(true);
  const known = {pref:'北海道',addr:'別海町常盤',scale:50,isArea:false};
  p.sockets[0].message(bulletin('live-stations', {points:[known, {...known,addr:'不明測点'}, {...known,scale:46}]}));
  p.run('window.innerWidth = 375; openDetail("jp","live-stations",true)');
  assert.equal(p.run('plotted.length'), 1);
  assert.match(p.elements.get('station-info').textContent, /1 站坐标未匹配/);
  assert.match(p.elements.get('detail-observations').innerHTML, /不明測点[\s\S]*推定/);
  assert.doesNotMatch(p.elements.get('distribution').innerHTML, /data-grade="46"/);
  p.elements.get('station-fit').dispatchEvent(new Event('click'));
  assert.equal(p.elements.get('station-back').hidden, false);
  p.elements.get('station-back').dispatchEvent(new Event('click'));
  assert.equal(p.elements.get('station-back').hidden, true);
  p.run('closeDetail()');
  assert.equal(p.run('stationLayer'), null);
  assert.equal(p.elements.get('station-key').hidden, true);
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

test('display filters combine across views without discarding records or changing sound', async () => {
  const p = await boot(true);
  const el = id => p.elements.get(id);
  const change = (name,value) => {
    const input = el('filter-' + name);
    input.value = value;
    input.dispatchEvent(new Event(name === 'place' ? 'input' : 'change'));
  };
  p.sockets[0].message(bulletin('j1', {hypo, points:[station]}));
  p.run("openDetail('jp','j1',true)");
  el('start-replay').dispatchEvent(new Event('click'));
  change('place',' 鹿児島県　瀬戸内町 ');
  assert.equal(p.run('markers.cn.size'), 0);
  assert.equal(p.run('markers.jp.size'), 1);
  assert.match(el('total-s').textContent, /显示 1 条/);
  el('by-time').dispatchEvent(new Event('click'));
  assert.match(el('all-list').innerHTML, /奄美大島近海/);
  assert.match(el('all-list').innerHTML, /测站 · 鹿児島県 瀬戸内町/);
  change('source','CENC');
  assert.match(el('all-list').innerHTML, /没有符合/);
  assert.equal(el('event-detail').hidden, true);
  assert.equal(p.run('activeWaves.size'), 0);
  p.sockets[0].message(bulletin('j2', {hypo:{...hypo,longitude:135}}));
  assert.equal(p.run('chimes'), 2);
  assert.equal(p.run('activeWaves.size'), 0);
  assert.equal(p.run('markers.jp.size'), 0);
  change('place','测试');
  assert.match(el('all-list').innerHTML, /测试震中/);
  el('reset-filters').dispatchEvent(new Event('click'));
  assert.equal(p.run('markers.jp.size + markers.cn.size'), 3);
  assert.equal(p.run('chimes'), 2);
  assert.equal(p.run('activeWaves.size'), 0);
  assert.equal(p.run('chronological'), true);
});

test('minimum magnitude includes the threshold and admits an initially unlocated report after an update', async () => {
  const p = await boot(true);
  const mag = p.elements.get('filter-mag');
  mag.value = '4';
  mag.dispatchEvent(new Event('change'));
  p.sockets[0].message(bulletin('initial', {points:[area]}));
  assert.equal(p.run("visibleItems('jp').length + visibleItems('cn').length"), 0);
  p.sockets[0].message(bulletin('located', {hypo:{...hypo,magnitude:4},points:[station],issuedAt:start+1000}));
  assert.equal(p.run('markers.jp.size'), 1);
  assert.equal(p.run('chimes'), 1);
  assert.match(p.elements.get('jp-list').innerHTML, /M4.0/);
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
  assert.equal(element('stat-mag').textContent, 'M3.5');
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

function setField(page, id, value, type = 'change') {
  const node = page.elements.get(id);
  if (typeof value === 'boolean') node.checked = value;
  else node.value = String(value);
  node.dispatchEvent(new Event(type));
}
function click(page,id) {
  page.elements.get(id).dispatchEvent(new Event('click'));
}

test('display, alert and layer preferences round trip without putting events into storage', () => {
  const storage = new Map();
  const p = makePage(true,start,'',storage);
  click(p,'by-time');
  setField(p,'filter-mag',4);
  setField(p,'filter-source','JMA');
  setField(p,'filter-place','北海道','input');
  setField(p,'cn-scope','all');
  setField(p,'density','compact');
  setField(p,'volume',34,'input');
  setField(p,'pref-follow',false);
  setField(p,'pref-sound',false);
  setField(p,'alert-place','北海道、四川','input');
  setField(p,'alert-mag',5);
  setField(p,'alert-int',45);
  setField(p,'quiet',true);
  setField(p,'report-pace',1250);
  setField(p,'layer-labels',false);
  p.run('map.getCenter=()=>({wrap:()=>({lat:32.1,lng:119.1})}); map.getZoom=()=>7; map.handlers.dragstart(); map.handlers.moveend()');
  assert.equal(storage.size,1);
  const restored = makePage(true,start,'',storage);
  assert.equal(restored.run('chronological && showAllCN && !soundOn && !autoFollow'),true);
  assert.equal(restored.document.body.dataset.density,'compact');
  assert.equal(restored.run('filters.place + filters.source + filters.minMag'),'北海道JMA4');
  assert.equal(restored.run('prefs.view.join()'),'32.1,119.1,7');
  assert.equal(restored.run('initialCatalogs.size'),0);
  assert.equal(restored.run('prefs.quiet && !prefs.layers.labels && prefs.volume===34 && prefs.alertMag===5 && prefs.alertInt===45'),true);
  const example = makePage(true,start,'?example=hokkaido',storage);
  assert.equal(example.run('plotted.length'),1220);
  assert.equal(example.run('reportDuration'),1250);
  assert.equal(example.run('chronological || !!filters.source || isQuiet(new Date(2026,3,5,11,30))'),false);
  assert.equal(example.sockets.length + example.cn().length + example.jp().length,0);
  setField(example,'layer-stations',false);
  const saved = JSON.parse([...storage.values()][0]);
  assert.equal(saved.source,'JMA');
  assert.equal(saved.place,'北海道');
  assert.deepEqual(saved.view,[32.1,119.1,7]);
  assert.equal(saved.events,undefined);
  assert.equal(saved.points,undefined);
  assert.equal(JSON.stringify(saved).includes('別海町常盤'),false);
  setField(restored,'remember-view',false);
  assert.equal(restored.run('prefs.view'),null);
});

test('malformed or unavailable storage keeps defaults and does not disable the monitor', () => {
  const key = 'eq.monitor.settings.v1';
  for (const invalid of ['{',JSON.stringify({volume:-1, view:[80,360,3], start:'98:99', quiet:'yes', pace:0, layers:null})]) {
    const p = makePage(false,start,'',new Map([[key,invalid]]));
    assert.equal(p.run('prefs.volume===70 && prefs.view===null && prefs.layers.labels && !prefs.quiet && reportDuration===2500'),true);
    assert.equal(p.sockets.length,1);
  }
  const fail = () => {throw Error('blocked');};
  const p = makePage(false,start,'',{get:fail,set:fail});
  setField(p,'volume',22,'input');
  assert.match(p.elements.get('save-status').textContent,/仅本页/);
  assert.equal(p.run('prefs.volume'),22);
});

test('pause retains the fractional interval, scrubbing coalesces frames and the replay camera stays fixed', () => {
  const p = makePage(true,start,'?example=hokkaido');
  const step = () => +p.elements.get('report-slider').value;
  const slider = p.elements.get('report-slider');
  const animations = [];
  p.elements.get('report-thumb').animate = (keys,options) => {
    const a={keys,options,cancel(){this.stopped=true;}};
    animations.push(a);
    return a;
  };
  click(p,'play-reports');
  assert.equal(step(),1);
  assert.equal(animations.at(-1).options.duration,2500);
  p.advance(1000);
  click(p,'play-reports');
  assert.ok(animations.at(-1).stopped);
  assert.ok(Math.abs(p.run('railFraction') - .4/7)<1e-7);
  p.advance(8000);
  click(p,'play-reports');
  assert.equal(animations.at(-1).options.duration,1500);
  p.advance(1499);
  assert.equal(step(),1);
  p.advance(1);
  assert.equal(step(),2);
  p.advance(15000);
  assert.equal(step(),8);
  assert.equal(p.run('map.fitCount'),1);
  assert.equal(p.run('map.views || 0'),0);
  p.run('const frames=[]; requestAnimationFrame = fn => frames.push(fn)');
  slider.dispatchEvent(new Event('pointerdown'));
  for (const value of [7.8,6.3,3.2,4.24]) setField(p,'report-slider',value,'input');
  assert.equal(p.run('frames.length'),1);
  assert.equal(p.run('selected.position'),8);
  p.run('frames.shift()()');
  assert.equal(step(),4.24);
  assert.equal(p.run('selected.position'),4);
  assert.equal(p.run('plotted.length'),0);
  slider.dispatchEvent(new Event('change'));
  assert.equal(step(),4);
  slider.dispatchEvent(Object.assign(new Event('keydown'),{key:'ArrowRight'}));
  assert.equal(step(),5);
  setField(p,'report-pace',625);
  click(p,'play-reports');
  p.advance(1875);
  assert.equal(step(),8);
  assert.equal(p.run('reportTimer'),null);
  assert.equal(p.run('map.fitCount'),1);
  assert.equal(p.run('chimes'),0);
});

test('thresholds accept either configured JMA scale or magnitude, never apply intensity to CENC', async () => {
  const p = await boot();
  setField(p,'alert-mag',5);
  setField(p,'alert-int',40);
  setField(p,'alert-place','大阪，北海道、四川','input');
  const allowed = (src,mag,intScale,place='北海道東方沖',points=[]) =>
    p.run('matchesAlert('+JSON.stringify({src,mag,intScale,place,points})+')');
  assert.equal(allowed('JMA',null,40),true);
  assert.equal(allowed('JMA',4.9,30),false);
  assert.equal(allowed('JMA',5,null),true);
  assert.equal(allowed('JMA',4,46),false);
  assert.equal(allowed('JMA',5,50,'東京'),false);
  assert.equal(allowed('JMA',5,50,'東京',[{pref:'北海道',addr:'別海町常盤'}]),true);
  assert.equal(allowed('CENC',4,50,'四川宜宾'),false);
  assert.equal(allowed('CENC',5,null,'四川宜宾'),true);
  setField(p,'alert-mag',0);
  assert.equal(allowed('CENC',2,null,'四川宜宾'),true);
  assert.equal(allowed('JMA',6,null),false);
});

test('a previously unqualified report can notify once on a qualifying revision', async () => {
  const p = await boot();
  setField(p,'alert-mag',5);
  const send = (id,mag,delay) => p.sockets[0].message(bulletin(id,{points:[station],
    issuedAt:start+delay,hypo:{...hypo,magnitude:mag}}));
  send('low',3,0);
  assert.equal(p.run('chimes'),0);
  p.advance(1000);
  send('threshold',5,1000);
  send('threshold',5,1000);
  send('revision',5.1,1500);
  assert.equal(p.run('chimes'),1);
  const emit = mag => p.run('renderCN([{src:"CENC",id:"c2",ts:Date.now(),mag:'+mag+',lat:34,lon:104,place:"四川",depth:10}],false)');
  emit(4);
  p.advance(1000);
  assert.equal(p.run('chimes'),1);
  emit(5);
  p.advance(1000);
  emit(6);
  p.advance(1000);
  assert.equal(p.run('chimes'),2);
  assert.equal(p.run('waitingJP.size + waitingCN.size'),0);
});

test('quiet hours cover midnight with an exclusive end; quiet events are never rebroadcast', async () => {
  const p = await boot(true);
  setField(p,'quiet',true);
  const quiet = (h,m=0) => p.run('isQuiet(new Date(2026,1,10,'+h+','+m+'))');
  assert.deepEqual([quiet(21,59),quiet(22),quiet(0),quiet(6,59),quiet(7)],[false,true,true,true,false]);
  setField(p,'quiet-start','08:00');
  setField(p,'quiet-end','10:00');
  assert.equal(quiet(9),true);
  assert.equal(quiet(10),false);
  setField(p,'quiet-end','08:00');
  assert.equal(quiet(10),true);
  p.run('let banners=0; showAlert=()=>banners++');
  const event = bulletin('q',{hypo,points:[station]});
  p.sockets[0].message(event);
  p.run('renderCN([{src:"CENC",id:"q",ts:Date.now(),lat:32,lon:110,mag:5,place:"quiet"}],false)');
  p.advance(1000);
  setField(p,'quiet',false);
  p.sockets[0].message(event);
  assert.equal(p.run('events.jp.size + events.cn.size'),2);
  assert.equal(p.run('banners + chimes'),0);
});

test('layer toggles preserve selection, prevent future markers and stop waves without replay', () => {
  const p = makePage(true,start,'?example=hokkaido');
  const visible = () => p.run('[...markers.jp.values(),...markers.cn.values()].filter(m=>m.visible).length');
  p.run('chooseReport(7)');
  assert.equal(visible(),1);
  setField(p,'layer-epicenters',false);
  assert.equal(visible(),0);
  setField(p,'layer-stations',false);
  assert.equal(p.run('stationLayer'),null);
  assert.equal(p.elements.get('station-fit').disabled,true);
  assert.match(p.elements.get('detail-observations').innerHTML,/別海町常盤/);
  click(p,'start-replay');
  assert.equal(p.run('activeWaves.size'),1);
  setField(p,'layer-waves',false);
  assert.equal(p.run('activeWaves.size'),0);
  p.run('const layoutChanges=[]; baseStyle={gl:{getLayoutProperty(){},setLayoutProperty(...args){layoutChanges.push(args)}},labels:[["city","visible"]]}');
  setField(p,'layer-labels',false);
  assert.equal(p.run('layoutChanges.at(-1)[2]'),'none');
  click(p,'reset-layers');
  assert.equal(p.run('activeWaves.size'),0);
  assert.equal(visible(),1);
  assert.equal(p.run('selected.position'),7);
  assert.equal(p.run('plotted.length'),830);
  assert.equal(p.run('chimes'),0);
});

test('hiding old epicentres keeps the selected event and leaves the catalog intact', async () => {
  const p = await boot(true);
  p.sockets[0].message(bulletin('older',{ts:start-3600001,hypo}));
  setField(p,'layer-history',false);
  const visible = () => p.run('markers.jp.get("older").visible');
  assert.equal(visible(),false);
  assert.equal(p.run('events.jp.size'),1);
  p.run('openDetail("jp","older",false)');
  assert.equal(visible(),true);
  p.run('closeDetail()');
  assert.equal(visible(),false);
  assert.match(p.elements.get('jp-list').innerHTML,/奄美/);
});

test('data source health separates network time, publication age, failures and reconnects', async () => {
  const p=makePage(true);
  const ws=p.sockets[0];
  ws.open();
  p.advance(243);
  p.jp()[0].reply([]);
  p.cn()[0].reply(cnData);
  await flush();
  ws.message(bulletin('new',{hypo}));
  click(p,'sources-btn');
  assert.equal(p.run('health.lastLatency'),243);
  assert.equal(p.run('health.jp.duration'),243);
  assert.match(p.elements.get('health-jp').innerHTML,/243 ms/);
  const last=p.run('lastCNSuccess');
  ws.close();
  p.advance(1000);
  assert.equal(p.run('health.connections'),2);
  assert.equal(p.run('health.disconnects'),1);
  p.sockets[1].open();
  p.jp().at(-1).reply([]);
  await flush();
  p.advance(29000);
  p.cn().at(-1).reply({No1:{latitude:'bad'}});
  await flush();
  assert.equal(p.run('health.cn.failures'),1);
  assert.equal(p.run('lastCNSuccess'),last);
  assert.match(p.elements.get('health-cn').innerHTML,/最近失败/);
  click(p,'sync-now');
  const counts=[p.jp().length,p.cn().length];
  click(p,'sync-now');
  assert.deepEqual([p.jp().length,p.cn().length],counts);
  p.cn().at(-1).reply(cnData);
  p.jp().at(-1).reply([]);
  await flush();
  assert.equal(p.run('health.cn.consecutive'),0);
  assert.equal(p.run('health.cn.attempts'),3);
  assert.equal(p.run('health.cn.failures'),1);
  assert.equal(p.run('chimes'),1);
});

test('a day on a quiet socket silently checks history without turning an old quake into an outage', async () => {
  const p = await boot();
  const record = bulletin('existing',{hypo,points:[station]});
  for (let i=1; i<=24*120+1; i++) {
    p.advance(30_000);
    p.cn().at(-1).reply(cnData);
    if (i % 10 === 0) p.jp().at(-1).reply([record]);
    await flush();
  }
  assert.equal(p.sockets.length,1);
  assert.equal(p.jp().length,289);
  assert.equal(p.cn().length,2882);
  assert.equal(p.run('events.jp.size + events.cn.size'),0);
  assert.equal(p.run('chimes'),0);
  assert.equal(p.run('health.jp.failures + health.cn.failures'),0);
  assert.equal(p.elements.get('jp-status').dataset.state,'ok');
  assert.equal(p.elements.get('cn-status').dataset.state,'ok');
});

test('the station surface draws by intensity, handles hover and scales without allocating a marker per station', () => {
  const p = makePage(true,start,'?example=hokkaido');
  p.run(`
    const vector = (x,y) => ({x,y, multiplyBy:k => vector(x*k,y*k), divideBy:k => vector(x/k,y/k),
      round:() => vector(Math.round(x),Math.round(y)), add:q => vector(x+q.x,y+q.y), subtract:q => vector(x-q.x,y-q.y)});
    let paths=0, arcs=0, draws=0, scaled=0, removed=0;
    const ctx={setTransform(){},clearRect(){},fill(){draws++},stroke(){}};
    const canvas={style:{},getContext:()=>ctx,remove(){removed++}};
    window.Path2D = class { constructor(){paths++} moveTo(){} arc(){arcs++} };
    window.devicePixelRatio=3;
    window.performance={now:()=>1};
    window.cancelAnimationFrame=()=>{};
    L.DomUtil={create:()=>canvas,setPosition(){},setTransform(){scaled++}};
    Object.assign(map,{getPane(){},getZoom:()=>5,getCenter:()=>[43,143],getZoomScale:()=>2,getSize:()=>vector(3840,2160),
      layerPointToLatLng:x=>x,project:x=>vector(100,100),containerPointToLayerPoint:x=>x,
      latLngToLayerPoint:([lat,lon])=>vector(lon,lat)});
    stationLayer.onAdd(); stationLayer.setRows(plotted);
    const eventsForMap=stationLayer.getEvents();
    eventsForMap.mousemove({layerPoint:vector(145,43)});
  `);
  assert.equal(p.run('arcs'),1220);
  assert.equal(p.run('paths'),6);
  assert.equal(p.run('draws'),6);
  assert.equal(p.run('canvas.width*canvas.height < 16_020_000'),true);
  assert.match(p.run('tip'),/別海町常盤/);
  p.run('eventsForMap.zoom(); eventsForMap.moveend()');
  assert.equal(p.run('scaled'),1);
  assert.equal(p.run('tip'),'');
  p.run('stationLayer.onRemove()');
  assert.equal(p.run('removed'),1);
});

test('the settings sheet pauses playback and returns to the same historical step without a feed request', () => {
  const p = makePage(true,start,'?example=hokkaido');
  click(p,'play-reports');
  p.advance(2600);
  click(p,'settings-btn');
  click(p,'tab-health');
  assert.equal(p.elements.get('sync-now').disabled,true);
  assert.equal(p.elements.get('panel-health').hidden,false);
  click(p,'sync-now');
  click(p,'done-settings');
  p.advance(30000);
  assert.equal(p.run('selected.position'),2);
  assert.equal(p.jp().length+p.cn().length+p.sockets.length,0);
  assert.equal(p.run('reportTimer'),null);
});

function usgsFeature(id, fields = {}, coordinates = [-149.949, 61.466, 20.9]) {
  return {type:'Feature', id, geometry:{type:'Point', coordinates},
    properties:{type:'earthquake', status:'automatic', mag:3.1, place:'Alaska',
      time:start - 60_000, updated:start - 5000, ...fields}};
}

function usgsFeed(...features) {
  return {type:'FeatureCollection', metadata:{status:200, count:features.length, generated:start}, features};
}

test('USGS reads UTC milliseconds and signed GeoJSON coordinates, preserving raw M2.48 and revision time', () => {
  const p = makePage();
  const raw = usgsFeed(usgsFeature('west', {mag:2.48, url:'javascript:bad()'}, [-180,-90,0]),
    usgsFeature('east', {time:start, updated:null, place:null}, [180,90,null]));
  const [newest, west] = p.run('parseUSGS(' + JSON.stringify(raw) + ')');
  assert.equal(p.run('USGS_REFRESH'), 60_000);
  assert.match(p.run('USGS_URL'), /\/summary\/2\.5_day\.geojson$/);
  assert.equal(newest.id, 'east');
  assert.equal(newest.depth, null);
  assert.equal(newest.updatedAt, null);
  assert.equal(newest.issuedAt, start);
  assert.deepEqual(JSON.parse(JSON.stringify(west)), {
    id:'west', ts:start - 60_000, issuedAt:start - 5000, publishedAt:null, updatedAt:start - 5000,
    lat:-90, lon:-180, mag:2.48, depth:0, place:'Alaska', src:'USGS', intScale:null, points:[],
    url:'https://earthquake.usgs.gov/earthquakes/eventpage/west'
  });
});

test('USGS applies the latest revision, withdrawal or reclassification regardless of array order', () => {
  const p = makePage();
  const rows = [usgsFeature('live'), usgsFeature('gone'), usgsFeature('blast'),
    usgsFeature('live', {mag:4, updated:start, status:'reviewed'}),
    {...usgsFeature('gone', {updated:start, status:'deleted'}), geometry:null},
    usgsFeature('blast', {updated:start, type:'quarry blast'})];
  for (const features of [rows, [...rows].reverse()]) {
    const items = p.run('parseUSGS(' + JSON.stringify(usgsFeed(...features)) + ')');
    assert.equal(items.length, 1);
    assert.equal(items[0].id, 'live');
    assert.equal(items[0].mag, 4);
  }
});

test('USGS distinguishes valid empty snapshots from broken catalogs and ignores isolated malformed rows', () => {
  const p = makePage();
  const parse = raw => p.run('parseUSGS(' + JSON.stringify(raw) + ')');
  const bad = [null, {}, usgsFeature(''), usgsFeature('a', {}, [180.01,10,1]),
    usgsFeature('b', {}, [0,-91,1]), usgsFeature('c', {}, [null,0,1]), usgsFeature('d', {mag:null}),
    usgsFeature('e', {time:start + 60_001, updated:null}), usgsFeature('f', {updated:start + 60_001})];
  for (const raw of [null, {}, {type:'FeatureCollection'}, {...usgsFeed(), metadata:{status:503}},
    {...usgsFeed(), metadata:{count:1}}, usgsFeed(...bad)]) assert.throws(() => parse(raw), /目录/);
  assert.equal(parse(usgsFeed(...bad, usgsFeature('ok'))).length, 1);
  assert.equal(parse(usgsFeed()).length, 0);
  assert.equal(parse(usgsFeed(usgsFeature('old', {time:start - 86_400_001}),
    usgsFeature('deleted', {status:'deleted'}), usgsFeature('nonquake', {type:'explosion'}))).length, 0);
});


test('comparison spans the catalogs, keeps independent IDs, and includes the exact time and distance limits', () => {
  const p = makePage();
  p.run(`
    const anchor = {src:'JMA',id:'same',lat:0,lon:0,ts:Date.now()-120000,mag:4,depth:6,place:'原报'};
    const put = (region,src,id,changes = {}) => events[region].set(id,{...anchor,src,id,...changes});
    put('jp','JMA','same');
    put('jp','JMA','other');
    put('cn','CENC','same',{ts:anchor.ts-90000,lat:150/6371*180/Math.PI,depth:0});
    put('cn','CENC','far',{lat:150.01/6371*180/Math.PI});
    put('cn','CENC','late',{ts:anchor.ts+90001});
    put('cn','CENC','missing',{lon:null});
    put('us','USGS','same',{ts:anchor.ts+123,depth:-0.75,place:'<img src=x>'});
    put('us','USGS','second',{ts:anchor.ts+90000,depth:null});
    put('tw','CWA','same',{ts:anchor.ts-1250});
    showAllCN = true;
    renderComparison(anchor);
  `);
  assert.equal(p.run("relatedReports(anchor).map(m => m.region + '/' + m.other.id).join()"),
    'us/same,tw/same,us/second,cn/same');
  assert.equal(p.run('relatedReports(anchor,true).length'), 1);
  const html = p.elements.get('candidates').innerHTML;
  assert.match(html, /&lt;img src=x&gt;/);
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /深度 -0.75 km[\s\S]*\.123（本地）[\s\S]*0\.123 秒/);
  assert.match(html, /深度待报/);
  assert.match(html, /深度 0 km[\s\S]*90 秒 \/ 约 150 km/);
  assert.equal(p.run('events.jp.size + events.cn.size + events.us.size + events.tw.size'), 9);
});

test('time index is reused, then refreshed on replacement, pruning or explicit revision', () => {
  const p = makePage();
  p.run(`
    const base = {id:'1',src:'JMA',ts:Date.now(),lat:12,lon:120};
    const located = {...base,src:'USGS'};
    const old = {...located,ts:base.ts-90001};
    let scans = 0;
    events.us.set('1', located);
    events.us.values = function () { scans++; return Map.prototype.values.call(this); };
    for (let i = 0; i < 250; i++) relatedReports(base);
  `);
  assert.equal(p.run('scans'), 1);
  assert.equal(p.run("events.us = new Map([['1',old]]); relatedReports(base).length"), 0);
  assert.equal(p.run("events.us.set('1',located); invalidateComparison('us'); relatedReports(base).length"), 1);
  assert.equal(p.run("events.us.delete('1'); relatedReports(base).length"), 0);
  assert.equal(p.run("events.us.set('2',{...old,id:'2'}); relatedReports(base).length"), 0);
});

function clickComparison(p, compareRegion, compareId) {
  const list = p.elements.get('candidates');
  list.closest = () => ({dataset:{compareRegion,compareId}});
  click(p,'candidates');
}

test('comparison jumps are source-qualified, keep filters untouched and reject stale targets', async () => {
  const p = await boot();
  p.sockets[0].message(bulletin('C1',{ts:start-3600000,hypo:{...hypo,latitude:31,longitude:104}}));
  const before = p.run('chimes');
  p.run("openDetail('jp','C1',false)");
  const html = () => p.elements.get('candidates').innerHTML;
  assert.match(html(), /data-compare-region="cn" data-compare-id="C1"/);
  setField(p,'filter-source','JMA');
  assert.match(html(), /测试震中[\s\S]*深度 10 km[\s\S]*筛选已隐藏/);
  assert.doesNotMatch(html(), /data-compare-region="cn"/);
  clickComparison(p,'cn','C1');
  assert.equal(p.run("selected.region + '-' + filters.source"), 'jp-JMA');
  setField(p,'filter-source','');
  clickComparison(p,'cn','C1');
  assert.equal(p.run('selectedSnapshot().src'), 'CENC');
  assert.match(p.elements.get('comparison-back').textContent, /返回 JMA/);
  click(p,'comparison-back');
  assert.equal(p.run('selectedSnapshot().src'), 'JMA');
  assert.equal(p.elements.get('comparison-back').hidden, true);
  p.run("events.cn.delete('C1')");
  clickComparison(p,'cn','C1');
  assert.equal(p.run('selectedSnapshot().src'), 'JMA');
  assert.equal(p.elements.get('comparison').hidden, true);
  assert.equal(p.run('chimes'), before);
});

test('comparison return restores the station search, hides all actions in historical reports and respects CN scope', () => {
  const p = makePage(true,start,'?example=hokkaido');
  const jp = p.run('selected.id'), cn = p.run('events.cn.keys().next().value');
  const el = id => p.elements.get(id);
  setField(p,'station-query','別海町常盤','input');
  const matches = p.run('selected.readings.results.length');
  assert.ok(matches > 0);
  clickComparison(p,'cn',cn);
  assert.equal(p.run('selected.region'), 'cn');
  click(p,'comparison-back');
  assert.equal(p.run('selected.id'), jp);
  assert.equal(el('station-query').value, '別海町常盤');
  assert.equal(p.run('selected.readings.results.length'), matches);
  p.run("openDetail('cn',events.cn.keys().next().value,false)");
  clickComparison(p,'jp',p.run('events.jp.keys().next().value'));
  assert.match(el('comparison-back').textContent, /返回 CENC/);
  click(p,'prev-report');
  assert.equal(el('candidates').innerHTML, '');
  assert.equal(el('comparison-back').hidden, true);
  click(p,'comparison-back');
  assert.equal(p.run('selected.region'), 'jp');
  click(p,'last-report');
  p.run("showAllCN = false; renderCatalog('cn')");
  assert.match(el('candidates').innerHTML, /千岛群岛[\s\S]*区域外/);
  assert.equal(el('comparison-back').disabled, true);
  click(p,'comparison-back');
  assert.equal(p.run('selected.region'), 'jp');
  assert.equal(p.run('showAllCN'), false);
});

test('CWA CSV and JSON retain origin, publication and report identity across languages', () => {
  const parse = makePage(false).run('parseCWA');
  const header = '編號,地震時間,經度,緯度,規模,深度,最大震度,位置';
  const row = '001   ,2025-01-01 00:00:03,121.0132,23.303,4.7,12.3,5弱,"花蓮, 近海"';
  const csv = '\uFEFF'+header+'\r\n'+row+'\r\n'+row+'\r\n';
  const parsed = parse(csv);
  assert.equal(parsed.length,1);
  assert.equal(parsed[0].ts,Date.parse('2024-12-31T16:00:03Z'));
  assert.equal(parsed[0].place,'花蓮, 近海');
  assert.equal(parsed[0].src,'CWA');
  assert.equal(parsed[0].reportNo,'001');
  assert.equal(parsed[0].cwaIntensity,'5弱');
  assert.equal(parse(Buffer.from(csv,'utf8'))[0].ts,parsed[0].ts);
  for(const invalid of [row.replace('23.303','121.303'),row.replace('121.0132',''),row.replace('4.7','0xf'),
      row.replace('2025-01-01','2025-02-30'),row.replace('2025-01-01','2027-01-01')])
    assert.equal(parse(header+'\n'+invalid).length,0);
  const report = {
    EarthquakeNo:114001,IssueTime:'2025-01-01T00:05:00+08:00',ValidTime:{EndTime:'2025-01-01T08:05:00+08:00'},
    EarthquakeInfo:{OriginTime:'2025-01-01T00:00:03+08:00',FocalDepth:12.3,EarthquakeMagnitude:{MagnitudeValue:4.7},
      Epicenter:{EpicenterLongitude:121.0132,EpicenterLatitude:23.303,Location:'花蓮近海'}}
  };
  const json = {result:{resource_id:'E-A0015-001'},records:{Earthquake:[report]}};
  assert.equal(parse(json)[0].id,parsed[0].id);
  const newer = {...report,IssueTime:'2025-01-01T00:07:00+08:00',EarthquakeInfo:{...report.EarthquakeInfo,FocalDepth:14.1}};
  for(const order of [[report,newer],[newer,report]]) {
    const out = parse(JSON.stringify({...json,records:{Earthquake:order}}));
    assert.equal(out.length,1);
    assert.equal(out[0].depth,14.1);
    assert.equal(out[0].publishedAt,Date.parse(newer.IssueTime));
    assert.equal(out[0].validUntil,Date.parse(report.ValidTime.EndTime));
  }
  const small = {...report,EarthquakeNo:114000};
  const other = {...small,EarthquakeInfo:{...small.EarthquakeInfo,OriginTime:'2025-01-01T00:00:04+08:00'}};
  assert.equal(parse({result:{resource_id:'E-A0016-001'},records:{Earthquake:[other,small]}}).length,2);
  for(const invalid of [null,'',{},'<!DOCTYPE html>', {success:'false',...json},
      {...json,result:{resource_id:'E-A0014-001'}}, {...json,records:{Earthquake:{}}}]) assert.throws(()=>parse(invalid));
});

test('world view starts one silent USGS feed, supports Chinese and original names, stops on leave', async () => {
  const p = await boot(true);
  assert.equal(p.us().length,0);
  setField(p,'filter-source','CENC');
  setField(p,'filter-source','USGS');
  assert.equal(p.us().length,1);
  assert.equal(p.run('filters.source'), 'USGS');
  p.us()[0].reply(usgsFeed(usgsFeature('A',{place:'6 km S of Big Lake, Alaska',mag:6})));
  await flush();
  assert.equal(p.run('events.us.size'),1);
  assert.equal(p.run('markers.us.size'),1);
  assert.equal(p.run('markers.cn.size'),0);
  assert.match(p.elements.get('all-list').innerHTML,/阿拉斯加.*Big Lake/);
  for (const text of ['阿拉斯加','Big Lake','ALASKA']) {
    setField(p,'filter-place',text,'input');
    assert.equal(p.run('markers.us.size'),1);
  }
  p.run("openDetail('us','A',true)");
  assert.match(p.elements.get('event-page').href,/^https:\/\/earthquake.usgs.gov\/earthquakes\/eventpage\/A$/);
  assert.match(p.elements.get('place-original').textContent,/Big Lake, Alaska/);
  assert.match(p.elements.get('detail-times').textContent,/最近更新/);
  assert.doesNotMatch(p.elements.get('detail-times').textContent,/Wolfx|发布/);
  setField(p,'local-names',false);
  assert.match(p.elements.get('detail-title').textContent,/Big Lake, Alaska/);
  p.advance(59_999);
  assert.equal(p.us().length,1);
  p.advance(1);
  assert.equal(p.us().length,2);
  click(p,'by-time');
  assert.ok(p.us()[1].signal.aborted);
  await flush();
  assert.equal(p.run('worldMode || selected || events.us.size || markers.us.size || chimes'),0);
  assert.equal(p.run('filters.source'),'');
  assert.equal(p.run('filters.place'),'alaska');
  p.advance(90_000);
  assert.equal(p.us().length,2);
});

test('USGS keeps the last good snapshot on a failure, tracks versions and drops withdrawn records', async () => {
  const p = makePage(true,start,'?view=global');
  const snapshot = (delta, mag) => {
    const feed = usgsFeed(usgsFeature('A',{updated:start+delta,mag}));
    feed.metadata.generated = start+delta;
    return feed;
  };
  p.us()[0].reply(snapshot(0,4));
  await flush();
  p.run("openDetail('us','A',false)");
  p.advance(60000);
  p.us()[1].reply(snapshot(60000,5));
  await flush();
  assert.equal(p.run("usVersions.get('A').length"),2);
  p.run('chooseReport(1)');
  assert.equal(p.run('selectedSnapshot().mag'),4);
  assert.match(p.elements.get('report-step').textContent,/历史.*版/);
  p.advance(60000);
  p.us()[2].reply(snapshot(0,3));
  await flush();
  assert.equal(p.run("health.us.consecutive"),1);
  assert.equal(p.run("events.us.get('A').mag"),5);
  assert.equal(p.run('selectedSnapshot().mag'),4);
  p.advance(60000);
  const empty = usgsFeed();
  empty.metadata.generated = start + 180000;
  p.us()[3].reply(empty);
  await flush();
  assert.equal(p.run('selected'),null);
  assert.equal(p.run('events.us.size+usVersions.size+markers.us.size+health.us.consecutive'),0);
  assert.equal(p.run('chimes'),0);
});

test('world mode suspends offline and removes stale rows even if the feed is unavailable', async () => {
  const p = makePage(true,start,'?view=global');
  p.us()[0].reply(usgsFeed(usgsFeature('old',{time:start-86400000+1000})));
  await flush();
  assert.equal(p.run('events.us.size'),1);
  p.run('navigator.onLine=false');
  p.windowEvents.dispatchEvent(new Event('offline'));
  p.advance(60000);
  assert.equal(p.us().length,1);
  assert.equal(p.run('events.us.size + markers.us.size'),0);
  assert.match(p.elements.get('us-status').textContent,/离线/);
  p.run('navigator.onLine=true');
  p.windowEvents.dispatchEvent(new Event('online'));
  assert.equal(p.us().length,2);
  click(p,'by-source');
  p.us()[1].reply(usgsFeed(usgsFeature('late')));
  await flush();
  assert.equal(p.run('events.us.size'),0);
});

test('CWA playback runs in isolation, never replaces live preferences, and pauses when hidden', () => {
  const storage = new Map([['eq.monitor.settings.v1',JSON.stringify({world:true,source:'USGS',place:'Alaska'})]]);
  const before = [...storage];
  const p = makePage(true,start,'?archive=cwa',storage);
  assert.equal(p.sockets.length + p.cn().length + p.us().length + p.jp().length,0);
  assert.equal(p.run('events.tw.size'),15);
  assert.equal(p.run('archivePosition'),15);
  assert.equal(p.run('markers.tw.size'),15);
  assert.equal(p.run('chronological && !worldMode'),true);
  click(p,'archive-play');
  assert.equal(p.run('archivePosition'),1);
  assert.equal(p.run('[...markers.tw.values()].filter(m=>m.visible).length'),1);
  p.advance(3000);
  assert.equal(p.run('archivePosition'),2);
  p.document.hidden = true;
  p.document.dispatchEvent(new Event('visibilitychange'));
  p.advance(7500);
  assert.equal(p.run('archivePosition'),2);
  p.document.hidden = false;
  click(p,'archive-play');
  p.advance(2000);
  assert.equal(p.run('archivePosition'),3);
  setField(p,'archive-slider',6,'input');
  assert.equal(p.run('archiveTimer'),null);
  assert.equal(p.run('[...markers.tw.values()].filter(m=>m.visible).length'),6);
  p.run("openDetail('tw',archiveCurrent().id,false)");
  assert.match(p.elements.get('detail-times').textContent,/气象署.*\n发布 未提供/);
  assert.equal(p.elements.get('stat-int-wrap').hidden,false);
  setField(p,'filter-place','花莲','input');
  assert.ok(p.run('archiveRows.length > 0 && archiveRows.length < 15'));
  setField(p,'filter-mag',7);
  assert.equal(p.run('archivePosition'),0);
  assert.equal(p.elements.get('archive-play').disabled,true);
  click(p,'reset-filters');
  assert.equal(p.run('archivePosition'),15);
  setField(p,'density','compact');
  setField(p,'layer-epicenters',false);
  assert.deepEqual([...storage],before);
  assert.equal(p.run('chimes'),0);
});

test('CWA file errors leave the prior archive intact, escapes untrusted text and ignores late imports', async () => {
  const p = makePage(false,start,'?archive=cwa');
  const importFile = p.run('importArchive');
  await importFile({size:7,name:'bad.csv',arrayBuffer:async()=>Buffer.from('bad csv')});
  assert.equal(p.run('events.tw.size'),15);
  assert.equal(p.elements.get('archive-error').hidden,false);
  const csv = '編號,地震時間,經度,緯度,規模,深度,最大震度,位置\n001,2025-01-01 00:00:03,121,23,4.7,12,5弱,<img src=x onerror=bad()>';
  let release;
  const late = importFile({name:'late.csv',arrayBuffer:()=>new Promise(resolve=>{release=resolve})});
  await importFile({size:120,name:'one.csv',arrayBuffer:async()=>Buffer.from(csv)});
  assert.equal(p.run('events.tw.size'),1);
  assert.doesNotMatch(p.elements.get('all-list').innerHTML,/<img/);
  assert.match(p.elements.get('all-list').innerHTML,/&lt;img/);
  assert.equal(p.elements.get('archive-error').hidden,true);
  click(p,'sample-cwa');
  release(Buffer.from(csv));
  await late;
  assert.equal(p.run('events.tw.size'),15);
});

test('offline aliases leave source data unchanged and match Japanese and simplified station terms', () => {
  const p = makePage(false,start,'?example=hokkaido');
  assert.equal(p.run('selectedSnapshot().place'),'北海道東方沖');
  assert.equal(p.run('displayPlace(selectedSnapshot())'),'北海道东部近海');
  assert.equal(p.run("matchesPlace(selectedSnapshot(),'北海道东部近海')"),true);
  assert.equal(p.run("searchText('釧路市') === searchText('钏路市')"),true);
  assert.equal(p.run("displayPlace({src:'USGS',place:'Mountain X, Unknown'})"),'Mountain X, Unknown');
});

test('USGS numeric formatting suppresses source float tails without changing depth or missing values', () => {
  const p = makePage();
  assert.equal(p.run('depthText(8.15999984741211)'),'深度 8.16 km');
  assert.equal(p.run('depthText(-0.75)'),'深度 -0.75 km');
  assert.equal(p.run('depthText(undefined)'),'深度待报');
  assert.equal(p.run('depthText(0)'),'深度 0 km');
  assert.equal(p.run('displayNumber(121.12999999999999,5)'),121.13);
});
