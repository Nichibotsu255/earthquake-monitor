/* ══════════════════════════════════════
   MAP
══════════════════════════════════════ */
// Load online resources only after the local map is ready. A stalled CDN
// request must expire, or every later retry would reuse its pending promise.
const mapResources = new Map();
function loadMapResource(url, style = false) {
  if (mapResources.has(url)) return mapResources.get(url);
  const request = new Promise((resolve,reject) => {
    const tag = document.createElement(style ? 'link' : 'script');
    if (style) {
      tag.rel = 'stylesheet';
      tag.href = url;
    } else tag.src = url;
    const timer = setTimeout(() => finish(false),REQUEST_TIMEOUT);
    function finish(ok) {
      clearTimeout(timer);
      tag.onload = tag.onerror = null;
      if (ok) return resolve();
      tag.remove();
      reject(new Error('Map resource unavailable'));
    }
    tag.onload = () => finish(true);
    tag.onerror = () => finish(false);
    document.head.append(tag);
  }).catch(err => { mapResources.delete(url); throw err; });
  mapResources.set(url,request);
  return request;
}

function attachLateMap() {
  if (map) return;
  initMap();
  for (const region of activeRegions()) updateMarkers(region,visibleItems(region));
  if (archiveMode) {
    drawStudyOutline();
    styleArchiveCurrent();
  }
  if (exampleMode) sizeExampleMarkers();
  if (replayMode) drawHistoryStations();
  if (!prefs.view || worldMode || historicalPage) overview();
  if (selected) {
    selected.readings = null;
    selected.stationView = false;
    renderDetail(eventFor(selected.region,selected.id));
  }
  syncLayerControls();
}

// Natural Earth 1:50m land, packaged by tools/update-offline-map.cjs.
// Coordinates are delta pairs in the original quantized grid. Pre-project
// once so zooming and panning never require a geometry or tile download.
function decodeCoastline(data, transform, ring) {
  let i = 0;
  function uint() {
    let value = 0, shift = 0, byte;
    do {
      if (i >= data.length || shift > 28) throw new Error('Invalid coastline');
      byte = data.charCodeAt(i++);
      value |= (byte & 127) << shift;
      shift += 7;
    } while (byte & 128);
    return value;
  }
  function delta() {
    const u = uint();
    return (u >>> 1) ^ -(u & 1);
  }
  const {scale,translate} = transform;
  while (i < data.length) {
    const count = uint();
    if (count < 3 || count*2 > data.length-i) throw new Error('Invalid land ring');
    const points = new Float64Array(count*2);
    let x = 0, y = 0;
    for (let j = 0; j < count; j++) {
      const lon = (x += delta())*scale[0] + translate[0];
      const lat = (y += delta())*scale[1] + translate[1];
      const rad = Math.max(-85.05112878,Math.min(85.05112878,lat))*Math.PI/180;
      points[j*2] = (lon+180)/360;
      points[j*2+1] = .5 - Math.asinh(Math.tan(rad))/(2*Math.PI);
    }
    ring(points);
  }
}

function localLandLayer() {
  const source = byId('local-land'), outlines = [];
  decodeCoastline(atob(source.textContent), JSON.parse(source.dataset.transform), points => {
    const path = new Path2D();
    let west = 1, east = 0, north = 1, south = 0;
    for (let i = 0; i < points.length; i += 2) {
      const x = points[i], y = points[i+1];
      if (!i) path.moveTo(x,y);
      else path.lineTo(x,y);
      west = Math.min(west,x); east = Math.max(east,x);
      north = Math.min(north,y); south = Math.max(south,y);
    }
    path.closePath();
    outlines.push({path,west,east,north,south});
  });
  const land = L.gridLayer({
    tileSize:512, noWrap:true, keepBuffer:1, updateWhenIdle:true,
    attribution:'本机简图 · <a href="https://www.naturalearthdata.com/">Natural Earth</a>'
  });
  land.createTile = ({x,y,z}) => {
    const canvas = document.createElement('canvas');
    const dpr = Math.min(2,window.devicePixelRatio || 1), size = 512, world = 256*2**z;
    canvas.width = canvas.height = size*dpr;
    const ctx = canvas.getContext('2d'), paths = new Path2D();
    const west = (size*x-2)/world, east = (size*x+size+2)/world;
    const north = (size*y-2)/world, south = (size*y+size+2)/world;
    for (const bounds of outlines) {
      if (west > bounds.east || east < bounds.west || north > bounds.south || south < bounds.north) continue;
      paths.addPath(bounds.path);
    }
    ctx.scale(dpr,dpr);
    ctx.fillStyle = '#0b1929';
    ctx.fillRect(0,0,size,size);
    ctx.translate(-size*x,-size*y);
    ctx.scale(world,world);
    ctx.fillStyle = '#203549';
    ctx.strokeStyle = '#52718b';
    ctx.lineWidth = .9/world;
    ctx.lineJoin = 'round';
    ctx.fill(paths,'evenodd');
    ctx.stroke(paths);
    return canvas;
  };
  return land;
}

