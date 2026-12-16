import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { migrate } from '../server/db/sqlite'
import { createClientStore } from '../server/utils/clients'
import { createOrderStore, resendPauseMs, type OrderDraft } from '../server/utils/orders'
import { applyOnecStatuses, clearRobotCopies, deliveryDateFor, isForward, reportLineChanges, reportPaymentDue, requestDay, reportToCrm, syncOrders, type OrderSyncDeps } from '../server/utils/orderSync'
import { runOrderSync } from '../server/utils/orderSyncRun'
import type { DealStage } from '../server/services/b24Orders'
import type { OrderStatusRowT } from '../shared/onec/schemas'

const g = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const NOW = new Date('2026-10-12T10:00:00Z')
const stages: DealStage[] = [
  { id: 'C9:NEW', name: 'Новая', sort: 10, semantics: 'process', categoryId: 9 },
  { id: 'C9:PREPARATION', name: 'Подтверждена', sort: 20, semantics: 'process', categoryId: 9 },
  { id: 'C9:ODD', name: 'Странная', sort: 25, semantics: 'unknown', categoryId: 9 },
  { id: 'C9:WON', name: 'Доставлена', sort: 30, semantics: 'success', categoryId: 9 },
  { id: 'C9:LOSE', name: 'Отменена', sort: 40, semantics: 'failure', categoryId: 9 },
]
const minskTueFri = [{ region: g(400), weekdays: [2, 5], cutoffDaysBefore: 1, cutoffMinutes: 16 * 60, arrivalFromMinutes: 600, arrivalToMinutes: 840, exceptions: [] }]
const draft = (n: number, over: Partial<OrderDraft> = {}): OrderDraft => ({
  requestId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, companyId: 7, contactId: 5, clientGuid: g(100), contractGuid: g(200),
  addressGuid: g(300), addressText: 'Минск, ул. 1', slot: { date: '2026-10-13', arrivalFrom: '2026-10-13T07:00:00.000Z', arrivalTo: '2026-10-13T11:00:00.000Z', cutoffAt: '2026-10-12T13:00:00.000Z' },
  items: [{ guid: g(1), sku: 'A', name: 'Товар', unit: 'шт', qty: 2, price: 5, vatRate: 20 }], total: 10, currency: 'BYN', comment: 'к', ...over,
})
const status = (s: OrderStatusRowT['status'], over: Partial<OrderStatusRowT> = {}): OrderStatusRowT =>
  ({ orderGuid: g(900).toUpperCase(), externalId: '501', number: 'ЛК-1', status: s, shipmentDate: null, changedAt: NOW.toISOString(), ...over })

