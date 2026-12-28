// The cursor uses local observation time. Samples explicitly replay the
// upstream publication clock. Neither mode subscribes to live reports.
const historyClock = {
  rows:[],gaps:[],ticks:[],changes:[],cursor:0,from:0,to:0,frame:-1,
  sample:false,request:null,message:'',timer:null,animations:[],generation:0
};
const tm = key => byId('tm-'+key);
const tmDate = time => fmt(time).replace(' ','T');
const tmLabel = time => fmt(time).slice(5);
const tmFraction = time => (time-historyClock.from)/(historyClock.to-historyClock.from || 1);

function positionAfter(values,time) {
  let lo=0,hi=values.length;
  while (lo<hi) {
    const mid=(lo+hi)>>>1;
    if (values[mid]<=time) lo=mid+1;
    else hi=mid;
  }
  return lo;
}

function historyMessage(note='') {
  tm('message').textContent=note;
  tm('notice').hidden=!note;
  const here=window.location;
  const staticPage=here.protocol==='file:' || (here.hostname==='127.0.0.1' && here.port==='8741');
  tm('server-link').hidden=!staticPage || !note.includes('服务未连接');
}
function displayCoverage() {
  const c=historyClock;
  const unavailable=c.gaps.filter(g=>g.start<=c.cursor && (g.end===null || g.end>c.cursor));
  const note=c.cursor<c.started ? '这个时刻尚未开始采集，空白不代表没有地震。' :
    unavailable.length ? unavailable.map(g=>g.source).join('、')+' 在此时段可能漏采，保留此前已知的记录。' : '';
  historyMessage(c.message || note);
}

function paintHistoryIndex() {
  const c=historyClock;
  const bars=new Map();
  for (const r of c.rows) {
    const time=availableAt(r);
    if (time<c.from || time>c.to) continue;
    const index=Math.min(119,Math.floor(120*tmFraction(time)));
    bars.set(index,(bars.get(index)||0)+1);
  }
  const peak=Math.log1p(Math.max(1,...bars.values()));
  const gaps=[...c.gaps];
  if (c.started>c.from) gaps.push({start:c.from,end:c.started});
  const band=g=>{
    const left=tmFraction(Math.max(g.start,c.from)),right=tmFraction(Math.min(g.end??c.to,c.to));
    return right>left ? `<b style="left:${100*left}%;width:${100*(right-left)}%"></b>` : '';
  };
  const bar=([i,count])=>`<i style="left:${i/1.2}%;width:.66%;height:${4+22*Math.log1p(count)/peak}px"></i>`;
  tm('hist').innerHTML=gaps.map(band).join('')+[...bars].map(bar).join('');
  tm('key').textContent=(c.sample?'发布':'接收')+' '+c.ticks.length+' 组'+(gaps.length ? ' · 斜线为缺口' : '');
  tm('from').textContent=tmLabel(c.from);
  tm('to').textContent=tmLabel(c.to);
  tm('slider').max=c.to-c.from;
  tm('slider').disabled=false;
}

function drawHistoryStations() {
  if (selected) return;
  const item=historyClock.sample && prefs.layers.stations && visibleItems('jp')[0];
  if (!item?.points?.length) return clearStationLayer();
  plotted=indexedReadings(item.points).filter(row=>row.coords);
  paintStationRows(true);
}

function historySequence() {
  const box=tm('sequence');
  const rows=historyClock.sample ? currentItems().flatMap(item=>item.versions).sort((a,b)=>b.receivedAt-a.receivedAt) : [];
  box.hidden=!rows.length;
  if (!rows.length) { box.innerHTML=''; return; }
  const buttons=rows.map(r=>{
    const title=r.src==='CENC' ? 'CENC 报告' : reportTitles.get(r.issueType) || 'JMA 报告';
    const summary=r.points?.length ? r.points.length+(r.points[0].isArea?' 个区域':' 个测站') :
      magnitudeText(r.mag)+' · '+depthText(r.depth);
    return `<button type="button" data-jump="${r.receivedAt}"><time>${fmt(r.receivedAt).slice(11)}</time>
      <span>${esc(title)}</span><small>${esc(summary)}</small></button>`;
  });
  box.innerHTML=`<h3>已发布报告 <small>点选跳转</small></h3>`+buttons.join('');
}