let landLayer = null, vectorLayer = null, mapAttempt = 0;
let cancelVectorLoad = null;

async function vectorLibrary() {
  await Promise.all([
    loadMapResource('https://unpkg.com/maplibre-gl@5.6.2/dist/maplibre-gl.css',true),
    window.maplibregl || loadMapResource('https://unpkg.com/maplibre-gl@5.6.2/dist/maplibre-gl.js')
  ]);
  if (!L.maplibreGL) await loadMapResource('https://unpkg.com/@maplibre/maplibre-gl-leaflet@0.1.3/leaflet-maplibre-gl.js');
}

function releaseVector() {
  cancelVectorLoad?.();
  cancelVectorLoad = null;
  baseStyle = null;
  if (vectorLayer && map.hasLayer(vectorLayer)) {
    try { vectorLayer.remove(); } catch { /* WebGL may have failed before initialization. */ }
  }
  vectorLayer = null;
}

async function updateBasemap(reason) {
  if (!map || !document.createElement) return;
  const attempt = ++mapAttempt;
  releaseVector();
  const status = byId('map-unavailable');
  try {
    landLayer ??= localLandLayer();
    if (!map.hasLayer(landLayer)) landLayer.addTo(map);
    status.hidden = true;
    baseKind = 'simple';
  } catch {
    baseKind = 'unavailable';
    status.textContent = '本机简图未载入，仍可查看震点和列表';
    status.hidden = false;
  }
  if (reason?.type === 'webglcontextlost' || !prefs.onlineMap || !navigator.onLine ||
      !window.WebGL2RenderingContext) return syncLayerControls();
  baseKind = 'loading';
  syncLayerControls();
  let timeout;
  const limit = new Promise((_,reject) => {
    cancelVectorLoad = () => reject(new Error('Map load canceled'));
    timeout = setTimeout(cancelVectorLoad,REQUEST_TIMEOUT);
  });
  try {
    await Promise.race([vectorLibrary(),limit]);
    if (attempt !== mapAttempt) return;
    const layer = vectorLayer = L.maplibreGL({
      style:'https://tiles.openfreemap.org/styles/dark', interactive:false, renderWorldCopies:false,
      attributionControl:{customAttribution:'<a href="https://openfreemap.org/">OpenFreeMap</a> · © <a href="https://openmaptiles.org/">OpenMapTiles</a> · © <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>'}
    });
    layer.addTo(map);
    const gl = layer.getMaplibreMap();
    // A lost WebGL context can otherwise leave a blank map until reload.
    gl.getCanvas().addEventListener('webglcontextlost',event => {
      if (attempt === mapAttempt && layer === vectorLayer) updateBasemap(event);
    },{once:true});
    // Keep the local coastline visible until the first full online frame.
    gl.getContainer().style.opacity = '0';
    gl.on('style.load', () => {
      if (attempt !== mapAttempt || layer !== vectorLayer) return;
      if (gl.getLayer('background')) gl.setPaintProperty('background','background-color','#203042');
      if (gl.getLayer('water')) gl.setPaintProperty('water','fill-color','#0a1728');
      baseStyle = {gl,labels:[]};
      for (const {id,type,'source-layer':source,layout} of gl.getStyle().layers) {
        if (type === 'symbol' && layout?.['text-field']) baseStyle.labels.push([id,layout.visibility || 'visible']);
        if (type !== 'symbol' || source !== 'place') continue;
        gl.setLayoutProperty(id,'text-field',['coalesce',['get','name:zh'],['get','name'],['get','name:latin']]);
        gl.setPaintProperty(id,'text-color','#a9bdd1');
        gl.setPaintProperty(id,'text-halo-color','#0b1829');
      }
      updateBaseLabels();
    });
    await Promise.race([limit,new Promise((resolve,reject) => {
      gl.once('load',resolve);
      gl.once('error',e => { if (!gl.isStyleLoaded() && !e.tile) reject(e.error); });
    })]);
    if (attempt !== mapAttempt) return;
    gl.getContainer().style.opacity = '1';
    if (landLayer && map.hasLayer(landLayer)) landLayer.remove();
    baseKind = 'vector';
    status.hidden = true;
  } catch {
    if (attempt !== mapAttempt) return;
    releaseVector();
    baseKind = landLayer && map.hasLayer(landLayer) ? 'simple' : 'unavailable';
  } finally {
    clearTimeout(timeout);
    if (attempt === mapAttempt) {
      cancelVectorLoad = null;
      syncLayerControls();
    }
  }
}

