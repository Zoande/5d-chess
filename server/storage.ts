import {randomUUID} from 'node:crypto'
import type {EconomyUsage} from './economy-usage.ts'
import {TELEMETRY_ACCOUNT_LIMIT,type UsageEvent} from '../src/telemetry-model.ts'
import {DatabaseSync, backup as sqliteBackup, type StatementSync} from 'node:sqlite'
import {mkdirSync, existsSync, readFileSync, writeFileSync, openSync, fsyncSync, closeSync, chmodSync, unlinkSync} from 'node:fs'
import {resolve, dirname, join} from 'node:path'
import {createHash} from 'node:crypto'
import {isDeepStrictEqual} from 'node:util'
import type {Account} from './accounts.ts'
import type {Listing} from '../src/collection.ts'
import type {LegacyDatabase, Login, Room} from './model.ts'
import {roomSummary, type RoomSummary} from './room-summary.ts'
import {players, playerCount, survivors} from '../src/model.ts'
import {fromStockUnits,toStockUnits,type StockHolding} from '../src/stock-model.ts'
import {postCreditCollections} from './corporate.ts'
import {syncDirectory} from './files.ts'

export const STORAGE_SCHEMA = 1
const knownKeys = new Set(['users', 'logins', 'rooms', 'listings'])
type Row = {payload: string}

/** A transaction owns its detached entities. Failed work cannot leak mutated
 * wallets or game state into the next request, even when the same process lives on. */
class Entities<T> {
  private loaded = new Map<string, {before: string | null; value: T}>()
  private read: (key: string) => string | undefined
  private write: (key: string, json: string, value: T) => void
  constructor(read: (key: string) => string | undefined, write: (key: string, json: string, value: T) => void) {this.read=read; this.write=write}
  get(key: string): T | undefined {
    const cached = this.loaded.get(key)
    if (cached) return cached.value
    const json = this.read(key)
    if (json === undefined) return undefined
    const value = JSON.parse(json) as T
    this.loaded.set(key, {before: json, value})
    return value
  }
  add(key: string, value: T): void {
    if (this.get(key)) throw new Error('Duplicate record')
    this.loaded.set(key, {before: null, value})
  }
  values():T[]{return [...this.loaded.values()].map(entry=>entry.value)}
  cached(predicate: (value: T) => boolean): T | undefined {
    for (const entry of this.loaded.values()) if (predicate(entry.value)) return entry.value
  }
  flush(): void {
    for (const [key, entry] of this.loaded) {
      const json = JSON.stringify(entry.value)
      if (json !== entry.before) this.write(key, json, entry.value)
    }
  }
}

