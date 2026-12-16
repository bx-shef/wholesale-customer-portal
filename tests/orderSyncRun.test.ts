import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { runOrderSync } from '../server/utils/orderSyncRun'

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
