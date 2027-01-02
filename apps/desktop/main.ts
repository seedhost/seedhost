import { inPlainWords, keyStoreMissing } from '../../src/core/plain-errors.js';
import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, nativeImage, nativeTheme, net, Notification, powerMonitor, safeStorage, session, shell, Tray } from 'electron';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { appendFile, lstat, mkdir, mkdtemp, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { durableWriteJson } from '../../src/core/atomic-fs.js';
import { loadAccountServiceConfig } from '../../src/core/account-service-config.js';
import { AccountIntegration } from '../../src/core/account-integration.js';
import { directoryRouteFallback } from '../../src/core/directory-relay.js';
import { setPeerRouteFallback } from '../../src/core/peer-transport.js';
import { PlayitIntegration } from '../../src/core/playit.js';
import { deleteEmptyPlayitAgent, playitApi, probeMinecraft, probeMinecraftDetailed } from '../../src/core/playit-network.js';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SeedHostApplication } from '../../src/core/application.js';
import { loadIdentity } from '../../src/core/identity-store.js';
import { validateCall } from '../../src/core/ipc-policy.js';
import { buildIssueReportUrl, type IssueReportInput } from '../../src/core/issue-report.js';
import { decodeInvite, previewInvite } from '../../src/core/invites.js';
import { extractProtocolUrlFromArgv, parseGroupJoinLink, parsePremiumReturnDeepLink, type GroupJoinLinkPreview } from '../../src/core/deep-link.js';
import { HANDOFF_FOLDER, forgetWorldHandoff, parseWorldHandoffLink, readWorldHandoff } from '../../src/core/world-handoff.js';
import { applicationMenuTemplate } from './menu.js';
import { ServerSetupClient, discoverJava, probeJava, type CreateServerInput, type ServerLoader } from '../../src/core/server-setup.js';
import type { SimpleProfileInput } from '../../src/core/java-arguments.js';
import type { ModLoader, ModSearchFilters, ModSide, ModSort } from '../../src/core/modrinth.js';
import { onboardingChecks } from '../../src/core/onboarding.js';
import { AlwaysOnHost } from '../../src/core/always-on.js';
import { Updater } from '../../src/core/updater.js';
import { dataLocationFile, planProfileMove, readDataLocationSync, relocateProfileData } from '../../src/core/profile-relocation.js';
import { GroupHelpers } from './group-helpers.js';
import { KeepOnlineService } from '../../src/core/keep-online-service.js';
import { createFriendAlerts, paintBadge } from './friend-alerts.js';
import { createKeepOnlineAlerts } from './keep-online-alerts.js';
import { createFocusAssistProbe, createNotifyCenter, hostingTransitions, type NotifyEvent } from './notify-center.js';
import { InlineHandoffConsent } from './inline-consent.js';
import { PerServerPublicAddresses, playitClaim } from '../../src/core/public-address.js';
import { playitCleanupNotice } from '../../src/core/playit-cleanup.js';
import { AddressHealthMonitor, OldAddressChoices, addressHealthView, deletedOwnStatus, groupHealthTargets, removeOldAddress } from '../../src/core/address-health.js';
import { GroupSharedAddress, sharedJoinRecord, type SharedAddressStatus } from '../../src/core/group-address.js';
import { closeWindowsProbe } from '../../src/core/windows-probe.js';
import type { LauncherId } from '../../src/core/launchers.js';
import { warmWindowsServerWriter } from '../../src/core/windows-server-writer.js';
import { inspectMrpack } from '../../src/core/mrpack.js';
import { resolveImportTarget } from '../../src/core/server-zip.js';
import { PlayerHeadCache } from '../../src/core/player-heads.js';
import type { ServerHostingPrefsPatch } from '../../src/core/hosting-prefs.js';
import { PremiumClient } from '../../src/core/premium-client.js';
import { keepGroupInCloud } from '../../src/core/cloud-group-setup.js';
import { uploadServerSnapshotToCloud, downloadCloudSnapshotToFolder } from '../../src/core/cloud-sync.js';
import { EngineerSessions } from '../../src/core/engineer-sessions.js';
import type { ModularSelection } from '../../src/premium/plans.js';
const setupLinks: Record<string,string> = Object.freeze({
  eula:'https://www.minecraft.net/en-us/eula',
  java:'https://adoptium.net/temurin/releases/',
  fabric:'https://fabricmc.net/use/server/',
  paper:'https://papermc.io/software/paper',
  purpur:'https://purpurmc.org/',
  neoforge:'https://neoforged.net/',
  forge:'https://files.minecraftforge.net/',
  modrinth:'https://modrinth.com/',
  relay:'https://github.com/seedhost/seedhost/blob/main/docs/relay.md',
  // playit turns an agent off when the account has more agents than its plan allows: this is where to remove some.
  'playit-agents':'https://playit.gg/account/agents',
});
const pickedMrpacks = new Map<string, string>();
/** Server .zip files the person picked or dropped, by one-time token: the page never sends a path to import. */
type PendingImport = { path: string; stamp: string; selectedFile?: string };
const pickedServerZips = new Map<string, PendingImport>();
// Server folders chosen or dropped for import, by one-time token: the page never sees or sends a path back.
const pickedServerFolders = new Map<string, PendingImport>();
async function inspectImport(file: string, kind: 'folder' | 'zip', selectedFile?: string): Promise<PendingImport> {
  const info = await lstat(file, { bigint: true }).catch(() => null);
  if (!info || !(kind === 'folder' ? info.isDirectory() : info.isFile())) throw new Error('Choose the server ' + (kind === 'zip' ? '.zip' : 'folder') + ' again before importing.');
  const stamp = [info.dev, info.ino, info.birthtimeNs, info.size, info.mtimeNs, info.ctimeNs];
  if (selectedFile && selectedFile !== file) {
    const leaf = await lstat(selectedFile, { bigint: true }).catch(() => null);
    if (!leaf?.isFile()) throw new Error('Choose the server folder again before importing.');
    stamp.push(leaf.dev, leaf.ino, leaf.birthtimeNs, leaf.size, leaf.mtimeNs, leaf.ctimeNs);
  }
  return { path: file, stamp: stamp.join(':'), selectedFile };
}
async function checkedImport(picked: PendingImport | undefined, kind: 'folder' | 'zip') {
  if (!picked || (await inspectImport(picked.path, kind, picked.selectedFile)).stamp !== picked.stamp) return null;
  return picked.path;
}
const pickedLocations = new Map<string, string>();
function registerPickedLocation(folder: string): string {
  for (const [existingToken, existingFolder] of pickedLocations.entries()) {
    if (existingFolder === folder) return existingToken;
  }
  const token = randomUUID();
  if (pickedLocations.size >= 32) { const oldest = pickedLocations.keys().next().value; if (oldest) pickedLocations.delete(oldest); }
  pickedLocations.set(token, folder);
  return token;
}
function resolvePickedLocation(token: string): string {
  const folder = pickedLocations.get(token);
  if (!folder) throw new Error('Choose that folder again before continuing.');
  return folder;
}
let window:BrowserWindow;let tray:Tray;let backend:SeedHostApplication;let helpers:GroupHelpers;let publicAddress:PerServerPublicAddresses;let keepOnline:KeepOnlineService|undefined;
let premiumClient:PremiumClient;let agentHelper:EngineerSessions;
/** Signs Premium in as the SeedHost account this PC uses (or out, when the account signs out). Null, or why it could not. */
let linkPremium:(change?:'login'|'logout',username?:string|null)=>Promise<string|null>=async()=>null;
/** Requests to keep a group online (banner, badges, notification): the last list read, and a fresh read. */
let keepOnlineRequests:Awaited<ReturnType<KeepOnlineService['requests']>>=[];let keepOnlineRequestsAt=0;let refreshKeepOnlineRequests:(()=>Promise<typeof keepOnlineRequests>)|undefined;let quitAllowed=false;let quitting=false;
let appNotice:string|null=null;let appNoticeAction:{notice:string;page:'playit-agents'}|null=null;const incomingHandoff=new InlineHandoffConsent();
// Address health: deleted playit addresses are noticed while the app is open, and old addresses can be removed.
let addressHealth:AddressHealthMonitor|undefined;let oldAddressChoices:OldAddressChoices|undefined;let retryOldAddressRemovals:(()=>Promise<void>)|undefined;
let removeOldAddressNow:((serverId:string)=>Promise<{removed:boolean;agentRetired:boolean}>)|undefined;const leftoverLookups=new Set<string>();
// playit.gg's one-time approval opens inside SeedHost: a sandboxed window with its own cookie jar, no preload and
// no Node, that closes itself once playit hands over the agent key. Only playit's exact claim URL is ever loaded first.
// Only the existing playit approval session can authorize account cleanup. No renderer IPC or cookie export.
const deleteEmptyAgent = (id:string) => deleteEmptyPlayitAgent(id, (url, options) =>
  session.fromPartition('persist:playit-approval').fetch(url, options));
