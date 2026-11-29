import {aimVector,traceShot} from './world/shot.ts'
import {STEP_MS} from './world/clock.ts'
import {patrolSpawn,walkPatrol} from './world/patrol-motion.ts'
import {deskFurniture,at,insideDoor,venue} from '../src/world/civic-venues.ts'
import {randomUUID} from 'node:crypto'
import type {ChessStore,UnitOfWork} from './storage.ts'
import {CLEAR_MINUTES,MAX_HP,WEAPONS,isWeapon,type ShotEvent,type ArcadeView,type Contact,type Stack,type Item} from '../src/world/arcade.ts'
import {actorDistance,actorHeight,clearSight} from '../src/world/sight.ts'
import type {Vehicle} from '../src/world/traffic.ts'
import type {ResidentialView} from '../src/world/residential.ts'
import {near,localSite,site,riderHeight,type WorldPlayer} from '../src/world/model.ts'
import {UNITS,type Deeds} from '../src/world/housing.ts'
import {buildingById,homeZone,residentialSite,residentialAt,contains} from '../src/world/residential.ts'
import {ROOMS,center,guestFloor,roomAt} from '../src/world/resort.ts'
import {migratePrecinct,book,roster,custodyView} from './custody.ts'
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
const npcMax=(c:Contact)=>c.kind==='officer'&&c.id.startsWith('patrol-')?140:MAX_HP
function npcHp(c:Contact,saved:NpcHealth|undefined,now:number){
  if(!saved)return npcMax(c)
  if(saved.returns)return saved.returns>now?0:npcMax(c)
  return saved.hp
}
type Search={
  threat?:{id:string;zone:string;ms:number};returned:Set<string>;stagger:Map<string,number>;lastFire:number;nextAttack:number;lastSeen:number
  id:string;world:string;units:Contact[];cursor:number;lastKnown:Located;last:number;arrived:number;raidAt:number;raidTarget?:Located;dogAt:number;dogWarningUntil?:number;searched:string[];warning:string
}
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
export const RULES={notice:4500,sight:[0,12,15,18,22,30],officers:[0,1,2,3,4,5],speed:[0,1.6,1.9,2.2,2.5,2.7],dogRange:7,dogCooldown:18000,dogNotice:2400,raidDelay:12000,aimTime:900,closeRange:1.8,returnAfter:45000}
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
  private tracked=new Map<string,{scene:Scene;stars:number}>()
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
    if(world)this.shots.delete(world)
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
  leaveCity(name:string){this.tracked.delete(name);this.searches.delete(name)}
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
  step(world:string,now:number){
    for(const [name,entry] of this.tracked){
      if(entry.scene.world!==world)continue
      if(this.pursue(entry.scene,entry.stars,now))this.tracked.delete(name)
    }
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
    const candidates=stars<4?owned:searchSites.filter(u=>owned.includes(u)||Math.hypot(u.x-s.me.x,u.z-s.me.z)<18||owned.some(h=>Math.hypot(u.x-h.x,u.z-h.z)<12))
    const unit=candidates.find(u=>!search.searched.includes(u.id))??candidates[search.cursor%candidates.length]
    if(!unit)return
    search.cursor++;search.searched=[...search.searched.slice(-3),unit.id];search.warning='Searching '+unit.name
    search.raidTarget=unit.target
    if(!owned.includes(unit))return
    const a=tx.users.get(s.me.name)!,p=pack(a)
    const drawer=p.drawers[unit.id]
    if(drawer?.some(i=>isWeapon(i.item))){p.drawers[unit.id]=drawer.filter(i=>!isWeapon(i.item));p.sequence++}
  }
  private pursue(s:Scene,stars:number,now:number){
    const me=s.me
    if(!stars){this.searches.delete(me.name);return}
    let search=this.searches.get(me.name)
    if(!search){
      search={returned:new Set(),stagger:new Map(),lastFire:this.store.cityPack(me.name)?.lastShot??-Infinity,nextAttack:now+RULES.notice,lastSeen:now,id:randomUUID(),world:s.world,units:[],cursor:0,lastKnown:{x:me.x,z:me.z,zone:me.zone},last:now,arrived:now,raidAt:now,dogAt:now-RULES.dogCooldown,searched:[],warning:'Meridian patrol is searching'}
      this.searches.set(me.name,search)
    }
    search.world=s.world
    if(now-search.last>STEP_MS*3)delete search.threat
    const dt=Math.max(0,Math.min(STEP_MS/1000,(now-search.last)/1000));search.last=now
    const residence=residentialAt(me.zone)
    const local=guestFloor(me.zone)?localSite(me.zone,me.x,me.z):undefined
    const guestRoom=local&&roomAt(me.zone,local.x,local.z)
    const room=guestRoom??residence?.f.units.find(u=>contains(u.rect,(me.x-residence.building.x)*residence.building.facing,(me.z-residence.building.z)*residence.building.facing))
    const canEnter=(!residence&&!guestRoom)||stars>=3&&(!room||s.keys.includes(room.id)||stars>=4)
    while(search.units.length<RULES.officers[stars]){
      const i=search.units.length
      search.units.push({id:'patrol-'+search.id+'-'+i,label:'Patrol '+(i+1),kind:'officer',...patrolSpawn({...me,zone:canEnter?me.zone:'city'},i)})
    }
    if(stars>=3&&now-search.raidAt>=RULES.raidDelay){
      this.store.transaction(tx=>this.sweep(tx,s,stars,search!,now))
      search.raidAt=now
    }
    let nearest:Contact|undefined,nearestDistance=Infinity,tracking=false
    const health=this.store.metadataValue('npc:'+s.shard) as Record<string,NpcHealth>|undefined
    const position={...me,height:riderHeight(me,now)}
    const recentFire=now-search.lastFire<6500
    for(const [i,o] of search.units.entries()){
      if(!npcHp(o,health?.[o.id],now)){search.returned.add(o.id);continue}
      if(search.returned.delete(o.id)){
        delete o.lift;Object.assign(o,patrolSpawn(search.lastKnown,i))
      }
      if(now-search.arrived<RULES.notice||now<(search.stagger.get(o.id)??0))continue
      const distance=actorDistance(o,position)
      const visible=me.zone!=='private'&&canEnter&&!o.lift&&distance<=RULES.sight[stars]&&clearSight(o,position,s,now)
      const witnessedLift=me.lift&&o.zone===me.zone&&search.lastKnown.zone===me.zone&&
        now-search.lastSeen<750&&Math.hypot(o.x-me.x,o.z-me.z)<4
      if(visible||witnessedLift){
        search.lastSeen=now;tracking=true
        search.lastKnown={x:me.x,z:me.z,zone:me.lift?.to??me.zone}
      }else if(stars===5&&!me.lift&&me.zone==='city'&&o.zone==='city'&&distance<30){
        search.lastKnown={x:me.x,z:me.z,zone:me.zone}
      }
      o.yaw=visible?Math.atan2(o.x-me.x,o.z-me.z):undefined
      const last=search.lastKnown
      // Officers converge on the report, then fan out around the last sighting.
      let goal=last
      if(visible&&!me.lift&&i>0&&o.zone===me.zone&&distance>2){
        const angle=i*2.4
        goal={zone:me.zone,x:me.x+1.1*Math.cos(angle),z:me.z+1.1*Math.sin(angle)}
      }
      if(!visible&&now-search.lastSeen>2200&&o.zone===last.zone&&Math.hypot(o.x-last.x,o.z-last.z)<6){
        const angle=i*2.4+Math.floor((now-search.lastSeen)/3800)*1.25
        goal={x:last.x+3.4*Math.cos(angle),z:last.z+3.4*Math.sin(angle),zone:last.zone}
      }
      if(!visible&&i===search.units.length-1&&search.raidTarget&&now-search.raidAt<5000)goal=search.raidTarget
      const inReach=distance<=RULES.closeRange||stars>=2&&(recentFire||stars>=3)&&distance<=10
      if(visible&&!me.lift&&o.zone===me.zone&&inReach&&Math.abs(actorHeight(o)-position.height)<1.4){
        const incumbent=search.threat?.id
        if(!nearest||o.id===incumbent||nearest.id!==incumbent&&distance<nearestDistance){
          nearest=o;nearestDistance=distance
        }
      }
      if(!visible||distance>1.15||me.lift)walkPatrol(o,goal,RULES.speed[stars]*dt,s,now)
    }
    if(!search.searched.length||now-search.raidAt>5000)search.warning=tracking?'Patrol has visual contact':'Searching the last reported area'
    const lead=search.units.find(o=>npcHp(o,health?.[o.id],now)>0&&!o.lift)
    if(stars===5&&lead&&!me.lift&&actorDistance(lead,position)<=RULES.dogRange&&clearSight(lead,position,s,now)&&now-search.dogAt>=RULES.dogCooldown){
      search.dogAt=now;search.dogWarningUntil=now+RULES.dogNotice
    }
    if((search.dogWarningUntil??0)>now)search.warning='Dog team approaching — move away!'
    if(!nearest){delete search.threat;return}
    const held=search.threat
    if(!held||held.id!==nearest.id||held.zone!==me.zone)search.threat={id:nearest.id,zone:me.zone,ms:0}
    else held.ms+=dt*1000
    search.warning=nearest.label+' is aiming'
    if(search.threat!.ms<RULES.aimTime||now<search.nextAttack)return
    delete search.threat
    search.nextAttack=now+750
    if(nearest.lift||me.lift||nearest.zone!==me.zone||!clearSight(nearest,position,s,now))return
    const target:Contact={...position,id:'player:'+me.name,label:me.name,kind:'player'}
    const {shot}=traceShot(nearest.id,nearest,0,'police',undefined,target,[target],s,now)
    if(!shot.target){this.record(s.world,shot);return}
    const booking=this.store.transaction(tx=>{
      const p=pack(tx.users.get(me.name)!)
      shot.damage=Math.min(p.hp,nearestDistance<=RULES.closeRange?22:15)
      p.hp-=shot.damage
      if(p.hp>0)return
      const admitted=book(tx,me.name,stars,now)
      if(!admitted){p.hp=1;shot.damage=Math.max(0,shot.damage-1);search.nextAttack=now+4000;return}
      shot.impact='down'
      p.defeat={at:now,by:nearest.label,police:true}
      delete p.bite;p.hp=MAX_HP;p.sequence++
      return admitted
    })
    this.hitPoints.delete(me.name)
    this.record(s.world,shot)
    if(booking){this.searches.delete(me.name);return booking}
  }
  run(s:Scene,now:number,data?:Record<string,unknown>,reticleOnly=false){
    const {me,world}=s
    const dropKey='cityDrops:'+s.shard,npcKey='npc:'+s.shard
    const patrols=()=>[...this.searches.values()].filter(search=>search.world===world&&now-search.last<30000).flatMap(search=>search.units.map(o=>({...o,aiming:search.threat?.id===o.id})))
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
            // Dispatch IDs last for one pursuit. Discard records for retired squads.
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
    // Install or update the suspect when a command changes the wanted tier. Ordinary
    // snapshots only observe patrols. The occupied shard clock moves every pursuit.
    if(shot){
      this.record(world,shot)
      for(const team of this.searches.values()){
        if(!shot.target||team.world!==world||!team.units.some(o=>o.id===shot!.target))continue
        team.stagger.set(shot.target,now+360)
        if(team.threat?.id===shot.target)delete team.threat
      }
      const chase=this.searches.get(me.name)
      if(chase){chase.lastKnown={x:me.x,z:me.z,zone:me.zone};chase.lastSeen=now;chase.lastFire=now}
    }
    const previous=this.tracked.get(me.name)
    const booked=previous?.stars!==p.stars&&p.stars?this.pursue(s,p.stars,now):undefined
    if(p.stars&&!booked)this.tracked.set(me.name,{scene:s,stars:p.stars})
    else {this.tracked.delete(me.name);this.searches.delete(me.name)}
    if(respawn||data?.operation==='fire')this.hitPoints.clear()
    this.hitPoints.set(me.name,p.hp)
    const search=this.searches.get(me.name)
    // A raid has its own write transaction after the encounter.
    if(search?.raidAt===now&&search.cursor)Object.assign(p,this.store.cityPack(me.name))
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
    const lead=search?.units.find(o=>!o.lift&&npcHp(o,health[o.id],now)>0)
    if(p.stars===5&&lead&&actorDistance(observer,lead)<36){
      contacts.push({...lead,x:lead.x+.55,id:'dog',label:'Dog team',kind:'dog'})
      if(lead.zone==='city')contacts.push({...lead,id:'heli',label:'Police helicopter',kind:'helicopter'})
    }
    const shots=this.shots.get(world)?.filter(shot=>now-shot.at<1500&&Math.hypot(me.x-shot.from.x,riderHeight(me,now)-shot.from.y,me.z-shot.from.z)<38)
    const aim=search?.threat
    const view:ArcadeView={shots:shots?.length?shots:undefined,defeat:p.defeat&&now-p.defeat.at<5000?p.defeat:undefined,threat:aim?{officer:aim.id,progress:Math.min(1,aim.ms/RULES.aimTime)}:undefined,bite:p.bite,magazines:p.magazines,lastShot:p.lastShot,lastHit:p.lastHit,sequence:p.sequence,slots:p.slots,hp:p.hp,stars:p.stars,remaining:Math.max(0,p.remaining-(this.elapsed.get(me.name)??0)),contacts,
      drops:drops.filter(d=>d.zone===me.zone&&near(me,d.x,d.z,28)).map(({id,x,z})=>({id,x,z})),
      recoveringStaff:Object.keys(health).filter(id=>id.startsWith('staff:')&&health[id].returns>now),
      drawer:s.drawer?p.drawers[s.drawer]??[]:undefined,recovery:s.bank?p.recovery:undefined,warning:search?.warning,searches:search?.searched.slice(-4),custody:booked&&custodyView(booked)}
    return {view,respawn,health}
  }
}
