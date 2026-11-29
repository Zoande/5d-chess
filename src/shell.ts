import {setCustody,custodyHeartbeat} from './custody-ui.ts'
import type {CustodyView} from './world/arcade.ts'
import {startUsage,recordBalance,usageTrace,recordApi} from './telemetry.ts'
import {profileHref} from './profile-model.ts'
import {noticeUrl} from './account-model.ts'
import {type Notice,type Profile} from './account-model.ts'
import {avatarArt,framedAvatar} from './cosmetic-art.ts'
import {icon} from './icons.ts'
import {initBackdrop} from './backdrop.ts'
import {casinoCoins} from './casino-model.ts'
export class ApiError extends Error {constructor(message:string,public status:number){super(message)}}
export async function api<T>(path:string,data?:unknown):Promise<T> {
  const trace=usageTrace();let status=0
  try{
  const response=await fetch(`/api${path}`,{method:data===undefined?'GET':'POST',headers:{...(data===undefined?{}:{'content-type':'application/json'}),'x-client-trace':trace.id,...(trace.actionId?{'x-ui-action':trace.actionId}:{})},body:data===undefined?undefined:JSON.stringify(data)})
  status=response.status
  let result:T&{error?:string}
  try{result=await response.json()}catch{throw new ApiError('Online play is unavailable. Please try again.',response.status)}
  if(!response.ok)throw new ApiError(result.error||'Request failed',response.status)
  const profile=(result as {profile?:Profile}).profile;if(profile&&!(result as {custody?:CustodyView}).custody)void startUsage(profile)
  return result
  }finally{recordApi(path,data===undefined?'GET':'POST',status,trace)}
}
export interface SessionInfo {custody?:CustodyView;user:string|null;profile?:Profile|null}
let session:Promise<SessionInfo>|undefined,current:Profile|undefined
export const getSession=()=>session??=api<SessionInfo>('/me')
const fallback=(name:string):Profile=>({name,settings:{avatar:'default',movement:'live',players:2,moveNotifications:true},rating:{value:1200,games:0},coins:0,loadout:{icon:'default',pieces:{}}})
function applyRating(){
  if(!current)return
  const el=document.getElementById('account-rating')
  if(el){el.textContent=`${Math.round(current.rating.value)} ELO`;el.title=`${current.rating.games} rated games`}
  document.querySelectorAll<HTMLElement>('[data-coins]').forEach(el=>{el.textContent=current!.coins>=100000?new Intl.NumberFormat('en',{notation:'compact',maximumFractionDigits:0}).format(current!.coins):casinoCoins(current!.coins);el.parentElement!.title=`${casinoCoins(current!.coins)} earned coins`})
}
export function updateWalletBalance(coins:number){
  if(!current||current.coins===coins)return
  current={...current,coins}
  recordBalance(current)
  applyRating()
}
export function renderAccount(profile:Profile,trackUsage=true){
  current=profile;if(trackUsage){void startUsage(profile);recordBalance(profile)}
  const host=document.getElementById('account-area')
  if(!host)return
  const open=host.querySelector('details')?.open??false
  host.innerHTML=`<button type="button" class="header-bell" data-open-notifications aria-label="Notifications" aria-expanded="false" aria-controls="notification-popover">${icon('bell')}<span data-notification-count hidden></span></button><a class="account-profile-link" href="${profileHref(profile.name)}" aria-label="Your player profile"><span class="profile-avatar">${framedAvatar(profile.loadout.icon,profile.loadout.frame)}</span><span class="account-copy"><strong id="account-name"></strong><small>${icon('chart')}<span id="account-rating"></span></small></span></a><details class="account-menu"><summary role="button" aria-label="Account menu">${icon('menu','menu-icon')}</summary><div class="account-menu-items"><a href="${profileHref(profile.name)}">${icon('person')}Your profile</a><a href="/chess/lobby.html">${icon('home')}Home</a><button type="button" data-open-notifications>${icon('bell')}Notifications <span data-notification-count hidden></span></button><a href="/chess/lobby.html#settings">${icon('settings')}Settings</a><button id="logout" type="button">Log out</button><p id="account-error" role="alert" hidden></p></div></details>`
  host.querySelector('#account-name')!.textContent=profile.name
  host.querySelector('summary')!.setAttribute('title','Account menu')
  host.querySelector('details')!.open=open
  renderEconomyNav()
  applyRating()
  host.querySelector<HTMLButtonElement>('#logout')!.onclick=async()=>{
    try{await api('/logout',{});location.replace('/chess/')}catch(cause){
      const error=host.querySelector<HTMLElement>('#account-error')!;error.textContent=cause instanceof Error?cause.message:'Could not log out';error.hidden=false
      host.querySelector('details')!.open=true
    }
  }
  host.querySelectorAll<HTMLButtonElement>('[data-open-notifications]').forEach(b=>b.onclick=()=>openNotifications(b))
  const brand=document.getElementById('brand-home') as HTMLAnchorElement|null
  if(brand)brand.href='/chess/lobby.html'
}
function markCurrentNav(){for(const link of document.querySelectorAll<HTMLAnchorElement>('.economy-nav a')){const target=new URL(link.href),active=target.pathname===location.pathname&&(!target.searchParams.has('go')||target.searchParams.get('go')===new URLSearchParams(location.search).get('go'))&&(!target.hash||target.hash===(location.hash||'#shop'));if(active)link.setAttribute('aria-current','page');else link.removeAttribute('aria-current')}}
function renderEconomyNav(){
 const header=document.querySelector('.app-topbar')
 if(!header)return
 let nav=header.querySelector<HTMLElement>('.economy-nav')
 if(!nav){nav=document.createElement('nav');nav.className='economy-nav';nav.setAttribute('aria-label','Main navigation');header.insertBefore(nav,header.querySelector(':scope > .match-meta')??header.querySelector(':scope > #account-area')??header.querySelector(':scope > .header-actions'))}
 header.classList.add('has-economy')
 const brand=header.querySelector('.brand');brand?.setAttribute('aria-label','5D Chess home')
 let purse=header.querySelector<HTMLElement>('.header-wallet')
 if(!purse){purse=document.createElement('div');purse.className='header-wallet';purse.setAttribute('role','group');purse.setAttribute('aria-label','Coin balance');purse.innerHTML=`<span class="wallet-seal">${icon('coin')}</span><span class="wallet-copy"><small>COINS</small><strong data-coins>0</strong></span>`;header.insertBefore(purse,header.querySelector('.header-actions')??header.querySelector('#account-area'))}
 nav.innerHTML=`<a class="home-nav-link" href="/chess/lobby.html" aria-label="Home" title="Home">${icon('home')}<span>Home</span></a><a href="/chess/collection.html#shop" aria-label="Shop" title="Shop">${icon('shop')}<span>Shop</span></a><a href="/chess/collection.html#inventory" aria-label="Inventory" title="Inventory">${icon('inventory')}<span>Inventory</span></a><a href="/chess/collection.html#market" aria-label="Market" title="Market">${icon('market')}<span>Market</span></a><a class="casino-nav-link" href="/chess/world.html?go=city" aria-label="City" title="City">${icon('home')}<span>City</span></a><a class="casino-nav-link" href="/chess/world.html?go=casino-floor" aria-label="Casino" title="Casino">${icon('wheel')}<span>Casino</span></a><a class="stocks-nav-button" href="/chess/world.html?go=stocks" aria-label="Stocks" title="Stocks">${icon('chart')}<span>Stocks</span></a><a class="bank-nav-button" href="/chess/world.html?go=bank" aria-label="Bank" title="Bank">${icon('bank')}<span>Bank</span></a><a class="kfc-nav-button" href="/chess/world.html?go=kfc" aria-label="Krulliversal Fried Chicken" title="Krulliversal Fried Chicken"><b aria-hidden="true">KFC</b></a><a href="/chess/world.html?go=gunshop" title="Pulse &amp; Pixel"><b>GUNS</b></a><a href="/chess/world.html?go=prison" title="Meridian Police"><b>PRISON</b></a>`
 if(document.body.classList.contains('match-screen')){
  const menu=document.createElement('details');menu.className='match-explore';menu.innerHTML='<summary role="button" aria-label="Explore other sections">Explore ⌄</summary><div class="match-explore-links"></div>'
  const otherLinks=menu.querySelector('div')!
  const venues=document.createElement('div')
  venues.className='match-venue-links'
  for(const link of nav.querySelectorAll<HTMLAnchorElement>('a')){
   if(new URL(link.href).searchParams.has('go'))venues.append(link)
   else if(!link.classList.contains('home-nav-link'))otherLinks.append(link)
  }
  nav.replaceChildren(menu,venues)
 }
 markCurrentNav()

}
export function renderGuestNav(promptLogin:()=>void){
 renderEconomyNav()
 const header=document.querySelector<HTMLElement>('.app-topbar')!
 header.classList.add('guest-header')
 header.querySelector('.header-wallet')?.remove()
 const nav=header.querySelector<HTMLElement>('.economy-nav')!
 header.querySelectorAll<HTMLElement>('.economy-nav a, .economy-nav button, .match-home').forEach(item=>item.addEventListener('click',event=>{event.preventDefault();promptLogin()}))
 const actions=header.querySelector<HTMLElement>('.header-actions')!
 const start=document.createElement('button');start.type='button';start.className='button primary guest-start';start.textContent='Start new game';start.onclick=()=>document.getElementById('new')?.click();actions.append(start)
}
export function updateNoticeCount(count:number){document.querySelectorAll<HTMLElement>('[data-notification-count]').forEach(el=>{el.hidden=!count;el.textContent=String(count)})}
let warningShown=false
export async function fetchNotices(){
 const data=await api<{items:Notice[];unread:number}>('/notifications');updateNoticeCount(data.unread);renderNotificationPanel(data.items)
 const warnings=data.items.filter(n=>n.kind==='warning'&&!n.read)
 if(warnings.length&&!warningShown){
  warningShown=true
  const panel=notificationPanel();panel.hidden=false
  document.querySelectorAll('[data-open-notifications]').forEach(b=>b.setAttribute('aria-expanded','true'))
  panel.querySelector<HTMLElement>('.notice-close')?.focus()
  const read=await api<{unread:number}>('/notifications/read',{ids:warnings.map(n=>n.id)})
  updateNoticeCount(read.unread)
 }
 return data
}
export async function refreshRating(){
  const data=await api<SessionInfo>('/me');session=Promise.resolve(data)
  if(data.profile){current=data.profile;applyRating();const avatar=document.querySelector('.account-profile-link .profile-avatar');if(avatar)avatar.innerHTML=framedAvatar(current.loadout.icon,current.loadout.frame)}
}
export async function refreshAccount(){
  const data=await api<SessionInfo>('/me');session=Promise.resolve(data)
  if(data.user){renderAccount(data.profile??fallback(data.user));await fetchNotices()}
  return data
}
export async function initShell(options:{redirectHome?:boolean}={}){
  initBackdrop()
  window.addEventListener('hashchange',markCurrentNav)
  document.querySelectorAll<HTMLElement>('[data-icon]').forEach(el=>el.innerHTML=icon(el.dataset.icon!))
  document.addEventListener('click',event=>{
    document.querySelectorAll<HTMLDetailsElement>('.account-menu').forEach(menu=>{
      if(!menu.contains(event.target as Node)||(event.target as Element).closest('.account-menu-items a'))menu.open=false
    })
  })
  document.addEventListener('keydown',event=>{if(event.key==='Escape')document.querySelectorAll<HTMLDetailsElement>('.account-menu[open]').forEach(menu=>{menu.open=false;menu.querySelector('summary')?.focus()})})
  try{
    const data=await getSession()
    if(data.user){
      const page=document.body.dataset.page
      if(page!=='world')custodyHeartbeat()
      if(data.custody&&page!=='world'&&page!=='lobby'){location.replace('/chess/lobby.html');return data}
      if(options.redirectHome){location.replace('/chess/lobby.html');return data}
      renderAccount(data.profile??fallback(data.user),!data.custody)
      setCustody(!!data.custody)
      if(!data.custody&&page!=='lobby'){
        void fetchNotices().catch(()=>{})
        window.setInterval(()=>{if(document.visibilityState==='visible'&&!document.body.classList.contains('in-custody'))void fetchNotices().catch(()=>{})},15000)
      }
    }
    return data
  }catch{return {user:null}}
}

