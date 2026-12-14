import assert from 'node:assert/strict'
import test from 'node:test'
import { createStore } from '../src/store.mjs'

test('credentials are sealed, restorable and fail closed if the key disappears', async () => {
  let key = null, record
  const keys = async () => ({
    getPassword: async () => key,
    setPassword: async value => { key = value },
  })
  const credentials = {
    readRecord: async () => record,
    async modifyRecord(id, edit) { record = (await edit(record)) ?? record },
  }
  const open = () => createStore(credentials, 'unit-test', keys)
  const store = open()
  assert.equal(await store.read(), undefined)
  const login = { hostId: 'test', accessToken: 'test-sealed-credential' }
  await store.lock(() => store.write(login))
  assert.ok(!JSON.stringify(record).includes(login.accessToken))
  assert.deepEqual(await open().read(), login)
  const previousModel = { provider: 'original', model: 'private-model', reasoningEffort: 'high' }
  await store.lock(() => store.write({ ...login, previousModel }))
  await assert.rejects(store.lock(async () => {
    await store.write({ hostId: 'test', needsSignIn: true })
    throw new Error('grant expired')
  }), /expired/)
  assert.deepEqual(await open().read(), { hostId: 'test', needsSignIn: true, previousModel })
  assert.ok(!JSON.stringify(record).includes(previousModel.model))
  key = null
  await assert.rejects(open().read())
  assert.equal(key, null)
})
