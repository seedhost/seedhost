import test, { before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';
import { getPremiumCatalog } from '../dist/src/premium/plans.js';
import { createNotifyCenter } from '../dist/apps/desktop/notify-center.js';
import { validateCall } from '../dist/src/core/ipc-policy.js';
const url = pathToFileURL(path.resolve('apps/desktop/index.html')).href;

let browser;
before(async () => {
  browser = await chromium.launch({ headless: true,
    executablePath: existsSync(chromium.executablePath()) ? chromium.executablePath() : '/usr/bin/chromium',
    args: ['--disable-background-networking', '--host-resolver-rules=MAP * ~NOTFOUND', '--mute-audio'] });
});
after(async () => browser?.close());

// Real DOM, disposable offline context, local in-page bridge only.
async function open(t, options = {}) {
  const p = await browser.newPage({ viewport: { width: 960, height: 660 }, offline: true, reducedMotion: 'reduce' });
  p.setDefaultTimeout(6000);
  const errors = [];
  p.on('pageerror', e => errors.push(e.message));
  t.after(async () => { await p.close(); assert.deepEqual(errors, []); });
  await p.route(/^https?:/, r => r.abort());
  await p.addInitScript(options => {
    if (options.quick) new MutationObserver((_, obs) => {
      if (document.documentElement) { document.documentElement.dataset.noticeSpeed = '20'; obs.disconnect(); }
    }).observe(document, { childList: true });
    const deviceId = 'f'.repeat(64);
    const worlds = ['Aurora', 'Boreal', 'Cedar', 'Dawn', 'Elm', 'Forest', 'Grove', 'Hills', 'Island', 'Juniper',
      'Keystone', 'Lakeside – the last long-name family world with a distinctive marker'].map((name, i) => ({
      id: (i + 1).toString(16).repeat(32), name, state: 'offline', serverDir: '/fixture/' + i,
      storeDir: '/fixture/store', snapshotId: (i + 1).toString(16).repeat(64),
      ownership: { state: 'owned', owner: deviceId }, profile: { executable: '/fixture/java', args: ['nogui'] },
      mods: { server: [], client: [] },
    }));
    const state = {
      version: 'test', deviceId, server: worlds[0], peers: [], logs: [], settings: {}, relay: null,
      servers: worlds.map(({ id, name, state }, i) => ({ id, name, state, active: i === 0, configured: true })),
      onboarding: { version: 1, step: 'server', completed: true, dismissed: true, skipped: [], draft: {}, error: null },
      gateway: { enabled: false, state: 'off', detail: '' },
    };
    const fixture = window.fixture = { state, worlds, calls: [], opens: [], requests: options.requests || [],
      settings: { windows: true, sound: false }, holds: {}, fail: null };
    fixture.hold = method => { fixture.holds[method] = Promise.withResolvers(); };
    if (options.delayLoad) fixture.hold('notifySettings');
    fixture.select = id => {
      state.server = worlds.find(s => s.id === id);
      for (const s of state.servers) s.active = s.id === id;
    };
    fixture.alert = (index, title) => seedNotifications.crash(worlds[index].id, { headline: title });
    window.addEventListener('seedhost-notification-open', e => fixture.opens.push(e.detail));
    fixture.listeners = [];
    fixture.push = msg => fixture.listeners.forEach(fn => fn(msg));
    window.seedhost = { onEvent(fn) { fixture.listeners.push(fn); return () => {}; }, async call(method, payload) {
      fixture.calls.push({ method, payload });
      const response = method === 'getState' ? structuredClone(state) : method === 'notifySettings' ? { ...fixture.settings } : null;
      const held = fixture.holds[method];
      if (held) { delete fixture.holds[method]; fixture.release = held.resolve; await held.promise; }
      if (fixture.fail === method) throw Error('Test refusal: ' + method);
      if (response) return response;
      if (method === 'selectServer') fixture.select(payload.id);
      if (method === 'getServerDashboard') return { serverId: payload.id, settings: {}, players: [], schedules: [], logs: [] };
      if (method === 'saveNotifySettings') return fixture.settings = { ...payload };
      if (method === 'accountStatus') return { configured: true, signedIn: true, online: true, username: 'fixturehost' };
      if (method === 'accountFriendRequests') return fixture.requests;
      if (method === 'accountRequests') return options.invites || [];
      if (['listSnapshots', 'accountFriends', 'keepOnlineRequests'].includes(method)) return [];
    } };
  }, options);
  await p.goto(url);
  await p.waitForFunction(() => document.querySelectorAll('.rail-server').length === 12 && document.querySelector('#splash').hidden);
  return p;
}

const first = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', second = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
for (const kind of ['friend','hosting']) {
  for (const withdrawn of [false,true]) {
    test(`Native ${kind} notification: second request, withdrawn=${withdrawn}`, async t => {
      const items = [{id:first,from:'amber',group:'Aurora',sentAt:20},{id:second,from:'birch',group:'Boreal',sentAt:10}];
      const p = await open(t,kind==='friend'?{requests:items}:{invites:items});
      const attr = kind==='friend'?'friendAccept':'accountAccept';
      const selector = kind==='friend'?'#friend-request-list [data-friend-accept]':'#hosting-request-list [data-account-accept]';
      await p.waitForFunction(sel=>document.querySelectorAll(sel).length===2,selector);
      const payload = {kind:kind==='friend'?'friend-request':'group-invite',title:'@birch sent a request',body:'Accept or decline.',destination:kind==='friend'?'friends':'hosting'};
      const event = validateCall('notify',{...payload, key:payload.kind+':'+second},url,url,{senderId:1,expectedSenderId:1,isMainFrame:true});
      let deliver, target;
      const center=createNotifyCenter({read:async()=>null,write:async()=>{},windowHidden:()=>true,
        notify:(_notice,_opts,cb)=>{deliver=cb;return true;},open:item=>{target=item;}});
      await center.load();await center.post(event);deliver();
      if (withdrawn) {
        await p.evaluate(({kind,first})=>{
          const call=seedhost.call;
          seedhost.call=async(m,v)=>m===(kind==='friend'?'accountFriendRequests':'accountRequests')?
            [{id:first,from:'amber',group:'Aurora',sentAt:20}]:call(m,v);
          window.dispatchEvent(new Event('seedhost-account-changed'));
        },{kind,first});
        await p.waitForFunction(sel=>document.querySelectorAll(sel).length===1,selector);
      }
      await p.evaluate(target=>fixture.push({type:'open-notification',...target}),target);
      const focused=await p.evaluate(key=>document.activeElement.dataset[key]||document.activeElement.id,attr);
      // SCREEN ${kind}-${withdrawn}
      assert.equal(focused,withdrawn?'friends-tab':second);
      assert.equal(await p.evaluate(()=>fixture.calls.filter(c=>['accountFriendAccept','accountAccept'].includes(c.method)).length),0);
    });
  }
}

test('backup alert on the selected running server uses Overview, not a forbidden switch',async t=>{
  const p = await open(t);
  await p.evaluate(()=>{
    fixture.fail='selectServer';
    fixture.state.server.state=fixture.state.servers[0].state='running';
    fixture.state.server.ownership.state='hosting';window.dispatchEvent(new Event('seedhost-request-refresh'));
  });
  await p.waitForFunction(()=>document.querySelectorAll('.rail-server:disabled').length===11);
  await p.evaluate(()=>seedNotifications.backupFailed(fixture.state.server.id,'The destination was disconnected'));
  await p.click('#notify-banner-view');
  await p.waitForFunction(()=>seedNav.current()==='operate'||!document.querySelector('#error-banner').hidden);
  // SCREEN running-notice
  assert.equal(await p.evaluate(()=>fixture.calls.filter(c=>c.method==='selectServer').length),0);
  assert.equal(await p.evaluate(()=>seedNav.current()),'operate');
});

test('a delayed notification must not pull focus away from a newer visit to Settings', async t=>{
  const p=await open(t);
  await p.evaluate(()=>{fixture.hold('selectServer');fixture.alert(1,'Boreal was interrupted');});
  await p.click('#notify-banner-view');
  await p.waitForFunction(()=>Boolean(fixture.release));
  await p.keyboard.press('Control+,');
  await p.waitForFunction(()=>seedNav.current()==='settings');
  await p.evaluate(()=>fixture.release());
  await p.waitForFunction(()=>fixture.state.server.name==='Boreal' && document.querySelectorAll('.rail-server:disabled').length===0);
  await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
  // SCREEN late-alert
  assert.equal(await p.evaluate(()=>seedNav.current()),'settings');
  assert.equal(await p.evaluate(()=>document.activeElement.id),'settings-tab');
});

for (const order of ['request-first','picker-first','closed-while-picking']) {
  test(`Pending Minecraft link and local picker: ${order} preserves user input and selection`, async t=>{
    const p=await open(t);
    await p.evaluate(({first,second})=>{
      const call=seedhost.call;
      fixture.waiting={name:'Snowfield',token:first,gameVersion:'1.21.1',mods:2};
      fixture.read=Promise.withResolvers();
      fixture.pick=Promise.withResolvers();
      window.seedhost.call=async(method,data)=>{
        if (method==='pendingWorldHandoff') { fixture.asking=true; await fixture.read.promise;fixture.answered=true;return fixture.waiting; }
        if (method==='chooseServerImport') { fixture.picking=true; await fixture.pick.promise;fixture.picked=true;return {filename:'Harbour.zip',kind:'zip',token:second}; }
        if (method==='dismissWorldHandoff') {fixture.dismissed=data.token;fixture.waiting=null;return {dismissed:true};}
        return call(method,data);
      };
      fixture.push({type:'world-handoff'});
    },{first,second});
    await p.waitForFunction(()=>fixture.asking);
    await p.keyboard.press('Control+Shift+o');
    await p.waitForFunction(()=>fixture.picking);
    if(order==='request-first') await p.evaluate(()=>fixture.read.resolve());
    await p.evaluate(()=>fixture.pick.resolve());
    await p.waitForFunction(()=>fixture.picked);
    await p.waitForSelector('#zip-import-dialog[open]');
    if(order!=='request-first') {
      await p.fill('#zip-import-name','Harbour — my changes');
      if(order==='closed-while-picking')await p.keyboard.press('Escape');
      await p.evaluate(()=>fixture.read.resolve());
    }
    await p.waitForFunction(()=>fixture.answered);
    await p.evaluate(()=>new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r))));
    // SCREEN import-${order}
    if(order!=='closed-while-picking') {
      assert.equal(await p.inputValue('#zip-import-name'),order==='request-first'?'Harbour':'Harbour — my changes');
      assert.equal(await p.textContent('#zip-import-title'),'Import a server');
      await p.keyboard.press('Escape');
    }
    await p.waitForFunction(()=>document.querySelector('#zip-import-dialog').open && document.querySelector('#zip-import-name').value==='Snowfield');
    assert.equal(await p.textContent('#zip-import-title'),'Bring your world over');
    await p.keyboard.press('Escape');
    assert.equal(await p.evaluate(()=>fixture.dismissed),first);
    assert.equal(await p.evaluate(()=>fixture.calls.filter(c=>c.method.startsWith('import')).length),0);
  });
}

