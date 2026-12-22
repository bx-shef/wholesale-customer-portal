import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it, vi } from 'vitest'
import { createB24Orders, DEAL_ORIGINATOR, DealRowsMismatchError } from '../server/services/b24Orders'
import { OnecCashReceiptError, OnecDeletedOrderError } from '../server/services/onec'
import { deliverConfirmedComment, deliverPendingDealCommentsBatch, reconcileDeal, syncDealRowsBatch, type DealSyncApi } from '../server/utils/dealRowSync'
import { sameDealRows, type SyncedDealRow } from '../shared/dealRowsFromOnec'

const desired: SyncedDealRow[] = [{ PRODUCT_ID: 0, PRODUCT_NAME: 'Товар', PRICE: 12, PRICE_EXCLUSIVE: 10, PRICE_NETTO: 10, QUANTITY: 2, MEASURE_NAME: 'шт', TAX_RATE: 20, TAX_INCLUDED: 'N', SORT: 10 }]

describe('синхронизация по свежим данным', () => {
  it('не пишет устаревшие данные при ошибке 1С и повторяет заявку в следующем круге', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new', 'new', 1)`)
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [],
      dealAmountForSync: async () => 0,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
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
describe('восстановление после переключения ручной суммы', () => {
  it('после потери ответа сохраняет карантин и не обновляет товары и кабинет', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT);
      INSERT INTO order_request VALUES (30, 12, 'request', 'guid', 'client', 1, 'BYN', 'new', 'new')`)
    let deal = { originatorId: DEAL_ORIGINATOR, originId: 'request', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'Y', stageSemanticId: 'P', stageId: 'C2:NEW', categoryId: 2, movedTime: '2026-01-01', opportunity: 100 }
    const stored = [{ ...desired[0]!, MEASURE_CODE: 796, QUANTITY: 1 }]
    let writes = 0
    let switches = 0
    let applied = 0
    const api = createB24Orders(async (method) => {
      if (method === 'crm.measure.list') return [{ ID: '1', CODE: '796', SYMBOL_RUS: 'шт' }]
      if (method === 'crm.item.get') return { item: deal }
      if (method === 'crm.item.update') { switches++; deal = { ...deal, isManualOpportunity: 'N', opportunity: 12 }; throw new Error('lost response') }
      if (method === 'crm.deal.productrows.get') return stored
      if (method === 'crm.deal.productrows.set') { writes++; return true }
      throw new Error(method)
    })
    const read = async () => [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }]
    const lookup = () => ({ name: 'Товар', sku: '', unit: 'шт' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const run = () => syncDealRowsBatch(db, api, read, lookup, () => { applied++ })
      expect(await run()).toMatchObject({ failed: 1, statusEligible: [] })
      expect(deal.isManualOpportunity).toBe('N')
      expect(await run()).toMatchObject({ failed: 1, statusEligible: [] })
      expect(switches).toBe(1)
      expect(db.prepare("SELECT key FROM app_state WHERE key='deal-rows-sync-blocked:30'").get()).toBeTruthy()
      expect(db.prepare("SELECT key FROM app_state WHERE key='deal-rows-sync:30'").get()).toBeTruthy()
      expect(writes).toBe(0)
      expect(applied).toBe(0)
    }
    finally { log.mockRestore(); db.close() }
  })

  it('включает автоматическую сумму даже при совпадении товаров и суммы', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    let automatic = false
    const write = vi.fn(async () => { automatic = true; return 'same' as const })
    const notes: string[] = []
    const api: DealSyncApi = { dealRowsForSync: async () => desired, dealAmountForSync: async () => 24, dealAutoAmountForSync: async () => automatic, dealRowsWriteSafe: async () => true, syncDealRows: write, hasDealSyncComment: async () => false, commentDealSync: async (_id, _req, _expected, text) => { notes.push(text) } }
    const order = { id: 30, dealId: 12, requestId: 'request', companyId: 1, currency: 'BYN' }
    expect(await reconcileDeal(db, api, order, desired)).toBe('changed')
    await deliverConfirmedComment(db, api, order)
    expect(write).toHaveBeenCalledOnce()
    expect(notes[0]).toContain('автоматический расчёт')
    db.close()
  })


})

describe('ошибка подтверждения суммы', () => {
  it('останавливает повторную запись только для проблемной заявки', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new', 'new', 1)`)
    let attempts = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [],
      dealAmountForSync: async () => 0,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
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
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new', 'new', 1)`)
    const save = db.prepare('INSERT INTO app_state VALUES (?, ?, ?)')
    save.run('deal-rows-sync:30', JSON.stringify({ marker: 'old', text: 'old', rows: desired }), 'now')
    save.run('deal-rows-sync-blocked:30', 'mismatch', 'now')
    let amount = 23
    let reads = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => amount,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => 'same',
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    const read = async () => { reads++; return [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }] }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const run = () => syncDealRowsBatch(db, api, read, () => ({ name: 'Товар', sku: '', unit: 'шт' }))
      expect((await run()).failed).toBe(1)
      expect(reads).toBe(1)
      amount = 24
      expect((await run()).failed).toBe(0)
      expect(reads).toBe(2)
      expect(db.prepare("SELECT value FROM app_state WHERE key='deal-rows-sync-blocked:30'").get()).toBeUndefined()
    }
    finally { log.mockRestore(); db.close() }
  })
})

