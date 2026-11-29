import test from 'node:test'
import assert from 'node:assert/strict'
import {chromium} from 'playwright'
import {createApplication} from '../server/application.ts'
import {ChessStore} from '../server/storage.ts'
import {pack,carry} from '../server/city-inventory.ts'
import {book} from '../server/custody.ts'
import {observeCity} from './civic-controls.mjs'

test('a police defeat shows WASTED then a working cell clock beside a dark permanent cell', {timeout:95000},async t=>{
  const db=new ChessStore('.',{memory:true}),app=createApplication(db),server=app.createServer()
  await new Promise(r=>server.listen(0,'127.0.0.1',r))
  t.after(async()=>{app.drain();server.closeAllConnections();await new Promise(r=>server.close(r));db.close()})
  const browser=await chromium.launch({args:['--no-sandbox','--use-angle=swiftshader','--enable-unsafe-swiftshader']})
  t.after(()=>browser.close())
  const page=await browser.newPage({viewport:{width:800,height:540}}),url='http://127.0.0.1:'+server.address().port
  const name='Meridian runner'
  assert.equal((await page.request.post(url+'/api/signup',{data:{username:name,password:'fixture',confirm:'fixture'}})).status(),201)
  db.transaction(tx=>{
    tx.users.add('Other guest',{name:'Other guest',hash:'',salt:''})
    book(tx,'Other guest',5,Date.now(),true)
    const p=pack(tx.users.get(name));carry(p,'blaster',1);p.hp=10
  })
  await observeCity(page);await page.goto(url+'/chess/world.html')
  await page.waitForFunction(()=>window.walkObservation?.graphicsReady)
  await page.getByRole('button',{name:'Fire',exact:true}).click()
  await page.locator('#combat-defeat').waitFor()
  assert.equal(await page.locator('#combat-defeat strong').textContent(),'WASTED')
  const clocks=()=>page.evaluate(()=>{
    const art=window.walkObservation.art
    return [...art.clocks.panels].map(([cell,p])=>({cell,text:p.text,visible:p.face.visible}))
  })
  await page.waitForFunction(()=>window.walkObservation?.view.arcade?.custody?.cell===2)
  const [clock]=await clocks()
  assert.equal(clock.cell,2);assert.equal(clock.visible,true)
  assert.match(clock.text,/^00:0[12]:\d{2}$/)
  await page.waitForFunction(prev=>window.walkObservation.art.clocks.panels.get(2).text!==prev,clock.text)
  assert.equal((await clocks()).length,1,'permanent and empty cells have dark glass')
})