// The catalog is kept even when a layer is off. Visibility changes do not replay events.
function showMarker(item, region, snapshot) {
  if (!prefs.layers.epicenters) return false;
  if (replayMode) return true;
  if (archiveMode) return archiveIndex.get(item.id) <= archivePosition;
  if (exampleMode) {
    if (selected?.reportId) return region === 'jp' && hasCoordinates(snapshot);
    return true;
  }
  return prefs.layers.history || Date.now() - item.ts <= 3_600_000 ||
    (selected?.region === region && eventFor(region, selected.id)?.id === item.id);
}
function syncMarkers() {
  if (!map) return;
  const snapshot = exampleMode ? selectedSnapshot() : null;
  for (const [region,store] of Object.entries(markers)) {
    for (const [id,marker] of store) {
      const item = events[region].get(id);
      const visible = !!item && showMarker(item,region,snapshot);
      if (marker.shown === visible) continue;
      if (visible) marker.addTo(map);
      else marker.remove();
      marker.shown = visible;
    }
  }
  byId('legend').hidden = !prefs.layers.epicenters;
}

function updateMarkers(region, items) {
  const store = markers[region];
  const keep = new Set();
  for (const item of items) {
    if (!hasCoordinates(item)) continue;
    keep.add(item.id);
    const key = [item.lat,item.lon,item.mag,item.intScale].join('/');
    const old = store.get(item.id);
    if (old?.spec === key) continue;
    old?.remove();
    const color = item.mag === null ? intColor(item.intScale) : magCol(item.mag);
    const marker = L.circleMarker([item.lat,item.lon], {
      radius:markerRadius(item.mag), color, fillColor:color, weight:1.5, opacity:.9, fillOpacity:.38
    });
    marker.spec = key;
    const id = item.id;
    marker.on('click', () => openDetail(region,id,false));
    store.set(id,marker);
  }
  for (const [id,marker] of store) {
    if (!keep.has(id)) { marker.remove(); store.delete(id); }
  }
  syncMarkers();
}

function syncLayerControls() {
  for (const key of layerNames) {
    const control = byId('layer-' + key);
    control.checked = prefs.layers[key];
    control.disabled = (key === 'history' && !prefs.layers.epicenters) ||
      (key === 'labels' && ['simple','unavailable'].includes(baseKind));
  }
  byId('online-map').checked = prefs.onlineMap;
  byId('retry-map').hidden = !map || !prefs.onlineMap || !navigator.onLine || !window.WebGL2RenderingContext ||
    !['simple','unavailable'].includes(baseKind);
  const note = !map ? '地图组件未载入。' :
    baseKind === 'simple' ? '当前为内置海岸线简图，离线可用，不含地名。' :
    baseKind === 'unavailable' ? '底图暂不可用，仍可查看震点。' :
    baseKind === 'loading' ? '在线底图载入中。' : '当前为在线详细底图。';
  byId('layers-hint').textContent = note + (replayMode ? '仅显示所选时刻已知的震点。' :
    archiveMode ? '仅显示播放进度以内的震点。' :
    exampleMode ? '历史示例只展示当前事件。' : '隐藏历史震点时仍显示所选事件。');
}

function updateBaseLabels() {
  if (!baseStyle) return;
  const {gl,labels} = baseStyle;
  for (const [id,original] of labels) {
    const visibility = prefs.layers.labels ? original : 'none';
    if ((gl.getLayoutProperty(id,'visibility') || 'visible') !== visibility)
      gl.setLayoutProperty(id,'visibility',visibility);
  }
}

function applyLayers() {
  syncLayerControls();
  savePreferences();
  if (!map) return;
  updateBaseLabels();
  if (archiveMode) drawStudyOutline();
  if (!prefs.layers.waves) for (const wave of activeWaves) removeWave(wave);
  if (selected) renderDetail(eventFor(selected.region,selected.id));
  else {
    syncMarkers();
    if (replayMode) drawHistoryStations();
  }
}

function markerRadius(mag) {
  if (archiveMode) return Math.max(3,magR(mag)*.55);
  const factor = worldMode ? Math.min(1,.33 + (map?.getZoom?.() ?? 4)*.16) : 1;
  return Math.max(3,magR(mag)*factor);
}

function resizeEpicenters() {
  for (const region of activeRegions()) {
    for (const [id,marker] of markers[region]) {
      const item = events[region].get(id);
      if (item) marker.setRadius(markerRadius(item.mag));
    }
  }
}

