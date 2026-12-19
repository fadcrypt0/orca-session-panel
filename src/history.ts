import { createHash } from 'node:crypto'
import type { OrcaWorkerApi } from 'orca/worker'
import { readHistory, type History } from './limits'

// Stable keys across project moves. Never store file paths, chat titles or prompts.
const storageKey = (chat: string) => 'usage-' + createHash('sha256').update(chat).digest('hex')
type Store = Pick<OrcaWorkerApi['storage'], 'get' | 'set'>

export class UsageHistory {
  readonly byChat = new Map<string, History>()
  private saved = new Map<string, string>()

  async load(store: Store, keys: string[]): Promise<boolean> {
    let ok = true
    for (const key of keys) {
      if (this.byChat.has(key)) continue
      try {
        const history = readHistory(await store.get(storageKey(key)))
        this.byChat.set(key, history)
        this.saved.set(key, JSON.stringify(history))
      } catch {
        // Retrying next tick is safe. Never replace unread data with an empty record.
        ok = false
        break
      }
    }
    return ok
  }

  async save(store: Store): Promise<boolean> {
    for (const [key, history] of this.byChat) {
      const encoded = JSON.stringify(history)
      if (encoded === this.saved.get(key)) continue
      try {
        await store.set(storageKey(key), history)
        this.saved.set(key, encoded)
      } catch {
        return false
      }
    }
    return true
  }
}
