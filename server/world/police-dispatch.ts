import type {Contact} from '../../src/world/arcade.ts'
import {threshold} from '../../src/world/civic-venues.ts'
import {CITY,FLOOR_LIST,site} from '../../src/world/model.ts'

export type Location={zone:string;x:number;z:number}
export type Officer=Contact&{post:number;waypoint:number;tour:number;assignment?:string;staggerUntil:number;down:boolean}
export type Report={name:string;stars:number;point:Location;seenBy:Set<string>;quality:'sighting'|'last seen'|'property'}
const street=(x:number,z:number):Location=>({zone:'city',x,z})
const exchange=(x:number,z:number):Location=>({zone:'exchange',...site('exchange',x,z)})
// The roster and its regular beats are properties of the map. Their positions
// are independent of who is wanted, where a shot was fired, or who connects first.
export const beats:Location[][]=[
  [street(CITY.x-5,CITY.z),street(CITY.x+7,CITY.z),street(18,8),street(-10,8)],
  [exchange(0,3),exchange(2,1),street(24,7),street(13,8),{...exchange(0,-4),zone:'floor:'+FLOOR_LIST[0].symbol}],
  [{zone:'city',...threshold('station',1.6)},{zone:'station',...threshold('station',-1.3)},{zone:'city',...threshold('gunshop',1.2)}],
  [street(-23,7),street(-15,9),street(-5,8),street(-24,7)],
  [street(63,7),street(49,8),street(36,8)],
  [street(0,-5),street(-6,8),street(-12,10)],
]
export const MEMORY_MS=24_000
export const SCAN_MS=200
export function postOfficer(id:string,post:number):Officer{
  const [start,next]=beats[post]
  return {...start,id,label:'Patrol '+(post+1),kind:'officer',post,waypoint:1,tour:0,
    yaw:Math.atan2(start.x-next.x,start.z-next.z),staggerUntil:0,down:false}
}
export function beatGoal(o:Officer){
  const route=beats[o.post]
  function stop(){
    const p=route[o.waypoint]
    return p.zone.startsWith('floor:')?{...p,zone:'floor:'+FLOOR_LIST[o.tour%FLOOR_LIST.length].symbol}:p
  }
  const p=stop()
  if(o.zone!==p.zone||Math.hypot(o.x-p.x,o.z-p.z)>=.38)return p
  o.waypoint=(o.waypoint+1)%route.length
  if(!o.waypoint)o.tour++
  return stop()
}
export function inView(officer:Contact,subject:Location){
  const dx=subject.x-officer.x,dz=subject.z-officer.z,d=Math.hypot(dx,dz)
  if(d<.05)return true
  const yaw=officer.yaw??0
  return -(dx*Math.sin(yaw)+dz*Math.cos(yaw))>=d*.26
}

type Bid={officer:Officer;report:Report;weight:number;count:number;cost:number}
function takesPriority(candidate:Bid,current:Bid){
  if(candidate.weight!==current.weight)return candidate.weight>current.weight
  if(candidate.count!==current.count)return candidate.count<current.count
  if(candidate.cost!==current.cost)return candidate.cost<current.cost
  return candidate.report.name<current.report.name
}

// Allocate each physical officer once. Within an evidence class, divide the
// wanted tier by the next unit count: a five-star sighting gets more backup,
// while equally urgent cases with fewer responders win the next assignment.
export function assignments(officers:Officer[],reports:Report[]){
  const available=new Set(officers),result=new Map<Officer,string>(),counts=new Map<string,number>()
  for(const quality of ['sighting','last seen','property'] as const){
    const group=reports.filter(r=>r.quality===quality)
    while(available.size){
      let best:Bid|undefined
      for(const r of group){
        const count=counts.get(r.name)??0
        if(count>=r.stars)continue
        const weight=r.stars/(count+1)
        for(const officer of available){
          const cost=(r.seenBy.has(officer.id)?0:1000)+(officer.zone===r.point.zone?0:45)
            +Math.hypot(officer.x-r.point.x,officer.z-r.point.z)-(officer.assignment===r.name?3:0)
          const bid={officer,report:r,weight,count,cost}
          if(!best||takesPriority(bid,best))best=bid
        }
      }
      if(!best)break
      available.delete(best.officer)
      result.set(best.officer,best.report.name)
      counts.set(best.report.name,best.count+1)
    }
  }
  return result
}
