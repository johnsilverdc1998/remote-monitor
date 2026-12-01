import {version} from '../plugins/remote-monitor/.codex-plugin/plugin.json';
import {missingIntervals, liveIntervals} from './gaps.mjs';
import {chartInspector} from './hover.mjs';
import { App } from '@modelcontextprotocol/ext-apps';

const $ = id => document.getElementById(id);
const app = new App({name:'Remote Monitor', version}, {availableDisplayModes:['inline','fullscreen']});
const time = ms => new Date(ms).toLocaleTimeString('en-GB', {hour12:false});
const format = new Intl.NumberFormat('en-GB', {maximumFractionDigits:1});
function bytes(n) {
  if (!Number.isFinite(n)) return '—';
  const units = ['B','KiB','MiB','GiB','TiB','PiB'];
  const i = n > 0 ? Math.min(units.length-1,Math.max(0,Math.floor(Math.log2(n)/10))) : 0;
  return format.format(n / 1024**i) + ' ' + units[i];
}
function status(label, state = '') { $('status').textContent = label; $('status').dataset.state = state; }
function notice(message) { $('notice').hidden = !message; $('notice').textContent = message; }
const baseSpecs = [
  {key:'cpu',title:'CPU',meaning:'Share of CPU time spent working, excluding idle and I/O wait.'},
  {key:'memory',title:'Memory',meaning:'Used RAM, calculated as total minus available memory.'},
  {key:'swap',title:'Swap',meaning:'Share of configured swap space in use.'},
  {key:'disk',title:'Disk (/)',mount:'/',meaning:'Share of usable filesystem space in use.'}
];
const diskId = d => JSON.stringify([d.mount,d.device]);
const volumeKey = spec => spec.mount && spec.mount !== '/' ? diskId(spec) : spec.key;
const cards = new Map();
function metricCard(spec) {
  const id = volumeKey(spec);
  if (cards.has(id)) return cards.get(id);
  const section = document.createElement('section');
  section.className = 'metric';
  if (id === spec.key) section.id = spec.key;
  if (spec.mount) section.dataset.mount = spec.mount;
  section.innerHTML = '<div class="heading"><h2></h2><div class="reading"><small></small><b>—</b></div></div><div class="trace"><canvas tabindex="0" role="img"></canvas></div>';
  section.querySelector('h2').textContent = spec.title;
  const canvas = section.querySelector('canvas');
  canvas.setAttribute('aria-label',spec.title+' usage over time. Use the arrow keys to inspect samples.');
  canvas.style.color = 'var(--'+spec.key+')';
  $('charts').insertBefore(section,$('network').closest('section'));
  cards.set(id,section);
  resize.observe(canvas);
  return section;
}

let history = [], timer, generation = 0, failures = 0, paused = false, stopped = false;
let lastSample, loadedHosts = false;
const host = $('host');
const range = $('range');
let historyStep = 0;
let historyEnd = null;
let currentHost = null;
let gaps = {};
const stamp = ms => Number(range.value) > 1 ? new Date(ms).toLocaleString('en-GB',
  {month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hour12:false}) : time(ms);
const inspector = chartInspector($('chart-tip'),$('chart-marker'),stamp);
let diskWindows = [];
function diskSpecs() {
  const extra = new Map();
  for (const p of history) for (const disk of p.disks ?? []) {
    if (disk.mount !== '/') extra.set(diskId(disk),disk);
  }
  for (const disk of diskWindows) extra.set(diskId(disk),disk);
  const specs = [...baseSpecs];
  for (const {mount,device,missing} of [...extra.values()].sort((a,b)=>a.mount.localeCompare(b.mount) || a.device.localeCompare(b.device))) {
    specs.push({key:'disk',mount,device,missing,title:'Disk ('+mount+')',meaning:baseSpecs[3].meaning});
  }
  return specs;
}
function gauge(point,spec) {
  if (spec.mount && spec.mount !== '/') return point?.disks?.find(d=>d.mount===spec.mount && d.device===spec.device);
  return point?.[spec.key];
}