function refreshHistoryFilter() {
  pauseHistory();
  paintHistoryCatalog(true);
  overview();
}

// All three sources advance together. Only replace the catalog at a new
// report or an expiry. The transport below animates separately.
function paintHistoryCatalog(force=false) {
  const c=historyClock;
  const frame=positionAfter(c.changes,c.cursor);
  if (!force && frame===c.frame) return;
  c.frame=frame;
  const prior=selected && eventFor(selected.region,selected.id);
  const next=projectReports(c.rows,c.cursor);
  jpAliases=next.aliases;
  for (const key of ['jp','cn','us']) events[key]=next[key];
  for (const [key,store] of [['cn',cnVersions],['us',usVersions]]) {
    store.clear();
    for (const [id,item] of events[key]) store.set(id,item.versions);
  }
  if (prior) {
    const current=eventFor(selected.region,selected.id);
    if (!current || !matchesFilters(current)) closeDetail();
    else {
      const changed=prior.versionKey!==current.versionKey || prior.versions.length!==current.versions.length;
      if (changed) {
        endScrub(); pauseReports(true);
        selected.reportId=null;
        selected.readings=null;
        selected.stationView=true;
        selected.grade=0;
        byId('station-query').value='';
        removeWave(replayWave);
      }
    }
  }
  for (const region of activeRegions()) {
    invalidateComparison(region);
    if (map) updateMarkers(region,visibleItems(region));
  }
  refreshVisibleLists();
  updateCounts();
  historySequence();
  if (selected) renderDetail(eventFor(selected.region,selected.id));
  else drawHistoryStations();
  const counts=activeRegions().map(region=>visibleItems(region).length);
  tm('counts').innerHTML=`<strong>当时可见 ${counts.reduce((a,b)=>a+b,0)} 条</strong><span>JMA ${counts[0]} · CENC ${counts[1]} · USGS ${counts[2]}</span>`;
  byId('map-caption').textContent=c.sample ? '北海道示例 · 按发布时间模拟' : '时光回放 · 此前 24 小时 · 非实时';
  byId('cn-source-status').textContent=c.sample?'P2P 与 Wolfx · 历史样本':'采集时刻以本机收到报告为准';
}

function paintHistoryRail(running=false) {
  const c=historyClock, fraction=tmFraction(c.cursor);
  c.animations=animateRail('tm',c.animations,fraction,fraction,running?1:fraction,
    running ? (c.to-c.cursor)/Number(tm('rate').value) : 0);
}

function setHistoryCursor(time,force=false) {
  const c=historyClock;
  const at=c.cursor=Math.min(c.to,Math.max(c.from,Math.round(time)));
  const date=fmt(at);
  tm('day').textContent=date.slice(0,10)+' · 本地';
  tm('now').textContent=date.slice(11);
  tm('now').title=date+'.'+String(at%1000).padStart(3,'0')+' 本地时间';
  tm('slider').value=at-c.from;
  tm('slider').ariaValueText=date;
  if (document.activeElement!==tm('date')) tm('date').value=tmDate(at);
  tm('prev').disabled=at<=c.from;
  tm('next').disabled=at>=c.to;
  tm('play').disabled=c.from>=c.to;
  if (c.timer===null || reducedMotion?.matches) paintHistoryRail();
  paintHistoryCatalog(force);
  displayCoverage();
}