const PLAYIT_CLAIM=/^https:\/\/playit\.gg\/claim\/[a-f0-9]{10}$/;
// Every playit approval has its own window, keyed by its claim URL: one flow (this PC's own address, a group's
// address) can never take over, reload or close another flow's window.
const playitWindows=new Map<string,{win:BrowserWindow;onClosed:(()=>void)|null;watch:NodeJS.Timeout|null}>();
let traceRoot:string|null=null;
/** Approval steps, one line each, in <profile>/logs/playit-approval.log (bounded; never keys or full claim codes). */
function traceApproval(line:string):void{
  if(!traceRoot)return;
  const file=path.join(traceRoot,'logs','playit-approval.log'),text=new Date().toISOString()+' '+line.replace(/[a-fA-F0-9]{32,}/g,'[redacted]').replace(/claim\/[a-f0-9]{10}/g,'claim/…').slice(0,400)+'\n';
  void (async()=>{
    await mkdir(path.dirname(file),{recursive:true});
    const size=await stat(file).then(info=>info.size).catch(()=>0);
    if(size>256*1024)await rename(file,file+'.1').catch(()=>undefined);
    await appendFile(file,text);
  })().catch(()=>undefined);
}
function showPlayitApproval(url:string,options:{onClosed?:()=>void}={}):void{
  if(!PLAYIT_CLAIM.test(url))return;
  const open=playitWindows.get(url);
  if(open&&!open.win.isDestroyed()){if(open.win.isMinimized())open.win.restore();open.win.focus();return;}
  const win=new BrowserWindow({width:520,height:760,minWidth:420,minHeight:560,parent:window,title:'Sign in to playit.gg · SeedHost',autoHideMenuBar:true,backgroundColor:'#0d1117',show:false,
    webPreferences:{partition:'persist:playit-approval',sandbox:true,contextIsolation:true,nodeIntegration:false,webviewTag:false,spellcheck:false}});
  const entry={win,onClosed:options.onClosed??null,watch:null as NodeJS.Timeout|null};
  playitWindows.set(url,entry);
  const ses=win.webContents.session;
  ses.setPermissionRequestHandler((_wc,_permission,callback)=>callback(false));
  ses.setPermissionCheckHandler(()=>false);
  // Sign-in may hop through playit's login providers; anything that isn't https stays out, popups load in place.
  win.webContents.on('will-navigate',(event,target)=>{if(!/^https:\/\//.test(target))event.preventDefault();});
  win.webContents.setWindowOpenHandler(({url:target})=>{if(/^https:\/\//.test(target))void win.loadURL(target);return {action:'deny'};});
  win.webContents.on('will-attach-webview',event=>event.preventDefault());
  win.webContents.on('did-navigate-in-page',(_event,target)=>{try{traceApproval('approval window shows '+new URL(target).pathname.replace(/[0-9a-f-]{36}/g,'<id>'));}catch{/* ignore */}});
  win.once('ready-to-show',()=>win.show());
  win.on('closed',()=>{
    if(playitWindows.get(url)?.win!==win)return;
    playitWindows.delete(url);
    if(entry.watch)clearInterval(entry.watch);
    if(entry.onClosed){traceApproval('approval window closed by the user or the page');entry.onClosed();}
  });
  traceApproval(options.onClosed?'group approval window opened':'approval window opened for this PC');
  void win.loadURL(url);
  // This PC's own address: close its window as soon as its approval step ended (the main window shows the result).
  if(!options.onClosed)entry.watch=setInterval(()=>{
    if(!publicAddress||win.isDestroyed())return;
    if(!publicAddress.approvalActive(url)){if(!win.isDestroyed())win.close();window?.focus();}
  },1000);
}
/** A flow that opened its own approval window closes it once its approval step ended (approved, declined, failed). */
function closePlayitApproval(url:string):void{
  const open=playitWindows.get(url);
  if(!open||open.win.isDestroyed())return;
  open.onClosed=null;open.win.close();window?.focus();
}
async function openPlayitApprovalWhenReady(read:()=>{state:string;approveUrl:string|null},attempts=12):Promise<void>{
  const budgetMs=attempts*250;
  const deadline=Date.now()+budgetMs;
  for(;;){
    const status=read();
    if(status.state==='approve'&&status.approveUrl){showPlayitApproval(status.approveUrl);return;}
    if(!['starting','downloading','off'].includes(status.state))return;
    if(Date.now()>=deadline)return;
    await new Promise(resolve=>setTimeout(resolve,Math.min(60,Math.max(1,deadline-Date.now()))));
  }
}
let holderEndpointPublished:{serverId:string;address:string;verifiedAt:number}|null=null;
// Display name; the profile folder below is SeedHost (or --profile-root).
// Linux keyrings file the encryption key for saved secrets under this name, so it stays as it was there.
app.setName(process.platform==='linux'?'Seed Hosting':'SeedHost');
// A stable Windows AppUserModelID keeps the taskbar button, jump list and notifications attached to SeedHost.
if(process.platform==='win32')app.setAppUserModelId('com.seedhost.SeedHost');
const profileArgument=process.argv.find(a=>a.startsWith('--profile-root='));
const restartedAfterUpdate=process.argv.includes('--updated');
if(process.argv.includes('--update-failed'))appNotice='The update couldn’t finish. Check the app version in Settings before trying again.';
if(process.argv.includes('--location-failed'))appNotice='SeedHost couldn’t move its data. Nothing was changed; check the new folder and free space, then try again.';
const startMinimized=process.argv.includes('--minimized')&&!restartedAfterUpdate;
interface PendingGroupInviteEntry {
  token: string;
  source: 'protocol' | 'clipboard' | 'paste';
  preview: GroupJoinLinkPreview;
}
const pendingInviteTokens = new Map<string, PendingGroupInviteEntry>();
const dismissedInviteCodes = new Set<string>();
let queuedProtocolInviteToken: string | null = null;
function inviteClientView(entry: PendingGroupInviteEntry) {
  return {
    token: entry.token,
    source: entry.source,
    relayName: entry.preview.relayName,
    world: entry.preview.world,
    from: entry.preview.from,
    host: entry.preview.host,
    port: entry.preview.port,
    relayFingerprint: entry.preview.relayFingerprint,
    expiresAt: entry.preview.expiresAt,
    expired: entry.preview.expired,
  };
}
function registerGroupInvite(preview: GroupJoinLinkPreview, source: 'protocol' | 'clipboard' | 'paste'): PendingGroupInviteEntry {
  for (const existing of pendingInviteTokens.values()) {
    if (existing.preview.code === preview.code) {
      existing.source = source;
      existing.preview = preview;
      return existing;
    }
  }
  while (pendingInviteTokens.size >= 16) {
    const oldest = pendingInviteTokens.keys().next().value;
    if (oldest) pendingInviteTokens.delete(oldest); else break;
  }
  const entry: PendingGroupInviteEntry = { token: randomUUID(), source, preview };
  pendingInviteTokens.set(entry.token, entry);
  return entry;
}
function captureGroupDeepLink(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  const parsed = parseGroupJoinLink(rawUrl);
  if (!parsed) return false;
  dismissedInviteCodes.delete(parsed.code);
  const entry = registerGroupInvite(parsed, 'protocol');
  queuedProtocolInviteToken = entry.token;
  if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
    if (!backend || !backend.isOwnOrJoinedGroup(parsed.relayFingerprint)) {
      window.webContents.send('seedhost:event', { type: 'group-invite-link', invite: inviteClientView(entry) });
    }
  }
  return true;
}
/** The singleplayer world currently being previewed stays ahead of later links until resolved. */
const queuedWorldHandoffs = new Map<string, { stamp?: string; busy: boolean }>();
const retiredWorldHandoffs = new Set<string>();
const HANDOFF_CHANGED = 'This world changed. In Minecraft, press the SeedHost button again.';
function notifyWorldHandoff(): void {
  if (!queuedWorldHandoffs.size || !window || window.isDestroyed() || window.webContents.isDestroyed()) return;
  try { window.webContents.send('seedhost:event', { type: 'world-handoff' }); }
  catch { /* The window closed. Its replacement asks for pendingWorldHandoff on startup. */ }
}
async function inspectWorldHandoff(token: string) {
  const world = await readWorldHandoff(handoffDir, token, Date.now(), true);
  const level = await lstat(path.join(world.worldDir, 'level.dat'), { bigint: true }).catch(() => null);
  if (!level?.isFile() || !level.size) throw new Error(HANDOFF_CHANGED);
  const stamp = JSON.stringify(world) + `:${level.dev}:${level.ino}:${level.size}:${level.mtimeNs}:${level.ctimeNs}`;
  return { world, stamp };
}
async function worldHandoffView() {
  for (const [token, entry] of queuedWorldHandoffs) {
    if (entry.busy) return null;
    try {
      const { world, stamp } = await inspectWorldHandoff(token);
      if (queuedWorldHandoffs.get(token) !== entry || entry.busy) return null;
      if (entry.stamp && entry.stamp !== stamp) throw new Error(HANDOFF_CHANGED);
      entry.stamp = stamp;
      return { token, name: world.worldName, gameVersion: world.gameVersion, mods: world.mods.length };
    } catch (error) {
      if (queuedWorldHandoffs.get(token) !== entry || entry.busy) return null;
      queuedWorldHandoffs.delete(token);
      if (!queuedWorldHandoffs.size) return { token, error: String((error as Error).message).slice(0, 300) };
    }
  }
  return null;
}
async function retireWorldHandoff(token: string) {
  // Invalidate synchronously: duplicate OS deliveries can arrive while the file is being removed.
  queuedWorldHandoffs.delete(token);
  retiredWorldHandoffs.add(token);
  if (retiredWorldHandoffs.size > 64) retiredWorldHandoffs.delete(retiredWorldHandoffs.values().next().value!);
  await forgetWorldHandoff(handoffDir, token);
  notifyWorldHandoff();
}
async function importPreviewedWorld(token: string, name: string, eulaAccepted: boolean) {
  const entry = queuedWorldHandoffs.get(token);
  if (!entry?.stamp || entry.busy) throw new Error('This world is no longer waiting for import.');
  entry.busy = true;
  try {
    const { world, stamp } = await inspectWorldHandoff(token);
    if (stamp !== entry.stamp) throw new Error(HANDOFF_CHANGED);
    const created = await backend.importSingleplayerWorld(world, { name, eulaAccepted });
    await retireWorldHandoff(token);
    return created;
  } finally { entry.busy = false; }
}
function captureProtocolDeepLink(rawUrl: string | null | undefined): boolean {
  if (!rawUrl) return false;
  const premiumReturn = parsePremiumReturnDeepLink(rawUrl);
  if (premiumReturn) {
    if (window && !window.isDestroyed() && !window.webContents.isDestroyed()) {
      window.webContents.send('seedhost:event', { type: 'premium-return', ...premiumReturn });
    }
    return true;
  }
  const handoff = parseWorldHandoffLink(rawUrl);
  if (handoff) {
    if (retiredWorldHandoffs.has(handoff) || queuedWorldHandoffs.has(handoff)) return true;
    if (queuedWorldHandoffs.size >= 16) return false;
    queuedWorldHandoffs.set(handoff, { busy: false });
    notifyWorldHandoff();
    return true;
  }
  return captureGroupDeepLink(rawUrl);
}
captureProtocolDeepLink(extractProtocolUrlFromArgv(process.argv));
const defaultRoot=path.join(app.getPath('appData'),'SeedHost');
const movedRoot=profileArgument?null:readDataLocationSync(defaultRoot);
const root=profileArgument?path.resolve(profileArgument.slice('--profile-root='.length)):(movedRoot??defaultRoot);
app.setPath('userData',root);
// The mod can't know that the app's data was moved, so requests always arrive in the default folder.
const handoffDir=path.join(profileArgument?root:defaultRoot,HANDOFF_FOLDER);
function acquireSingleInstanceAfterUpdate():boolean{
  if(!restartedAfterUpdate)return false;
  // Right after an in-app update swap, the exiting instance's OS lock may still be releasing.
  const lockWait=new Int32Array(new SharedArrayBuffer(4));
  for(let attempt=0;attempt<24;attempt++){
    Atomics.wait(lockWait,0,0,250);
    if(app.requestSingleInstanceLock())return true;
  }
  return false;
}
function syncLoginItem(startAtLogin:boolean,startMinimizedToTray:boolean):void{
  // Never mutate real OS login items when running an isolated test/preview profile or unpacked dev build.
  if(profileArgument||!app.isPackaged)return;
  if(process.platform!=='win32'&&process.platform!=='darwin')return;
  try{
    app.setLoginItemSettings({
      openAtLogin:startAtLogin,
      ...(process.platform==='win32'?{args:startMinimizedToTray?['--minimized']:[]}:{openAsHidden:startMinimizedToTray}),
    });
  }catch(error){
    console.log('Login item sync skipped: '+String((error as Error)?.message??error).slice(0,200));
  }
}
// Run from its source folder (the Linux install: electron dist/apps/desktop/main.js), Electron can't find the app's
// package.json and reports 0.0. Take the version from the repository's package.json before anything reads it.
if(!app.isPackaged){try{const version=JSON.parse(readFileSync(fileURLToPath(new URL('../../../package.json',import.meta.url)),'utf8')).version;if(typeof version==='string'&&/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(version))app.getVersion=()=>version;}catch{/* keep Electron's own answer */}}
const html=fileURLToPath(new URL('../../../apps/desktop/index.html',import.meta.url));
const rendererUrl=pathToFileURL(html).href;
let windowDown=false;
function show(){if(window&&!window.isDestroyed()){if(windowDown){windowDown=false;window.reload();}if(window.isMinimized())window.restore();window.show();window.focus();}}
const WINDOW_THEME_BG = Object.freeze({ dark: '#11181B', light: '#F6F7F6' });
let savedWindowTheme: 'dark' | 'light' | 'system' = 'dark';
function resolveWindowBackground(theme: 'dark' | 'light' | 'system'): string {
  const effective = theme === 'system' ? (nativeTheme.shouldUseDarkColors ? 'dark' : 'light') : theme;
  return WINDOW_THEME_BG[effective];
}
function readWindowTheme(dir: string): 'dark' | 'light' | 'system' {
  try {
    const raw = JSON.parse(readFileSync(path.join(dir, 'window-theme.json'), 'utf8'));
    if (raw?.theme === 'dark' || raw?.theme === 'light' || raw?.theme === 'system') return raw.theme;
  } catch { /* Default to dark when no theme preference has been saved yet. */ }
  return 'dark';
}
function saveWindowTheme(dir: string, theme: 'dark' | 'light' | 'system'): void {
  savedWindowTheme = theme;
  try {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path.join(dir, 'window-theme.json'), JSON.stringify({ theme }), 'utf8');
  } catch { /* Best-effort preference persistence only. */ }
  if (window && !window.isDestroyed()) window.setBackgroundColor(resolveWindowBackground(theme));
}
// Borderless = the frameless window; fullscreen = the window owning the whole display, taskbar hidden.
// Electron 44 on Windows emits the native fullscreen events but isFullScreen() stays
// false without WS_THICKFRAME. Track confirmed transitions, not button presses.
let windowsFullscreen = false;
function windowState(){
  const fullScreen = process.platform === 'win32' ? windowsFullscreen : window.isFullScreen();
  return {fullScreen, maximized:window.isMaximized()};
}
async function confirm(message:string,detail:string,action='Continue'):Promise<boolean>{return (await dialog.showMessageBox(window,{type:'question',message,detail,buttons:['Cancel',action],defaultId:0,cancelId:0,noLink:true})).response===1;}
async function confirmForceStop(serverId:string,attemptId:string):Promise<boolean>{
  if(!await confirm('Force stop the stuck server?',
    'The server did not finish shutting down. Recent changes may be lost. SeedHost will retain the current files and last verified backup, but will not publish this as a clean save. Choose Cancel to keep waiting.', 'Force stop'))return false;
  await backend.forceStopServer(serverId,attemptId);
  publicAddress?.invalidateVerification(serverId);
  return true;
}
async function quit():Promise<boolean>{
  if(quitting)return false;quitting=true;
  try{
    if(!backend){incomingHandoff.close();app.releaseSingleInstanceLock?.();if(typeof tray!=='undefined'&&tray&&!tray.isDestroyed?.())tray.destroy();quitAllowed=true;app.quit();return true;}
    const state=await backend.getState();
    if(state.busy){show();appNotice='An operation is still in progress. Wait until it completes before quitting.';return false;}
    if(state.server?.processAlive)show();
    if(state.server?.stopRecovery&&!await confirmForceStop(state.server.id,state.server.stopRecovery.attemptId))return false;
    incomingHandoff.close();await keepOnline?.close().catch(()=>undefined);
    try{await backend.close();}catch(error){resumeKeepOnline();throw error;}
    // The world is saved and stopped: an address that doesn't close cleanly can't keep the app open.
    await publicAddress?.close().catch(error=>console.error('Closing the public address failed',error));await helpers?.closeAll().catch(error=>console.error('Closing the group helpers failed',error));
    // Release the single-instance lock and tray before quitting so an update relaunch can take over cleanly.
    app.releaseSingleInstanceLock?.();
    if(typeof tray!=='undefined'&&tray&&!tray.isDestroyed?.())tray.destroy();
    quitAllowed=true;app.quit();
    setTimeout(()=>{app.exit?.(0);},3000).unref();
    return true;
  }catch(e){show();appNotice='Could not quit safely: '+String(e).slice(0,300);return false;}
  finally{quitting=false;}
}
/** A refused Quit leaves the app running, so the groups this PC keeps online come back too. */
function resumeKeepOnline():void{
  const service=keepOnline;if(!service||process.env.SEEDHOST_TEST_LOOPBACK==='1')return;
  void service.restore().catch(()=>undefined).finally(()=>{if(!quitAllowed)service.start();});
}
/**
 * The window stopped and could not be loaded again. A running server doesn't need it: players stay on, and opening the
 * app again (tray or shortcut) loads the window. With nothing running, the app closes the way Quit does.
 */
async function windowLost(title:string,text:string):Promise<void>{
  windowDown=true;
  if(backend?.needsSafeStop){
    const {response}=await dialog.showMessageBox({type:'warning',title,message:title,detail:text+' Your server keeps running. Open SeedHost again from the tray or its shortcut to get the window back.',buttons:['Open SeedHost','Later'],defaultId:0,cancelId:1}).catch(()=>({response:1}));
    if(response===0)show();
    return;
  }
  try{dialog.showErrorBox(title,text+' Reopen SeedHost; if it keeps happening, report it from Settings → Help.');}catch{/* No display available. */}
  if(!await quit()){quitAllowed=true;app.quit();}
}
/**
 * Windows is shutting down, restarting or signing out while a server runs. Without this it ends Minecraft at once and
 * everything since the last autosave is lost. Windows is asked to wait (it shows that SeedHost is still closing),
 * the world is saved like with Quit, and the shutdown goes on by itself when the app has closed.
 */
let savingForShutdown=false;
async function saveForShutdown():Promise<void>{
  if(savingForShutdown)return;savingForShutdown=true;
  try{
    // A start, a backup or a copy that is running finishes first; Quit refuses while one does.
    for(let waited=0;!quitAllowed&&waited<600;waited++){
      if(!quitting&&!(await backend.getState()).busy){if(await quit())return;if(!(await backend.getState()).busy)return;}
      await new Promise(resolve=>setTimeout(resolve,500));
    }
  }catch(error){console.error('Saving for the Windows shutdown failed',error);}
  finally{savingForShutdown=false;}
}
/** Alt+F4 and the taskbar's Close do what the close button is set to; only the window knows that setting. */
let closeAnswer:NodeJS.Timeout|undefined;
function closeRequested():void{
  clearTimeout(closeAnswer);
  closeAnswer=setTimeout(()=>{if(!window.isDestroyed())window.hide();},1500); // The window does not answer: keep running in the tray.
  window.webContents.send('seedhost:event',{type:'close-requested'});
}
/** Move the entire profile to another drive only while idle, verify the copy, then reopen from the new folder. */
let movingData=false;
async function moveDataLocation():Promise<{started:true}|null>{
  if(movingData)throw new Error('SeedHost is already moving its data.');
  if(!backend)throw new Error('SeedHost is still starting.');
  movingData=true;
  try {
    const current=await backend.getState();
    if(current.busy||current.server?.processAlive||current.server?.stopRecovery||(current.servers||[]).some(entry=>['running','starting','stopping'].includes(entry.state))||Boolean((current as {incomingHandoff?: unknown}).incomingHandoff))throw new Error('Stop your server and wait for current work to finish before moving SeedHost’s data.');
    const picked=await dialog.showOpenDialog(window,{title:'Move SeedHost data to an empty folder',buttonLabel:'Move here',properties:['openDirectory','createDirectory']});
    if(picked.canceled||!picked.filePaths[0]){movingData=false;return null;}
    const target=path.resolve(picked.filePaths[0]);
    await planProfileMove(root,target,defaultRoot);
    const baseArgs=process.argv.slice(1).filter(arg=>!arg.startsWith('--profile-root=')&&!['--updated','--update-failed','--location-failed','--minimized'].includes(arg));
    incomingHandoff.close();await keepOnline?.close().catch(()=>undefined);
    try{await backend.close();}catch(error){resumeKeepOnline();throw error;}
    await publicAddress?.close();await helpers?.closeAll();
    try{await relocateProfileData(root,target,defaultRoot);}
    catch(error){
      console.error('Data move failed',error);
      movingData=false;
      app.releaseSingleInstanceLock?.();if(typeof tray!=='undefined'&&tray&&!tray.isDestroyed?.())tray.destroy();
      quitAllowed=true;app.relaunch({args:[...baseArgs,...(profileArgument?['--profile-root='+root]:[]),'--location-failed']});app.exit(0);return null;
    }
    app.releaseSingleInstanceLock?.();if(typeof tray!=='undefined'&&tray&&!tray.isDestroyed?.())tray.destroy();
    // The new folder is in the data location file. Only an isolated profile is named on the command line: that also
    // switches off accounts, friends and Premium.
    quitAllowed=true;app.relaunch({args:[...baseArgs,...(profileArgument?['--profile-root='+target]:[])]});app.exit(0);
    return {started:true};
  } catch(error) { movingData=false; throw error; }
}
if(!app.requestSingleInstanceLock()&&!acquireSingleInstanceAfterUpdate()){app.quit();}else{
  app.on('open-url',(event,url)=>{event.preventDefault();captureProtocolDeepLink(url);show();});
  app.on('second-instance',(_event,argv)=>{captureProtocolDeepLink(extractProtocolUrlFromArgv(argv));show();});
  app.on('before-quit',event=>{if(!quitAllowed){event.preventDefault();void quit();}});
  app.on('will-quit',()=>{closeWindowsProbe();});
  app.whenReady().then(async()=>{
    // Register the seedhost:// protocol only for packaged non-test profiles so dev/test runs never mutate OS registry.
    if(app.isPackaged&&!profileArgument){try{app.setAsDefaultProtocolClient('seedhost');}catch{/* best-effort protocol registration */}}
    // Tells the SeedHost mod that this app understands its links: an older app would open and do nothing.
    if(app.isPackaged||profileArgument||process.env.SEEDHOST_LAUNCHER)try{
      await mkdir(handoffDir,{recursive:true});
      if((await lstat(handoffDir)).isDirectory()){
        await durableWriteJson(path.join(handoffDir,'app.json'),{format:1,version:app.getVersion()});
        void forgetWorldHandoff(handoffDir,null);
      }
    }catch{/* the mod then asks for an update */}
    if(!safeStorage.isEncryptionAvailable())throw new Error(keyStoreMissing(process.platform));
    let publicSelectionEpoch=0;
    const selectionEpochNow=()=>publicSelectionEpoch;
    const image=nativeImage.createFromPath(fileURLToPath(new URL('../../../apps/desktop/icon.png',import.meta.url)));
    if(image.isEmpty())throw new Error('App icon could not be loaded');
    // Windows uses the multi-size ICO for the tray and the window; a single scaled PNG can leave a
    // blank document icon in the notification area.
    let shellIcon=image;
    if(process.platform==='win32'){
      const ico=nativeImage.createFromPath(fileURLToPath(new URL('../../../apps/desktop/icon.ico',import.meta.url)));
      if(!ico.isEmpty())shellIcon=ico;
    }
    // Start hidden with the saved theme's canvas colour and show on ready-to-show so no white/wrong-theme frame flashes.
    savedWindowTheme = readWindowTheme(root);
    // On Windows the native thick frame paints an extra line outside the renderer.
    window=new BrowserWindow({width:1280,height:820,minWidth:960,minHeight:660,title:'SeedHost',icon:shellIcon,frame:false,thickFrame:false,fullscreen:false,resizable:true,fullscreenable:true,backgroundColor:resolveWindowBackground(savedWindowTheme),show:false,webPreferences:{preload:fileURLToPath(new URL('./preload.cjs',import.meta.url)),nodeIntegration:false,contextIsolation:true,sandbox:true}});
    if(process.platform==='win32')window.setIcon(shellIcon);
    nativeTheme.on('updated', () => {
      if (savedWindowTheme === 'system' && window && !window.isDestroyed()) window.setBackgroundColor(resolveWindowBackground('system'));
    });
    window.webContents.setWindowOpenHandler(()=>({action:'deny'}));
    window.webContents.on('will-navigate',event=>event.preventDefault());
    window.on('close',event=>{if(!quitAllowed){event.preventDefault();closeRequested();}});
    if(process.platform==='win32')window.on('query-session-end',event=>{
      if(quitAllowed||!backend?.needsSafeStop)return;
      event.preventDefault();show(); // Windows only waits for an app whose window can be seen.
      void saveForShutdown();
    });
    let rendererRecoveryAttempted = false, startupCompleted = false;
    window.webContents.on('did-finish-load',()=>{rendererRecoveryAttempted=false;});
    window.webContents.on('render-process-gone',(_event,details)=>{
      if(details.reason==='clean-exit')return;
      console.error('SeedHost renderer stopped',details);
      if(!rendererRecoveryAttempted&&!window.isDestroyed()){rendererRecoveryAttempted=true;window.reload();return;}
      void windowLost('SeedHost window stopped','The interface stopped unexpectedly.');
    });
    window.webContents.on('did-fail-load',(_event,code,description,_url,isMainFrame)=>{
      if(!startupCompleted||!isMainFrame||code===-3)return;
      console.error('SeedHost window failed to load',code,description);
      void windowLost('SeedHost could not open its window',`${description||'Unknown error'} (${code}).`);
    });
    if(app.isPackaged)window.webContents.on('devtools-opened',()=>window.webContents.closeDevTools());
    const pushToRenderer=(payload:unknown)=>{if(window&&!window.isDestroyed()&&!window.webContents.isDestroyed())window.webContents.send('seedhost:event',payload);};
    const pushWindowState=()=>pushToRenderer({type:'window',state:windowState()});
    // Friend requests and hosting invitations: the count on the tray and taskbar, and a notification while the window is
    // out of sight. Clicking the notification opens Friends at the request.
    const trayIcon=process.platform==='win32'&&shellIcon!==image?shellIcon:image.resize({width:32,height:32,quality:'best'});
    const trayBadgeIcon=nativeImage.createFromBitmap(paintBadge(trayIcon.toBitmap(),trayIcon.getSize().width,trayIcon.getSize().height),trayIcon.getSize());
    const overlayIcon=nativeImage.createFromBitmap(paintBadge(Buffer.alloc(16*16*4,0),16,16),{width:16,height:16});
    const shownNotifications=new Set<Notification>();
    const windowHidden=()=>window.isDestroyed()||!window.isVisible()||window.isMinimized()||!window.isFocused();
    // The one notification system (notify-center.ts): important events only, one Windows notification per event (with
    // its sound) while the window is out of sight, or the in-app sound while it is in view. Settings and the events
    // already announced live in <profile>/notifications.json.
    const notifyFile=path.join(root,'notifications.json');
    const notifyCenter=createNotifyCenter({
      read:async()=>{try{return await readFile(notifyFile,'utf8');}catch{return null;}},
      write:async text=>{const temp=notifyFile+'.'+process.pid+'.tmp';await writeFile(temp,text,'utf8');await rename(temp,notifyFile);},
      windowHidden,
      doNotDisturb:createFocusAssistProbe(),
      notify:(message,options,onClick)=>{
        if(!Notification.isSupported())return false;
        const note=new Notification({title:message.title,body:message.body,icon:image,silent:options.silent});
        shownNotifications.add(note);
        note.on('click',()=>{shownNotifications.delete(note);onClick();});
        note.on('close',()=>shownNotifications.delete(note));
        note.show();return true;
      },
      open:target=>{show();pushToRenderer({type:'open-notification',...target});},
      playSound:()=>pushToRenderer({type:'notify-sound'}),
    });
    const notifyReady=notifyCenter.load().catch(()=>{});
    const postNotification=(event:NotifyEvent)=>{void notifyReady.then(()=>notifyCenter.post(event,{push:true})).catch(()=>{});};
    // Friend requests and hosting invitations: the count on the tray and taskbar. The window's notification system
    // announces each new one (it knows the request ids), so this path never shows a second Windows notification.
    const friendAlerts=createFriendAlerts({
      setTooltip:text=>{if(typeof tray!=='undefined'&&tray&&!tray.isDestroyed())tray.setToolTip(text);},
      setBadge:count=>{
        if(typeof tray!=='undefined'&&tray&&!tray.isDestroyed())tray.setImage(count?trayBadgeIcon:trayIcon);
        if(process.platform==='win32'&&!window.isDestroyed())window.setOverlayIcon(count?overlayIcon:null,count?`${count} waiting in Friends`:'');
      },
      windowHidden,
      notify:()=>false,
      openFriends:destination=>{show();pushToRenderer({type:'open-friends',destination});},
    });
    // Requests to keep a group online: announced through the notification system (click opens the group), and the list
    // goes to the window for its banner and red badges.
    const keepOnlineAlerts=createKeepOnlineAlerts({
      notify:(message,_onClick,entry)=>{
        postNotification({key:`keep-online:${entry.fingerprint}:${String(entry.device??'').slice(0,64)}:${Number(entry.at)||0}`,kind:'keep-online-request',title:message.title,body:message.body,destination:'group',fingerprint:entry.fingerprint,...(entry.serverId?{serverId:entry.serverId}:{})});
        return true;
      },
      openGroup:(fingerprint,serverId)=>{show();pushToRenderer({type:'open-keep-online',fingerprint,serverId});},
      push:requests=>pushToRenderer({type:'keep-online-requests',requests}),
    });
    window.on('maximize',pushWindowState);
    window.on('unmaximize',pushWindowState);
    window.on('enter-full-screen',()=>{windowsFullscreen=true;pushWindowState();});
    window.on('leave-full-screen',()=>{windowsFullscreen=false;pushWindowState();});
    window.once('ready-to-show',()=>{
      if(restartedAfterUpdate){
        // Lift the restarted app above other windows even when relaunched by the hidden update helper.
        window.setAlwaysOnTop(true);show();window.setAlwaysOnTop(false);
      }else if(!startMinimized){
        show();
      }
    });
    if(restartedAfterUpdate){
      window.webContents.once('did-finish-load',()=>pushToRenderer({type:'updated',version:app.getVersion()}));
    }
    let accounts!:AccountIntegration;let playit!:PlayitIntegration;let updater!:Updater;let identity!:Awaited<ReturnType<typeof loadIdentity>>;
    async function helperForSelected():Promise<AlwaysOnHost>{
      const state=await backend.getState();
      const entry=helpers.forFingerprint(state.server?.group?.fingerprint??null)??helpers.primary();
      if(!entry)throw new Error('The always-on helper is not ready yet; reopen the app and try again');
      return entry.host;
    }
    // Join-address telemetry: mirror the ACTIVE running hosted world's verified public address to this group's
    // relay, best-effort, at the same world-captured polling boundary that computes the UI projection. A failed
    // publish is logged quietly: it never pops up, never retries a launch and never undoes a start.
    function activeHostedJoin(state:any,helperPorts:number[]):{serverId:string;address:string;verifiedAt:number}|null{
      const entry=state.servers.find((server:any)=>server.state==='running'&&server.group)??null;
      if(!entry)return null;
      // A world bound to another server-ip is not what a 127.0.0.1 tunnel reaches; never offer that address.
      if(entry.loopbackUnavailable)return null;
      // A group with its shared address: publish that address once Minecraft answered through it (the hosting
      // banner on members' PCs shows it); never this PC's own address.
      if(entry.sharedGroupAddress){
        const view=backend.cachedGroupAddressStatus(entry.id),record=view?.configured&&view.address?sharedJoinRecord(entry.id,view):null;
        return record?.reachability==='verified'&&typeof view?.verifiedAt==='number'?{serverId:entry.id,address:view.address!,verifiedAt:view.verifiedAt}:null;
      }
      // Its address was confirmed deleted at the provider: the badge already says so, so friends must not be sent it either.
      if(typeof addressHealth!=='undefined'&&addressHealth?.isDeleted('own:'+entry.id))return null;
      const pub=publicAddress.status(entry);
      const collision=state.servers.some((other:any)=>other.id!==entry.id&&other.playerPort===entry.playerPort)||helperPorts.includes(entry.playerPort);
      if(collision||typeof pub.joinAddress!=='string'||!pub.joinAddress||typeof pub.verifiedAt!=='number'||!Number.isSafeInteger(pub.verifiedAt)||pub.verifiedAt<=0)return null;
      return {serverId:entry.id,address:pub.joinAddress,verifiedAt:pub.verifiedAt};
    }
    function publishHolderEndpoint(endpoint:{serverId:string;address:string;verifiedAt:number}|null):void{
      holderEndpointPublished=endpoint;
      void backend.publishHostEndpoint(endpoint?{address:endpoint.address,verifiedAt:endpoint.verifiedAt}:null).catch(error=>{
        console.log('Join address telemetry: '+String((error as Error)?.message??error).replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,300));
      });
    }
    function syncHolderEndpoint(state:any,helperPorts:number[]):void{
      const next=activeHostedJoin(state,helperPorts);
      const same=holderEndpointPublished===null?next===null:Boolean(next&&holderEndpointPublished.serverId===next.serverId&&holderEndpointPublished.address===next.address&&holderEndpointPublished.verifiedAt===next.verifiedAt);
      if(!same)publishHolderEndpoint(next);
    }
    // Called immediately after a host session opens: the relay's new session record is empty, so publish the
    // currently known state even when it matches the previous local projection.
    // Bedrock on: this PC's approved playit agent carries a UDP tunnel to Geyser's port next to the Java tunnel.
    // A group with its shared address carries its Bedrock tunnel on the group's own agent instead (GroupSharedAddress);
    // a group world without one uses this PC's own agent, exactly like its Java address.
    async function publishBedrock(serverId:string):Promise<void>{
      const latest=await backend.getState();
      const entry=latest.servers.find(server=>server.id===serverId),port=latest.server?.id===serverId?latest.server.bedrock?.port:null;
      if(!entry||entry.sharedGroupAddress||!port)return;
      if(!await publicAddress.agentApproved(entry.id))return;
      // A failure shows in the app-wide banner through publicAddress.bedrockNotice() (getState), which follows the
      // current Bedrock status: it clears by itself once the address works again (for example on a new playit agent).
      await publicAddress.enableBedrock(entry,port);
    }
    async function publishHolderEndpointNow():Promise<void>{
      const state=await backend.getState();const helperPorts=await helpers.runningGamePorts();
      publishHolderEndpoint(activeHostedJoin(state,helperPorts));
    }
    const bootReady=(async()=>{
      identity=await loadIdentity(root,{encrypt:v=>safeStorage.encryptString(v),decrypt:v=>safeStorage.decryptString(v)});
      traceRoot=root;
      backend=new SeedHostApplication(root,identity,{appVersion:app.getVersion(),
        onCleanStop:async stopped=>{
          const account=await premiumClient.getSessionInfo();
          if(account.autoSyncUnverified)throw new Error('Could not confirm which Cloud account is signed in, so this stop was not backed up.');
          if(!account.signedIn||!account.autoSyncOnStop)return;
          const transfer = premiumClient.cloudTransfers?.begin('automatic');
          try {
            const receipt = await uploadServerSnapshotToCloud({client:premiumClient,account,transfer,serverId:stopped.id,serverName:stopped.name,
              game:stopped.game==='rust'?'rust':'minecraft',storeDir:stopped.storeDir,snapshotId:stopped.snapshotId,automatic:true,note:'Auto-sync on server stop'});
            pushToRenderer({type:'cloud-sync-updated', ...(receipt?.cleanup ? {cleanup:receipt.cleanup} : {})});
          } finally { transfer?.finish(); }
        },beforeServerStart:async server=>{
        if(!publicAddress)throw new Error('Public route ownership guard is not ready; server launch refused');
        // Check the final port, after approved recovery and again before spawn. An earlier check in
        // the approval handlers prevented moving away from our own gateway on Start and auto-start.
        if((await helpers.runningGamePorts()).includes(server.playerPort))throw new Error('Port '+server.playerPort+' is reserved by SeedHost’s player gateway. Choose another port in Server settings.');
        await publicAddress.assertCanStart(server);
      },chooseServerPort:async(id,occupied)=>{
        if(!publicAddress)throw new Error('Public route ownership guard is not ready; server creation refused');
        return publicAddress.newServerPort(id,occupied);
      },playerAddress:async id=>{
        // The address players use: the group's one address, or this server's own.
        const entry=(await backend.getState()).servers.find(server=>server.id===id);
        const shared=await backend.groupAddressStatus(id).catch(()=>null);
        // Do not overwrite the last good group endpoint with a non-host’s local tunnel.
        const useOwn=entry&&(!entry.group||(!entry.sharedGroupAddress&&entry.state==='running'));
        return shared?.address??(useOwn&&publicAddress?publicAddress.status(entry).reservedAddress:null)??null;
      },confirmIncomingHandoff:async(source,snapshot)=>{
        show();return incomingHandoff.request(source,snapshot.id);
      },voiceAddress:async(id,port)=>process.env.SEEDHOST_TEST_LOOPBACK==='1'||!publicAddress?null:publicAddress.voiceEndpoint(id,port),onMemberCopyRemoved:async id=>{await publicAddress.release(id);},onServerPortMoved:info=>publicAddress?.allowPortMove(info.id,info.playerPort),onServerSpawned:info=>{
        if(process.env.SEEDHOST_TEST_LOOPBACK==='1'||!publicAddress)return;
        // Start this PC's playit agent/tunnel in parallel while Minecraft loads (never opens playit sign-in).
        void (async()=>{
          try{
            if(!await publicAddress.agentApproved(info.id))return;
            const latest=await backend.getState();
            const entry=latest.servers.find(server=>server.id===info.id)??(latest.server?.id===info.id?latest.server:null);
            if(!entry||entry.sharedGroupAddress)return;
            await publicAddress.enable(entry,latest.servers);
          }catch{/* startServer / startGroup surfaces setup failures after start completes */}
        })();
      },groupAddress:{deleteEmptyAgent,vault:{encrypt:v=>safeStorage.encryptString(v),decrypt:v=>safeStorage.decryptString(v)},
        api:playitApi,claim:playitClaim,probe:probeMinecraftDetailed,binaryDir:path.join(root,'public-address','bin'),
        openBrowser:async (url,onClosed)=>showPlayitApproval(url,{onClosed}),closeBrowser:url=>closePlayitApproval(url),trace:traceApproval,
        log:line=>console.log(line.replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,300))}});
      await backend.open();
      if(backend.openedFromCopy)appNotice='The file with your server list was damaged, so SeedHost used its last good copy. Your worlds and backups were not touched. Check that this drive is healthy and has free space.';
      // Micro-batch high-rate console/state push events (~32ms) so the UI renders live without IPC flooding.
      let pendingEvents:unknown[]=[];let flushTimer:ReturnType<typeof setTimeout>|undefined;
      backend.onEvent(ev=>{
        pendingEvents.push(ev);
        if(!flushTimer){
          flushTimer=setTimeout(()=>{
            flushTimer=undefined;const batch=pendingEvents;pendingEvents=[];
            pushToRenderer({type:'batch',events:batch});
          },32);
          flushTimer.unref();
        }
      });
      const accountConfig=await loadAccountServiceConfig({profileRoot:root,
        bundledDirectory:fileURLToPath(new URL('../../../apps/desktop/',import.meta.url)),
        isolated:!!profileArgument,override:process.env.SEEDHOST_ACCOUNT_SERVICE});
      accounts=new AccountIntegration(root,identity,{encrypt:v=>safeStorage.encryptString(v),decrypt:v=>safeStorage.decryptString(v)},backend,accountConfig,
        {appVersion:app.getVersion(),platform:process.platform});
      // A friend's group host PC is often not directly reachable (home router, its own Tailscale/LAN). Every PC can reach the
      // account directory, so group connections fall back to an end-to-end encrypted splice through it.
      setPeerRouteFallback(accountConfig?directoryRouteFallback(accountConfig):undefined);
      const vault={encrypt:(v:string)=>safeStorage.encryptString(v),decrypt:(v:Buffer)=>safeStorage.decryptString(v)};
      premiumClient=new PremiumClient(root,{vault,onCloudProgress:pushToRenderer,directoryUser:()=>accounts.localUsername()});
      // Premium follows the SeedHost account: no second sign-in. A one-time ticket from the account directory proves
      // the account to Premium, so the password never leaves the account sign-in. Concurrent callers share one attempt.
      let premiumLinking:Promise<string|null>|undefined;
      let linkGeneration=0;
      linkPremium=(change,username)=>{
        if(change){linkGeneration++;premiumLinking=undefined;}
        if(change==='logout')return premiumClient.signOut().then(()=>null);
        if(change==='login'&&username){
          // Wait for the local identity fence only. Ticket exchange remains independent of directory login.
          const generation=linkGeneration;
          return premiumClient.beginDirectoryLogin(username).then(()=>{
            if(generation===linkGeneration)void linkPremium();
            return null;
          },()=>{
            if(generation===linkGeneration)appNotice='Signed in, but Premium could not switch accounts. Retry Premium.';
            return 'Could not save the Premium account change.';
          });
        }
        return premiumLinking??=(async()=>{
          const generation=linkGeneration;
          try{
            const account=await accounts.status().catch(()=>null);
            const premium=await premiumClient.getSessionInfo();
            if(generation!==linkGeneration)return null;
            if(account?.signedIn&&account.online&&account.username){
              if(!premium.signedIn||premium.username!==account.username){
                const ticket=await accounts.serviceTicket('premium');
                if(generation!==linkGeneration)return null;
                await premiumClient.signInWithTicket(ticket,account.username);
              }
            }else if(account?.configured&&!account.signedIn&&!('savedLoginUnreadable' in account)&&premium.signedIn){
              await premiumClient.signOut();
            }
            return null;
          }catch(error){
            if(generation!==linkGeneration)return null;
            return (error as Error)?.message||'Could not connect your SeedHost account to Premium';
          }finally{if(generation===linkGeneration)premiumLinking=undefined;}
        })();
      };
      // Linux can report encryption as available while using its unprotected fallback.
      agentHelper = new EngineerSessions(backend, premiumClient, root,
        process.platform === 'linux' && safeStorage.getSelectedStorageBackend() === 'basic_text' ? null : vault);
      helpers=new GroupHelpers(path.join(root,'always-on'),{
        loadIdentity:helperRoot=>loadIdentity(helperRoot,vault),
        // Each group's helper keeps the group's one shared playit key, OS-encrypted like every other secret here.
        vault,
        publishStoppedInitial:(pin,owner)=>backend.publishStoppedInitialGroup(pin,owner),
        // "Keep this group online" listens for players only where THIS PC's device keeps a group online.
        localDevice:()=>identity?.fingerprint,
        ...(accountConfig?{directory:accountConfig}:{}),
        role:async extra=>{
          const reservedGamePorts=(await backend.getState()).servers.map(server=>server.playerPort);
          if(profileArgument&&process.env.SEEDHOST_TEST_LOOPBACK==='1')return {host:'127.0.0.1',port:0,gamePorts:[0],discoveryPort:0,reservedGamePorts};
          return {reservedGamePorts,...(extra?{discoveryPort:0}:{})};
        }});
      publicAddress=new PerServerPublicAddresses(root,{vault,deleteEmptyAgent,
        api:playitApi,claim:playitClaim,probe:probeMinecraftDetailed,
        openBrowser:async url=>showPlayitApproval(url),closeBrowser:url=>closePlayitApproval(url),trace:traceApproval,
        log:line=>console.log(line.replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,300)),
        onAgentStatusChange:(status,serverId)=>{
          pushToRenderer({type:'playit-agent-status',serverId,approved:status.state==='reserved',state:status.state,detail:status.detail,approveUrl:status.approveUrl});
        },
        onAgentApproved:(serverId)=>{
          pushToRenderer({type:'playit-agent-status',serverId,approved:true,state:'reserved',detail:'Approved agent ready.',approveUrl:null});
          pushToRenderer({type:'state',state:null});
          // Wake Keep-Online immediately after approval instead of waiting up to 15 s for the next background tick.
          void keepOnline?.tick().catch(()=>undefined);
        },
        onServerStatusChange:(serverId,status)=>{
          pushToRenderer({type:'public-status',serverId,status});
          if(status.state==='reachable'||(status.state==='reserved'&&status.address)){
            pushToRenderer({type:'state',state:null});
            if(status.state==='reachable')void publishHolderEndpointNow();
          }
        },
        servers:async()=>(await backend.getState()).servers,
        reservedPorts:async()=>helpers.runningGamePorts()});
      // Quietly prefetch and SHA-256 verify the playit binary in the background on normal runs so first-time address
      // setup opens the approval window immediately with zero 6 MB download wait.
      if(!profileArgument&&process.env.SEEDHOST_TEST_LOOPBACK!=='1'){
        void publicAddress.prefetchBinary().catch(()=>undefined);
      }
      const initialState=await backend.getState();
      // A group whose always-on PC (this one) stores a world must run even if no world is attached to it any more,
      // or that world could never be reached again.
      const custodyHolders=await backend.custodyHolders().catch(()=>[] as string[]);
      await Promise.all([
        helpers.restoreAll(fingerprint=>initialState.servers.some(entry=>entry.group?.fingerprint===fingerprint)||initialState.pendingGroups.some(entry=>entry.fingerprint===fingerprint)||custodyHolders.includes(fingerprint)),
        publicAddress.restore(initialState.servers),
      ]);
      // A world attached to a group that doesn't store it (earlier builds allowed that) goes back to the group whose
      // always-on PC confirms it stores it. Only worlds in that state cost any network time; capped so start-up never waits long.
      await Promise.race([
        backend.repairGroupBindings().then(repaired=>{for(const world of repaired)console.log('Reconnected '+world.name+' to the hosting group that stores it.');}).catch(()=>undefined),
        new Promise(resolve=>setTimeout(resolve,5000).unref()),
      ]);
      // "Keep this group online" (docs/always-on.md): finish moves to this PC, decide the 0.9 upgrade, open each group's
      // address where it is kept online, and run worlds in Address + server mode. In the background: never delays start-up.
      // A group's existing address runs on the PC that keeps the group online: the group's own playit agent, pointed
      // at this PC's player port for the group. Its own folder, so a world's hosting never stops it.
      const keepOnlineAddresses=new Map<string,GroupSharedAddress>();
      const keepOnlineAddress=(fingerprint:string)=>{
        let address=keepOnlineAddresses.get(fingerprint);
        if(!address){address=new GroupSharedAddress(path.join(root,'keep-online'),fingerprint,{vault,api:playitApi,claim:playitClaim,probe:probeMinecraftDetailed,binaryDir:publicAddress.sharedBinaryDir,trace:traceApproval});keepOnlineAddresses.set(fingerprint,address);}
        return address;
      };
      keepOnline=new KeepOnlineService({app:backend,helpers,publicAddress,vault,
        groupAgent:{start:async(fingerprint,record,key,port)=>{await keepOnlineAddress(fingerprint).startHosting(record,key,port);},stop:async fingerprint=>{await keepOnlineAddresses.get(fingerprint)?.stopHosting();},
          voice:(fingerprint,record,key,port)=>keepOnlineAddress(fingerprint).voiceEndpoint(record,key,port)},log:line=>console.log('Keep online: '+line.replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,300)),
        javaProblem:async()=>{
          const runtimes=await discoverJava(path.join(root,'runtimes')).catch(()=>[]);
          return runtimes.length?null:'SeedHost found no Java runtime here. Create or open a world on this PC once so SeedHost sets Java up, or choose Java in a world’s Settings.';
        }});
      if(process.env.SEEDHOST_TEST_LOOPBACK!=='1')void keepOnline.restore().catch(error=>console.log('Keep online: '+String((error as Error)?.message??error).slice(0,200))).finally(()=>keepOnline?.start());
      // Requests to keep a group online live with each group: read them now and every 20 s, so a new one is announced
      // (and one still waiting after a restart is shown again), and the list clears when it is answered or withdrawn.
      let keepOnlineRequestRun:Promise<typeof keepOnlineRequests>|null=null;
      refreshKeepOnlineRequests=()=>keepOnlineRequestRun??=(async()=>{
        if(!keepOnline)return keepOnlineRequests;
        keepOnlineRequests=await keepOnline.requests();keepOnlineRequestsAt=Date.now();
        keepOnlineAlerts.update(keepOnlineRequests);
        return keepOnlineRequests;
      })().catch(error=>{console.log('Keep online requests: '+String((error as Error)?.message??error).slice(0,200));return keepOnlineRequests;}).finally(()=>{keepOnlineRequestRun=null;});
      void refreshKeepOnlineRequests();
      setInterval(()=>{void refreshKeepOnlineRequests?.();},20_000).unref();
      // Someone else starting or stopping a group world: asked of each group every 30 s, announced once per change.
      if(process.env.SEEDHOST_TEST_LOOPBACK!=='1'){
        let hostingKnown:ReturnType<typeof hostingTransitions>['next']=new Map();let hostingRun:Promise<void>|null=null;
        const watchGroupHosting=()=>hostingRun??=(async()=>{
          const state=await backend.getState();
          const servers=(state.servers??[]) as Array<{id:string;name:string;group?:unknown}>;
          if(!servers.some(entry=>entry.group))return;
          const {next,events}=hostingTransitions(hostingKnown,await backend.groupHostingOverview(),new Map(servers.map(entry=>[entry.id,entry.name])),Date.now());
          hostingKnown=next;
          for(const event of events){postNotification(event);pushToRenderer({type:'notify',event});}
        })().catch(error=>console.log('Group hosting watch: '+String((error as Error)?.message??error).slice(0,200))).finally(()=>{hostingRun=null;});
        void watchGroupHosting();
        setInterval(()=>{void watchGroupHosting();},30_000).unref();
      }
      // Once per start, in the background: withdraw invitations still delivered for groups closed on this PC (closed
      // before this version, or while the directory was unreachable). Friends' apps also drop one their group refuses.
      void helpers.disbandedGroupFingerprints().then(closed=>accounts.retractClosedGroups(closed)).then(results=>{
        const withdrawn=results.reduce((total,result)=>total+(result.retracted??0),0);
        if(withdrawn)console.log('Withdrew '+withdrawn+' invitation(s) for closed hosting groups.');
      }).catch(error=>console.log('Closed-group invitation cleanup: '+String((error as Error)?.message??error).replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,200)));
      // playit.gg leftovers of deleted worlds and closed groups (removals playit could not confirm, or from builds
      // before automatic clean-up) are removed in the background, freeing tunnel slots and Minecraft ports. What is
      // still left is retried every 15 minutes and at the next launch.
      let playitCleanupRun:Promise<void>|null=null;
      const cleanUpPlayit=()=>playitCleanupRun??=(async()=>{
        const closed=await helpers.disbandedGroupFingerprints().catch(()=>[]);
        const results=await publicAddress.releaseOrphans((await backend.getState()).servers.map(entry=>entry.id),closed);
        const failed=results.filter(result=>!result.released);
        if(failed.length)console.log('Public address cleanup: '+failed.length+' leftover address(es) not removed yet; retrying later.');
        // A deleted world's address removed only now: this PC's agent goes too once nothing here uses it any more.
        if((results.length||await publicAddress.agentRemovalPending())&&!failed.length&&!keepOnline?.keepsAGroupOnline()){
          const users=(await backend.getState()).servers.filter(entry=>entry.sharedGroupAddress!==true);
          await publicAddress.retireAgentIfUnused(users.map(entry=>entry.id));
        }
        const groups=await backend.retryPlayitCleanup();
        if(groups.waiting)console.log('Group address cleanup: '+groups.waiting+' not removed from playit.gg yet; retrying later.');
        await retryOldAddressRemovals?.();
      })().catch(error=>console.log('Public address cleanup: '+String((error as Error)?.message??error).replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,200))).finally(()=>{playitCleanupRun=null;});
      // Old addresses the user chose to remove while playit couldn't be reached: retried with the leftovers above.
      oldAddressChoices=new OldAddressChoices(root);
      const removeOld=(serverId:string)=>removeOldAddress(serverId,{publicAddress,choices:oldAddressChoices!,servers:async()=>(await backend.getState()).servers,keepsAGroupOnline:()=>Boolean(keepOnline?.keepsAGroupOnline())});
      retryOldAddressRemovals=async()=>{
        for(const serverId of (await oldAddressChoices!.read()).removing){
          const result=await removeOld(serverId).catch(()=>null);
          if(result?.removed)pushToRenderer({type:'state',state:null});
        }
      };
      removeOldAddressNow=removeOld;
      if(process.env.SEEDHOST_TEST_LOOPBACK!=='1'){void cleanUpPlayit();setInterval(()=>{void cleanUpPlayit();},15*60*1000).unref();}
      // Address health: this PC's own addresses (its agent and each world's tunnel) and the address of every group
      // whose key this PC holds (the group runs here) are checked on start, every few minutes, when the PC wakes up
      // and when the network comes back; never while a playit approval is open. A deletion counts after a second check.
      const localGroupHolders=()=>{
        const found:Array<{fingerprint:string;holder:NonNullable<AlwaysOnHost['groupRelay']>}>=[];
        for(const entry of helpers.list())for(const fingerprint of entry.host.localGroupFingerprints()){
          const relay=entry.host.forGroupFingerprint(fingerprint)?.groupRelay;
          if(relay&&!relay.movedAway)found.push({fingerprint,holder:relay});
        }
        return found;
      };
      addressHealth=new AddressHealthMonitor({
        targets:async()=>[...await publicAddress.healthTargets((await backend.getState()).servers),...groupHealthTargets(localGroupHolders(),playitApi)],
        busy: () => playitWindows.size > 0||publicAddress.approving()||backend.groupAddressSetupRunning(),
        onChange:()=>{backend.invalidateGroupAddressViews();pushToRenderer({type:'state',state:null});},
      });
      if(process.env.SEEDHOST_TEST_LOOPBACK!=='1'){
        addressHealth.start();
        powerMonitor.on('resume',()=>addressHealth?.wake());
        powerMonitor.on('unlock-screen',()=>addressHealth?.wake());
        let wasOnline=net.isOnline();
        setInterval(()=>{const online=net.isOnline();if(online&&!wasOnline)addressHealth?.wake();wasOnline=online;},30_000).unref();
      }
      // In-app updates: checks official GitHub releases for packaged Windows/Linux builds or a Linux git checkout,
      // verifies integrity, and stages the swap that runs after this app exits. SEEDHOST_UPDATE_ORIGIN redirects for tests.
      const linuxSourceRoot=(!app.isPackaged&&process.platform==='linux')?(()=>{const candidate=fileURLToPath(new URL('../../..',import.meta.url));return existsSync(path.join(candidate,'.git'))?candidate:undefined;})():undefined;
      updater=new Updater({root:path.join(root,'updates'),currentVersion:app.getVersion(),packaged:app.isPackaged,platform:process.platform,arch:process.arch,apiOrigin:process.env.SEEDHOST_UPDATE_ORIGIN||undefined,...(profileArgument?{profileRoot:root}:{}),...(linuxSourceRoot?{sourceRoot:linuxSourceRoot}:{}),...(process.env.SEEDHOST_LAUNCHER?{relaunchCommand:process.env.SEEDHOST_LAUNCHER}:{})});
      playit=new PlayitIntegration(root, {vault:{encrypt:v=>safeStorage.encryptString(v),decrypt:v=>safeStorage.decryptString(v)},api:playitApi,probe:probeMinecraft,gateway:async()=>{
        const state=await backend.getState();const relay=state.peers.find(p=>p.fingerprint===state.relay?.fingerprint);
        return {...await backend.checkGameGateway(),fingerprint:relay?.fingerprint??'',controlPort:relay?.port??0};
      }});
      // Check for updates shortly after launch and every four hours while open, pushing results to the UI.
      const runBackgroundUpdateCheck=()=>{if(!updater||updater.status().busy)return;void updater.check().then(()=>pushToRenderer({type:'update',status:updater.status()})).catch(()=>undefined);};
      setTimeout(runBackgroundUpdateCheck,2500).unref();
      setInterval(runBackgroundUpdateCheck,4*60*60*1000).unref();
      syncLoginItem(initialState.settings.startAtLogin,initialState.appPrefs.startMinimizedToTray);
      // Optional per-server auto-start on app launch (local solo worlds only; never overrides group custody).
      const autoTarget=initialState.servers.find(entry=>entry.autoStart&&entry.configured&&!entry.group);
      if(autoTarget&&!initialState.busy){
        void (async()=>{
          try{
            if(initialState.server?.id!==autoTarget.id)await backend.selectServer(autoTarget.id);
            await backend.startServerWithApproval(async ()=>{
              publicAddress.invalidateVerification(autoTarget.id);
              return true;
            });
            if(process.env.SEEDHOST_TEST_LOOPBACK!=='1'&&await publicAddress.agentApproved(autoTarget.id)){
              const latest=await backend.getState();
              const entry=latest.servers.find(server=>server.id===autoTarget.id);
              if(entry)await publicAddress.enable(entry,latest.servers).catch(()=>undefined);
              await publishBedrock(autoTarget.id).catch(()=>undefined);
            }
            void publishHolderEndpointNow();
          }catch(error){
            appNotice='Auto-start for “'+autoTarget.name+'” did not complete: '+String((error as Error)?.message??error).slice(0,260);
            pushToRenderer({type:'state',state:null});
          }
        })();
      }
    })();
    ipcMain.handle('seedhost:call',async(event,method,payload)=>{
      const sender=new URL(event.senderFrame?.url??'about:blank');sender.hash='';
      const p=validateCall(method,payload,sender.href,rendererUrl,{senderId:event.sender.id,expectedSenderId:window.webContents.id,isMainFrame:event.senderFrame===window.webContents.mainFrame});
      if(typeof bootReady!=='undefined'&&!['getWindowState','windowMinimize','windowToggleMaximize','windowToggleFullscreen','windowClose','quitApp'].includes(method))await bootReady;
      const answer=async()=>{switch(method){
        case 'accountStartGroup':{
          const epoch=publicSelectionEpoch;
          const a=await accounts.status();if(!a.signedIn||!a.online||!a.username)throw new Error('Sign in first');
          const state=await backend.getState();
          if(epoch!==publicSelectionEpoch)throw new Error('The selected world changed. Open the world you want to share and try again.');
          if(state.relay)throw new Error('This PC already belongs to a group');
          // A world handed on to another PC lives there: a brand-new group would have no copy of it (and would strand it).
          const custody=state.server?.ownership;
          if(state.server&&custody&&custody.state==='transferred'&&custody.owner!==state.deviceId)throw new Error(state.server.name+' is stored on another PC, so a new group can’t take it. Take the world back to this PC first.');

          const helper=await helpers.create();
          const role=await helper.host.startGroup(a.username+'’s group',true);
          const invite=await helper.host.ownerInvite(a.username,identity.fingerprint);
          // Bind the group to the selected world when there is one; otherwise it is stored as this PC's group to use.
          await backend.joinHostingGroup({code:invite.code,name:a.username,serverId:state.server?.id??null,parkOnStop:role.enabled,adoptable:true});
          // A new group replaces any closed one: withdraw invitations still delivered for closed groups (background, best effort).
          void helpers.disbandedGroupFingerprints().then(closed=>accounts.retractClosedGroups(closed)).catch(()=>undefined);
          return {created:true};
        }
        case 'getHostingControlRoute':case 'setHostingControlRoute':case 'setGroupMemberInvites':{
          const host=helpers.list().map(entry=>entry.host.forGroupFingerprint(p.fingerprint)).find(Boolean);
          if(!host){
            if(method==='getHostingControlRoute'){
              const remote=await backend.getGroupSettings(p.fingerprint).catch(()=>null);
              if(remote?.youOwn)return {fingerprint:p.fingerprint,remoteAuthority:true,listener:null,advertised:null,suggestions:[],reachability:'unverified',memberInvites:null,membersCanResetWorld:remote.membersCanResetWorld};
            }
            throw new Error('This group authority is not hosted on this PC. Ask the group owner to configure its control route.');
          }
          if(method==='getHostingControlRoute')return host.controlRoute();
          if(method==='setGroupMemberInvites')return host.setMemberInvites(p.enabled as boolean);

          return host.setControlRoute({host:p.host,port:p.port});
        }
        case 'setGroupMembersCanReset':return backend.setGroupMembersCanReset(p.fingerprint as string,p.enabled as boolean);
        case 'resetWorld':return backend.resetWorld(p.id as string,{seedMode:p.seedMode as 'random'|'same'|'custom',...(p.expectedLevelName!==undefined?{expectedLevelName:p.expectedLevelName as string}:{}),...(p.customSeed!==undefined?{customSeed:p.customSeed as string}:{})});
        case 'listHostingGroups':return backend.listHostingGroups(helpers.list().flatMap(entry=>entry.host.localGroupFingerprints()));
        case 'sharedInstallLocation':{
          const info=await backend.sharedInstallLocationInfo(p.fingerprint);
          return {...info,last:info.last?{...info.last,token:info.last.problem?null:registerPickedLocation(info.last.folder)}:null};
        }
        case 'serverMoveInfo':{
          const info=await backend.serverMoveInfo(p.id);
          return {...info,last:info.last?{...info.last,token:info.last.problem?null:registerPickedLocation(info.last.folder)}:null};
        }
        case 'pickServerLocation':{
          const defaults=await backend.serverLocationDefaults().catch(()=>null);
          const defaultPath=defaults?.last && !defaults.last.problem ? defaults.last.folder : undefined;
          const picked=await dialog.showOpenDialog(window,{title:'Choose a folder for server files and backups',buttonLabel:'Choose folder',properties:['openDirectory','createDirectory'],...(defaultPath?{defaultPath}:{})});
          if(picked.canceled||!picked.filePaths[0])return null;
          const inspected=await backend.inspectServerLocation(picked.filePaths[0],{serverId:p.serverId});
          return {...inspected,token:inspected.problem?null:registerPickedLocation(inspected.folder)};
        }
        case 'moveServerFiles':{
          const state=await backend.getState();
          if(!state.server||state.server.id!==p.id)throw new Error('The selected server changed. Refresh before continuing.');
          const folder=p.locationToken===null?null:resolvePickedLocation(p.locationToken as string);
          return backend.moveServerFiles(p.id,folder);
        }
        // Asks each group's always-on PC who is in it and whether it is still open (a closed group is never startable).
        case 'checkHostingGroups':return backend.checkHostingGroups(helpers.list().flatMap(entry=>entry.host.localGroupFingerprints()));
        case 'accountFriendPresence':return accounts.socialPresence();
        case 'friendAlerts':return friendAlerts.update(p as Parameters<typeof friendAlerts.update>[0]);
        case 'notify':await notifyReady;return notifyCenter.post(p as NotifyEvent);
        case 'notifySettings':await notifyReady;return notifyCenter.settings();
        case 'saveNotifySettings':await notifyReady;return notifyCenter.saveSettings(p);
        case 'startGroup':{
          const installOptions=p.locationToken===undefined?undefined:p.locationToken===null?{location:null}:{location:resolvePickedLocation(p.locationToken as string)};
          let captured:{id:string;dir:string}|null=null;
          const result=await backend.startGroupWithApproval(p.fingerprint,async approval=>{
            const snapshot=await backend.getState(),selected=snapshot.server;
            if(selected&&selected.serverDir===approval.serverDir){captured={id:selected.id,dir:approval.serverDir};publicAddress.invalidateVerification(selected.id);}
            return true;
          },installOptions);
          if(captured&&process.env.SEEDHOST_TEST_LOOPBACK!=='1'){
            const world=captured as {id:string;dir:string};
            try{
              const latest=await backend.getState();
              const entry=latest.servers.find(server=>server.id===world.id)??(latest.server?.id===world.id?latest.server:null);
              if(!entry)throw new Error('The started world is no longer in the library; its public address was not changed.');
              if(latest.server?.id===world.id&&latest.server.serverDir!==world.dir)throw new Error('The selected server changed while starting; its public address was not changed.');
              // Never pops playit's sign-in on start; until this PC is approved the world stays LAN/relay-only.
              // A group with its shared address publishes that one (the backend started it); otherwise this PC's own.
              if(await publicAddress.agentApproved(entry.id)){await publicAddress.enable(entry,latest.servers);void publicAddress.probeNow(entry).catch(()=>undefined);}
              void publishBedrock(world.id).catch(()=>undefined);
            }catch(error){
              appNotice='The group start succeeded, but its public address could not be set up: '+String((error as Error)?.message??error).replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,300);
            }
          }
          void publishHolderEndpointNow();
          return result;
        }
        case 'claimPendingGroup':{
          const installOptions=p.locationToken===undefined?undefined:p.locationToken===null?{location:null}:{location:resolvePickedLocation(p.locationToken as string)};
          return backend.claimPendingGroup(p.fingerprint,installOptions);
        }
        case 'respondIncomingHandoff':incomingHandoff.respond(p.id,p.accepted);return {responded:true};
        case 'accountStatus':return accounts.status();
        case 'accountRequests':return accounts.requests();
        case 'accountUpdateProfile':{const r=await accounts.updateProfile(p as {username:string;currentPassword:string;newPassword?:string});await linkPremium('login',r.username);return r;}
        case 'accountProfiles':return accounts.profiles(p.usernames,{fresh:p.fresh});
        case 'accountProfileSave':return accounts.saveProfileLook({color:p.color,bio:p.bio});
        case 'accountProfilePhoto':return accounts.setProfilePhoto(p.data);
        case 'accountRegister':{const r=await accounts.authenticate('register',p as any);await linkPremium('login',r.username);return r;}
        case 'accountLogin':{const r=await accounts.authenticate('login',p as any);await linkPremium('login',r.username);return r;}
        case 'accountRecover':{const r=await accounts.recover(p as any);await linkPremium('login',r.username);return r;}
        case 'accountRecoveryCode':return accounts.newRecoveryCode(p.password);
        case 'accountLogout':{
          const r=await accounts.logout();
          // Never join an older ticket request. Sign-out fences an already redeemed response, too.
          await linkPremium('logout');
          return r;
        }
        case 'accountSend':return accounts.send(p.username,{fingerprint:p.fingerprint,serverId:p.serverId});
        // A failed acceptance comes back as data (one plain reason plus details to copy), not as a bare error string.
        case 'accountAccept':return accounts.accept(p.id).catch((error:unknown)=>{const failure=(error as {acceptFailure?:unknown})?.acceptFailure;if(failure)return {joined:false,failure};throw error;});
        case 'accountDecline':return accounts.decline(p.id);
        case 'accountFriends':return accounts.socialFriends();
        case 'accountFriendRequests':return accounts.socialRequests();
        case 'accountFriendSend':return accounts.socialSend(p.username);
        case 'accountFriendAccept':return accounts.socialAccept(p.id);
        case 'accountFriendDecline':return accounts.socialDecline(p.id);
        case 'accountFriendRemove':return accounts.socialRemove(p.username);
        case 'forgetPendingGroup':return backend.forgetPendingGroup(p.fingerprint,fp=>Boolean(helpers.forFingerprint(fp)));
        case 'leaveGroup':{
          const left=await backend.leaveGroup(p.id,p.fingerprint);
          // Leaving deleted this PC's handed-back copy: like Delete, it keeps no playit tunnel (slot and port are freed).
          if(left.deleted===true&&p.id){
            try{
              const release=await publicAddress.release(p.id);
              if(!release.released)appNotice='You left the group and this PC’s copy was deleted. '+release.detail;
            }catch(error){
              appNotice='You left the group and this PC’s copy was deleted, but its playit address could not be removed yet ('+String((error as Error)?.message??error).replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,200)+'). SeedHost keeps trying automatically.';
            }
          }
          return left;
        }
        case 'cancelDisband':return backend.cancelDisband(p.fingerprint);
        case 'dismissAppNotice':if(appNotice===p.text){appNotice=null;appNoticeAction=null;}return {dismissed:true};
        case 'dismissDisbandNotice':return backend.dismissDisbandNotice(p.id);
        case 'disbandGroup':{
          const epoch=publicSelectionEpoch,state=await backend.getState();
          if(!state.server||state.server.id!==p.id||state.relay?.fingerprint!==p.fingerprint)throw new Error('The selected server or group changed. Refresh before continuing.');
          await backend.checkGroupDisband(p.id,p.fingerprint);
          if(epoch!==publicSelectionEpoch)throw new Error('The selected server changed. Refresh before continuing.');

          const latest=await backend.getState();
          if(epoch!==publicSelectionEpoch||latest.server?.id!==p.id||latest.relay?.fingerprint!==p.fingerprint)throw new Error('The selected server or group changed. Refresh before continuing.');
          // Verified disband, then a bounded best-effort withdrawal of the invitations already delivered for that group.
          const closed=await accounts.disbandGroup(p.id,p.fingerprint);
          if(!closed.disbanded)return closed;
          if(typeof publicAddress!=='undefined')await publicAddress.releaseClosedGateway?.(p.fingerprint).catch(()=>undefined);
          // The group's address went from playit.gg with it (or is removed once playit can be reached).
          const notice=typeof playitCleanupNotice==='function'?playitCleanupNotice('The group was closed.',{groupAddress:(closed as any)?.playit?.groupAddress}):null;
          if(notice){appNotice=notice.text;appNoticeAction=notice.agents?{notice:notice.text,page:'playit-agents'}:null;}
          return closed;
        }
        case 'removeFriend':{
          const friends=await backend.listFriends(),target=friends.members.find(m=>m.fingerprint===p.fingerprint);
          if(!friends.canManage||!target||target.you||target.fingerprint===friends.owner)throw new Error('Only the group owner can remove a friend');

          await backend.removeFriend(p.fingerprint);return {removed:true};
        }
        case 'playitStatus':return playit.status();
        case 'playitSetup':return shell.openExternal('https://playit.gg/download');
        case 'playitCheck':return playit.check();
        case 'playitCreate':return playit.create();
        case 'playitDisconnect':await playit.disconnect();return playit.status();
        case 'playitImport':{
          const selected=await dialog.showOpenDialog(window,{title:'Select the approved playit agent secret file (plain hex)',properties:['openFile']});
          if(selected.canceled||!selected.filePaths[0])return null;

          try{await playit.importAgentFile(selected.filePaths[0]);return playit.status();}catch{throw new Error('Could not connect that agent. Select its plain hexadecimal secret file and check playit approval.');}
        }
        case 'selectServer':++publicSelectionEpoch;return backend.selectServer(p.id);
        case 'renameServer':return backend.renameServer(p.id,p.name);
        case 'setServerIcon':return backend.setServerIcon(p.id,p.data);
        case 'setBedrock':{
          const result=await backend.setBedrock(p.id,p.enabled);
          // Off removes the server's Bedrock tunnel too (a group's is removed by its next host); Java is untouched.
          if(!p.enabled)await publicAddress.disableBedrock(p.id).catch(error=>{appNotice='Bedrock players are off, but the Bedrock public address could not be removed yet: '+String((error as Error)?.message??error).replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,300);});
          return result;
        }
        case 'setServerExtra':{
          const result=await backend.setServerExtra(p.id,p.extra,p.enabled);
          if(p.extra==='voice'&&!p.enabled)await publicAddress.removeVoice(p.id).catch(error=>{appNotice='Voice chat is off, but its public address could not be removed yet. SeedHost tries again the next time it opens. '+String((error as Error)?.message??error).replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,300);});
          return result;
        }
        case 'deleteServer':{
          const state=await backend.getState();
          const target=state.servers.find(entry=>entry.id===p.id);
          if(!target)throw new Error('That server is no longer in the library. Refresh and try again.');
          const handedBack=Boolean(target.group)&&(target as any).ownership?.state==='transferred'&&(target as any).ownership?.owner!==(state as any).deviceId;
          const fp=target.group?.fingerprint ?? null;
          const ownerDelete=fp && await backend.ownsGroupForDelete(fp);
          if(!await confirm(ownerDelete?'Disband & delete “'+target.name+'”?':'Delete “'+target.name+'” from this PC?',ownerDelete
            ?'This closes the hosting group for everyone. Members lose their copies and backups, including offline members when they reconnect. Your world, its backups and the group’s playit.gg address will also be deleted. This cannot be undone.'
            :handedBack
            ?'This PC leaves the hosting group and deletes its copy of this world, its saved backups and this copy’s playit.gg address. The group keeps the world with every change you handed back, and its own playit.gg address (if the group was closed, this copy is simply removed). This cannot be undone.'
            :'This permanently deletes this app’s managed copy of that server, its saved backups and its ownership record on this PC. Also removed from playit.gg: its address and dedicated agent. Older shared agents stay until no other world uses them. Its entry is removed from linked Minecraft server lists. Other servers and the folder you originally imported are not touched. This cannot be undone.',ownerDelete?'Disband & delete':'Delete server'))return null;
          let groupCleanup;
          if(ownerDelete && fp){
            const current=(await backend.getState()).servers.find(entry=>entry.id===p.id);
            if(current?.group?.fingerprint!==fp)throw new Error('Hosting group changed. Nothing deleted.');
            if(!current.active){ ++publicSelectionEpoch; await backend.selectServer(p.id); }
            await backend.checkGroupDisband(p.id,fp);
            const closed=await accounts.disbandGroup(p.id,fp,true);
            if(closed.disbanded!==true)throw new Error('The group has not closed. Your world was kept.');
            await publicAddress.releaseClosedGateway?.(fp).catch(()=>undefined);
            if('playit' in closed)groupCleanup=closed.playit;
          }
          const deleted=await backend.deleteServer(p.id,ownerDelete?null:fp);
          if(groupCleanup)deleted.playit=groupCleanup;
          if(typeof oldAddressChoices!=='undefined')await oldAddressChoices?.done(p.id).catch(()=>undefined);
          // Remove the account agent only after confirmed tunnel cleanup.
          let tunnel:'removed'|'later'='later',agentRetired=false,agentPending=false;
          try{
            const released=await publicAddress.release(p.id);
            agentPending=!!released.agentPending;
            agentRetired=!!released.agentRetired;
            if(released.released){
              tunnel='removed';
              const remaining=(await backend.getState()).servers.filter(entry=>entry.sharedGroupAddress!==true).map(entry=>entry.id);
              if(!keepOnline?.keepsAGroupOnline()) {
                const retirement=await publicAddress.retireAgentIfUnused(remaining);
                agentRetired ||= retirement.retired; agentPending ||= !!retirement.pending;
              }
            }
          }catch{/* kept for the automatic retry */}
          const notice=typeof playitCleanupNotice==='function'?playitCleanupNotice('“'+target.name+'” was deleted.',{tunnel,agentRetired,agentPending,groupAddress:(deleted as any)?.playit?.groupAddress}):null;
          if(notice){appNotice=notice.text;appNoticeAction=notice.agents?{notice:notice.text,page:'playit-agents'}:null;}
          return deleted;
        }
        case 'prepareServerSettings':warmWindowsServerWriter();return true;
        case 'getServerDashboard':return backend.getServerDashboard(p.id);
        case 'openServerFolder':{
          const folder=await backend.resolveServerFolder(p.id);
          const error=await shell.openPath(folder);
          if(error)throw new Error('Could not open server folder: '+error);
          return {opened:true,serverId:p.id};
        }
        case 'listServerFiles':return backend.listServerFiles(p.id,p.path);
        case 'readServerFile':return backend.readServerFile(p.id,p.path);
        case 'writeServerFile':case 'saveServerSettings':case 'saveServerSchedule':case 'deleteServerSchedule':case 'runServerSchedule':case 'managePlayer':{
          const state=await backend.getState();
          if(!state.server||state.server.id!==p.id)throw new Error('The selected server changed. Refresh before continuing.');

          if(method==='writeServerFile')return backend.writeServerFile(p.id,p.path,p.text,p.expectedHash);
          if(method==='saveServerSettings'){
            const server=state.server;
            if(p.revision&&server.snapshotId!==p.revision.snapshotId)throw new Error('The world changed before saving. Review the current settings.');
            return server.snapshotId ? backend.saveServerSettings(p.id,p.settings,{snapshotId:server.snapshotId,serverDir:server.serverDir,hash:p.revision?.hash})
              : backend.saveServerSettings(p.id,p.settings);
          }
          if(method==='saveServerSchedule')return backend.saveServerSchedule(p.id,p.schedule);
          if(method==='deleteServerSchedule')return backend.deleteServerSchedule(p.id,p.scheduleId);
          if(method==='runServerSchedule')return backend.runServerSchedule(p.id,p.scheduleId);
          return p.reason!==undefined?backend.managePlayer(p.id,p.action,p.name,p.reason):backend.managePlayer(p.id,p.action,p.name);
        }
        case 'getPlayerHead':{
          if(typeof PlayerHeadCache!=='function')return {dataUrl:null,source:'fallback'};
          const onlineMode=await backend.isOnlineMode(p.id).catch(()=>true);
          const cache=(globalThis as any).__seedPlayerHeads??=((globalThis as any).__seedPlayerHeads=new PlayerHeadCache(path.join(root,'player-heads')));
          return cache.getHead({name:p.name,uuid:p.uuid??null,onlineMode});
        }
        case 'getState':{
          const state=await backend.getState();
          const alwaysStatus=await (await helperForSelected()).status();
          const helperPorts=await helpers.runningGamePorts();
          syncHolderEndpoint(state,helperPorts);
          const publicAgent=await publicAddress.agentApproved(state.server?.id);
          const checks=onboardingChecks(state.onboarding,{...state,alwaysOn:alwaysStatus,publicAgent});
          const sharedAddresses=new Map<string,SharedAddressStatus>();
          // Every group world: the read also brings the owner's server name to this PC, even for a world that is not
          // selected. It never waits on the group's host PC (cached answer now, a state event once a fresh one arrives).
          if(state.servers.some(entry=>entry.group))await Promise.all(state.servers.filter(entry=>entry.group).map(async entry=>{
            const maxAge=entry.state==='running'?2000:15000;
            const shared=await backend.groupAddressStatus(entry.id,maxAge).catch(()=>null);
            if(shared?.configured&&shared.address)sharedAddresses.set(entry.id,shared);
          }));
          // Deleted addresses to prompt about, and old addresses a group address made redundant (names looked up in the
          // background: a state event follows once playit answered).
          // (typeof guards: the IPC tests run this case on its own, without the module's address-health services.)
          const healthMonitor=typeof addressHealth!=='undefined'?addressHealth:undefined,choices=typeof oldAddressChoices!=='undefined'?oldAddressChoices:undefined;
          const lookups=typeof leftoverLookups!=='undefined'?leftoverLookups:new Set<string>();
          const health=typeof addressHealthView==='function'?await addressHealthView({servers:state.servers,groupViews:sharedAddresses,deleted:healthMonitor?.deleted()??[],choices:await choices?.read()??{kept:[],removing:[]},
            leftover:async entry=>{
              if(typeof publicAddress.leftoverAddress!=='function')return null;
              const found=await publicAddress.leftoverAddress(entry,{lookup:false});
              if(found&&!found.address&&!lookups.has(entry.id)){lookups.add(entry.id);void publicAddress.leftoverAddress(entry).then(named=>{if(named?.address)pushToRenderer({type:'state',state:null});}).catch(()=>undefined).finally(()=>setTimeout(()=>lookups.delete(entry.id),60_000).unref());}
              return found;
            }}):{deleted:[],offers:[]};
          const ownDeleted=(id:string)=>health.deleted.some(entry=>entry.kind==='own'&&entry.serverId===id);
          const publicJoin=(entry:typeof state.servers[number])=>{
            // A group with its shared address has ONE address for every member, published by whoever hosts right now.
            // It is "verified" only when Minecraft really answered through it (never just because someone hosts).
            const shared=sharedAddresses.get(entry.id);
            // This launch listens on another server-ip, so an answer through 127.0.0.1 at its port is not this world.
            if(shared&&(entry as any).loopbackUnavailable)return {publicJoinAddress:null,publicReservedAddress:null};
            if(shared)return {publicJoinAddress:sharedJoinRecord(entry.id,shared),publicReservedAddress:null};
            const pub=publicAddress.status(entry);
            const collision=state.servers.some(other=>other.id!==entry.id&&other.playerPort===entry.playerPort)||helperPorts.includes(entry.playerPort);
            const ownership=(entry as any).ownership;
            // A group world hosted by another member is not reachable through this PC's own tunnel.
            const remote=Boolean(entry.group&&ownership?.owner&&ownership.owner!==(state as any).deviceId&&!['owned','hosting'].includes(ownership.state));
            const address=typeof pub.reservedAddress==='string'&&pub.reservedAddress?pub.reservedAddress:null;
            // The server's own playit address is always shown once playit created it, with an honest status:
            // "verified" only while Minecraft answered through it recently; broken or changed routes are never shown.
            const healthy=Boolean(address)&&!collision&&!remote&&!ownDeleted(entry.id)&&!(entry as any).loopbackUnavailable&&pub.state!=='error'&&!['missing-binding','route-changed','agent-failure'].includes(pub.readiness??'');
            const verified=healthy&&entry.state==='running'&&pub.joinAddress===address;
            const record=healthy?{address:address!,reachability:verified?'verified':'unverified',source:'playit',targetServerId:entry.id,
              numericAddress:typeof pub.numericAddress==='string'?pub.numericAddress:null,nameReady:typeof pub.nameReady==='boolean'?pub.nameReady:null} as const:null;
            const reserved=!record&&!collision&&address?address:null;
            return {publicJoinAddress:record,publicReservedAddress:reserved};
          };
          // Bedrock needs an address AND a port: a group world shows the group's, any other world its own tunnel's.
          const bedrockPublic=(server:any)=>{
            const bedrock=server?.bedrock;if(!bedrock?.enabled)return null;
            if(server.sharedGroupAddress)return bedrock.groupAddress?{address:bedrock.groupAddress.address,port:bedrock.groupAddress.port,state:'ready',detail:'The hosting group’s Bedrock address.'}:null;
            const status=publicAddress.bedrockStatus(server.id);
            return status.state==='off'?null:status;
          };
          const server=state.server?{...state.server,bedrock:{...state.server.bedrock,public:bedrockPublic(state.server)}}:null;
          if(!state.busy&&appNotice?.startsWith('An operation is still in progress.'))appNotice=null;
          return {...state,server,addressHealth:health,appNotice:appNotice??publicAddress.bedrockNotice?.()??null,appNoticeAction:appNotice&&appNoticeAction?.notice===appNotice?appNoticeAction.page:null,publicAgent,incomingHandoff:incomingHandoff.status(),version:app.getVersion(),servers:state.servers.map(entry=>({...entry,...publicJoin(entry)})),
            onboarding:{...state.onboarding,checks,completed:checks.ready==='complete'}};
        }
        case 'groupAddressSetup':{
          const result=await backend.setUpGroupAddress(null);
          // A new group address: look again now (the old address offer and the group's verdict follow at once).
          addressHealth?.wake();
          return result;
        }
        case 'oldAddressRemove':{
          if(!removeOldAddressNow)throw new Error('SeedHost is still starting; try again in a moment.');
          const result=await removeOldAddressNow(p.id);
          const notice=result.removed?(result.agentRetired?playitCleanupNotice('The old address was removed.',{agentRetired:true}):null)
            :{text:'The old address is removed once playit can be reached.',agents:false};
          if(notice){appNotice=notice.text;appNoticeAction=notice.agents?{notice:notice.text,page:'playit-agents'}:null;}
          return {...result,notice:notice?.text??null};
        }
        case 'oldAddressKeep':{
          if(!oldAddressChoices)throw new Error('SeedHost is still starting; try again in a moment.');
          await oldAddressChoices.keep(p.id);
          return {kept:true};
        }
        case 'keepOnlineStatus':case 'keepOnlineSet':case 'keepOnlineApprove':{
          if(!keepOnline)throw new Error('SeedHost is still starting; try again in a moment.');
          if(method==='keepOnlineStatus')return keepOnline.status(p.fingerprint);
          const answer=method==='keepOnlineSet'?await keepOnline.set(p.fingerprint,p.mode):await keepOnline.approve(p.fingerprint,p.device,p.allow);
          void refreshKeepOnlineRequests?.();
          return answer;
        }
        case 'keepOnlineSetUpAddress':{
          if(!keepOnline)throw new Error('SeedHost is still starting; try again in a moment.');
          const result=await keepOnline.setUpAddress(p.fingerprint);
          if(result.addressPhase==='setup'&&result.addressState==='awaiting-approval'){
            await openPlayitApprovalWhenReady(()=>publicAddress.agentStatus(),40);
            return keepOnline.status(p.fingerprint);
          }
          return result;
        }
        case 'keepOnlineRequests':{
          if(!refreshKeepOnlineRequests)return [];
          return Date.now()-keepOnlineRequestsAt<5000?keepOnlineRequests:refreshKeepOnlineRequests();
        }
        case 'alwaysOnStatus':return (await helperForSelected()).status();
        case 'alwaysOnEnable':{
          const host=await helperForSelected();

          return host.enable(p.name,(await backend.getState()).servers.map(server=>server.playerPort));
        }
        case 'alwaysOnDisable':

          return (await helperForSelected()).disable();
        case 'alwaysOnNewCode':return (await helperForSelected()).newCode();
        case 'playitAgentStatus':{
          const worldId=(await backend.getState()).server?.id;
          const status=publicAddress.agentStatus(worldId);
          return {approved:await publicAddress.agentApproved(worldId),state:status.state,detail:status.detail,approveUrl:status.approveUrl};
        }
        case 'playitAgentConnect':{
          const worldId=(await backend.getState()).server?.id;
          if(await publicAddress.agentApproved(worldId)){const status=publicAddress.agentStatus(worldId);return {approved:true,state:status.state,detail:status.detail,approveUrl:null};}
          await publicAddress.connectAgent(worldId);
          await openPlayitApprovalWhenReady(()=>publicAddress.agentStatus(worldId),40);
          const status=publicAddress.agentStatus(worldId);
          return {approved:await publicAddress.agentApproved(worldId),state:status.state,detail:status.detail,approveUrl:status.approveUrl};
        }
        case 'playitAgentOpenApproval':{
          const worldId=(await backend.getState()).server?.id;
          const status=publicAddress.agentStatus(worldId);
          if(status.state==='approve'&&status.approveUrl)showPlayitApproval(status.approveUrl);
          return {approved:await publicAddress.agentApproved(worldId),state:status.state,detail:status.detail,approveUrl:status.approveUrl};
        }
        case 'publicAddressStatus':case 'publicAddressEnable':case 'publicAddressDisable':case 'publicAddressOpenApproval':case 'publicAddressReapprove':case 'publicAddressReplace':{
          const selectionEpoch=publicSelectionEpoch;
          const state=await backend.getState();
          const selected=state.servers.find(server=>server.id===p.id);
          if(!selected||state.server?.id!==p.id)throw new Error('The selected server changed. Refresh before continuing.');
          const helperPorts=await helpers.runningGamePorts();
          const latest=await backend.getState();
          if(selectionEpoch!==publicSelectionEpoch||latest.server?.id!==p.id||latest.server?.playerPort!==selected.playerPort)throw new Error('The selected server changed. Refresh before continuing.');
          const collision=latest.servers.some(other=>other.id!==selected.id&&other.playerPort===selected.playerPort)||helperPorts.includes(selected.playerPort);
          if(collision&&method!=='publicAddressDisable'){
            const detail='This Minecraft port conflicts with another server or the helper gateway. Set a distinct server-port in Server settings first.';
            if(method==='publicAddressEnable')throw new Error(detail);
            return {state:'error',address:null,approveUrl:null,detail};
          }
          // A group with its shared address (or Keep this group online): the Server page shows that one address
          // (the same on every member's PC), never creating a second personal address.
          if(selected.sharedGroupAddress&&method!=='publicAddressDisable'){
            const maxAge=method!=='publicAddressStatus'?0:selected.state==='running'?1500:15000;
            const view=await backend.groupAddressStatus(selected.id,maxAge).catch(()=>null);
            if(view?.configured&&view.address){
              const record=sharedJoinRecord(selected.id,view),verified=record.reachability==='verified';
              return {state:view.needsSetup?'error':verified?'reachable':'reserved',address:view.address,reservedAddress:view.address,joinAddress:verified?view.address:null,
                verifiedAt:verified?view.verifiedAt:null,readiness:view.needsSetup?'agent-failure':verified?'verified':view.hosting?'game-failure':'reserved',repairAction:null,
                approveUrl:null,detail:view.detail,groupShared:true,hosting:view.hosting};
            }
            return {state:view?.needsSetup?'error':'off',address:null,reservedAddress:null,joinAddress:null,verifiedAt:null,readiness:'off',repairAction:null,approveUrl:null,
              detail:view?.detail||'This group’s address is managed under Sharing → Group.',groupShared:true,hosting:Boolean(view?.hosting)};
          }
          // The address checks confirmed this world's own address was deleted on playit.gg: say so (never a dead
          // "Try again"), and offer the one action that helps.
          const deletedPart=typeof addressHealth!=='undefined'?addressHealth?.deletedPart('own:'+selected.id):null;
          if(method==='publicAddressStatus'&&deletedPart&&typeof deletedOwnStatus==='function')return deletedOwnStatus(deletedPart);
          if(method==='publicAddressReplace'){
            // "Set up a new address": a deleted tunnel gets a new one from this PC's agent; a deleted agent is replaced
            // (one playit window). playit is asked again first, so a working address is never thrown away.
            const ownership=(selected as any).ownership;
            if(selected.group&&ownership&&!(ownership.owner===(latest as any).deviceId&&['owned','hosting'].includes(ownership.state)))
              throw new Error('This shared world is not held by this PC right now. Its address is set up automatically on whichever PC starts it.');
            const status=await publicAddress.replaceDeleted(selected,latest.servers);
            addressHealth?.forget('own:'+selected.id);
            if(!await publicAddress.agentApproved(selected.id))await openPlayitApprovalWhenReady(()=>publicAddress.agentStatus(selected.id),40);
            const agent=publicAddress.agentStatus(selected.id);
            return agent.state==='approve'?{...publicAddress.status(selected),state:'approve',approveUrl:agent.approveUrl,detail:agent.detail}:status;
          }
          if(method==='publicAddressReapprove'){
            // The user deleted this PC's playit agent: forget it, approve a new one (one playit window), and give this
            // server a new address when the approval completes. Refused while playit still has the agent.
            const ownership=(selected as any).ownership;
            if(selected.group&&ownership&&!(ownership.owner===(latest as any).deviceId&&['owned','hosting'].includes(ownership.state)))
              throw new Error('This shared world is not held by this PC right now. Its address is set up automatically on whichever PC starts it.');
            await publicAddress.reapprove(selected,latest.servers);
            await openPlayitApprovalWhenReady(()=>publicAddress.agentStatus(selected.id),40);
            const agent=publicAddress.agentStatus(selected.id);
            return agent.state==='approve'?{...publicAddress.status(selected),state:'approve',approveUrl:agent.approveUrl,detail:agent.detail}:publicAddress.status(selected);
          }
          if(method==='publicAddressEnable'){
            // A shared world held by another PC (or resting on the always-on PC) gets its address from whoever
            // hosts it; reserving one here would create a second, misleading address for the same world.
            const ownership=(selected as any).ownership;
            if(selected.group&&ownership&&!(ownership.owner===(latest as any).deviceId&&['owned','hosting'].includes(ownership.state)))
              throw new Error('This shared world is not held by this PC right now. Its address is set up automatically on whichever PC starts it.');
            // The user pressed Turn on: a deleted playit agent is re-approved in this same press (once), never a dead end.
            let status=await publicAddress.enable(selected,latest.servers,{heal:true});
            // First-use provider approval is inline in this one action: give the background flow a bounded
            // moment to surface its approval URL, open it once, and keep the second button as a fallback.
            for(let attempt=0;attempt<10&&!status.approveUrl&&['starting','downloading'].includes(status.state);attempt++){
              await new Promise(resolve=>setTimeout(resolve,250));
              status=await publicAddress.refresh(selected,false);
            }
            if(status.state==='approve'&&status.approveUrl)showPlayitApproval(status.approveUrl);
            return status;
          }
          if(method==='publicAddressDisable')return publicAddress.disable(selected);
          if(method==='publicAddressStatus'){const status=await publicAddress.refresh(selected);syncHolderEndpoint(latest,helperPorts);return status;}
          const status=publicAddress.status(selected),url=status.approveUrl??publicAddress.agentStatus(selected.id).approveUrl;
          if(url)showPlayitApproval(url);
          return status;
        }
        case 'pairAlwaysOn':

          return backend.pairAlwaysOn(p as {code:string;name:string});
        case 'searchSetupMods':return backend.searchSetupMods(p as {query:string;gameVersion:string;offset:number;loader?:ModLoader;sort?:ModSort}&ModSearchFilters);
        case 'setupFabricMods':return backend.setupFabricMods(p as {projectIds:string[];targets?:Record<string,ModSide[]>});
        case 'searchModpacks':return backend.searchModpacks(p as {query:string;offset:number;gameVersion?:string;loader?:ModLoader;sort?:ModSort});
        case 'pickMrpack':{
          const picked=await dialog.showOpenDialog(window,{title:'Choose a Modrinth modpack (.mrpack)',buttonLabel:'Inspect modpack',filters:[{name:'Modrinth modpack',extensions:['mrpack']}],properties:['openFile']});
          if(picked.canceled||!picked.filePaths[0])return null;
          const filePath=picked.filePaths[0];
          const inspection=await inspectMrpack(filePath);
          const token=randomUUID();
          if(pickedMrpacks.size>=16){const oldest=pickedMrpacks.keys().next().value;if(oldest)pickedMrpacks.delete(oldest);}
          pickedMrpacks.set(token,filePath);
          return {token,filename:path.basename(filePath),inspection};
        }
        case 'createServerFromMrpack':{
          if(p.eulaAccepted!==true)throw new Error('Explicit Minecraft EULA acceptance is required before creating a server');
          let mrpackPath:string|undefined;
          if(p.source==='local'){
            mrpackPath=pickedMrpacks.get(p.token as string);
            if(!mrpackPath)throw new Error('Choose the local .mrpack file again before creating the server');
          }
          const created=await backend.createServerFromMrpack({
            name:p.name as string,javaExecutable:p.javaExecutable as string,memoryMiB:p.memoryMiB as number,eulaAccepted:true,
            source:p.source as 'modrinth'|'local',
            ...(p.source==='modrinth'?{projectId:p.projectId as string}:{mrpackPath}),
          });
          if(p.source==='local'&&typeof p.token==='string')pickedMrpacks.delete(p.token);
          try{
            const state=await backend.getState(),server=state.servers.find(entry=>entry.id===created.serverId);
            if(server){
              await publicAddress.dedicate?.(server.id);
              if(await publicAddress.agentApproved(server.id))await publicAddress.enable(server,state.servers);
              else{
                await publicAddress.markPending(server.id);
                if(!profileArgument&&process.env.SEEDHOST_TEST_LOOPBACK!=='1')void publicAddress.prefetchBinary().catch(()=>undefined);
              }
            }
          }catch{appNotice='Your modpack server was created. Its public address setup needs attention — open Join address controls to retry.';}
          return created;
        }
        case 'previewServerUpgrade':return backend.previewServerUpgrade(p.id,{targetGameVersion:p.targetGameVersion,...(p.targetLoader?{targetLoader:p.targetLoader as ServerLoader}:{})});
        case 'upgradeServer':{
          const state=await backend.getState();
          if(!state.server||state.server.id!==p.id)throw new Error('The selected server changed. Refresh before continuing.');
          return backend.upgradeServer(p.id,{targetGameVersion:p.targetGameVersion,updateMods:p.updateMods,...(p.targetLoader?{targetLoader:p.targetLoader as ServerLoader}:{}),...(p.allowOlder===true?{allowOlder:true}:{})});
        }
        case 'listUpgradeVersions':return backend.listUpgradeVersions(p.id,p.loader?{loader:p.loader as ServerLoader}:{});
        case 'previewOptimize':return backend.previewOptimize(p.id,{switchToFabric:p.switchToFabric===true,fastRedstone:p.fastRedstone===true});
        case 'optimizeServer':{
          const state=await backend.getState();
          if(!state.server||state.server.id!==p.id)throw new Error('The selected server changed. Refresh before continuing.');
          return backend.optimizeServer(p.id,{fastRedstone:p.fastRedstone===true,switchToFabric:p.switchToFabric===true,...(typeof p.signature==='string'?{signature:p.signature}:{})});
        }
        case 'undoOptimize':{
          const state=await backend.getState();
          if(!state.server||state.server.id!==p.id)throw new Error('The selected server changed. Refresh before continuing.');
          return backend.undoOptimize(p.id);
        }
        case 'listServerVersions':return new ServerSetupClient().listVersions();
        case 'discoverJava':return discoverJava(path.join(root,'runtimes'));
        case 'pickJava':{
          const selected=await dialog.showOpenDialog(window,{title:'Choose an installed Java executable (java or java.exe)',properties:['openFile'],...(process.platform==='win32'?{filters:[{name:'Java executable',extensions:['exe']}]}:{})});
          if(selected.canceled||!selected.filePaths[0])return null;

          return probeJava(selected.filePaths[0],30_000);
        }
        case 'createServer':{
          const input={...p} as CreateServerInput;
          if(input.eulaAccepted!==true)throw new Error('Explicit Minecraft EULA acceptance is required before creating a server');
          const created=await backend.createServer(input);
          try {
            const state=await backend.getState(),server=state.servers.find(entry=>entry.id===created.serverId);
            if(!server)throw new Error("The created server is no longer in the library");
            // Public by default: with an approved playit agent the address is reserved right away; otherwise the
            // world waits for the one-time approval (setup guide or its Join address card) and is published then.
            await publicAddress.dedicate?.(server.id);
            if(await publicAddress.agentApproved(server.id))await publicAddress.enable(server,state.servers);
            else{
              await publicAddress.markPending(server.id);
              if(!profileArgument&&process.env.SEEDHOST_TEST_LOOPBACK!=='1')void publicAddress.prefetchBinary().catch(()=>undefined);
            }
          }
          catch { appNotice='Your server was created. Its public address setup needs attention — open the server’s Join address controls to retry or review provider approval/limits.'; }
          return created;
        }
        case 'configureSimpleProfile':
          // The labelled Save action is explicit local consent; core validation remains unchanged.
          return backend.configureSimpleProfile(p as unknown as SimpleProfileInput);
        case 'saveGameGateway':return backend.saveGameGateway(p as {enabled:boolean;localPort:number});
        case 'checkGameGateway':return backend.checkGameGateway();
        case 'openSetupLink':{
          const url=setupLinks[p.page];
          if(!url)throw new Error('Invalid setup link');
          return shell.openExternal(url);
        }
        case 'openIssueReport':{
          const url=buildIssueReportUrl(p as unknown as IssueReportInput,{version:app.getVersion(),platform:process.platform,arch:process.arch});
          await shell.openExternal(url);
          return {opened:true};
        }
        case 'saveOnboarding':{
          const {serverId,...progress}=p;
          return backend.saveOnboarding(progress,await (await helperForSelected()).status(),serverId as string|null|undefined);
        }
        case 'listSnapshots':return backend.listSnapshots();
        case 'restoreSnapshot':

          return backend.restoreSnapshot(p.snapshotId);
        case 'chooseServerImport':{
          let filePath:string;
          if(typeof p.path==='string')filePath=p.path;
          else{
            const picked=await dialog.showOpenDialog(window,{
              title:'Choose a server .zip, or any file inside a server folder',
              buttonLabel:'Import server',
              filters:[
                {name:'Server .zip or server files',extensions:['zip','properties','jar','txt','json','yml','yaml','toml','bat','sh']},
                {name:'All files',extensions:['*']},
              ],
              properties:['openFile'],
            });
            if(picked.canceled||!picked.filePaths[0])return null;
            filePath=picked.filePaths[0];
          }
          const target=await resolveImportTarget(filePath);
          const token=randomUUID();
          if(target.kind==='zip'){
            if(pickedServerZips.size>=16){const oldest=pickedServerZips.keys().next().value;if(oldest)pickedServerZips.delete(oldest);}
            pickedServerZips.set(token,await inspectImport(target.path,'zip'));
            return {token,filename:target.filename,bytes:target.bytes,kind:'zip'};
          }
          if(pickedServerFolders.size>=16){const oldest=pickedServerFolders.keys().next().value;if(oldest)pickedServerFolders.delete(oldest);}
          pickedServerFolders.set(token,await inspectImport(target.path,'folder',filePath));
          return {token,filename:target.filename,kind:'folder'};
        }
        case 'chooseServerZip':{
          let filePath:string;
          if(typeof p.path==='string')filePath=p.path;
          else{
            const picked=await dialog.showOpenDialog(window,{title:'Choose a .zip of a whole Minecraft server folder',buttonLabel:'Import server',filters:[{name:'Server .zip',extensions:['zip']}],properties:['openFile']});
            if(picked.canceled||!picked.filePaths[0])return null;
            filePath=picked.filePaths[0];
          }
          const info=await lstat(filePath).catch(()=>null);
          if(!info||!info.isFile()||info.isSymbolicLink()||!/\.zip$/i.test(filePath))throw new Error('Choose a .zip file of a whole server folder.');
          const token=randomUUID();
          if(pickedServerZips.size>=16){const oldest=pickedServerZips.keys().next().value;if(oldest)pickedServerZips.delete(oldest);}
          pickedServerZips.set(token,await inspectImport(filePath,'zip'));
          return {token,filename:path.basename(filePath),bytes:info.size};
        }
        case 'importServerZip':{
          const archive=await checkedImport(pickedServerZips.get(p.token as string),'zip');
          if(!archive)throw new Error('Choose the server .zip again before importing.');
          const created=await backend.importServerZip(archive,{name:p.name as string,eulaAccepted:p.eulaAccepted===true});
          pickedServerZips.delete(p.token as string);
          // Same as a created server: an approved PC reserves the imported world's own address right away.
          try{
            const state=await backend.getState(),server=state.servers.find(entry=>entry.id===created.serverId);
            if(server){
              await publicAddress.dedicate?.(server.id);
              if(await publicAddress.agentApproved(server.id))await publicAddress.enable(server,state.servers);
              else{
                await publicAddress.markPending(server.id);
                if(!profileArgument&&process.env.SEEDHOST_TEST_LOOPBACK!=='1')void publicAddress.prefetchBinary().catch(()=>undefined);
              }
            }
          }catch{appNotice='Server imported. Its public address needs attention: open its Tunnels tab.';}
          return created;
        }
        case 'chooseServerFolder':{
          let folder:string;
          if(typeof p.path==='string')folder=p.path;
          else{
            const picked=await dialog.showOpenDialog(window,{title:'Choose a stopped Minecraft server folder',buttonLabel:'Import server',properties:['openDirectory']});
            if(picked.canceled||!picked.filePaths[0])return null;
            folder=picked.filePaths[0];
          }
          const info=await lstat(folder).catch(()=>null);
          if(!info||!info.isDirectory()||info.isSymbolicLink())throw new Error('Choose a server folder or a .zip of one.');
          const token=randomUUID();
          if(pickedServerFolders.size>=16){const oldest=pickedServerFolders.keys().next().value;if(oldest)pickedServerFolders.delete(oldest);}
          pickedServerFolders.set(token,await inspectImport(folder,'folder'));
          return {token,filename:path.basename(folder),kind:'folder'};
        }
        case 'pendingWorldHandoff':return worldHandoffView();
        case 'dismissWorldHandoff':{
          const token = p.token as string, entry = queuedWorldHandoffs.get(token);
          if (!entry?.stamp || entry.busy) throw new Error('This world is no longer waiting for import.');
          await retireWorldHandoff(token);
          return {dismissed:true};
        }
        case 'importSingleplayerWorld':{
          const created=await importPreviewedWorld(p.token as string,p.name as string,p.eulaAccepted===true);
          // Same as a created server: an approved PC reserves the world's own address right away.
          try{
            const state=await backend.getState(),server=state.servers.find(entry=>entry.id===created.serverId);
            if(server){
              await publicAddress.dedicate?.(server.id);
              if(await publicAddress.agentApproved(server.id))await publicAddress.enable(server,state.servers);
              else{
                await publicAddress.markPending(server.id);
                if(!profileArgument&&process.env.SEEDHOST_TEST_LOOPBACK!=='1')void publicAddress.prefetchBinary().catch(()=>undefined);
              }
            }
          }catch{appNotice='World imported. Its public address needs attention: open its Tunnels tab.';}
          return created;
        }
        case 'importServerFolder':{
          const picked=pickedServerFolders.get(p.token as string);
          const confirmSelection=async()=>{
            if(!await checkedImport(picked,'folder'))throw new Error('Choose the server folder again before importing.');
          };
          await confirmSelection();
          const created=await backend.importServerFolder(picked!.path,{name:p.name as string,eulaAccepted:p.eulaAccepted===true},undefined,confirmSelection);
          pickedServerFolders.delete(p.token as string);
          // Same as a created server: an approved PC reserves the imported world's own address right away.
          try{
            const state=await backend.getState(),server=state.servers.find(entry=>entry.id===created.serverId);
            if(server){
              await publicAddress.dedicate?.(server.id);
              if(await publicAddress.agentApproved(server.id))await publicAddress.enable(server,state.servers);
              else{
                await publicAddress.markPending(server.id);
                if(!profileArgument&&process.env.SEEDHOST_TEST_LOOPBACK!=='1')void publicAddress.prefetchBinary().catch(()=>undefined);
              }
            }
          }catch{appNotice='Server imported. Its public address needs attention: open its Tunnels tab.';}
          return created;
        }
        case 'importServer':{
          const selected=await dialog.showOpenDialog(window,{title:'Choose a stopped Minecraft Java server — never import a running world',buttonLabel:'Import stopped server',properties:['openDirectory']});
          if(selected.canceled||!selected.filePaths[0])return null;
          const before=await Promise.resolve().then(()=>backend.getState()).then(state=>new Set(state.servers.map(entry=>entry.id))).catch(()=>null);
          const imported=await backend.importExisting(selected.filePaths[0],true);
          // Same as a created server: an approved PC reserves the imported world's own address right away.
          if(before)try{
            const state=await backend.getState(),server=state.servers.find(entry=>!before.has(entry.id));
            if(server){
              await publicAddress.dedicate?.(server.id);
              if(await publicAddress.agentApproved(server.id))await publicAddress.enable(server,state.servers);
              else{
                await publicAddress.markPending(server.id);
                if(!profileArgument&&process.env.SEEDHOST_TEST_LOOPBACK!=='1')void publicAddress.prefetchBinary().catch(()=>undefined);
              }
            }
          }catch{appNotice='Your server was imported. Its public address setup needs attention — open its Tunnels tab to retry.';}
          return imported;
        }
        case 'saveProfile':return backend.saveProfile(p as {executable:string;args:string[]});
        case 'startServer':{
          let captured:{id:string;dir:string}|null=null;
          const result=await backend.startServerWithApproval(async approval=>{
            // Bind the exact world id to the approved server directory now, under the approval gate. A later
            // selection change is never resolved as the started world, and its cached verification is stale.
            const snapshot=await backend.getState(),selected=snapshot.server;
            if(selected&&selected.serverDir===approval.serverDir){captured={id:selected.id,dir:approval.serverDir};publicAddress.invalidateVerification(selected.id);}
            // The explicit Start server action approves the captured local launch profile.
            // Receiving a world never calls this handler or starts code automatically.
            // Backend still revalidates the captured profile, snapshots and ownership before spawn.
            return true;
          });
          if(captured&&process.env.SEEDHOST_TEST_LOOPBACK!=='1'){
            const world=captured as {id:string;dir:string};
            try{
              const latest=await backend.getState();
              const entry=latest.servers.find(server=>server.id===world.id)??(latest.server?.id===world.id?latest.server:null);
              if(!entry)throw new Error('The started world is no longer in the library; its public address was not changed.');
              if(latest.server?.id===world.id&&latest.server.serverDir!==world.dir)throw new Error('The selected server changed while starting; its public address was not changed.');
              // Never pops playit's sign-in on start; until this PC is approved the world stays LAN/relay-only.
              if(await publicAddress.agentApproved(entry.id)){
                if(entry.game==='rust'){
                  void publicAddress.enableRust(entry,entry.playerPort).catch(()=>undefined);
                }else{
                  await publicAddress.enable(entry,latest.servers);void publicAddress.probeNow(entry).catch(()=>undefined);
                }
              }
              if(entry.game!=='rust')void publishBedrock(world.id).catch(()=>undefined);
            }catch(error){
              appNotice='Server started, but its public address could not be set up: '+String((error as Error)?.message??error).replace(/[a-fA-F0-9]{32,}/g,'[redacted]').slice(0,300);
            }
          }
          void publishHolderEndpointNow();
          return result;
        }
        case 'stopServer':{
          const before=await backend.getState(),world=before.server;
          const result=await backend.stopServer();
          // Stop is the lifecycle boundary: cached verification for the captured world is stale now, and
          // the renderer drops the copy action at once instead of waiting for the provider poll.
          if(world)publicAddress.invalidateVerification(world.id);
          publishHolderEndpoint(null);
          return result;
        }
        case 'forceStopServer':return await confirmForceStop(p.serverId,p.attemptId)?true:null;
        case 'createSnapshot':return backend.createSnapshot();
        case 'sendCommand':return backend.sendCommand(p.command,p.id);
        case 'clearConsole':return backend.clearConsole(p.id as string);
        case 'saveSettings':{
          await backend.saveSettings(p as any);
          const current=await backend.getState();
          syncLoginItem(current.settings.startAtLogin,current.appPrefs.startMinimizedToTray);
          return;
        }
        case 'saveAppHostingPrefs':{
          const saved=await backend.saveAppHostingPrefs(p as {startMinimizedToTray:boolean});
          const current=await backend.getState();
          syncLoginItem(current.settings.startAtLogin,saved.startMinimizedToTray);
          return saved;
        }
        case 'saveServerHostingPrefs':{
          const {id,...rest}=p;
          return backend.saveServerHostingPrefs(id,rest as ServerHostingPrefsPatch & {clearBackupMirrorDir?:boolean});
        }
        case 'pickBackupMirrorDir':{
          const picked=await dialog.showOpenDialog(window,{title:'Choose a backup mirror folder (external drive, OneDrive, Google Drive, or NAS)',buttonLabel:'Mirror backups here',properties:['openDirectory','createDirectory']});
          if(picked.canceled||!picked.filePaths[0])return null;
          return backend.setBackupMirrorDir(p.id,picked.filePaths[0]);
        }
        case 'mirrorLatestBackup':return backend.mirrorLatestBackup(p.id);
        case 'renameSnapshot':return backend.renameSnapshot(p.id,p.snapshotId,p.name);
        case 'pinSnapshot':return backend.pinSnapshot(p.id,p.snapshotId,p.pinned);
        case 'deleteSnapshot':return backend.deleteSnapshot(p.id,p.snapshotId);
        case 'scanStorage':return backend.scanStorage({scope:p.scope});
        case 'freeUpSpace':
          if (!p.review) throw new Error('Review space again.');
          return backend.freeUpSpace({scope:p.scope,categories:p.categories,review:p.review});
        case 'listCrashReports':return backend.listCrashReports(p.id);
        case 'readCrashReport':return backend.readCrashReport(p.id,p.filename);
        case 'probeTickHealth':return backend.probeTickHealth(p.id);
        case 'getServerPerformance':return backend.getServerPerformance(p.id);
        case 'manageOperator':{
          // OP is still its own privileged channel (managePlayer can never grant it); the renderer asks for an
          // explicit in-app confirmation before calling this, so no native popup is shown here.
          const state=await backend.getState();
          if(!state.server||state.server.id!==p.id)throw new Error('The selected server changed. Refresh before continuing.');
          return backend.manageOperator(p.id,p.action,p.name);
        }
        case 'addPeer':return backend.addPeer(p as any);
        case 'startPeerListener':return backend.startPeerListener();
        case 'sendSnapshot':return backend.sendSnapshot(p.fingerprint);
        case 'handoff':return backend.handoff(p.fingerprint);
        case 'searchMods':return backend.searchMods(p as {query:string;offset:number;sort?:ModSort}&ModSearchFilters);
        case 'saveModTarget':return backend.saveModTarget(p as any);
        case 'installMod':

          return backend.installMod(p as any);
        case 'openModPage':return shell.openExternal('https://modrinth.com/mod/'+encodeURIComponent(p.slug));
        case 'createInvite':

          return backend.createInvite();
        case 'createGroupInvite':
          return backend.createGroupInvite(p.fingerprint as string, (p.serverId as string | null) ?? null);
        case 'pendingGroupInvite':{
          // 1. Explicit seedhost:// protocol deep link from launch, second-instance, or open-url.
          if(queuedProtocolInviteToken){
            const queued=pendingInviteTokens.get(queuedProtocolInviteToken);
            if(queued&&!dismissedInviteCodes.has(queued.preview.code)&&!backend.isOwnOrJoinedGroup(queued.preview.relayFingerprint)){
              return inviteClientView(queued);
            }
            queuedProtocolInviteToken=null;
          }
          // 2. Post-install deferred handoff: if the friend downloaded from seedhost.org/join, the page copied a
          // valid checksummed SeedHost group invite link. Never expose arbitrary clipboard text to the renderer,
          // and never prompt the owner or an already-joined member.
          if(process.env.SEEDHOST_TEST_LOOPBACK==='1')return null; // Automated checks: whatever the person running them copied is not theirs.
          let clip='';
          try{clip=String(await clipboard.readText()??'');}catch{return null;}
          const parsed=parseGroupJoinLink(clip);
          if(!parsed||dismissedInviteCodes.has(parsed.code)||backend.isOwnOrJoinedGroup(parsed.relayFingerprint))return null;
          const entry=registerGroupInvite(parsed,'clipboard');
          return inviteClientView(entry);
        }
        case 'dismissGroupInvite':{
          const entry=pendingInviteTokens.get(p.token as string);
          if(entry){
            dismissedInviteCodes.add(entry.preview.code);
            if(queuedProtocolInviteToken===entry.token)queuedProtocolInviteToken=null;
            pendingInviteTokens.delete(entry.token);
          }
          return {dismissed:true};
        }
        case 'parseGroupInvite':{
          const parsed=parseGroupJoinLink(p.input as string);
          if(!parsed)throw new Error('That doesn’t look like a valid SeedHost group invite link or code.');
          if(backend.isOwnOrJoinedGroup(parsed.relayFingerprint))throw new Error('This PC is already in that hosting group.');
          dismissedInviteCodes.delete(parsed.code);
          const entry=registerGroupInvite(parsed,'paste');
          return inviteClientView(entry);
        }
        case 'acceptGroupInviteLink':{
          const entry=pendingInviteTokens.get(p.token as string);
          if(!entry)throw new Error('This group invitation is no longer ready. Open the link or paste it again.');
          const joined=await backend.joinHostingGroup({code:entry.preview.code,name:p.name as string,serverId:null,adoptable:true});
          dismissedInviteCodes.add(entry.preview.code);
          if(queuedProtocolInviteToken===entry.token)queuedProtocolInviteToken=null;
          pendingInviteTokens.delete(entry.token);
          return joined;
        }
        case 'listFriends':return backend.listFriends();
        case 'previewInvite': {
          return previewInvite(p.code);
        }
        case 'joinWithInvite': {
          decodeInvite(p.code); // Retain privileged validation even without a second popup.

          return backend.joinWithInvite(p as {code:string;name:string});
        }
        case 'addMods':{
          // Paths come only from the native picker, never from the renderer.
          const client=p.kind==='client';
          const picked=await dialog.showOpenDialog(window,{title:client?'Add client-only mods (for players)':'Add server mods or plugins',buttonLabel:client?'Add mods':'Add files',filters:[{name:'Minecraft mods / plugins',extensions:['jar']}],properties:['openFile','multiSelections']});
          if(picked.canceled||!picked.filePaths.length)return [];
          return backend.addMods(p.kind,picked.filePaths);
        }
        case 'removeMod':return backend.removeMod(p.kind,p.name,undefined,p.revision);
        case 'describeInstalledMods':return backend.describeInstalledMods();
        case 'updateMod':return backend.updateMod({kind:p.kind,name:p.name,revision:p.revision});
        case 'updateAllMods':return backend.updateAllMods(undefined,p.revision);
        case 'exportClientPack':{
          const state=await backend.getState();
          const saved=await dialog.showSaveDialog(window,{title:'Save the client mod pack',buttonLabel:'Save pack',defaultPath:path.join(app.getPath('downloads'),(state.server?.name||'server').replace(/[^\w .-]+/g,'_')+' client mods.zip'),filters:[{name:'Zip archive',extensions:['zip']}]});
          if(saved.canceled||!saved.filePath)return;
          const destination=/\.zip$/i.test(saved.filePath)?saved.filePath:saved.filePath+'.zip';
          // The address players use: the group's one address, or this server's own.
          const id=state.server?.id,entry=state.servers.find(server=>server.id===id);
          const shared=id?await backend.groupAddressStatus(id).catch(()=>null):null;
          return backend.exportClientPack(destination,{address:shared?.address??(entry&&!entry.group?publicAddress.status(entry).reservedAddress:null)??null});
        }
        case 'listLaunchers':return backend.listLaunchers();
        case 'addPackToLauncher':{
          const result=await backend.addPackToLauncher(p.launcher as LauncherId,{downloadsDir:app.getPath('downloads')});
          if(result.file)shell.showItemInFolder(result.file);
          return {...result,file:result.file?path.basename(result.file):null};
        }
        case 'exportClientMrpack':{
          const state=await backend.getState();
          const saved=await dialog.showSaveDialog(window,{title:'Save the client pack for friends',buttonLabel:'Save pack',defaultPath:path.join(app.getPath('downloads'),(state.server?.name||'server').replace(/[^\w .-]+/g,'_')+'-client.mrpack'),filters:[{name:'Modrinth modpack',extensions:['mrpack']}]});
          if(saved.canceled||!saved.filePath)return;
          const destination=/\.mrpack$/i.test(saved.filePath)?saved.filePath:saved.filePath+'.mrpack';
          return backend.exportClientMrpack(destination);
        }
        case 'saveRelay':return backend.saveRelay(p.relay);
        case 'checkRelay':return backend.checkRelay();
        case 'syncGroupWorld':return backend.syncGroupWorld();
        case 'undoModChange':return backend.undoModChange();
        case 'parkAtRelay':return backend.parkAtRelay();
        case 'claimFromRelay':return backend.claimFromRelay();
        case 'cleanUp':return backend.cleanUp();
        case 'getWindowState':return windowState();
        case 'setWindowTheme':if(typeof saveWindowTheme==='function')saveWindowTheme(root,p.theme);return {theme:p.theme};
        case 'updateStatus':return updater.status();
        case 'updateCheck':{const status=await updater.check();pushToRenderer({type:'update',status});return status;}
        case 'updateDownload':{const status=await updater.download();pushToRenderer({type:'update',status});return status;}
        case 'updateInstall':{
          const updateStatus=updater.status();
          const staged=updateStatus.staged;
          if(!staged)throw new Error('No verified update is staged yet; download an update first');
          if(!app.isPackaged&&staged.mode!=='source')throw new Error('Updates install only in the packaged app');
          if(process.platform!=='win32'&&process.platform!=='linux')throw new Error('Automatic install is available on Windows and Linux only');
          const state=await backend.getState();
          if(state.busy||state.server?.processAlive||Boolean(state.server?.stopRecovery)||state.servers.some(server=>['running','starting','stopping'].includes(server.state)))throw new Error('Stop the server before installing an update');

          await updater.install();
          // Give the IPC reply a brief beat to paint the restarting banner before quitting for the swap.
          // Confirm the quit actually starts; otherwise the renderer would wait on a permanent modal.
          const restarted = await new Promise<boolean>((resolve) => {
            const fallback = setTimeout(() => resolve(false), 20_000);
            setTimeout(() => {
              Promise.resolve().then(() => quit()).then((started) => {
                clearTimeout(fallback); resolve(Boolean(started));
              }).catch(() => { clearTimeout(fallback); resolve(false); });
            }, 150);
          });
          if (!restarted) throw new Error('SeedHost could not restart for the update. Wait for current work to finish, then press Restart & update again.');
          return updater.status();
        }
        // Wayland tiling compositors may ignore native minimize requests; the tray keeps a hidden window recoverable.
        case 'windowMinimize':if(process.platform==='linux' && process.env.WAYLAND_DISPLAY)window.hide();else window.minimize();return windowState();
        case 'windowToggleMaximize':if(windowState().fullScreen)window.setFullScreen(false);else if(window.isMaximized())window.unmaximize();else window.maximize();return windowState();
        case 'windowToggleFullscreen':window.setFullScreen(!windowState().fullScreen);return windowState();
        case 'windowClose':clearTimeout(closeAnswer);window.hide();return;
        case 'quitApp':clearTimeout(closeAnswer);void quit();return;
        case 'dataLocationInfo':return {current:root,defaultPath:defaultRoot};
        case 'relocateDataLocation':return await moveDataLocation();
        // Recovery consent is scoped to the captured world and this selection epoch. The check runs here,
        // in the privileged path, before the core method sees any recovery request.
        case 'recoverStopped':{
          const target=typeof p.id==='string'?p.id:null,epoch=selectionEpochNow();
          const confirmRecoveryContext=async():Promise<void>=>{
            const current=await backend.getState();
            if(!current.server||epoch!==selectionEpochNow())throw new Error('The selected server changed. Refresh before recovering.');
            if(target!==null){if(current.server.id!==target)throw new Error('The selected server changed. Refresh before recovering.');}
            // A group-bound world is recovered only for its exact captured id: the legacy id-less path must
            // never authorize custody recovery of a hosting-group world.
            else if(Boolean((current.server as unknown as {group?:unknown}).group))throw new Error('This hosting group world requires its captured world id. Refresh before recovering.');
          };
          await confirmRecoveryContext();
          return backend.recoverStopped(p.confirmed as boolean);
        }
        // Read-only, authenticated recovery evidence for the active group world; never mutates custody.
        case 'groupRecoveryStatus':return backend.groupRecoveryStatus();
        // Read-only views of who hosts a group server elsewhere; asking for stats is what makes the host sample them.
        case 'groupHostingOverview':return backend.groupHostingOverview();
        case 'groupHostStats':return backend.groupHostStats(p.id);
        case 'groupHostConsole':return backend.groupHostConsole(p.id,p.after);
        case 'groupConsoleCommand':return backend.groupConsoleCommand(p.id,p.command);
        // Owner-only, explicitly confirmed recovery of a world whose host PC is gone. The relay enforces the
        // ten-minute silence rule and the live-session rule; this path only carries the user's confirmation.
        case 'recoverStuckHosting':return backend.recoverStuckHosting(p.confirmed as boolean);
        // Confirmed release of a direct hand-off whose recipient never answered; never grants the world to anyone.
        case 'withdrawDirectHandoff':return backend.withdrawDirectHandoff(p.confirmed as boolean);

        // ---- Rust Dedicated Server IPC handlers ----
        case 'createRustServer':{
          return backend.createRustServer({
            ...(p as any),
            onProgress:(progress)=>{pushToRenderer({type:'rust-progress',progress});},
          });
        }
        case 'updateRustServer':{
          return backend.updateRustServer(p.id as string,(progress)=>{pushToRenderer({type:'rust-progress',serverId:p.id,progress});});
        }
        case 'getRustInfo':return backend.getRustInfo(p.id as string);
        case 'updateRustConfig':return backend.updateRustConfig(p.id as string,p.patch as any,undefined,'revision' in p?p.revision as string:undefined);
        case 'setRustModFramework':{
          return backend.setRustModFramework(p.id as string,p.framework as 'vanilla'|'oxide',(progress)=>{pushToRenderer({type:'rust-progress',serverId:p.id,progress});});
        }
        case 'wipeRustServer':{
          const result=await backend.wipeRustServer(p.id as string,{mode:p.mode as 'map'|'full',...('seed' in p?{seed:p.seed}:{}),...('worldSize' in p?{worldSize:p.worldSize}:{}),...('revision' in p?{revision:p.revision as string}:{})});
          const {rconPassword,...config}=result.config;
          return {...result,config:{...config,hasRconPassword:Boolean(rconPassword)}};
        }
        case 'listRustPlugins':return backend.listRustPlugins(p.id as string);
        case 'pickInstallRustPlugin':{
          const revision=backend.rustRevision(p.id as string);
          const picked=await dialog.showOpenDialog(window,{title:'Install Oxide/uMod C# plugin (.cs)',buttonLabel:'Install plugin',filters:[{name:'Oxide C# Plugins',extensions:['cs']}],properties:['openFile','multiSelections']});
          if(picked.canceled||!picked.filePaths.length)return [];
          return backend.installRustPluginFiles(p.id as string,picked.filePaths,revision);
        }
        case 'installRustPluginSource':return backend.installRustPlugin(p.id as string,{filename:p.filename as string,code:p.code as string});
        case 'setRustPluginEnabled':return backend.setRustPluginEnabled(p.id as string,p.pluginName as string,p.enabled as boolean);
        case 'removeRustPlugin':return backend.removeRustPlugin(p.id as string,p.pluginName as string,undefined,'revision' in p?p.revision as string:undefined);
        case 'readRustPluginConfig':return backend.readRustPluginConfig(p.id as string,p.pluginName as string);
        case 'writeRustPluginConfig':return backend.writeRustPluginConfig(p.id as string,p.pluginName as string,p.content as string,
          'snapshotId' in p?{snapshotId:p.snapshotId as string,expectedHash:p.expectedHash as string|null}:undefined);
        case 'reloadRustPlugin':return backend.reloadRustPlugin(p.id as string,p.pluginName as string);
        case 'rustPlayerList':return backend.rustPlayerList(p.id as string);
        case 'rustAdminAction':return backend.rustAdminAction(p.id as string,p as any);
        case 'rustPublicAddressStatus':{
          if(!['pending','error'].includes(publicAddress.rustStatus(p.id as string).state))return publicAddress.rustStatus(p.id as string);
          const entry=(await backend.getState()).servers.find(s=>s.id===p.id);
          return entry?publicAddress.refreshRust(entry):publicAddress.rustStatus(p.id as string);
        }
        case 'rustPublicAddressEnable':{
          const state=await backend.getState();
          const entry=state.servers.find(s=>s.id===p.id);
          if(!entry)throw new Error('Rust server not found');
          return publicAddress.enableRust(entry,entry.playerPort);
        }
        case 'rustPublicAddressDisable':return publicAddress.disableRust(p.id as string);

        // ---- SeedHost Premium, Cloud Sync & DeepSeek Agentic Server Engineer IPC handlers ----
        case 'premiumStatus':{
          const linkError=await linkPremium();
          const generation=premiumClient.accountGeneration;
          const account=await accounts.status().catch(()=>null);
          const identity={signedIn:Boolean(account?.signedIn),username:account?.username??null};
          const info=await premiumClient.getSessionInfo();
          const changed=()=>generation!==premiumClient.accountGeneration;
          const unavailable=()=>({account:changed()?{signedIn:false,username:null}:identity,linkError:changed()?null:linkError,
            signedIn:false,subscription:null,autoSyncOnStop:false,baseUrl:info.baseUrl,catalog:premiumClient.getLocalCatalog(),error:null});
          if(changed()||linkError||!account?.signedIn||!account.username||account.username!==info.username)return unavailable();
          const status=await premiumClient.getSubscriptionOrSignedOut(account.online?()=>accounts.serviceTicket('premium'):undefined);
          return changed()?unavailable():{...status,linkError,account:identity};
        }
        case 'cloudGroupStatus':{
          // What the owner's "Keep in SeedHost Cloud" card shows. Signed out or no Cloud Sync is a normal answer, not an error.
          const linkError=await linkPremium();
          const generation=premiumClient.accountGeneration;
          const [session,account]=await Promise.all([premiumClient.getSessionInfo(),accounts.status().catch(()=>null)]);
          if(linkError||generation!==premiumClient.accountGeneration||!session.signedIn||!account?.signedIn||account.username!==session.username)return {signedIn:false,entitled:false,group:null};
          try{
            const info = await premiumClient.cloudGroups();
            if (generation !== premiumClient.accountGeneration) throw new Error('Cloud account changed. Try again.');
            const matches = info.groups.filter(g => g.group === p.fingerprint);
            if (matches.length > 1) throw new Error('Could not confirm the group. Check its status before trying again.');
            return { signedIn: true, entitled: info.entitled, quotaBytes: info.quotaBytes, usedBytes: info.usedBytes,
              releaseGraceMs: info.releaseGraceMs, group: matches[0] ?? null };
          }catch(error){
            if((error as {statusCode?:number}).statusCode===401)return {signedIn:false,entitled:false,group:null};
            if((error as {statusCode?:number}).statusCode===503)return {signedIn:true,entitled:false,unavailable:true,group:null};
            throw error;
          }
        }
        case 'cloudKeepGroup':{
          if(!keepOnline)throw new Error('SeedHost is still starting; try again in a moment.');
          const service = keepOnline, group = p.fingerprint as string, serverId = p.serverId as string;
          const generation = premiumClient.accountGeneration;
          const verifyOwner = async () => {
            const [session, account, state, keeper] = await Promise.all([
              premiumClient.getSessionInfo(), accounts.status().catch(() => null), backend.getState(), service.status(group, { fresh: true }),
            ]);
            if (generation !== premiumClient.accountGeneration || !session.signedIn || !account?.signedIn || session.username !== account.username) {
              throw new Error('The account changed. Check the group on the original account.');
            }
            const world = state.server;
            if (!world || world.id !== serverId || world.group?.fingerprint !== group || world.game !== 'minecraft') {
              throw new Error('The selected world or group changed. Check the original group.');
            }
            if (keeper.fingerprint !== group || !keeper.youOwn || keeper.online !== true || keeper.mode !== 'off') {
              throw new Error('Confirm the group owner and turn off Keep online on the other PC first.');
            }
            return world.name;
          };
          const worldName = await verifyOwner();
          return keepGroupInCloud({ premium: premiumClient, group, worldName,
            invite: async device => { await verifyOwner(); return backend.createInviteForGroup(group, device, serverId); },
            approve: async device => {
              await verifyOwner();
              return service.approve(group, device, true, () => {
                if (generation !== premiumClient.accountGeneration) throw new Error('The account changed. Check the original group.');
              });
            } });
        }
        case 'premiumQuote':return premiumClient.quoteLocal(p.selection as ModularSelection);
        case 'premiumCheckout':{
          const res=await premiumClient.checkout(p.selection as ModularSelection);
          if(res.mode==='stripe'&&res.checkoutUrl&&/^https:\/\//.test(res.checkoutUrl)){
            await shell.openExternal(res.checkoutUrl);
          }
          return res;
        }
        case 'premiumVerifyCheckout':return premiumClient.verifyCheckout(p.sessionId as string);
        case 'premiumResume':return premiumClient.resumeSubscription();
        case 'premiumPortal':{
          const res=await premiumClient.billingPortal();
          if(res.portalUrl&&/^https:\/\//.test(res.portalUrl)){
            await shell.openExternal(res.portalUrl);
          }
          return res;
        }
        case 'premiumSetAutoSync':return premiumClient.setAutoSyncOnStop(p.enabled as boolean);
        case 'cloudSyncList':{
          const generation=premiumClient.accountGeneration;
          const [session,account]=await Promise.all([premiumClient.getSessionInfo(),accounts.status().catch(()=>null)]);
          if(generation!==premiumClient.accountGeneration||!session.signedIn||!account?.signedIn||account.username!==session.username)throw new Error('Check your account and retry Premium.');
          const inventory = await premiumClient.listCloudSnapshots(p.serverId as string|undefined,p.cursor as string|undefined);
          if (generation !== premiumClient.accountGeneration) throw new Error('Cloud account changed. Try again.');
          const progress = premiumClient.cloudTransfers?.progress;
          return progress ? { ...inventory, progress } : inventory;
        }
        case 'cloudSyncUpload':{
          const transfer = p.transferId ? premiumClient.cloudTransfers.begin('upload', p.transferId as string) : undefined;
          try {
            // Bind the initiating account before the first world read, including sign-out and back in.
            const generation = premiumClient.accountGeneration;
            const check = () => {
              transfer?.signal.throwIfAborted();
              if (generation !== premiumClient.accountGeneration) throw new Error('Cloud account changed. Try again.');
            };
            const account=await premiumClient.getSessionInfo();
            check();
            if(!account.signedIn)throw new Error('Sign in to Cloud Sync before uploading.');
            if(p.username!==undefined&&p.username!==account.username)throw new Error('Cloud account changed. Try again.');
            const state=await backend.getState();
            check();
            const target=state.server?.id===p.serverId?state.server:null;
            if(!target)throw new Error('Select the server you want to sync to Cloud Storage first');
            if(target.state==='running'||target.state==='starting'||target.state==='stopping')throw new Error('Stop the server before uploading a verified Cloud Sync backup');
            return await backend.uploadCurrentSnapshot(target.id, saved => {
              check();
              return uploadServerSnapshotToCloud({
                client: premiumClient, account, transfer,
                serverId: saved.id, serverName: saved.name, game: saved.game === 'rust' ? 'rust' : 'minecraft',
                storeDir: saved.storeDir, snapshotId: saved.snapshotId,
                note: (p.note as string | undefined) ?? null, passphrase: p.passphrase as string | undefined,
              });
            });
          } finally { transfer?.finish(); }
        }
        case 'cloudSyncRestore':{
          const transfer = p.transferId ? premiumClient.cloudTransfers.begin('restore', p.transferId as string) : undefined;
          try {
            const generation=premiumClient.accountGeneration;
            const account = await premiumClient.getSessionInfo();
            const checkAccount = async () => {
              transfer?.signal.throwIfAborted();
              const now = await premiumClient.getSessionInfo();
              if (!account.signedIn || !now.signedIn || generation !== premiumClient.accountGeneration ||
                  account.username !== now.username || account.baseUrl !== now.baseUrl) {
                throw new Error('Cloud account changed. Try again.');
              }
            };
            const staging=await mkdtemp(path.join(os.tmpdir(),'seedhost-cloud-restore-'));
            try{
              await checkAccount();
              const dl=await downloadCloudSnapshotToFolder({
                client:premiumClient, transfer,
                cloudSnapshotId:p.cloudSnapshotId as string,
                destinationDir:staging,
                passphrase:p.passphrase as string|undefined,
              });
              await checkAccount();
              const inventory = await premiumClient.listCloudSnapshots(undefined, undefined, undefined, transfer?.signal);
              let saved = inventory.snapshots.find(snap => snap.id === p.cloudSnapshotId);
              if (!saved && inventory.nextCursor) {
                await checkAccount();
                saved = (await premiumClient.listCloudSnapshots(undefined, undefined, p.cloudSnapshotId as string, transfer?.signal)).snapshots.find(snap => snap.id === p.cloudSnapshotId);
              }
              await checkAccount();
              // The slow list above is the last network wait. Files unpacked and verified before it must still be exactly those.
              await dl.verifyUnchanged();
              if (!saved || saved.sha256 !== dl.sha256 || saved.game !== dl.game) {
                throw new Error('The selected cloud backup could not be verified. Reopen Cloud backups and try again.');
              }
              transfer?.startRestore();
              if(dl.game==='minecraft'){
                const {serverId,needsSetup}=await backend.restoreCloudBackup(staging,saved.serverName,checkAccount,dl.verifyUnchanged);
                return {restored:true,game:'minecraft',serverId,fileCount:dl.fileCount,detail:needsSetup?`The world is back in your library, but it needs setting up before it can start: ${needsSetup}`:'The world is back in your library, ready to start.'};
              }
              const {serverId,fileCount}=await backend.restoreRustCloudBackup(staging,checkAccount,dl.verifyUnchanged);
              return {restored:true,game:'rust',serverId,fileCount,detail:'Restored Rust saves & config from Cloud Sync. Press Download Rust files on its Overview before you start it.'};
            }finally{
              await rm(staging,{recursive:true,force:true}).catch(()=>undefined);
            }
          } finally { transfer?.finish(); }
        }
        case 'cloudSyncDelete':return premiumClient.deleteCloudSnapshot(p.cloudSnapshotId as string);
        case 'cloudSyncSetRetention':{
          const session = await premiumClient.getSessionInfo();
          if (!session.signedIn || session.username !== p.username) throw new Error('Cloud account changed. Try again.');
          return premiumClient.setCloudRetention({serverId:p.serverId,game:p.game,keepAutomatic:p.keepAutomatic});
        }
        case 'cloudSyncCancel':return premiumClient.cloudTransfers.cancel(p.transferId as string);
        case 'agentHelperState':return agentHelper.getState();
        case 'agentHelperSend':return agentHelper.sendUserMessage(p.prompt as string,
          p.requestId ? { requestId: p.requestId as string, emit: pushToRenderer, ...(p.triage === true ? { triage: true } : {}) } : undefined,
          p.serverId as string | null | undefined);
        case 'agentHelperApprove':return agentHelper.approveProposal(p.proposalId as string,{stopAndRestartIfRunning:Boolean(p.stopAndRestartIfRunning)});
        case 'agentHelperUndo':return agentHelper.undoProposal(p.proposalId as string);
        case 'agentHelperReject':return agentHelper.rejectProposal(p.proposalId as string);
        case 'agentHelperSetAutoApprove':return agentHelper.setAutoApproveSafeFixes(p.enabled as boolean, p.serverId as string | null | undefined);
        case 'agentHelperReset':await agentHelper.resetConversation(p.serverId as string | null | undefined);return agentHelper.getState();
        default:throw new Error('This operation is not available in this build');
      }};
      try{return await answer();}catch(error){throw typeof inPlainWords==='function'?inPlainWords(error):error;}
    });
    tray=new Tray(trayIcon);tray.setToolTip('SeedHost — Minecraft servers you share with friends');
    tray.setContextMenu(Menu.buildFromTemplate([{label:'Open SeedHost',click:show},{type:'separator'},{label:'Quit safely',click:()=>{void quit();}}]));
    tray.on('double-click',show);
    Menu.setApplicationMenu(Menu.buildFromTemplate(applicationMenuTemplate(app.isPackaged,{show,quit:()=>{void quit();}})));
    await Promise.all([window.loadFile(html), bootReady]);
    startupCompleted = true;
  }).catch(error=>{console.error('SeedHost startup failed',error);try{dialog.showErrorBox('SeedHost could not start',String((error as Error)?.message??error).slice(0,800));}catch{/* No display available. */}quitAllowed=true;app.quit();});
}
