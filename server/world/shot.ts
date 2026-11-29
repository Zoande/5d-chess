import {randomUUID} from 'node:crypto'
import {WEAPONS,type Contact,type ShotEvent,type ShotPoint,type WeaponId} from '../../src/world/arcade.ts'
import {actorHeight,firstObstruction} from '../../src/world/sight.ts'
import type {ResidentialView} from '../../src/world/residential.ts'
import type {Vehicle} from '../../src/world/traffic.ts'
import {fail} from '../http.ts'

type Actor={x:number;z:number;height?:number;zone:string}
type Space={residential?:ResidentialView;vehicles?:readonly Vehicle[];keys:string[];caveOpen?:boolean}

export function aimVector(value:unknown):ShotPoint|undefined{
  if(value===undefined)return
  const v=value as ShotPoint
  if(!v||![v.x,v.y,v.z].every(Number.isFinite))fail(400,'Invalid shot direction')
  const length=Math.hypot(v.x,v.y,v.z)
  if(length<.001||!Number.isFinite(length))fail(400,'Invalid shot direction')
  return {x:v.x/length,y:v.y/length,z:v.z/length}
}
function entry(from:ShotPoint,dir:ShotPoint,c:Contact){
  // The ray enters a character-sized ellipsoid. Height follows stairs and lifts.
  const x=(from.x-c.x)/.36,y=(from.y-actorHeight(c)-1.03)/.91,z=(from.z-c.z)/.36
  const dx=dir.x/.36,dy=dir.y/.91,dz=dir.z/.36
  const a=dx*dx+dy*dy+dz*dz,b=x*dx+y*dy+z*dz,k=x*x+y*y+z*z-1
  const disc=b*b-a*k
  if(disc<0||b>0&&k>0)return Infinity
  return Math.max(0,(-b-Math.sqrt(disc))/a)
}
export function traceShot(source:string,actor:Actor,yaw:number,weapon:WeaponId|'stun',aim:ShotPoint|undefined,selected:Contact|undefined,contacts:Contact[],space:Space,now:number){
  const from={x:actor.x,y:actorHeight(actor)+1.40,z:actor.z}
  const range=weapon==='stun'?12:WEAPONS[weapon].range
  let dir=aim??{x:-Math.sin(yaw),y:0,z:-Math.cos(yaw)}
  if(selected){
    const x=selected.x-from.x,y=actorHeight(selected)+1.12-from.y,z=selected.z-from.z
    const d=Math.hypot(x,y,z)
    if(d>.001)dir={x:x/d,y:y/d,z:z/d}
  }
  const along=(d:number)=>({x:from.x+dir.x*d,y:from.y+dir.y*d,z:from.z+dir.z*d})
  const wall=firstObstruction(from,along(range),space,now)
  let distance=wall?Math.hypot(wall.x-from.x,wall.y-from.y,wall.z-from.z):range
  let target:Contact|undefined
  for(const c of contacts){
    const hit=entry(from,dir,c)
    if(hit<distance||hit===distance&&c===selected&&!wall){target=c;distance=hit}
  }
  const shot:ShotEvent={id:randomUUID(),at:now,zone:actor.zone,source,weapon,from,to:target?along(distance):wall??along(range),
    impact:target?'hit':wall?'surface':'air',target:target?.id}
  return {shot,target}
}
