// Exercise real Friends and Guide callbacks under deliberately reordered state reads. No live user or browser.
import { readFile } from 'node:fs/promises';
import vm from 'node:vm';
import test from 'node:test';
import assert from 'node:assert/strict';
const file=await readFile('apps/desktop/accounts.js','utf8');
function slice(a,b){const i=file.indexOf(a),j=file.indexOf(b,i+1);assert.ok(i>=0&&j>i);return file.slice(i,j);}
const group='f'.repeat(64);
const view=(id='ridge',pin=null)=>({deviceId:'machine',server:{id,name:id},relay:pin?{fingerprint:pin}:null,peers:[]});
async function make(button,order){
  const nodes=new Map();
  const $=id=>{
    if (!nodes.has(id)) nodes.set(id, {textContent:'',dataset:{},disabled:false,addEventListener(_,fn){this.click=fn;}});
    return nodes.get(id);
  };
  const cue=[],ready=view('ridge',group);
  let bound=false,app;
  const publish=()=>{
    if(order==='different world'||order==='round trip') app.sync(view('other'));
    if(order==='signed out') app.leave();
    if(order==='different group') app.sync(view('ridge','b'.repeat(64)));
    if(order!=='different world') app.sync(ready);
  };
  const ctx={$,message:e=>e.message,status:{online:true},working:false,worlds:[],updateAgain:false,
    hasGroup:false,selectedGroupPin:null,selectedServerId:null,serverName:'',validPin:p=>/^[a-f0-9]{64}$/.test(p),validText:Boolean,
    render(){},renderHostingLists(){},changed(){},window:{seedSounds:{action:x=>cue.push(x)},seedhost:{async call(method){
      if (method==='accountStartGroup') {bound=true;if(!['normal','during readback'].includes(order))publish();return {created:true};}
      assert.equal(method,'getState');if(!bound)return view();if(order==='during readback')publish();return ready;
    }}}};
  app=vm.runInNewContext(`(()=>{
    ${slice('let context=0, opToken=', 'let routePin=')}
    ${slice('function syncWorld(state)', '// Friends → New group:')}
    ${slice('async function withOp(', 'async function readLists(')}
    ${slice("$('setup-create-group')?.addEventListener", 'function bindFriendAdd(')}
    ${slice("$('hosting-start-group').addEventListener", "$('account-signout').addEventListener")}
    return {sync:syncWorld,leave:()=>{context++}};
  })()`,ctx);
  app.sync(view());$(button).click();await new Promise(r=>setImmediate(r));
  assert.equal(bound,true);assert.equal(ctx.working,false);
  return {feedback:$('hosting-friend-feedback').textContent,cue,app};
}
for (const id of ['hosting-start-group','setup-create-group']) {
  for(const order of ['normal','state before answer','during readback','different world','round trip','signed out','different group']) {
    test(`create group through ${id}: ${order}`, async()=>{
      const {feedback,cue}=await make(id,order);
      const confirmed=['normal','state before answer','during readback'].includes(order);
      assert.deepEqual(cue,confirmed?['accountStartGroup']:[]);
      if(confirmed && id==='hosting-start-group') assert.match(feedback,/group is ready/);
      else assert.equal(feedback,'');
    });
  }
}