// Join address, shortcut and notification status all read the same visible world. Never use the system clipboard.
async function withAddresses(t,{late=false}={}) {
  const p = await open(t);
  await p.evaluate(late=>{
    const state=fixture.state;
    const backup=seedhost.call;
    fixture.copies=[];
    Object.defineProperty(navigator,'clipboard',{configurable:true,value:{
      writeText: async text=>{fixture.copies.push(text);await fixture.gate?.promise;},
      readText: async ()=>fixture.copies.at(-1),
    }});
    fixture.setAddress = (i,address,reachability='unverified')=>{
      const row=state.servers[i];
      row.playerPort=fixture.worlds[i].playerPort=31410+i;
      row.publicJoinAddress={source:'playit',targetServerId:row.id,address,reachability};
      return {state:reachability==='verified'?'reachable':'reserved',address,reservedAddress:address,
        joinAddress:reachability==='verified'?address:null,readiness:'reserved', nameReady:true};
    };
    fixture.routes=[fixture.setAddress(0,'aurora.example:43101'),fixture.setAddress(1,'boreal.example:43102')];
    if (late) fixture.delayed=Promise.withResolvers();
    fixture.reads=0;
    seedhost.call=async(method,payload)=>{
      if (method!=='publicAddressStatus') return backup(method,payload);
      const status=fixture.routes[state.servers.findIndex(s=>s.id===payload.id)];
      fixture.reads++;
      if (fixture.delayed) await fixture.delayed.promise;
      return status;
    };
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  },late);
  await p.waitForFunction(()=>fixture.reads>0 && !!document.querySelector('[data-copy-address]'));
  return p;
}
const frame = p => p.evaluate(()=>new Promise(done=>requestAnimationFrame(()=>requestAnimationFrame(done))));
const addressTab = async (p,name='operate') => {
  await p.evaluate(name=>window.seedNav.select(name),name);
  await p.waitForSelector('#header-address-bubble[data-address="aurora.example:43101"]');
  await frame(p);
};
test('Address: a reserved hostname on a stopped world is shareable but not Online',async t=>{
  const p=await withAddresses(t);
  await p.waitForFunction(()=>document.querySelector('#public-value').textContent==='aurora.example:43101');
  await p.evaluate(()=>window.dispatchEvent(new Event('seedhost-request-refresh')));
  await addressTab(p);
  const bubble=p.locator('#header-address-bubble');
  await p.waitForFunction(()=>document.querySelector('#header-address-value').textContent==='aurora.example:43101');
  // SCREEN address-reserved
  assert.equal(await bubble.getAttribute('data-state'),'offline');
  assert.equal(await p.textContent('#header-address-status'),'Offline');
  await bubble.click();
  await p.waitForFunction(()=>fixture.copies.length===1);
  assert.deepEqual(await p.evaluate(()=>fixture.copies),['aurora.example:43101']);
});

