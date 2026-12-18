import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { DatabaseSync } from 'node:sqlite'
import { runOrderSync, validateTerminalSnapshot } from '../server/utils/orderSyncRun'
import { OnecCashReceiptError, OnecDeletedOrderError } from '../server/services/onec'
import type { OrderStatusRowT } from '../shared/onec/schemas'

const mocks = vi.hoisted(() => ({
  applyOnecStatuses: vi.fn(),
  reportPaymentDue: vi.fn(),
  reportToCrm: vi.fn(),
  syncOrders: vi.fn(),
  runFlow: vi.fn(),
}))

vi.mock('../server/utils/orderSync', () => ({
  applyOnecStatuses: mocks.applyOnecStatuses,
  reportPaymentDue: mocks.reportPaymentDue,
  reportToCrm: mocks.reportToCrm,
  syncOrders: mocks.syncOrders,
}))

vi.mock('../server/utils/dealRowSync', () => ({
  deliverPendingDealCommentsBatch: vi.fn(async () => {}),
  syncDealRowsBatch: vi.fn(async () => ({ checked: 0, changed: 0, failed: 0, statusEligible: [] })),
}))

vi.mock('../server/utils/onecSync', () => ({
  runFlow: mocks.runFlow,
  sqliteSyncStore: vi.fn(() => ({})),
}))

