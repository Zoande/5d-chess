import * as T from 'three'
import type {ShotEvent} from './arcade.ts'

const palette={blaster:0xffc46c,smg:0xffad50,ar:0xffdf7f,shotgun:0xff914e,sniper:0xffefbb,police:0x6fe7ff}
const axis=new T.Vector3(0,1,0)
const streakTime={blaster:44,smg:40,ar:54,shotgun:33,sniper:72,police:31}
type Flight=ReturnType<CombatEffects['makeFlight']>

export class CombatEffects{
  private flights:Flight[]=[]
  private seen=new Map<string,number>()
  private stroke=new T.CylinderGeometry(.5,.5,1,6)
  private gem=new T.OctahedronGeometry(1)
  private ring=new T.RingGeometry(.78,1,20)
  constructor(private scene:T.Scene,private reduced:boolean){}
  makeFlight(shot:ShotEvent){
    const tint=new T.MeshBasicMaterial({color:palette[shot.weapon],toneMapped:false,transparent:true,depthWrite:false,side:T.DoubleSide})
    const white=new T.MeshBasicMaterial({color:0xfff6d8,toneMapped:false})
    const root=new T.Group(),trail=new T.Mesh(this.stroke,tint),core=new T.Mesh(this.stroke,white)
    trail.add(core);core.scale.set(.42,1.02,.42)
    const muzzle=new T.Mesh(this.gem,tint),impact=new T.Mesh(this.ring,tint),sparks:T.Mesh[]=[]
    for(let i=0;i<(this.reduced?0:5);i++){
      const spark=new T.Mesh(this.gem,tint);root.add(spark);sparks.push(spark)
    }
    root.add(trail,muzzle,impact);this.scene.add(root)
    const start=new T.Vector3().copy(shot.from),end=new T.Vector3().copy(shot.to)
    root.visible=false
    return {shot,start,end,dir:new T.Vector3(),root,trail,muzzle,impact,sparks,tint,white,began:-1}
  }
  receive(shots:ShotEvent[],now:number){
    for(const [id,at] of this.seen)if(now-at>2500)this.seen.delete(id)
    for(const s of shots){
      if(this.seen.has(s.id)||now-s.at>1500)continue
      this.seen.set(s.id,s.at)
      if(this.flights.length>=40)this.remove(this.flights.shift()!)
      this.flights.push(this.makeFlight(s))
    }
  }
  update(time:number,camera:T.Camera,local:string,firstPerson:boolean,aiming:boolean){
    for(let i=this.flights.length-1;i>=0;i--){
      const f=this.flights[i],shot=f.shot
      if(f.began<0){
        f.began=time;f.root.visible=true
        if(firstPerson&&shot.source===local&&camera.position.distanceTo(f.start)<1.1){
          f.start.set(aiming?.03:.17,aiming?-.09:-.15,-.52).applyMatrix4(camera.matrixWorld)
        }
        f.dir.subVectors(f.end,f.start).normalize()
        f.trail.quaternion.setFromUnitVectors(axis,f.dir)
        f.muzzle.position.copy(f.start)
      }
      const age=(time-f.began)/1000,length=f.start.distanceTo(f.end)
      const duration=T.MathUtils.clamp(length/streakTime[shot.weapon],.10,.36)
      const t=Math.min(1,age/duration),after=age-duration
      if(after>.26){this.remove(f);this.flights.splice(i,1);continue}
      const width=shot.weapon==='shotgun'?.047:shot.weapon==='police'?.039:.028
      const tail=Math.max(0,t*length-Math.min(length*.32,.85))
      f.trail.visible=t<1&&length>.02
      f.trail.scale.set(width,Math.max(.045,t*length-tail),width)
      f.trail.position.copy(f.start).addScaledVector(f.dir,(t*length+tail)/2)
      f.muzzle.visible=age<.080&&!this.reduced
      f.muzzle.scale.setScalar(.092*Math.max(0,1-age/.080))
      const hit=shot.impact!=='air'&&after>=0,spread=Math.max(0,after/.26)
      f.impact.visible=hit;f.impact.position.copy(f.end)
      f.impact.quaternion.copy(camera.quaternion)
      f.impact.scale.setScalar((shot.impact==='down'?.23:.13)*(.35+spread))
      f.tint.opacity=after>0?1-spread:.93
      for(const [j,spark] of f.sparks.entries()){
        spark.visible=hit
        const a=j*2.4+length
        spark.position.copy(f.end)
        spark.position.x+=Math.cos(a)*spread*.26;spark.position.z+=Math.sin(a)*spread*.26
        spark.position.y+=spread*(.22+(j%3)*.08)-spread*spread*.24
        spark.scale.setScalar(.028*(1-spread))
      }
    }
  }
  private remove(f:Flight){
    f.root.removeFromParent();f.tint.dispose();f.white.dispose()
  }
  clear(){
    for(const f of this.flights)this.remove(f)
    this.flights=[];this.seen.clear()
  }
  dispose(){this.clear();this.stroke.dispose();this.gem.dispose();this.ring.dispose()}
}