for (const moment of ['after','during']) {
  test(`Address: switch worlds ${moment} a clipboard write does not claim the second address was copied`, async t=>{
    const p=await withAddresses(t);await addressTab(p);
    if(moment==='during')await p.evaluate(()=>fixture.gate=Promise.withResolvers());
    await p.click('#header-address-bubble');
    await p.waitForFunction(()=>fixture.copies.length===1);
    if(moment==='after')assert.equal(await p.textContent('#header-address-status'),'Copied');
    await p.keyboard.press('Alt+ArrowDown');
    await p.waitForSelector('#header-address-bubble[data-address="boreal.example:43102"]');
    await p.evaluate(()=>fixture.gate?.resolve());await frame(p);
    // SCREEN address-switch-${moment}
    assert.deepEqual(await p.evaluate(()=>fixture.copies),['aurora.example:43101']);
    assert.notEqual(await p.textContent('#header-address-status'),'Copied');
    await p.click('#header-address-bubble');
    await p.waitForFunction(()=>document.querySelector('#header-address-status').textContent==='Copied');
    assert.equal(await p.evaluate(()=>fixture.copies.at(-1)),'boreal.example:43102');
  });
}

test('Address: a pushed route change beats a status read that began before it',async t=>{
  const p=await withAddresses(t,{late:true});await addressTab(p,'tunnels');
  await p.evaluate(()=>{
    const fresh=fixture.routes[0]=fixture.setAddress(0,'sunrise.example:43200');
    fixture.push({type:'public-status',serverId:fixture.state.server.id,status:fresh});
  });
  assert.equal(await p.textContent('#public-value'),'sunrise.example:43200');
  await p.evaluate(()=>fixture.delayed.resolve());await frame(p);
  // SCREEN address-push
  assert.equal(await p.textContent('#header-address-value'),'sunrise.example:43200');
  assert.equal(await p.textContent('#public-value'),'sunrise.example:43200');
  await p.click('#public-copy');
  await p.waitForFunction(()=>fixture.copies.length===1);
  assert.deepEqual(await p.evaluate(()=>fixture.copies),['sunrise.example:43200']);
});

test('Address: pressing Copy on A then B during a read must not leave A disabled indefinitely',async t=>{
  const p=await withAddresses(t);
  const a=p.locator('[data-copy-address="'+ '1'.repeat(32)+'"]');
  const b=p.locator('[data-copy-address="'+ '2'.repeat(32)+'"]');
  await p.evaluate(()=>fixture.hold('getState'));
  await a.click();
  await p.waitForFunction(()=>Boolean(fixture.release));
  await b.click();await p.waitForFunction(()=>fixture.copies.length>0);
  await p.evaluate(()=>fixture.release());await frame(p);
  // SCREEN address-home-both
  assert.equal(await a.isEnabled(),true);
  assert.equal(await b.isEnabled(),true);
  assert.deepEqual(await p.evaluate(()=>fixture.copies),['boreal.example:43102']);
});

test('Address: copying a value in Sharing cannot label its live replacement Copied',async t=>{
  const p=await withAddresses(t);await addressTab(p,'tunnels');
  await p.evaluate(()=>fixture.gate=Promise.withResolvers());
  await p.click('#public-copy');
  await p.waitForFunction(()=>fixture.copies.length===1);
  await p.evaluate(()=>{
    const fresh=fixture.routes[0]=fixture.setAddress(0,'sunrise.example:43200');
    fixture.push({type:'public-status',serverId:fixture.state.server.id,status:fresh});
    fixture.gate.resolve();
  });
  await frame(p);
  // SCREEN address-other
  assert.equal(await p.textContent('#header-address-value'),'sunrise.example:43200');
  assert.equal(await p.textContent('#public-value'),'sunrise.example:43200');
  assert.doesNotMatch(await p.textContent('#public-copy'),/copied/i);
  assert.deepEqual(await p.evaluate(()=>fixture.copies),['aurora.example:43101']);
});

for(const route of ['header','shortcut','palette','home']) {
  test(`Address: ${route} never copies an address dropped or replaced after it was displayed`, async t=>{
    const p=await withAddresses(t);
    if (route!=='home') await addressTab(p);
    if (route==='palette') {
      await p.keyboard.press('Control+k');
      await p.keyboard.type('Copy join address');
    }
    await p.evaluate(()=>{
      // The backend has changed; the window has not received the next update yet.
      fixture.state.servers[0].publicJoinAddress=null;
      fixture.state.addressHealth={deleted:[{serverId:fixture.state.server.id,name:fixture.state.server.name,kind:'own',what:'tunnel',owner:null}],offers:[]};
    });
    if (route==='shortcut') await p.keyboard.press('Control+Shift+c');
    else if (route==='palette') await p.keyboard.press('Enter');
    else if (route==='home') await p.click('[data-copy-address="'+ '1'.repeat(32)+'"]');
    else await p.click('#header-address-bubble');
    await frame(p);
    const visible = await p.evaluate(()=>[...document.querySelectorAll('.server-address-status, #toast-stack, #error-text, #header-address-value')]
      .filter(el=>el.getClientRects().length).map(el=>el.textContent).join(' / '));
    // SCREEN updated-${route}
    assert.deepEqual(await p.evaluate(()=>fixture.copies),[],visible);
    assert.match(visible,/removed|longer|unavailable|changed/i, 'the user sees the missing address, not a silent no-op');
  });
}

test('Address: a disabled tunnel is not Starting and says what needs attention',async t=>{
  const p=await withAddresses(t);await addressTab(p);
  await p.evaluate(()=>{
    const s=fixture.state; s.server.state=s.servers[0].state='running';
    const status=fixture.routes[0]={...fixture.routes[0],state:'pending',readiness:'disabled',detail:'This address is turned off on playit.gg, so friends can’t join with it.'};
    fixture.push({type:'public-status',serverId:s.server.id,status});
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  });
  await p.waitForFunction(()=>document.querySelectorAll('.rail-server:disabled').length===11);
  await frame(p);
  // SCREEN disabled-header
  assert.equal(await p.getAttribute('#header-address-bubble','data-state'),'problem');
  assert.match(await p.textContent('#header-address-status'),/disabled|turned off/i);
});

