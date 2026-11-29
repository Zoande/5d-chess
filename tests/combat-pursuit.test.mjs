import test from 'node:test'
import assert from 'node:assert/strict'
import {assignments,beats,MEMORY_MS,postOfficer} from '../server/world/police-dispatch.ts'
import {CityArcade,RULES} from '../server/city-arcade.ts'
import {carry,pack} from '../server/city-inventory.ts'
import {roster} from '../server/custody.ts'
import {ChessStore} from '../server/storage.ts'
import {site} from '../src/world/model.ts'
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
  return {me,db,scene,arcade,view,fire,step,booked:()=>roster(db,now)[0],time:()=>now}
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

test('five-star police see the suspect in the lobby, lose them at the lift and cannot distinguish two hidden destinations',t=>{
  function disappear(zone,hiddenX){
    const f=encounter(t,'exchange',site('exchange',0,3),'blaster')
    f.db.transaction(tx=>Object.assign(pack(tx.users.get('Guest')),{stars:5,remaining:600000}))
    f.view();f.step()
    const c=f.arcade.searches.get('Guest')
    assert.ok(c.seenBy.size)
    const sighting={...c.lastKnown},path=[]
    f.me.lift={started:f.time(),ends:f.time()+1500,to:zone}
    for(let i=0;i<30;i++){f.step();assert.equal(f.view().threat,undefined)}
    delete f.me.lift
    Object.assign(f.me,{zone,...site(zone,hiddenX,-3)})
    // Fire out of sight. Neither that shot nor the next presence is a radio report.
    f.fire({aim:{x:0,y:1,z:0}})
    for(let i=0;i<(MEMORY_MS+1800)/50;i++){
      f.step()
      if(i%20===0){
        const units=f.arcade.districts.get('test').units
        path.push(units.map(o=>[o.id,o.zone,o.x,o.z,o.assignment]))
        assert.equal(f.view().threat,undefined)
        if(c.lastKnown)assert.deepEqual(c.lastKnown,sighting)
      }
    }
    assert.equal(c.lastKnown,undefined);assert.equal(f.booked(),undefined)
    assert.equal(f.view().hp,100)
    return path
  }
  assert.deepEqual(disappear('floor:LOT',-3),disappear('floor:PRI',4))
})

test('nearby patrols cannot track a five-star suspect through street walls, even after a shot or reconnect',t=>{
  function behindWall(x,z){
    const f=encounter(t,'city',{x,z},'blaster')
    f.db.transaction(tx=>Object.assign(pack(tx.users.get('Guest')),{stars:5,remaining:600000}))
    f.fire({aim:{x:0,y:1,z:0}})
    const units=f.arcade.districts.get('test').units
    assert.ok(units.some(o=>Math.hypot(o.x-x,o.z-z)<16))
    for(let i=0;i<16;i++){
      if(i===6){f.arcade.offline('Guest');f.view()}
      f.step()
      assert.equal(f.arcade.searches.get('Guest').lastKnown,undefined)
      assert.ok(units.every(o=>!o.assignment))
    }
    return units.map(o=>[o.id,o.x,o.z,o.yaw])
  }
  assert.deepEqual(behindWall(22,-14.5),behindWall(26.5,-11.5))
})

test('one district shares physical officers among suspects, reprioritizes changed stars and forgets disconnected cases',t=>{
  const f=encounter(t,'city',{x:0,z:8},'blaster')
  const other={...f.scene,me:{...f.me,name:'Rival',x:1}}
  const otherDistrict={...f.scene,world:'separate',shard:2,me:{...f.me,name:'Visitor'}}
  f.db.transaction(tx=>{
    for(const name of ['Rival','Visitor'])tx.users.add(name,{name,hash:'',salt:''})
  })
  const setStars=(name,stars)=>f.db.transaction(tx=>Object.assign(pack(tx.users.get(name)),{stars,remaining:600000}))
  setStars('Guest',5);setStars('Rival',2);setStars('Visitor',5)
  f.arcade.run(other,f.time());f.view();f.arcade.run(otherDistrict,f.time());f.step()
  const units=f.arcade.districts.get('test').units,ids=units.map(o=>o.id)
  const count=name=>units.filter(o=>o.assignment===name).length
  assert.equal(new Set(ids).size,beats.length)
  assert.deepEqual([count('Guest'),count('Rival'),count('Visitor')],[4,2,0])
  setStars('Guest',2);setStars('Rival',5);f.view();f.arcade.run(other,f.time())
  for(let i=0;i<4;i++)f.step()
  assert.deepEqual([count('Guest'),count('Rival')],[2,4])
  f.arcade.offline('Rival');for(let i=0;i<4;i++)f.step()
  assert.deepEqual(units.map(o=>o.id),ids);assert.equal(count('Rival'),0)
  assert.equal(count('Guest'),2)
})

test('one available officer chooses fresh evidence first and the higher wanted tier between sightings',()=>{
  const officer=postOfficer('test',0),point={x:0,z:8,zone:'city'},seenBy=new Set([officer.id])
  const a={name:'A',stars:1,point,quality:'sighting',seenBy}
  const b={...a,name:'B',stars:5}
  for(const reports of [[a,b],[b,a]])assert.equal(assignments([officer],reports).get(officer),'B')
  assert.equal(assignments([officer],[{...b,quality:'last seen',seenBy:new Set()},a]).get(officer),'A')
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
