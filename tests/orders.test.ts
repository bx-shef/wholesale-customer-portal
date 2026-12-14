import { readFileSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { migrate } from '../server/db/sqlite'
import { createCatalogStore } from '../server/utils/catalog'
import { createClientStore } from '../server/utils/clients'
import { ordersPage } from '../shared/orderList'
import { cityInText, cleanNewAddress, createOrderStore, parseCartLines, quoteCart, SENDING_STALE_MS, submitOrder, type SubmitDeps } from '../server/utils/orders'
import { createB24Orders, DEAL_ORIGINATOR, FUNNEL_TTL_MS } from '../server/services/b24Orders'
import { createRateLimiter } from '../server/utils/rateLimit'
import { formatSlot, nextDelivery, parseDates, parseTime, parseWeekdays, type TripSchedule } from '../shared/delivery'
import { isUnavailableProblem, addressLine, isValidQty, neutralizeBb, normalizeQty, roundQty } from '../shared/cart'
import type { ClientT, ItemT, PriceT } from '../shared/onec/schemas'

const at = '2026-10-01T00:00:00Z'
const g = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const item = (n: number, over: Partial<ItemT> = {}): ItemT => ({
  guid: g(n), sku: `SKU-${n}`, name: `Товар ${n}`, sectionGuid: g(900), brand: 'Acme', unit: 'шт', packQty: 1, minQty: 1,
  description: '', properties: {}, images: [], analogs: [], changedAt: at, deleted: false, ...over,
})
const client = (over: Partial<ClientT> = {}): ClientT => ({
  guid: g(100), name: 'ООО «Клиент»', unp: '1', address: '', city: 'Минск', region: { guid: g(400), name: 'Минск' }, shipmentBlocked: false, managerEmail: '', contract: { guid: g(200), number: 'ОПТ-1', date: '2026-01-01', priceTypeGuid: g(201), paymentDelayDays: 0, creditLimit: 0, debt: 0, currency: 'BYN' },
  deliveryAddresses: [{ guid: g(300), city: 'Минск', address: 'ул. Строителей, 1' }], changedAt: at, deleted: false, ...over,
})
const REQ = '11111111-1111-4111-8111-111111111111'
const ok = { status: 'ok' as const, clientGuid: g(100) }
const priceOf = (guid: string, price: number): PriceT => ({ itemGuid: guid, price, currency: 'BYN', vatRate: 20 })

describe('правила корзины', () => {
  it('количество — кратно упаковке и не меньше минимума', () => {
    expect(normalizeQty(7, 5, 5)).toBe(10)
    expect(normalizeQty(1, 1, 3)).toBe(3)
    expect(normalizeQty(0.3, 0.1, 0.1)).toBe(0.3)
    expect(isValidQty(10, 5, 5)).toBe(true)
    expect(isValidQty(7, 5, 5)).toBe(false)
    expect(isValidQty(0.3, 0.1, 0.1)).toBe(true)
    expect(isValidQty(Number.NaN, 1, 1)).toBe(false)
    // Целые тысячные: большое количество с дробной упаковкой не получает лишнюю упаковку.
    expect(normalizeQty(999999.999, 0.001, 0.001)).toBe(999999.999)
    expect(roundQty(0.1 + 0.2)).toBe(0.3)
  })

  it('разбор корзины: мусор отбрасывается, повторы складываются', () => {
    expect(parseCartLines({ items: [{ guid: g(1).toUpperCase(), qty: 2 }, { guid: g(1), qty: 3 }, { guid: 'x', qty: 1 }, { guid: g(2), qty: -1 }, { guid: g(3), qty: 'a' }] }))
      .toEqual([{ guid: g(1), qty: 5 }])
    expect(parseCartLines({ items: 'no' })).toEqual([])
    expect(parseCartLines({ items: Array.from({ length: 500 }, (_, i) => ({ guid: g(i + 1), qty: 1 })) }).length).toBe(200)
    expect(parseCartLines({ items: [{ guid: g(1), qty: 1e6 + 1 }] })).toEqual([])
    expect(parseCartLines({ items: [{ guid: g(1), qty: 0.1 }, { guid: g(1), qty: 0.2 }] })).toEqual([{ guid: g(1), qty: 0.3 }])
  })

  it('адрес одной строкой — без повтора города', () => {
    expect(addressLine('Минск', 'г. Минск, ул. Строителей, 10')).toBe('г. Минск, ул. Строителей, 10')
    expect(addressLine('Минск', 'ул. Строителей, 1')).toBe('Минск, ул. Строителей, 1')
  })

  it('BB-коды комментария клиента обезврежены', () => {
    expect(neutralizeBb('[url=http://x]клик[/url]')).toBe('［url=http://x］клик［/url］')
  })
})

describe('расписание рейсов', () => {
  const minsk: TripSchedule = { region: 'Минск', weekdays: [2, 5], cutoffDaysBefore: 1, cutoffMinutes: 16 * 60, arrivalFromMinutes: 10 * 60, arrivalToMinutes: 14 * 60, exceptions: [] }
  // 2026-10-12 — понедельник. Время по Минску = UTC+3.
  const at = (iso: string) => new Date(iso)

  it('разбор полей «Рейсов»', () => {
    expect(parseWeekdays('пн, Ср; пятница 9 7')).toEqual([1, 3, 5, 7])
    expect(parseTime('16:00')).toBe(960)
    expect(parseTime('9.30')).toBe(570)
    expect(parseTime('25:00')).toBeNull()
    expect(parseDates('2026-11-07, 25.12.2026 мусор')).toEqual(['2026-11-07', '2026-12-25'])
  })

  it('до отсечки — ближайший рейс; после — следующий', () => {
    // Вторник 13-го, отсечка — пн 12-го 16:00 по Минску = 13:00 UTC.
    expect(nextDelivery([minsk], 'минск', at('2026-10-12T12:59:00Z'))).toMatchObject({ date: '2026-10-13', arrivalFrom: '2026-10-13T07:00:00.000Z', arrivalTo: '2026-10-13T11:00:00.000Z', cutoffAt: '2026-10-12T13:00:00.000Z' })
    expect(nextDelivery([minsk], 'Минск', at('2026-10-12T13:00:00Z'))?.date).toBe('2026-10-16')
  })

  it('исключение пропускает рейс; другой город и пустое расписание — null', () => {
    expect(nextDelivery([{ ...minsk, exceptions: ['2026-10-13'] }], 'Минск', at('2026-10-12T08:00:00Z'))?.date).toBe('2026-10-16')
    expect(nextDelivery([minsk], 'Брест', at('2026-10-12T08:00:00Z'))).toBeNull()
    expect(nextDelivery([{ ...minsk, weekdays: [] }], 'Минск', at('2026-10-12T08:00:00Z'))).toBeNull()
  })

  it('город — без регистра и с ё = е; из двух расписаний — раньше приезжающее', () => {
    const fast = { ...minsk, region: 'Солигорск', weekdays: [4], cutoffDaysBefore: 0 }
    const slow = { ...minsk, region: 'Солигорск', weekdays: [6] }
    expect(nextDelivery([slow, fast], 'солигорск', at('2026-10-12T08:00:00Z'))?.date).toBe('2026-10-15')
    expect(nextDelivery([{ ...minsk, region: 'Берёза' }], 'береза', at('2026-10-12T08:00:00Z'))?.date).toBe('2026-10-13')
  })

  it('поздний вечер по Минску — уже следующий день, а не по UTC', () => {
    // 23:30 по Минску вт 13-го = 20:30 UTC: рейс «в тот же день» с отсечкой 0 дней уже недоступен.
    const sameDay = { ...minsk, weekdays: [2, 3], cutoffDaysBefore: 0, cutoffMinutes: 23 * 60 + 59 }
    expect(nextDelivery([sameDay], 'Минск', at('2026-10-13T20:30:00Z'))?.date).toBe('2026-10-13')
    expect(nextDelivery([sameDay], 'Минск', at('2026-10-13T21:00:00Z'))?.date).toBe('2026-10-14')
  })

  it('подпись как в спецификации', () => {
    expect(formatSlot({ arrivalFrom: '2026-10-16T07:00:00.000Z', arrivalTo: '2026-10-16T11:00:00.000Z' })).toBe('пт, 16 октября, 10:00–14:00')
  })
})

describe('лимит частоты', () => {
  it('резервирует сразу, возвращается при отказе, окно скользит', () => {
    let t = 0
    const l = createRateLimiter(2, 1000, () => t)
    expect([l.take('a'), l.take('a'), l.take('a')]).toEqual([true, true, false])
    expect(l.take('b')).toBe(true)
    l.release('a')
    expect(l.take('a')).toBe(true)
    t = 1001
    expect(l.take('a')).toBe(true)
  })
})

describe('заявка', () => {
  let deps: SubmitDeps & { b24: { createDeal: ReturnType<typeof vi.fn> }, schedules: ReturnType<typeof vi.fn> }
  let db: DatabaseSync
  beforeEach(() => {
    db = new DatabaseSync(':memory:')
    migrate(db)
    const store = createCatalogStore(db)
    store.saveCatalog([], [item(1, { packQty: 5, minQty: 5 }), item(2), item(3)])
    store.saveStock([1, 2].map(n => ({ itemGuid: g(n), warehouseGuid: g(500), warehouseName: 'Склад', available: 100, changedAt: at })))
    const clients = createClientStore(db)
    clients.save([client()])
    deps = {
      store, clients, orders: createOrderStore(db),
      b24: { createDeal: vi.fn(async () => 501) },
      schedules: vi.fn(async () => [{ region: g(400), weekdays: [3], cutoffDaysBefore: 1, cutoffMinutes: 16 * 60, arrivalFromMinutes: 10 * 60, arrivalToMinutes: 14 * 60, exceptions: [] }]),
      prices: vi.fn(async (_c: string, items: string[]) => new Map(items.map(i => [i, priceOf(i, i === g(1) ? 2.5 : 10)]))),
      now: () => new Date('2026-10-12T10:00:00Z'),
    }
  })
  const session = { companyId: 7, contactId: 5 }
  const input = (over = {}) => ({ requestId: REQ, lines: [{ guid: g(1), qty: 10 }, { guid: g(2), qty: 3 }], addressGuid: g(300), comment: 'позвоните [b]заранее[/b]', ...over })

  it('расчёт: цены с сервера, итог, неверная кратность и неизвестный товар — проблемы', async () => {
    const q = await quoteCart([{ guid: g(1), qty: 7 }, { guid: g(2), qty: 2 }, { guid: g(9), qty: 1 }], deps.store, ok, deps.prices)
    expect(q.lines.map(l => l.problem)).toEqual(['bad_qty', null, 'not_found'])
    expect(q.lines[0]!.suggestedQty).toBe(10)
    expect(q.ok).toBe(false)
    const good = await quoteCart([{ guid: g(1), qty: 10 }, { guid: g(2), qty: 3 }], deps.store, ok, deps.prices)
    expect(good).toMatchObject({ ok: true, total: 66, currency: 'BYN' })
    expect(good.lines.map(l => l.grossPrice)).toEqual([3, 12])
  })

  it('минимальная сумма соглашения: итог меньше — заявку не пускаем, ровно или больше — можно', async () => {
    const lines = [{ guid: g(1), qty: 10 }, { guid: g(2), qty: 3 }]
    expect(await quoteCart(lines, deps.store, ok, deps.prices, 'stock', 66.01)).toMatchObject({ ok: false, total: 66, minOrderSum: 66.01 })
    expect(await quoteCart(lines, deps.store, ok, deps.prices, 'stock', 66)).toMatchObject({ ok: true, minOrderSum: 66 })
    expect(await quoteCart(lines, deps.store, ok, deps.prices)).toMatchObject({ ok: true, minOrderSum: 0 })
  })

  it('товара нет в наличии — строка с проблемой, заявку не пускаем', async () => {
    const q = await quoteCart([{ guid: g(2), qty: 1 }, { guid: g(3), qty: 1 }], deps.store, ok, deps.prices)
    expect(q.lines.map(l => l.problem)).toEqual([null, 'out_of_stock'])
    expect(q.ok).toBe(false)
    // Недоступная строка в итог не входит (#153): итог — как у одной доступной.
    const alone = await quoteCart([{ guid: g(2), qty: 1 }], deps.store, ok, deps.prices)
    expect(q.total).toBe(alone.total)
  })

  it('остаток меньше минимальной партии — не «нет в наличии» и не недоступна (#153)', async () => {
    deps.store.saveStock([{ itemGuid: g(1), warehouseGuid: g(500), warehouseName: 'Склад', available: 3, changedAt: at }])
    const q = await quoteCart([{ guid: g(1), qty: 5 }], deps.store, ok, deps.prices)
    expect(q.lines[0]!.problem).toBe('below_min')
    expect(isUnavailableProblem(q.lines[0]!.problem)).toBe(false)
    expect(q.ok).toBe(false)
    const none = await quoteCart([{ guid: g(3), qty: 1 }], deps.store, ok, deps.prices)
    expect(none.lines[0]!.problem).toBe('out_of_stock')
  })

  it('валюта — только по доступным строкам (#153)', async () => {
    deps.prices = vi.fn(async (_c: string, items: string[]) => new Map(items.map(i => [i, { ...priceOf(i, 10), currency: i === g(3) ? 'RUB' : 'BYN' }])))
    const q = await quoteCart([{ guid: g(2), qty: 1 }, { guid: g(3), qty: 1 }], deps.store, ok, deps.prices)
    expect(q.lines.map(l => l.problem)).toEqual([null, 'out_of_stock'])
    expect(q.currency).toBe('BYN')
  })

  it('ORDER_STOCK_MODE: stock — не больше наличия, over — больше можно, any — и то, чего нет', async () => {
    const strict = await quoteCart([{ guid: g(1), qty: 110 }], deps.store, ok, deps.prices)
    expect(strict.lines[0]).toMatchObject({ problem: 'over_stock', suggestedQty: 100 })
    expect(strict.ok).toBe(false)
    expect((await quoteCart([{ guid: g(1), qty: 100 }], deps.store, ok, deps.prices)).lines[0]!.problem).toBeNull()
    expect((await quoteCart([{ guid: g(1), qty: 110 }], deps.store, ok, deps.prices, 'over')).lines[0]!.problem).toBeNull()
    expect((await quoteCart([{ guid: g(3), qty: 1 }], deps.store, ok, deps.prices, 'over')).lines[0]!.problem).toBe('out_of_stock')
    expect((await quoteCart([{ guid: g(3), qty: 1 }], deps.store, ok, deps.prices, 'any')).lines[0]!.problem).not.toBe('out_of_stock')
  })

  it('новый адрес доставки (#124): заявка уходит, в сделке — пометка для менеджера; короткий — отказ', async () => {
    const r = await submitOrder(session, ok, input({ addressGuid: '', newAddress: '  г. Брест,   ул. Новая, 5 ' }), deps)
    expect(r).toMatchObject({ ok: true })
    expect(deps.b24.createDeal.mock.calls[0]![0].comments).toContain('Новый адрес доставки (нет в 1С, внесите его в карточку партнёра): г. Брест, ул. Новая, 5')
    const bad = await submitOrder(session, ok, input({ requestId: '00000000-0000-4000-8000-000000000999', addressGuid: '', newAddress: 'Бр' }), deps)
    expect(bad).toMatchObject({ ok: false, status: 400, error: 'bad_address' })
  })

  it('город нового адреса находится в графике целым словом', () => {
    const sch = [{ region: 'Брест', weekdays: [1], cutoffDaysBefore: 1, cutoffMinutes: 1439, arrivalFromMinutes: 0, arrivalToMinutes: 0, exceptions: [] }]
    expect(cityInText(sch, 'г. Брест, ул. Новая, 5')).toBe('Брест')
    expect(cityInText(sch, 'Брестская обл., Дрогичин')).toBeNull()
    expect(cleanNewAddress('ab')).toBeNull()
  })

  it('без цены договора заявка не уходит', async () => {
    deps.prices = vi.fn(async () => new Map([[g(1), priceOf(g(1), 2.5)]]))
    const r = await submitOrder(session, ok, input(), deps)
    expect(r).toMatchObject({ ok: false, status: 422, error: 'cart_invalid' })
    expect(deps.b24.createDeal).not.toHaveBeenCalled()
  })

  it('уходит сделкой: компания и контакт из сессии, итог с сервера, комментарий обезврежен', async () => {
    const r = await submitOrder(session, ok, input(), deps)
    expect(r).toMatchObject({ ok: true, dealId: 501, deliveryFrom: '2026-10-14T07:00:00.000Z', deliveryTo: '2026-10-14T11:00:00.000Z' })
    const deal = deps.b24.createDeal.mock.calls[0]![0]
    expect(deal).toMatchObject({ requestId: REQ, companyId: 7, contactId: 5, total: 66, currency: 'BYN' })
    expect(deal.comments).toContain('［b］заранее［/b］')
    expect(deal.comments).toContain('Ближайший рейс: ср, 14 октября, 10:00–14:00')
    expect(deal.rows).toEqual([
      { name: 'Товар 1 (SKU-1)', price: 2.5, qty: 10, unit: 'шт', vatRate: 20 },
      { name: 'Товар 2 (SKU-2)', price: 10, qty: 3, unit: 'шт', vatRate: 20 },
    ])
    expect(deps.orders.list(7)).toMatchObject([{ status: 'sent', total: 66, address: 'Минск, ул. Строителей, 1' }])
  })

  it('товар без артикула — название без пустых скобок (08.12.2026)', async () => {
    createCatalogStore(db).saveCatalog([], [item(1, { packQty: 5, minQty: 5, sku: '' }), item(2), item(3)])
    await submitOrder(session, ok, input(), deps)
    expect(deps.b24.createDeal.mock.calls[0]![0].rows.map((r: { name: string }) => r.name)).toEqual(['Товар 1', 'Товар 2 (SKU-2)'])
  })

  it('сделка подписана названием компании из CRM, а не именем клиента из 1С (#77)', async () => {
    deps.companyTitle = vi.fn(async (id: number) => (id === 7 ? 'Рога И Копыта' : null))
    await submitOrder(session, ok, input(), deps)
    expect(deps.b24.createDeal.mock.calls[0]![0].title).toBe('Заявка ЛК №1: Рога И Копыта')
  })

  it('повтор с тем же requestId — та же заявка, вторая сделка не создаётся', async () => {
    const a = await submitOrder(session, ok, input(), deps)
    const b = await submitOrder(session, ok, input(), deps)
    expect(b).toEqual(a)
    expect(deps.b24.createDeal).toHaveBeenCalledTimes(1)
    expect(deps.orders.list(7).length).toBe(1)
  })

  it('сбой CRM: черновик остаётся, повтор дошлёт ту же заявку', async () => {
    deps.b24.createDeal.mockRejectedValueOnce(new Error('503'))
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ ok: false, status: 503 })
    expect(deps.orders.list(7)[0]).toMatchObject({ status: 'pending' })
    expect((db.prepare('SELECT error FROM order_request').get() as { error: string }).error).toBe('Error')
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ ok: true, dealId: 501 })
    expect(deps.orders.list(7).length).toBe(1)
  })

  it('чужой requestId не открывает чужую заявку; «Мои заявки» — только своей компании', async () => {
    await submitOrder(session, ok, input(), deps)
    expect(await submitOrder({ companyId: 8, contactId: 6 }, ok, input(), deps)).toMatchObject({ ok: false, status: 400 })
    expect(deps.orders.list(8)).toEqual([])
  })

  it('адрес — только из адресов своего клиента; нет договора — 409; CRM недоступна — 503', async () => {
    expect(await submitOrder(session, ok, input({ addressGuid: g(301) }), deps)).toMatchObject({ error: 'bad_address' })
    expect(await submitOrder(session, { status: 'no-contract' }, input(), deps)).toMatchObject({ status: 409, error: 'no_contract' })
    expect(await submitOrder(session, { status: 'unavailable' }, input(), deps)).toMatchObject({ status: 503 })
    createClientStore(db).save([client({ contract: null })])
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ status: 409, error: 'no_contract' })
  })

  it('рейс не нашёлся или «Рейсы» недоступны — заявка всё равно уходит', async () => {
    deps.schedules.mockRejectedValueOnce(new Error('503'))
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ ok: true, deliveryFrom: null })
    expect(deps.b24.createDeal.mock.calls[0]![0].comments).toContain('согласуйте дату')
  })

  it('два одновременных запроса с одним requestId — одна сделка', async () => {
    let release!: (v: number) => void
    deps.b24.createDeal.mockImplementationOnce(() => new Promise<number>((r) => { release = r }))
    const first = submitOrder(session, ok, input(), deps)
    await new Promise(r => setTimeout(r, 0))
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ ok: false, status: 409, error: 'in_progress' })
    release(501)
    expect(await first).toMatchObject({ ok: true, dealId: 501 })
    expect(deps.b24.createDeal).toHaveBeenCalledTimes(1)
  })

  it('зависшая попытка протухает: повтор после SENDING_STALE_MS дошлёт заявку', async () => {
    let t = new Date('2026-10-12T10:00:00Z').getTime()
    deps.now = () => new Date(t)
    deps.b24.createDeal.mockImplementationOnce(() => new Promise<number>(() => {}))
    void submitOrder(session, ok, input(), deps)
    await new Promise(r => setTimeout(r, 0))
    t += SENDING_STALE_MS + 1
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ ok: true, dealId: 501 })
  })

  it('повтор после сбоя берёт сохранённую строку: новые цены 1С в сделку не попадают', async () => {
    deps.b24.createDeal.mockRejectedValueOnce(new Error('503'))
    await submitOrder(session, ok, input(), deps)
    deps.prices = vi.fn(async (_c: string, items: string[]) => new Map(items.map(i => [i, priceOf(i, 99)])))
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ ok: true })
    expect(deps.b24.createDeal.mock.calls[1]![0]).toMatchObject({ total: 66 })
    expect(deps.b24.createDeal.mock.calls[1]![0].rows.map((r: { price: number }) => r.price)).toEqual([2.5, 10])
    expect(deps.orders.list(7)[0]!.total).toBe(66)
  })

  it('та же заявка с правкой: до сделки — черновик обновляется; после — 409, это новая заявка', async () => {
    deps.b24.createDeal.mockRejectedValueOnce(new Error('503'))
    await submitOrder(session, ok, input(), deps)
    expect(await submitOrder(session, ok, input({ lines: [{ guid: g(2), qty: 4 }] }), deps)).toMatchObject({ ok: true })
    expect(deps.b24.createDeal.mock.calls[1]![0].rows).toEqual([{ name: 'Товар 2 (SKU-2)', price: 10, qty: 4, unit: 'шт', vatRate: 20 }])
    expect(deps.orders.list(7)[0]!.total).toBe(48)
    expect(await submitOrder(session, ok, input({ lines: [{ guid: g(2), qty: 5 }] }), deps)).toMatchObject({ ok: false, status: 409, error: 'already_sent' })
  })

  it('две валюты в одной заявке не уходят; 1С недоступна — 503', async () => {
    deps.prices = vi.fn(async () => new Map([[g(1), priceOf(g(1), 2.5)], [g(2), { ...priceOf(g(2), 10), currency: 'USD' }]]))
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ status: 422, error: 'cart_invalid' })
    deps.prices = vi.fn(async () => { throw new Error('503') })
    expect(await submitOrder(session, ok, input(), deps)).toMatchObject({ status: 503, error: 'cart_invalid' })
    expect(deps.b24.createDeal).not.toHaveBeenCalled()
  })

  it('адрес из 1С с BB обезврежен; GUID адреса — в любом регистре; клиент удалён в 1С — 409', async () => {
    createClientStore(db).save([client({ deliveryAddresses: [{ guid: g(300), city: 'Минск', address: '[url=x]ул.[/url]' }] })])
    expect(await submitOrder(session, ok, input({ addressGuid: g(300).toUpperCase() }), deps)).toMatchObject({ ok: true })
    expect(deps.b24.createDeal.mock.calls[0]![0].comments).toContain('［url=x］ул.［/url］')
    createClientStore(db).save([client({ deleted: true })])
    expect(await submitOrder(session, ok, input({ requestId: '22222222-2222-4222-8222-222222222222' }), deps)).toMatchObject({ status: 409, error: 'no_contract' })
  })

  it('итог — сумма округлённых строк', async () => {
    deps.prices = vi.fn(async (_c: string, items: string[]) => new Map(items.map(i => [i, priceOf(i, 0.1)])))
    const q = await quoteCart([{ guid: g(2), qty: 3 }], deps.store, ok, deps.prices)
    expect(q.total).toBe(0.36) // 0.30 без НДС + 0.06 НДС с суммы строки
  })

  it('«Мои заявки»: limit и offset зажаты', async () => {
    await submitOrder(session, ok, input(), deps)
    expect(deps.orders.list(7, 0, -5).length).toBe(1)
    expect(deps.orders.list(7, 20, Number.NaN).length).toBe(1)
  })

  it('кривой requestId и слишком длинный комментарий — 400', async () => {
    expect(await submitOrder(session, ok, input({ requestId: 'x' }), deps)).toMatchObject({ status: 400 })
    expect(await submitOrder(session, ok, input({ comment: 'x'.repeat(2001) }), deps)).toMatchObject({ status: 400 })
    expect(await submitOrder(session, ok, input({ lines: [] }), deps)).toMatchObject({ status: 400 })
  })
})

