import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,writeFile,readFile,rm} from 'node:fs/promises';
import os from 'node:os';
import {execFileSync} from 'node:child_process';
import path from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

test('packaged stdio session discovers both entrypoints and samples only a selected alias',async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(),'monitor-mcp-'));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  await writeFile(path.join(tmp,'config'),'Host sample denied unknown stalled noisy\n');
  // Controlled ssh double executes the real, fixed probe against Linux /proc.
  await writeFile(path.join(tmp,'ssh'), `#!/bin/sh
printf '%s\\n' "$@" >> "$CAPTURE"
case " $* " in
  *" stalled "*) exec sleep 40;;
  *" noisy "*) exec head -c 160000 /dev/zero;;
  *" denied "*) echo 'Permission denied. hidden-diagnostic' >&2; exit 255;;
  *" unknown "*) echo 'Host key verification failed. hidden-diagnostic' >&2; exit 255;;
esac
program=$(cat)
case "$program" in
  *'ensure-collector.py'*) echo '{"scope":"user","state":"installed"}'; exit 0;;
esac
printf '%s' "$program" | sed "s|/usr/local/lib/remote-monitor-archive/agent.py|$HARNESS/agent.py|g" | sh -s
`,{mode:0o700});
  const capture = path.join(tmp,'arguments');
  const pluginDir = path.resolve('plugins/remote-monitor');
  const testAgent = path.join(tmp,'agent.py');
  await writeFile(testAgent, `import importlib.util, sys
sys.dont_write_bytecode=True
from pathlib import Path
s=importlib.util.spec_from_file_location("agent",${JSON.stringify(path.join(pluginDir,'agent.py'))})
a=importlib.util.module_from_spec(s)
s.loader.exec_module(a)
a.DB=Path(__file__).with_name("history.sqlite3")
a.main(sys.argv[1:])
`);
  const manifest = JSON.parse(await readFile(path.join(pluginDir,'.mcp.json'),'utf8'));
  const launch = manifest.mcpServers['remote-monitor'];
  const transport = new StdioClientTransport({command:launch.command,args:launch.args,
    cwd:path.resolve(pluginDir,launch.cwd),env:{...process.env,PATH:tmp+path.delimiter+process.env.PATH,
      REMOTE_MONITOR_SSH_CONFIG:path.join(tmp,'config'),CAPTURE:capture,HARNESS:tmp,XDG_CONFIG_HOME:tmp,XDG_STATE_HOME:tmp}});
  const client = new Client({name:'monitor-test',version:'1'});
  await client.connect(transport);
  t.after(()=>client.close());
  const project = JSON.parse(await readFile('package.json','utf8'));
  assert.equal(project.version,'1.0.0');
  assert.equal(client.getServerVersion().version, project.version);
  const {tools} = await client.listTools();
  const entry = tools.find(tool=>tool.name==='open_monitor');
  assert.equal(entry.title,'Remote Monitor');
  assert.deepEqual(entry.inputSchema.required ?? [],[]);
  assert.deepEqual(entry._meta['openai/ui'].entrypoints,[{type:'thread'},{type:'global'}]);
  const result = await client.callTool({name:'open_monitor',arguments:{}});
  assert.deepEqual(result._meta.hosts,['denied','noisy','sample','stalled','unknown']);
  const resource = await client.readResource({uri:entry._meta.ui.resourceUri});
  assert.equal(entry._meta.ui.resourceUri,'ui://remote-monitor/dashboard.html');
  for (const legacy of ['c4647a5712baa564','9b2418cb594dc197']) {
    const oldUri = 'ui://remote-monitor/dashboard-'+legacy+'.html';
    const old = await client.readResource({uri:oldUri});
    assert.equal(old.contents[0].uri,oldUri);
    assert.equal(old.contents[0].text,resource.contents[0].text);
  }
  await assert.rejects(client.readResource({uri:'ui://remote-monitor/dashboard-missing.html'}));
  assert.equal(resource.contents[0].mimeType,'text/html;profile=mcp-app');
  assert.match(resource.contents[0].text,/Remote Monitor/);
  assert.equal(resource.contents[0]._meta.ui.prefersBorder,false);
  const sample = host => client.callTool({name:'sample_host',arguments:{host}});
  assert.equal((await sample('unlisted')).isError,true);
  await assert.rejects(readFile(capture),{code:'ENOENT'});
  assert.equal((await client.callTool({name:'ensure_collector',arguments:{host:'unlisted'}})).isError,true);
  await assert.rejects(readFile(capture),{code:'ENOENT'});
  const installed = await client.callTool({name:'ensure_collector',arguments:{host:'sample'}});
  assert.deepEqual(installed.structuredContent,{scope:'user',state:'installed'});
  const past = await client.callTool({name:'host_history',arguments:{host:'sample',hours:24}});
  assert.deepEqual(past._meta.history.points,[]);
  assert.equal(past.structuredContent.configured,false);
  assert.equal((await client.callTool({name:'host_history',arguments:{host:'unlisted',hours:24}})).isError,true);
  execFileSync('python3',['-BI',testAgent,'record']);
  const recorded = await client.callTool({name:'host_history',arguments:{host:'sample',hours:1}});
  assert.equal(recorded.structuredContent.configured,true);
  assert.ok(recorded._meta.history.points[0].memory.total > 0);
  assert.equal(recorded._meta.history.coverage, '4'.repeat(59)+'3');
  const good = await sample('sample');
  assert.equal(good.isError,undefined);
  for (const key of ['cpu','memory','disk','swap','network']) assert.ok(key in good.structuredContent);
  const args = (await readFile(capture,'utf8')).trim().split('\n');
  for (const option of ['BatchMode=yes','StrictHostKeyChecking=yes','ForwardAgent=no','ClearAllForwardings=yes','UpdateHostKeys=no','PermitLocalCommand=no'])
    assert.ok(args.includes(option));
  assert.deepEqual(args.slice(-3),['--','sample','sh -s']);
  for (const [host,diagnostic] of [['denied',/authentication failed/],['unknown',/fingerprint/],['noisy',/size limit/],['stalled',/timed out/]]) {
    const failure = await sample(host);
    assert.ok(failure.isError);
    assert.match(failure.content[0].text,diagnostic);
    assert.doesNotMatch(failure.content[0].text,/hidden-diagnostic/);
  }
});