describe('сохранённый код единицы', () => {
  it('не подтверждает старую операцию по новому коду справочника', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    const old = desired.map(row => ({ ...row, MEASURE_CODE: 736 }))
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync:30', JSON.stringify({ marker: 'old', text: 'old', rows: old }), 'now')
    const sent = vi.fn()
    const api: DealSyncApi = {
      prepareDealRowsForSync: async rows => rows.map(row => row.MEASURE_CODE ? row : { ...row, MEASURE_CODE: 796 }),
      dealRowsForSync: async () => desired.map(row => ({ ...row, MEASURE_CODE: 796 })),
      dealAmountForSync: async () => 24,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => 'changed',
      hasDealSyncComment: async () => false,
      commentDealSync: sent,
    }
    const order = { id: 30, dealId: 12, requestId: 'request', companyId: 1, currency: 'BYN' }
    await deliverConfirmedComment(db, api, order)
    expect(sent).not.toHaveBeenCalled()
    await expect(reconcileDeal(db, api, order, desired)).rejects.toThrow('Previous CRM write was not confirmed')
    expect(db.prepare("SELECT key FROM app_state WHERE key='deal-rows-sync:30'").get()).toBeTruthy()
    db.close()
  })
})

describe('повтор старой операции без кода единицы', () => {
  it('не подтверждает неверный код и не снимает карантин', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT);
      INSERT INTO order_request VALUES (30, 12, 'request', 'guid', 'client', 1, 'BYN', 'new', 'new')`)
    const save = db.prepare('INSERT INTO app_state VALUES (?, ?, ?)')
    save.run('deal-rows-sync:30', JSON.stringify({ marker: 'old', text: 'old', rows: desired }), 'now')
    save.run('deal-rows-sync-blocked:30', 'mismatch', 'now')
    const sent = vi.fn()
    const write = vi.fn(async () => 'changed' as const)
    const api: DealSyncApi = {
      prepareDealRowsForSync: async rows => rows.map(row => ({ ...row, MEASURE_CODE: 796 })),
      dealRowsForSync: async () => desired.map(row => ({ ...row, MEASURE_CODE: 736 })),
      dealAmountForSync: async () => 24,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: write,
      hasDealSyncComment: async () => false,
      commentDealSync: sent,
    }
    const read = async () => [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }]
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const order = { id: 30, dealId: 12, requestId: 'request', companyId: 1, currency: 'BYN' }
      await deliverConfirmedComment(db, api, order)
      expect(sent).not.toHaveBeenCalled()
      expect(db.prepare("SELECT key FROM app_state WHERE key='deal-rows-sync:30'").get()).toBeTruthy()
      const result = await syncDealRowsBatch(db, api, read, () => ({ name: 'Товар', sku: '', unit: 'шт' }))
      expect(result.failed).toBe(1)
      expect(result.statusEligible).toEqual([])
      expect(db.prepare("SELECT key FROM app_state WHERE key='deal-rows-sync-blocked:30'").get()).toBeTruthy()
      expect(write).not.toHaveBeenCalled()
    }
    finally { log.mockRestore(); db.close() }
  })
})

describe('восстановление карантина без незавершённой операции', () => {
  it('оставляет ЛК без изменений до совпадения 1С и CRM и автоматической суммы', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new', 'new', 1)`)
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync-blocked:30', 'mismatch', 'now')
    let automatic = false
    let applied = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => 24,
      dealAutoAmountForSync: async () => automatic,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => 'same',
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    const read = async () => [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }]
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const run = () => syncDealRowsBatch(db, api, read, () => ({ name: 'Товар', sku: '', unit: 'шт' }), () => { applied++ })
      expect((await run()).failed).toBe(1)
      expect(applied).toBe(0)
      automatic = true
      expect((await run()).failed).toBe(0)
      expect(applied).toBe(1)
    }
    finally { log.mockRestore(); db.close() }
  })
})

