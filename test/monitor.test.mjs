import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, mkdir, writeFile, rm} from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {discover} from '../src/hosts.mjs';
import {createMonitor} from '../src/collector.mjs';
import {parseSample} from '../src/metrics.mjs';

async function directory(t) {
  const dir = await mkdtemp(path.join(os.tmpdir(),'ssh-monitor-'));
  t.after(() => rm(dir,{recursive:true,force:true}));
  return dir;
}
const frame = `time 10.00
cpu 100 0 60 500 20 1 0 0
net eth0 1000 2000
next
time 11.25
cpu 120 0 80 550 30 1 0 0
net eth0 2250 2250
MemTotal: 4096
MemAvailable: 1024
SwapTotal: 0
SwapFree: 0
disk 1000 100 850 11%
end`;
test('interval CPU, elapsed-time network rates and capacity units', () => {
  const result = parseSample(frame);
  assert.equal(result.cpu,40);
  assert.deepEqual(result.network,{rx:1000,tx:200});
  assert.deepEqual(result.memory,{used:3145728,total:4194304,percent:75});
  assert.equal(result.disk.percent,11);
  assert.equal(result.swap.percent,null);
  const longUptime = frame.replace('eth0 1000', 'eth0 99999999999999000').replace('eth0 2250', 'eth0 100000000000000250');
  assert.deepEqual(parseSample(longUptime).network,{rx:1000,tx:200});
  assert.deepEqual(parseSample(frame.replace('eth0 2250','eth1 2250')).network,{rx:null,tx:null});
  assert.deepEqual(parseSample(frame.replace('eth0 2250','eth0 1')).network,{rx:null,tx:null});
  assert.equal(parseSample(frame.replace('cpu 120','cpu 90')).cpu,null);
  assert.throws(() => parseSample(frame.replace('4096','invalid')));
  assert.throws(() => parseSample(frame.replace('end','')));
});
test('shell fallback preserves mount names and rejects malformed disk capacity', () => {
  const row = String.raw`volume /data\040volume /dev/vdb1 200 80 110 43%`;
  const disk = parseSample(frame.replace('end',row+'\nend')).disks[0];
  assert.deepEqual(disk,{mount:'/data volume',device:'/dev/vdb1',total:204800,used:81920,available:112640,percent:43});
  assert.throws(()=>parseSample(frame.replace('end',row.replace('43%','invalid')+'\nend')));
});
test('concrete aliases, nested includes, cycles, missing files and conditional includes',async t => {
  const dir = await directory(t);
  await mkdir(path.join(dir,'hosts.d'));
  const config = path.join(dir,'config');
  await writeFile(config,'Include "hosts.d/*.conf"\nHost = foo bar *.test !no -o # secret\nInclude hidden\nHost bad#suffix\nHost excluded !excl*\nHost quoted\\ word\n');
  await writeFile(path.join(dir,'hosts.d','box.conf'),'Include config\nHost "box"\n');
  await writeFile(path.join(dir,'hidden'),'Host conditional\n');
  assert.deepEqual(await discover(config,dir),['bar','box','foo']);
  assert.deepEqual(await discover(path.join(dir,'missing'),dir),[]);
});
test('allowlist, joined requests, concurrency cap, short cache and config removal',async t => {
  const configFile = path.join(await directory(t),'config');
  await writeFile(configFile,'Host a b c d');
  const releases = [];
  const monitor = createMonitor({configFile,collect:()=>new Promise(resolve => releases.push(resolve))});
  for (const h of ['example.com','-V','a b']) await assert.rejects(monitor.sample(h),/saved/);
  const tasks = ['a','a','b','c'].map(h => monitor.sample(h));
  while (releases.length < 3) await new Promise(resolve => setTimeout(resolve,5));
  await assert.rejects(monitor.sample('d'),/Three/);
  for (const release of releases) release(42);
  assert.deepEqual(await Promise.all(tasks),[42,42,42,42]);
  assert.equal(await monitor.sample('a'),42);
  assert.equal(releases.length,3);
  await writeFile(configFile,'Host b');
  await assert.rejects(monitor.sample('a'),/saved/);
});
test('failed connections are throttled too',async t => {
  const configFile = path.join(await directory(t),'config');
  await writeFile(configFile,'Host a');
  let calls = 0;
  const monitor = createMonitor({configFile,collect:async()=>{calls++; throw Error('offline');}});
  await assert.rejects(monitor.sample('a'),/offline/);
  await assert.rejects(monitor.sample('a'),/offline/);
  assert.equal(calls,1);
});

test('concurrent collector setup is shared and a reopened panel rechecks immediately', async () => {
  let calls = 0;
  let release;
  const monitor = createMonitor({listHosts:async()=>['selected'],ensureCollector:async()=>{
    calls++;
    if (calls===1) await new Promise(resolve=>{release=resolve;});
    return {state:'running'};
  }});
  const first = monitor.ensure('selected'), second = monitor.ensure('selected');
  await new Promise(resolve=>setImmediate(resolve));
  assert.equal(calls,1);
  release();
  await Promise.all([first,second]);
  await monitor.ensure('selected');
  assert.equal(calls,2);
});
