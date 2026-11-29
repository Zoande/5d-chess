import {assignments,beats,beatGoal,inView,MEMORY_MS,postOfficer,SCAN_MS,type Officer,type Report} from './world/police-dispatch.ts'
import {aimVector,traceShot} from './world/shot.ts'
import {STEP_MS} from './world/clock.ts'
import {resetPatrolRoute,walkPatrol} from './world/patrol-motion.ts'
import {deskFurniture,at,insideDoor,venue} from '../src/world/civic-venues.ts'
import {randomUUID} from 'node:crypto'
import type {ChessStore,UnitOfWork} from './storage.ts'
import {CLEAR_MINUTES,MAX_HP,WEAPONS,isWeapon,type ShotEvent,type ArcadeView,type Contact,type Stack,type Item} from '../src/world/arcade.ts'
import {actorDistance,actorHeight,clearSight} from '../src/world/sight.ts'
import type {Vehicle} from '../src/world/traffic.ts'
import type {ResidentialView} from '../src/world/residential.ts'
import {near,site,riderHeight,type WorldPlayer} from '../src/world/model.ts'
import {UNITS,type Deeds} from '../src/world/housing.ts'
import {buildingById,homeZone,residentialSite} from '../src/world/residential.ts'
import {ROOMS,center} from '../src/world/resort.ts'
import {migratePrecinct,book,roster} from './custody.ts'
import type {STOREFRONTS} from '../src/world/storefronts.ts'
import {wallet} from './economy.ts'
import {requireSpending} from './credit.ts'
import {BITE_MS,GROCERIES,isGrocery} from '../src/world/food.ts'
import {heal,carry,mirrorFood,pack,quantity,releaseDrawer,transfer,type Pack} from './city-inventory.ts'
import {fail} from './http.ts'