test('SSH conversation panel binds all calls to its own executor',async t => {
  const tmp = await mkdtemp(path.join(os.tmpdir(),'monitor-ssh-panel-'));
  t.after(()=>rm(tmp,{recursive:true,force:true}));
  const pkg=path.resolve('plugins/remote-monitor');
  for (const name of ['server.cjs','monitor.svg','dashboard.html']) {
    await writeFile(path.join(tmp,name),await readFile(path.join(pkg,name)));
  }
  const agent = (await readFile(path.join(pkg,'agent.py'),'utf8')).replace(
    'Path("/var/lib/remote-monitor-archive/history.sqlite3")','Path(__file__).with_name("fixture.sqlite3")');
  await writeFile(path.join(tmp,'agent.py'),agent);
  await writeFile(path.join(tmp,'ensure-collector.py'),`print('{"state":"running","scope":"system"}')`);
  execFileSync('python3',['-BI',path.join(tmp,'agent.py'),'record']);
  const trap = path.join(tmp,'unexpected-ssh');
  await writeFile(path.join(tmp,'ssh'),'#!/bin/sh\ntouch "$TRAP"\nexit 1\n',{mode:0o700});
  const client = new Client({name:'ssh-project-test',version:'1'});
  const transport = new StdioClientTransport({command:process.execPath,args:[path.join(tmp,'server.cjs'),'--current-host'],
    env:{...process.env,PATH:tmp+path.delimiter+process.env.PATH,TRAP:trap,REMOTE_MONITOR_SSH_CONFIG:tmp}});
  await client.connect(transport);
  t.after(()=>client.close());
  const tools=(await client.listTools()).tools;
  const opener=tools.find(tool=>tool.name==='open_monitor');
  assert.deepEqual(opener._meta['openai/ui'].entrypoints,[{type:'thread'}]);
  const call=(name,args={})=>client.callTool({name,arguments:args});
  assert.deepEqual((await call('open_monitor'))._meta,{currentHost:os.hostname()});
  const setup=tools.find(tool=>tool.name==='ensure_collector');
  assert.deepEqual(setup._meta.ui.visibility,['app']);
  assert.equal(setup.annotations.readOnlyHint,false);
  assert.deepEqual((await call('ensure_collector')).structuredContent,{state:'running',scope:'system'});
  assert.ok((await call('ensure_collector',{host:'elsewhere'})).isError);
  const archive=(await call('host_history',{hours:1}))._meta.history;
  assert.ok(archive.configured && archive.lastSuccess.memory.total > 0);
  assert.equal(archive.coverage.length,60);
  assert.ok((await call('sample_host')).structuredContent.memory.total>0);
  assert.ok((await call('host_history',{host:'elsewhere',hours:1})).isError);
  assert.ok((await call('sample_host',{host:'elsewhere'})).isError);
  await assert.rejects(readFile(trap),{code:'ENOENT'});
});
