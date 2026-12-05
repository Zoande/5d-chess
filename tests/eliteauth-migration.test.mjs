import test from 'node:test'
import assert from 'node:assert/strict'
import {createHash, scryptSync} from 'node:crypto'
import {mkdtemp, mkdir, readFile, rm, writeFile} from 'node:fs/promises'
import {tmpdir} from 'node:os'
import {join} from 'node:path'
import {createNodeCrypto} from '@elitedevs-org/auth/node'
import {ChessStore} from '../server/storage.ts'
import {createChessAuth} from '../server/eliteauth.ts'
import {sessionToken, tokenHash, user} from '../server/security.ts'
import {initialState} from '../src/model.ts'

const salt = '0123456789abcdef'.repeat(2)
const password = ' old password '
const hash = scryptSync(password, salt, 64).toString('hex')
const token = 'ab'.repeat(32)
const req = value => ({headers:{cookie:'multiverse_session=' + value}})
const digest = createHash('sha256').update(token).digest('hex')
const fixture = () => ({
  users:[
    {name:'MiXeD Hero',salt,hash,rating:{value:1612,games:18},puzzleCompleted:[1,4],
      wallet:{coins:4830,starterGranted:true,inventory:[{uid:'synthetic-item',itemId:'synthetic-crown',acquired:17}],loadout:{icon:'default',pieces:{}}},
      cityPack:{items:[]}},
    {name:'Guest Pilot',salt:'fixture legacy Ω',hash:scryptSync(password,'fixture legacy Ω',64).toString('hex')},
    {name:'CasinoOwner',salt,hash:''},
  ],
  logins:{[digest]:{user:'MiXeD Hero',expires:Date.now()+86400_000}},
  rooms:[{code:'QXYZ',title:'Historical private room',owner:'MiXeD Hero',seats:{red:'MiXeD Hero',yellow:'Guest Pilot'},
    salt,password:hash,state:initialState(2,'classic',['red','yellow']),journal:[],results:[],locked:{},created:17,rated:true}],
  listings:[],
  adminCoinGrants:[{id:'synthetic-grant',amountPerAccount:3000,accountCount:2}],
})

async function directory(t) {
  const dir = await mkdtemp(join(tmpdir(),'chess-eliteauth-'))
  t.after(()=>rm(dir,{recursive:true,force:true}))
  return dir
}

test('legacy JSON keeps credentials, account ordinals and linked data across real SQLite backup and restart', async t=>{
  const dir = await directory(t)
  const legacy = fixture()
  const original = JSON.stringify(legacy)
  await writeFile(join(dir,'multiplayer.json'),original)
  const backupDir = join(dir,'restored')
  await mkdir(backupDir)
  let store = new ChessStore(dir)
  try {
    const auth = createChessAuth(store)
    assert.deepEqual(store.snapshot(),legacy)
    assert.equal(user(store,req(token)),'MiXeD Hero')
    assert.equal((await auth.session(token)).expiresAt,legacy.logins[digest].expires)
    assert.equal(await auth.login({username:'CasinoOwner',password}),null)
    const textSaltLogin = await auth.login({username:'guest pilot',password})
    assert.equal(textSaltLogin.account.id,'Guest Pilot')
    await auth.logout(textSaltLogin.token)
    assert.equal(await auth.login({username:'MiXeD Hero',password:'old password'}),null)
    const login = await auth.login({username:'mixed hero',password})
    assert.match(login.token,/^[a-f0-9]{64}$/)
    assert.deepEqual(login.account,{id:'MiXeD Hero',username:'MiXeD Hero'})
    assert.equal(user(store,req(login.token)),'MiXeD Hero')
    assert.equal(store.accountOrdinal('MiXeD Hero'),1)
    await auth.logout(login.token)
    assert.equal(user(store,req(login.token)),undefined)
    assert.deepEqual(store.snapshot(),legacy)
    assert.equal(await readFile(join(dir,'multiplayer.json'),'utf8'),original)
    await store.backup(join(backupDir,'chess.sqlite'))
    const fresh = await auth.register({username:'New Hero',password:'x'})
    assert.equal(user(store,req(fresh.token)),'New Hero')
  } finally {store.close()}

  store = new ChessStore(dir)
  try {
    assert.equal(user(store,req(token)),'MiXeD Hero')
    const migrated = await createChessAuth(store).login({username:'NEW HERO',password:'x'})
    assert.equal(migrated.account.id,'New Hero')
    const snapshot = store.snapshot()
    assert.deepEqual(snapshot.users.slice(0,3),legacy.users)
    assert.deepEqual(snapshot.rooms,legacy.rooms)
    assert.deepEqual(snapshot.adminCoinGrants,legacy.adminCoinGrants)
    assert.equal(snapshot.users[3].wallet.starterGranted,true)
    assert.equal(snapshot.users[3].rating.value,1200)
    assert.equal(snapshot.users[3].credential.scheme,'scrypt-v1')
  } finally {store.close()}

  const restored = new ChessStore(backupDir)
  try {
    assert.deepEqual(restored.snapshot(),legacy)
    assert.equal(restored.accountName('New Hero'),undefined)
    assert.equal((await createChessAuth(restored).login({username:'mixed hero',password})).account.id,'MiXeD Hero')
  } finally {restored.close()}
})

