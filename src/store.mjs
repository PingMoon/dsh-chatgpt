import { AsyncLocalStorage } from 'node:async_hooks'
import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto'
import { credentialKey } from '@deepseek-ai/dsh-credentials'

// The DSH record holds ciphertext only. One keychain item per local profile.
export async function macKeychain(account) {
  if (process.platform !== 'darwin') throw new Error('需要 macOS 钥匙串。')
  const { AsyncEntry } = await import('@napi-rs/keyring')
  return new AsyncEntry('dev.liu.dsh-chatgpt', account)
}

export function createStore(credentials, dir, keychain = macKeychain) {
  const scope = createHash('sha256').update(dir).digest('hex').slice(0, 32)
  const key = credentialKey('liu-chatgpt', 'profile-' + scope)
  const aad = Buffer.from(key)
  const tx = new AsyncLocalStorage()
  let secret

  async function encryptionKey(create) {
    if (secret) return secret
    const entry = await keychain(scope)
    let encoded = await entry.getPassword()
    if (encoded === null && create) {
      encoded = randomBytes(32).toString('base64')
      await entry.setPassword(encoded)
    }
    if (!encoded || Buffer.from(encoded, 'base64').length !== 32) throw new Error('无法取得 ChatGPT 钥匙串密钥。')
    secret = Buffer.from(encoded, 'base64')
    return secret
  }

  async function decrypt(record) {
    if (!record) return undefined
    if (record.kind !== 'grant' || record.payload?.v !== 1) throw new Error('不兼容的凭据版本。')
    const data = Buffer.from(record.payload.sealed, 'base64')
    const decipher = createDecipheriv('aes-256-gcm', await encryptionKey(false), data.subarray(0, 12))
    decipher.setAAD(aad)
    decipher.setAuthTag(data.subarray(12, 28))
    return JSON.parse(Buffer.concat([decipher.update(data.subarray(28)), decipher.final()]).toString())
  }

  async function encrypt(record, create) {
    const iv = randomBytes(12)
    const cipher = createCipheriv('aes-256-gcm', await encryptionKey(create), iv)
    cipher.setAAD(aad)
    const body = Buffer.concat([cipher.update(JSON.stringify(record)), cipher.final()])
    const sealed = Buffer.concat([iv, cipher.getAuthTag(), body]).toString('base64')
    return { kind: 'grant', payload: { v: 1, sealed } }
  }

  return {
    async read() {
      const current = tx.getStore()
      return current ? current.value : decrypt(await credentials.readRecord(key))
    },
    async write(record) {
      const current = tx.getStore()
      if (!current) throw new Error('需要凭据事务。')
      // A model preference belongs to the DSH profile, not to a ChatGPT grant.
      const previousModel = current.value?.previousModel
      current.value = previousModel ? { previousModel, ...record } : record
      current.dirty = true
    },
    async lock(fn) {
      let result, failure
      await credentials.modifyRecord(key, async previous => {
        const current = { value: await decrypt(previous) }
        // Some terminal grant failures must durably invalidate the old authorization.
        try { result = await tx.run(current, fn) } catch (error) { failure = error }
        if (current.dirty) return encrypt(current.value, !previous)
      })
      if (failure) throw failure
      return result
    },
    dispose() { secret?.fill(0); secret = undefined },
  }
}
