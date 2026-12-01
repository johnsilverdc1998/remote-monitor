import {once, on} from 'node:events';
import {connect} from 'node:net';
import WebSocket from 'ws';

// Run once during installation. Desktop's SSH backend uses this account's
// Unix socket to update plugin registrations in already loaded conversations.
async function refresh(socketPath, marketplacePath) {
  const signal = AbortSignal.timeout(60_000);
  const socket = new WebSocket('ws://localhost/', {
    createConnection: () => connect({path:socketPath}),
    handshakeTimeout:4_000, perMessageDeflate:false, maxPayload:8*1024*1024
  });
  try {
    await once(socket,'open',{signal});
    const messages = on(socket,'message',{signal,close:['close']});
    async function request(id, method, params) {
      socket.send(JSON.stringify({id,method,params}));
      while (true) {
        const {done,value} = await messages.next();
        if (done) throw Error('The remote app server disconnected.');
        const packet = JSON.parse(value[0].toString());
        if (packet.id !== id || packet.method) continue;
        if (packet.error || !('result' in packet)) throw Error('The remote app server declined '+method+'.');
        return;
      }
    }
    try {
      await request(1,'initialize',{clientInfo:{name:'remote-monitor-setup',version:'1.0.0'},
        capabilities:{experimentalApi:true}});
      socket.send(JSON.stringify({method:'initialized',params:{}}));
      await request(2,'plugin/install',{pluginName:'remote-monitor',marketplacePath});
      await request(3,'config/mcpServer/reload');
    } finally {
      await messages.return();
    }
  } finally {
    socket.terminate();
  }
}

refresh(process.argv[2],process.argv[3]).catch(() => { process.exitCode = 1; });
