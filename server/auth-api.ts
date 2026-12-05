import {RegistrationError} from '@elitedevs-org/auth'
import {PasswordWorkLimitError} from '@elitedevs-org/auth/node'
import type {IncomingMessage} from 'node:http'
import type {ChessStore, UnitOfWork} from './storage.ts'
import type {Reply} from './model.ts'
import {profile} from './accounts.ts'
import {createChessAuth, reservedUsername} from './eliteauth.ts'
import {string, passwordValue, fail} from './http.ts'
import {user, sessionToken, sessionCookie, clearSessionCookie, type LoginLimiter} from './security.ts'

export function currentUser(unit: UnitOfWork, req: IncomingMessage): Reply {
  const name = user(unit, req)
  return {status:200, value:{user:name ?? null, profile:name ? profile(unit.users.get(name)!) : null}}
}

export async function authApi(store: ChessStore, req: IncomingMessage, path: string, data: Record<string, unknown>, limiter: LoginLimiter, beforeWrite: () => void): Promise<Reply> {
  const auth = createChessAuth(store, beforeWrite)
  try {
    if (path === '/api/logout') {
      const token = sessionToken(req)
      if (token) await auth.logout(token)
      return {status:200, value:{ok:true}, headers:{'set-cookie':clearSessionCookie}}
    }
    const username = string(data.username, 'username', 32), password = passwordValue(data.password)!
    if (path === '/api/signup') {
      if (reservedUsername(username)) fail(400, 'Invalid username')
      if (password !== data.confirm) fail(400, 'Passwords do not match')
      if (store.accountName(username)) fail(409, 'Username already taken')
      const result = await auth.register({username, password})
      return {status:201, value:{user:result.account.username}, headers:{'set-cookie':sessionCookie(req, result.token)}}
    }

    const key = limiter.check(req, username)
    const existed = !!store.accountName(username)
    const result = await auth.login({username, password})
    if (!result) {
      limiter.failed(key)
      if (!existed) fail(404, 'Account not found')
      fail(401, 'Incorrect password')
    }
    limiter.succeeded(key)
    return {status:200, value:{user:result.account.username}, headers:{'set-cookie':sessionCookie(req, result.token)}}
  } catch (error) {
    if (error instanceof PasswordWorkLimitError) fail(503, 'Authentication is busy. Try again later.')
    if (error instanceof RegistrationError && error.code === 'username_taken') fail(409, 'Username already taken')
    throw error
  }
}