test('Address: verified record remains Online and a failed clipboard write has visible recovery',async t=>{
  const p=await withAddresses(t);
  await p.evaluate(()=>{
    const s=fixture.state;s.server.state=s.servers[0].state='running';
    fixture.routes[0]=fixture.setAddress(0,'aurora.example:43101','verified');
    fixture.push({type:'public-status',serverId:s.server.id,status:fixture.routes[0]});
    window.dispatchEvent(new Event('seedhost-request-refresh'));
    navigator.clipboard.writeText=async()=>{throw Error('Fixture clipboard busy');};
  });
  await p.waitForFunction(()=>document.querySelectorAll('.rail-server:disabled').length===11);
  await addressTab(p,'tunnels');
  assert.equal(await p.textContent('#header-address-status'),'Online');
  await p.click('#public-copy'); await frame(p);
  // SCREEN clipboard-failed
  assert.match(await p.innerText('#toast-stack'),/couldn.t copy|copy failed/i);
  assert.doesNotMatch(await p.textContent('#public-copy'),/copied/i);
});

test('Address: background refreshes cannot starve the response for a slow but unchanged selection', async t=>{
  const p=await withAddresses(t,{late:true});await addressTab(p,'tunnels');
  for (let i=0;i<3;i++) {
    await p.evaluate(()=>new Promise(done=>{
      window.addEventListener('seedhost-state-read',()=>done(),{once:true});
      window.dispatchEvent(new Event('seedhost-request-refresh'));
    }));
    await frame(p);
  }
  const pending = await p.evaluate(()=>fixture.reads);
  await p.evaluate(()=>fixture.delayed.resolve());await frame(p);
  assert.equal(await p.textContent('#public-value'),'aurora.example:43101');
  assert.equal(pending,1,'only one read until it answers or the address context changes');
});

for(const source of ['shortcut','palette']) {
  test(`Address: ${source} copies the active world using visible feedback, not a hidden card`, async t=>{
    const p=await withAddresses(t);await addressTab(p);
    if(source==='shortcut')await p.keyboard.press('Control+Shift+c');
    else {
      await p.keyboard.press('Control+k');await p.keyboard.type('Copy join address');await p.keyboard.press('Enter');
    }
    await p.waitForFunction(()=>fixture.copies.length===1);
    await frame(p);
    assert.equal(await p.textContent('#header-address-status'),'Copied');
    assert.deepEqual(await p.evaluate(()=>fixture.copies),['aurora.example:43101']);
  });
}

test('Address: a route that is only reserved for a running server is not verified', async t=>{
  const p=await withAddresses(t);await addressTab(p);
  await p.evaluate(async()=>{
    const s=fixture.state;s.server.state=s.servers[0].state='running';
    const status={...fixture.routes[0], state:'reachable',joinAddress:null,detail:'Needs a new check.'};
    fixture.push({type:'public-status',serverId:s.server.id,status});
    await new Promise(done=>{
      window.addEventListener('seedhost-state-read',()=>done(),{once:true});
      window.dispatchEvent(new Event('seedhost-request-refresh'));
    });
  });
  await p.waitForFunction(()=>document.querySelectorAll('.rail-server:disabled').length===11);
  await frame(p);
  // SCREEN still-checking
  assert.equal(await p.textContent('#header-address-status'),'Checking');
});

// When content wraps, the photo and the hosting status still need space of their own.
for (const count of [1, 3, 8]) for (const light of [true, false]) {
  test(`Home card title clears icon and status with ${count} worlds, light=${light}`, async t => {
    const p = await withAddresses(t);
    const variant = `${count}-${light ? 'light' : 'dark'}`;
    await p.evaluate(({count, light}) => {
      document.documentElement.dataset.theme = light ? 'light' : 'dark';
      fixture.state.servers.length = count;
      for (const [i, row] of fixture.state.servers.entries()) {
        fixture.setAddress(i, 'winter-at-the-lake-with-friends.example:41822', i ? 'unverified' : 'verified');
        fixture.worlds[i].name = row.name = i % 2 ? 'Our town — winter at the lake with all of the friends at home' : 'A'.repeat(72) + ' 山林の丘 ⛏';
        row.playerPort = 41400 + i;
      }
      fixture.state.server.state = fixture.state.servers[0].state = 'running';
      fixture.state.server.ownership.state = 'hosting';
      window.dispatchEvent(new Event('seedhost-request-refresh'));
    }, {count, light});
    await p.waitForFunction(n => document.querySelectorAll('#server-list .server-row').length === n && document.querySelector('.server-row-name').textContent.includes('山林'), count);
    await p.evaluate(() => document.fonts.ready);
    const issues = [];
    for (const width of [960, 1280, 1440]) {
      await p.setViewportSize({width, height: width === 960 ? 660 : 820});
      await frame(p);
      if (width === 960 || width === 1440) {
        // SCREEN home-${variant}-${width}
      }
      const errors = await p.locator('#server-list .server-row').evaluateAll(cards => cards.flatMap((card,i) => {
        const pos = selector => card.querySelector(selector).getBoundingClientRect();
        const name = pos('.server-row-name'), art = pos('.server-card-art'), status = pos('.hosting-indicator');
        const clear = name.top - Math.max(art.bottom,status.bottom);
        const bad = [];
        if (clear < 5) bad.push(`world ${i} title is only ${clear.toFixed(1)}px below art/badge`);
        for (const el of [card, card.querySelector('.server-row-name'),card.querySelector('.server-card-address')]) {
          if (el.scrollWidth > el.clientWidth + 1) bad.push(`world ${i}: ${el.className} clips horizontally`);
        }
        return bad;
      }));
      if (errors.length) issues.push({width, errors: [...new Set(errors)].slice(0,3)});
    }
    assert.deepEqual(issues, []);
  });
}

