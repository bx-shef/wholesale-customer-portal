import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { DealRowsMismatchError } from '../server/services/b24Orders'
import { reconcileDeal, syncDealRowsBatch, type DealSyncApi } from '../server/utils/dealRowSync'
import { sameDealRows, type SyncedDealRow } from '../shared/dealRowsFromOnec'

const desired: SyncedDealRow[] = [{ PRODUCT_ID: 0, PRODUCT_NAME: 'Товар', PRICE: 12, PRICE_EXCLUSIVE: 10, PRICE_NETTO: 10, QUANTITY: 2, MEASURE_NAME: 'шт', TAX_RATE: 20, TAX_INCLUDED: 'N', SORT: 10 }]

describe('синхронизация по свежим данным', () => {
  it('не пишет устаревшие данные при ошибке 1С и повторяет заявку в следующем круге', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN')`)
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [],
      syncDealRows: async () => { writes++; return 'changed' },
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    const lookup = () => ({ name: 'Товар', sku: '', unit: 'шт' })
    try {
      const fail = await syncDealRowsBatch(db, api, async () => { throw new Error('1C unavailable') }, lookup)
      expect(fail).toMatchObject({ checked: 1, failed: 1 })
      expect(writes).toBe(0)
      const good = await syncDealRowsBatch(db, api, async () => [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }], lookup)
      expect(good).toMatchObject({ checked: 1, changed: 1 })
      expect(writes).toBe(1)
    }
    finally { log.mockRestore(); db.close() }
  })
})
describe('ошибка подтверждения суммы', () => {
  it('останавливает повторную запись только для проблемной заявки', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN')`)
    let attempts = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [],
      syncDealRows: async () => { attempts++; throw new DealRowsMismatchError('mismatch') },
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    const read = async () => [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }]
    const lookup = () => ({ name: 'Товар', sku: '', unit: 'шт' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect((await syncDealRowsBatch(db, api, read, lookup)).failed).toBe(1)
      expect((await syncDealRowsBatch(db, api, read, lookup)).failed).toBe(1)
      expect(attempts).toBe(1)
      expect(db.prepare("SELECT value FROM app_state WHERE key='deal-rows-sync-blocked:30'").get()).toBeTruthy()
    }
    finally { log.mockRestore(); db.close() }
  })
})
describe('очередь синхронизации сделки', () => {
  it('после потери ответа на комментарий не пишет товар и комментарий повторно', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    let current: SyncedDealRow[] = [{ ...desired[0]!, QUANTITY: 1 }]
    let writes = 0
    const comments: string[] = []
    let lost = true
    const api: DealSyncApi = {
      dealRowsForSync: async () => current,
      syncDealRows: async (_id, _request, rows) => { if (sameDealRows(rows, current)) return 'same'; current = rows; writes++; return 'changed' },
      hasDealSyncComment: async (_id, marker) => comments.some(text => text.includes(marker)),
      commentDealSync: async (_id, _request, _expected, text) => { comments.push(text); if (lost) { lost = false; throw new Error('lost') } },
    }
    const order = { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }
    await expect(reconcileDeal(db, api, order, desired)).rejects.toThrow('lost')
    expect(await reconcileDeal(db, api, order, desired)).toBe('same')
    expect(comments).toHaveLength(1)
    // Повтор подтверждает сохранённые строки без новой записи.
    expect(writes).toBe(1)
    db.close()
  })
})

describe('доставка подтверждённого комментария', () => {
  it('отправляет комментарий даже при недоступной 1С и не записывает товары повторно', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN')`)
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync:30', JSON.stringify({ marker: 'marker', text: 'синхронизировано marker', rows: desired, confirmed: true }), 'now')
    const comments: string[] = []
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      syncDealRows: async () => { writes++; return 'changed' },
      hasDealSyncComment: async () => false,
      commentDealSync: async (_id, _request, _expected, text) => { comments.push(text) },
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const result = await syncDealRowsBatch(db, api, async () => { throw new Error('1C unavailable') }, () => undefined)
      expect(result.failed).toBe(1)
      expect(comments).toEqual(['синхронизировано marker'])
      expect(writes).toBe(0)
      expect(db.prepare("SELECT value FROM app_state WHERE key='deal-rows-sync:30'").get()).toBeUndefined()
    }
    finally { log.mockRestore(); db.close() }
  })
})
