import test from 'node:test';
import assert from 'node:assert/strict';
import {access,readFile} from 'node:fs/promises';
import path from 'node:path';
import {chromium} from 'playwright-core';

test('interactive panel renders, handles late results, retries, pauses and fits narrow tabs',async t => {
  const executable = process.env.CHROME_BIN || await findChrome();
  const browser = await chromium.launch({executablePath:executable,headless:true});
  t.after(()=>browser.close());
  const page = await browser.newPage({viewport:{width:390,height:820},deviceScaleFactor:2});
  const errors = [];
  page.on('pageerror',err=>errors.push(err.message));
  await page.route('https://host.test/',route=>route.fulfill({contentType:'text/html',
    body:'<meta charset="utf-8"><style>*{margin:0}iframe{width:100vw;height:100vh;border:0;display:block}</style><iframe title="monitor"></iframe>'}));
  await page.goto('https://host.test/');
  await page.clock.install({time:new Date('2026-04-14T09:00:00Z')});
  const html = await readFile('plugins/remote-monitor/dashboard.html','utf8');
  await page.evaluate(html=>{
    const frame = document.querySelector('iframe');
    window.calls = [];
    window.historyCalls = [];
    window.count = 0;
    window.collectorCalls = [];
    window.failNext = false;
    const aliases = ['dev-eu-01','build-02'];
    const list = {content:[],_meta:{hosts:aliases}};
    window.openSshConversation = () => {
      list._meta = {currentHost:'ssh-project-host'};
      window.calls = [];
      window.historyCalls = [];
      frame.srcdoc = html;
    };
    const post = message=>frame.contentWindow.postMessage({jsonrpc:'2.0',...message},'*');
    window.switchTheme = (theme, variables) => post({method:'ui/notifications/host-context-changed',params:{theme,styles:{variables}}});
    window.addEventListener('message',({source,data})=>{
      if (source !== frame.contentWindow || data.jsonrpc !== '2.0') return;
      const reply = result => post({id:data.id,result});
      if (data.method === 'ui/initialize') return reply({protocolVersion:data.params.protocolVersion,
        hostInfo:{name:'test-host',version:'1'},hostCapabilities:{serverTools:{}},
        hostContext:{theme:'light',displayMode:'inline',availableDisplayModes:['inline','fullscreen']}});
      if (data.method === 'ui/notifications/initialized') {
        post({method:'ui/notifications/tool-input',params:{arguments:{}}});
        post({method:'ui/notifications/tool-result',params:list});
      }
      if (data.method === 'ui/request-display-mode') {
        reply({mode:'fullscreen'});
        post({method:'ui/notifications/host-context-changed',params:{displayMode:'fullscreen'}});
      }
      if (data.method !== 'tools/call') return;
      if (data.params.name === 'open_monitor') return reply(list);
      const host = data.params.arguments.host;
      if (data.params.name === 'ensure_collector') {
        window.collectorCalls.push(data.params.arguments);
        if (window.failSetup) {
          window.failSetup = false;
          return reply({isError:true,content:[{type:'text',text:'Offline collection needs a persistent user manager.'}]});
        }
        if (window.holdSetup) {
          window.holdSetup = false;
          window.finishSetup = () => reply({structuredContent:{state:'installed',scope:'user'}});
          return;
        }
        return reply({structuredContent:{state:'running',scope:'system'}});
      }
      if (data.params.name === 'host_history') {
        window.historyCalls.push([host,data.params.arguments.hours]);
        const cap = (total,percent)=>({total,used:Math.round(total*percent/100),percent});
        const slots = data.params.arguments.hours * 60;
        const end = Math.floor(Date.now()/60_000)*60_000;
        const points = Array.from({length:60},(_,i) => {
          const wave = Math.sin(i*0.23)*0.6 + Math.cos(i*1.14)*0.4;
          const burst = i>26 && i<38 ? Math.sin((i-26)*Math.PI/12) : 0;
          return {at:end-slots*60_000+i*slots/60*60_000, cpu:i === 59 ? 77 : 38+18*wave+32*burst,
            memory:cap(16*2**30,53+4*wave+9*burst),disk:cap(256*2**30,46+i/22),
            swap:cap(4*2**30,8+2*wave),network:{rx:(8+4*wave+12*burst)*2**20,tx:(4+2.4*Math.cos(i*0.33)+6*burst)*2**20}};
        });
        const dataDisk = {mount:'/data',device:'/dev/vdb1'};
        for (const [i,point] of points.entries()) {
          if (i >= 8) point.disks = [{mount:'/',device:'/dev/vda1',...point.disk},
            {...dataDisk,...cap(512*2**30,62)}];
        }
        const diskWindows = [{...dataDisk,missing:[[points[0].at,points[8].at]]}];
        const sample = points.at(-1);
        const flags = Array(slots).fill('0');
        if (slots === 1440) {
          flags.fill('4',360,540);
          flags.fill('1',840,960);
        }
        const observed = points.filter(point => {
          const flag = flags[Math.floor((point.at-end)/60_000)+slots];
          if (flag === '1') point.cpu = null;
          return flag !== '4';
        });
        return reply({content:[],_meta:{history:{configured:true,end,lastSuccess:sample,diskWindows,
          points:observed,coverage:flags.join(''),step:Math.max(60_000,slots*60_000/120)}}});
      }
      window.calls.push(host);
      if (window.failNext) {window.failNext = false; return reply({isError:true,content:[{type:'text',text:'SSH connection or probe timed out.'}]});}
      const n = ++window.count;
      const wave = Math.sin(n*2.3)*0.55 + Math.cos(n*0.71)*0.45;
      const cap = (total,percent)=>({total,used:Math.round(total*percent/100),percent});
      const sample = {at:Date.now(),cpu:host === 'build-02' ? 88 : 26 + 12*wave,
        memory:cap(16*2**30,54+4*wave),disk:cap(256*2**30,37+n*0.08),
        swap:cap(4*2**30,5+0.6*wave),network:{rx:(15+8*wave)*2**20,tx:(6+4*Math.sin(n))*2**20}};
      const finish = () => reply({structuredContent:sample,content:[]});
      if (window.hold) {window.hold=false; window.release=finish;} else finish();
    });
    frame.srcdoc = html;
  },html);
  const frame = page.frameLocator('iframe');
  const host = frame.locator('#host');
  await host.locator('option[value="dev-eu-01"]').waitFor({state:'attached'});
  assert.deepEqual(await page.evaluate(()=>window.calls),[]);
  const toggle = frame.getByRole('button',{name:'Settings',exact:true});
  assert.deepEqual(await frame.locator('header > *').allTextContents(),['Remote Monitor','Settings']);
  assert.ok(await frame.locator('#settings-panel').isHidden());
  assert.ok(await frame.locator('#charts').isHidden());
  await toggle.click();
  const range = frame.locator('#range');
  assert.equal(await range.inputValue(),'1');
  assert.deepEqual(await page.evaluate(()=>window.collectorCalls),[]);
  await page.evaluate(()=>{window.holdSetup=true;});
  await host.selectOption('dev-eu-01');
  await frame.getByText('Checking remote collection…',{exact:true}).waitFor();
  await page.waitForFunction(()=>typeof window.finishSetup==='function');
  assert.deepEqual(await page.evaluate(()=>window.historyCalls),[]);
  await page.evaluate(()=>window.finishSetup());
  await frame.getByText('Remote history',{exact:true}).waitFor();
  assert.deepEqual(await page.evaluate(()=>window.historyCalls),[['dev-eu-01',1]]);
  assert.deepEqual(await page.evaluate(()=>window.calls),[]);
  assert.equal(await frame.locator('#start').textContent(),new Date('2026-04-14T08:00:00Z').toLocaleTimeString('en-GB',{hour:'2-digit',minute:'2-digit',hour12:false}));
  await range.press('Escape');
  assert.ok(await frame.locator('#settings-panel').isHidden());
  assert.equal(await toggle.getAttribute('aria-expanded'),'false');
  assert.ok(await toggle.evaluate(el=>el===document.activeElement));
  await frame.locator('#title').click();
  assert.equal(await frame.locator('#title').textContent(),'Remote Monitor · dev-eu-01');
  for (const theme of ['light','dark']) {
    await page.evaluate(theme=>window.switchTheme(theme,{'--color-background-primary':'#ffffff'}),theme);
    for (const [width,height] of [[320,740],[390,844],[700,650],[840,660],[1440,900]]) {
      await page.setViewportSize({width,height});
      await page.waitForFunction(()=>{
        const doc = document.querySelector('iframe').contentDocument;
        return [...doc.querySelectorAll('canvas')].every(c=>
          c.width===Math.round(c.clientWidth*devicePixelRatio) && c.height===Math.round(c.clientHeight*devicePixelRatio));
      });
      const layout = await frame.locator('main').evaluate(main=>{
        const metrics = [...main.querySelectorAll('.metric')].map(el=>el.getBoundingClientRect());
        const charts = main.querySelector('#charts').getBoundingClientRect();
        const canvas = main.querySelector('#network');
        const ctx = canvas.getContext('2d');
        return {
          fits:document.documentElement.scrollWidth===innerWidth && main.scrollHeight<=main.clientHeight+1,
          controls: [...main.querySelectorAll('button,select')].filter(el=>el.getClientRects().length).map(el=>el.id),
          columns:metrics.filter(r=>r.top===metrics[0].top).length,
          edge: [charts.left,innerWidth-charts.right,innerHeight-charts.bottom],
          square:[canvas,...main.querySelectorAll('.trace,.metric,.network')].every(el=>getComputedStyle(el).borderRadius==='0px'),
          background:getComputedStyle(document.body).backgroundColor,
          color:getComputedStyle(main.querySelector('.rate')).color,
          corners:[ctx.lineJoin,ctx.lineCap],
          painted:[...ctx.getImageData(0,0,canvas.width,canvas.height).data].some((v,i)=>i%4===3&&v===255)
        };
      });
      assert.ok(layout.fits,'overflow at '+width+'px');
      assert.deepEqual(layout.controls,['settings-toggle']);
      assert.equal(layout.columns,width<=560 ? 1 : 2);
      assert.ok(layout.edge.every(n=>n>=0&&n<=15),'charts should reach the panel edges');
      assert.ok(layout.square && layout.painted);
      assert.deepEqual(layout.corners,['miter','butt']);
      assert.equal(layout.background,'rgb(0, 0, 0)');
      assert.equal(layout.color,'rgb(168, 255, 96)');
      if (theme==='dark' && process.env.MONITOR_PREVIEW && (width===840 || width===320)) {
        const filename = width===840 ? process.env.MONITOR_PREVIEW : process.env.MONITOR_PREVIEW.replace(/\.png$/, '-narrow.png');
        await frame.locator('main').screenshot({path:filename,scale:'css'});
      }
    }
  }
  const diskChart = frame.locator('[data-mount="/data"] canvas');
  const tooltip = frame.getByRole('tooltip');
  const diskBox = await diskChart.boundingBox();
  const move = (box,x,y) => page.mouse.move(box.x+x,box.y+y);
  const diskY = diskBox.height-5-(diskBox.height-10)*0.62;
  await move(diskBox,diskBox.width*0.5,diskY+4);
  await tooltip.waitFor();
  assert.match(await tooltip.textContent(),/Disk \(\/data\).*62%.*GiB.*\/dev\/vdb1/s);
  assert.ok(await frame.locator('#chart-marker').isVisible());
  await move(diskBox,diskBox.width*0.5,diskBox.height-1);
  await tooltip.waitFor({state:'hidden'});
  await move(diskBox,diskBox.width*0.07,diskBox.height/2);
  await tooltip.getByText('Missing data').waitFor();
  assert.ok(await frame.locator('#chart-marker').isHidden());
  const net = frame.locator('#network');
  const netBox = await net.boundingBox();
  assert.ok(netBox.y > diskBox.y+diskBox.height);
  const ceiling = parseFloat(await frame.locator('#top-tick').textContent());
  for (const [rate,label] of [[9.6,'Rx · Receive'],[6.4,'Tx · Transmit']]) {
    await move(netBox,2,netBox.height-5-(netBox.height-10)*rate/ceiling);
    await tooltip.getByText(label,{exact:true}).waitFor();
    assert.match(await tooltip.textContent(),/MiB\/s.+bytes per second/s);
    const box = await tooltip.boundingBox();
    assert.ok(box.x>=0 && box.y>=0 && box.x+box.width<=1440 && box.y+box.height<=900);
  }
  await net.focus();
  await net.press('ArrowLeft');
  await tooltip.getByText('Rx · Receive',{exact:true}).waitFor();
  await net.press('ArrowDown');
  await tooltip.getByText('Tx · Transmit',{exact:true}).waitFor();
  await net.press('Escape');
  await tooltip.waitFor({state:'hidden'});
  await toggle.click();
  await host.selectOption('');
  await range.selectOption('0');
  await page.evaluate(()=>{window.hold=true;});
  await host.selectOption('dev-eu-01');
  await page.waitForFunction(()=>typeof window.release==='function');
  await host.selectOption('build-02');
  await frame.getByText('88%',{exact:true}).waitFor();
  await page.evaluate(()=>window.release());
  assert.equal(await frame.locator('#cpu b').textContent(),'88%');
  await page.evaluate(()=>{window.failNext=true;});
  await host.selectOption('dev-eu-01');
  await frame.getByText('Connection error',{exact:true}).waitFor();
  await page.clock.fastForward(10_050);
  await frame.locator('#status').filter({hasText:/^Live$/}).waitFor();
  for (let i=0;i<17;i++) {
    const before = await page.evaluate(()=>window.calls.length);
    await page.clock.fastForward(10_100);
    await page.waitForFunction(n=>window.calls.length>n,before);
    await frame.locator('#status').filter({hasText:/^Live$/}).waitFor();
  }
  assert.equal(await frame.locator('canvas').count(),5);
  for (const width of [320,390,840]) {
    await page.setViewportSize({width,height:820});
    assert.ok(await frame.locator('body').evaluate(el=>el.scrollWidth<=window.innerWidth));
  }
  await frame.getByRole('button',{name:'Fullscreen'}).click();
  await frame.locator('#expand').waitFor({state:'hidden'});
  await frame.getByRole('button',{name:'Pause'}).click();
  const before = await page.evaluate(()=>window.calls.length);
  await page.clock.fastForward(60_000);
  assert.equal(await page.evaluate(()=>window.calls.length),before);
  await frame.getByRole('button',{name:'Resume'}).click();
  await page.waitForFunction(n=>window.calls.length>n,before);
  const liveCalls = await page.evaluate(()=>window.calls.length);
  await frame.locator('main').evaluate(main => {
    const ctx = main.ownerDocument.defaultView.CanvasRenderingContext2D.prototype;
    window.markers = [];
    const stroke = ctx.strokeRect;
    ctx.strokeRect = function(x,y,w,h) {
      window.markers.push({id:this.canvas.closest('section').id || 'network',x,w,dash:this.getLineDash()});
      return stroke.call(this,x,y,w,h);
    };
  });
  await frame.locator('#range').selectOption('24');
  await frame.getByText('77%',{exact:true}).waitFor();
  await frame.getByText('Remote history',{exact:true}).waitFor();
  assert.match(await frame.locator('#notice').textContent(),/All metrics: 180 min, Some metrics: 120 min/);
  const masks = await frame.locator('main').evaluate(main => {
    const canvas = main.querySelector('#network');
    const ctx = canvas.getContext('2d');
    const y = Math.floor(canvas.height*0.72);
    const alpha = ratio => ctx.getImageData(Math.floor(canvas.width*ratio),y,1,1).data[3];
    return {markers:window.markers, shaded:alpha(0.30), clear:alpha(0.20)};
  });
  assert.ok(masks.markers.every(m => m.dash.join(',') === '3,3'));
  assert.ok(masks.markers.filter(m => m.id==='cpu').length > masks.markers.filter(m => m.id==='disk').length);
  assert.ok(masks.shaded > 0 && masks.shaded < 180 && masks.clear === 0);
  assert.equal(await frame.locator('#alerts').count(),0);
  if (process.env.MONITOR_GAP_PREVIEW) {
    await page.setViewportSize({width:840,height:660});
    await toggle.click();
    await frame.locator('main').screenshot({path:process.env.MONITOR_GAP_PREVIEW,scale:'css'});
    await toggle.click();
  }
  await page.clock.fastForward(60_010);
  assert.equal(await page.evaluate(()=>window.calls.length),liveCalls);

  await page.evaluate(()=>{window.failSetup=true;window.collectorCalls=[];window.openSshConversation();});
  await frame.getByRole('heading',{name:'Remote Monitor · ssh-project-host',exact:true}).waitFor();
  await frame.getByText('77%',{exact:true}).waitFor();
  assert.ok(await frame.locator('#charts').isVisible());
  assert.equal(await range.inputValue(),'1');
  assert.ok(await page.evaluate(()=>window.historyCalls.length===1 &&
    window.historyCalls[0][0]===undefined && window.historyCalls[0][1]===1));
  assert.deepEqual(await page.evaluate(()=>window.collectorCalls),[{}]);
  await frame.getByText('Offline collection needs a persistent user manager.').waitFor();
  await frame.getByRole('button',{name:'Retry',exact:true}).click();
  await frame.locator('#collector-notice').waitFor({state:'hidden'});
  await toggle.click();
  assert.ok(await host.isHidden());
  assert.ok(await frame.locator('#reload').isHidden());
  await range.selectOption('0');
  await frame.locator('#status').filter({hasText:/^Live$/}).waitFor();
  assert.ok(await page.evaluate(()=>window.calls.length===1 && window.calls[0]===undefined));

  assert.deepEqual(await page.evaluate(()=>window.collectorCalls),[{},{}]);
  assert.deepEqual(errors,[]);
});

async function findChrome() {
  for (const file of ['/usr/bin/google-chrome','/usr/bin/chromium',chromium.executablePath()]) {
    try {await access(file); return path.resolve(file);} catch {}
  }
  throw Error('Set CHROME_BIN to your Chrome executable or run npx playwright-core install chromium.');
}
