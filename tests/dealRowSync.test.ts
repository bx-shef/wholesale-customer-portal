import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { DealRowsMismatchError } from '../server/services/b24Orders'
import { OnecCashReceiptError } from '../server/services/onec'
import { reconcileDeal, syncDealRowsBatch, type DealSyncApi } from '../server/utils/dealRowSync'
import { sameDealRows, type SyncedDealRow } from '../shared/dealRowsFromOnec'

const desired: SyncedDealRow[] = [{ PRODUCT_ID: 0, PRODUCT_NAME: 'Товар', PRICE: 12, PRICE_EXCLUSIVE: 10, PRICE_NETTO: 10, QUANTITY: 2, MEASURE_NAME: 'шт', TAX_RATE: 20, TAX_INCLUDED: 'N', SORT: 10 }]

describe('синхронизация по свежим данным', () => {
  it('не пишет устаревшие данные при ошибке 1С и повторяет заявку в следующем круге', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new')`)
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [],
      dealAmountForSync: async () => 0,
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
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new')`)
    let attempts = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [],
      dealAmountForSync: async () => 0,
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
describe('восстановление после неподтверждённой записи', () => {
  it('снимает карантин только после повторного подтверждения строк и суммы', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new')`)
    const save = db.prepare('INSERT INTO app_state VALUES (?, ?, ?)')
    save.run('deal-rows-sync:30', JSON.stringify({ marker: 'old', text: 'old', rows: desired }), 'now')
    save.run('deal-rows-sync-blocked:30', 'mismatch', 'now')
    let amount = 23
    let reads = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => amount,
      syncDealRows: async () => 'same',
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    const read = async () => { reads++; return [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }] }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const run = () => syncDealRowsBatch(db, api, read, () => ({ name: 'Товар', sku: '', unit: 'шт' }))
      expect((await run()).failed).toBe(1)
      expect(reads).toBe(0)
      amount = 24
      expect((await run()).failed).toBe(0)
      expect(reads).toBe(1)
      expect(db.prepare("SELECT value FROM app_state WHERE key='deal-rows-sync-blocked:30'").get()).toBeUndefined()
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
      dealAmountForSync: async () => current.reduce((sum, row) => sum + row.PRICE * row.QUANTITY, 0),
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

describe('расхождение только суммы сделки', () => {
  it('создаёт комментарий при пересчёте без изменения строк', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    const comments: string[] = []
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => 10,
      syncDealRows: async () => 'changed',
      hasDealSyncComment: async () => false,
      commentDealSync: async (_id, _request, _expected, text) => { comments.push(text) },
    }
    const result = await reconcileDeal(db, api, { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }, desired)
    expect(result).toBe('changed')
    expect(comments[0]).toContain('Сумма сделки: 10.00 → 24.00')
    db.close()
  })
})

describe('новые данные 1С после потерянного ответа', () => {
  it('не записывает прежний состав повторно перед свежим', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    const oldRows = [{ ...desired[0]!, QUANTITY: 1 }]
    let current = oldRows
    const writes: SyncedDealRow[][] = []
    const api: DealSyncApi = {
      dealRowsForSync: async () => current,
      dealAmountForSync: async () => 0,
      syncDealRows: async (_id, _request, next) => { writes.push(next); current = next; return 'changed' },
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync:30', JSON.stringify({ marker: 'old', text: 'old', rows: oldRows }), 'now')
    await reconcileDeal(db, api, { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }, desired)
    expect(writes).toEqual([desired])
    db.close()
  })
})

describe('доставка подтверждённого комментария', () => {
  it('отправляет комментарий даже при недоступной 1С и не записывает товары повторно', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new')`)
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync:30', JSON.stringify({ marker: 'marker', text: 'синхронизировано marker', rows: desired, confirmed: true }), 'now')
    const comments: string[] = []
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => 24,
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

describe('подтверждённая кассовая выдача', () => {
  it('показывает позиции и допускает только статус доставки у своей сделки', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT);
      INSERT INTO order_request VALUES (29, 68000, 'request', 'guid', 'client', 1, 'BYN', 'cancelled')`)
    const cash = [{ itemGuid: 'item', qty: 1, price: 10, total: 12, cancelled: false, soldByCashReceipt: true }]
    let own = true
    let writes = 0
    let stored = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => own ? [] : null,
      dealAmountForSync: async () => 0,
      syncDealRows: async () => { writes++; return 'changed' },
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    const read = async () => { throw new OnecCashReceiptError(cash) }
    const lookup = () => undefined
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const run = () => syncDealRowsBatch(db, api, read, lookup, () => { stored++ })
      expect((await run()).statusEligible).toEqual([])
      db.exec("UPDATE order_request SET status = 'delivered'")
      expect((await run()).statusEligible).toEqual([29])
      own = false
      expect((await run()).statusEligible).toEqual([])
      expect(stored).toBe(2)
      expect(writes).toBe(0)
    }
    finally { log.mockRestore(); db.close() }
  })
})