// Only commit a bookmark on a deliberate stop, never on every scrub frame.
function historyAddress(fixed=true) {
  const c=historyClock;
  const link=(c.sample?'?replay=sample':'?replay=1')+(fixed?'&at='+c.cursor:'');
  try { if (window.location.search!==link) window.history?.replaceState(null,'',link); } catch {}
}
function pauseHistory() {
  const c=historyClock;
  if (c.timer!==null) {
    clearTimeout(c.timer);
    c.timer=null;
    paintHistoryRail();
    historyAddress();
  }
  tm('play').textContent='播放';
}
function playHistory() {
  const c=historyClock;
  if (c.timer!==null) return pauseHistory();
  if (document.hidden || !c.to) return;
  pauseReports();
  if (selected?.reportId) {
    selected.reportId=null;
    renderDetail(eventFor(selected.region,selected.id));
  }
  if (c.cursor>=c.to) setHistoryCursor(c.from);
  const start=c.cursor, began=Date.now(),rate=Number(tm('rate').value);
  tm('play').textContent='暂停';
  const tick=()=>{
    const at=Math.min(c.to,start+Math.max(0,Date.now()-began)*rate);
    if (at>=c.to || document.hidden) {
      pauseHistory();
      setHistoryCursor(at);
      historyAddress();
      return;
    }
    const next=c.changes[positionAfter(c.changes,at)]??c.to;
    c.timer=setTimeout(tick,Math.max(16,Math.min(125,Math.ceil((next-at)/rate))));
    setHistoryCursor(at);
  };
  tick();
  if (c.timer!==null) paintHistoryRail(true);
}
function stepHistory(direction) {
  const c=historyClock;
  pauseHistory();
  const next=direction<0 ? c.ticks[positionAfter(c.ticks,c.cursor-1)-1]??c.from :
    c.ticks[positionAfter(c.ticks,c.cursor)]??c.to;
  setHistoryCursor(next);
  historyAddress();
}

function installHistory(data,at,sample=false,message='',fixed=false) {
  const c=historyClock;
  const {from,to,rows,started,gaps}=data;
  if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || !(to>from) || !Array.isArray(rows) ||
      !Number.isSafeInteger(started) || !Array.isArray(gaps)) throw new Error('回放数据无效');
  const versions=rows.map((row,i)=>({...row,versionKey:String(row.sequence??i+1)}));
  const times=values=>[...new Set(values.filter(v=>v>=from && v<=to))].sort((a,b)=>a-b);
  const ticks=times(versions.map(availableAt));
  const changes=times([...ticks,...versions.map(r=>r.ts+DAY+1)]);
  pauseHistory();
  closeDetail();
  if (!c.to || c.sample!==sample) for (const input of filterInputs) input.value='';
  Object.assign(c,{rows:versions,from,to,started,ticks,changes,gaps,frame:-1,sample,message});
  readFilterFields();
  tm('sample').ariaPressed=String(sample);
  tm('local').ariaPressed=String(!sample);
  tm('basis').textContent=sample?'按机构发布时间模拟':'按本机接收时间回看';
  tm('span').hidden=tm('span').disabled=sample;
  tm('picker').dataset.sample=String(sample);
  tm('recent').textContent=sample?'末报':'最新';
  tm('date').min=sample?tmDate(from):'';
  tm('date').max=sample?tmDate(to):'';
  tm('rate').value=to-from<=120000 ? '1' : to-from<2*3600000 ? '60' : '300';
  byId('jp-history-status').textContent=sample ? '北海道演示 · 非实时' : '本机采集 · 非实时';
  document.title=sample?'北海道示例 · EQ 时光回放':'本机采集 · EQ 时光回放';
  paintHistoryIndex();
  setHistoryCursor(at,true);
  historyAddress(fixed);
  overview();
}

function cancelHistoryRequest() {
  const c=historyClock;
  c.generation++;
  c.request?.abort();
  c.request=null;
  tm('nav').ariaBusy='false';
}

function sampleHistory(message='',at=null) {
  cancelHistoryRequest();
  const {jp,cn}=exampleReportSet();
  const rows=[...jp,cn].map((row,i)=>({...row,receivedAt:row.publishedAt,sequence:i+1,channel:'sample'}));
  const from=jp[0].ts-5*60000,to=cn.publishedAt;
  const fixed=at!==null && at>=from && at<=to;
  installHistory({from,to,rows,started:from,gaps:[]},fixed?at:jp[4].publishedAt,true,message,fixed);
}

