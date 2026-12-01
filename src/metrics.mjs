import {sampleSchema} from './sample-schema.mjs';

function invalid() { throw new Error('Invalid sample. Check that the target is Linux with a mounted /proc.'); }

function natural(value) {
  if (!/^\d+$/.test(value) || !Number.isSafeInteger(Number(value))) invalid();
  return Number(value);
}

function frame(lines) {
  const first = lines.shift()?.split(' ');
  if (first?.[0] !== 'time' || !/^\d+(\.\d+)?$/.test(first[1]) || !Number.isFinite(Number(first[1]))) invalid();
  const cpu = lines.shift()?.split(' ');
  if (cpu?.shift() !== 'cpu' || cpu.length !== 8) invalid();
  const net = new Map();
  while (lines[0]?.startsWith('net ')) {
    const [, name, rx, tx] = lines.shift().split(' ');
    if (!/^\d{1,20}$/.test(rx) || !/^\d{1,20}$/.test(tx)) invalid();
    net.set(name, [BigInt(rx), BigInt(tx)]);
  }
  return {time: Number(first[1]), cpu: cpu.map(natural), net};
}

function capacity(total, free) {
  if (free > total) invalid();
  return {used: (total - free) * 1024, total: total * 1024, percent: total ? 100 * (total-free)/total : null};
}

function capacities(lines) {
  const mem = new Map();
  while (/^(Mem|Swap)/.test(lines[0] ?? '')) {
    const [name, value] = lines.shift().split(': ');
    mem.set(name, natural(value));
  }
  const disk = lines.shift()?.split(' ');
  if (disk?.shift() !== 'disk') invalid();
  function diskSpace(fields) {
    if (fields.length !== 4 || !/^\d+%$/.test(fields[3])) invalid();
    const [size,used,available] = fields.slice(0,3).map(natural);
    return {used:used*1024,total:size*1024,available:available*1024,percent:natural(fields[3].slice(0,-1))};
  }
  const root = diskSpace(disk);
  const disks = [];
  const decode = field => field.replace(/\\([0-7]{3})/g,(_,octal)=>String.fromCharCode(parseInt(octal,8)));
  while (lines[0]?.startsWith('volume ')) {
    const [,mount,device,...stats] = lines.shift().split(' ');
    if (!mount?.startsWith('/') || !device) invalid();
    disks.push({mount:decode(mount),device:decode(device),...diskSpace(stats)});
  }
  if (lines.shift() !== 'end' || lines.length) invalid();
  for (const key of ['MemTotal', 'MemAvailable', 'SwapTotal', 'SwapFree']) if (!mem.has(key)) invalid();
  return {memory: capacity(mem.get('MemTotal'), mem.get('MemAvailable')),
    swap: capacity(mem.get('SwapTotal'), mem.get('SwapFree')), disk:root, disks};
}

export function parseSample(output) {
  if (output.trimStart().startsWith('{')) {
    try { return sampleSchema.parse(JSON.parse(output)); } catch { invalid(); }
  }
  const lines = output.trim().split(/\r?\n/);
  const before = frame(lines);
  if (lines.shift() !== 'next') invalid();
  const after = frame(lines);
  const gauges = capacities(lines);
  const delta = after.cpu.map((value, i) => value - before.cpu[i]);
  const ticks = delta.reduce((sum, n) => sum+n, 0);
  const cpu = ticks > 0 && delta.every(n => n >= 0) ? 100 * (ticks-delta[3]-delta[4])/ticks : null;
  const seconds = after.time - before.time;
  const network = {rx: null, tx: null};
  if (seconds > 0 && after.net.size === before.net.size) {
    let rx = 0n, tx = 0n, valid = true;
    for (const [iface, current] of after.net) {
      const previous = before.net.get(iface);
      if (!previous || current[0] < previous[0] || current[1] < previous[1]) { valid = false; break; }
      rx += current[0] - previous[0];
      tx += current[1] - previous[1];
    }
    if (valid) { network.rx = Number(rx)/seconds; network.tx = Number(tx)/seconds; }
  }
  return {at: Date.now(), cpu, ...gauges, network};
}
