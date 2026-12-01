import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {once} from 'node:events';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {promisify} from 'node:util';
import {WebSocketServer} from 'ws';

test('installer registers the panel through the running SSH account socket', async t => {
  const dir = await mkdtemp(path.join(os.tmpdir(),'panel-install-'));
  const sock = path.join(dir,'control.sock');
  const catalog = path.join(dir,'space in path','marketplace.json');
  const http = createServer();
  const backend = new WebSocketServer({server:http});
  http.listen(sock);
  await once(http,'listening');
  t.after(async () => {
    backend.close();
    await new Promise(resolve=>http.close(resolve));
    await rm(dir,{recursive:true,force:true});
  });
  const methods = [];
  let decline = false;
  backend.on('connection', client => client.on('message', data => {
    const msg = JSON.parse(data);
    methods.push(msg.method);
    if (msg.method === 'initialized') return;
    if (msg.method === 'plugin/install') {
      assert.deepEqual(msg.params,{pluginName:'remote-monitor',marketplacePath:catalog});
      if (decline) return client.close();
    }
    client.send(JSON.stringify({method:'unrelated/notification'}));
    client.send(JSON.stringify({id:msg.id,result:{}}));
  }));
  const run = () => promisify(execFile)(process.execPath,['plugins/remote-monitor/refresh-panel.cjs',sock,catalog],{timeout:5000});
  await run();
  assert.deepEqual(methods,['initialize','initialized','plugin/install','config/mcpServer/reload']);
  decline = true;
  await assert.rejects(run(),{code:1});
});