const apiUnavailable='本机采集服务未连接。运行 node server/index.cjs 后从本机服务地址打开。';
async function localHistory(at=null) {
  const c=historyClock;
  pauseHistory();
  cancelHistoryRequest();
  const generation=c.generation;
  const controller=c.request=new AbortController();
  const span=Number(tm('span').value || 60)*60000;
  tm('nav').ariaBusy='true';
  historyMessage('正在读取本机记录…');
  try {
    if (window.location.protocol==='file:') throw new Error('offline');
    const info=await fetchJSON('/api/v1/status',controller);
    if (generation!==c.generation) return;
    displayFeedStatus(info);
    const now=info.now;
    let warning='';
    if (at!==null && (!Number.isSafeInteger(at) || at>now || at<0)) {
      if (c.to) return historyMessage('请选择有效的本地时间，不能晚于现在。');
      warning='链接时间不可用，当前显示最新记录。';
      at=null;
    }
    const to=at===null?now:Math.min(now,at+span/2);
    // A fresh installation should not spend an hour playing before its first report.
    const from=Math.max(0,at===null && (!c.to || c.sample) ? Math.max(to-span,Math.min(info.started-5000,to-60000)) : to-span);
    const data=await fetchJSON('/api/v1/window?from='+from+'&to='+to,controller);
    if (generation!==c.generation) return;
    if (data.to!==to || data.from!==from) throw new Error('range');
    installHistory(data,at??to,false,warning,at!==null);
  } catch (err) {
    if (generation!==c.generation) return;
    const note=err.name==='AbortError'?'读取本机记录超时，请重试。':
      err.message==='HTTP 400'?'回放数据过多，请缩短时间范围。':apiUnavailable;
    if (!c.to) sampleHistory(note+' 当前为北海道示例。');
    else historyMessage(note+' 已保留原时间轴。');
  } finally {
    if (generation===c.generation) {
      tm('nav').ariaBusy='false';
      c.request=null;
    }
  }
}

function displayFeedStatus(info) {
  const feeds=info.feeds;
  const ok=feeds.filter(f=>!f.stale).length;
  tm('status').title='采集状态 · 检查于 '+fmt(info.now)+'，点击刷新';
  tm('status').dataset.health=info.running && ok===feeds.length?'ok':'partial';
  tm('status').textContent=info.running?'采集 '+ok+' / '+feeds.length:'只读回看';
  tm('info').textContent='从 '+fmt(info.started)+' 开始记录 · '+(info.running?'采集中':'采集已停止')+
    ' · '+(info.running ? (info.push==='open'?'日本推送已连接':'日本目录按轮询补查') : '仅浏览已有记录');
  tm('feeds').innerHTML=feeds.map(f=>`<section data-stale="${!!f.stale}">
    <strong>${esc(f.source)} · ${Number(f.total)} 份报告</strong>
    <span>${!info.running?'只读':f.stale?(f.lastError?'待重试':'待同步'):'正常'}</span>
    <small>最近成功 ${f.lastOk?fmt(f.lastOk):'暂无'} · 轮询 ${Number(f.period)/1000} 秒</small>
    ${f.lastError?'<small>最近错误 '+esc(f.lastError)+'</small>':''}
    </section>`).join('');
}
async function refreshHistoryHealth() {
  const c=historyClock;
  if (!c.to || c.sample || c.request || document.hidden || tm('service').open || tm('check').disabled) return;
  const generation=c.generation;
  try {
    const info=await fetchJSON('/api/v1/status');
    if (generation===c.generation && !tm('service').open) displayFeedStatus(info);
  } catch {
    if (generation!==c.generation) return;
    tm('status').textContent='服务未连接';
    tm('status').dataset.health='partial';
  }
}
async function checkHistoryService() {
  tm('info').textContent='正在检查本机采集服务…';
  tm('check').disabled=true;
  try {
    if (window.location.protocol==='file:') throw new Error('offline');
    displayFeedStatus(await fetchJSON('/api/v1/status'));
  } catch {
    tm('info').textContent=apiUnavailable;
    tm('feeds').textContent='';
    tm('status').textContent='服务未连接';
    tm('status').dataset.health='partial';
  } finally { tm('check').disabled=false; }
}