describe('синхронизация заявок', () => {
  let db: DatabaseSync
  let deps: OrderSyncDeps & { b24: Record<string, ReturnType<typeof vi.fn>>, createOnecOrder: ReturnType<typeof vi.fn>, schedules: ReturnType<typeof vi.fn> }
  let stageOf: Record<number, string | null>
  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    migrate(db)
    createClientStore(db).save([{ guid: g(100), name: 'ООО «К»', unp: '', address: '', city: 'Минск', region: { guid: g(400), name: 'Минск' }, shipmentBlocked: false, managerEmail: '', contractGuid: g(200),
      deliveryAddresses: [{ guid: g(300), city: 'Минск', address: 'ул. 1' }], changedAt: NOW.toISOString(), deleted: false }])
    stageOf = {}
    deps = {
      orders: createOrderStore(db),
      clients: createClientStore(db),
      b24: {
        createDeal: vi.fn(async () => 501),
        stages: vi.fn(async () => stages),
        stagesOf: vi.fn(async () => []),
        dealStage: vi.fn(async (id: number) => (id in stageOf ? stageOf[id]! : 'C9:NEW')),
        moveDeal: vi.fn(async () => {}),
        comment: vi.fn(async () => {}),
        dealRowsForSync: vi.fn(async () => []),
        dealAmountForSync: vi.fn(async () => 0),
        dealAutoAmountForSync: vi.fn(async () => true),
        dealClosedForSync: vi.fn(async () => false),
        syncDealRows: vi.fn(async () => 'changed' as const),
        commentDealSync: vi.fn(async () => {}),
        hasDealSyncComment: vi.fn(async () => false),
        setPaymentDue: vi.fn(async (): Promise<'written' | 'skip' | 'nofield'> => 'written'),
        clearRobotCopy: vi.fn(async (): Promise<'cleared' | 'none' | 'open'> => 'none'),
      },
      createOnecOrder: vi.fn(async (o: { items: { itemGuid: string, qty: number, price: number }[] }) => ({ orderGuid: g(900).toUpperCase(), number: 'ЛК-1', status: 'new' as const, items: o.items.map(i => ({ itemGuid: i.itemGuid, price: i.price, reserved: i.qty })) })),
      schedules: vi.fn(async () => minskTueFri),
      now: () => NOW,
    }
  })
  const begin = (n: number, at: string) => deps.orders.begin(draft(n), 'h', at)
  const sent = (n: number, dealId: number) => {
    const row = begin(n, '2026-10-12T09:00:00Z')
    deps.orders.sent(row.id, dealId, '2026-10-12T09:00:00Z')
    return row.id
  }
  const confirmed = async (n = 1, dealId = 501) => {
    const id = sent(n, dealId)
    stageOf[dealId] = 'C9:PREPARATION'
    await syncOrders(deps)
    return id
  }

  describe('досылка', () => {
    it('старше минуты — досылается; моложе — нет; со сделкой — нет', async () => {
      begin(1, '2026-10-12T09:58:30Z')
      begin(2, '2026-10-12T09:59:30Z')
      sent(3, 777)
      expect(await syncOrders(deps)).toMatchObject({ resent: 1 })
      expect(deps.b24.createDeal.mock.calls[0]![0]).toMatchObject({ requestId: draft(1).requestId, title: 'Заявка ЛК №1: ООО «К»', total: 10 })
    })

    it('досылка: название компании из CRM, один запрос на компанию за прогон (#77)', async () => {
      begin(1, '2026-10-12T09:58:30Z')
      begin(2, '2026-10-12T09:58:00Z')
      deps.companyTitle = vi.fn(async () => 'Рога И Копыта')
      await syncOrders(deps)
      expect(deps.b24.createDeal).toHaveBeenCalledTimes(2)
      expect(deps.b24.createDeal.mock.calls.every(c => c[0].title.endsWith('Рога И Копыта'))).toBe(true)
      expect(deps.companyTitle).toHaveBeenCalledTimes(1)
    })

    it('отказ CRM — failed, заявка снова pending, пауза растёт', async () => {
      const row = begin(1, '2026-10-12T09:00:00Z')
      deps.b24.createDeal.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'AjaxError' }))
      expect(await syncOrders(deps)).toMatchObject({ resent: 0, failed: 1 })
      expect(deps.orders.byId(row.id)).toMatchObject({ status: 'pending', error: 'AjaxError', attempts: 1 })
      // Сразу следующий запуск не повторяет — пауза минута.
      await syncOrders(deps)
      expect(deps.b24.createDeal).toHaveBeenCalledTimes(1)
      // Через 70 с — повтор, снова отказ: пауза уже 2 минуты, через следующие 70 с повтора нет.
      let t = NOW.getTime() + 70_000
      deps.now = () => new Date(t)
      deps.b24.createDeal.mockRejectedValueOnce(new Error('503'))
      await syncOrders(deps)
      expect(deps.b24.createDeal).toHaveBeenCalledTimes(2)
      t += 70_000
      await syncOrders(deps)
      expect(deps.b24.createDeal).toHaveBeenCalledTimes(2)
      t += 60_000
      await syncOrders(deps)
      expect(deps.b24.createDeal).toHaveBeenCalledTimes(3)
      expect(resendPauseMs(1)).toBe(60_000)
      expect(resendPauseMs(3)).toBe(4 * 60_000)
      expect(resendPauseMs(30)).toBe(60 * 60_000)
    })

    it('свежий чужой захват (sending) не перехватывается', async () => {
      const row = begin(1, '2026-10-12T09:00:00Z')
      expect(deps.orders.claim(row.id, new Date('2026-10-12T09:59:30Z'))).toBe(true)
      await syncOrders(deps)
      expect(deps.b24.createDeal).not.toHaveBeenCalled()
    })
  })

  describe('подтверждение', () => {
    it('первая стадия — ждём; без ожидающих стадии не запрашиваются', async () => {
      await syncOrders(deps)
      expect(deps.b24.stages).not.toHaveBeenCalled()
      sent(1, 501)
      await syncOrders(deps)
      expect(deps.createOnecOrder).not.toHaveBeenCalled()
    })

    it('новый адрес (#124): заказ на запасной адрес партнёра, текст — в «Адрес доставки»', async () => {
      deps.clients.save([{ guid: g(100), name: 'К', unp: '1', address: '', city: 'Минск', region: null, shipmentBlocked: false, managerEmail: '', contract: null, deliveryAddresses: [{ guid: g(301), city: 'Минск', address: 'ул. 1' }], changedAt: NOW.toISOString(), deleted: false } as never])
      const row = deps.orders.begin(draft(1, { addressGuid: '', addressText: 'г. Брест, ул. Новая, 5' }), 'h', '2026-10-12T09:00:00Z')
      deps.orders.sent(row.id, 501, '2026-10-12T09:00:00Z')
      stageOf[501] = 'C9:PREPARATION'
      await syncOrders(deps)
      expect(deps.createOnecOrder.mock.calls[0]![0]).toMatchObject({ deliveryAddressGuid: g(301), deliveryAddressText: 'г. Брест, ул. Новая, 5' })
    })

    it('подтверждена — заказ в 1С с externalId = номер заявки ЛК (не ID сделки), один раз', async () => {
      const id = await confirmed()
      expect(deps.createOnecOrder).toHaveBeenCalledTimes(1)
      expect(deps.createOnecOrder.mock.calls[0]![0]).toMatchObject({
        externalId: String(id), clientGuid: g(100), contractGuid: g(200), deliveryAddressGuid: g(300), comment: 'к', items: [{ itemGuid: g(1), qty: 2, price: 5, vatRate: 20 }],
      })
      expect(deps.orders.byId(id)).toMatchObject({ status: 'new', onec_order_guid: g(900), onec_number: 'ЛК-1' })
      await syncOrders(deps)
      expect(deps.createOnecOrder).toHaveBeenCalledTimes(1)
      expect(deps.orders.setOnecOrder(id, g(901), 'X', 'new', { from: null, to: null }, NOW.toISOString())).toBe(false)
      expect(deps.orders.byId(id)!.onec_order_guid).toBe(g(900))
    })

    it('заказы в 1С выключены (OData без ONEC_ODATA_ORDERS) — подтверждённая ждёт, потом уходит', async () => {
      deps.onecOrders = false
      const id = await confirmed()
      expect(deps.createOnecOrder).not.toHaveBeenCalled()
      expect(deps.orders.byId(id)!.onec_order_guid).toBeNull()
      deps.onecOrders = true
      await syncOrders(deps)
      expect(deps.createOnecOrder).toHaveBeenCalledTimes(1)
    })

    it('дата доставки — на момент подтверждения: после отсечки — следующий рейс', async () => {
      // Отправлена до отсечки на вт 13-го, подтверждена в пн 12-го после 16:00 по Минску → пт 16-го.
      const late = new Date('2026-10-12T14:00:00Z')
      deps.now = () => late
      const id = sent(1, 501)
      stageOf[501] = 'C9:PREPARATION'
      await syncOrders(deps)
      expect(deps.createOnecOrder.mock.calls[0]![0].deliveryDate).toBe('2026-10-16')
      expect(deps.orders.byId(id)!.delivery_from).toBe('2026-10-16T07:00:00.000Z')
    })

    it('проиграна или удалена — отмена, в 1С ничего; неизвестная стадия — ждём', async () => {
      const lost = sent(1, 501)
      const gone = sent(2, 502)
      const odd = sent(3, 503)
      stageOf[501] = 'C9:LOSE'
      stageOf[502] = null
      stageOf[503] = 'C9:ODD'
      expect(await syncOrders(deps)).toMatchObject({ cancelled: 2 })
      expect(deps.createOnecOrder).not.toHaveBeenCalled()
      expect(deps.orders.byId(lost)!.status).toBe('cancelled')
      expect(deps.orders.byId(gone)!.status).toBe('cancelled')
      expect(deps.orders.byId(odd)!.status).toBe('sent')
    })

    it('очередь по кругу: молчащие сделки не держат новые', async () => {
      for (let i = 1; i <= 3; i++) sent(i, 500 + i)
      expect(deps.orders.awaitingConfirmation(2).map(r => r.id)).toEqual([1, 2])
      deps.orders.checked(1, '2026-10-12T10:00:00Z')
      deps.orders.checked(2, '2026-10-12T10:00:01Z')
      expect(deps.orders.awaitingConfirmation(2).map(r => r.id)).toEqual([3, 1])
      // Запуск отмечает проверенные — следующий начинает с давно не проверенных.
      await syncOrders(deps)
      expect(deps.orders.byId(3)!.checked_at).toBe(NOW.toISOString())
    })

    it('сбой 1С на одной заявке не держит другие; причина — в строке', async () => {
      const a = sent(1, 501)
      const b = sent(2, 502)
      stageOf[501] = stageOf[502] = 'C9:PREPARATION'
      deps.createOnecOrder.mockRejectedValueOnce(Object.assign(new Error('x'), { name: 'OnecError' }))
      expect(await syncOrders(deps)).toMatchObject({ ordered: 1, failed: 1 })
      expect(deps.orders.byId(a)).toMatchObject({ status: 'sent', error: 'OnecError' })
      expect(deps.orders.byId(b)!.status).toBe('new')
    })

    it('в воронке нет рабочих стадий — ждём человека, в 1С ничего', async () => {
      sent(1, 501)
      stageOf[501] = 'C9:WON'
      deps.b24.stages.mockResolvedValue(stages.filter(s => s.semantics !== 'process'))
      expect(await syncOrders(deps)).toMatchObject({ ordered: 0, cancelled: 0 })
      expect(deps.createOnecOrder).not.toHaveBeenCalled()
    })

    it('новая стадия своей воронки (кэш стадий старый) — ждём молча, это не чужая воронка', async () => {
      const id = sent(1, 501)
      stageOf[501] = 'C9:FRESH'
      expect(await syncOrders(deps)).toMatchObject({ ordered: 0, cancelled: 0 })
      expect(deps.b24.stagesOf).not.toHaveBeenCalled()
      expect(deps.orders.byId(id)!.error).toBeNull()
    })

    it('сделку унесли в чужую воронку: проиграна там — отмена; в работе — ждём с причиной в строке, 1С не трогаем', async () => {
      const lost = sent(1, 501)
      const away = sent(2, 502)
      stageOf[501] = 'C4:LOSE'
      stageOf[502] = 'C4:WORK'
      deps.b24.stagesOf = vi.fn(async (cat: number) => [
        { id: 'C4:WORK', name: 'В работе', sort: 10, semantics: 'process' as const, categoryId: cat },
        { id: 'C4:LOSE', name: 'Отказ', sort: 90, semantics: 'failure' as const, categoryId: cat },
      ])
      expect(await syncOrders(deps)).toMatchObject({ cancelled: 1, ordered: 0 })
      expect(deps.b24.stagesOf).toHaveBeenCalledWith(4)
      expect(deps.orders.byId(lost)!.status).toBe('cancelled')
      expect(deps.orders.byId(away)).toMatchObject({ status: 'sent', error: 'deal in another funnel: C4:WORK' })
      expect(deps.createOnecOrder).not.toHaveBeenCalled()
    })
  })

  describe('статусы 1С и сделка', () => {
    it('только по GUID, который ЛК записал; чужой GUID с тем же номером сделки не привязывается', async () => {
      const id = await confirmed()
      expect(applyOnecStatuses([status('shipped', { orderGuid: g(901) })], deps)).toBe(0)
      expect(applyOnecStatuses([status('shipped', { shipmentDate: '2026-10-16' })], deps)).toBe(1)
      expect(deps.orders.byId(id)).toMatchObject({ status: 'shipped', shipment_date: '2026-10-16', onec_order_guid: g(900) })
    })

    it('не сохраняет терминальный статус, когда отмена строк не проверена', async () => {
      const id = await confirmed()
      const old = deps.orders.byId(id)!.status
      expect(applyOnecStatuses([status('delivered', { statusUncertain: true })], deps)).toBe(0)
      expect(deps.orders.byId(id)!.status).toBe(old)
    })

    it('не применяет статус и состав чужого клиента при проверке OData', async () => {
      const id = await confirmed()
      const before = deps.orders.byId(id)!
      const row = status('delivered', { externalId: String(id), clientGuid: g(999), lines: [{ itemGuid: g(1), qty: 1, price: 1, total: 1, cancelled: false }] })
      expect(applyOnecStatuses([row], deps, { requireOwnership: true, skipLineStorage: true })).toBe(0)
      expect(deps.orders.byId(id)!.status).toBe(before.status)
      expect(deps.orders.byId(id)!.onec_lines).toBe(before.onec_lines)
      expect(applyOnecStatuses([{ ...row, clientGuid: g(100) }], deps, { requireOwnership: true, skipLineStorage: true })).toBe(1)
      expect(deps.orders.byId(id)!.onec_lines).toBe(before.onec_lines)
    })

    it('состав из 1С (2797): первый — без заметки, даже если отличается; правка — заметка в сделку один раз', async () => {
      const id = await confirmed()
      const row = deps.orders.byId(id)!
      const items = JSON.parse(row.items) as { guid: string, qty: number, price: number }[]
      const same = items.map(i => ({ itemGuid: i.guid, qty: i.qty, price: i.price, total: 1, cancelled: false }))
      applyOnecStatuses([status('new', { lines: same.map(l => ({ ...l, qty: l.qty + 5 })) })], deps)
      expect(deps.orders.byId(id)).toMatchObject({ lines_note: null })
      applyOnecStatuses([status('new', { lines: same })], deps)
      expect(deps.orders.byId(id)!.lines_note).toMatch(/^Заказ изменён в 1С/)
      expect(await reportLineChanges(deps)).toBe(1)
      expect(deps.orders.byId(id)!.onec_lines).toBeTruthy()
      deps.b24.comment.mockClear()
      applyOnecStatuses([status('new', { lines: [{ ...same[0]!, qty: same[0]!.qty + 1 }, ...same.slice(1)] })], deps)
      expect(deps.orders.byId(id)!.lines_note).toMatch(/^Заказ изменён в 1С: .*кол-во/)
      expect(await reportLineChanges(deps)).toBe(1)
      expect(deps.b24.commentDealSync).toHaveBeenCalledWith(501, draft(1).requestId, { companyId: 7, currency: 'BYN' }, expect.stringMatching(/^Заказ изменён в 1С/))
      expect(deps.orders.byId(id)!.lines_note).toBeNull()
      expect(await reportLineChanges(deps)).toBe(0)
    })

    it('изменение суммы строки 1С обновляет итог даже при прежней цене и количестве', async () => {
      const id = await confirmed()
      const line = { itemGuid: g(1), qty: 2, price: 5, total: 12, cancelled: false }
      applyOnecStatuses([status('new', { lines: [line] })], deps)
      expect(deps.orders.byId(id)!.onec_total).toBe(12)
      applyOnecStatuses([status('new', { lines: [{ ...line, total: 13 }] })], deps)
      expect(deps.orders.byId(id)!.onec_total).toBe(13)
    })
    it('сохраняет проверенный резерв между статусным обменом и следующим циклом товаров', async () => {
      const id = await confirmed()
      let cycle = 0
      const line = { itemGuid: g(1), qty: 2, price: 5, total: 12, netTotal: 10, vatAmount: 2, vatRate: 20, cancelled: false, lineNumber: '1', reservedQty: 1 }
      vi.stubGlobal('onecUnsupportedFlows', () => [])
      vi.stubGlobal('useOrderStore', () => deps.orders)
      vi.stubGlobal('useClientStore', () => deps.clients)
      vi.stubGlobal('useB24Orders', () => deps.b24)
      vi.stubGlobal('useDb', () => db)
      vi.stubGlobal('useCatalog', () => ({ item: () => ({ name: 'Товар', sku: '', unit: 'шт' }) }))
      vi.stubGlobal('useOnec', () => ({
        orderStatus: async () => ({ items: cycle === 0 || cycle === 2 ? [status('new', {
          externalId: String(id), clientGuid: g(100), reserveReadComplete: true,
          changedAt: new Date(NOW.getTime() + cycle * 1000).toISOString(),
          lines: cycle === 0 ? [line] : [{ ...line, reservedQty: undefined }],
        })] : [], nextPage: null }),
        completeOrderLines: async () => { if ([0, 2].includes(cycle++)) throw new Error('offline'); const { reservedQty: _reserved, ...fresh } = line; return [fresh] },
      }))
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        await runOrderSync()
        expect(deps.orders.byId(id)!.onec_lines).toBeNull()
        await runOrderSync()
        expect(JSON.parse(deps.orders.byId(id)!.onec_lines!)).toMatchObject([{ reservedQty: 1 }])
        await runOrderSync()
        await runOrderSync()
        expect(JSON.parse(deps.orders.byId(id)!.onec_lines!)[0]).not.toHaveProperty('reservedQty')
      }
      finally { log.mockRestore(); vi.unstubAllGlobals() }
    })

    it('только вперёд: старый статус не откатывает, закрытые не воскресают', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('shipped')], deps)
      expect(applyOnecStatuses([status('confirmed')], deps)).toBe(0)
      applyOnecStatuses([status('cancelled')], deps)
      expect(applyOnecStatuses([status('delivered')], deps)).toBe(0)
      expect(deps.orders.byId(id)!.status).toBe('cancelled')

      const sold = { itemGuid: g(1), qty: 1, price: 5, total: 6, cancelled: false, soldByCashReceipt: true }
      expect(applyOnecStatuses([status('delivered', { lines: [sold] })], deps)).toBe(1)
      expect(applyOnecStatuses([status('delivered', { lines: [sold] })], deps)).toBe(0)
      expect(deps.orders.byId(id)!.status).toBe('delivered')
      expect(isForward('sent', 'new')).toBe(true)
      expect(isForward('delivered', 'cancelled')).toBe(false)
    })

    it('в сделку: создание заказа, затем статусы; «доставлена» — стадия успеха; повтор не дублирует', async () => {
      await confirmed()
      expect(deps.b24.comment).toHaveBeenLastCalledWith(501, 'Заказ в 1С создан: № ЛК-1. Статус: Новая.')
      applyOnecStatuses([status('shipped', { shipmentDate: '2026-10-16' })], deps)
      await reportToCrm(deps, async () => stages)
      expect(deps.b24.comment).toHaveBeenLastCalledWith(501, 'Статус в 1С: В пути, отгрузка 2026-10-16.')
      expect(deps.b24.moveDeal).not.toHaveBeenCalled()
      applyOnecStatuses([status('delivered')], deps)
      await reportToCrm(deps, async () => stages)
      expect(deps.b24.moveDeal).toHaveBeenCalledWith(501, 'C9:WON', { cancelledIn1C: false })
      const calls = deps.b24.comment.mock.calls.length
      expect(await reportToCrm(deps, async () => stages)).toBe(0)
      expect(deps.b24.comment.mock.calls.length).toBe(calls)
    })

    it('не закрывает сделку до подтверждения её товарной части', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('delivered')], deps)
      deps.b24.moveDeal.mockClear()
      expect(await reportToCrm(deps, async () => stages, new Set())).toBe(0)
      expect(deps.b24.moveDeal).not.toHaveBeenCalled()
      expect(await reportToCrm(deps, async () => stages, new Set([id]))).toBe(1)
      expect(deps.b24.moveDeal).toHaveBeenCalledWith(501, 'C9:WON', expect.objectContaining({ cancelledIn1C: false, expectedCompanyId: 7, expectedCurrency: 'BYN' }))
    })

    it('не меняет стадию, если товары изменились после сверки', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('delivered')], deps)
      const rows = [{ PRODUCT_ID: 0, PRODUCT_NAME: 'Товар', PRICE: 12, PRICE_EXCLUSIVE: 10, PRICE_NETTO: 10, QUANTITY: 1, MEASURE_NAME: 'шт', TAX_RATE: 20, TAX_INCLUDED: 'N' as const, SORT: 10 }]
      deps.b24.dealRowsForSync.mockResolvedValueOnce([{ ...rows[0], QUANTITY: 2 }])
      deps.b24.dealAmountForSync.mockResolvedValue(12)
      deps.b24.moveDeal.mockClear()
      expect(await reportToCrm(deps, async () => stages, new Set([id]), { [id]: rows })).toBe(0)
      expect(deps.b24.moveDeal).not.toHaveBeenCalled()
      deps.b24.dealRowsForSync.mockResolvedValueOnce(rows)
      expect(await reportToCrm(deps, async () => stages, new Set([id]), { [id]: rows })).toBe(1)
      expect(deps.b24.moveDeal).toHaveBeenCalledOnce()
    })

    it('«Схема 1» (воронка C2): статус 1С двигает стадию только вперёд, закрытую сделку не трогает', async () => {
      const farmer: DealStage[] = [
        { id: 'C2:NEW', name: 'Проявил активность', sort: 20, semantics: 'process', categoryId: 2 },
        { id: 'C2:INIT', name: 'Покупка инициирована', sort: 30, semantics: 'process', categoryId: 2 },
        { id: 'C2:NEED', name: 'Потребность выявлена', sort: 40, semantics: 'process', categoryId: 2 },
        { id: 'C2:READY', name: 'Подготовлен к отгрузке', sort: 50, semantics: 'process', categoryId: 2 },
        { id: 'C2:SHIP', name: 'Отгружен', sort: 60, semantics: 'process', categoryId: 2 },
        { id: 'C2:WON', name: 'Сделка успешна', sort: 90, semantics: 'success', categoryId: 2 },
        { id: 'C2:REF', name: 'Разовый отказ', sort: 15, semantics: 'failure', categoryId: 2 },
      ]
      await confirmed()
      // Вперёд: «Покупка инициирована» → «Потребность выявлена».
      stageOf[501] = 'C2:INIT'
      applyOnecStatuses([status('confirmed')], deps)
      await reportToCrm(deps, async () => farmer)
      expect(deps.b24.moveDeal).toHaveBeenLastCalledWith(501, 'C2:NEED', { cancelledIn1C: false })
      // Не назад: менеджер уже на «Отгружен», 1С говорит «собран».
      deps.b24.moveDeal.mockClear()
      stageOf[501] = 'C2:SHIP'
      applyOnecStatuses([status('assembled')], deps)
      await reportToCrm(deps, async () => farmer)
      expect(deps.b24.moveDeal).not.toHaveBeenCalled()
      // Закрытую не трогаем: сделка уже успешна, 1С отменила.
      stageOf[501] = 'C2:WON'
      applyOnecStatuses([status('cancelled')], deps)
      await reportToCrm(deps, async () => farmer)
      expect(deps.b24.moveDeal).not.toHaveBeenCalled()
    })

    it('сбой CRM при сообщении не теряется: следующий запуск сообщает снова', async () => {
      deps.b24.comment.mockRejectedValueOnce(new Error('503'))
      const id = await confirmed()
      expect(deps.orders.byId(id)!.crm_status).toBeNull()
      await reportToCrm(deps, async () => stages)
      expect(deps.orders.byId(id)!.crm_status).toBe('new')
    })

    it('отмена в 1С — стадия провала; номер заказа из 1С обезврежен от BB', async () => {
      deps.createOnecOrder.mockResolvedValueOnce({ orderGuid: g(900), number: '[url=x]1[/url]', status: 'new' })
      await confirmed()
      expect(deps.b24.comment.mock.calls[0]![1]).toContain('［url=x］1［/url］')
      applyOnecStatuses([status('cancelled')], deps)
      await reportToCrm(deps, async () => stages)
      // ТЗ 08.12.2026: отмена из 1С — с причиной «Отменен менеджером в 1С».
      expect(deps.b24.moveDeal).toHaveBeenCalledWith(501, 'C9:LOSE', { cancelledIn1C: true })
    })

    it('отмена в 1С, а «Разовый отказ» у портала не провал — стадию двигаем, причину не пишем', async () => {
      // «Схема 1»: стадия отмены ищется по названию; администратор мог сделать её рабочей.
      const farm: DealStage[] = [
        { id: 'C2:ACT', name: 'Проявил активность', sort: 20, semantics: 'process', categoryId: 2 },
        { id: 'C2:INIT', name: 'Покупка инициирована', sort: 30, semantics: 'process', categoryId: 2 },
        { id: 'C2:REF', name: 'Разовый отказ', sort: 90, semantics: 'process', categoryId: 2 },
      ]
      await confirmed()
      stageOf[501] = 'C2:INIT'
      applyOnecStatuses([status('cancelled')], deps)
      await reportToCrm(deps, async () => farm)
      expect(deps.b24.moveDeal).toHaveBeenCalledWith(501, 'C2:REF', { cancelledIn1C: false })
    })

    it('дата после доставки записывается в сделку в том же цикле чтения 1С', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('delivered')], deps)
      await reportToCrm(deps, async () => stages)
      deps.b24.setPaymentDue.mockClear()
      vi.stubGlobal('onecUnsupportedFlows', () => [])
      vi.stubGlobal('useOrderStore', () => deps.orders)
      vi.stubGlobal('useClientStore', () => deps.clients)
      vi.stubGlobal('useB24Orders', () => deps.b24)
      vi.stubGlobal('useDb', () => db)
      vi.stubGlobal('useOnec', () => ({
        orderStatus: vi.fn(async () => ({
          items: [status('delivered', { paymentDue: '2027-01-15' })],
          nextPage: null,
        })),
      }))
      try {
        const result = await runOrderSync()
        expect(result.statusRun).toBe('done')
        expect(deps.b24.setPaymentDue).toHaveBeenCalledWith(501, '2027-01-15', expect.any(String))
        expect(deps.orders.byId(id)!.payment_due_crm).toBe('2027-01-15')
      }
      finally {
        vi.unstubAllGlobals()
      }
    })
    it('дата после доставки повторно отправляется после сбоя Битрикс24', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('delivered')], deps)
      await reportToCrm(deps, async () => stages)
      deps.b24.setPaymentDue.mockRejectedValueOnce(new Error('503'))
      vi.stubGlobal('onecUnsupportedFlows', () => [])
      vi.stubGlobal('useOrderStore', () => deps.orders)
      vi.stubGlobal('useClientStore', () => deps.clients)
      vi.stubGlobal('useB24Orders', () => deps.b24)
      vi.stubGlobal('useDb', () => db)
      vi.stubGlobal('useOnec', () => ({
        orderStatus: vi.fn(async () => ({
          items: [status('delivered', { paymentDue: '2027-01-15' })],
          nextPage: null,
        })),
      }))
      try {
        await runOrderSync()
        expect(deps.orders.byId(id)!.payment_due_crm).toBeNull()
        await runOrderSync()
        expect(deps.orders.byId(id)!.payment_due_crm).toBe('2027-01-15')
        expect(deps.b24.setPaymentDue).toHaveBeenCalledTimes(2)
      }
      finally {
        vi.unstubAllGlobals()
      }
    })
    it('не отправляет прежнюю дату при неоднозначной реализации, затем передаёт уточнённую', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('delivered', { paymentDue: '2027-01-10' })], deps)
      expect(deps.orders.byId(id)!.payment_due).toBe('2027-01-10')
      applyOnecStatuses([status('delivered', { paymentDueUncertain: true })], deps)
      expect(deps.orders.byId(id)!.payment_due).toBeNull()
      expect(await reportPaymentDue(deps)).toBe(0)
      expect(deps.b24.setPaymentDue).not.toHaveBeenCalled()
      applyOnecStatuses([status('delivered', { paymentDue: '2027-01-15' })], deps)
      expect(await reportPaymentDue(deps)).toBe(1)
      expect(deps.b24.setPaymentDue).toHaveBeenCalledWith(501, '2027-01-15', expect.any(String))
    })
    it('дата платежа из 1С → сделке, только отгруженной; поменялась — перепишем; сбой — повтор', async () => {
      const id = await confirmed()
      // Подтверждена, дата уже есть — рано: в сделку только при «В пути» и дальше.
      applyOnecStatuses([status('confirmed', { paymentDue: '2026-12-20' })], deps)
      expect(deps.orders.byId(id)!.payment_due).toBe('2026-12-20')
      expect(await reportPaymentDue(deps)).toBe(0)
      applyOnecStatuses([status('shipped', { paymentDue: '2026-12-21' })], deps)
      deps.b24.setPaymentDue.mockRejectedValueOnce(new Error('503'))
      expect(await reportPaymentDue(deps)).toBe(0)
      expect(await reportPaymentDue(deps)).toBe(1)
      expect(deps.b24.setPaymentDue).toHaveBeenLastCalledWith(501, '2026-12-21', expect.any(String))
      expect(await reportPaymentDue(deps)).toBe(0)
      // Без даты в строке 1С прежняя не стирается; новая — уходит снова.
      applyOnecStatuses([status('shipped')], deps)
      expect(deps.orders.byId(id)!.payment_due).toBe('2026-12-21')
      applyOnecStatuses([status('shipped', { paymentDue: '2026-12-25' })], deps)
      expect(await reportPaymentDue(deps)).toBe(1)
      // Поля на портале нет — не отмечаем: появится поле — допишем.
      applyOnecStatuses([status('shipped', { paymentDue: '2026-12-26' })], deps)
      deps.b24.setPaymentDue.mockResolvedValueOnce('nofield')
      expect(await reportPaymentDue(deps)).toBe(0)
      expect(deps.orders.byId(id)!.payment_due_crm).toBe('2026-12-25')
      // Сделка уже не наша или удалена — отмечаем и больше не пишем.
      deps.b24.setPaymentDue.mockResolvedValueOnce('skip')
      expect(await reportPaymentDue(deps)).toBe(0)
      expect(deps.orders.byId(id)!.payment_due_crm).toBe('2026-12-26')
    })

    it('копия сделки роботом: ищем после закрытия заявки, «нет» через час — больше не ищем', async () => {
      const id = await confirmed()
      // Открытая заявка — не ищем.
      await clearRobotCopies(deps, NOW)
      expect(deps.b24.clearRobotCopy).not.toHaveBeenCalled()
      applyOnecStatuses([status('cancelled')], deps)
      const closed = Date.parse(deps.orders.byId(id)!.updated_at)
      await clearRobotCopies(deps, new Date(closed + 60_000))
      expect(deps.b24.clearRobotCopy).toHaveBeenLastCalledWith(501)
      expect(deps.orders.byId(id)!.copy_done).toBe(0)
      // Сделку ещё не закрыли в портале — тоже ждём, но не дольше часа.
      deps.b24.clearRobotCopy.mockResolvedValueOnce('open')
      await clearRobotCopies(deps, new Date(closed + 30 * 60_000))
      expect(deps.orders.byId(id)!.copy_done).toBe(0)
      // Сделку в портале закроют позже часа — ждём: копия появится только после закрытия.
      deps.b24.clearRobotCopy.mockResolvedValueOnce('open')
      await clearRobotCopies(deps, new Date(closed + 61 * 60_000))
      expect(deps.orders.byId(id)!.copy_done).toBe(0)
      // Час прошёл, копии нет — хватит.
      await clearRobotCopies(deps, new Date(closed + 61 * 60_000))
      expect(deps.orders.byId(id)!.copy_done).toBe(1)
      deps.b24.clearRobotCopy.mockClear()
      await clearRobotCopies(deps, new Date(closed + 62 * 60_000))
      expect(deps.b24.clearRobotCopy).not.toHaveBeenCalled()
    })

    it('начинает окно копии до комментария, даже если лента недоступна', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('delivered')], deps)
      const previous = Date.parse(deps.orders.byId(id)!.updated_at)
      deps.now = () => new Date(previous + 26 * 60 * 60_000)
      deps.orders.copyDone(id)
      deps.b24.comment.mockRejectedValueOnce(new Error('offline'))
      const log = vi.spyOn(console, 'error').mockImplementation(() => {})
      try {
        expect(await reportToCrm(deps, async () => stages)).toBe(0)
        expect(deps.orders.byId(id)).toMatchObject({ copy_done: 0, updated_at: deps.now().toISOString() })
        await clearRobotCopies(deps, new Date(deps.now().getTime() + 2 * 60_000))
        expect(deps.orders.byId(id)!.copy_done).toBe(0)
      }
      finally { log.mockRestore() }
    })

    it('даёт роботу окно очистки после задержанного закрытия сделки', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('delivered')], deps)
      const originalClose = Date.parse(deps.orders.byId(id)!.updated_at)
      deps.now = () => new Date(originalClose + 26 * 60 * 60_000)
      await reportToCrm(deps, async () => stages)
      expect(deps.orders.byId(id)!.updated_at).toBe(deps.now().toISOString())
      deps.b24.clearRobotCopy.mockResolvedValueOnce('cleared')
      expect(await clearRobotCopies(deps, new Date(deps.now().getTime() + 60_000))).toBe(1)
      expect(deps.orders.byId(id)!.copy_done).toBe(1)
    })

    it('копия найдена и очищена — заявка отмечена сразу; сбой CRM — повтор', async () => {
      const id = await confirmed()
      applyOnecStatuses([status('delivered')], deps)
      const closed = Date.parse(deps.orders.byId(id)!.updated_at)
      deps.b24.clearRobotCopy.mockRejectedValueOnce(new Error('503'))
      expect(await clearRobotCopies(deps, new Date(closed + 60_000))).toBe(0)
      expect(deps.orders.byId(id)!.copy_done).toBe(0)
      deps.b24.clearRobotCopy.mockResolvedValueOnce('cleared')
      expect(await clearRobotCopies(deps, new Date(closed + 120_000))).toBe(1)
      expect(deps.orders.byId(id)!.copy_done).toBe(1)
    })
  })

  it('дата доставки — день рейса по Минску; без рейса — завтра по Минску', () => {
    expect(deliveryDateFor('2026-10-13T22:30:00.000Z', NOW)).toBe('2026-10-14')
    expect(deliveryDateFor(null, new Date('2026-10-12T22:00:00Z'))).toBe('2026-10-14')
  })
})

describe('причина ошибки 1С в журнале (стенд 2026-10-27: «OnecError» без причины не чинится)', () => {
  it('у ошибки 1С — вид, статус и текст; у прочих — только класс', async () => {
    const { errKind } = await import('../server/utils/orderSync')
    const { OnecError } = await import('../server/services/onec')
    expect(errKind(new OnecError('contract', '1C OData order:\n delivery address not found'))).toBe('OnecError(contract): 1C OData order: delivery address not found')
    expect(errKind(new OnecError('http', 'x', 400))).toBe('OnecError(http 400): x')
    expect(errKind(new TypeError('секрет'))).toBe('TypeError')
  })
})

describe('requestDay', () => {
  it('день заявки по Минску: поздний вечер UTC — уже следующий день', () => {
    expect(requestDay('2026-11-25T10:00:00.000Z')).toBe('2026-11-25')
    expect(requestDay('2026-11-25T22:30:00.000Z')).toBe('2026-11-26')
    expect(requestDay('не дата')).toBeUndefined()
  })
})