// Inert background toasts are not a substitute for feedback inside the Cloud backups dialog.
async function cloudDialog(t, mode) {
  const p = await open(t);
  await p.evaluate(({catalog,mode}) => {
    const saved = seedhost.call;
    fixture.account='Birch';
    fixture.responses=[];
    fixture.gate=Promise.withResolvers();
    fixture.listFailed = false;
    fixture.start = 0;
    seedhost.call=async (method,payload) => {
      const username=fixture.account;
      if (method==='premiumStatus') return { signedIn:true,account:{username,signedIn:true},catalog,
        subscription:{username,status:'active',selection:{cloudSync:'sync_15gb',agent:'none'},hasActiveSubscription:true,
          entitlements:{active:true,cloudSyncTier:'sync_15gb',agentTier:'none'},cloudSync:{snapshotCount:1}}};
      if (method==='cloudSyncList') {
        if (fixture.listFailed) throw Error('Connection failed — try again.');
        return {entitled:true,usedBytes:10240,quotaBytes:15*2**30,snapshots:[{
          id:username, serverName:username+' Hills',sizeBytes:10240,createdAt:1700000000000,note:'With friends',game:'minecraft',
        }]};
      }
      if (['cloudSyncUpload','cloudSyncRestore','cloudSyncDelete'].includes(method)) {
        fixture.responses.push({method,payload});
        await fixture.gate.promise;
        if (mode==='failed' && fixture.responses.length===1) throw Error(`Error invoking remote method 'cloud': Error: Not enough free space.`);
        return { restored:true, detail: 'Birch Hills is back in your library.',snapshot:{sizeBytes:10240} };
      }
      return saved(method,payload);
    };
    window.seedPremium.openTab('sync');
  },{catalog:getPremiumCatalog(),mode});
  await p.waitForSelector('#cloud-sync-list [data-action=restore]');
  return p;
}
for (const [action,method,ongoing] of [['restore','cloudSyncRestore',/restoring/i],['delete','cloudSyncDelete',/deleting/i],['upload','cloudSyncUpload',/backing up|uploading/i]]) {
  for (const mode of ['failed','account','normal']) {
    test(`Cloud modal: ${action} delayed result ${mode}`,async t=>{
      const p=await cloudDialog(t,mode);
      const control = action==='upload'?'#cloud-sync-upload-btn':`#cloud-sync-list [data-action=${action}]`;
      const start=async()=>{ await p.click(control); if(action==='delete') await p.click(control); };
      await start();
      await p.waitForFunction(()=>fixture.responses.length===1);
      const fb=p.locator('#cloud-sync-feedback');
      await frame(p);
      const state = await fb.textContent();
      const blocked=await p.locator('#cloud-sync-list button:enabled').count();
      if(mode==='normal') {
        // SCREEN cloud-busy-${action}
      }
      if(mode==='account') {
        await p.evaluate(()=>{fixture.account='Cedar';window.dispatchEvent(new Event('seedhost-premium-account'));});
        await p.waitForFunction(()=>document.querySelector('#cloud-sync-list').textContent.includes('Cedar'));
      }
      await p.evaluate(()=>fixture.gate.resolve());await frame(p);
      const result=await fb.textContent();
      // SCREEN cloud-${action}-${mode}
      assert.equal(await p.evaluate(()=>fixture.responses[0].method),method);
      if(mode==='account') {
        assert.doesNotMatch(result,/Birch|uploaded|deleted|restored/i);
        assert.equal(await p.locator('#toast-stack .toast-success').count(),0);
      } else if(mode==='failed') {
        assert.match(result,/Not enough free space/);
        assert.doesNotMatch(result,/remote method/);
        await start();await frame(p);
        assert.equal(await p.evaluate(()=>fixture.responses.length),2);
      }
      if(mode!=='account') {
        assert.match(await fb.textContent(),action==='restore'?/Birch Hills.*library/i:action==='upload'?/uploaded|backed up/i:/deleted/i);
        assert.equal(await fb.isVisible(),true);
      }
      assert.match(state,ongoing);
      assert.equal(blocked,0);
    });
  }
}
test('Cloud modal: an unsuccessful list refresh stops claiming a recovered connection is down',async t=>{
  const p=await cloudDialog(t,'normal');
  await p.evaluate(()=>{fixture.listFailed=true;seedPremium.refresh();});
  await p.waitForFunction(()=>document.querySelector('#cloud-sync-feedback').textContent.includes('Connection failed'));
  await p.evaluate(()=>{fixture.listFailed=false;seedPremium.refresh();});
  await frame(p);
  assert.doesNotMatch(await p.locator('#cloud-sync-feedback').textContent(),/Connection failed/);
});

// These drive the real workspace controls, without a game client or a download.
async function islandPage(t) {
  const p = await open(t);
  await p.evaluate(() => {
    fixture.answers = {};
    for (const [i, world] of fixture.worlds.slice(0,2).entries()) {
      const config = { hostname:world.name, level:'Procedural Map', seed:90 + i, modFramework:'oxide',
        worldSize:3300, maxPlayers:16, port:28015, saveInterval:300, tickrate:30, pve:false };
      world.game = fixture.state.servers[i].game = 'rust';
      world.rust = { config };
      fixture.answers[world.id] = { config, serverId:world.id, runtimeInstalled:false, plugins:
        ['Lights','Sky'].map(name=>({name,filename:name+'.cs',sizeBytes:1900,enabled:true,hasConfig:true})) };
    }
    const call = seedhost.call;
    seedhost.call = async (method, payload) => {
      const result = await call(method,payload);
      if (method === 'getRustInfo') return structuredClone(fixture.answers[payload.id]);
      if (method === 'rustPublicAddressStatus') return { state:'off' };
      if (method === 'readRustPluginConfig') return { content: JSON.stringify({ marker:payload.pluginName }),
        expectedHash:'f'.repeat(64), snapshotId:fixture.state.server.snapshotId };
      if (method === 'updateRustServer') Object.assign(fixture.answers[payload.id], { runtimeInstalled:true, oxide:{version:'1.0'} });
      return result;
    };
    seedNav.select('operate');
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  });
  await p.waitForSelector('#rust-plugin-list .rust-plugin-row');
  return p;
}

test('Rust workspace: failed progress stays actionable after a refresh and clears on retry',async t=>{
  const p = await islandPage(t);
  const btn = p.locator('#rust-update-btn');
  await p.evaluate(()=>{fixture.hold('updateRustServer');fixture.fail='updateRustServer';});
  await btn.click();
  await p.evaluate(()=>fixture.push({type:'rust-progress',serverId:fixture.state.server.id,
    progress:{phase:'rust-download',percent:63,detail:'Downloading Rust…'}}));
  await p.waitForSelector('#rust-install-progress');
  await btn.scrollIntoViewIfNeeded();
  await frame(p);
  // SCREEN rust-in-progress
  assert.equal(await btn.isDisabled(),true);
  await p.evaluate(()=>fixture.release());
  await p.waitForFunction(()=>!document.querySelector('#rust-update-btn').disabled);
  await p.evaluate(()=>window.dispatchEvent(new Event('seedhost-request-refresh')));
  await frame(p);
  // SCREEN rust-interrupted
  const failed = [await p.isVisible('#rust-install-progress'),await p.textContent('#rust-runtime-status')];
  await p.evaluate(()=>{fixture.fail=null;});
  await btn.click();
  await p.waitForFunction(()=>document.querySelector('#rust-runtime-pill').textContent==='Ready to start');
  await frame(p);
  // SCREEN rust-retried
  assert.equal(failed[0],false);
  assert.match(failed[1],/refusal/);
  assert.doesNotMatch(await p.textContent('#rust-runtime-status'),/refusal/);
  assert.equal(await p.locator('#toast-stack .toast-error:not([inert])').count(),0,'do not show the old failure after recovery');
});

test('Rust workspace: late Lights read never populates Sky settings',async t=>{
  const p = await islandPage(t);
  const edit = name=>p.locator('.rust-plugin-row').filter({hasText:name}).getByRole('button',{name:'Settings'});
  await p.evaluate(()=>fixture.hold('readRustPluginConfig'));
  await edit('Lights').click();
  await edit('Sky').click();
  await p.waitForSelector('#rust-plugin-config-dialog[open]');
  await p.evaluate(()=>fixture.release());
  await frame(p);
  // SCREEN rust-edit
  assert.match(await p.textContent('#rust-plugin-config-title'),/Sky/);
  assert.match(await p.inputValue('#rust-plugin-config-text'),/Sky/);
  await p.keyboard.press('Escape');
  assert.equal(await p.isVisible('#rust-plugin-config-dialog'),false);
});

