import { build } from 'esbuild';
import { createHash } from 'node:crypto';
import { dirname } from 'node:path';
import { readFile, writeFile, readdir } from 'node:fs/promises';
const dest = 'plugins/remote-monitor';
// The MCP SDK imports the Zod namespace, including its full locale catalog.
const englishValidation = {name:'english-validation', setup(builder) {
  builder.onLoad({filter:/[/\\]zod[/\\]v4[/\\]locales[/\\]index\.c?js$/}, ({path}) => ({
    contents:'export { default as en } from "./en.js";', loader:'js', resolveDir:dirname(path)
  }));
}};
const options = {bundle:true, minify:true, legalComments:'inline', metafile:true, plugins:[englishValidation]};
const client = await build({...options, entryPoints:['ui/dashboard.mjs'],
  target:'es2022', write:false});
const template = await readFile('ui/template.html', 'utf8');
const html = template.replace('/* BUNDLE */',
  () => client.outputFiles[0].text.replace(/<\/script/gi, '<\\/script'));
await writeFile(dest+'/dashboard.html', html);
const dashboardHash = createHash('sha256').update(html).digest('hex').slice(0,16);
const server = await build({...options, entryPoints:['src/server.mjs'], outfile:dest+'/server.cjs',
  platform:'node', target:'node22', format:'cjs',
  define:{DASHBOARD_RESOURCE_URI:JSON.stringify('ui://remote-monitor/dashboard-'+dashboardHash+'.html')}});

const manager = await build({...options, entryPoints:['src/manage.mjs'], outfile:dest+'/manage.cjs',
  platform:'node', target:'node22', format:'cjs'});
const refresh = await build({...options, entryPoints:['src/refresh-panel.mjs'], outfile:dest+'/refresh-panel.cjs',
  platform:'node', target:'node22', format:'cjs', external:['bufferutil','utf-8-validate']});

const packages = new Set();
for (const bundle of [client, server, manager, refresh]) {
  for (const file of Object.keys(bundle.metafile.inputs)) {
    const match = /^(.+\/node_modules\/|node_modules\/)((?:@[^/]+\/)?[^/]+)\//.exec(file);
    if (match) packages.add(match[1]+match[2]);
  }
}
const notices = [];
for (const dir of [...packages].sort()) {
  const pkg = JSON.parse(await readFile(dir+'/package.json','utf8'));
  const names = (await readdir(dir)).filter(name => /^(license|licence|notice)(?:$|\.)/i.test(name));
  for (const file of names.sort()) {
    notices.push(pkg.name+' '+pkg.version+' — '+file+'\n\n'+(await readFile(dir+'/'+file,'utf8')).trim());
  }
}
await writeFile(dest+'/THIRD_PARTY_NOTICES.txt',notices.join('\n\n--------------------\n\n')+'\n');