export class UnitOfWork {
  readonly users: Entities<Account>
  readonly rooms: Entities<Room>
  private market?: {before: Map<string, string>; values: Listing[]}
  private store: ChessStore
  constructor(store: ChessStore) {
    this.store = store
    this.users = new Entities(name => store.accountJson(name), (_name, json, account) => store.writeAccount(account, json))
    this.rooms = new Entities(code => store.roomJson(code), (_code, json, room) => store.writeRoom(room, json))
  }
  private trace?:{requestId?:string;actionId?:string}
  usageTrace(requestId:unknown,actionId:unknown){
    const safe=(value:unknown)=>typeof value==='string'&&/^[\w-]{8,80}$/.test(value)?value:undefined
    this.trace={requestId:safe(requestId),actionId:safe(actionId)}
  }
  economyUsage(account:string|undefined,page:string,details:EconomyUsage,at=Date.now()){
    const ordinal=account===undefined?undefined:this.store.accountOrdinal(account)
    if(account!==undefined&&(ordinal===undefined||ordinal>TELEMETRY_ACCOUNT_LIMIT))return
    const name=account??'@economy:'+(details.symbol??'events')
    this.store.queueUsage(name,{id:randomUUID(),time:at,kind:'economy',page,economy:details,...this.trace})
  }
  accountNames(){return this.store.accountNames()}
  borrowers(){return this.store.borrowers()}
  findAccount(name: string): Account | undefined {
    const pending = this.users.cached(account => account.name.toLowerCase() === name.toLowerCase())
    if (pending) return pending
    const exact = this.store.accountName(name)
    return exact ? this.users.get(exact) : undefined
  }
  metadata<T>(key:string):T|undefined {return this.store.metadataValue(key) as T|undefined}
  putMetadata(key:string,value:unknown):void {this.store.putMetadata(key,value)}
  activeSessionName(hash: string, at: number): string | undefined {return this.store.activeSessionName(hash, at)}
  session(hash: string): Login | undefined {return this.store.session(hash)}
  putSession(hash: string, login: Login): void {this.store.putSession(hash, login)}
  deleteSession(hash: string): void {this.store.deleteSession(hash)}
  listings(): Listing[] {
    if (!this.market) {
      const rows = this.store.listingRows()
      this.market = {before: new Map(rows.map(row => [JSON.parse(row.payload).id, row.payload])), values: rows.map(row => JSON.parse(row.payload))}
    }
    return this.market.values
  }
  flush(): void {
    postCreditCollections(this,this.users.values())
    this.users.flush()
    this.rooms.flush()
    if (this.market) {
      const keys = new Set<string>()
      for (const listing of this.market.values) {
        if (keys.has(listing.id)) throw new Error('Duplicate listing')
        keys.add(listing.id)
        const json = JSON.stringify(listing)
        if (json !== this.market.before.get(listing.id)) this.store.writeListing(listing.id, json)
      }
      for (const id of this.market.before.keys()) if (!keys.has(id)) this.store.deleteListing(id)
    }
  }
}

/** One database, separate domain records. WAL + FULL synchronous transactions
 * make purchases, trades and game/ratings/reward changes durable together. */
