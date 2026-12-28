'use strict';
const {
  DAY, REQUEST_TIMEOUT, USGS_URL, CENC_URL, JP_HISTORY, JP_SOCKET,
  sourceTime, parseP2P, parseCENC, parseUSGS
} = require('../src/catalog.js');
const {periods,sources} = require('./store.cjs');

const execFile = require('node:util').promisify(require('node:child_process').execFile);
const nativeHosts = new Set();
async function systemRead(url,signal) {
  // Only the three fixed public feeds can reach this transport. Never start
  // a shell, follow redirects, load .curlrc or disable certificate checks.
  if (url!==USGS_URL && url!==CENC_URL && !url.startsWith(JP_HISTORY+'&')) throw new Error('Unknown catalog');
  const {stdout}=await execFile('/usr/bin/curl',[
    '--disable','--fail','--silent','--proto','=https','--connect-timeout','6',
    '--max-time',String(REQUEST_TIMEOUT/1000),'--max-filesize','16777216','--',url
  ],{signal,maxBuffer:16*1024*1024,timeout:REQUEST_TIMEOUT+1000});
  return JSON.parse(stdout.replace(/^\uFEFF/,''));
}

async function getJSON(url,signal) {
  const host = new URL(url).host;
  if (nativeHosts.has(host)) {
    try { return await systemRead(url,signal); }
    catch (err) { nativeHosts.delete(host); throw err; }
  }
  try { return await fetchFeed(url,signal); }
  catch (err) {
    if (process.platform!=='darwin' || signal.aborted ||
        !['ECONNRESET','EPIPE','UND_ERR_SOCKET'].includes(err.cause?.code)) throw err;
    const response=await systemRead(url,signal);
    nativeHosts.add(host);
    return response;
  }
}

async function fetchFeed(url,signal) {
  const response = await fetch(url,{
    redirect:'error', signal:AbortSignal.any([signal,AbortSignal.timeout(REQUEST_TIMEOUT)]),
    headers:{Accept:'application/json','User-Agent':'EQ-Observatory/8'}
  });
  if (!response.ok) { await response.body?.cancel(); throw new Error('HTTP '+response.status); }
  const chunks = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.length;
    if (size>16*1024*1024) throw new Error('Response too large');
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8').replace(/^\uFEFF/,''));
}

async function collectBatch(source,read,now,since,signal) {
  if (source==='CENC') return parseCENC(await read(CENC_URL,signal),now(),{since,versions:true});
  if (source==='USGS') return parseUSGS(await read(USGS_URL,signal),now(),{since,withdrawals:true});
  if (source!=='JMA') throw new Error('Unknown feed');
  const rows = [], tails = new Set();
  // Finish pagination before committing, so a failed page never advances the checkpoint.
  for (let offset=0;offset<5000;offset+=100) {
    const page = await read(JP_HISTORY+'&limit=100&offset='+offset,signal);
    if (!Array.isArray(page) || page.length>100) throw new Error('JMA response invalid');
    const current = now();
    let usable = 0;
    for (const raw of page) {
      const report = parseP2P(raw,current,since);
      if (report) { rows.push(report); usable++; }
      else if (sourceTime(raw?.earthquake?.time,'+09:00')<since) usable++;
    }
    if (page.length && !usable) throw new Error('JMA reports invalid');
    if (page.length<100) return rows;
    const tail = page.at(-1);
    if (sourceTime(tail?.time || tail?.issue?.time,'+09:00')<since) return rows;
    if (!tail?.id || tails.has(tail.id)) throw new Error('JMA pagination stalled');
    tails.add(tail.id);
  }
  throw new Error('JMA pagination limit reached');
}

function describeError(err) {
  if (err.name==='TimeoutError' || err.name==='AbortError') return '请求超时';
  if (err instanceof SyntaxError) return '响应格式异常';
  if (Number.isInteger(err.code)) return ({6:'域名解析失败',7:'连接失败',22:'HTTP 错误',28:'请求超时',35:'TLS 连接失败',60:'证书校验失败'})[err.code] || '目录请求失败';
  return String(err.cause?.code || err.code || err.message || '请求失败').slice(0,100);
}