type Located={x:number;z:number;zone:string}
type Drop=Located&{id:string;items:Stack[]}
type NpcHealth={hp:number;returns:number}
type Scene={front?:typeof STOREFRONTS[number];residential?:ResidentialView;vehicles?:readonly Vehicle[];caveOpen?:boolean;world:string;shard:number;me:WorldPlayer;players:WorldPlayer[];residents:(Located&{id:string;name:string})[];keys:string[];drawer?:string;bank:boolean;shop:boolean}
function sees(o:Contact,subject:Located&{height:number},scene:Scene,range:number,now:number){
  return !o.lift&&inView(o,subject)&&actorDistance(o,subject)<=range&&clearSight(o,subject,scene,now)
}
const npcMax=(c:Contact)=>c.kind==='officer'&&c.id.startsWith('patrol-')?140:MAX_HP
function npcHp(c:Contact,saved:NpcHealth|undefined,now:number){
  if(!saved)return npcMax(c)
  if(saved.returns)return saved.returns>now?0:npcMax(c)
  return saved.hp
}
type Search={
  scene:Scene;stars:number;seenBy:Set<string>;lastKnown?:Located;lastSeen:number;lastFire:number;nextAttack:number
  threat?:{id:string;zone:string;ms:number};cursor:number;raidAt:number;raidTarget?:Located
  dogAt:number;dogWarningUntil?:number;searched:string[];warning:string
}
type District={units:Officer[];handler?:string;last:number;scanAt:number;shard:number;streets:{keys:string[];residential?:ResidentialView;vehicles?:readonly Vehicle[]}}
const longestRange=Math.max(...Object.values(WEAPONS).map(w=>w.range))
const searchSites=[
  ...UNITS.map(unit=>{
    const building=buildingById.get(unit.block===undefined?unit.id:'block-'+unit.block)!
    const {rect}=building.levels[unit.floor].units.find(u=>u.id===unit.id)!
    return {...unit,target:{...residentialSite(building,(rect.l+rect.r)/2,(rect.b+rect.f)/2),zone:homeZone(building.id,unit.floor)}}
  }),
  ...ROOMS.map(room=>{
    const point=site(room.floor,room.side*5.6,center(room))
    return {id:room.id,name:'Royal room '+room.number,...point,target:{...point,zone:room.floor}}
  }),
]
export const RULES={notice:4500,sight:[0,12,15,18,22,30],speed:[0,1.6,1.9,2.2,2.5,2.7],dogRange:7,dogCooldown:18000,dogNotice:2400,raidDelay:12000,aimTime:900,closeRange:1.8,returnAfter:45000}
function advance(p:Pack,by:number){
  if(p.stars===5)return
  p.stars=Math.min(5,p.stars+by)
  p.remaining=CLEAR_MINUTES[p.stars]*60000
}
export class CityArcade {
  private store:ChessStore
  private seen=new Map<string,number>()
  private elapsed=new Map<string,number>()
  private hitPoints=new Map<string,number>()
  private healthAt=-Infinity
  private shots=new Map<string,ShotEvent[]>()
  private record(world:string,shot:ShotEvent){
    const recent=(this.shots.get(world)??[]).filter(s=>s.at>=shot.at-1600)
    this.shots.set(world,[...recent.slice(-63),shot])
  }
  private districts=new Map<string,District>()
  private searches=new Map<string,Search>()
  constructor(store:ChessStore){
    this.store=store
    store.transaction(tx=>{
      migratePrecinct(tx)
      for(const shard of [1,...tx.metadata<number[]>('dropDistricts')??[]]){
        const key='cityDrops:'+shard,bags=tx.metadata<Drop[]>(key)??[]
        let moved=false
        for(const bag of bags)if(venue(bag.zone)&&bag.x>190){
          const door=insideDoor(bag.zone)
          Object.assign(bag,at(bag.zone,door.x,door.z));moved=true
        }
        if(moved)tx.putMetadata(key,bags)
      }
    })
    for(const shard of (store.metadataValue('dropDistricts')??[]) as number[])this.retire(shard)
  }
  retire(shard:number,world?:string){
    if(world){this.shots.delete(world);this.districts.delete(world)}
    if(shard===1)return
    const key='cityDrops:'+shard
    if(!this.store.metadataValue(key))return
    this.store.transaction(tx=>{
      const items=tx.metadata<Drop[]>(key)??[]
      if(items.length)tx.putMetadata('cityDrops:1',[...tx.metadata<Drop[]>('cityDrops:1')??[],...items])
      tx.putMetadata(key,[])
      tx.putMetadata('dropDistricts',(tx.metadata<number[]>('dropDistricts')??[]).filter(n=>n!==shard))
    })
  }
  leaveCity(name:string){
    const c=this.searches.get(name)
    if(!c)return
    this.searches.delete(name)
    for(const o of this.districts.get(c.scene.world)?.units??[])if(o.assignment===name){
      delete o.assignment;resetPatrolRoute(o)
    }
  }
  offline(name:string){this.checkpoint(name);this.seen.delete(name);this.leaveCity(name)}
  flush(){for(const name of this.elapsed.keys())this.checkpoint(name)}
  private checkpoint(name:string){
    const elapsed=this.elapsed.get(name)
    if(!elapsed)return
    this.store.transaction(tx=>{
      const account=tx.users.get(name)
      if(!account)return
      const p=pack(account)
      p.remaining=Math.max(0,p.remaining-elapsed)
      if(!p.remaining){p.stars=0;delete p.wantedReason;this.leaveCity(name)}
    })
    this.elapsed.delete(name)
  }
  active(name:string,now:number,immediate=true){
    const last=this.seen.get(name)
    this.seen.set(name,now)
    if(last!==undefined&&now>last&&now-last<=30000&&this.store.cityStats(name)?.stars)
      this.elapsed.set(name,(this.elapsed.get(name)??0)+now-last)
    if(immediate||(this.elapsed.get(name)??0)>=1000)this.checkpoint(name)
  }
  private hp(name:string,now:number){
    if(now-this.healthAt>=50||now<this.healthAt){this.healthAt=now;this.hitPoints.clear()}
    let value=this.hitPoints.get(name)
    if(value===undefined){value=this.store.cityStats(name)?.hp??MAX_HP;this.hitPoints.set(name,value)}
    return value
  }
  private staff(now:number):Contact[]{
    return [...deskFurniture.map(d=>({id:d.id,label:d.id==='desk'?'Desk officer':'Booking officer',kind:'officer' as const,zone:'station',...at('station',d.x,d.z+.72)})),
      {id:'patrol',label:'Meridian patrol',kind:'officer',zone:'city',x:-50+4*Math.sin(now/9000),z:-61}]
  }
  private sweep(tx:UnitOfWork,s:Scene,stars:number,search:Search,now:number){
    const deeds=tx.metadata<Deeds>('cityDeeds')??{}
    const owned=searchSites.filter(u=>deeds[u.id]?.holder===s.me.name&&(!deeds[u.id].until||deeds[u.id].until>now))
    const candidates=stars<4?owned:searchSites.filter(u=>owned.includes(u)||search.lastKnown&&Math.hypot(u.x-search.lastKnown.x,u.z-search.lastKnown.z)<18||owned.some(h=>Math.hypot(u.x-h.x,u.z-h.z)<12))
    const unit=candidates.find(u=>!search.searched.includes(u.id))??candidates[search.cursor%candidates.length]
    if(!unit){delete search.raidTarget;return}
    search.cursor++;search.searched=[...search.searched.slice(-3),unit.id];search.warning='Searching '+unit.name
    search.raidTarget=unit.target
    if(!owned.includes(unit))return
    const a=tx.users.get(s.me.name)!,p=pack(a)
    const drawer=p.drawers[unit.id]
    if(drawer?.some(i=>isWeapon(i.item))){p.drawers[unit.id]=drawer.filter(i=>!isWeapon(i.item));p.sequence++}
  }
  private register(s:Scene,stars:number,now:number){
    let c=this.searches.get(s.me.name)
    if(!stars){this.leaveCity(s.me.name);return}
    if(c&&c.scene.world!==s.world){this.leaveCity(s.me.name);c=undefined}
    if(!c){
      c={scene:s,stars,seenBy:new Set(),lastSeen:-Infinity,lastFire:-Infinity,nextAttack:now+RULES.notice,
        cursor:0,raidAt:now,dogAt:now-RULES.dogCooldown,searched:[],warning:'Patrols checking their beats'}
      this.searches.set(s.me.name,c)
    }else{c.scene=s;c.stars=stars}
    return c
  }
  private district(s:Scene,now:number){
    let district=this.districts.get(s.world)
    if(!district){
      const units=beats.map((_,i)=>postOfficer('patrol-'+s.world+'-'+i,i))
      district={units,shard:s.shard,last:now,scanAt:now,streets:{keys:[]}}
      this.districts.set(s.world,district)
    }
    district.streets.residential=s.residential;district.streets.vehicles=s.vehicles
    return district
  }
  private scan(district:District,units:Officer[],cases:Search[],now:number){
    const reports:Report[]=[]
    for(const c of cases){
      const s=c.scene,me=s.me
      c.seenBy.clear()
      // Dispatch receives a copy of a witnessed position. Lift passengers
      // stay out of view for the entire ride.
      if(!me.lift&&me.zone!=='private'){
        const position={...me,height:riderHeight(me,now)}
        for(const o of units){
          if(!sees(o,position,s,RULES.sight[c.stars],now))continue
          c.seenBy.add(o.id)
        }
        if(c.seenBy.size){
          c.lastKnown={x:me.x,z:me.z,zone:me.zone}
          c.lastSeen=now
        }
      }
      const point=c.lastKnown??c.raidTarget
      if(point)reports.push({name:me.name,stars:c.stars,point,seenBy:c.seenBy,
        quality:c.seenBy.size?'sighting':c.lastKnown?'last seen':'property'})
      c.warning=c.seenBy.size?'Patrol has visual contact':c.lastKnown?'Searching the last sighting':c.raidTarget?'Checking reported addresses':'Patrols checking their beats'
    }
    const orders=assignments(units,reports)
    let handler:Officer|undefined,best=Infinity
    for(const o of units){
      const next=orders.get(o)
      if(o.assignment!==next){resetPatrolRoute(o);o.assignment=next}
      const c=next?this.searches.get(next):undefined
      if(c?.stars===5&&c.lastKnown&&!o.lift){
        const cost=(c.seenBy.has(o.id)?0:1000)+actorDistance(o,c.lastKnown)-(district.handler===o.id?2:0)
        if(cost<best){handler=o;best=cost}
      }
    }
    district.handler=handler?.id
  }
  step(world:string,now:number){
    const district=this.districts.get(world)
    if(!district)return
    const cases=[...this.searches.values()].filter(c=>c.scene.world===world)
    const dt=Math.max(0,Math.min(STEP_MS,now-district.last))
    if(now-district.last>STEP_MS*3)for(const c of cases)delete c.threat
    district.last=now
    for(const c of cases){
      if(now-c.lastSeen>MEMORY_MS)c.lastKnown=undefined
      if(c.stars>=3&&now-c.raidAt>=RULES.raidDelay){
        this.store.transaction(tx=>this.sweep(tx,c.scene,c.stars,c,now))
        c.raidAt=now
      }
    }
    const health=this.store.metadataValue('npc:'+district.shard) as Record<string,NpcHealth>|undefined
    const units=district.units.filter(o=>{
      if(!npcHp(o,health?.[o.id],now)){o.down=true;delete o.assignment;return false}
      if(o.down){
        delete o.lift;delete o.assignment;resetPatrolRoute(o)
        Object.assign(o,postOfficer(o.id,o.post))
      }
      return o.staggerUntil<=now
    })
    if(now>=district.scanAt){
      this.scan(district,units,cases,now);district.scanAt=now+SCAN_MS
    }
    const attackers=new Map<Search,Officer[]>()
    for(const o of units){
      const c=o.assignment?this.searches.get(o.assignment):undefined
      const point=c?.lastKnown??c?.raidTarget
      const seen=!!c?.seenBy.has(o.id)
      let goal=point??beatGoal(o)
      if(c&&point&&!seen&&o.zone===point.zone&&Math.hypot(o.x-point.x,o.z-point.z)<5){
        const angle=o.post*2.4+Math.floor((now-(c.lastKnown?c.lastSeen:c.raidAt))/3500)*1.25
        goal={x:point.x+3.4*Math.cos(angle),z:point.z+3.4*Math.sin(angle),zone:point.zone}
      }
      const x=o.x,z=o.z
      if(!seen||!point||o.zone!==point.zone||Math.hypot(x-point.x,z-point.z)>1.15){
        const state=c&&c.stars>=3?{...district.streets,keys:c.scene.keys}:district.streets
        walkPatrol(o,goal,(c?RULES.speed[c.stars]:1.45)*dt/1000,state,now)
      }
      if(seen&&point){
        o.yaw=Math.atan2(o.x-point.x,o.z-point.z)
        const team=attackers.get(c!)??[]
        team.push(o);attackers.set(c!,team)
      }else if(Math.hypot(o.x-x,o.z-z)>.001)o.yaw=Math.atan2(x-o.x,z-o.z)
      else if(!o.lift)o.yaw=(o.yaw??0)+dt*.001
    }
    for(const c of cases)this.engage(c,attackers.get(c)??[],district.handler,dt,now)
  }
  private engage(c:Search,officers:Officer[],handler:string|undefined,dt:number,now:number){
    if(!officers.length){delete c.threat;return}
    const s=c.scene,me=s.me,position={...me,height:riderHeight(me,now)}
    let nearest:Officer|undefined,distance=Infinity
    for(const o of officers){
      if(me.lift||o.zone!==me.zone||Math.abs(actorHeight(o)-position.height)>=1.4||!sees(o,position,s,RULES.sight[c.stars],now))continue
      const d=actorDistance(o,position)
      if(c.stars===5&&o.id===handler&&d<=RULES.dogRange&&now-c.dogAt>=RULES.dogCooldown){
        c.dogAt=now;c.dogWarningUntil=now+RULES.dogNotice
      }
      const inReach=d<=RULES.closeRange||c.stars>=2&&(now-c.lastFire<6500||c.stars>=3)&&d<=10
      if(inReach&&(!nearest||o.id===c.threat?.id||nearest.id!==c.threat?.id&&d<distance)){nearest=o;distance=d}
    }
    const dogWarning=(c.dogWarningUntil??0)>now
    if(dogWarning)c.warning='Dog team approaching — move away!'
    if(!nearest){delete c.threat;return}
    if(c.threat?.id!==nearest.id||c.threat.zone!==me.zone)c.threat={id:nearest.id,zone:me.zone,ms:0}
    else c.threat.ms+=dt
    if(!dogWarning)c.warning=nearest.label+' is aiming'
    if(c.threat.ms<RULES.aimTime||now<c.nextAttack)return
    delete c.threat;c.nextAttack=now+750
    const target:Contact={...position,id:'player:'+me.name,label:me.name,kind:'player'}
    const {shot}=traceShot(nearest.id,nearest,0,'police',undefined,target,[target],s,now)
    if(!shot.target){this.record(s.world,shot);return}
    const booking=this.store.transaction(tx=>{
      const p=pack(tx.users.get(me.name)!)
      shot.damage=Math.min(p.hp,distance<=RULES.closeRange?22:15)
      p.hp-=shot.damage
      if(p.hp>0)return
      const admitted=book(tx,me.name,c.stars,now)
      if(!admitted){p.hp=1;shot.damage=Math.max(0,shot.damage-1);c.nextAttack=now+4000;c.warning='Booking full — patrol holding back';return}
      shot.impact='down'
      p.defeat={at:now,by:nearest.label,police:true}
      delete p.bite;p.hp=MAX_HP;p.sequence++
      return admitted
    })
    this.hitPoints.delete(me.name)
    this.record(s.world,shot)
    if(booking)this.leaveCity(me.name)
  }
  run(s:Scene,now:number,data?:Record<string,unknown>,reticleOnly=false){
    const {me,world}=s
    const dropKey='cityDrops:'+s.shard,npcKey='npc:'+s.shard
    const district=this.district(s,now),duty=district.units
    const patrols=():Contact[]=>duty.map(o=>({id:o.id,label:o.label,kind:o.kind,zone:o.zone,x:o.x,z:o.z,yaw:o.yaw,lift:o.lift,
      aiming:!!o.assignment&&this.searches.get(o.assignment)?.threat?.id===o.id}))
    const desk=this.staff(now)
    const civilianTargets=():Contact[]=>{
      const bookings=roster(this.store,now)
      const people:Contact[]=s.players.filter(o=>o.zone!=='private'&&o.name!==me.name&&!bookings.some(b=>b.user===o.name))
        .map(o=>({x:o.x,z:o.z,zone:o.zone,height:riderHeight(o,now),lift:o.lift,id:'player:'+o.name,label:o.name,kind:'player'}))
      return [...people,...s.residents.map(o=>({...o,label:o.name,kind:'resident' as const}))]
    }
    const observer={...me,height:riderHeight(me,now)},visibility=new Map<string,boolean>()
    const canTarget=(c:Contact)=>{
      if(!visibility.has(c.id))visibility.set(c.id,clearSight(observer,c,s,now))
      return visibility.get(c.id)!
    }
    let respawn:string|undefined,shot:ShotEvent|undefined
    const saved=data?undefined:this.store.cityPack(me.name)
    const {p,drops,health}=saved&&(!saved.bite||saved.bite.ends>now)&&Object.keys(saved.drawers).every(id=>s.keys.includes(id))?{
      p:saved,drops:(this.store.metadataValue(dropKey)??[]) as Drop[],health:(this.store.metadataValue(npcKey)??{}) as Record<string,NpcHealth>
    }:this.store.transaction(tx=>{
      const a=tx.users.get(me.name)!,p=pack(a)
      if(p.bite&&p.bite.ends<=now){heal(a,20);delete p.bite}
      for(const id of Object.keys(p.drawers))if(!s.keys.includes(id))releaseDrawer(p,id)
      const drops=tx.metadata<Drop[]>(dropKey)??[],health=tx.metadata<Record<string,NpcHealth>>(npcKey)??{}
      if(data){
        if(data.sequence!==p.sequence)fail(409,'Inventory changed. Review your hotbar.')
        const op=data.operation
        if(op==='groceries'||op==='treatment'){
          const counter=s.front
          if(!counter)fail(409,'Visit the counter first')
          const grocery=GROCERIES.find(i=>i.id===data.item&&counter.stock?.includes(i.id))
          const care=counter.care
          if(op==='groceries'&&!grocery||op==='treatment'&&!care)fail(400,'Choose an available service')
          const cost=op==='groceries'?grocery!.price:care!.cost
          const purse=wallet(a)
          if(cost){requireSpending(a,now);if(purse.coins<cost)fail(409,'Insufficient coins')}
          if(op==='groceries'){carry(p,grocery!.id,1);mirrorFood(a)}
          else{
            if(p.hp>=MAX_HP)fail(409,'Already at full health')
            heal(a,care!.hp)
          }
          purse.coins-=cost
          tx.economyUsage(me.name,'/api/world/arcade',{action:'restaurant_action',service:counter.id,reference:grocery?.id??'care',coins:cost},now)
        }else if(op==='eat'){
          const slot=typeof data.slot==='number'&&Number.isInteger(data.slot)?data.slot:-1
          const stack=p.slots[slot]
          if(!stack||!isGrocery(stack.item)||stack.item!==data.item)fail(409,'Select food from your inventory')
          if(p.bite)fail(409,'Finish eating first')
          p.bite={item:stack.item,ends:now+BITE_MS}
          if(--stack.count===0)p.slots[slot]=null
          mirrorFood(a)
        }else if(op==='fire'||op==='reload'){
          const id=typeof data.slot==='number'&&Number.isInteger(data.slot)?p.slots[data.slot]?.item:undefined
          if(!isWeapon(id))fail(409,'Select a carried weapon')
          const weapon=WEAPONS[id],magazines=p.magazines??={}
          const magazine=magazines[id]??={rounds:weapon.magazine,readyAt:0}
          if(now<magazine.readyAt)fail(409,'Reloading')
          if(op==='reload'){
            if(magazine.rounds===weapon.magazine)fail(409,'Magazine is full')
            magazine.rounds=weapon.magazine;magazine.readyAt=now+weapon.reload
            p.sequence++
            return {p,drops,health}
          }
          if(now<(p.nextShot??(p.lastShot??-Infinity)+WEAPONS.blaster.delay))fail(409,'Weapon recharging')
          if(!magazine.rounds)fail(409,'Reload your weapon')
          if(me.lift||me.zone==='private'||p.bite)fail(409,'Wait until you are back on foot')
          const candidates=[...desk,...patrols(),...civilianTargets()].filter(c=>!c.lift&&npcHp(c,health[c.id],now)>0&&actorDistance(observer,c)<=weapon.range+.4)
          const selected=data.target?candidates.find(c=>c.id===data.target&&actorDistance(observer,c)<=weapon.range&&canTarget(c)):undefined
          if(data.target&&!selected)fail(409,'Target is out of sight or range')
          const trace=traceShot('player:'+me.name,observer,me.yaw,id,aimVector(data.aim),selected,candidates,s,now)
          const t=trace.target
          shot=trace.shot
          magazine.rounds--;p.nextShot=now+weapon.delay
          p.lastShot=now;p.lastHit=!!t
          p.wantedReason??='Firing a weapon in the city'
          advance(p,1)
          if(t?.kind==='player'){
            const victim=tx.users.get(t.label)!,vp=pack(victim)
            shot.damage=Math.min(vp.hp,weapon.damage)
            vp.hp=Math.max(0,vp.hp-weapon.damage)
            if(!vp.hp){
              const items=vp.slots.filter((i):i is Stack=>!!i)
              if(items.length){
                drops.push({id:randomUUID(),items,x:t.x,z:t.z,zone:t.zone})
                if(s.shard>1)tx.putMetadata('dropDistricts',[...new Set([...tx.metadata<number[]>('dropDistricts')??[],s.shard])])
              }
              vp.slots=vp.slots.map(()=>null);vp.hp=MAX_HP;vp.sequence++;mirrorFood(victim)
              if(victim.cave)victim.cave.active=false
              respawn=t.label;shot.impact='down';vp.defeat={at:now,by:me.name,police:false};delete vp.bite;p.wantedReason='Defeating a player';advance(p,2);tx.putMetadata(dropKey,drops)
            }
          }else if(t){
            const hp=npcHp(t,health[t.id],now)
            shot.damage=Math.min(hp,weapon.damage)
            const n=health[t.id]={hp:hp-shot.damage,returns:0}
            // Discard records for patrols from retired world instances.
            const onDuty=new Set(patrols().map(o=>o.id))
            for(const key of Object.keys(health))if(key.startsWith('patrol-')&&!onDuty.has(key))delete health[key]
            if(!n.hp){
              n.returns=now+RULES.returnAfter;shot.impact='down'
              p.wantedReason=t.kind==='officer'?'Defeating a police officer':'Defeating a civilian'
              advance(p,t.kind==='officer'?3:2)
              p.remaining=CLEAR_MINUTES[p.stars]*60000
            }
            tx.putMetadata(npcKey,health)
          }
        }else if(op==='pickup'){
          const i=drops.findIndex(d=>d.id===data.target&&d.zone===me.zone&&near(me,d.x,d.z,1.85))
          if(i<0)fail(409,'Move closer to an available drop')
          for(const item of drops[i].items)carry(p,item.item,item.count)
          drops.splice(i,1);tx.putMetadata(dropKey,drops);mirrorFood(a)
        }else transfer(a,op,data.item as Item,quantity(data.amount??1),s.bank,s.shop,s.drawer,now,data.payment)
        p.sequence++
      }
      return {p,drops,health}
    })
    const search=this.register(s,p.stars,now)
    if(shot){
      this.record(world,shot)
      if(search&&duty.some(o=>npcHp(o,health[o.id],now)>0&&o.staggerUntil<=now&&sees(o,observer,s,RULES.sight[p.stars],now))){
        search.lastFire=now;search.lastSeen=now
        search.lastKnown={x:me.x,z:me.z,zone:me.zone}
      }
      const hitId=shot.target
      const officer=duty.find(o=>o.id===hitId)
      if(officer){
        officer.staggerUntil=now+360
        const c=officer.assignment&&this.searches.get(officer.assignment)
        if(c&&c.threat?.id===officer.id)delete c.threat
      }
    }
    if(respawn||data?.operation==='fire')this.hitPoints.clear()
    this.hitPoints.set(me.name,p.hp)
    const armed=p.slots.some(slot=>isWeapon(slot?.item))
    const contacts:Contact[]=[]
    // Civilian models are already in the visible roster. Their extra reticle
    // records only serve observers who can target them with a carried weapon.
    const civilians=armed||!reticleOnly?civilianTargets():[]
    for(const t of [...desk,...patrols(),...civilians]){
      if(me.zone==='private'||t.zone==='private'||health[t.id]?.returns>now||!near(me,t.x,t.z,36))continue
      const height=t.lift?riderHeight({...me,...t,zone:t.zone as WorldPlayer['zone']},now):actorHeight(t)
      const distance=actorDistance(observer,{...t,height})
      if(distance>36)continue
      const inSight=armed&&!t.lift&&distance<=longestRange&&canTarget(t)
      if(reticleOnly&&t.kind!=='officer'&&!inSight)continue
      const hp=t.kind==='player'?this.hp(t.label,now):npcHp(t,health[t.id],now)
      contacts.push({...t,height,distance,inSight,hp,maxHp:npcMax(t)})
    }
    const lead=duty.find(o=>o.id===district.handler&&o.assignment&&this.searches.get(o.assignment)?.stars===5&&!o.lift&&npcHp(o,health[o.id],now)>0)
    if(lead&&actorDistance(observer,lead)<36){
      const {x,z,zone,yaw}=lead
      contacts.push({x:x+.55,z,zone,yaw,id:'dog',label:'Dog team',kind:'dog'})
      if(zone==='city')contacts.push({x,z,zone,yaw,id:'heli',label:'Police helicopter',kind:'helicopter'})
    }
    const shots=this.shots.get(world)?.filter(shot=>now-shot.at<1500&&Math.hypot(me.x-shot.from.x,riderHeight(me,now)-shot.from.y,me.z-shot.from.z)<38)
    const aim=search?.threat
    const view:ArcadeView={shots:shots?.length?shots:undefined,defeat:p.defeat&&now-p.defeat.at<5000?p.defeat:undefined,threat:aim?{officer:aim.id,progress:Math.min(1,aim.ms/RULES.aimTime)}:undefined,bite:p.bite,magazines:p.magazines,lastShot:p.lastShot,lastHit:p.lastHit,sequence:p.sequence,slots:p.slots,hp:p.hp,stars:p.stars,remaining:Math.max(0,p.remaining-(this.elapsed.get(me.name)??0)),contacts,
      drops:drops.filter(d=>d.zone===me.zone&&near(me,d.x,d.z,28)).map(({id,x,z})=>({id,x,z})),
      recoveringStaff:Object.keys(health).filter(id=>id.startsWith('staff:')&&health[id].returns>now),
      drawer:s.drawer?p.drawers[s.drawer]??[]:undefined,recovery:s.bank?p.recovery:undefined,warning:search?.warning,searches:search?.searched.slice(-4)}
    return {view,respawn,health}
  }
}
