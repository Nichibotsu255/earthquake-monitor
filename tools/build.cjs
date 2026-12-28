// The release file also contains its static shell, map assets and station table.
// Replace the named sections only. No bundler or package install is needed.
const {readFileSync,writeFileSync} = require('node:fs');
const {join} = require('node:path');
const {Script} = require('node:vm');
const root = join(__dirname,'..');
const file = join(root,'earthquake-monitor.html');
const original = readFileSync(file,'utf8');
const modules = [];
const output = original.replace(/(\/\* <inline:([\w.-]+)> \*\/|<!-- <inline:([\w.-]+)> -->)\n[\s\S]*?\n(\/\* <\/inline> \*\/|<!-- <\/inline> -->)/g,
  (_,open,code,html,close) => {
    const name = code || html;
    if (modules.includes(name)) throw new Error('Duplicate section: '+name);
    modules.push(name);
    const body = readFileSync(join(root,'src',name),'utf8').trimEnd();
    if (code && /<\/(?:script|style)/i.test(body)) throw new Error('Closing tag in '+name);
    return open+'\n'+body+'\n'+close;
  });
if (!modules.length || modules.length !== original.split('<inline:').length-1) throw new Error('Invalid inline markers');
new Script(output.match(/<script>([\s\S]*?)<\/script>/)[1],{filename:file});
if (process.argv.includes('--check')) {
  if (output !== original) throw new Error('Outdated HTML. Run node tools/build.cjs');
} else if (output !== original) writeFileSync(file,output);
console.log('Verified '+modules.length+' embedded sections.');