describe('запуск обмена заказов', () => {
  beforeEach(() => {
    vi.clearAllMocks()
    mocks.runFlow.mockReset()
    vi.stubGlobal('onecUnsupportedFlows', () => [])
    vi.stubGlobal('useOrderStore', () => ({}))
    vi.stubGlobal('useClientStore', () => ({}))
    vi.stubGlobal('useB24Orders', () => ({ stages: vi.fn() }))
    vi.stubGlobal('useOnec', () => ({}))
    vi.stubGlobal('useDb', () => ({}))
    mocks.syncOrders.mockResolvedValue({ resent: 0, ordered: 0, cancelled: 0, reported: 0, failed: 0 })
    mocks.reportPaymentDue.mockResolvedValue(1)
    mocks.reportToCrm.mockResolvedValue(1)
  })

  afterEach(() => vi.unstubAllGlobals())

  it('сохраняет ошибочную отмену для повтора и применяет другую заявку', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    const orders = {
      bad: { id: 1, deal_id: 22, client_guid: 'client', currency: 'BYN', status: 'sent' },
      good: { id: 2, deal_id: 23, client_guid: 'client', currency: 'BYN', status: 'sent' },
    }
    vi.stubGlobal('useDb', () => db)
    vi.stubGlobal('useOrderStore', () => ({ findForStatus: (guid: keyof typeof orders) => orders[guid] }))
    vi.stubGlobal('useOnec', () => ({ completeOrderLines: vi.fn(async (guid: string) => {
      if (guid === 'bad') throw new Error('stale document version')
      return [{ cancelled: true }]
    }) }))
    mocks.applyOnecStatuses.mockReturnValue(1)
    mocks.runFlow.mockImplementation(async flow => {
      await flow.consume([
        { orderGuid: 'bad', clientGuid: 'client', externalId: '1', status: 'cancelled', documentVersion: 'v1' },
        { orderGuid: 'good', clientGuid: 'client', externalId: '2', status: 'cancelled', documentVersion: 'v2' },
      ])
      return { status: 'done' }
    })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      await runOrderSync()
      expect(mocks.applyOnecStatuses).toHaveBeenCalledOnce()
      expect(mocks.applyOnecStatuses.mock.calls[0]![0]).toEqual([expect.objectContaining({ orderGuid: 'good' })])
      expect(db.prepare('SELECT key FROM app_state WHERE key = ?').get('terminal-order-pending:1')).toBeTruthy()
      expect(db.prepare('SELECT key FROM app_state WHERE key = ?').get('terminal-order-pending:2')).toBeUndefined()
      mocks.applyOnecStatuses.mockClear()
      vi.stubGlobal('useOnec', () => ({ completeOrderLines: vi.fn().mockResolvedValue([{ cancelled: true }]), refreshOrderStatus: vi.fn().mockResolvedValue({ orderGuid: 'bad', clientGuid: 'client', externalId: '1', status: 'cancelled', documentVersion: 'v2' }) }))
      mocks.runFlow.mockImplementation(async flow => { await flow.consume([]); return { status: 'done' } })
      await runOrderSync()
      expect(mocks.applyOnecStatuses.mock.calls[0]![0]).toEqual([expect.objectContaining({ orderGuid: 'bad', documentVersion: 'v2' })])
      expect(db.prepare('SELECT key FROM app_state WHERE key = ?').get('terminal-order-pending:1')).toBeUndefined()
      // Потерянная связь также проверяется повторно, когда документ уже вне обычного окна.
      db.prepare('INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)').run('terminal-order-orphan:1', JSON.stringify({ orderGuid: 'bad' }), new Date().toISOString())
      mocks.applyOnecStatuses.mockClear()
      await runOrderSync()
      expect(mocks.applyOnecStatuses.mock.calls[0]![0]).toEqual([expect.objectContaining({ orderGuid: 'bad', documentVersion: 'v2' })])
      expect(db.prepare('SELECT key FROM app_state WHERE key = ?').get('terminal-order-orphan:1')).toBeUndefined()
    }
    finally { log.mockRestore(); db.close() }
  })

  it('недоступные заказы не блокируют очередь повторов', async () => {
    const db = new DatabaseSync(':memory:')
    db.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL)')
    for (let id = 1; id <= 6; id++) db.prepare('INSERT INTO app_state VALUES (?, ?, ?)').run(`terminal-order-pending:${id}`, JSON.stringify({ orderGuid: `order-${id}` }), `2020-01-0${id}T00:00:00.000Z`)
    const refresh = vi.fn(async (guid: string) => guid === 'order-6' ? { orderGuid: guid, clientGuid: 'client', externalId: '6', status: 'cancelled', documentVersion: 'v2' } : null)
    vi.stubGlobal('useDb', () => db)
    vi.stubGlobal('useOnec', () => ({ refreshOrderStatus: refresh, completeOrderLines: vi.fn().mockResolvedValue([{ cancelled: true }]) }))
    vi.stubGlobal('useOrderStore', () => ({ findForStatus: () => ({ id: 6, deal_id: 22, client_guid: 'client', currency: 'BYN', status: 'sent' }) }))
    mocks.runFlow.mockImplementation(async flow => { await flow.consume([]); return { status: 'done' } })
    mocks.applyOnecStatuses.mockReturnValue(1)
    try {
      await runOrderSync()
      await runOrderSync()
      expect(refresh).toHaveBeenCalledWith('order-6')
      expect(db.prepare('SELECT key FROM app_state WHERE key = ?').get('terminal-order-pending:6')).toBeUndefined()
    }
    finally { db.close() }
  })

  it('передаёт новую дату сразу после чтения 1С, даже если статус не изменился', async () => {
    mocks.applyOnecStatuses.mockReturnValue(0)
    mocks.runFlow.mockImplementation(async (flow) => {
      await flow.consume([{ paymentDue: '2027-01-15' }])
      return { status: 'done' }
    })
    const result = await runOrderSync()
    expect(result).toMatchObject({ reported: 2, statuses: 0 })
    expect(mocks.reportPaymentDue).toHaveBeenCalledOnce()
    expect(mocks.reportToCrm).toHaveBeenCalledOnce()
    expect(mocks.applyOnecStatuses.mock.invocationCallOrder[0]).toBeLessThan(mocks.reportPaymentDue.mock.invocationCallOrder[0]!)
  })

  it('после чтения статусов сначала сообщает стадию с датой, затем обрабатывает очередь дат', async () => {
    mocks.applyOnecStatuses.mockReturnValue(1)
    mocks.runFlow.mockImplementation(async (flow) => {
      await flow.consume([])
      return { status: 'done' }
    })
    await runOrderSync()
    expect(mocks.reportToCrm.mock.invocationCallOrder[0]).toBeLessThan(mocks.reportPaymentDue.mock.invocationCallOrder[0]!)
  })

  it('без обмена заказов 1С не откладывает передачу даты', async () => {
    vi.stubGlobal('onecUnsupportedFlows', () => ['orders'])
    const result = await runOrderSync()
    expect(mocks.syncOrders).toHaveBeenCalledWith(expect.anything(), { deferPaymentDue: false, deferCrmStatus: false })
    expect(mocks.runFlow).not.toHaveBeenCalled()
    expect(result.statusRun).toBe('skipped')
  })

  it('не отправляет сохранённую дату, если клиент 1С недоступен', async () => {
    vi.stubGlobal('useOnec', () => { throw new Error('client unavailable') })
    await expect(runOrderSync()).rejects.toThrow('client unavailable')
    expect(mocks.reportPaymentDue).not.toHaveBeenCalled()
  })

  it('не отправляет сохранённую дату при исключении потока 1С', async () => {
    mocks.runFlow.mockRejectedValue(new Error('database unavailable'))
    await expect(runOrderSync()).rejects.toThrow('database unavailable')
    expect(mocks.reportPaymentDue).not.toHaveBeenCalled()
    expect(mocks.reportToCrm).not.toHaveBeenCalled()
  })

  it('не отправляет сохранённую дату при ошибке чтения статусов', async () => {
    mocks.runFlow.mockResolvedValue({ status: 'failed', error: 'unavailable' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      expect(await runOrderSync()).toMatchObject({ statusRun: 'failed' })
      expect(mocks.reportPaymentDue).not.toHaveBeenCalled()
      expect(mocks.reportToCrm).not.toHaveBeenCalled()
    }
    finally {
      log.mockRestore()
    }
  })

  it('сообщает об ошибке очереди дат после успешного чтения 1С', async () => {
    mocks.runFlow.mockResolvedValue({ status: 'done' })
    mocks.reportPaymentDue.mockRejectedValue(new Error('queue unavailable'))
    await expect(runOrderSync()).rejects.toThrow('queue unavailable')
  })
})