describe('сделка в CRM', () => {
  // Воронки как на портале клиента: А_ФЕРМЕРЫ (2), В_ФЕРМЕРЫ (12), ХАНТЕРЫ (4).
  const STAGES: Record<string, { STATUS_ID: string, NAME: string, SORT: number, SEMANTICS?: string }[]> = {
    DEAL_STAGE_2: [
      { STATUS_ID: 'C2:BASE', NAME: 'База клиентов', SORT: 10 },
      { STATUS_ID: 'C2:NEW', NAME: 'Проявил активность', SORT: 20 },
      { STATUS_ID: 'C2:INIT', NAME: 'Покупка инициирована', SORT: 30 },
      { STATUS_ID: 'C2:WON', NAME: 'Сделка успешна', SORT: 90, SEMANTICS: 'S' },
    ],
    DEAL_STAGE_12: [
      { STATUS_ID: 'C12:NEW', NAME: 'База клиентов', SORT: 10 },
      { STATUS_ID: 'C12:ACT', NAME: 'Проявил активность', SORT: 20 },
    ],
  }
  /**
   * Подделка CRM. `items` — сделки для `crm.item.get` (`crm.item.update` дописывает поля); занятая
   * нами сделка в `crm.deal.list` открытых уже с `ORIGINATOR_ID`. `steal` — метку перехватывает
   * другой источник сразу после нашей записи.
   */
  function fake(existing: { ID: string, ORIGIN_ID: string }[] = [], open: Record<string, unknown>[] = [], opts: { items?: Record<number, Record<string, unknown>>, steal?: boolean, rows?: Record<number, { PRODUCT_NAME: string, QUANTITY: number, PRICE?: number }[]>, fields?: Record<string, unknown> } = {}) {
    const calls: { method: string, params: Record<string, unknown> }[] = []
    const items = opts.items ?? {}
    let nextId = 77
    const call = async (method: string, params: Record<string, unknown>) => {
      calls.push({ method, params })
      if (method === 'crm.deal.list') {
        if ((params.filter as Record<string, unknown>).ORIGIN_ID) return existing
        return open.map(d => (items[Number(d.ID)]?.originId ? { ...d, ORIGINATOR_ID: DEAL_ORIGINATOR } : d))
      }
      if (method === 'crm.category.list') return { categories: [{ id: 3, name: 'Другая' }, { id: 2, name: 'А_ФЕРМЕРЫ' }, { id: 12, name: 'В_ФЕРМЕРЫ' }, { id: 4, name: 'ХАНТЕРЫ' }] }
      if (method === 'crm.status.list') return STAGES[(params.filter as { ENTITY_ID: string }).ENTITY_ID] ?? []
      if (method === 'crm.item.get') return { item: params.entityTypeId === 4 ? { assignedById: 8 } : { assignedById: 9, ...items[Number(params.id)] } }
      if (method === 'crm.deal.add') return nextId++
      if (method === 'crm.item.update') {
        const id = Number(params.id)
        items[id] = { ...items[id], ...(params.fields as Record<string, unknown>), ...(opts.steal ? { originId: 'чужой' } : {}) }
        return {}
      }
      if (method === 'crm.timeline.comment.add') return {}
      if (method === 'crm.deal.productrows.set') return true
      if (method === 'crm.deal.productrows.get') return opts.rows?.[Number(params.id)] ?? []
      if (method === 'crm.item.fields') return { fields: opts.fields ?? DEAL_FIELDS }
      if (method === 'crm.activity.todo.add') return { id: 15 }
      throw new Error(method)
    }
    return { call, calls }
  }
  const deal = { requestId: REQ, companyId: 7, contactId: 5, title: 'T', comments: 'C', total: 10, currency: 'BYN', rows: [{ name: 'A', price: 10, qty: 1, unit: 'шт', vatRate: 20 }] }
  const openDeal = (id: number, cat: number, stage: string, originator = '', opportunity = '0.00', originId = '') => ({ ID: String(id), COMPANY_ID: '7', CATEGORY_ID: String(cat), STAGE_ID: stage, ORIGINATOR_ID: originator, OPPORTUNITY: opportunity, CLOSED: 'N', ORIGIN_ID: originId })
  // Поля сделки как у портала клиента (crm.item.fields): коды свои, ищем по названию.
  const DEAL_FIELDS = {
    ufCrm_1624691505618: { title: 'Причина отказа', type: 'enumeration', items: [{ ID: '55', VALUE: 'Дорого' }, { ID: '5435', VALUE: 'Отменен менеджером в 1С' }] },
    ufCrm_1639068391752: { title: 'Дата последнего платежа', type: 'date' },
  }

  it('сделка выдачи ключа: первая заявка занимает её, а не заводит вторую (компания 5794, 08.12)', async () => {
    const f = fake([], [openDeal(60, 2, 'C2:NEW', DEAL_ORIGINATOR, '0.00', 'access-7')], { items: { 60: { originatorId: DEAL_ORIGINATOR, originId: 'access-7', opportunity: 0, companyId: 7, stageId: 'C2:NEW' } } })
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(60)
    expect(f.calls.some(c => c.method === 'crm.deal.add')).toBe(false)
    // С суммой (менеджер добавил товары) — не наша пустая: новая сделка.
    const g = fake([], [openDeal(60, 2, 'C2:NEW', DEAL_ORIGINATOR, '50.00', 'access-7')], { items: { 60: { originatorId: DEAL_ORIGINATOR, originId: 'access-7', opportunity: 50 } } })
    expect(await createB24Orders(g.call).createDeal(deal)).toBe(77)
    // Сделка ключа чужой компании или менеджер уже увёл её со стадии — не берём.
    const other = fake([], [openDeal(60, 2, 'C2:NEW', DEAL_ORIGINATOR, '0.00', 'access-8')], { items: { 60: { originatorId: DEAL_ORIGINATOR, originId: 'access-8', opportunity: 0, companyId: 7, stageId: 'C2:NEW' } } })
    expect(await createB24Orders(other.call).createDeal(deal)).toBe(77)
    const moved = fake([], [openDeal(60, 2, 'C2:NEW', DEAL_ORIGINATOR, '0.00', 'access-7')], { items: { 60: { originatorId: DEAL_ORIGINATOR, originId: 'access-7', opportunity: 0, companyId: 7, stageId: 'C2:INIT' } } })
    expect(await createB24Orders(moved.call).createDeal(deal)).toBe(77)
    // Сделка прежней заявки (не access-) на той же стадии — не берём.
    const h = fake([], [openDeal(61, 2, 'C2:NEW', DEAL_ORIGINATOR, '0.00', 'req-old')])
    expect(await createB24Orders(h.call).createDeal(deal)).toBe(77)
  })

  it('стадия с причиной «Отменен менеджером в 1С» и дата платежа — кодами полей портала', async () => {
    const f = fake([], [], { items: { 40: { originatorId: DEAL_ORIGINATOR } } })
    const b = createB24Orders(f.call)
    await b.moveDeal(40, 'C2:REF', { cancelledIn1C: true })
    expect(f.calls.at(-1)!.params).toEqual({ entityTypeId: 2, id: 40, fields: { stageId: 'C2:REF', ufCrm_1624691505618: 5435 } })
    await b.moveDeal(40, 'C2:NEED')
    expect(f.calls.at(-1)!.params).toEqual({ entityTypeId: 2, id: 40, fields: { stageId: 'C2:NEED' } })
    expect(await b.setPaymentDue(40, '2026-12-21')).toBe('written')
    expect(f.calls.at(-1)!.params).toEqual({ entityTypeId: 2, id: 40, fields: { ufCrm_1639068391752: '2026-12-21' } })
    // Полей нет — стадия уходит без них, дата — false.
    const g = fake([], [], { fields: {} })
    const c = createB24Orders(g.call)
    await c.moveDeal(40, 'C2:REF', { cancelledIn1C: true })
    expect(g.calls.at(-1)!.params).toEqual({ entityTypeId: 2, id: 40, fields: { stageId: 'C2:REF' } })
    expect(await c.setPaymentDue(40, '2026-12-21')).toBe('nofield')
    // Сделка уже не наша — дату не пишем.
    const h = fake([], [], { items: { 40: { originatorId: 'ONE_C' } } })
    expect(await createB24Orders(h.call).setPaymentDue(40, '2026-12-21')).toBe('skip')
    await createB24Orders(h.call).moveDeal(40, 'C2:NEED', { paymentDue: '2026-12-21' })
    expect(h.calls.some(c => c.method === 'crm.item.update')).toBe(false)
    const relinked = fake([], [], { items: { 40: { originatorId: DEAL_ORIGINATOR, originId: 'different-request' } } })
    const relinkedOrders = createB24Orders(relinked.call)
    expect(await relinkedOrders.setPaymentDue(40, '2026-12-21', 'original-request')).toBe('skip')
    await relinkedOrders.moveDeal(40, 'C2:NEED', { paymentDue: '2026-12-21', expectedOriginId: 'original-request' })
    expect(relinked.calls.some(c => c.method === 'crm.item.update')).toBe(false)
    expect(h.calls.some(x => x.method === 'crm.item.update')).toBe(false)
    // Два поля с одним названием или сбой чтения полей — стадия уходит без них.
    const dup = fake([], [], { fields: { ...DEAL_FIELDS, ufCrm_2: DEAL_FIELDS.ufCrm_1624691505618 } })
    await createB24Orders(dup.call).moveDeal(40, 'C2:REF', { cancelledIn1C: true })
    expect(dup.calls.at(-1)!.params).toEqual({ entityTypeId: 2, id: 40, fields: { stageId: 'C2:REF' } })
    const broken = fake()
    const call = async (m: string, p: Record<string, unknown>) => (m === 'crm.item.fields' ? Promise.reject(new Error('503')) : broken.call(m, p))
    await createB24Orders(call).moveDeal(40, 'C2:REF', { cancelledIn1C: true })
    expect(broken.calls.at(-1)!.params).toEqual({ entityTypeId: 2, id: 40, fields: { stageId: 'C2:REF' } })
  })

  it('повтор даты после потерянного ответа не изменяет сделку повторно', async () => {
    const f = fake([], [], { items: { 40: { originatorId: DEAL_ORIGINATOR } } })
    let loseResponse = true
    const call = async (method: string, params: Record<string, unknown>) => {
      const result = await f.call(method, params)
      if (method === 'crm.item.update' && loseResponse) {
        loseResponse = false
        throw new Error('response lost')
      }
      return result
    }
    const b = createB24Orders(call)
    await expect(b.setPaymentDue(40, '2026-12-21')).rejects.toThrow('response lost')
    expect(await b.setPaymentDue(40, '2026-12-21')).toBe('written')
    expect(f.calls.filter(c => c.method === 'crm.item.update')).toHaveLength(1)
  })
  describe('копия закрытой сделки роботом клиента', () => {
    const rows = [{ PRODUCT_NAME: 'Клипса', QUANTITY: 18, PRICE: 5.616 }]
    // Как сделка 68517 и её копия 68521 на портале клиента 08.12.2026: закрыта 13:37:02, копия 13:37:04.
    const own = { originatorId: DEAL_ORIGINATOR, stageSemanticId: 'F', categoryId: 2, companyId: 7, comments: 'Заявка №26', opportunity: 101.09, movedTime: '2026-12-08T13:37:02+03:00' }
    const copy = (id: number, over: Record<string, unknown> = {}) => ({ ...openDeal(id, 2, 'C2:BASE', '', '101.09'), COMMENTS: 'Заявка №26', DATE_CREATE: '2026-12-08T13:37:04+03:00', ...over })
    const run = async (open: Record<string, unknown>[], r: Record<number, typeof rows>, o: Record<string, unknown> = own) => {
      const f = fake([], open, { items: { 50: o }, rows: r })
      return { res: await createB24Orders(f.call).clearRobotCopy(50), calls: f.calls }
    }
    const writes = (calls: { method: string }[]) => calls.filter(x => ['crm.deal.productrows.set', 'crm.item.update', 'crm.timeline.comment.add'].includes(x.method)).map(x => x.method)

    it('одна копия в окне закрытия: товары, затем сумма и наш комментарий убраны, запись в ленте копии', async () => {
      const { res, calls } = await run([copy(90)], { 50: rows, 90: rows })
      expect(res).toBe('cleared')
      expect(calls.find(c => c.method === 'crm.deal.list')!.params.filter).toEqual({ COMPANY_ID: 7, CATEGORY_ID: 2, STAGE_ID: 'C2:BASE', CLOSED: 'N', '>=DATE_CREATE': '2026-12-08T10:36:02+00:00', '<=DATE_CREATE': '2026-12-08T10:47:02+00:00' })
      expect(writes(calls)).toEqual(['crm.deal.productrows.set', 'crm.item.update', 'crm.timeline.comment.add'])
      expect(calls.find(c => c.method === 'crm.deal.productrows.set')!.params).toEqual({ id: 90, rows: [] })
      expect(calls.find(c => c.method === 'crm.item.update')!.params).toEqual({ entityTypeId: 2, id: 90, fields: { opportunity: 0, comments: '' } })
      expect(JSON.stringify(calls.find(c => c.method === 'crm.timeline.comment.add')!.params)).toContain('Клипса — 18')
    })

    it('не копия — не трогаем: товары, цена, метка, время, сумма, компания', async () => {
      const cases: Array<[Record<string, unknown>, Record<number, typeof rows>]> = [
        [copy(90), { 50: rows, 90: [{ ...rows[0]!, QUANTITY: 17 }] }],
        [copy(90), { 50: rows, 90: [{ ...rows[0]!, PRICE: 6 }] }],
        [copy(90, { ORIGINATOR_ID: 'ONE_C' }), { 50: rows, 90: rows }],
        [copy(90, { DATE_CREATE: '2026-12-08T13:35:59+03:00' }), { 50: rows, 90: rows }],
        [copy(90, { DATE_CREATE: '2026-12-08T13:47:03+03:00' }), { 50: rows, 90: rows }],
        [copy(90, { OPPORTUNITY: '101.10' }), { 50: rows, 90: rows }],
        [copy(90, { COMPANY_ID: '8' }), { 50: rows, 90: rows }],
      ]
      for (const [c, r] of cases) {
        const { res, calls } = await run([c], r)
        expect(res).toBe('none')
        expect(writes(calls)).toEqual([])
      }
    })

    it('две подходящие — не трогаем ни одну; своя не наша или ещё открыта — не ищем', async () => {
      const two = await run([copy(90), copy(91)], { 50: rows, 90: rows, 91: rows })
      expect(two.res).toBe('none')
      expect(writes(two.calls)).toEqual([])
      expect((await run([copy(90)], { 50: rows, 90: rows }, { ...own, stageSemanticId: 'P' })).res).toBe('open')
      const foreign = await run([copy(90)], { 50: rows, 90: rows }, { ...own, originatorId: 'ONE_C' })
      expect(foreign.res).toBe('none')
      expect(foreign.calls.some(c => c.method === 'crm.deal.list')).toBe(false)
    })

    it('прошлый круг убрал товары, а сумму не успел — дочищаем; чужой комментарий не трогаем', async () => {
      const half = await run([copy(90)], { 50: rows, 90: [] })
      expect(half.res).toBe('cleared')
      // Без товаров и без нашего комментария — сумму вписал менеджер: не трогаем.
      const manual = await run([copy(90, { COMMENTS: 'своё' })], { 50: rows, 90: [] })
      expect(manual.res).toBe('none')
      expect(writes(manual.calls)).toEqual([])
      const mine = await run([copy(90, { COMMENTS: 'своё' })], { 50: rows, 90: rows })
      expect(mine.res).toBe('cleared')
      expect(mine.calls.find(c => c.method === 'crm.item.update')!.params.fields).toEqual({ opportunity: 0 })
    })
  })

  it('сделок нет — новая в А_ФЕРМЕРЫ на «Проявил активность», ответственный компании, дело менеджеру', async () => {
    const f = fake()
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(77)
    expect(f.calls.find(c => c.method === 'crm.deal.add')!.params.fields).toMatchObject({ CATEGORY_ID: 2, STAGE_ID: 'C2:NEW', COMPANY_ID: 7, ASSIGNED_BY_ID: 8, CONTACT_IDS: [5], ORIGINATOR_ID: DEAL_ORIGINATOR, ORIGIN_ID: REQ })
    expect(f.calls.find(c => c.method === 'crm.deal.productrows.set')!.params).toMatchObject({ id: 77, rows: [{ PRODUCT_NAME: 'A', PRICE: 12, PRICE_EXCLUSIVE: 10, PRICE_NETTO: 10, TAX_RATE: 20, TAX_INCLUDED: 'N' }] })
    expect(f.calls.find(c => c.method === 'crm.activity.todo.add')!.params).toMatchObject({ ownerTypeId: 2, ownerId: 77, responsibleId: 9, title: 'Обработать заявку из ЛК' })
  })

  it('сделка на «Базе клиентов» в В_ФЕРМЕРЫ — занимаем её: стадия, метка источника, сумма', async () => {
    const f = fake([], [openDeal(40, 12, 'C12:NEW')])
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(40)
    expect(f.calls.some(c => c.method === 'crm.deal.add')).toBe(false)
    expect(f.calls.find(c => c.method === 'crm.item.update')!.params).toMatchObject({ id: 40, fields: { categoryId: 12, stageId: 'C12:ACT', originatorId: DEAL_ORIGINATOR, originId: REQ, opportunity: 12 } })
    expect(f.calls.find(c => c.method === 'crm.deal.productrows.set')!.params).toMatchObject({ id: 40 })
  })

  it('сделка в ХАНТЕРЫ — переносим в А_ФЕРМЕРЫ', async () => {
    const f = fake([], [openDeal(41, 4, 'C4:NEW')])
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(41)
    expect(f.calls.find(c => c.method === 'crm.item.update')!.params).toMatchObject({ id: 41, fields: { categoryId: 2, stageId: 'C2:NEW' } })
  })

  it('итог сделки = итог корзины и 1С: PRICE — итог строки / количество, без округления цены ед.', async () => {
    const f = fake()
    await createB24Orders(f.call).createDeal({ ...deal, rows: [{ name: 'A', price: 0.33, qty: 1000, unit: 'шт', vatRate: 20 }] })
    const row = (f.calls.find(c => c.method === 'crm.deal.productrows.set')!.params.rows as { PRICE: number, QUANTITY: number }[])[0]!
    expect(row.PRICE * row.QUANTITY).toBeCloseTo(396, 6)
    expect(f.calls.find(c => c.method === 'crm.deal.add')!.params.fields).toMatchObject({ OPPORTUNITY: 396 })
  })

  it('повтор находит прежнюю сделку по ORIGIN_ID и не создаёт новую; чужой ORIGIN_ID не считается', async () => {
    const f = fake([{ ID: '55', ORIGIN_ID: REQ }], [], { items: { 55: { stageId: 'C2:NEW', title: 'T' } } })
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(55)
    expect(f.calls.find(c => c.method === 'crm.deal.list')!.params.filter).toEqual({ ORIGINATOR_ID: DEAL_ORIGINATOR, ORIGIN_ID: REQ })
    expect(f.calls.some(c => c.method === 'crm.deal.add')).toBe(false)
    const other = fake([{ ID: '56', ORIGIN_ID: 'другой' }])
    expect(await createB24Orders(other.call).createDeal(deal)).toBe(77)
  })

  it('повтор на «Проявил активность» доделывает хвост: товары, дело; занятой сделке — и комментарий', async () => {
    const own = fake([{ ID: '55', ORIGIN_ID: REQ }], [], { items: { 55: { stageId: 'C2:NEW', title: 'T' } } })
    await createB24Orders(own.call).createDeal(deal)
    expect(own.calls.map(c => c.method).filter(m => m.startsWith('crm.deal.productrows') || m.startsWith('crm.activity') || m.startsWith('crm.timeline')))
      .toEqual(['crm.deal.productrows.set', 'crm.activity.todo.add'])
    const reused = fake([{ ID: '40', ORIGIN_ID: REQ }], [], { items: { 40: { stageId: 'C12:ACT', title: 'Клиент' } } })
    await createB24Orders(reused.call).createDeal(deal)
    expect(reused.calls.some(c => c.method === 'crm.timeline.comment.add')).toBe(true)
  })

  it('повтор, когда менеджер уже взял сделку дальше, — товары не трогаем', async () => {
    const f = fake([{ ID: '55', ORIGIN_ID: REQ }], [], { items: { 55: { stageId: 'C2:INIT', title: 'T' } } })
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(55)
    expect(f.calls.some(c => ['crm.deal.productrows.set', 'crm.activity.todo.add', 'crm.timeline.comment.add', 'crm.item.update'].includes(c.method))).toBe(false)
  })

  it('сделку с суммой (товары менеджера) не занимаем — новая в той же воронке', async () => {
    const f = fake([], [openDeal(40, 12, 'C12:NEW', '', '1500.00')])
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(77)
    expect(f.calls.some(c => c.method === 'crm.item.update')).toBe(false)
    expect(f.calls.find(c => c.method === 'crm.deal.add')!.params.fields).toMatchObject({ CATEGORY_ID: 12, STAGE_ID: 'C12:ACT' })
  })

  it('метку перехватили между выбором и записью — новая сделка, чужой не пишем товары', async () => {
    const f = fake([], [openDeal(40, 12, 'C12:NEW')], { steal: true })
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(77)
    expect(f.calls.filter(c => c.method === 'crm.deal.productrows.set').map(c => c.params.id)).toEqual([77])
    expect(f.calls.some(c => c.method === 'crm.timeline.comment.add')).toBe(false)
  })

  it('перед занятием сделка перечитывается: метку уже поставили — её не трогаем, новая сделка', async () => {
    const f = fake([], [openDeal(40, 12, 'C12:NEW')], { items: { 40: { originatorId: 'ONE_C' } } })
    expect(await createB24Orders(f.call).createDeal(deal)).toBe(77)
    expect(f.calls.some(c => c.method === 'crm.item.update')).toBe(false)
  })

  it('повтор: менеджер переименовал нашу новую сделку — лишнего комментария в ленте нет', async () => {
    const f = fake([{ ID: '55', ORIGIN_ID: REQ }], [], { items: { 55: { stageId: 'C2:NEW', title: 'Переименовал', comments: 'C' } } })
    await createB24Orders(f.call).createDeal(deal)
    expect(f.calls.some(c => c.method === 'crm.timeline.comment.add')).toBe(false)
    expect(f.calls.some(c => c.method === 'crm.deal.productrows.set')).toBe(true)
  })

  it('две заявки одной компании разом — по очереди: сделку клиента занимает одна, вторая — новая', async () => {
    const f = fake([], [openDeal(40, 12, 'C12:NEW')])
    const api = createB24Orders(f.call)
    const ids = await Promise.all([api.createDeal(deal), api.createDeal({ ...deal, requestId: `${REQ.slice(0, -1)}9` })])
    expect(ids).toEqual([40, 77])
    expect(f.calls.filter(c => c.method === 'crm.item.update')).toHaveLength(1)
  })

  it('заявка и выдача ключа одной компании разом — одна очередь: выдача видит сделку заявки и не создаёт вторую', async () => {
    const f = fake()
    const created: number[] = []
    // Созданная сделка видна следующему списку открытых — как на портале.
    const call = async (m: string, p: Record<string, unknown>) => {
      const r = await f.call(m, p)
      if (m === 'crm.deal.add') created.push(r as number)
      if (m === 'crm.deal.list' && !(p.filter as Record<string, unknown>).ORIGIN_ID) return created.map(id => openDeal(id, 2, 'C2:NEW', DEAL_ORIGINATOR))
      return r
    }
    const api = createB24Orders(call)
    expect(await Promise.all([api.createDeal(deal), api.ensureClientDeal(7, 'Доступ')])).toEqual([77, null])
    expect(created).toEqual([77])
  })

  it('стадии чужой воронки — по требованию, со своим кэшем FUNNEL_TTL_MS', async () => {
    const f = fake()
    let now = 0
    const api = createB24Orders(f.call, { now: () => now })
    expect((await api.stagesOf(2)).map(s => s.id)).toContain('C2:NEW')
    await api.stagesOf(2)
    const n = () => f.calls.filter(c => c.method === 'crm.status.list').length
    expect(n()).toBe(1)
    now = FUNNEL_TTL_MS
    await api.stagesOf(2)
    expect(n()).toBe(2)
  })

  it('воронки и стадии живут в кэше FUNNEL_TTL_MS, потом перечитываются', async () => {
    const f = fake()
    let now = 0
    const api = createB24Orders(f.call, { now: () => now })
    await api.stages()
    await api.stages()
    expect(f.calls.filter(c => c.method === 'crm.category.list')).toHaveLength(1)
    now = FUNNEL_TTL_MS
    await api.stages()
    expect(f.calls.filter(c => c.method === 'crm.category.list')).toHaveLength(2)
  })

  it('дело менеджеру — с напоминанием сразу (pingOffsets [0])', async () => {
    const f = fake()
    await createB24Orders(f.call).createDeal(deal)
    expect(f.calls.find(c => c.method === 'crm.activity.todo.add')!.params.pingOffsets).toEqual([0])
  })

  it('доступ выдан: открытой сделки нет — новая в А_ФЕРМЕРЫ; есть — ничего', async () => {
    const f = fake()
    expect(await createB24Orders(f.call).ensureClientDeal(7, 'Доступ')).toBe(77)
    expect(f.calls.find(c => c.method === 'crm.deal.add')!.params.fields).toMatchObject({ CATEGORY_ID: 2, STAGE_ID: 'C2:NEW', ASSIGNED_BY_ID: 8, ORIGINATOR_ID: DEAL_ORIGINATOR, ORIGIN_ID: 'access-7' })
    const g = fake([], [openDeal(41, 4, 'C4:NEW')])
    expect(await createB24Orders(g.call).ensureClientDeal(7, 'Доступ')).toBeNull()
    expect(g.calls.some(c => c.method === 'crm.deal.add')).toBe(false)
  })

  it('звонок — дело на компании ответственному', async () => {
    const f = fake()
    expect(await createB24Orders(f.call).requestCallback({ companyId: 7, responsibleId: 3, contactLabel: 'Иван', now: new Date('2026-10-12T10:00:00Z') })).toBe(15)
    expect(f.calls[0]!.params).toMatchObject({ ownerTypeId: 4, ownerId: 7, responsibleId: 3, deadline: '2026-10-12T11:00:00.000Z' })
  })
})