function plotBounds() {
  if (historyEnd !== null) return [historyEnd - Number(range.value)*3_600_000, historyEnd];
  return history.length ? [history[0].at, history.at(-1).at] : [];
}

function plot(canvas, series, maximum, bounds, metricKey, missing, absent) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  if (!width || !height) return;
  const ratio = Math.min(devicePixelRatio || 1, 3);
  const w = Math.round(width*ratio), h = Math.round(height*ratio);
  if (canvas.width !== w) canvas.width = w;
  if (canvas.height !== h) canvas.height = h;
  const ctx = canvas.getContext('2d');
  ctx.setTransform(w/width,0,0,h/height,0,0);
  ctx.clearRect(0,0,width,height);
  ctx.setLineDash([]);
  ctx.lineWidth = 1;
  ctx.strokeStyle = getComputedStyle(canvas).borderTopColor;
  const pad = 5;
  for (const level of [0,0.5,1]) {
    const y = pad + (height-2*pad)*level;
    ctx.beginPath(); ctx.moveTo(0,y); ctx.lineTo(width,y); ctx.stroke();
  }
  const [first,last] = bounds;
  const intervals = historyEnd !== null ? (missing ?? gaps[metricKey] ?? gaps.all ?? []) : liveIntervals(history,last,metricKey,absent);
  const coord = at => 2 + (width-4) * (last === first ? 1 : (at-first)/(last-first));
  ctx.save();
  ctx.fillStyle = 'rgba(216, 216, 216, 0.10)';
  ctx.strokeStyle = 'rgba(216, 216, 216, 0.55)';
  ctx.setLineDash([3,3]);
  for (const [start,end] of intervals) {
    const left = Math.min(width-3, Math.max(2,coord(start)));
    const span = Math.max(1, Math.min(width-2,coord(end))-left);
    ctx.fillRect(left,pad,span,height-2*pad);
    ctx.strokeRect(left,pad,span,height-2*pad);
    if (span >= 46 && height >= 30) {
      ctx.save(); ctx.fillStyle = '#b5b5b5'; ctx.font = '11px sans-serif';
      ctx.fillText('Missing',left+5,pad+14); ctx.restore();
    }
  }
  ctx.restore();
  const traces = [];
  const maxGap = historyStep ? 2*historyStep+30_000 : 25_000;
  for (const line of series) {
    const {value,color,dashed} = line;
    const points = [];
    traces.push({series:line,points});
    ctx.strokeStyle = ctx.fillStyle = color;
    ctx.lineWidth = 1.5;
    ctx.lineCap = 'butt';
    ctx.lineJoin = 'miter';
    ctx.setLineDash(dashed ? [5,4] : []);
    ctx.beginPath();
    let previousAt, gapIndex = 0;
    for (const point of history) {
      const n = value(point);
      if (!Number.isFinite(n)) { previousAt = undefined; continue; }
      const x = coord(point.at);
      const y = height-pad - (height-2*pad)*Math.min(1,Math.max(0,n/maximum));
      while (gapIndex < intervals.length && intervals[gapIndex][1] <= previousAt) gapIndex++;
      const crossedGap = gapIndex < intervals.length && intervals[gapIndex][0] < point.at;
      const linked = previousAt !== undefined && point.at-previousAt < maxGap && !crossedGap;
      points.push({x,y,point,linked});
      if (!linked) {
        ctx.moveTo(x,y);
        ctx.fillRect(x-1,y-1,2,2);
      } else {
        ctx.lineTo(x,y);
      }
      previousAt = point.at;
    }
    ctx.stroke();
  }
  inspector.bind(canvas,traces,intervals,x => first + (last-first)*(x-2)/Math.max(1,width-4));
}