describe('приоритет очереди заказов', () => {
  it('не застревает на хвосте, совпавшем с активной заявкой', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT)`)
    const insert = db.prepare('INSERT INTO order_request VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
    for (let i = 1; i <= 6; i++) insert.run(i, i, 'req', `old-${i}`, 'client', 1, 'BYN', 'delivered', 'delivered')
    insert.run(7, 7, 'req', 'active', 'client', 1, 'BYN', 'sent', 'sent')
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync-cursor', '6', 'now')
    const seen: string[] = []
    const read = async (guid: string) => { seen.push(guid); throw new Error('unavailable') }
    const api = {} as DealSyncApi
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await syncDealRowsBatch(db, api, read, () => undefined)
      await syncDealRowsBatch(db, api, read, () => undefined)
      expect(seen).toContain('active')
      expect(seen.some(id => id.startsWith('old-'))).toBe(true)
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
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async (_id, _request, rows) => { if (sameDealRows(rows, current)) return 'same'; current = rows; writes++; return 'changed' },
      hasDealSyncComment: async (_id, marker) => comments.some(text => text.includes(marker)),
      commentDealSync: async (_id, _request, _expected, text) => { comments.push(text); if (lost) { lost = false; throw new Error('lost') } },
    }
    const order = { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }
    expect(await reconcileDeal(db, api, order, desired)).toBe('changed')
    await deliverConfirmedComment(db, api, order)
    expect(await reconcileDeal(db, api, order, desired)).toBe('same')
    expect(comments).toHaveLength(1)
    // Повтор подтверждает сохранённые строки без новой записи.
    expect(writes).toBe(1)
    db.close()
  })
})

describe('очередь при недоступной ленте', () => {
  it('сохраняет два изменения и доставляет оба без повторной записи товаров', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    let current: SyncedDealRow[] = []
    let available = false
    let writes = 0
    const comments: string[] = []
    const api: DealSyncApi = {
      dealRowsForSync: async () => current,
      dealAmountForSync: async () => current.reduce((sum, row) => sum + row.PRICE * row.QUANTITY, 0),
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async (_id, _request, rows) => { if (sameDealRows(rows, current)) return 'same'; current = rows; writes++; return 'changed' },
      hasDealSyncComment: async (_id, marker) => comments.some(text => text.includes(marker)),
      commentDealSync: async (_id, _request, _expected, text) => { if (!available) throw new Error('offline'); comments.push(text) },
    }
    const order = { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }
    expect(await reconcileDeal(db, api, order, desired)).toBe('changed')
    const next = [{ ...desired[0]!, QUANTITY: 3 }]
    expect(await reconcileDeal(db, api, order, next)).toBe('changed')
    expect(db.prepare("SELECT count(*) AS n FROM app_state WHERE key LIKE 'deal-rows-comment:30:%'").get()).toMatchObject({ n: 2 })
    available = true
    await deliverConfirmedComment(db, api, order)
    expect(comments).toHaveLength(2)
    expect(comments[0]).toContain('добавлен')
    expect(comments[1]).toContain('количество 2 → 3')
    expect(comments[0]!.match(/синхронизация ЛК [a-f0-9-]+/)?.[0]).not.toBe(comments[1]!.match(/синхронизация ЛК [a-f0-9-]+/)?.[0])
    await deliverConfirmedComment(db, api, order)
    expect(comments).toHaveLength(2)
    expect(writes).toBe(2)
    expect(db.prepare("SELECT count(*) AS n FROM app_state WHERE key LIKE 'deal-rows-comment:30:%'").get()).toMatchObject({ n: 0 })
    db.close()
  })
})

describe('потерянный ответ на запись в реальную обвязку CRM', () => {
  it('перечитывает строки и не дублирует запись и комментарий', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    let stored: SyncedDealRow[] = [{ ...desired[0]!, QUANTITY: 1 }]
    let writes = 0
    let lost = true
    const comments: string[] = []
    const api = createB24Orders(async (method, params) => {
      if (method === 'crm.measure.list') return [{ ID: '1', CODE: '796', SYMBOL_RUS: 'шт' }]
      if (method === 'crm.item.get') return { item: { originatorId: DEAL_ORIGINATOR, originId: 'request', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'N', stageSemanticId: 'P', opportunity: stored.reduce((sum, row) => sum + row.PRICE * row.QUANTITY, 0) } }
      if (method === 'crm.deal.productrows.get') return stored
      if (method === 'crm.deal.productrows.set') { stored = params.rows as SyncedDealRow[]; writes++; if (lost) { lost = false; throw new Error('lost') }; return true }
      if (method === 'crm.timeline.comment.list') return comments.map(COMMENT => ({ COMMENT }))
      if (method === 'crm.timeline.comment.add') { comments.push(String((params.fields as { COMMENT: string }).COMMENT)); return 1 }
      throw new Error(method)
    })
    const order = { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }
    await expect(reconcileDeal(db, api, order, desired)).rejects.toThrow('synchronization requires review')
    expect(await reconcileDeal(db, api, order, desired)).toBe('same')
    await deliverConfirmedComment(db, api, order)
    expect(writes).toBe(1)
    expect(comments).toHaveLength(1)
    db.close()
  })
})

describe('недоступен список комментариев', () => {
  it('сохраняет заметку и не повторяет запись товаров', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    let current: SyncedDealRow[] = []
    let listAvailable = false
    let writes = 0
    const comments: string[] = []
    const api: DealSyncApi = {
      dealRowsForSync: async () => current,
      dealAmountForSync: async () => current.reduce((sum, row) => sum + row.PRICE * row.QUANTITY, 0),
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async (_id, _request, rows) => { if (sameDealRows(rows, current)) return 'same'; current = rows; writes++; return 'changed' },
      hasDealSyncComment: async (_id, marker) => { if (!listAvailable) throw new Error('offline'); return comments.some(text => text.includes(marker)) },
      commentDealSync: async (_id, _request, _expected, text) => { comments.push(text) },
    }
    const order = { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }
    expect(await reconcileDeal(db, api, order, desired)).toBe('changed')
    expect(comments).toHaveLength(0)
    listAvailable = true
    await deliverConfirmedComment(db, api, order)
    await deliverConfirmedComment(db, api, order)
    expect(comments).toHaveLength(1)
    expect(writes).toBe(1)
    db.close()
  })
})

describe('очередь с постоянно ошибочными заметками', () => {
  it('не задерживает пятьдесят первая заметка при ошибке первых пятидесяти', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    const add = db.prepare('INSERT INTO app_state VALUES (?, ?, ?)')
    for (let n = 0; n < 51; n++) add.run(`deal-rows-comment:30:${n}`, JSON.stringify({ marker: `marker${n}`, text: `text${n}`, rows: desired, confirmed: true }), 'now')
    const sent: string[] = []
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => 24,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => 'same',
      hasDealSyncComment: async () => false,
      commentDealSync: async (_id, _request, _expected, text) => { if (text !== 'text50') throw new Error('bad'); sent.push(text) },
    }
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const order = { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }
      await deliverConfirmedComment(db, api, order)
      expect(sent).toEqual([])
      await deliverConfirmedComment(db, api, order)
      expect(sent).toEqual(['text50'])
    }
    finally { warn.mockRestore(); db.close() }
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
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => 'changed',
      hasDealSyncComment: async () => false,
      commentDealSync: async (_id, _request, _expected, text) => { comments.push(text) },
    }
    const order = { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }
    const result = await reconcileDeal(db, api, order, desired)
    expect(result).toBe('changed')
    await deliverConfirmedComment(db, api, order)
    expect(comments[0]).toContain('Сумма сделки: 10.00 → 24.00')
    db.close()
  })
})

describe('новые данные 1С после потерянного ответа', () => {
  it('не перезаписывает товары при неподтверждённом результате прежней записи', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    const oldRows = [{ ...desired[0]!, QUANTITY: 1 }]
    let current = oldRows
    const writes: SyncedDealRow[][] = []
    const api: DealSyncApi = {
      dealRowsForSync: async () => current,
      dealAmountForSync: async () => 0,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async (_id, _request, next) => { writes.push(next); current = next; return 'changed' },
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync:30', JSON.stringify({ marker: 'old', text: 'old', rows: oldRows }), 'now')
    await expect(reconcileDeal(db, api, { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }, desired)).rejects.toThrow('CRM rows or amount not confirmed')
    expect(writes).toEqual([])
    db.close()
  })
})

describe('проверка состава без записи', () => {
  it('не записывает товары, если состав изменился во время проверки', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    let reads = 0
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => ++reads === 1 ? desired : [{ ...desired[0]!, PRODUCT_NAME: 'Другой товар' }],
      dealAmountForSync: async () => 24,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => { writes++; return 'changed' },
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    await expect(reconcileDeal(db, api, { id: 30, dealId: 68408, requestId: 'request', companyId: 1, currency: 'BYN' }, desired)).rejects.toThrow('CRM rows or amount not confirmed')
    expect(writes).toBe(0)
    db.close()
  })
})

describe('доставка подтверждённого комментария', () => {
  it('отправляет комментарий даже при недоступной 1С и не записывает товары повторно', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'new', 'new', 1)`)
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync:30', JSON.stringify({ marker: 'marker', text: 'синхронизировано marker', rows: desired, confirmed: true }), 'now')
    const comments: string[] = []
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => 24,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => { writes++; return 'changed' },
      hasDealSyncComment: async () => false,
      commentDealSync: async (_id, _request, _expected, text) => { comments.push(text) },
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await deliverPendingDealCommentsBatch(db, api)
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
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (29, 68000, 'request', 'guid', 'client', 1, 'BYN', 'cancelled', 'cancelled', 1)`)
    const cash = [{ itemGuid: 'item', qty: 1, price: 10, total: 12, cancelled: false, soldByCashReceipt: true }]
    let own = true
    let writes = 0
    let stored = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => own ? [] : null,
      dealAmountForSync: async () => 0,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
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
      expect((await run()).statusEligible).toEqual([])
      db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-status:29', JSON.stringify({ status: 'delivered', version: 'v1' }), 'now')
      expect((await run()).statusEligible).toEqual([29])
      db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync:29', JSON.stringify({ marker: 'pending', text: 'pending', rows: desired }), 'now')
      expect((await run()).statusEligible).toEqual([])
      expect(stored).toBe(3)
      own = false
      expect((await run()).statusEligible).toEqual([])
      expect(stored).toBe(3)
      expect(writes).toBe(0)
    }
    finally { log.mockRestore(); db.close() }
  })
})

describe('самостоятельный проход очереди комментариев', () => {
  it('доставляет заметку без обращения к 1С и не повторяет её', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, company_id INTEGER, currency TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 1, 'BYN')`)
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync:30', JSON.stringify({ marker: 'marker', text: 'тест marker', rows: desired, confirmed: true }), 'now')
    const comments: string[] = []
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => 24,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => { throw new Error('товары не должны записываться') },
      hasDealSyncComment: async (_id, marker) => comments.some(text => text.includes(marker)),
      commentDealSync: async (_id, _request, _expected, text) => { comments.push(text) },
    }
    await deliverPendingDealCommentsBatch(db, api)
    await deliverPendingDealCommentsBatch(db, api)
    expect(comments).toEqual(['тест marker'])
    db.close()
  })
})