export class ChessStore {
  readonly path: string
  private db: DatabaseSync
  private statements = new Map<string, StatementSync>()
  private inTransaction = false
  constructor(dataDirectory: string, options: {readOnly?: boolean; memory?: boolean} = {}) {
    const directory = resolve(dataDirectory)
    this.path = options.memory ? ':memory:' : join(directory, 'chess.sqlite')
    if (!options.readOnly && !options.memory) {
      mkdirSync(directory, {recursive: true, mode: 0o700})
      // Create private before SQLite creates the WAL alongside it.
      if (!existsSync(this.path)) {const fd = openSync(this.path, 'wx', 0o600); closeSync(fd)}
    }
    this.db = new DatabaseSync(this.path, {readOnly: options.readOnly ?? false})
    try {
      this.db.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;')
      const version = Number((this.db.prepare('PRAGMA user_version').get() as {user_version: number}).user_version)
      if (version !== 0 && version !== STORAGE_SCHEMA) throw new Error(`Unsupported chess storage schema ${version}.`)
      if (options.readOnly && version !== STORAGE_SCHEMA) throw new Error('Chess database has not been migrated.')
      if (!options.readOnly) {
        this.db.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL;')
        if (version === 0) this.initialize(options.memory ? undefined : join(directory, 'multiplayer.json'))
        this.db.exec(`CREATE TABLE IF NOT EXISTS economy_usage_outbox (
          id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload))
        )`)
      }
    } catch (error) {this.db.close(); throw error}
  }
  private statement(sql: string): StatementSync {
    let statement = this.statements.get(sql)
    if (!statement) {statement = this.db.prepare(sql); this.statements.set(sql, statement)}
    return statement
  }
  private initialize(legacyPath?: string): void {
    if (this.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'").all().length) throw new Error('Unversioned nonempty database; refusing to overwrite it.')
    let source: LegacyDatabase = {users: [], logins: {}, rooms: [], listings: []}
    let migration: Record<string, unknown> = {kind: 'empty', createdAt: new Date().toISOString()}
    if (legacyPath && existsSync(legacyPath)) {
      const raw = readFileSync(legacyPath)
      try {source = JSON.parse(raw.toString('utf8')) as LegacyDatabase}
      catch {throw new Error('Legacy multiplayer.json is not valid JSON; original data has not been replaced.')}
      if (!source || !Array.isArray(source.users) || !Array.isArray(source.rooms) || !source.logins || typeof source.logins !== 'object' || Array.isArray(source.logins)
        || source.listings !== undefined && !Array.isArray(source.listings)) throw new Error('Invalid legacy chess database; refusing an empty replacement.')
      const digest = createHash('sha256').update(raw).digest('hex')
      const backupDirectory = join(dirname(legacyPath), 'backups')
      mkdirSync(backupDirectory, {recursive: true, mode: 0o700})
      const backupPath = join(backupDirectory, `multiplayer-before-sqlite-${digest}.json`)
      if (!existsSync(backupPath)) {
        const fd = openSync(backupPath, 'wx', 0o600)
        try {writeFileSync(fd, raw); fsyncSync(fd)} finally {closeSync(fd)}
        syncDirectory(backupDirectory)
      }
      if (createHash('sha256').update(readFileSync(backupPath)).digest('hex') !== digest) throw new Error('Legacy migration backup checksum mismatch.')
      migration = {kind: 'legacy-json', sourceSha256: digest, backupPath, createdAt: new Date().toISOString()}
    }
    this.db.exec('BEGIN IMMEDIATE')
    this.inTransaction = true
    try {
      this.db.exec(`
        CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, name_key TEXT NOT NULL UNIQUE,
          payload TEXT NOT NULL CHECK(json_valid(payload)), revision INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, account_name TEXT NOT NULL REFERENCES accounts(name) DEFERRABLE INITIALLY DEFERRED,
          expires INTEGER NOT NULL, payload TEXT NOT NULL CHECK(json_valid(payload)));
        CREATE INDEX sessions_expiry ON sessions(expires);
        CREATE TABLE rooms (id INTEGER PRIMARY KEY, code TEXT NOT NULL UNIQUE, owner TEXT NOT NULL REFERENCES accounts(name),
          payload TEXT NOT NULL CHECK(json_valid(payload)), summary TEXT NOT NULL CHECK(json_valid(summary)),
          finished INTEGER NOT NULL, open_seats INTEGER NOT NULL, private INTEGER NOT NULL, revision INTEGER NOT NULL DEFAULT 1);
        CREATE INDEX rooms_available ON rooms(finished, private, open_seats);
        CREATE TABLE room_members (room_code TEXT NOT NULL REFERENCES rooms(code) ON DELETE CASCADE,
          account_name TEXT NOT NULL REFERENCES accounts(name), my_turn INTEGER NOT NULL, PRIMARY KEY(room_code, account_name));
        CREATE INDEX room_members_account ON room_members(account_name);
        CREATE TABLE listings (ordinal INTEGER PRIMARY KEY, id TEXT NOT NULL UNIQUE, payload TEXT NOT NULL CHECK(json_valid(payload)), revision INTEGER NOT NULL DEFAULT 1);
        CREATE TABLE metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL CHECK(json_valid(value)));
        CREATE TABLE migrations (version INTEGER PRIMARY KEY, receipt TEXT NOT NULL CHECK(json_valid(receipt)));
      `)
      for (const account of source.users) this.writeAccount(account, JSON.stringify(account))
      for (const [hash, login] of Object.entries(source.logins)) this.putSession(hash, login)
      for (const room of source.rooms) this.writeRoom(room, JSON.stringify(room))
      for (const listing of source.listings ?? []) this.writeListing(listing.id, JSON.stringify(listing))
      for (const [key, value] of Object.entries(source)) if (!knownKeys.has(key)) this.statement('INSERT INTO metadata(key,value) VALUES(?,?)').run(key, JSON.stringify(value))
      // Verify the entire import, including unknown operational metadata and
      // exact wallet/session/game payloads, before making this database authoritative.
      if (!isDeepStrictEqual(this.snapshotRows(), {...source, listings: source.listings ?? []})) throw new Error('Legacy import verification failed; original file and backup retained.')
      this.statement('INSERT INTO migrations(version,receipt) VALUES(?,?)').run(STORAGE_SCHEMA, JSON.stringify(migration))
      this.db.exec(`PRAGMA user_version = ${STORAGE_SCHEMA}; COMMIT`)
    } catch (error) {
      this.db.exec('ROLLBACK'); this.statements.clear(); throw error
    } finally {this.inTransaction = false}
  }
  private writeCheck?:()=>void
  // World and hall services each own several short synchronous transactions.
  // Check custody under their writer locks, including operator changes from another process.
  withWriteCheck<T>(check:()=>void,work:()=>T):T {
    const before=this.writeCheck
    this.writeCheck=check
    try{return work()}finally{this.writeCheck=before}
  }
  transaction<T>(work: (unit: UnitOfWork) => T): T {
    if (work.constructor.name === 'AsyncFunction') throw new Error('Chess transactions must be synchronous')
    if (this.inTransaction) throw new Error('Nested chess transaction')
    this.db.exec('BEGIN IMMEDIATE')
    this.inTransaction = true
    try {
      this.writeCheck?.()
      const unit = new UnitOfWork(this)
      const result = work(unit)
      if (result && typeof result === 'object' && 'then' in result) {
        void Promise.resolve(result).catch(()=>undefined)
        throw new Error('Chess transactions must be synchronous')
      }
      unit.flush()
      this.db.exec('COMMIT')
      return result
    } catch (error) {this.db.exec('ROLLBACK'); throw error}
    finally {this.inTransaction = false}
  }
  queueUsage(account:string,event:UsageEvent){
    this.requireWriter()
    const row=this.statement('INSERT INTO economy_usage_outbox(account,payload) VALUES(?,?)').run(account,JSON.stringify(event))
    if(Number(row.lastInsertRowid)%200===0)this.clearUsage(Number(row.lastInsertRowid)-20_000)
  }
  pendingUsage(){
    return this.statement('SELECT id,account,payload FROM economy_usage_outbox ORDER BY id LIMIT 200').all() as {id:number;account:string;payload:string}[]
  }
  clearUsage(through:number){
    this.statement('DELETE FROM economy_usage_outbox WHERE id<=?').run(through)
  }
  accountJson(name: string): string | undefined {return (this.statement('SELECT payload FROM accounts WHERE name=?').get(name) as Row | undefined)?.payload}
  cityPack(name:string){
    const row=this.statement("SELECT json_extract(payload,'$.cityPack') AS pack FROM accounts WHERE name=?").get(name) as {pack:string|null}|undefined
    return row?.pack?JSON.parse(row.pack) as import('./city-inventory.ts').Pack:undefined
  }
  cityStats(name:string){
    return this.statement("SELECT json_extract(payload,'$.cityPack.hp') AS hp,json_extract(payload,'$.cityPack.stars') AS stars FROM accounts WHERE name=?").get(name) as {hp:number|null;stars:number|null}|undefined
  }
  restaurantMeal(name:string){
    const row=this.statement("SELECT json_extract(payload,'$.restaurant') AS meal FROM accounts WHERE name=?").get(name) as {meal:string|null}|undefined
    return row?.meal?JSON.parse(row.meal) as import('../src/world/restaurant-model.ts').KfcMeal:undefined
  }
  rouletteWallet(name:string){
    return this.statement(`SELECT json_extract(payload,'$.wallet.coins') AS coins, json_extract(payload,'$.wallet.loadout.icon') AS avatar,
      json_extract(payload,'$.cave.day') AS caveDay,json_extract(payload,'$.cave.active') AS caveActive FROM accounts WHERE name=?`)
      .get(name) as {coins:number|null;avatar:string|null;caveDay:string|null;caveActive:number|null}|undefined
  }
  accountNames(){return (this.statement('SELECT name FROM accounts ORDER BY id').all() as {name:string}[]).map(row=>row.name)}
  borrowers(){return (this.statement("SELECT name FROM accounts WHERE json_type(payload,'$.bank.loan')='object' OR json_array_length(payload,'$.bank.additionalLoans')>0").all() as {name:string}[]).map(row=>row.name)}
  accountOrdinal(name:string):number|undefined {return (this.statement('SELECT id FROM accounts WHERE name=?').get(name) as {id:number}|undefined)?.id}
  accountName(name: string): string | undefined {return (this.statement('SELECT name FROM accounts WHERE name_key=?').get(name.toLowerCase()) as {name: string} | undefined)?.name}
  writeAccount(account: Account, json: string): void {
    this.requireWriter()
    if (typeof account.name !== 'string' || !account.name) throw new Error('Invalid account name')
    this.statement(`INSERT INTO accounts(name,name_key,payload) VALUES(?,?,?)
      ON CONFLICT(name) DO UPDATE SET payload=excluded.payload, revision=accounts.revision+1`).run(account.name, account.name.toLowerCase(), json)
  }
  session(hash: string): Login | undefined {const row = this.statement('SELECT payload FROM sessions WHERE token_hash=?').get(hash) as Row | undefined; return row ? JSON.parse(row.payload) : undefined}
  putSession(hash: string, login: Login): void {this.requireWriter(); this.statement('INSERT INTO sessions(token_hash,account_name,expires,payload) VALUES(?,?,?,?) ON CONFLICT(token_hash) DO UPDATE SET account_name=excluded.account_name,expires=excluded.expires,payload=excluded.payload').run(hash, login.user, login.expires, JSON.stringify(login))}
  deleteSession(hash: string): void {this.requireWriter(); this.statement('DELETE FROM sessions WHERE token_hash=?').run(hash)}
  activeSessionName(hash: string, at: number): string | undefined {
    return (this.statement(`SELECT a.name FROM sessions s JOIN accounts a ON a.name=s.account_name
      WHERE s.token_hash=? AND s.expires>?
      AND COALESCE(json_extract(s.payload,'$.absoluteExpiresAt'),s.expires)>?
      AND COALESCE(json_extract(s.payload,'$.accountVersion'),1)=COALESCE(json_extract(a.payload,'$.authVersion'),1)
      AND COALESCE(json_extract(a.payload,'$.disabled'),0)=0`).get(hash,at,at) as {name:string}|undefined)?.name
  }
  insertAuthSession(hash: string, login: Login): void {
    this.requireWriter()
    this.statement('INSERT INTO sessions(token_hash,account_name,expires,payload) VALUES(?,?,?,?)')
      .run(hash,login.user,login.expires,JSON.stringify(login))
  }
  accountSessions(name: string, at: number): {hash:string; login:Login}[] {
    const rows = this.statement('SELECT token_hash,payload FROM sessions WHERE account_name=? AND expires>?').all(name,at) as {token_hash:string;payload:string}[]
    return rows.map(row=>({hash:row.token_hash,login:JSON.parse(row.payload) as Login}))
  }
  deleteAccountSessions(name: string): void {
    this.requireWriter()
    this.statement('DELETE FROM sessions WHERE account_name=?').run(name)
  }
  cleanupAuthSessions(before: number): number {
    this.requireWriter()
    return Number(this.statement('DELETE FROM sessions WHERE expires<=?').run(before).changes)
  }
  roomJson(code: string): string | undefined {return (this.statement('SELECT payload FROM rooms WHERE code=?').get(code) as Row | undefined)?.payload}
  writeRoom(room: Room, json: string): void {
    this.requireWriter()
    const summary = roomSummary(room)
    this.statement(`INSERT INTO rooms(code,owner,payload,summary,finished,open_seats,private) VALUES(?,?,?,?,?,?,?)
      ON CONFLICT(code) DO UPDATE SET payload=excluded.payload,summary=excluded.summary,finished=excluded.finished,
      open_seats=excluded.open_seats,private=excluded.private,revision=rooms.revision+1`).run(room.code, room.owner, json, JSON.stringify(summary), Number(summary.finished), summary.maxPlayers-summary.players, Number(summary.protected))
    this.statement('DELETE FROM room_members WHERE room_code=?').run(room.code)
    for (const name of new Set(Object.values(room.seats))) if (name) {
      const seat = players(room.state).find(player => room.seats[player] === name)!
      if(room.ai?.player===seat)continue
      const myTurn = Object.keys(room.seats).length === playerCount(room.state) && survivors(room.state).includes(seat)
        && !room.locked[seat] && (room.state.movement !== 'classic' || room.state.turn === seat)
      this.statement('INSERT INTO room_members(room_code,account_name,my_turn) VALUES(?,?,?)').run(room.code, name, Number(myTurn))
    }
  }
  availableRooms(): RoomSummary[] {return (this.statement('SELECT summary AS payload FROM rooms WHERE private=0 AND finished=0 AND open_seats>0 ORDER BY id').all() as Row[]).map(row => JSON.parse(row.payload))}
  memberRooms(name: string): Array<RoomSummary & {myTurn: boolean}> {
    return (this.statement('SELECT r.summary AS payload,m.my_turn FROM rooms r JOIN room_members m ON m.room_code=r.code WHERE m.account_name=? ORDER BY r.id').all(name) as Array<Row & {my_turn: number}>).map(row => ({...JSON.parse(row.payload), myTurn: !!row.my_turn}))
  }
  profileGameRows(name:string,before:number,beforeId:number,limit:number){
    const time="COALESCE(json_extract(r.payload,'$.finishedAt'),json_extract(r.payload,'$.created'),0)"
    return this.statement(`SELECT r.id,r.code,r.summary,${time} AS created,json_extract(r.payload,'$.seats') AS seats,COALESCE(json_extract(r.payload,'$.state.eliminated'),'[]') AS eliminated,COALESCE(json_extract(r.payload,'$.ratingChanges'),'{}') AS changes FROM rooms r JOIN room_members m ON m.room_code=r.code WHERE m.account_name=? AND (${time}<? OR (${time}=? AND r.id<?)) ORDER BY created DESC,r.id DESC LIMIT ?`).all(name,before,before,beforeId,limit) as {id:number;code:string;summary:string;created:number;seats:string;eliminated:string;changes:string}[]
  }
  profileRecord(name:string){
    const rows=this.statement(`SELECT COALESCE(SUM(CASE WHEN ((json_extract(r.payload,'$.state.draw')=1 AND NOT EXISTS(SELECT 1 FROM json_each(r.payload,'$.state.eliminated') de WHERE de.value=seat.key)) OR json_array_length(r.payload,'$.state.eliminated')>=json_extract(r.summary,'$.maxPlayers')) THEN 1 ELSE 0 END),0) AS draws,COALESCE(SUM(CASE WHEN COALESCE(json_extract(r.payload,'$.state.draw'),0)=0 AND NOT EXISTS(SELECT 1 FROM json_each(r.payload,'$.state.eliminated') e WHERE e.value=seat.key) THEN 1 ELSE 0 END),0) AS wins,COUNT(*) AS played FROM rooms r JOIN room_members m ON m.room_code=r.code JOIN json_each(r.payload,'$.seats') seat ON seat.value=m.account_name WHERE m.account_name=? AND r.finished=1`).get(name) as {played:number;wins:number;draws:number}
    return {...rows,losses:rows.played-rows.wins-rows.draws}
  }
  activeRoomCodes(): string[] {return (this.statement('SELECT code FROM rooms WHERE finished=0').all() as {code:string}[]).map(row=>row.code)}
  activeAiCount():number{return Number((this.statement("SELECT COUNT(*) AS count FROM rooms WHERE finished=0 AND json_type(payload,'$.ai') IS NOT NULL").get() as {count:number}).count)}
  activeAiRooms(owner:string){return (this.statement("SELECT code,json_extract(payload,'$.ai.id') AS ai FROM rooms WHERE finished=0 AND owner=? AND json_type(payload,'$.ai') IS NOT NULL").all(owner) as {code:string;ai:string}[])}
  pendingAiCodes():string[]{return (this.statement("SELECT code FROM rooms WHERE finished=0 AND json_type(payload,'$.ai') IS NOT NULL AND COALESCE(json_extract(payload,'$.ai.retryAt'),0)<=? AND ((json_extract(payload,'$.state.movement')='live' AND json_type(payload,'$.locked.yellow') IS NULL) OR (json_extract(payload,'$.state.movement')='classic' AND json_extract(payload,'$.state.turn')='yellow')) ORDER BY id").all(Date.now()) as {code:string}[]).map(r=>r.code)}
  activeRooms(): number {return Number((this.statement("SELECT COUNT(*) AS count FROM rooms WHERE finished=0 AND json_type(payload,'$.ai') IS NULL").get() as {count: number}).count)}
  metadataValue(key:string):unknown {const row=this.statement('SELECT value FROM metadata WHERE key=?').get(key) as {value:string}|undefined;return row?JSON.parse(row.value):undefined}
  putMetadata(key:string,value:unknown):void {this.requireWriter();this.statement('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value WHERE value<>excluded.value').run(key,JSON.stringify(value))}
  private jailedNames():Set<string>{
    const bookings=this.metadataValue('meridianBookings') as Array<{user:string;ends:number|null}>|undefined
    return new Set((bookings??[]).filter(b=>b.ends===null||b.ends>Date.now()).map(b=>b.user))
  }
  leaderboard() {
    const rows = this.statement(`SELECT name, COALESCE(json_extract(payload,'$.wallet.loadout.icon'),'default') AS avatar,
      json_extract(payload,'$.wallet.loadout.frame') AS frame, COALESCE(json_extract(payload,'$.rating.value'),1200) AS rating,
      COALESCE(json_extract(payload,'$.rating.games'),0) AS games FROM accounts`).all() as Array<{name: string; avatar: string; frame: string | null; rating: number; games: number}>
    const jailed=this.jailedNames()
    const sorted = rows.map(row => ({...row, frame: row.frame ?? undefined, rating: Math.round(row.rating), jailed:jailed.has(row.name)}))
      .sort((a,b) => Number(a.jailed)-Number(b.jailed) || b.rating-a.rating || a.name.localeCompare(b.name))
    let rank = 1
    return sorted.map((row,i) => {if (i && (row.jailed!==sorted[i-1].jailed||row.rating !== sorted[i-1].rating)) rank=i+1; return {...row, rank}})
  }
  coinLeaderboard(prices?:ReadonlyMap<string,number>) {
    const rows=this.statement(`SELECT name,COALESCE(json_extract(payload,'$.wallet.loadout.icon'),'default') AS avatar,
      json_extract(payload,'$.wallet.loadout.frame') AS frame,
      COALESCE(json_extract(payload,'$.wallet.coins'),0) AS coins,
      CASE WHEN ? THEN json_extract(payload,'$.stocks.positions') END AS positions FROM accounts`).all(prices?1:0) as
      Array<{name:string;avatar:string;frame:string|null;coins:number;positions:string|null}>
    const jailed=this.jailedNames()
    const sorted=rows.map(({name,avatar,frame,coins,positions})=>{
      let value=toStockUnits(coins)
      if(prices&&positions){
        for(const [symbol,holding] of Object.entries(JSON.parse(positions) as Record<string,StockHolding>)){
          value+=toStockUnits(prices.get(symbol)??0)*holding.shares
        }
      }
      return {name,avatar,frame:frame??undefined,value,jailed:jailed.has(name)}
    }).sort((a,b)=>Number(a.jailed)-Number(b.jailed)||b.value-a.value||a.name.localeCompare(b.name))
    let rank=1
    return sorted.map((row,i)=>{
      if(i&&(row.jailed!==sorted[i-1].jailed||row.value!==sorted[i-1].value))rank=i+1
      return {...row,value:fromStockUnits(row.value),rank}
    })
  }
  listingRows(): Row[] {return this.statement('SELECT payload FROM listings ORDER BY ordinal').all() as Row[]}
  writeListing(id: string, json: string): void {this.requireWriter(); this.statement('INSERT INTO listings(id,payload) VALUES(?,?) ON CONFLICT(id) DO UPDATE SET payload=excluded.payload,revision=listings.revision+1').run(id, json)}
  deleteListing(id: string): void {this.requireWriter(); this.statement('DELETE FROM listings WHERE id=?').run(id)}
  private requireWriter(): void {if (!this.inTransaction) throw new Error('Storage changes require a transaction')}
  private snapshotRows(): LegacyDatabase {
    const metadata = Object.fromEntries((this.statement('SELECT key,value FROM metadata ORDER BY rowid').all() as Array<{key: string; value: string}>).map(row => [row.key, JSON.parse(row.value)]))
    return {...metadata, users: (this.statement('SELECT payload FROM accounts ORDER BY id').all() as Row[]).map(row => JSON.parse(row.payload)),
      logins: Object.fromEntries((this.statement('SELECT token_hash,payload FROM sessions ORDER BY rowid').all() as Array<Row & {token_hash: string}>).map(row => [row.token_hash, JSON.parse(row.payload)])),
      rooms: (this.statement('SELECT payload FROM rooms ORDER BY id').all() as Row[]).map(row => JSON.parse(row.payload)),
      listings: this.listingRows().map(row => JSON.parse(row.payload))}
  }
  snapshot(): LegacyDatabase {
    this.db.exec('BEGIN')
    try {const result = this.snapshotRows(); this.db.exec('COMMIT'); return result}
    catch (error) {this.db.exec('ROLLBACK'); throw error}
  }
  check() {
    const integrity = this.db.prepare('PRAGMA integrity_check').all() as Array<{integrity_check: string}>
    if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' || this.db.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Chess storage integrity check failed')
    return {schema: STORAGE_SCHEMA, accounts: this.count('accounts'), sessions: this.count('sessions'), rooms: this.count('rooms'), listings: this.count('listings')}
  }
  ready(): void {this.statement('SELECT code FROM rooms LIMIT 1').get()}
  private count(table: 'accounts' | 'sessions' | 'rooms' | 'listings'): number {return Number((this.statement(`SELECT COUNT(*) AS count FROM ${table}`).get() as {count: number}).count)}
  async backup(destination: string): Promise<void> {
    if (existsSync(destination)) throw new Error('Backup destination already exists')
    mkdirSync(dirname(resolve(destination)), {recursive: true, mode: 0o700})
    writeFileSync(destination, '', {flag: 'wx', mode: 0o600})
    try {
      await sqliteBackup(this.db, destination)
      const copy = new DatabaseSync(destination, {readOnly: true})
      try {
        const integrity = copy.prepare('PRAGMA integrity_check').all() as Array<{integrity_check: string}>
        if (integrity.length !== 1 || integrity[0].integrity_check !== 'ok' || copy.prepare('PRAGMA foreign_key_check').all().length) throw new Error('Backup integrity check failed')
      } finally {copy.close()}
      chmodSync(destination, 0o600)
      // Windows requires a writable file handle to flush the backup.
      const fd = openSync(destination, 'r+'); try {fsyncSync(fd)} finally {closeSync(fd)}
      syncDirectory(dirname(resolve(destination)))
    } catch (error) {unlinkSync(destination); throw error}
  }
  close(): void {this.db.close()}
}