let notificationTrigger:HTMLElement|undefined
function notificationPanel(){
 let panel=document.getElementById('notification-popover')
 if(!panel){
  panel=document.createElement('section');panel.id='notification-popover';panel.className='notification-popover';panel.hidden=true;panel.setAttribute('role','region');panel.setAttribute('aria-label','Notifications')
  panel.innerHTML=`<header><div><span class="eyebrow">YOUR TIMELINES</span><h2>Notifications</h2></div><button type="button" class="text-button" data-read-notices>Mark all read</button><button type="button" class="notice-close" aria-label="Close notifications">&times;</button></header><div class="popover-notices" aria-live="polite"></div>`
  document.body.append(panel)
  panel.querySelector<HTMLButtonElement>('.notice-close')!.onclick=()=>closeNotifications()
  panel.querySelector<HTMLButtonElement>('[data-read-notices]')!.onclick=async()=>{
   try{const data=await api<{items:Notice[];unread:number}>('/notifications/read',{all:true});updateNoticeCount(data.unread);renderNotificationPanel(data.items);document.dispatchEvent(new Event('notifications-changed'))}catch{panel!.querySelector('.popover-notices')!.textContent='Could not mark notifications read. Please try again.'}
  }
  document.addEventListener('click',event=>{if(!panel!.hidden&&!panel!.contains(event.target as Node)&&!(event.target as Element).closest('[data-open-notifications], [data-view="notifications"]'))closeNotifications(false)})
  document.addEventListener('keydown',event=>{if(event.key==='Escape'&&!panel!.hidden)closeNotifications()})
 }
 return panel
}
function closeNotifications(focus=true){notificationPanel().hidden=true;document.querySelectorAll('[data-open-notifications]').forEach(b=>b.setAttribute('aria-expanded','false'));if(focus)notificationTrigger?.focus()}
export function openNotifications(trigger?:HTMLElement){
 const panel=notificationPanel();if(!panel.hidden){closeNotifications();return}
 notificationTrigger=trigger;document.querySelectorAll<HTMLDetailsElement>('.account-menu').forEach(m=>m.open=false);panel.hidden=false
 document.querySelectorAll('[data-open-notifications]').forEach(b=>b.setAttribute('aria-expanded','true'))
 panel.querySelector<HTMLElement>('.notice-close')?.focus()
 panel.querySelector('.popover-notices')!.textContent='Loading your timelines…'
 void fetchNotices().catch(()=>{panel.querySelector('.popover-notices')!.textContent='Notifications could not load. Close and reopen to try again.'})
}
function renderNotificationPanel(items:Notice[]){
 const panel=notificationPanel(),list=panel.querySelector('.popover-notices')!;list.replaceChildren()
 panel.querySelector<HTMLButtonElement>('[data-read-notices]')!.disabled=!items.some(n=>!n.read)
 if(!items.length){list.innerHTML=`<div class="notice-empty">${icon('bell')}<strong>All caught up.</strong><p>Your next move, victory and new challenger will appear here.</p></div>`;return}
 for(const n of items){
  const row=document.createElement('button');row.type='button';row.className=`popover-notice${n.read?'':' unread'}`
  row.innerHTML=`<span class="popover-notice-icon">${icon(n.kind==='casino'?'coin':n.kind==='rating'?'chart':n.kind==='result'?'trophy':'knight')}</span><span><strong></strong><small></small><time></time></span>`
  row.querySelector('strong')!.textContent=n.title;row.querySelector('small')!.textContent=n.detail;row.querySelector('time')!.textContent=new Date(n.created).toLocaleString()
  row.onclick=async()=>{row.disabled=true;try{if(n.code==='master-release-apology-20261129'){location.href=noticeUrl(n);return}const data=await api<{items:Notice[];unread:number}>('/notifications/read',{ids:[n.id]});updateNoticeCount(data.unread);location.href=noticeUrl(n)}catch{row.disabled=false;row.querySelector('small')!.textContent='Could not open this update. Try again.'}}
  list.append(row)
 }
}