test('Rust workspace: stale controls do not stay usable over a different loading world',async t=>{
  const p = await islandPage(t);
  await p.evaluate(()=>{
    fixture.hold('getRustInfo');
    fixture.select(fixture.worlds[1].id);
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  });
  await p.waitForFunction(()=>!fixture.holds.getRustInfo);
  const actionable=await p.evaluate(()=>['#rust-wipe-map-btn','#rust-update-btn','#rust-cfg-save','#rust-plugin-pick']
    .filter(sel=>{const el = document.querySelector(sel);return el.getClientRects().length && !el.disabled && !el.closest('[inert]');}));
  await p.evaluate(()=>fixture.release());
  await p.waitForFunction(()=>document.querySelector('#rust-cfg-hostname').value==='Boreal');
  assert.deepEqual(actionable,[]);
  assert.equal(await p.isEnabled('#rust-update-btn'),true);
});

test('Quick copies keep one confirmation without displacing a failure or an Undo',async t=>{
  const p=await withAddresses(t);
  await addressTab(p);
  await p.evaluate(()=>{
    fixture.undoCount=0;
    seedToast('Schedule saved','info',12000,null,{label:'Undo',run:()=>fixture.undoCount++});
    seedToast('Check backup drive','error',12000,null);
  });
  const button=p.locator('#header-address-bubble');
  for(let n=0;n<3;n++){
    await button.click();
    await p.waitForFunction(i=>fixture.copies.length===i+1,n);
  }
  await frame(p);
  // SCREEN repeated-address
  const texts=await p.locator('#toast-stack .toast-text').allTextContents();
  assert.deepEqual(texts,['Schedule saved','Check backup drive','Join address copied']);
  await p.getByRole('button',{name:'Undo',exact:true}).click();
  assert.equal(await p.evaluate(()=>fixture.undoCount),1);
});

for(const change of ['address','port','disabled','new world','pending','stable']){
  test(`Bedrock copy checks both address and port before publishing: ${change}`,async t=>{
    const p=await withAddresses(t);
    await p.evaluate(()=>{
      fixture.state.server.bedrock={enabled:true,supported:true,public:{state:'ready',address:'ridge.example',port:41672}};
      window.dispatchEvent(new Event('seedhost-request-refresh'));
    });
    await addressTab(p,'tunnels');
    const button=p.locator('#addresses-bedrock-copy');
    await button.waitFor();
    await p.evaluate(change=>{
      const server=fixture.state.server;
      if(change==='address')server.bedrock.public.address='hill.example';
      if(change==='port')server.bedrock.public.port=41673;
      if(change==='disabled')server.bedrock.enabled=false;
      if(change==='pending')server.bedrock.public=null;
      if(change==='new world')fixture.select(fixture.worlds[1].id);
    },change);
    await button.click();
    await p.waitForFunction(()=>fixture.copies.length || document.querySelector('#toast-stack .toast'));
    await frame(p);
    if(change==='port') {
      // SCREEN bedrock-copy-late
    }
    assert.deepEqual(await p.evaluate(()=>fixture.copies),change==='stable'?['ridge.example']:[]);
    if(change==='address'||change==='port') {
      await p.waitForFunction(text=>document.querySelector('#addresses-bedrock').textContent.includes(text), change==='port'?'41673':'hill.example');
      assert.equal(await p.evaluate(()=>document.activeElement?.id),'addresses-bedrock-copy');
      await p.keyboard.press('Enter');
      await p.waitForFunction(()=>fixture.copies.length===1);
      assert.deepEqual(await p.evaluate(()=>fixture.copies),[change==='port'?'ridge.example':'hill.example']);
      await p.waitForFunction(()=>document.querySelector('#toast-stack .toast-success'));
      assert.equal(await p.locator('#toast-stack .toast-warn:not([inert])').count(),0);
      if(change==='port'){
        // SCREEN bedrock-refreshed
      }
    }
  });
}

async function installedMods(t, keepFirst = false) {
  const p = await open(t);
  await p.evaluate(keepFirst => {
    const call = seedhost.call;
    fixture.details = [];
    for (const server of fixture.worlds.slice(0,2)) {
      server.mods = { server: ['first.jar','second.jar'].map(name=>({name, size:808, fileRevision:'one'})), client:[] };
      server.modTarget = {loader:'fabric',gameVersion:'26.4'};
    }
    seedhost.call = async (method,payload) => {
      if (method !== 'describeInstalledMods') return call(method,payload);
      const w = fixture.state.server;
      const tag = w.mods.server[0].fileRevision;
      const info = {serverId:w.id, revision:(w===fixture.worlds[1]?'b':tag==='two'?'c':w.mods.server[1].fileRevision==='another'?'d':'a').repeat(64), error:null,
        mods:w.mods.server.map((file,i)=>({...file,kind:'server', title:`${w.name} ${tag} ${i}`,
        update:keepFirst && !i ? null : {versionNumber:'2.0.0'},versionNumber:'1.0.0',origin:'identified'}))};
      fixture.details.push(info);
      if (fixture.detailGate) await fixture.detailGate.promise;
      if (fixture.outage) throw new Error('Temporary download outage');
      return info;
    };
    window.dispatchEvent(new Event('seedhost-request-refresh'));
    window.seedNav.select('mods');
  }, keepFirst);
  await p.locator('#installed-mods-toggle').click();
  await p.getByRole('button',{name:`Update Aurora one ${keepFirst ? 1 : 0} to 2.0.0`}).waitFor();
  return p;
}

for(const how of ['world','same-size jar']) test('Installed mods: no old update while loading '+how, async t=>{
  const p=await installedMods(t);
  await p.evaluate(how=>{
    fixture.detailGate=Promise.withResolvers();
    if(how==='world') fixture.select(fixture.worlds[1].id);
    else fixture.state.server.mods.server[0].fileRevision='two';
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  },how);
  await p.waitForFunction(how=>how==='world' ? document.querySelector('#server-name')?.textContent.includes('Boreal') || document.body.innerText.includes('Boreal') : true,how);
  await frame(p);
  if(how==='world'){
    // SCREEN mod-new-world
  }
  assert.equal(await p.locator('#server-mods .mod-update').count(),0);
  assert.equal(await p.locator('#update-all-mods').isVisible(),false);
  await p.evaluate(()=>fixture.detailGate.resolve());
  await p.getByRole('button',{name:`Update ${how==='world'?'Boreal one':'Aurora two'} 0 to 2.0.0`}).waitFor();
  if(how==='world'){
    // SCREEN mod-new-world-loaded
  }
});