function showReplay() {
  document.body.classList.add('replay');
  tm('nav').hidden=tm('player').hidden=tm('counts').hidden=false;
  byId('page-mode').textContent='时光回放';
  byId('mode-link').textContent='返回实时';
  byId('mode-link').href=window.location.pathname;
  byId('console-title').textContent='回放设置';
  byId('map-caption').textContent='时光回放 · 非实时';
  byId('jp-history-status').textContent='正在读取…';
  byId('cn-source-status').textContent='';
  byId('filters').ariaLabel='历史记录筛选';
  byId('filters').title='仅显示符合筛选的记录';
  tm('span').value='60';
  const c=historyClock;
  const bind=(key,fn,type='click')=>tm(key).addEventListener(type,fn);
  const jump=()=>{
    const value=tm('date').value;
    const at=Date.parse(value);
    if (!Number.isFinite(at) || tmDate(at)!==(value.length===16 ? value+':00' : value))
      return historyMessage('请选择有效的本地日期和时间。');
    if (!c.sample) return localHistory(at);
    if (at<c.from || at>c.to) return historyMessage('示例范围为 '+tmLabel(c.from)+' 至 '+tmLabel(c.to)+'。其他时段请选「本机采集」。');
    pauseHistory();
    setHistoryCursor(at);
    historyAddress();
  };
  tm('sequence').addEventListener('click',e=>{
    const row=e.target.closest('button[data-jump]');
    if (!row) return;
    pauseHistory();
    setHistoryCursor(Number(row.dataset.jump));
    historyAddress();
  });
  bind('jump',jump);
  bind('date',pauseHistory,'focus');
  bind('date',e=>{if (e.key==='Enter') { e.preventDefault(); jump(); }},'keydown');
  bind('span',()=>localHistory(c.cursor===c.to?null:c.cursor),'change');
  bind('recent',()=>{ if (c.sample) {pauseHistory();setHistoryCursor(c.to);historyAddress();} else localHistory(); });
  bind('local',()=>localHistory());
  bind('sample',()=>sampleHistory());
  bind('status',()=>{
    pauseHistory(); pauseReports();
    tm('service').showModal();
    checkHistoryService();
  });
  bind('check',checkHistoryService);
  bind('close',()=>tm('service').close());
  bind('prev',()=>stepHistory(-1));
  bind('next',()=>stepHistory(1));
  bind('play',playHistory);
  bind('rate',()=>{ if (c.timer!==null) {pauseHistory();playHistory();} },'change');
  bind('slider',pauseHistory,'pointerdown');
  let pending=null;
  const seek=()=>{
    pending=null;
    pauseHistory();
    setHistoryCursor(c.from+Number(tm('slider').value));
  };
  bind('slider',()=>{
    pauseHistory();
    if (pending!==null) return;
    const generation=c.generation;
    pending=requestAnimationFrame(()=>{
      if (pending!==null && generation===c.generation) seek();
      else pending=null;
    });
  },'input');
  bind('slider',()=>{
    if (pending!==null) window.cancelAnimationFrame?.(pending);
    seek();
    historyAddress();
  },'change');
  bind('slider',e=>{
    if (['ArrowRight','ArrowUp','ArrowLeft','ArrowDown','Home','End'].includes(e.key)) {
      e.preventDefault();
      pauseHistory();
      if (e.key==='Home' || e.key==='End') {
        setHistoryCursor(e.key==='Home'?c.from:c.to);
        historyAddress();
      }
      else stepHistory(['ArrowRight','ArrowUp'].includes(e.key)?1:-1);
    }
  },'keydown');
  readFilterFields();
  setInterval(refreshHistoryHealth,60000);
  document.addEventListener('visibilitychange',refreshHistoryHealth);
  const at=replayRoute[2]===undefined?null:Number(replayRoute[2]);
  if (replayRoute[1]==='sample') sampleHistory('',at);
  else localHistory(at);
}
