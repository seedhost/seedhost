import path from 'node:path';
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import test from 'node:test';
import assert from 'node:assert/strict';
import { PremiumClient } from '../dist/src/core/premium-client.js';
const main = await readFile(path.resolve('dist/apps/desktop/main.js'), 'utf8');
const link = main.slice(main.indexOf('let premiumLinking;'), main.indexOf('agentHelper = new EngineerSessions('));
const logout = main.slice(main.indexOf("case 'accountLogout':"), main.indexOf("case 'accountSend':"));
assert.ok(link.includes('linkPremium =') && logout.includes('accounts.logout'));

for (const delay of [false, true]) {
  test(`Premium still signed out after directory logout: delayed link = ${delay}`, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR, 'premium-link-'));
    t.after(() => rm(root, { recursive: true, force: true, maxRetries: 5 }));
    const baseUrl = 'http://127.0.0.1:0';
    const premium = new PremiumClient(root, { baseUrl });
    const claimed = Promise.withResolvers(), release = Promise.withResolvers();
    t.mock.method(globalThis, 'fetch', async (url) => {
      assert.equal(url, `${baseUrl}/v1/auth/session`);
      claimed.resolve();
      if (delay) await release.promise;
      return Response.json({ subscription: { username: 'alice' }, token: 'fixture' });
    });
    let signedIn = true;
    const accounts = {
      status: async () => ({ configured: true, signedIn, online: true, username: signedIn ? 'alice' : null }),
      serviceTicket: async () => 'fixture',
      logout: async () => { signedIn = false; },
    };
    const handlers = new Function('accounts', 'premiumClient', `let linkPremium; ${link}
      return { linkPremium, logout: async () => { switch ('accountLogout') { ${logout} } } };`)(accounts, premium);
    const linking = handlers.linkPremium();
    await claimed.promise;
    if (!delay) await linking;
    const signingOut = handlers.logout();
    await new Promise(resolve => setImmediate(resolve));
    release.resolve();
    await Promise.all([signingOut, linking]);
    const session = await new PremiumClient(root, { baseUrl }).getSessionInfo();
    assert.equal(signedIn, false);
    assert.equal(session.signedIn, false, 'logout resolved but prior Premium session is persisted');
  });
}

for (const delay of ['status','ticket','redeem']) for (const next of ['signed out','login Bob','login Alice']) {
  test(`Premium link: ${delay} in flight, then ${next}`, {timeout:15_000}, async t => {
    const root = await mkdtemp(path.join(process.env.TMPDIR,'premium-handoff-'));
    t.after(() => rm(root,{recursive:true,force:true,maxRetries:5}));
    const baseUrl = 'http://127.0.0.1:0';
    const create = () => new PremiumClient(root,{baseUrl});
    const premium = create();
    const pending = Promise.withResolvers(), resume = Promise.withResolvers();
    let user = 'alice', passed = false, index = 0;
    const gate = async point => {
      if (delay !== point || passed) return;
      passed = true;
      pending.resolve();
      await resume.promise;
    };
    const tickets = [];
    t.mock.method(globalThis,'fetch',async (url,init) => {
      assert.equal(url, `${baseUrl}/v1/auth/session`);
      const {ticket} = JSON.parse(init.body);
      tickets.push(ticket);
      await gate('redeem');
      return Response.json({subscription:{username:ticket.split('-')[0]},token:'test-'+ticket});
    });
    const accounts = {
      status:async () => {
        const username = user;
        await gate('status');
        return {configured:true,online:true,signedIn:!!username,username};
      },
      serviceTicket:async () => {
        const name = user;
        if (!name) throw new Error('Sign in first');
        const ticket = `${name}-${++index}`;
        await gate('ticket');
        return ticket;
      },
      logout:async () => { user = null; },
      authenticate:async (_,p) => { user = p.username; return {username:user,signedIn:true}; },
    };
    const login = main.slice(main.indexOf("case 'accountLogin':"), main.indexOf("case 'accountRecover':"));
    const handlers = new Function('accounts','premiumClient',`let linkPremium; ${link}
      return { linkPremium, logout:async()=>{switch('accountLogout'){ ${logout} }},login:async p=>{switch('accountLogin'){ ${login} }} };`)(accounts,premium);
    const old = handlers.linkPremium();
    await pending.promise;
    const leave = handlers.logout();
    let timer;
    const resolved = await Promise.race([leave.then(()=>true),new Promise(done => { timer=setTimeout(()=>done(false),800); })]);
    clearTimeout(timer);
    const nextName = next === 'login Bob' ? 'bob' : next === 'login Alice' ? 'alice' : null;
    let signingIn;
    try { if (nextName) signingIn = handlers.login({username:nextName}); }
    finally { resume.resolve(); }
    await Promise.all([leave, signingIn, old]);
    if (nextName) await handlers.linkPremium();
    const reopened = await create().getSessionInfo();
    t.diagnostic(`logout already finished=${resolved}, tickets=${tickets.join(',')}, persisted=${reopened.username}`);
    assert.equal(resolved,true,'logging out should not wait for a stalled link');
    assert.equal(reopened.signedIn,!!nextName);
    assert.equal(reopened.username,nextName);
    if (delay === 'ticket') assert.ok(!tickets.includes('alice-1'),'do not redeem a superseded ticket');
    if (nextName && delay === 'redeem') assert.equal(tickets.length,2,'the old response is not a fresh login');
  });
}
