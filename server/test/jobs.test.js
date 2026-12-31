import test from 'node:test'
import assert from 'node:assert/strict'
import { JobService } from '../src/jobs.js'

const service = (jobs = [], options = {}) => new JobService({ store: { data: { jobs }, scheduleSave: async () => {} }, ...options })

test('jobs run with limited concurrency and report results', async () => {
  const jobs = service()
  let active = 0
  let peak = 0
  jobs.register('work', async (job, ctx) => {
    active += 1
    peak = Math.max(peak, active)
    ctx.progress({ progress: 50 })
    await new Promise((resolve) => setTimeout(resolve, 10))
    active -= 1
    if (job.meta.fail) throw new Error('nope')
    return { message: 'done' }
  })
  jobs.init()
  const created = Array.from({ length: 6 }, (_, index) => jobs.create({ type: 'work', title: 'w', meta: { fail: index === 5 } }))
  await jobs.waitForIdle()
  assert.equal(peak, 2)
  assert.deepEqual(created.map((job) => jobs.require(job.id).status), [...Array(5).fill('completed'), 'failed'])
  assert.equal(jobs.require(created[5].id).error, 'nope')
})

test('running jobs can be cancelled', async () => {
  const jobs = service()
  jobs.register('slow', (job, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(Object.assign(new Error('stop'), { name: 'AbortError' })))
  }))
  jobs.init()
  const job = jobs.create({ type: 'slow', title: 's' })
  await new Promise((resolve) => setTimeout(resolve, 10))
  jobs.cancel(job.id)
  await jobs.waitForIdle()
  assert.equal(jobs.require(job.id).status, 'cancelled')
})

test('after a restart only safe jobs resume, and not forever', async () => {
  const stored = (id, type, extra = {}) => ({ id, type, title: id, status: 'running', meta: {}, createdAt: new Date().toISOString(), ...extra })
  const jobs = service([stored('a', 'safe'), stored('b', 'unsafe'), stored('c', 'safe', { resumes: 3 })])
  jobs.register('safe', async () => ({}), { resumable: true })
  jobs.register('unsafe', async () => ({}))
  jobs.init()
  await jobs.waitForIdle()
  assert.deepEqual(['a', 'b', 'c'].map((id) => jobs.require(id).status), ['completed', 'failed', 'failed'])
})
