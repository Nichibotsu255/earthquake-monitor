'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {mkdtempSync,rmSync}=require('node:fs');
const {tmpdir}=require('node:os');
const {join}=require('node:path');
const {DAY,parseP2P,parseUSGS,parseCENC,projectReports}=require('../src/catalog.js');
const {Archive}=require('../server/store.cjs');
const {Collector,collectBatch}=require('../server/collector.cjs');
const {createServer}=require('../server/http.cjs');
const start=Date.parse('2026-12-28T02:00:00Z');
const time=n=>new Date(start+n).toISOString();
const cn={src:'CENC',id:'c1',ts:start-1000,issuedAt:start,mag:5,lat:26,lon:120,place:'福建'};
const jma=(id='p1',offset=0)=>({id,code:551,issue:{time:time(offset),type:'DetailScale'},
  earthquake:{time:time(-2000),maxScale:40,hypocenter:{name:'沖',latitude:41,longitude:142,magnitude:5,depth:15}},
  points:[{addr:'試験',pref:'北海道',scale:40,isArea:false}]});
const feature=(updated,extras={})=>({type:'Feature',id:'us1',geometry:{type:'Point',coordinates:[123,22,7]},
  properties:{type:'earthquake',time:start-6000,mag:4.5,place:'A',updated,...extras}});
const us=(f)=>({type:'FeatureCollection',features:[f]});
const buffer=t=>{
  const db=new Archive(':memory:',start);
  t.after(()=>db.close());
  return db;
};

test('restart preserves station readings, first observation, revisions and source checkpoints', t=>{
  const dir=mkdtempSync(join(tmpdir(),'eq-test-')),file=join(dir,'test.sqlite');
  t.after(()=>rmSync(dir,{recursive:true,force:true}));
  let db=new Archive(file,start);
  const report=parseP2P(jma(),start);
  assert.equal(db.ingest('JMA',[report],start+10,'push'),1);
  assert.equal(db.ingest('JMA',[parseP2P(jma(),start+500)],start+500),0);
  db.close();
  db=new Archive(file,start+1000);
  t.after(()=>db.close());
  assert.equal(db.ingest('JMA',[report],start+1000),0);
  assert.equal(db.ingest('JMA',[{...report,mag:5.2}],start+1100),1);
  const rows=db.range(start,start+1200,start+1200).rows;
  assert.equal(rows.length,2);
  assert.equal(rows[0].channel,'push');
  assert.deepEqual(rows[0].points,report.points);
  assert.equal(rows[0].receivedAt,start+10);
  assert.equal(projectReports(rows,start+9).jp.size,0);
  assert.equal(projectReports(rows,start+10).jp.get('p1').mag,5);
  assert.equal(projectReports(rows,start+1100).jp.get('p1').mag,5.2);
  assert.equal(db.status(start+1200).feeds[0].started,start);
  assert.equal(db.db.prepare('pragma quick_check').get().quick_check,'ok');
});

test('an invalid record rolls back the whole batch and does not advance the source',t=>{
  const db=buffer(t);
  assert.throws(()=>db.ingest('CENC',[cn,{...cn,id:''}],start));
  assert.equal(db.range(start,start,start).rows.length,0);
  assert.equal(db.getFeed.get('CENC').lastOk,null);
  assert.equal(db.getFeed.get('CENC').total,0);
});

test('out of order updates do not roll back events or leak future parameters when rewinding',t=>{
  const db=buffer(t);
  for (const [issued,received,mag] of [[0,10,5],[20,30,6],[15,40,5.5],[100,50,7]]) {
    db.ingest('CENC',[{...cn,mag,issuedAt:start+issued}],start+received);
  }
  const rows=db.range(start,start+100,start+100).rows;
  const at=n=>projectReports(rows,start+n).cn.get('c1');
  assert.equal(at(9),undefined);
  assert.equal(at(29).mag,5);
  assert.equal(at(40).mag,6);
  assert.equal(at(40).versions.length,3);
  assert.equal(at(99).mag,6);
  assert.equal(at(100).mag,7);
  assert.equal(at(12).versions.length,1);
  assert.equal(at(DAY),undefined);
  assert.equal(db.range(start,start+45,start+120).rows.length,3);
});