class Collector {
  constructor(archive,{now=Date.now,read=getJSON,Socket=globalThis.WebSocket,log=console.log}={}) {
    this.archive=archive;
    this.now=now;
    this.read=read;
    this.Socket=Socket;
    this.log=log;
    this.running=false;
    this.stopped=false;
    this.active=new Map();
    this.timers=new Map();
    this.controller = new AbortController();
    this.retry=2000;
    this.push='off';
  }

  poll(src) {
    if (this.stopped) return Promise.resolve(false);
    if (this.active.has(src)) return this.active.get(src);
    const task = this.run(src).finally(() => this.active.delete(src));
    this.active.set(src,task);
    return task;
  }

  async run(src) {
    const start = this.now();
    const lastOk = this.archive.getFeed.get(src).lastOk;
    // Request an overlapping day. On longer interruptions keep up to seven
    // days of recoverable reports, bounded by what each feed actually returns.
    const since = Math.max(start-7*DAY,(lastOk || start)-DAY);
    const recovering = !lastOk || start-lastOk>2*periods[src]+REQUEST_TIMEOUT;
    try {
      const rows = await collectBatch(src,this.read,this.now,since,this.controller.signal);
      if (this.stopped) return false;
      const count = this.archive.ingest(src,rows,this.now(),recovering ? 'backfill' : 'poll');
      if (recovering || count) this.log(src+' · '+rows.length+' records · '+count+' new');
      return true;
    } catch (err) {
      if (this.stopped) return false;
      const message=describeError(err);
      this.archive.failure(src,this.now(),message);
      this.log(src+' · '+message);
      return false;
    }
  }

  async cycle(src) {
    if (!this.running) return;
    try { await this.poll(src); }
    catch (err) { this.log(src+' · database error: '+describeError(err)); }
    if (!this.running) return;
    const failures = this.archive.getFeed.get(src).failures;
    const delay = Math.min(300000,periods[src]*2**Math.max(0,Math.min(failures-1,4)));
    this.timers.set(src,setTimeout(()=>this.cycle(src),delay));
  }

  start() {
    if (this.running || this.stopped) return;
    this.running=true;
    for (const src of sources) this.cycle(src);
    this.connect();
  }

  connect() {
    if (!this.running || !this.Socket) return;
    this.push='connecting';
    let socket;
    const disconnect = () => {
      if (!this.running || socket !== this.socket) return;
      clearTimeout(this.handshake);
      this.socket=null;
      this.push='retry';
      this.reconnect=setTimeout(()=>this.connect(),this.retry);
      this.retry=Math.min(120000,this.retry*2);
      try { socket?.close(); } catch {}
    };
    try { this.socket=socket=new this.Socket(JP_SOCKET); }
    catch { this.socket=undefined; disconnect(); return; }
    this.handshake=setTimeout(disconnect,REQUEST_TIMEOUT);
    socket.onopen = () => {
      if (socket!==this.socket || !this.running) return;
      clearTimeout(this.handshake);
      this.push='open';
      this.retry=2000;
      // Polling continues even when the socket is open. Reconcile a long outage immediately.
      const lastOk=this.archive.getFeed.get('JMA').lastOk;
      if (!lastOk || this.now()-lastOk>=periods.JMA) this.poll('JMA').catch(e=>this.log(describeError(e)));
    };
    socket.onmessage = e => {
      if (socket!==this.socket || !this.running || typeof e.data!=='string' || e.data.length>4_000_000) return;
      try {
        const now=this.now(), r=parseP2P(JSON.parse(e.data),now);
        if (r && this.archive.ingest('JMA',[r],now,'push')) this.log('JMA · 1 new push');
      } catch (err) { this.log('JMA frame · '+describeError(err)); }
    };
    socket.onerror=socket.onclose=disconnect;
  }

  async stop() {
    this.running=false;
    this.stopped=true;
    this.controller.abort();
    clearTimeout(this.reconnect);
    clearTimeout(this.handshake);
    for (const id of this.timers.values()) clearTimeout(id);
    this.timers.clear();
    this.handshake=this.reconnect=null;
    try { this.socket?.close(); } catch {}
    this.socket=null;
    this.push='off';
    await Promise.allSettled([...this.active.values()]);
  }
}
module.exports = {Collector,collectBatch,getJSON};
