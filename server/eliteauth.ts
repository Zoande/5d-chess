import {createAuth, createUnitOfWorkAuthStore, type AccountRecord, type AuthCrypto, type AuthWriter, type SessionRecord} from '@elitedevs-org/auth'
import {createNodeCrypto} from '@elitedevs-org/auth/node'
import {ensureAccount, type Account} from './accounts.ts'
import type {Login} from './model.ts'
import {tokenHash} from './security.ts'
import type {ChessStore, UnitOfWork} from './storage.ts'

export const reservedUsername = (name: string) =>
  /^Inmate (?:0[1-9]|[1-4][0-9]|50)$/i.test(name) || name.toLowerCase().startsWith('@economy:') || /[\u0000-\u001f\u007f]/.test(name)

const lifetime = 30 * 86400_000
const nodeCrypto = createNodeCrypto()
const chessCrypto: AuthCrypto = {
  ...nodeCrypto,
  // Keep the opaque hex cookie and its existing SHA-256 lookup key.
  sessionToken: () => Buffer.from(nodeCrypto.sessionToken(), 'base64url').toString('hex'),
  hashSessionToken: token => token && token.length <= 4096 ? tokenHash(token) : null,
}

function accountRecord(account: Account | undefined): AccountRecord | null {
  if (!account) return null
  return {
    id: account.name,
    username: account.name,
    usernameKey: account.name.toLowerCase(),
    credential: account.credential ?? {scheme:'legacy-scrypt-text-salt-hex', salt:account.salt ?? '', digest:account.hash ?? ''},
    authVersion: account.authVersion ?? 1,
    disabled: account.disabled ?? false,
  }
}

function sessionRecord(hash: string, login: Login): SessionRecord {
  return {
    id: login.id ?? tokenHash('chess-legacy-session:' + hash),
    accountId: login.user,
    tokenHash: hash,
    createdAt: login.createdAt ?? Math.max(0, login.expires - lifetime),
    expiresAt: login.expires,
    absoluteExpiresAt: login.absoluteExpiresAt ?? login.expires,
    accountVersion: login.accountVersion ?? 1,
  }
}

function sessionSnapshot(hash: string, login: Login | undefined, get: (name: string) => AccountRecord | null) {
  const account = login && get(login.user)
  if (!login || !account) return null
  const {id, username, authVersion, disabled} = account
  return {account:{id, username, authVersion, disabled}, session:sessionRecord(hash, login)}
}

function writer(store: ChessStore, unit: UnitOfWork): AuthWriter {
  const findAccountById = (name: string) => accountRecord(unit.users.get(name))
  return {
    findAccountById,
    findSession: hash => sessionSnapshot(hash, unit.session(hash), findAccountById),
    insertAccount(account) {
      if (unit.findAccount(account.usernameKey)) return false
      unit.users.add(account.id, ensureAccount({
        name:account.username,
        credential:account.credential,
        authVersion:account.authVersion,
        disabled:account.disabled,
      }))
      return true
    },
    updateAccount(account) {
      const current = unit.users.get(account.id)
      if (!current) throw new Error('Account disappeared inside chess transaction')
      current.authVersion = account.authVersion
      current.disabled = account.disabled
      // Only retire the old verifier when the credential actually changes.
      if (account.credential.scheme === 'scrypt-v1') {
        current.credential = account.credential
        delete current.salt
        delete current.hash
      }
    },
    insertSession(session) {
      const {id, accountId, createdAt, expiresAt, absoluteExpiresAt, accountVersion} = session
      store.insertAuthSession(session.tokenHash, {id,user:accountId,createdAt,expires:expiresAt,absoluteExpiresAt,accountVersion})
    },
    updateSessionExpiry(hash, expires) {
      const login = unit.session(hash)
      if (!login) throw new Error('Session disappeared inside chess transaction')
      unit.putSession(hash, {...login, expires})
    },
    deleteSession: hash => unit.deleteSession(hash),
    listSessions: (name, version, at) => store.accountSessions(name, at)
      .map(({hash, login}) => sessionRecord(hash, login))
      .filter(session => session.accountVersion === version && session.absoluteExpiresAt > at)
      .map(({id, createdAt, expiresAt, absoluteExpiresAt}) => ({id,createdAt,expiresAt,absoluteExpiresAt})),
    deleteSessionById(name, id) {
      const match = store.accountSessions(name, -1).find(({hash, login}) => sessionRecord(hash, login).id === id)
      if (match) unit.deleteSession(match.hash)
      return !!match
    },
    deleteAccountSessions: name => store.deleteAccountSessions(name),
    cleanupSessions: before => store.cleanupAuthSessions(before),
  }
}

export function createChessAuth(store: ChessStore, beforeWrite: () => void = () => {}, crypto = chessCrypto) {
  const findAccountById = (name: string) => {
    const json = store.accountJson(name)
    return accountRecord(json ? JSON.parse(json) as Account : undefined)
  }
  return createAuth({
    store: createUnitOfWorkAuthStore({
      findAccount: key => {
        const name = store.accountName(key)
        return name ? findAccountById(name) : null
      },
      findAccountById,
      findSession: hash => sessionSnapshot(hash, store.session(hash), findAccountById),
      write: work => store.transaction(unit => {
        beforeWrite()
        return work(writer(store, unit))
      }),
    }),
    crypto,
    createAccountId: ({username}) => username,
    options: {
      username: {minLength:1, maxLength:32, normalize:name=>name.toLowerCase(), validate:name=>!reservedUsername(name)},
      password: {minLength:1, maxLength:256, numberOrSymbol:false},
      session: {mode:'fixed', initialLifetimeMs:lifetime, absoluteLifetimeMs:lifetime},
    },
  })
}