test('USGS removal takes effect when received and later reinstatement excludes the obsolete tombstone',t=>{
  const db=buffer(t);
  const add=(offset,extras)=>db.ingest('USGS',parseUSGS(us(feature(start+offset,extras)),start+offset,{withdrawals:true}),start+offset+20);
  add(0,{});add(100,{status:'deleted'});add(200,{mag:5.7});
  const rows=db.range(start,start+300,start+300).rows;
  assert.equal(rows.length,3);
  assert.equal(projectReports(rows,start+119).us.size,1);
  assert.equal(projectReports(rows,start+120).us.size,0);
  const visible=projectReports(rows,start+220).us.get('us1');
  assert.equal(visible.mag,5.7);
  assert.equal(visible.versions.length,2);
  assert.equal(visible.publishedAt,null);
});

test('a correction can move a record out of the rolling window without resurrecting an older one',t=>{
  const db=buffer(t);
  db.ingest('CENC',[cn],start);
  db.ingest('CENC',[{...cn,issuedAt:start+50,ts:start-DAY-1}],start+100);
  const rows=db.range(start,start+100,start+100).rows;
  assert.equal(rows.length,2);
  assert.equal(projectReports(rows,start+10).cn.size,1);
  assert.equal(projectReports(rows,start+100).cn.size,0);
});

test('a feed gap is recorded once, does not clear prior data and closes only on successful reconciliation',t=>{
  const db=buffer(t);
  db.ingest('CENC',[cn],start);
  db.failure('CENC',start+30_000,'timeout');
  db.failure('CENC',start+60_000,'timeout');
  const during=db.range(start,start+62000,start+62000);
  assert.equal(during.rows.length,1);
  assert.equal(during.gaps.length,1);
  assert.equal(during.gaps[0].end,null);
  assert.equal(db.getFeed.get('CENC').failures,2);
  db.ingest('CENC',[cn],start+65_000);
  db.ingest('CENC',[cn],start+180_000);
  const after=db.range(start,start+180000,start+180000).gaps.filter(g=>g.source==='CENC');
  assert.deepEqual(after.map(g=>[g.reason,g.end]),[['fetch',start+65000],['idle',start+180000]]);
  assert.equal(db.getFeed.get('CENC').failures,0);
  assert.equal(db.getFeed.get('CENC').total,1);
});

test('Japanese history pagination catches a stalled tail and rechecks the previous day',async()=>{
  const page=Array.from({length:100},(_,i)=>jma(String(i)));
  await assert.rejects(collectBatch('JMA',async()=>page,()=>start,start-DAY),/stalled/);
  const next=jma('recovered');
  next.earthquake.time=time(-DAY-10000);
  const rows=await collectBatch('JMA',async url=>url.endsWith('offset=0')?page:[next],()=>start,start-2*DAY);
  assert.equal(rows.length,101);
  assert.equal(rows.at(-1).id,'recovered');
});

test('a failed request is isolated, overlapping polls join and recovery preserves distinct CENC revisions',async t=>{
  const db=buffer(t);
  let fail=true,clock=start;
  const entry={time:time(-5000),EventID:'e1',latitude:30,longitude:120,magnitude:4};
  const data={No1:{...entry,ReportTime:time(0)},No2:{...entry,magnitude:3.8,ReportTime:time(-1000)}};
  assert.equal(parseCENC(data,start).length,1);
  const c=new Collector(db,{now:()=>clock,log:()=>{},read:async url=>{
    if (url.includes('p2pquake')) return [jma()];
    if (fail) throw new Error('timeout');
    return data;
  }});
  const task=c.poll('CENC');
  assert.equal(task,c.poll('CENC'));
  assert.deepEqual(await Promise.all([task,c.poll('JMA')]),[false,true]);
  clock+=60000;fail=false;
  assert.equal(await c.poll('CENC'),true);
  await c.stop();
  const rows=db.range(start,clock,clock).rows;
  assert.equal(rows.length,3);
  assert.equal(projectReports(rows,start+59000).cn.size,0);
  assert.equal(projectReports(rows,clock).cn.get('e1').versions.length,2);
});

