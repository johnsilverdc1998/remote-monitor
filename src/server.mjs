import {version} from '../plugins/remote-monitor/.codex-plugin/plugin.json';
import fs from 'node:fs';
import os from 'node:os';
import {readHistory} from './history.mjs';
import path from 'node:path';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { registerAppResource, registerAppTool, RESOURCE_MIME_TYPE } from '@modelcontextprotocol/ext-apps/server';
import { z } from 'zod';
import {archiveSetupProgram,ensureOverSSH} from './archive-setup.mjs';
import { script } from './probe.mjs';
import { createMonitor, probe } from './collector.mjs';
import { safeAlias } from './hosts.mjs';
import { currentHostKey, currentHostMonitor } from './current-host.mjs';

const onSshHost = process.argv.includes('--current-host');
const targetSchema = onSshHost ? {} : {host:z.string().regex(safeAlias)};
const uri = 'ui://remote-monitor/dashboard.html';
const annotations = {readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false};
const text = message => [{type: 'text', text: message}];
const failure = error => ({isError: true, content: text(error.message)});
const asset = name => fs.readFileSync(path.join(__dirname, name), 'utf8');
const liveProgram = `if [ -x /usr/bin/python3 ]; then
exec /usr/bin/python3 -I - live <<'REMOTE_MONITOR_PYTHON'
${asset('agent.py')}
REMOTE_MONITOR_PYTHON
fi
${script}`;
const setupProgram = onSshHost ? null : archiveSetupProgram(asset);
const monitor = onSshHost ? currentHostMonitor(__dirname) : createMonitor({
  readHistory, ensureCollector:(host,config) => ensureOverSSH(host,config,setupProgram),
  collect:(host,configFile) => probe(host,configFile,liveProgram)
});
const icons = [{src: 'data:image/svg+xml;base64,' + Buffer.from(asset('monitor.svg')).toString('base64'), mimeType:'image/svg+xml'}];
const server = new McpServer({name: 'remote-monitor', title:'Remote Monitor', version, icons});

registerAppTool(server, 'open_monitor', {
  title: 'Remote Monitor', description: onSshHost ? 'Open the dashboard for this SSH project host.' : 'Open the dashboard for a saved SSH host.',
  inputSchema: {}, annotations, icons,
  _meta: {ui: {resourceUri: uri}, 'openai/outputTemplate': uri,
    'openai/ui': {entrypoints: onSshHost ? [{type:'thread'}] : [{type:'thread'}, {type:'global'}]}}
}, async () => {
  try {
    if (onSshHost) return {content:text('Opened the current SSH host.'), _meta:{currentHost:os.hostname()}};
    const hosts = await monitor.hosts();
    return {content: text('Found '+hosts.length+' saved SSH aliases. Choose a host to start monitoring.'), _meta: {hosts}};
  } catch (error) { return failure(error); }
});
server.registerTool('ensure_collector', {
  title:'Start remote collection', description:'Install or start the archive timer when the dashboard opens on this host.',
  inputSchema:z.strictObject(targetSchema),
  annotations:{...annotations,readOnlyHint:false},
  _meta:{ui:{visibility:['app']},'openai/widgetAccessible':true}
}, async ({host}) => {
  try {
    const result = await monitor.ensure(onSshHost ? currentHostKey : host);
    return {structuredContent:result,content:text('Remote collection is active.')};
  } catch (error) { return failure(error); }
});

server.registerTool('sample_host', {
  title: 'Read host metrics', description: 'Read one Linux CPU, mounted filesystems, memory, swap and network sample.',
  inputSchema: z.strictObject(targetSchema), annotations,
  _meta: {ui: {visibility: ['app', 'model']}, 'openai/widgetAccessible': true}
}, async ({host}) => {
  try {
    const sample = await monitor.sample(onSshHost ? currentHostKey : host);
    return {structuredContent: sample, content: text(JSON.stringify(sample))};
  } catch (error) { return failure(error); }
});


server.registerTool('host_history', {
  title: 'Read remote history', description: 'Read archived metrics and missing intervals from the monitored Linux host.',
  inputSchema: z.strictObject({...targetSchema,hours:z.union([z.literal(1), z.literal(24), z.literal(168)])}),
  annotations, _meta: {ui:{visibility:['app','model']}, 'openai/widgetAccessible':true}
}, async ({host,hours}) => {
  try {
    const data = await monitor.history(onSshHost ? currentHostKey : host,hours);
    const missingMinutes = [...data.coverage].filter(flag => flag === '4').length;
    return {content:text(data.configured ? 'Returned '+data.points.length+' chart points with '+missingMinutes+' missing minutes.' : 'Remote archiving is not configured for this host.'),
      structuredContent:{latest:data.lastSuccess,configured:data.configured,missingMinutes:data.configured ? missingMinutes : null},
      _meta:{history:data}};
  } catch (error) { return failure(error); }
});

// Desktop discovers the URI at host scope and reads it on the thread's own MCP connection.
const dashboardHtml = asset('dashboard.html');
function readDashboard(requested) {
  return {contents:[{uri:requested.href, mimeType:RESOURCE_MIME_TYPE, text:dashboardHtml,
    _meta:{ui:{prefersBorder:false,csp:{connectDomains:[],resourceDomains:[]}},
      'openai/ui':{availableDisplayModes:['inline','fullscreen']}}}]};
}
registerAppResource(server, 'Remote Monitor', uri, {}, readDashboard);
const previousDashboards = new ResourceTemplate('ui://remote-monitor/dashboard-{revision}.html',{list:undefined});
server.registerResource('Previous dashboard links',previousDashboards,{mimeType:RESOURCE_MIME_TYPE},(requested,params) => {
  if (!/^[a-f0-9]{16}$/.test(params.revision)) throw Error('Unknown dashboard revision.');
  return readDashboard(requested);
});
server.connect(new StdioServerTransport()).catch(() => { process.exitCode = 1; });