test('Installed mods: sibling changes prevent unreviewed Remove until the new list arrives', async t => {
  const p = await installedMods(t,true);
  await p.evaluate(() => {
    const card = document.querySelector('#server-mods .mod-card');
    const remove = card.querySelector('.mod-remove');
    fixture.detailGate = Promise.withResolvers();
    window.originalRemove = remove; remove.focus();
    fixture.state.server.mods.server[1].fileRevision = 'another';
    window.dispatchEvent(new Event('seedhost-request-refresh'));
  });
  await p.waitForFunction(() => fixture.details.length >= 2 && !document.querySelector('#server-mods .mod-update'));
  // Even the retained row loses its Update offer. Do not dispatch a removal without the new revision.
  const remove = p.locator('#server-mods .mod-remove').first();
  assert.equal(await p.evaluate(() => document.activeElement === window.originalRemove && window.originalRemove.isConnected), true);
  assert.equal(await remove.getAttribute('aria-disabled'), 'true');
  await p.keyboard.press('Enter');
  assert.equal(await p.evaluate(() => fixture.calls.some(c => c.method === 'removeMod')), false);
  await p.evaluate(() => fixture.detailGate.resolve());
  await p.getByRole('button',{name:'Update Aurora one 1 to 2.0.0'}).waitFor();
  assert.equal(await p.evaluate(() => document.activeElement === window.originalRemove && window.originalRemove.isConnected), true);
  assert.equal(await remove.isEnabled(), true);
  await remove.click();
  await p.waitForFunction(() => fixture.calls.some(c => c.method === 'removeMod'));
  assert.equal(await p.evaluate(() => fixture.calls.find(c => c.method === 'removeMod').payload.revision), 'd'.repeat(64));
});

for(const action of ['updateMod','updateAllMods','removeMod']) test('Installed mods: bind the reviewed list to '+action,async t=>{
  const p=await installedMods(t);
  await p.locator(action==='updateAllMods'?'#update-all-mods':action==='updateMod'?'#server-mods .mod-update':'#server-mods .mod-remove').first().click();
  await p.waitForFunction(method=>fixture.calls.some(c=>c.method===method),action);
  const request=await p.evaluate(action=>fixture.calls.find(c=>c.method===action),action);
  assert.equal(request.payload?.revision,'a'.repeat(64));
  const input=validateCall(action,request.payload,'file:///test','file:///test',{senderId:1,expectedSenderId:1,isMainFrame:true});
  assert.deepEqual(input,request.payload);
  for(const revision of ['abc','a'.repeat(65),true]){
    assert.throws(()=>validateCall(action,{...request.payload,revision},'file:///test','file:///test',{senderId:1,expectedSenderId:1,isMainFrame:true}));
  }
});

test('Cloud backup first view knows the selected world without waiting for another status poll',async t=>{
  const p=await cloudDialog(t,'normal');
  const button=p.locator('#cloud-sync-upload-btn');
  const first=await button.textContent();
  const enabled=await button.isEnabled();
  // SCREEN cloud-first-view
  t.diagnostic(JSON.stringify({first,enabled,reads:await p.evaluate(()=>fixture.calls.filter(r=>r.method==='getState').length)}));
  assert.match(first,/Aurora/);assert.ok(enabled);
});

for(const change of ['none','new label','same text retyped','switched worlds','retry after failure']){
  test(`Cloud backup completes while preparing the next one: ${change}`,async t=>{
    const p=await cloudDialog(t,change==='retry after failure'?'failed':'normal');
    const label=p.locator('#cloud-sync-note'), upload=p.locator('#cloud-sync-upload-btn');
    await p.waitForFunction(()=>!document.querySelector('#cloud-sync-upload-btn').disabled);
    await label.fill('Before adding a mod');
    await upload.click();
    await p.waitForFunction(()=>fixture.responses.length===1);
    if(change==='switched worlds'){
      await p.evaluate(()=>{
        for(const w of [fixture.worlds[1],fixture.worlds[0]]){
          fixture.select(w.id);
          window.dispatchEvent(new CustomEvent('seedhost-state-read',{detail:structuredClone(fixture.state)}));
        }
      });
      assert.equal(await label.inputValue(),'');
    }
    if(!['none','retry after failure'].includes(change)){
      await label.fill('After adding a mod');
      if(change==='same text retyped')await label.fill('Before adding a mod');
    }
    await p.evaluate(()=>fixture.gate.resolve());
    await p.waitForFunction(()=>!document.querySelector('#cloud-sync-upload-btn').disabled && /uploaded|not enough/i.test(document.querySelector('#cloud-sync-feedback').textContent));
    await frame(p);
    if(change==='new label') {
      // SCREEN cloud-next-label
    }
    const expected=change==='none'?'':['same text retyped','retry after failure'].includes(change)?'Before adding a mod':'After adding a mod';
    assert.equal(await label.inputValue(),expected);
    assert.equal(await p.evaluate(()=>fixture.responses[0].payload.note),'Before adding a mod');
    if(expected){
      await upload.click();
      await p.waitForFunction(()=>fixture.responses.length===2);
      assert.equal(await p.evaluate(()=>fixture.responses[1].payload.note),expected);
    }
  });
}

for (const quick of [false, true]) test(`Storage review: ${quick ? 'Clear cache' : 'Review space'} never claims success after inventory changed`, async t => {
  const p = await open(t);
  await p.evaluate(() => {
    const call = window.seedhost.call;
    window.seedhost.call = async (method, payload) => {
      if (method === 'scanStorage') return { scope:'app', review:'a'.repeat(32),
        categories:[{id:'startup-cache',bytes:4096,items:1,selected:true}] };
      if (method === 'freeUpSpace') {
        fixture.free = payload;
        return {scope:'app', changed:true, freedBytes:0, categories:[]};
      }
      return call(method,payload);
    };
  });
  await p.click('#settings-tab'); await p.click('#settings-cat-storage');
  if (quick) await p.click('#settings-clear-cache');
  else {
    await p.click('#settings-free-space');
    const confirm = p.locator('#settings-free-space-confirm');
    await confirm.waitFor();
    await confirm.focus(); await confirm.press('Enter');
  }
  await p.waitForFunction(() => !!window.fixture.free);
  await p.waitForFunction(() => document.querySelector('#activity-message').textContent.startsWith('Ready'));
  await p.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  // SCREEN stale-${quick}
  const submitted = await p.evaluate(() => window.fixture.free);
  assert.equal(submitted.review, 'a'.repeat(32));
  assert.deepEqual(validateCall('freeUpSpace', submitted, url, url, { senderId:1,expectedSenderId:1,isMainFrame:true }), submitted);
  assert.deepEqual(submitted.categories, ['startup-cache']);
  assert.match(await p.locator('body').innerText(), /files changed.*review|review.*files changed/i);
  if (!quick) {
    const inset = await p.locator('#settings-free-space-panel').evaluate(el => {
      const box = el.closest('#settings-storage-card').getBoundingClientRect();
      const message = el.querySelector('.free-space-result').getBoundingClientRect();
      const close = el.querySelector('.free-space-close').getBoundingClientRect();
      return Math.min(message.left - box.left, box.right - close.right, box.bottom - message.bottom);
    });
    assert.ok(inset >= 8, `Keep feedback and keyboard focus inside the rounded card (${inset}px)`);
    assert.equal(await p.locator('#settings-free-space-confirm').isVisible(),false);
    await p.click('#settings-free-space');
    await p.locator('#settings-free-space-confirm').waitFor();
  }
});

