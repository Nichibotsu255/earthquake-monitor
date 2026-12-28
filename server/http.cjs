'use strict';
const http = require('node:http');
const {readFile} = require('node:fs/promises');
const {join} = require('node:path');
const {gzip} = require('node:zlib');
const compress = require('node:util').promisify(gzip);
const {projectReports} = require('../src/catalog.js');

function milliseconds(params,key) {
  const values=params.getAll(key);
  if (values.length!==1 || !/^\d{1,13}$/.test(values[0])) throw new RangeError('Expected milliseconds');
  return Number(values[0]);
}

function createServer(archive,collector,clock=Date.now) {
  return http.createServer(async (req,res) => {
    const port=req.socket.localPort,host=req.headers.host;
    res.setHeader('Cache-Control','no-store');
    res.setHeader('X-Content-Type-Options','nosniff');
    res.setHeader('Cross-Origin-Resource-Policy','same-origin');
    res.setHeader('Referrer-Policy','no-referrer');
    res.setHeader('X-Frame-Options','DENY');
    const fail = (code,message) => {
      res.writeHead(code,{'Content-Type':'application/json; charset=utf-8'});
      res.end(JSON.stringify({error:message}));
    };
    if (!['127.0.0.1:'+port,'localhost:'+port].includes(host) ||
        (req.headers.origin && req.headers.origin!=='http://'+host)) return fail(403,'仅限本机同源请求');
    if (!['GET','HEAD'].includes(req.method)) { res.setHeader('Allow','GET, HEAD'); return fail(405,'仅支持读取'); }
    if (!/^\/[^/\\]/.test(req.url) && req.url!=='/') return fail(400,'路径无效');
    try {
      const url=new URL(req.url,'http://'+host), params=url.searchParams;
      const now=clock();
      let json,body;
      if (url.pathname==='/' || url.pathname==='/earthquake-monitor.html') {
        body=await readFile(join(__dirname,'..','earthquake-monitor.html'));
        res.setHeader('Content-Type','text/html; charset=utf-8');
      } else if (url.pathname==='/api/v1/status') {
        json={...archive.status(now),running:collector.running,push:collector.push};
      } else if (url.pathname==='/api/v1/window') {
        const from=milliseconds(params,'from'),to=milliseconds(params,'to');
        const {rows,gaps,status}=archive.range(from,to,now);
        json={from,to,rows,gaps,started:status.started};
      } else if (url.pathname==='/api/v1/at') {
        const at=milliseconds(params,'at');
        const {rows,gaps,status}=archive.range(at,at,now);
        const {jp,cn,us}=projectReports(rows,at);
        const items=[...jp.values(),...cn.values(),...us.values()].sort((a,b)=>b.ts-a.ts);
        json={at,started:status.started,gaps:gaps.map(g=>({...g,end:null})),events:items};
      } else return fail(404,'没有此资源');
      if (json) {
        body=Buffer.from(JSON.stringify(json));
        res.setHeader('Content-Type','application/json; charset=utf-8');
      }
      if (body.length>4096 && /(?:^|,)\s*gzip\s*(?:,|$)/i.test(req.headers['accept-encoding'] || '')) {
        body=await compress(body,{level:3});
        res.setHeader('Content-Encoding','gzip');
      }
      res.setHeader('Content-Length',body.length);
      res.end(req.method==='HEAD' ? undefined : body);
    } catch (err) {
      if (err instanceof RangeError) return fail(400,'请检查起止时间，查询窗口最多为 24 小时，数据过多时请缩短范围');
      fail(500,'读取本机数据失败');
    }
  });
}
module.exports = {createServer};
