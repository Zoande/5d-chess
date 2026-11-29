import * as T from 'three'
import {cells,origins,rise} from './civic-venues.ts'

export function sentenceTime(ends:number,now:number){
  const seconds=Math.max(0,Math.ceil((ends-now)/1000))
  return [Math.floor(seconds/3600),Math.floor(seconds/60)%60,seconds%60].map(n=>String(n).padStart(2,'0')).join(':')
}
type Panel={face:T.Mesh<T.PlaneGeometry,T.MeshBasicMaterial>;ctx:CanvasRenderingContext2D;text:string}
export class CellDisplays{
  private panels=new Map<number,Panel>()
  constructor(private scene:T.Scene){}
  update(deadlines:{cell:number;ends:number}[]|undefined,now:number){
    // Dark glass and its mount are part of every cell. Only active clocks need a texture.
    for(const [id,p] of this.panels)if(!deadlines?.some(d=>d.cell===id&&d.ends>now)){
      p.face.removeFromParent();p.face.material.map?.dispose();p.face.material.dispose();p.face.geometry.dispose();this.panels.delete(id)
    }
    for(const {cell,ends} of deadlines??[]){
      if(ends<=now)continue
      const c=cells[cell-1]
      if(!c)continue
      let p=this.panels.get(cell)
      if(!p){
        const canvas=document.createElement('canvas');canvas.width=384;canvas.height=150
        const ctx=canvas.getContext('2d')!,map=new T.CanvasTexture(canvas)
        map.colorSpace=T.SRGBColorSpace
        const face=new T.Mesh(new T.PlaneGeometry(.95,.37),new T.MeshBasicMaterial({map,toneMapped:false}))
        const bars=c.z-c.row*c.d/2
        face.position.set(origins.station.x+c.x+.29,c.level*rise+1.68,origins.station.z+bars+c.row*.179)
        face.rotation.y=c.row>0?0:Math.PI;this.scene.add(face)
        p={face,ctx,text:''};this.panels.set(cell,p)
      }
      const text=sentenceTime(ends,now)
      if(text===p.text)continue
      p.text=text
      const ctx=p.ctx
      ctx.fillStyle='#0b1c20';ctx.fillRect(0,0,384,150)
      ctx.textAlign='center';ctx.fillStyle='#8fb8ac';ctx.font='600 22px sans-serif'
      ctx.fillText('TIME REMAINING',192,40)
      ctx.fillStyle='#baffd9';ctx.font='bold 62px monospace';ctx.fillText(text,192,111)
      p.face.material.map!.needsUpdate=true
    }
  }
}
