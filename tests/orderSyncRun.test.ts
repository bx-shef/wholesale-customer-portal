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

vi.mock('../server/utils/onecSync', () => ({
  runFlow: mocks.runFlow,
  sqliteSyncStore: vi.fn(() => ({})),
}))

describe('запуск обмена заказов', () => {
  beforeEach(() => {
    vi.clearAllMocks()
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
    expect(result).toMatchObject({ reported: 1, statuses: 0 })
    expect(mocks.reportPaymentDue).toHaveBeenCalledOnce()
    expect(mocks.reportToCrm).not.toHaveBeenCalled()
    expect(mocks.applyOnecStatuses.mock.invocationCallOrder[0]).toBeLessThan(mocks.reportPaymentDue.mock.invocationCallOrder[0]!)
  })

  it('после чтения статусов сначала передаёт дату, затем сообщает о смене статуса', async () => {
    mocks.applyOnecStatuses.mockReturnValue(1)
    mocks.runFlow.mockImplementation(async (flow) => {
      await flow.consume([])
      return { status: 'done' }
    })
    await runOrderSync()
    expect(mocks.reportPaymentDue.mock.invocationCallOrder[0]).toBeLessThan(mocks.reportToCrm.mock.invocationCallOrder[0]!)
  })

  it('без обмена заказов 1С передаёт очередь только в основном цикле', async () => {
    vi.stubGlobal('onecUnsupportedFlows', () => ['orders'])
    const result = await runOrderSync()
    expect(mocks.syncOrders).toHaveBeenCalledWith(expect.anything(), { paymentDueAttempted: expect.any(Map) })
    expect(mocks.runFlow).not.toHaveBeenCalled()
    expect(result.statusRun).toBe('skipped')
  })

  it('при ошибке создания клиента 1С всё равно отправляет сохранённые даты', async () => {
    vi.stubGlobal('useOnec', () => { throw new Error('client unavailable') })
    await expect(runOrderSync()).rejects.toThrow('client unavailable')
    expect(mocks.reportPaymentDue).toHaveBeenCalledOnce()
  })
  it('сохраняет ошибку запуска потока при одновременном сбое очереди дат', async () => {
    mocks.runFlow.mockRejectedValue(new Error('flow unavailable'))
    mocks.reportPaymentDue.mockRejectedValue(new TypeError('queue unavailable'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(runOrderSync()).rejects.toThrow('flow unavailable')
    expect(log).toHaveBeenCalledWith('[sync:orders] payment date queue: TypeError')
    log.mockRestore()
  })

  it('журналирует сбой чтения 1С перед ошибкой очереди дат', async () => {
    mocks.runFlow.mockResolvedValue({ status: 'failed', error: '1C unavailable' })
    mocks.reportPaymentDue.mockRejectedValue(new Error('queue unavailable'))
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await expect(runOrderSync()).rejects.toThrow('queue unavailable')
    expect(log).toHaveBeenCalledWith('[sync:orders] statuses: 1C unavailable')
    log.mockRestore()
  })
  it('сообщает об ошибке очереди дат после успешного чтения 1С', async () => {
    mocks.runFlow.mockResolvedValue({ status: 'done' })
    mocks.reportPaymentDue.mockRejectedValue(new Error('queue unavailable'))
    await expect(runOrderSync()).rejects.toThrow('queue unavailable')
  })
  it('при исключении запуска потока всё равно отправляет сохранённые даты', async () => {
    mocks.runFlow.mockRejectedValue(new Error('database unavailable'))
    await expect(runOrderSync()).rejects.toThrow('database unavailable')
    expect(mocks.reportPaymentDue).toHaveBeenCalledOnce()
    expect(mocks.reportToCrm).not.toHaveBeenCalled()
  })
  it('при сбое чтения статусов повторяет ранее сохранённую дату', async () => {
    mocks.runFlow.mockResolvedValue({ status: 'failed', error: 'unavailable' })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    await runOrderSync()
    expect(mocks.reportPaymentDue).toHaveBeenCalledOnce()
    expect(mocks.reportToCrm).not.toHaveBeenCalled()
    log.mockRestore()
  })
})