function render() {
  const point = lastSample;
  const bounds = plotBounds();
  inspector.hide();
  const specs = diskSpecs();
  const active = new Set(specs.map(volumeKey));
  for (const [id,card] of cards) if (!active.has(id)) {
    resize.unobserve(card.querySelector('canvas'));
    card.remove(); cards.delete(id);
  }
  $('charts').style.setProperty('--rows',Math.ceil(specs.length/2));
  $('charts').style.setProperty('--cards',specs.length);
  for (const spec of specs) {
    const {key,title,meaning,mount} = spec;
    const card = metricCard(spec);
    const info = gauge(point,spec);
    const value = p => key === 'cpu' ? p.cpu : gauge(p,spec)?.percent;
    const n = point && value(point);
    card.querySelector('b').textContent = Number.isFinite(n) ? format.format(n)+'%' : '—';
    const detail = info && key !== 'cpu' ? key === 'swap' && !info.total ? 'Swap not configured' :
      bytes(info.used)+' / '+bytes(info.total) : '';
    card.querySelector('small').textContent = detail;
    const describe = p => {
      const cap = gauge(p,spec);
      return format.format(value(p))+'%'+(key==='cpu' ? '' : ' · '+bytes(cap.used)+' / '+bytes(cap.total));
    };
    const device = spec.device ?? (mount==='/' && point?.disks?.find(d=>d.mount==='/')?.device);
    const explanation = device ? device+' · '+meaning : meaning;
    card.querySelector('h2').title = explanation;
    const canvas = card.querySelector('canvas');
    plot(canvas,[{value,color:getComputedStyle(canvas).color,label:title,meaning:explanation,format:describe}],
      100,bounds,key,spec.missing,mount ? p=>!gauge(p,spec) : undefined);
  }
  let maxRate = 1;
  const series = ['rx','tx'].map((dir,i) => {
    const value = p => p.network?.[dir];
    for (const p of history) maxRate = Math.max(maxRate,value(p) || 0);
    const current = point && value(point);
    const [number,unit] = bytes(current).split(' ');
    $(dir).textContent = number;
    $(dir+'-unit').textContent = unit ? unit+'/s' : '';
    const legend = $(dir).closest('.rate');
    return {value,color:getComputedStyle(legend).color,dashed:i === 1,
      label:i ? 'Tx · Transmit' : 'Rx · Receive', format:p=>bytes(value(p))+'/s',
      meaning:(i ? 'Outgoing' : 'Incoming')+' bytes per second across non-loopback interfaces.'};
  });
  // Round up in the same binary unit shown on the y-axis.
  const unitSize = 1024**Math.floor(Math.log2(maxRate)/10);
  const unitPeak = maxRate/unitSize;
  const magnitude = 10**Math.floor(Math.log10(unitPeak));
  const step = [1,1.25,1.5,2,2.5,3,4,5,6,8,10].find(n => n*magnitude >= unitPeak) ?? 10;
  const ceiling = Math.min(1024,step*magnitude)*unitSize;
  plot($('network'),series,ceiling,bounds,'network');
  $('top-tick').textContent = point ? bytes(ceiling)+'/s' : '—';
  $('mid-tick').textContent = point ? bytes(ceiling/2)+'/s' : '';
  const [first,last] = bounds;
  const axisStamp = ms => range.value === '1' ? new Date(ms).toLocaleTimeString('en-GB',
    {hour:'2-digit',minute:'2-digit',hour12:false}) : stamp(ms);
  $('start').textContent = first === undefined ? '—' : axisStamp(first);
  $('middle').textContent = first < last ? axisStamp((first+last)/2) : '';
  $('end').textContent = last === undefined ? '—' : axisStamp(last);
  $('updated').textContent = point ? 'Last sample '+stamp(point.at) : 'Waiting for the first sample';
}
function push(point) {
  if (!history.length || point.at > history.at(-1).at) history.push(point);
  if (history.length > 60) history.shift();
}
function invalidate() { clearTimeout(timer); generation++; }
function active() { return host.value && !paused && !stopped && !document.hidden; }
function showHistory(data) {
  historyEnd = data.end;
  history = data.points; historyStep = data.step; lastSample = data.lastSuccess;
  gaps = missingIntervals(data.coverage, historyEnd);
  diskWindows = data.diskWindows ?? [];
  if (!data.configured) { status('Not configured'); notice('Remote archiving is not configured for this host.'); return; }
  const full = [...data.coverage].filter(flag => flag === '4').length;
  const partial = [...data.coverage].filter(flag => '123'.includes(flag)).length;
  status(history.length ? 'Remote history' : 'No history', history.length ? 'live' : '');
  const details = [full && ('All metrics: '+full+' min'),partial && ('Some metrics: '+partial+' min')].filter(Boolean);
  notice(details.length ? 'Dashed areas mark missing data · '+details.join(', ') : '');
}
let collectorSetup;
function startCollector() {
  if (collectorSetup) return collectorSetup.promise;
  const setup = {};
  collectorSetup = setup;
  $('collector-message').textContent = 'Checking remote collection…';
  $('collector-notice').hidden = false;
  $('collector-retry').hidden = true;
  setup.promise = (async () => {
    try {
      const reply = await app.callServerTool({name:'ensure_collector',arguments:currentHost ? {} : {host:host.value}});
      if (reply.isError) throw Error(reply.content?.[0]?.text || 'Could not start remote collection.');
      if (collectorSetup === setup) $('collector-notice').hidden = true;
    } catch (error) {
      if (collectorSetup !== setup) return;
      $('collector-message').textContent = error.message || 'Could not start remote collection.';
      $('collector-retry').hidden = false;
    }
  })();
  return setup.promise;
}
function resetCollector() {
  collectorSetup = null;
  $('collector-notice').hidden = true;
}
$('collector-retry').onclick = async () => {
  resetCollector();
  invalidate();
  const token = generation;
  await startCollector();
  if (generation === token && active()) poll(token);
};
async function poll(myGeneration) {
  if (!active() || generation !== myGeneration) return;
  await startCollector();
  if (!active() || generation !== myGeneration) return;
  const started = Date.now();
  status('Sampling');
  try {
    if (range.value !== '0') {
      const args = {hours:Number(range.value)};
      if (!currentHost) args.host = host.value;
      const result = await app.callServerTool({name:'host_history',arguments:args});
      if (myGeneration !== generation) return;
      if (result.isError) throw new Error(result.content?.[0]?.text || 'History query failed.');
      showHistory(result._meta.history); render(); failures = 0;
      if (active()) timer = setTimeout(() => poll(myGeneration), 60_000);
      return;
    }
    const result = await app.callServerTool({name:'sample_host',arguments:currentHost ? {} : {host:host.value}});
    if (myGeneration !== generation) return;
    if (result.isError) throw new Error(result.content?.[0]?.text || 'Probe failed.');
    const sample = result.structuredContent;
    if (!sample?.network || !sample.memory || !sample.swap || !sample.disk || !Number.isFinite(sample.at)) throw new Error('Incomplete sample.');
    push(sample); lastSample = sample; failures = 0; notice(''); status('Live','live');
  } catch (error) {
    if (myGeneration !== generation) return;
    failures++; if (range.value === '0') push({at:Date.now()});
    status('Connection error','error'); notice(error.message+' Retrying in '+retrySeconds()+' s.');
  }
  render();
  const delay = failures ? retrySeconds()*1000 : Math.max(1000,10_000 - (Date.now()-started));
  if (active()) timer = setTimeout(() => poll(myGeneration), delay);
}
function retrySeconds() { return Math.min(60,10*2**Math.min(3,failures-1)); }
function changeHost() {
  invalidate(); history = []; historyStep = 0; historyEnd = null; gaps = {}; diskWindows = [];
  $('interval').textContent = range.value === '0' ? 'Live sample every 10 s' : 'Archived every minute';
  $('charts').hidden = !host.value;
  $('title').textContent = host.value ? 'Remote Monitor · '+(currentHost ?? host.value) : 'Remote Monitor';
  lastSample = null; failures = 0; paused = false; render();
  $('pause').disabled = !host.value; $('pause').textContent = 'Pause';
  if (host.value) { notice(range.value === '0' ? 'Reading the first sample…' : 'Reading remote history…'); poll(generation); }
  else { status('Select a host'); notice(''); }
}
host.onchange = () => { resetCollector(); changeHost(); };
range.onchange = changeHost;
$('pause').onclick = () => {
  invalidate(); paused = !paused; $('pause').textContent = paused ? 'Resume' : 'Pause';
  if (paused) { status('Paused'); notice('Refresh paused.'); } else poll(generation);
};
document.addEventListener('visibilitychange', () => {
  invalidate(); if (active()) poll(generation);
});
app.onteardown = async () => { stopped = true; invalidate(); return {}; };
function setHosts(result) {
  if (result.isError) { status('Read failed','error'); notice(result.content?.[0]?.text || 'Could not read the host list.'); return; }
  const name = result._meta?.currentHost;
  if (typeof name === 'string' && name) {
    if (currentHost === name) return;
    resetCollector();
    currentHost = name;
    loadedHosts = true;
    host.replaceChildren(new Option(name,'current',true,true));
    host.closest('label').hidden = true;
    $('reload').hidden = true;
    changeHost();
    return;
  }
  const aliases = result._meta?.hosts;
  if (!Array.isArray(aliases)) return;
  const old = host.value;
  host.replaceChildren(new Option('Select an SSH alias',''),...aliases.map(alias => new Option(alias,alias)));
  loadedHosts = true; host.disabled = !aliases.length;
  if (old && aliases.includes(old)) {host.value = old; return;}
  resetCollector(); changeHost();
  if (!aliases.length) {status('No hosts'); notice('Add a named Host to ~/.ssh/config and refresh the list.');}
}
async function reload() {
  $('reload').disabled = true;
  try { setHosts(await app.callServerTool({name:'open_monitor',arguments:{}})); }
  catch { notice('Could not load hosts. Check the plugin connection and refresh.'); status('Read failed','error'); }
  finally { $('reload').disabled = false; }
}
$('reload').onclick = reload;
app.ontoolresult = setHosts;
const settings = $('settings-panel');
const toggle = $('settings-toggle');
function showSettings(open) {
  settings.hidden = !open;
  toggle.setAttribute('aria-expanded',String(open));
}
toggle.onclick = () => showSettings(settings.hidden);
document.addEventListener('keydown', event => {
  if (event.key === 'Escape' && !settings.hidden) {
    showSettings(false);
    toggle.focus();
  }
});
function context() {
  const full = app.getHostContext() || {};
  const height = full.containerDimensions?.height ?? full.containerDimensions?.maxHeight;
  const style = document.documentElement.style;
  if (height > 0) style.setProperty('--panel-height',height+'px');
  else style.removeProperty('--panel-height');
  $('expand').hidden = !full.availableDisplayModes?.includes('fullscreen') || full.displayMode === 'fullscreen';
}
app.onhostcontextchanged = context;
$('expand').onclick = () => app.requestDisplayMode({mode:'fullscreen'}).catch(() => notice('Fullscreen is unavailable in this client.'));
const resize = new ResizeObserver(render);
for (const canvas of document.querySelectorAll('canvas')) resize.observe(canvas);
render();
app.connect(undefined,{timeout:10_000}).then(() => {
  context(); $('reload').disabled = false;
  if (!loadedHosts) reload();
}).catch(() => {status('Disconnected','error'); notice('Open Remote Monitor from ChatGPT Desktop.');});
