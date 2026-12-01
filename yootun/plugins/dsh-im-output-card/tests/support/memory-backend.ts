/**
 * In-memory {@link StorageBackend} test double for the im-kit suites. Mirrors the
 * official helper (`packages/storage/storage-domain/tests/helpers/memory-backend.ts`)
 * minus the parameter-property syntax it uses, which Node's strip-only TS loader
 * refuses to load from a node --test run. Fidelity kept to what domain opens need:
 * whole-unit snapshots, per-record upsert/delete, global slot, double-open
 * rejection, idempotent close.
 * @module
 */
import { StorageError } from '@deepseek-ai/dsh-storage'
import type { KvFacet, KvUnit, KvUnitDescriptor, StorageBackend } from '@deepseek-ai/dsh-storage'

/** One unit's medium: tables of records plus the global slot (`null` = never written). */
interface MemoryMedium {
  tables: Map<string, Map<string, unknown>>
  global: unknown
}

/**
 * In-memory storage backend with a `kv` facet. Each instance owns a fresh
 * medium; units survive across `close()`/reopen of the backend through the
 * instance's media map.
 */
export class MemoryStorageBackend implements StorageBackend {
  readonly kv: KvFacet
  private readonly media = new Map<string, MemoryMedium>()
  private readonly openUnits = new Set<string>()
  private closed = false

  constructor() {
    const media = this.media
    const openUnits = this.openUnits
    const assertOpen = (): void => {
      if (this.closed) throw new StorageError('closed', 'memory backend is closed')
    }
    this.kv = {
      open: async (descriptor: KvUnitDescriptor): Promise<KvUnit> => {
        assertOpen()
        if (openUnits.has(descriptor.name)) {
          throw new Error(`memory unit '${descriptor.name}' is already open (double-open is a caller bug)`)
        }
        let medium = media.get(descriptor.name)
        if (medium === undefined) {
          medium = { tables: new Map(), global: null }
          media.set(descriptor.name, medium)
        }
        openUnits.add(descriptor.name)
        const unit = {
          async loadAll(): Promise<{ tables: Record<string, Record<string, unknown>>; global: unknown }> {
            assertOpen()
            const tables: Record<string, Record<string, unknown>> = {}
            for (const table of descriptor.tables) {
              tables[table] = Object.fromEntries(medium.tables.get(table) ?? [])
            }
            return { tables, global: medium.global }
          },
          async putRecord(table: string, key: string, value: unknown): Promise<void> {
            assertOpen()
            let records = medium.tables.get(table)
            if (records === undefined) {
              records = new Map()
              medium.tables.set(table, records)
            }
            records.set(key, value)
          },
          async deleteRecord(table: string, key: string): Promise<void> {
            await unit.deleteRecords(table, [key])
          },
          async deleteRecords(table: string, keys: readonly string[]): Promise<void> {
            assertOpen()
            const records = medium.tables.get(table)
            if (records === undefined) return
            for (const key of keys) records.delete(key)
          },
          async setGlobal(value: unknown): Promise<void> {
            assertOpen()
            medium.global = value
          },
          async close(): Promise<void> {
            openUnits.delete(descriptor.name)
          },
        }
        return unit
      },
    }
  }

  async close(): Promise<void> {
    this.closed = true
    this.openUnits.clear()
  }
}
