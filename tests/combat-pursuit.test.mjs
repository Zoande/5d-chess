import test from 'node:test'
import assert from 'node:assert/strict'
import {CityArcade,RULES} from '../server/city-arcade.ts'
import {carry,pack} from '../server/city-inventory.ts'
import {roster} from '../server/custody.ts'
import {ChessStore} from '../server/storage.ts'
import {site,LIFT} from '../src/world/model.ts'
import {traceShot} from '../server/world/shot.ts'
import {threshold} from '../src/world/civic-venues.ts'

function encounter(t,zone,place,weapon){
  const db=new ChessStore('.',{memory:true})
  t.after(()=>db.close())
  const me={name:'Guest',zone,...place,yaw:0,avatar:'default',online:true}
  db.transaction(tx=>{
    tx.users.add(me.name,{name:me.name,salt:'',hash:''})
    carry(pack(tx.users.get(me.name)),weapon,1)
  })
  const arcade=new CityArcade(db),scene={me,world:'test',shard:1,players:[],residents:[],keys:[],shop:false,bank:false}
  let now=100000
  const view=(data)=>arcade.run(scene,now,data).view
  const fire=(extra={})=>view({operation:'fire',slot:0,sequence:db.cityPack(me.name).sequence,...extra})
  function step(ms=50){now+=ms;arcade.step(scene.world,now)}
  return {me,db,scene,view,fire,step,booked:()=>roster(db,now)[0],time:()=>now}
}

test('an equipped gun stays legal, tracer hits the first body or wall, and a civilian returns at full health',t=>{
  const f=encounter(t,'city',{x:.5,z:9},'sniper')
  f.scene.residents.push({id:'one',name:'Shopper',zone:'city',x:.5,z:6.8},{id:'two',name:'Walker',zone:'city',x:.5,z:5.2})
  f.me.equipped='sniper'
  for(let i=0;i<5;i++){f.step(500);assert.equal(f.view().stars,0)}
  const shot=()=>f.fire({aim:{x:0,y:0,z:-1}})
  let v=shot()
  assert.equal(v.shots.at(-1).target,'one');assert.equal(v.contacts.find(c=>c.id==='one').hp,28)
  assert.equal(v.contacts.find(c=>c.id==='two').hp,100)
  const attempts=v.sequence
  assert.throws(()=>f.fire({aim:{x:0,y:0,z:-1}}),/recharging/)
  assert.equal(f.view().sequence,attempts)
  f.step(1600);v=shot()
  assert.equal(v.shots.at(-1).impact,'down');assert.equal(v.shots.at(-1).damage,28)
  assert.equal(v.stars,4);assert.ok(!v.contacts.some(c=>c.id==='one'))
  f.step(RULES.returnAfter+1);assert.equal(f.view().contacts.find(c=>c.id==='one').hp,100)
  const a={zone:'city',...threshold('gunshop',1.4)},b={zone:'gunshop',...threshold('gunshop',-1.4)}
  a.x+=3;b.x+=3
  const c={...b,id:'clerk',label:'Clerk',kind:'resident'}
  const blocked=traceShot('player:Guest',a,0,'blaster',undefined,c,[c],f.scene,f.time())
  assert.equal(blocked.shot.impact,'surface');assert.equal(blocked.target,undefined)
})

test('patrol arrives at the LOT shaft, rides up, and can book only with a lethal hit on the same floor',t=>{
  const upstairs='floor:LOT',shaft=site(upstairs,LIFT.x,LIFT.z)
  const f=encounter(t,upstairs,{...shaft,z:shaft.z+.55},'blaster')
  f.fire({aim:{x:0,y:1,z:0}})
  let rode=false,contact,officer
  for(let i=0;i<1600;i++){
    f.step()
    const v=f.view(),o=v.contacts.find(c=>c.id.startsWith('patrol-'))
    if(o?.lift)rode=true
    if(o?.zone!==upstairs||o.lift)assert.equal(v.threat,undefined)
    assert.equal(f.booked(),undefined)
    if(v.threat?.progress>.55){contact=v.threat;officer=o;break}
  }
  assert.ok(rode,'officer used the lift')
  assert.ok(contact&&officer.zone===upstairs,'officer reached the suspect on the trading floor')
  f.me.lift={started:f.time(),ends:f.time()+1700,to:'exchange'}
  for(let i=0;i<35;i++){f.step();assert.equal(f.view().threat,undefined);assert.equal(f.booked(),undefined)}
  f.me.zone='exchange';delete f.me.lift
  let reached=false,lowest=100
  for(let i=0;i<550&&!f.booked();i++){
    f.step()
    const v=f.view()
    if(!f.booked())lowest=Math.min(lowest,v.hp)
    if(v.threat){
      const o=v.contacts.find(c=>c.id===v.threat.officer)
      assert.equal(o.zone,'exchange');assert.ok(!o.lift)
      assert.ok(Math.hypot(o.x-f.me.x,o.z-f.me.z)<=RULES.closeRange)
      reached=true
    }
  }
  assert.ok(reached&&f.booked(),'officer followed the suspect back to the lobby and defeated them')
  assert.ok(lowest>0&&lowest<=22,'survived each earlier hit')
  assert.equal(f.db.cityPack(f.me.name).defeat.police,true)
})

test('hitting an aiming patrol interrupts its attack, and a defeated officer cannot book the player',t=>{
  const f=encounter(t,'city',{x:0,z:9},'sniper')
  f.fire({aim:{x:0,y:1,z:0}})
  let officer
  for(let i=0;i<650&&!officer;i++){
    f.step();const v=f.view()
    if(v.threat?.progress>.35)officer=v.contacts.find(o=>o.id===v.threat.officer)
  }
  assert.equal(officer?.hp,140)
  let v=f.fire({target:officer.id});assert.equal(v.contacts.find(o=>o.id===officer.id).hp,68)
  assert.equal(v.threat,undefined)
  for(let i=0;i<31;i++)f.step()
  assert.equal(f.booked(),undefined)
  v=f.fire({target:officer.id})
  assert.equal(v.shots.find(s=>s.source==='player:Guest').impact,'down');assert.equal(v.stars,5)
  assert.equal(v.contacts.find(o=>o.id===officer.id),undefined)
  assert.notEqual(v.threat?.officer,officer.id)
})