function overview() {
  if (!map?.fitBounds) return;
  if (replayMode && historyClock.sample)
    return map.fitBounds([[30,128],[46.5,149]],{animate:false,padding:[25,25],maxZoom:5});
  const points = currentItems().filter(r => hasCoordinates(r) &&
    (replayMode || archiveMode || prefs.layers.history || Date.now() - r.ts <= 3_600_000)).map(r => [r.lat,r.lon]);
  if (points.length) map.fitBounds(points, {animate:false, maxZoom:archiveMode ? 9 : 5, padding:worldMode ? [22,22] : [36,36]});
  // Do not start an animated zoom while waiting for an asynchronous catalog.
  else if (worldMode) map.setView([20,0],1,{animate:false});
  else map.setView([36,125],window.innerWidth < 760 ? 3 : 4,{animate:false});
}

function initMap() {
  const home = !historicalPage && !worldMode && prefs.view;
  map = L.map('map', { center:home ? home.slice(0,2) : [36,125], zoom:home ? home[2] : worldMode ? 1 : 4, zoomSnap:worldMode || archiveMode ? .1 : 1, preferCanvas:archiveMode, minZoom:0, maxZoom:17, zoomControl:false, attributionControl:true });
  const reset = byId('overview');
  reset.hidden = false;
  reset.addEventListener('click', resetView);
  for (const event of ['pointerdown','wheel','keydown']) {
    byId('map').addEventListener(event, () => initialCatalogs.clear(), {once:true,passive:true});
  }
  L.control?.zoom({position:'topright'}).addTo(map);
  if (!historicalPage) watchView();
  if (exampleMode) map.on('zoomend', sizeExampleMarkers);
  else if (!archiveMode) map.on('zoomend', () => { if (worldMode) resizeEpicenters(); });
  if (document.createElement) {
    updateBasemap();
    window.addEventListener('offline',updateBasemap);
    window.addEventListener('online',() => { if (prefs.onlineMap && baseKind !== 'vector') updateBasemap(); });
  }
  if (window.ResizeObserver) new ResizeObserver(() => map.invalidateSize()).observe(byId('map'));
  let followTimer;
  map.on('movestart', () => { clearTimeout(followTimer); userPanning = true; });
  map.on('moveend', () => {
    clearTimeout(followTimer);
    followTimer = setTimeout(() => { userPanning = false; }, 3000);
  });
}

/* ══════════════════════════════════════
   WAVE ANIMATION
══════════════════════════════════════ */

function canDrawWaves(item) {
  return map && hasCoordinates(item) && Number.isFinite(item.depth);
}

function launchWaves(item, replay = false) {
  if (!prefs.layers.waves || !canDrawWaves(item) || (!replay && !matchesFilters(item))) return;
  const ts = replay ? Date.now() : item.ts;
  const duration = Math.hypot(WAVE_MAX_KM, item.depth) / S_SPD * 1000;
  if (Date.now() - ts >= duration) return;
  const center = [item.lat, item.lon];
  const group = L.layerGroup().addTo(map);
  const pCircle = L.circle(center, {
    radius:0, color:'#6699ff', fill:false, weight:2, dashArray:'6,5', interactive:false
  }).addTo(group);
  const sCircle = L.circle(center, {
    radius:0, color:'#ff5533', weight:2.5, fillOpacity:.05, interactive:false
  }).addTo(group);

  const wave = {ts, region:regionOf(item), id:item.id,
    depth:item.depth, speed:replay ? REPLAY_SPEED : 1, pCircle, sCircle, group};
  activeWaves.add(wave);
  if (waveFrame === null) waveFrame = requestAnimationFrame(updateWaves);
  if (replay) {
    replayWave = wave;
    byId('replay-label').textContent = `${item.place} · P/S 波估算回放 ${REPLAY_SPEED}×`;
    byId('replay-bar').hidden = false;
  }
}

function removeWave(wave) {
  if (!wave) return;
  map.removeLayer(wave.group);
  activeWaves.delete(wave);
  if (wave === replayWave) {
    replayWave = null;
    byId('replay-bar').hidden = true;
  }
}

function updateWaves() {
  const now = Date.now();
  for (const wave of activeWaves) {
    const elapsed = Math.max(0, (now - wave.ts) / 1000) * wave.speed;
    const surfaceRadius = speed => Math.sqrt(Math.max(0, (elapsed * speed) ** 2 - wave.depth ** 2));
    const p = surfaceRadius(P_SPD), s = surfaceRadius(S_SPD);
    if (s >= WAVE_MAX_KM) {
      removeWave(wave);
      continue;
    }
    wave.pCircle.setRadius(Math.min(p, WAVE_MAX_KM) * 1000);
    wave.sCircle.setRadius(s * 1000);
    wave.pCircle.setStyle({opacity:p > 0 ? .9 * Math.max(0, 1 - p/WAVE_MAX_KM) : 0});
    const fade = s > 0 ? 1 - s/WAVE_MAX_KM : 0;
    wave.sCircle.setStyle({opacity:.75 * fade, fillOpacity:.05 * fade});
  }
  waveFrame = activeWaves.size ? requestAnimationFrame(updateWaves) : null;
}