test('push and poll share identity and shutdown invalidates late network callbacks',async t=>{
  const db=buffer(t);
  let socket,complete;
  const c=new Collector(db,{now:()=>start,log:()=>{},Socket:class {
    constructor(){socket=this;} close(){this.closed=true;}
  },read:async url=>{
    if (url.includes('p2pquake')) return new Promise(resolve=>{complete=resolve;});
    if (url.includes('wolfx')) return {md5:'0'};
    return us(feature(start));
  }});
  c.start();
  socket.onopen();
  socket.onmessage({data:JSON.stringify(jma())});
  complete([jma()]);
  await c.poll('JMA');
  assert.equal(db.getFeed.get('JMA').total,1);
  await c.stop();
  socket.onmessage({data:JSON.stringify(jma('late'))});
  assert.equal(db.getFeed.get('JMA').total,1);
  assert.equal(socket.closed,true);
  assert.equal(c.active.size,0);
  assert.equal(c.timers.size,0);
});

// Invoke the real handler without needing network permissions for unit tests.
function client(db) {
  const server=createServer(db,{running:true,push:'open'},()=>start+1000);
  return (url,headers={},method='GET')=>new Promise(resolve=>{
    const req={url,headers:{host:'127.0.0.1:8742',...headers},method,socket:{localPort:8742}};
    server.emit('request',req,{code:200,headers:{},writeHead(code){this.code=code;},
      setHeader(name,value){this.headers[name]=value;},end(body){resolve({code:this.code,headers:this.headers,
        data:body && this.headers['Content-Type']?.startsWith('application/json')?JSON.parse(String(body)):body});}});
  });
}
test('local-only endpoints reject invalid times, unlisted paths, origins and writes',async t=>{
  const request=client(buffer(t));
  assert.equal((await request('/data/observatory.sqlite')).code,404);
  assert.equal((await request('/api/v1/status',{origin:'https://example.org'})).code,403);
  assert.equal((await request('/',{host:'example.org'})).code,403);
  assert.equal((await request('/api/v1/status',{},'POST')).code,405);
  for (const path of ['at?at=-1','at?at=1&at=2','at?at=abc','at?at='+(start+2000),
    'window?from=5&to=4','window?from=0&to=86400001','window?from=3']) {
    assert.equal((await request('/api/v1/'+path)).code,400,path);
  }
  const page=await request('/?replay=1',{'accept-encoding':'gzip'});
  assert.equal(page.headers['Content-Encoding'],'gzip');
  assert.match(require('node:zlib').gunzipSync(page.data).toString(),/id="tm-player"/);
});

test('snapshot includes only available revisions and reports all sources independently',async t=>{
  const db=buffer(t),request=client(db);
  db.ingest('CENC',[cn],start+10);
  db.ingest('CENC',[{...cn,mag:6,issuedAt:start+100}],start+500);
  db.ingest('JMA',[parseP2P(jma(),start)],start+400);
  const at=async dt=>(await request('/api/v1/at?at='+(start+dt))).data.events;
  assert.equal((await at(9)).length,0);
  const frame=await at(10);
  assert.equal(frame[0].mag,5);
  assert.equal(frame[0].versions.length,1);
  assert.equal((await at(500)).length,2);
  const response=await request('/api/v1/window?from='+start+'&to='+(start+450));
  assert.equal(response.data.rows.length,2);
  assert.equal(response.headers['Cache-Control'],'no-store');
  const {data}=await request('/api/v1/status');
  assert.equal(data.feeds.length,3);
  assert.equal(data.push,'open');
});