describe('закрытая сделка с непроверенной копией', () => {
  it('ожидает проверки копии и не переписывает товары раньше времени', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'delivered', 'delivered', 0)`)
    const writes = 0
    let applied = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [],
      dealAmountForSync: async () => 0,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => false,
      syncDealRows: async () => 'skip',
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    const read = async () => [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }]
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const run = () => syncDealRowsBatch(db, api, read, () => ({ name: 'Товар', sku: '', unit: 'шт' }), () => { applied++ })
      expect((await run()).failed).toBe(1)
      expect(writes).toBe(0)
      expect(applied).toBe(0)
      db.exec('UPDATE order_request SET copy_done = 1')
      expect((await run()).failed).toBe(1)
      expect(writes).toBe(0)
    }
    finally { log.mockRestore(); db.close() }
  })
})

describe('порядок синхронизации CRM и кабинета', () => {
  it('обновляет кабинет только после подтверждённой записи сделки', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'delivered', 'delivered')`)
    let result: 'skip' | 'changed' = 'skip'
    let applied = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [], dealAmountForSync: async () => 0,
      dealAutoAmountForSync: async () => true, dealRowsWriteSafe: async () => true,
      syncDealRows: async () => result, hasDealSyncComment: async () => false, commentDealSync: async () => {},
    }
    const read = async () => [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }]
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const run = () => syncDealRowsBatch(db, api, read, () => ({ name: 'Товар', sku: '', unit: 'шт' }), () => { applied++ })
      expect((await run()).failed).toBe(1)
      expect(applied).toBe(0)
      result = 'changed'
      expect((await run()).changed).toBe(1)
      expect(applied).toBe(1)
    }
    finally { warn.mockRestore(); db.close() }
  })
})