describe('«Мои заявки»: вкладки и страницы (#153)', () => {
  it('вкладки делят по статусу, счётчики и страницы — только своей компании', () => {
    const db = new DatabaseSync(':memory:')
    migrate(db)
    const store = createOrderStore(db)
    const add = (n: number, companyId: number) => store.begin({ requestId: `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`, companyId, contactId: 1, clientGuid: 'c', contractGuid: 'k', addressGuid: 'a', addressText: 'Минск', slot: null, items: [], total: 0, currency: 'BYN', comment: '' }, 'h', `2026-10-${String(n).padStart(2, '0')}T00:00:00Z`)
    for (let i = 1; i <= 25; i++) add(i, 1)
    store.setStatus(add(26, 1).id, 'delivered', 'x')
    store.setStatus(add(27, 1).id, 'cancelled', 'x')
    store.setStatus(add(28, 2).id, 'delivered', 'x')
    add(29, 2)
    expect(store.tabCounts(1)).toEqual({ active: 25, done: 2 })
    expect(store.tabCounts(2)).toEqual({ active: 1, done: 1 })
    expect(store.listTab(1, 'active', 20, 0).length).toBe(20)
    expect(store.listTab(1, 'active', 20, 20).length).toBe(5)
    expect(store.listTab(1, 'done', 20, 0).map(r => r.status)).toEqual(['cancelled', 'delivered'])
    expect(store.listTab(2, 'done', 20, 0).length).toBe(1)
    expect(store.tabCounts(3)).toEqual({ active: 0, done: 0 })
    // «В работе» — новые сверху: 25-я заявка первой, 6-я последней на первой странице.
    const first = store.listTab(1, 'active', 20, 0).map(r => r.createdAt)
    expect(first[0]).toBe('2026-10-25T00:00:00Z')
    expect(first[19]).toBe('2026-10-06T00:00:00Z')
    expect([...first].sort().reverse()).toEqual(first)
  })

  it('компания — только из сессии, вкладка и страница — в хранилище', () => {
    const calls: unknown[][] = []
    const store = {
      tabCounts: (c: number) => { calls.push(['counts', c]); return { active: 45, done: 3 } },
      listTab: (c: number, t: string, l: number, o: number) => { calls.push(['list', c, t, l, o]); return ['row'] },
    }
    const r = ordersPage({ companyId: 7 }, { tab: 'active', page: '3', companyId: 99 } as never, store)
    expect(calls).toEqual([['counts', 7], ['list', 7, 'active', 20, 40]])
    expect(r).toEqual({ rows: ['row'], tab: 'active', page: 3, pageSize: 20, total: 45, counts: { active: 45, done: 3 } })
    calls.length = 0
    expect(ordersPage({ companyId: 7 }, { tab: 'done', page: '5' }, store)).toMatchObject({ tab: 'done', page: 1, total: 3 })
    expect(calls).toEqual([['counts', 7], ['list', 7, 'done', 20, 0]])
  })
})

