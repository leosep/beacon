import test from 'node:test'
import assert from 'node:assert/strict'
import { AuthService, authDefaults, generateSetupCode } from '../src/auth.js'

function service() {
  const clock = { now: 1_000_000 }
  const store = { data: authDefaults(), scheduleSave: async () => {}, flush: async () => {} }
  return { clock, store, auth: new AuthService({ store, setupCode: 'ABCDE-23456', now: () => clock.now }) }
}
const password = 'a long enough password'

test('the device is claimed once, with the setup code', async () => {
  const { auth, store } = service()
  await assert.rejects(auth.setup({ code: 'WRONG-WRONG', password }), { code: 'invalid_setup_code' })
  await assert.rejects(auth.setup({ code: 'ABCDE-23456', password: 'short' }), { code: 'weak_password' })
  await assert.rejects(auth.setup({ code: 'ABCDE-23456', password: 'aaaaaaaaaaaaaa' }), { code: 'weak_password' })
  const { token } = await auth.setup({ code: 'abcde 23456', password })
  assert.equal(auth.verifyToken(token), true)
  await assert.rejects(auth.setup({ code: 'ABCDE-23456', password }), { code: 'password_already_set' })
  const saved = JSON.stringify(store.data)
  assert.ok(!saved.includes(token) && !saved.includes(password), 'secrets are stored hashed')
})

test('guessing is limited per client, even in parallel', async () => {
  const { auth, clock } = service()
  await auth.setup({ code: 'ABCDE-23456', password })
  const results = []
  for (let round = 0; round < 3; round += 1) {
    results.push(...await Promise.allSettled(Array.from({ length: 5 }, () => auth.login({ password: 'nope' }, '10.0.0.9'))))
  }
  assert.equal(results.filter((result) => result.reason.code === 'invalid_password').length, 10)
  await assert.rejects(auth.login({ password }, '10.0.0.9'), { code: 'too_many_attempts' })
  assert.ok((await auth.login({ password }, '10.0.0.10')).token)
  clock.now += 16 * 60_000
  assert.ok((await auth.login({ password }, '10.0.0.9')).token)
})

test('sessions expire, can be ended and end when the password changes', async () => {
  const { auth, clock } = service()
  const { token } = await auth.setup({ code: 'ABCDE-23456', password })
  const other = (await auth.login({ password })).token
  assert.equal(auth.verifyToken('constructor'), false)
  auth.logout(other)
  assert.equal(auth.verifyToken(other), false)
  await assert.rejects(auth.changePassword({ currentPassword: 'bad', newPassword: 'another password' }), { code: 'invalid_password' })
  const next = (await auth.changePassword({ currentPassword: password, newPassword: 'another password' })).token
  assert.equal(auth.verifyToken(token), false)
  assert.equal(auth.verifyToken(next), true)
  clock.now += 8 * 24 * 60 * 60_000
  assert.equal(auth.verifyToken(next), false)
})

test('download tickets work once, for one resource, for a minute', () => {
  const { auth, clock } = service()
  const ticket = auth.issueTicket('backup:a')
  assert.equal(auth.redeemTicket(ticket, 'backup:b'), false)
  assert.equal(auth.redeemTicket(ticket, 'backup:a'), true)
  assert.equal(auth.redeemTicket(ticket, 'backup:a'), false)
  const late = auth.issueTicket('backup:a')
  clock.now += 61_000
  assert.equal(auth.redeemTicket(late, 'backup:a'), false)
})

test('generated setup codes are unambiguous and unique', () => {
  const codes = new Set(Array.from({ length: 200 }, generateSetupCode))
  assert.equal(codes.size, 200)
  for (const code of codes) assert.match(code, /^[A-HJKMNP-Z2-9]{5}-[A-HJKMNP-Z2-9]{5}$/)
})
