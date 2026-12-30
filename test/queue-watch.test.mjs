import { test } from 'node:test'
import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import { setTimeout as wait } from 'node:timers/promises'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { watchQueue, REQUESTS } from '../lib/queue.js'

for (const mode of ['sync', 'async']) test('queue fallback on ' + mode + ' watch error and teardown', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'taskboard-watch-'))
  const previous = process.env.DSH_HOME
  process.env.DSH_HOME = root
  t.after(() => {
    if (previous === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = previous
    fs.rmSync(root, { recursive: true, force: true })
  })
  const watcher = new EventEmitter()
  let closes = 0, removed = 0, notify
  watcher.close = () => { closes++ }
  t.mock.method(fs, 'watch', () => {
    if (mode === 'sync') throw Error('watch unavailable')
    return watcher
  })
  t.mock.method(fs, 'watchFile', (file, opts, handler) => {
    assert.equal(file, REQUESTS())
    assert.equal(opts.persistent, false)
    notify = handler
  })
  t.mock.method(fs, 'unwatchFile', (file, handler) => {
    assert.equal(file, REQUESTS())
    assert.equal(handler, notify)
    removed++
  })
  const ids = []
  const dispose = watchQueue(rows => ids.push(...rows.map(row => row.id)))
  if (mode === 'async') watcher.emit('error', Error('EMFILE'))
  await wait(75)
  fs.writeFileSync(REQUESTS(), JSON.stringify({ id: 'sample', action: 'unknown' }) + '\n')
  notify()
  await wait(120)
  assert.deepEqual(ids, ['sample'])
  notify()
  dispose()
  dispose()
  await wait(100)
  assert.deepEqual(ids, ['sample'])
  assert.equal(removed, 1)
  assert.equal(closes, Number(mode === 'async'))
})
