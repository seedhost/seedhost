(() => {
  'use strict';
  // The one notification system, window side. Each event has a level from KINDS (the same table as
  // apps/desktop/notify-center.ts; a test keeps them equal). Important events show a banner for a while (notice-timers.js),
  // a red count on the bell and a red badge on the screen they are about, and go to the main process (`notify`), which
  // shows the Windows notification with its sound or answers that this window should play the sound. Quiet events are
  // only added to the bell list. Everything is kept per signed-in account, so an unresolved one survives a restart.
  const $=id=>document.getElementById(id), MAX=100, SEEN_MAX=500, MERGE_MS=120000;
  const KINDS=Object.freeze({"friend-request":"important","group-invite":"important","keep-online-request":"important","handoff-request":"important","server-crashed":"important","start-failed":"important","backup-failed":"important","group-host-started":"important","group-host-stopped":"important","server-started":"quiet","server-stopped":"quiet","stop-failed":"quiet","info":"quiet"});
  const levelOf=kind=>typeof kind==='string'&&Object.hasOwn(KINDS,kind)?KINDS[kind]:'quiet';
  const DESTINATIONS=['friends','hosting','server','group','home'];
  // These have their own in-app panel with the answer buttons (keep-online banner, incoming hand-off), so the general
  // banner does not repeat them; they still get the Windows notification, the sound and the bell count.
  const OWN_PANEL=['keep-online-request','handoff-request'];
  // Ids that polling re-reports while the thing is still waiting: remembered so clearing the list never re-announces.
  const POLLED=/^(friend|hosting|keep-online|handoff|group-host):/;
  let scope=null, history=[], seen=[], serverStates=new Map(), serverNames=new Map(), accountGeneration=0, requestsPrimed=false, missedCount=0;
  const text=v=>typeof v==='string'&&v.length>0&&v.length<=160;
  const username=v=>typeof v==='string'&&/^[a-z0-9_]{3,24}$/.test(v);
  const key=()=>`seedhost.notifications.v1:${scope}`;
  const active=n=>n.level==='important'&&!n.read&&!n.resolved;
  function save(){if(!scope)return;try{localStorage.setItem(key(),JSON.stringify({history,seen}));}catch{$('notifications-feedback').textContent='History could not be saved on this PC.';}}
  function restore(n){
    if(!n||!text(n.id)||!text(n.title)||typeof n.read!=='boolean'||!Number.isFinite(n.at)||!DESTINATIONS.includes(n.destination)||(n.serverId&&!text(n.serverId)))return null;
    // Entries saved before levels existed: requests were the only important ones.
    const kind=typeof n.kind==='string'&&Object.hasOwn(KINDS,n.kind)?n.kind:n.id.startsWith('friend:')?'friend-request':n.id.startsWith('hosting:')?'group-invite':'info';
    return {id:n.id,title:n.title,read:n.read,at:n.at,destination:n.destination,kind,level:levelOf(kind),resolved:n.resolved===true,shown:n.shown===true,...(n.serverId?{serverId:n.serverId}:{}),...(text(n.fingerprint)?{fingerprint:n.fingerprint}:{}),...(text(n.notifyKey)?{notifyKey:n.notifyKey}:{}),...(text(n.merge)?{merge:n.merge}:{})};
  }
  function setAccount(status){
    const next=status?.signedIn&&username(status.username)?JSON.stringify([status.directoryFingerprint||status.directory||'configured-directory',status.username]):null;
    if(next===scope)return;
    accountGeneration++;scope=next;history=[];seen=[];serverStates=new Map();requestsPrimed=false;$('notifications-feedback').textContent='';
    if(scope)try{const value=JSON.parse(localStorage.getItem(key())||'{}');history=Array.isArray(value.history)?value.history.map(restore).filter(Boolean).slice(0,MAX):[];seen=Array.isArray(value.seen)?value.seen.filter(text).slice(-SEEN_MAX):history.map(n=>n.id);}catch{}
    render();
  }
  // Important and new: the main process shows the Windows notification (window out of sight) or answers that this
  // window plays the sound. It de-duplicates by key too, so a second code path reporting the same event stays silent.
  function announce(item,options){
    if(item.level!=='important'||typeof window.seedhost?.call!=='function')return;
    const payload={key:item.notifyKey||item.id,kind:item.kind,title:item.title,body:item.body||'',destination:item.destination,...(item.serverId?{serverId:item.serverId}:{}),...(item.fingerprint?{fingerprint:item.fingerprint}:{})};
    void Promise.resolve().then(()=>window.seedhost.call('notify',payload)).then(reply=>{if(reply?.sound===true&&options.sound!==false)window.seedSounds?.notify?.();}).catch(()=>{});
  }
  function add(item,options={}){
    if(!text(item.id)||!text(item.title))return;
    item={...item,kind:Object.hasOwn(KINDS,item.kind)?item.kind:'info',destination:DESTINATIONS.includes(item.destination)?item.destination:'home'};
    item.level=levelOf(item.kind);
    if(!scope){if(!options.baseline)announce(item,options);return;}
    if(seen.includes(item.id)||history.some(n=>n.id===item.id))return;
    // One event reported by two paths (a crash push and the state change it causes) is one notification.
    if(item.merge){const twin=history.find(n=>n.merge===item.merge&&!n.resolved&&Date.now()-n.at<MERGE_MS);if(twin){if(item.better)twin.title=item.title.slice(0,160);save();render();return;}}
    if(POLLED.test(item.id))seen=[...seen,item.id].slice(-SEEN_MAX);
    const entry={id:item.id,title:item.title.slice(0,160),destination:item.destination,kind:item.kind,level:item.level,read:false,resolved:false,at:Date.now(),...(text(item.serverId)?{serverId:item.serverId}:{}),...(text(item.fingerprint)?{fingerprint:item.fingerprint}:{}),...(text(item.notifyKey)?{notifyKey:item.notifyKey}:{}),...(text(item.merge)?{merge:item.merge}:{})};
    history=[entry,...history].slice(0,MAX);save();render();
    // The first sync after sign-in or load is a silent baseline: those were waiting already; listed, not announced.
    if(!options.baseline)announce({...entry,body:item.body},options);
  }
  // Polled lists: anything no longer in the list was answered (here or on another PC) or withdrawn.
  function resolveMissing(prefix,ids){let changed=false;for(const n of history)if(n.id.startsWith(prefix)&&!n.resolved&&!ids.has(n.id)){n.resolved=true;changed=true;}if(changed){save();render();}}
  function requests(friendRequests,hostingRequests){
    try{requestsUnprimed(friendRequests,hostingRequests);}finally{if(scope)requestsPrimed=true;}
  }
  function requestsUnprimed(friendRequests,hostingRequests){
    const baseline=!requestsPrimed, ids=new Set();
    for(const r of friendRequests||[])if(text(r.id)&&username(r.from)){ids.add('friend:'+r.id);add({id:'friend:'+r.id,notifyKey:'friend-request:'+r.id,kind:'friend-request',title:`@${r.from} sent a friend request`,body:`${r.from} wants to be friends`,destination:'friends'},{baseline});}
    for(const r of hostingRequests||[])if(text(r.id)&&username(r.from)){
      const loopback=/^(localhost|127(?:\.[0-9]{1,3}){3}|\[?::1\]?)$/i.test(r.controlEndpoint?.host||'');
      const group=typeof r.group==='string'?r.group.replace(/[\u0000-\u001f\u007f]/g,' ').trim().slice(0,60):'';
      ids.add('hosting:'+r.id);
      add({id:'hosting:'+r.id,notifyKey:'group-invite:'+r.id,kind:'group-invite',title:loopback?`@${r.from} sent a hosting invitation with a same-PC-only route. Another PC cannot reach it.`:`@${r.from} sent a hosting invitation${group?` to “${group}”`:''}`,body:group?`${r.from} invited you to “${group}”`:`${r.from} invited you to their group`,destination:'hosting'},{baseline});
    }
    if(scope){resolveMissing('friend:',ids);resolveMissing('hosting:',ids);}
  }
  // Consecutive requests can have identical copy. Give timers and button presses an opaque
  // identity which changes on replacement, but not when a poll repeats the same request.
  const bannerTargets=new Map();
  function identifyBanner(id,target){
    const node=$(id);
    if(!node||bannerTargets.get(id)===target)return;
    bannerTargets.set(id,target);
    node.dataset.noticeKey=String(Number(node.dataset.noticeKey||0)+1);
  }
  // Requests to keep a group online that wait for this PC's answer (it owns the group).
  function keepOnline(list){
    const ids=new Set();
    for(const r of Array.isArray(list)?list:[]){
      if(!r||r.role!=='owner'||!/^[a-f0-9]{64}$/.test(r.fingerprint||''))continue;
      const id=`keep-online:${r.fingerprint}:${String(r.device??'').slice(0,64)}:${Number(r.at)||0}`;ids.add(id);
      const pc=text(r.deviceName)?r.deviceName.slice(0,60):'A PC in your group', world=text(r.world)?r.world.slice(0,60):'your world';
      add({id,kind:'keep-online-request',title:`${pc} wants to keep ${world} online`,destination:'group',fingerprint:r.fingerprint,...(text(r.serverId)?{serverId:r.serverId}:{})});
    }
    // Match the owner-first selection in renderKeepOnlineBannerAndBadges, including waiting requests.
    const primary=Array.isArray(list)&&(list.find(r=>r?.role==='owner')||list.find(r=>r?.role==='requester'));
    identifyBanner('keep-online-banner',primary?JSON.stringify([primary.role,primary.fingerprint,primary.serverId,primary.device,primary.mode,primary.at]):null);
    if(scope)resolveMissing('keep-online:',ids);
  }
  // Someone offers to hand a world over to this PC; it needs an answer within two minutes.
  function handoff(offer){
    const ids=new Set();
    if(offer&&text(offer.id)&&text(offer.source)){const id='handoff:'+offer.id;ids.add(id);add({id,kind:'handoff-request',title:`${offer.source.slice(0,60)} wants to hand a world to this PC`,destination:'home'});}
    identifyBanner('incoming-handoff',offer?.id??null);
    if(scope)resolveMissing('handoff:',ids);
  }
  const nameOf=id=>{const name=serverNames.get(id);return text(name)?name.slice(0,60):'Server';};
  function servers(state){
    for(const s of state?.servers||[])if(text(s?.id))serverNames.set(s.id,s.name);
    if(!scope)return;
    for(const s of state?.servers||[]){
      if(!text(s.id))continue;
      const old=serverStates.get(s.id), current=s.state;
      serverStates.set(s.id,current);
      // Custody, ownerName and restored ledger states never establish a running process.
      if(old!==undefined&&old!==current&&['running','offline','failed','crashed'].includes(current)){
        const down=current==='failed'||current==='crashed';
        add({id:`server:${s.id}:${Date.now()}:${current}`,kind:down?'server-crashed':current==='running'?'server-started':'server-stopped',title:down?`${nameOf(s.id)} stopped unexpectedly`:current==='running'?'Server started':'Server stopped',destination:'server',serverId:s.id,...(down?{merge:'down:'+s.id}:{})});
      }
    }
  }
  // A start the user pressed already shows its error and plays the error sound, so only the notification is added.
  function failure(method,serverId){if(!['startServer','stopServer'].includes(method))return;const start=method==='startServer';add({id:`failure:${method}:${Date.now()}`,kind:start?'start-failed':'stop-failed',title:start?`${nameOf(serverId)} could not start. Open it to check the error.`:'Server could not stop. Open it to check the error.',destination:'server',serverId,...(start&&text(serverId)?{merge:'down:'+serverId}:{})},{sound:false});}
  function crash(serverId,diagnosis){const headline=typeof diagnosis?.headline==='string'&&diagnosis.headline.trim()?diagnosis.headline.trim():'Server crashed unexpectedly';add({id:`crash:${serverId||'server'}:${Date.now()}`,kind:'server-crashed',title:headline.slice(0,155),destination:'server',serverId,...(text(serverId)?{merge:'down:'+serverId,better:true}:{})});}
  // Start found the world's port taken and gave it a free one: worth knowing, nothing to do.
  function portMoved({serverId,from,to,holder}){
    const title=`${nameOf(serverId)} now uses port ${to}. Port ${from} is used by ${text(holder)?holder.slice(0,60):'another program'}.`.slice(0,160);
    window.seedToast?.(title,'info',9000,null);
    add({id:`port-moved:${serverId}:${Date.now()}`,kind:'info',title,destination:'server',serverId});
  }
  function backupFailed(serverId,message){
    const prefix=`${nameOf(serverId)} backup failed`;
    const detail=typeof message==='string'?message.replace(/^Failed: /,'').replace(/[\u0000-\u001f\u007f]/g,' ').trim():'';
    // The whole title must fit the bell and IPC, even for a long world name.
    const room=Math.min(90,160-prefix.length-2);
    const summary=detail.length>room?detail.slice(0,room-1).replace(/[\ud800-\udbff]$/,'')+'…':detail;
    add({id:`backup-failed:${serverId||'server'}:${Date.now()}`,kind:'backup-failed',title:summary?`${prefix}: ${summary}`:prefix,destination:'server',serverId});
  }
  // This PC lost contact while hosting and somebody else took the group's world (see groupWentOnWhileRunning).
  function groupWentOn(serverId,stopped){add({id:`went-on:${serverId}:${Date.now()}`,kind:'server-crashed',title:stopped?`${nameOf(serverId)} stopped here: the group went on without this PC. What was played here is in Backups.`:`Your group went on without this PC. What is played on ${nameOf(serverId)} here is only kept as a backup.`,destination:'server',serverId,merge:'down:'+serverId,better:true});}
  // Events the main process found itself (someone started or stopped hosting the group's world). It announced them
  // already, so the `notify` call here is a duplicate it ignores; the entry, banner and badges are what this adds.
  function post(event){
    if(!event||!text(event.key)||!text(event.title))return;
    add({id:/^[a-z-]+:/.test(event.key)?event.key:'event:'+event.key,notifyKey:event.key,kind:event.kind,title:event.title,body:typeof event.body==='string'?event.body:'',destination:event.destination,serverId:event.serverId,fingerprint:event.fingerprint});
  }
  // Seen = read: opening the world, or Friends, clears the badges for it.
  function seenAt(place){
    let changed=false;
    for(const n of history){
      if(n.read)continue;
      const hit=place?.serverId?n.destination==='server'&&n.serverId===place.serverId:place?.page==='friends'?['friends','hosting'].includes(n.destination):false;
      if(hit){n.read=true;changed=true;}
    }
    if(changed){save();render();}
  }
  function open(n){
    // Server selection can fail or be busy. The dashboard calls seenAt only on arrival.
    if(n.destination!=='server'){n.read=true;save();render();}
    const prefix = n.kind === 'friend-request' ? 'friend:' : n.kind === 'group-invite' ? 'hosting:' : null;
    const requestId = prefix && n.id.startsWith(prefix) ? n.id.slice(prefix.length) : undefined;
    window.dispatchEvent(new CustomEvent('seedhost-notification-open',{detail:{destination:n.destination,serverId:n.serverId,fingerprint:n.fingerprint,requestId}}));
  }
  // Key by entry, not ID: the same event ID can be loaded for a different account.
  const rows=new WeakMap();
  function render(){
    const live=history.filter(active), count=live.length, badge=$('notifications-count');
    if(badge.textContent!==String(count))badge.textContent=String(count);
    badge.classList.toggle('is-important',count>0);badge.classList.toggle('is-empty',count===0);
    $('notifications-open').setAttribute('aria-label',count?`Notifications, ${count} need${count===1?'s':''} you`:'Notifications');
    $('notifications-mark-read').disabled=!history.some(n=>!n.read);
    $('notifications-clear').disabled=!history.length;
    window.seedDashboard?.setNotifyAlerts?.([...new Set(live.filter(n=>n.destination==='server'&&n.serverId).map(n=>n.serverId))]);
    renderBanner(live.filter(n=>!n.shown&&!OWN_PANEL.includes(n.kind)));
    const list=$('notifications-list');
    if(!history.length){
      const li=document.createElement('li');li.className='field-help';li.textContent=scope?'No notifications yet.':'Sign in to see your notification history.';
      list.replaceChildren(li);return;
    }
    // New entries are prepended. Leave existing buttons connected across arrivals, reads and updates.
    history.forEach((n,index)=>{
      let row=rows.get(n);
      if(!row){
        const li=document.createElement('li');li.dataset.notification=n.id;li.dataset.level=n.level;
        const button=document.createElement('button');button.type='button';button.className='text-button';
        button.addEventListener('click',()=>{$('notifications-dialog').close();open(n);});
        const when=document.createElement('p');when.className='field-help';li.append(button,when);
        row={li,button,when};rows.set(n,row);
      }
      const {li,button,when}=row;
      li.className='account-request notification-item'+(n.read?'':' notification-unread')+(active(n)?' notification-important':'');
      if(button.textContent!==n.title)button.textContent=n.title;
      const time=`${n.resolved?'Done':n.read?'Read':'Unread'} · ${new Date(n.at).toLocaleString()}`;
      if(when.textContent!==time)when.textContent=time;
      if(list.children[index]!==li)list.insertBefore(li,list.children[index]??null);
    });
    while(list.children.length>history.length)list.lastElementChild.remove();
  }
  // The banner had its time: everything it stood for ("+2 more" too) stays unread in the bell, without coming back.
  function bannerShown(){for(const n of history)if(active(n)&&!OWN_PANEL.includes(n.kind))n.shown=true;save();render();}
  // A banner that left by itself can still be read in the bell list. Signed out there is no saved history, so it stays
  // there until the app closes.
  function missed(message,serverId){
    const line=typeof message==='string'?message.replace(/\s+/g,' ').trim():'';if(!line)return;
    const about=text(serverId)?{destination:'server',serverId}:{destination:'home'};
    history=[{id:`missed:${Date.now()}:${++missedCount}`,kind:'info',level:levelOf('info'),title:line.length>160?line.slice(0,159)+'…':line,read:false,resolved:false,at:Date.now(),...about},...history].slice(0,MAX);
    save();render();
  }
  const alertBanner=$('notify-banner');
  let bannerFor=null, deferred=false;
  function renderBanner(live){
    const banner=alertBanner;if(!banner)return;
    // Don't move View/Dismiss or replace their target under the pointer or keyboard focus.
    // The bell still updates immediately. Never pin a withdrawn, read or other-account item.
    deferred=live.includes(bannerFor)&&banner.matches(':hover, :focus-within');
    if(deferred)return;
    const top=live[0]||null;bannerFor=top;
    identifyBanner('notify-banner',top);
    if(!top){if(!banner.hidden)banner.hidden=true;return;}
    if($('notify-banner-text').textContent!==top.title)$('notify-banner-text').textContent=top.title;
    const more=live.length-1, moreText=more>0?`+${more} more`:'';
    if($('notify-banner-more').textContent!==moreText)$('notify-banner-more').textContent=moreText;
    $('notify-banner-more').hidden=!more;
    if(banner.dataset.kind!==top.kind)banner.dataset.kind=top.kind;
    if(banner.hidden)banner.hidden=false;
  }
  for(const type of ['mouseleave','focusout'])alertBanner?.addEventListener(type,()=>{
    if(deferred)queueMicrotask(()=>{if(deferred)render();});
  });
  $('notify-banner-view')?.addEventListener('click',()=>{if(bannerFor)open(bannerFor);});
  $('notify-banner-dismiss')?.addEventListener('click',()=>{if(!bannerFor)return;bannerFor.read=true;save();render();});
  // Holding Enter through View must not activate the newly focused Accept button or the next alert.
  document.addEventListener('keydown',event=>{
    if(event.key==='Enter'&&event.repeat&&event.target?.matches?.('#notifications-dialog button,#friend-request-list [data-friend-accept],#hosting-request-list [data-account-accept]'))event.preventDefault();
  },true);
  const notifDialog=$('notifications-dialog');
  function openNotifications(){if(notifDialog.open)return;notifDialog.classList.remove('is-closing');notifDialog.showModal();}
  function closeNotifications(){
    if(!notifDialog.open||notifDialog.classList.contains('is-closing'))return;
    const reduced=document.documentElement.dataset.motion==='reduced'||matchMedia('(prefers-reduced-motion: reduce)').matches;
    const finish=()=>{notifDialog.classList.remove('is-closing');if(notifDialog.open)notifDialog.close();};
    if(reduced){finish();return;}
    notifDialog.classList.add('is-closing');
    const motions=notifDialog.getAnimations?.()||[];
    if(motions.length)Promise.allSettled(motions.map(animation=>animation.finished)).then(finish);else finish();
  }
  $('notifications-open').addEventListener('click',openNotifications);
  $('notifications-close').addEventListener('click',closeNotifications);
  notifDialog.addEventListener('cancel',event=>{event.preventDefault();closeNotifications();});
  notifDialog.addEventListener('pointerdown',event=>{
    if(event.target!==notifDialog)return;
    const bounds=notifDialog.getBoundingClientRect();
    if(event.clientX<bounds.left||event.clientX>bounds.right||event.clientY<bounds.top||event.clientY>bounds.bottom)closeNotifications();
  });
  $('notifications-mark-read').addEventListener('click',()=>{for(const n of history)n.read=true;save();render();});
  // Retain the bounded event IDs: clearing history must not rediscover the same waiting requests next poll.
  $('notifications-clear').addEventListener('click',()=>{history=[];save();render();});
  function captureFailure(){const generation=accountGeneration;return (method,serverId)=>{if(accountGeneration===generation)failure(method,serverId);};}

  // App settings → Notifications. The main process keeps them, since it shows the Windows notifications.
  const switches={windows:$('notify-windows'),sound:$('notify-sound')};
  let settings=null, loading=false, saving=false, edits={};
  function renderSettings(){
    for(const [key,input] of Object.entries(switches))if(input){
      input.disabled=!settings;
      if(settings)input.checked=edits[key]??settings[key];
    }
  }
  async function loadSettings(){
    if(settings||loading||typeof window.seedhost?.call!=='function')return;
    loading=true;
    try{
      const value=await window.seedhost.call('notifySettings');
      if(typeof value?.windows==='boolean'&&typeof value.sound==='boolean')settings={windows:value.windows,sound:value.sound};
    }catch{ /* Retry when App settings is opened again. */ }
    finally{loading=false;renderSettings();}
    if(!settings&&window.seedNav?.current()==='settings')window.seedToast?.('Couldn’t load notifications. Reopen App settings to retry.','error');
  }
  async function saveSettings(key){
    if(!settings)return;
    edits[key]=switches[key].checked;
    if(saving)return;
    saving=true;
    // Only replay switches actually edited during a pending save, never its rejected values.
    while(Object.keys(edits).length){
      const next={...settings,...edits};edits={};
      try{
        const saved=await window.seedhost.call('saveNotifySettings',next);
        if(saved?.windows!==next.windows||saved?.sound!==next.sound)throw Error('Unconfirmed notification settings');
        settings=next;
      }catch{window.seedToast?.('Couldn’t save notification settings','error');}
      renderSettings();
    }
    saving=false;
  }
  for(const [key,input] of Object.entries(switches))input?.addEventListener('change',()=>{void saveSettings(key);});
  window.addEventListener('seedhost-page-changed',()=>{if(window.seedNav?.current()==='settings')void loadSettings();});
  renderSettings();void loadSettings();
  window.seedNotifications=Object.freeze({setAccount,requests,servers,failure,crash,captureFailure,keepOnline,handoff,backupFailed,portMoved,groupWentOn,post,bannerShown,missed,seen:seenAt,kinds:()=>({...KINDS}),levelOf});render();
})();