describe('«Точно приедет» в «Моих заявках» (решение клиента 2026-10-27)', () => {
  it('список отдаёт подтверждение доставки, страница его показывает', () => {
    const db = new DatabaseSync(':memory:')
    migrate(db)
    const store = createOrderStore(db)
    const row = store.begin({ requestId: '00000000-0000-4000-8000-000000000001', companyId: 1, contactId: 1, clientGuid: 'c', contractGuid: 'k', addressGuid: 'a', addressText: 'г. Брест', slot: null, items: [], total: 0, currency: 'BYN', comment: '' }, 'h', '2026-10-27T00:00:00Z')
    expect(store.list(1)[0]!.deliveryConfirmed).toBe(0)
    store.setDeliveryConfirmed(row.id, true)
    expect(store.list(1)[0]!.deliveryConfirmed).toBe(1)
    store.setDeliveryConfirmed(row.id, false)
    expect(store.list(1)[0]!.deliveryConfirmed).toBe(0)
    expect(readFileSync('server/api/orders/index.get.ts', 'utf8')).toContain('confirmedDate: slot?.date ?? null')
    expect(readFileSync('app/pages/orders.vue', 'utf8')).toContain('`Точно приедет: ${date(o.confirmedDate)}`')
  })
})

describe('количество с клавиатуры', async () => {
  const { parseQtyInput } = await import('../shared/qtyInput')
  it('вверх до упаковки, не меньше минимума', () => {
    expect(parseQtyInput('7', 5, 5)).toBe(10)
    expect(parseQtyInput('1', 1, 3)).toBe(3)
    expect(parseQtyInput('0,25', 0.1, 0.1)).toBe(0.3)
  })
  it('нецифры игнорируются, пусто и ноль — 0', () => {
    expect(parseQtyInput('1a2 шт', 1, 1)).toBe(12)
    expect(parseQtyInput('', 1, 1)).toBeNull()
    expect(parseQtyInput('шт', 1, 1)).toBeNull()
    expect(parseQtyInput('0', 1, 1)).toBe(0)
    expect(parseQtyInput('1.2.3', 1, 1)).toBe(2)
  })
  it('не больше остатка — вниз до упаковки', () => {
    expect(parseQtyInput('100', 12, 12, 24)).toBe(24)
    expect(parseQtyInput('100', 12, 12, 0)).toBe(0)
    expect(parseQtyInput('20', 12, 12, 24)).toBe(24)
  })
})