describe('подтверждение необратимого статуса заказа', () => {
  const order = { id: 1, deal_id: 22, client_guid: 'client', currency: 'BYN' }
  const row = { orderGuid: 'order', status: 'cancelled', documentVersion: 'v1' } as OrderStatusRowT
  it('не принимает устаревшую или отсутствующую версию документа', async () => {
    const read = vi.fn().mockRejectedValue(new Error('stale document version'))
    await expect(validateTerminalSnapshot(row, order, read)).rejects.toThrow('stale document version')
    expect(read).toHaveBeenCalledWith('order', expect.objectContaining({ documentVersion: 'v1', status: 'cancelled' }))
    await expect(validateTerminalSnapshot({ ...row, documentVersion: undefined }, order, read)).rejects.toThrow('no document version')
  })
  it('не подтверждает отмену, если хотя бы один товар ещё активен', async () => {
    const read = vi.fn().mockResolvedValue([{ cancelled: true }, { cancelled: false }])
    await expect(validateTerminalSnapshot(row, order, read)).rejects.toThrow('cancellation not confirmed')
  })
  it('принимает подтверждённое удаление только для отмены, чек — только для выдачи', async () => {
    await expect(validateTerminalSnapshot(row, order, vi.fn().mockRejectedValue(new OnecDeletedOrderError()))).resolves.toBeUndefined()
    await expect(validateTerminalSnapshot({ ...row, status: 'delivered' }, order, vi.fn().mockRejectedValue(new OnecDeletedOrderError()))).rejects.toBeInstanceOf(OnecDeletedOrderError)
    await expect(validateTerminalSnapshot({ ...row, status: 'delivered' }, order, vi.fn().mockRejectedValue(new OnecCashReceiptError([])))).resolves.toBeUndefined()
  })
})