test('Installed mods: a refused Remove reads the list again, so the next try can work', async t => {
  const p = await installedMods(t);
  const before = await p.evaluate(() => {
    const call = window.seedhost.call;
    window.seedhost.call = async (method, payload) => {
      if (method === 'removeMod') { await call(method, payload); throw new Error('The world or installed mods changed. Check Mods and try again.'); }
      return call(method, payload);
    };
    return fixture.details.length;
  });
  await p.locator('#server-mods .mod-remove').first().click();
  await p.waitForFunction(n => fixture.details.length > n, before, { timeout: 5000 });
});

test('the import "Press Start" hint closes for its own world only; errors, Undo and other notices stay', async t => {
  const p = await open(t);
  const toasts = () => p.locator('#toast-stack .toast:not(.is-leaving) .toast-text').allInnerTexts();
  const ids = await p.evaluate(async () => (await window.seedhost.call('getState', {})).servers.map(s => s.id));
  await p.evaluate(([first, second]) => {
    document.querySelector('#toast-stack').replaceChildren();
    window.seedStartHint.show(first, 'Aurora is ready. Press Start.');
    window.seedStartHint.show(second, 'Boreal is ready. Press Start.');
    window.seedToast('Could not copy the world', 'error', 60000);
  }, ids);
  // Another world starting leaves this world's hint alone.
  await p.evaluate(id => window.seedStartHint.retire(id), ids[1]);
  await p.waitForFunction(() => !/Boreal is ready/.test(document.querySelector('#toast-stack').innerText));
  assert.deepEqual((await toasts()).sort(), ['Aurora is ready. Press Start.', 'Could not copy the world']);
  for (const state of ['offline', 'starting']) {
    await p.evaluate(([id, state]) => window.dispatchEvent(new CustomEvent('seedhost-state-read', { detail: { server: { id }, servers: [{ id, state }] } })), [ids[0], state]);
    if (state === 'offline') assert.equal((await toasts()).includes('Aurora is ready. Press Start.'), true, 'a failed or pending start keeps the hint');
  }
  await p.waitForFunction(() => !/Aurora is ready/.test(document.querySelector('#toast-stack').innerText));
  assert.deepEqual(await toasts(), ['Could not copy the world']);
});

// Use the actual picker→import→start controls, including a reply delayed long enough for the selection to change.
async function importAurora(p, result = 'offline') {
  await p.evaluate(({ token, result }) => {
    const call = window.seedhost.call;
    window.seedhost.call = async (method, payload) => {
      if (method === 'chooseServerImport') return { filename: 'Aurora.zip', kind: 'zip', token };
      if (method === 'importServerZip') {
        const { state, worlds } = fixture;
        if (result === 'switched') fixture.select(worlds[1].id);
        if (result === 'running') state.servers[0].state = worlds[0].state = 'running';
        return { serverId: worlds[0].id };
      }
      return call(method, payload);
    };
  }, { token: first, result });
  await p.keyboard.press('Control+Shift+O');
  await p.locator('#zip-import-dialog[open]').waitFor();
  await p.fill('#zip-import-name', 'Aurora');
  const eula = p.locator('#zip-import-dialog input[type=checkbox]');
  if (await eula.count()) await eula.first().check();
  await p.click('#zip-import-go');
  await p.locator('#zip-import-dialog[open]').waitFor({ state: 'detached' });
  await p.locator('.toast-text', { hasText: 'Aurora' }).waitFor();
}

for (const result of ['switched', 'running']) {
  test(`late import result (${result}) confirms import without suggesting Start`, async t => {
    const p = await open(t);
    await importAurora(p, result);
    assert.match(await p.innerText('#toast-stack'), /Aurora was imported/);
    assert.doesNotMatch(await p.innerText('#toast-stack'), /Press Start/);
  });
}

test('import then delayed failed Start removes its hint immediately, preserving the other error and Undo', async t => {
  const p = await open(t);
  await importAurora(p);
  await p.emulateMedia({ reducedMotion: 'no-preference' });
  await p.evaluate(() => {
    document.documentElement.dataset.motion = 'full';
    fixture.hold('startServer'); fixture.fail = 'startServer';
    seedToast('Backup drive lost', 'error', 60000, null);
    seedToast('Schedule saved', 'info', 60000, null, { label: 'Undo', run: () => { fixture.undone = true; } });
  });
  assert.match(await p.innerText('#toast-stack'), /Aurora is ready. Press Start/);
  const observed = await p.evaluate(async () => {
    document.getElementById('start-server').click();
    await Promise.resolve();
    return document.getElementById('toast-stack').innerText;
  });
  await p.waitForFunction(() => fixture.release);
  await p.evaluate(() => fixture.release());
  await p.locator('#error-banner:visible').waitFor();
  assert.match(await p.innerText('#error-text'), /Test refusal: startServer/);
  assert.doesNotMatch(observed, /Press Start/);
  assert.match(await p.innerText('#toast-stack'), /Backup drive lost/);
  await p.locator('.toast-action', { hasText: 'Undo' }).click();
  assert.equal(await p.evaluate(() => fixture.undone), true);
});

test('identical import messages in two worlds are independently superseded without suppressing a warning', async t => {
  const p = await open(t);
  const rows = await p.evaluate(() => {
    const [a, b] = fixture.worlds;
    const text = 'Aurora is ready. Press Start.';
    seedToast('Backup due', 'warn', 60000, null);
    seedStartHint.show(a.id, text); seedStartHint.show(b.id, text);
    seedStartHint.retire(a.id);
    return [...document.querySelectorAll('.toast:not([inert]) .toast-text')].map(n => n.innerText);
  });
  assert.deepEqual(rows, ['Backup due', 'Aurora is ready. Press Start.']);
});

test('a start hint cannot crowd out a warning, an error or Undo in the three available toast slots', async t => {
  const p = await open(t);
  const rows = await p.evaluate(() => {
    seedToast('Backup drive lost', 'error', 60000, null);
    seedToast('Schedule saved', 'info', 60000, null, { label: 'Undo', run: () => { fixture.undone = true; } });
    seedToast('Low disk space', 'warn', 60000, null);
    seedStartHint.show(fixture.worlds[0].id, 'Aurora is ready. Press Start.');
    return [...document.querySelectorAll('.toast:not([inert]) .toast-text')].map(n => n.innerText);
  });
  assert.deepEqual(rows, ['Backup drive lost', 'Schedule saved', 'Low disk space']);
  await p.locator('.toast-action', { hasText: 'Undo' }).click();
  assert.equal(await p.evaluate(() => fixture.undone), true);
});
