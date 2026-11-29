import type {Contact,ShotPoint} from './arcade.ts'
import {actorHeight} from './sight.ts'

export function rayEntry(from:ShotPoint,dir:ShotPoint,c:Contact){
  // The ray enters a character-sized ellipsoid. Height follows stairs and lifts.
  const x=(from.x-c.x)/.36,y=(from.y-actorHeight(c)-1.03)/.91,z=(from.z-c.z)/.36
  const dx=dir.x/.36,dy=dir.y/.91,dz=dir.z/.36
  const a=dx*dx+dy*dy+dz*dz,b=x*dx+y*dy+z*dz,k=x*x+y*y+z*z-1
  const disc=b*b-a*k
  if(disc<0||b>0&&k>0)return Infinity
  return Math.max(0,(-b-Math.sqrt(disc))/a)
}