describe('независимый проход заметок', () => {
  it('не задерживает другие заявки во время медленного ответа ленты', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (30, 68408, 'a', 'guid-a', 'client', 1, 'BYN', 'new', 'new', 1);
      INSERT INTO order_request VALUES (31, 68409, 'b', 'guid-b', 'client', 1, 'BYN', 'new', 'new', 1)`)
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-comment:30:one', JSON.stringify({ marker: 'old', text: 'old', rows: desired, confirmed: true }), 'now')
    let release!: () => void
    let signal!: () => void
    const gate = new Promise<void>(resolve => { release = resolve })
    const started = new Promise<void>(resolve => { signal = resolve })
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => [],
      dealAmountForSync: async () => 0,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => { writes++; return 'changed' },
      hasDealSyncComment: async () => { signal(); await gate; return false },
      commentDealSync: async () => {},
    }
    const worker = deliverPendingDealCommentsBatch(db, api)
    await started
    const result = await syncDealRowsBatch(db, api, async () => [{ itemGuid: 'item', qty: 2, price: 10, total: 24, netTotal: 20, vatAmount: 4, vatRate: 20, cancelled: false }], () => ({ name: 'Товар', sku: '', unit: 'шт' }))
    expect(result).toMatchObject({ checked: 2, changed: 1, failed: 1 })
    expect(writes).toBe(1)
    release()
    await worker
    db.close()
  })
})

describe('карантин при кассе или удалении', () => {
  it('не меняет кабинет и не допускает стадию до снятия карантина', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec(`CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      CREATE TABLE order_request (id INTEGER, deal_id INTEGER, request_id TEXT, onec_order_guid TEXT, client_guid TEXT, company_id INTEGER, currency TEXT, status TEXT, crm_status TEXT, copy_done INTEGER);
      INSERT INTO order_request VALUES (30, 68408, 'request', 'guid', 'client', 1, 'BYN', 'delivered', 'delivered', 1)`)
    db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run('deal-rows-sync-blocked:30', 'mismatch', 'now')
    let applied = 0
    let writes = 0
    const api: DealSyncApi = {
      dealRowsForSync: async () => desired,
      dealAmountForSync: async () => 24,
      dealAutoAmountForSync: async () => true,
      dealRowsWriteSafe: async () => true,
      syncDealRows: async () => { writes++; return 'changed' },
      hasDealSyncComment: async () => false,
      commentDealSync: async () => {},
    }
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const cash = new OnecCashReceiptError([{ itemGuid: 'item', qty: 1, price: 10, total: 12, cancelled: false, soldByCashReceipt: true }])
      for (const error of [cash, new OnecDeletedOrderError()]) {
        const result = await syncDealRowsBatch(db, api, async () => { throw error }, () => undefined, () => { applied++ })
        expect(result.statusEligible).toEqual([])
        expect(result.failed).toBe(1)
      }
      expect(applied).toBe(0)
      expect(writes).toBe(0)
    }
    finally { log.mockRestore(); db.close() }
  })
})
