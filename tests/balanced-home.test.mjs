import test from 'node:test';
import assert from 'node:assert/strict';
import {renderer,server,appState} from '../tools/ui-renderer-fixture.mjs';
for(const count of [1,2,3,4,5,8]) test(`Home balances ${count} worlds`,async t=>{
  const state=appState(server());state.onboarding.dismissed=true;
  state.servers=Array.from({length:count},(_,i)=>({...state.servers[0],id:(10+i).toString(16).repeat(32),name:['Pine Valley','Copper Bay','Snowfall','Mushroom Isle','Cinder','Big Sky','Juniper','Sundown'][i],active:i===0}));
  const page=await renderer(t,state);
  await page.emulateMedia({reducedMotion:'reduce'});
  await page.locator('#server-list .server-row').first().waitFor({timeout:4000});
  for(const width of [1440,960,1920]) {
    await page.setViewportSize({width,height:Math.round(width*.68)});
    const {cards,box,overflow}=await page.evaluate(()=>{
      const list=document.querySelector('#server-list');
      return {box:list.getBoundingClientRect().toJSON(),overflow:list.scrollWidth-list.clientWidth,cards:[...list.querySelectorAll('.server-row')].map(c=>c.getBoundingClientRect().toJSON())};
    });
    assert.equal(await page.locator('.home-actions button').count(),1);
    assert.equal(cards.length,count);assert.ok(overflow<=1);
    if(count===1)assert.ok(cards[0].width>box.width*.55 && cards[0].height>=330);
    for(const top of new Set(cards.map(c=>c.top))){
      const row=cards.filter(c=>c.top===top);
      assert.ok(Math.abs(row[0].left+row.at(-1).right-box.left-box.right)<2);
      for(const card of row)assert.ok(Math.abs(card.width-cards[0].width)<1);
    }
    if(count===2)assert.ok(cards[0].width>box.width*.45);
  }
});
