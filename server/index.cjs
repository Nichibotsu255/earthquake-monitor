'use strict';
const {resolve,join} = require('node:path');
const {Archive,sources} = require('./store.cjs');
const {Collector} = require('./collector.cjs');

async function main() {
  const flags = process.argv.slice(2);
  if (flags.length>1 || flags.some(f=>!['--once','--offline'].includes(f))) throw new Error('Usage: node server/index.cjs [--once | --offline]');
  const file = process.env.EQ_DB ? resolve(process.env.EQ_DB) : join(__dirname,'..','data','observatory.sqlite');
  const port = Number(process.env.PORT || 8742);
  if (!Number.isInteger(port) || port<1 || port>65535) throw new Error('Invalid PORT');
  const archive = new Archive(file);
  const collector = new Collector(archive);
  if (flags.includes('--once')) {
    try {
      const results = await Promise.all(sources.map(s=>collector.poll(s)));
      if (results.includes(false)) process.exitCode=1;
    } finally { await collector.stop(); archive.close(); }
    return;
  }
  const {createServer} = require('./http.cjs');
  const server = createServer(archive,collector);
  let closing=false;
  async function close() {
    if (closing) return;
    closing=true;
    server.close();
    await collector.stop();
    archive.close();
  }
  process.once('SIGTERM',close);
  process.once('SIGINT',close);
  server.on('error',err=>{ console.error('Server:',err.code); process.exitCode=1; close(); });
  server.listen(port,'127.0.0.1',()=>{
    console.log('EQ Observatory · http://127.0.0.1:'+port+'/?replay=1');
    if (!flags.includes('--offline')) collector.start();
  });
}
main().catch(err=>{ console.error(err.message); process.exitCode=1; });