test('signup is atomic on real commit failure and case-folded signup contenders share one account', async t=>{
  const store = new ChessStore(await directory(t))
  try {
    const crypto = createNodeCrypto()
    const auth = createChessAuth(store)
    const create = username => auth.register({username,password:'x'})
    await create('Original')
    for (const username of ['Inmate 01','@ECONOMY:ledger']) {
      await assert.rejects(create(username), {code:'invalid_username'})
    }
    const collision = {...crypto,sessionToken:()=>cryptoToken,hashSessionToken:()=>existingHash}
    const [existingHash] = Object.keys(store.snapshot().logins)
    const cryptoToken = 'synthetic-session'
    await assert.rejects(createChessAuth(store,undefined,collision).register({username:'Rejected',password:'x'}),/UNIQUE constraint failed/)
    assert.equal(store.accountName('Rejected'),undefined)
    const before = store.snapshot()
    const broken = createChessAuth(store,()=>{
      store.putSession('unresolved-reference',{user:'Missing account',expires:Date.now()+86400_000})
    })
    await assert.rejects(broken.register({username:'Rolled Back',password:'x'}),/FOREIGN KEY constraint failed/)
    assert.deepEqual(store.snapshot(),before)
    const settled = await Promise.allSettled([create('Runner'),create('runner')])
    assert.equal(settled.filter(result=>result.status==='fulfilled').length,1)
    assert.equal(settled.find(result=>result.status==='rejected').reason.code,'username_taken')
    assert.deepEqual(store.check(),{schema:1,accounts:2,sessions:2,rooms:0,listings:0})
  } finally {store.close()}
})

test('credential and account transitions revoke sessions and reject an in-flight login after an independent writer commits', async t=>{
  const dir = await directory(t)
  await writeFile(join(dir,'multiplayer.json'),JSON.stringify(fixture()))
  const store = new ChessStore(dir), operator = new ChessStore(dir)
  try {
    const auth = createChessAuth(operator)
    let releaseVerification, verificationStarted
    const release = new Promise(resolve=>{releaseVerification=resolve})
    const started = new Promise(resolve=>{verificationStarted=resolve})
    const crypto = createNodeCrypto()
    const pending = createChessAuth(store,undefined,{
      ...crypto,
      async verifyPassword(value, credential) {
        verificationStarted()
        await release
        return crypto.verifyPassword(value,credential)
      },
      sessionToken:()=> 'cc'.repeat(32),
      hashSessionToken:tokenHash,
    }).login({username:'mixed hero',password})
    await started

    // A second connection can obtain BEGIN IMMEDIATE while password work waits.
    operator.transaction(unit=>{unit.users.get('MiXeD Hero').wallet.coins++})
    assert.equal(await auth.resetPassword('MiXeD Hero','x'),true)
    assert.equal(user(store,req(token)),undefined)
    releaseVerification()
    assert.equal(await pending,null)
    const fresh = await auth.login({username:'MiXeD Hero',password:'x'})
    assert.equal(sessionToken(req(fresh.token)),fresh.token)
    assert.equal(user(store,req(fresh.token)),'MiXeD Hero')
    assert.equal(await auth.setAccountDisabled('MiXeD Hero',true),true)
    assert.equal(user(store,req(fresh.token)),undefined)
    assert.equal(await auth.login({username:'MiXeD Hero',password:'x'}),null)
    assert.equal(operator.snapshot().users[0].wallet.coins,4831)
    assert.equal(operator.check().sessions,0)
  } finally {operator.close();store.close()}
})
