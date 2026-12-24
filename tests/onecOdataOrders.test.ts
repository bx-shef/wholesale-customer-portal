import { describe, expect, it, vi } from 'vitest'
import { ODataClient, ODATA_PAGE } from '../server/services/onecOdata'
import { addressGuid } from '../server/services/onecOdataClients'
import { aggregateTrips, CLOSED_SKIP_DAYS, createOdataOrder, orderBody, orderMarker, ORDER_STATE_STATUS, orderStatusOf, orderStatusRow, readDeliveryConfirmed, readShipping, readOrderLines, orderLinesOf, readOrderStatuses, readCompleteOrderLines, testOrderGuid } from '../server/services/onecOdataOrders'
import { OrderRequest, OrderStatusRow } from '../shared/onec/schemas'

const G = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const PARTNER = G(1)
const ADDR = addressGuid(PARTNER, G(60), 'Минск|ул. Ленина, 1')
const req = (over: object = {}) => OrderRequest.parse({ externalId: '123', clientGuid: PARTNER, contractGuid: G(3), deliveryAddressGuid: ADDR, deliveryDate: '2026-10-25', comment: 'к обеду', items: [{ itemGuid: G(10), qty: 3, price: 12.5 }], ...over })

function onec(over: { existing?: object[], agreementPartner?: string, agreementStatus?: string, items?: string[], extra?: Record<string, unknown[]>, post?: (body: Record<string, unknown>) => Response, fail?: string[] } = {}) {
  const calls: Array<{ method: string, url: string, body?: unknown, headers?: Record<string, string> }> = []
  const fetch: typeof globalThis.fetch = async (u, init) => {
    const url = decodeURIComponent(String(u))
    const method = init?.method ?? 'GET'
    calls.push({ method, url, body: init?.body ? JSON.parse(String(init.body)) : undefined, headers: init?.headers as Record<string, string> })
    const set = /standard\.odata\/([^?(]+)/.exec(url)![1]!
    if (method === 'GET' && /Catalog_Валюты\(guid'/.test(url)) return Response.json({ Ref_Key: G(91), Description: 'BYN' })
    if (method === 'GET' && /Catalog_СтавкиНДС\(guid'/.test(url)) return Response.json(over.extra?.Catalog_СтавкиНДС?.[0] ?? {})
    if (method === 'GET' && /Document_ЗаказКлиента\(guid'/.test(url)) return Response.json({ НомерПоДаннымКлиента: 'ЛК-71', Партнер_Key: PARTNER, Валюта_Key: G(91), ...over.existing?.[0], Товары: over.extra?.Document_ЗаказКлиента_Товары ?? [] })
    if (method === 'POST') return over.post ? over.post(JSON.parse(String(init!.body))) : Response.json({ Ref_Key: G(77), Number: 'ЗК-0001' }, { status: 201 })
    if (over.fail?.includes(set)) return new Response('no', { status: 500 })
    const data: Record<string, unknown[]> = {
      Document_ЗаказКлиента: over.existing ?? [],
      Catalog_СоглашенияСКлиентами: [{ Ref_Key: G(3), Статус: over.agreementStatus ?? 'Действует', Партнер_Key: over.agreementPartner ?? PARTNER, Валюта_Key: G(40), Договор_Key: G(4), Организация_Key: G(5), ВидЦен_Key: G(30) }],
      Catalog_Контрагенты: [{ Ref_Key: G(2), DeletionMark: true }, { Ref_Key: G(6) }],
      Catalog_Склады: [{ Ref_Key: G(50), Description: 'Основной склад' }],
      Catalog_Партнеры: [{ Ref_Key: PARTNER, ЗонаДоставки_Key: G(51), ОсновнойМенеджер_Key: G(71) }],
      Catalog_Партнеры_КонтактнаяИнформация: [{ Ref_Key: PARTNER, LineNumber: '1', Тип: 'Адрес', Вид_Key: G(60), Город: 'Минск', Представление: 'ул. Ленина, 1' }],
      Catalog_Номенклатура: (over.items ?? [G(10)]).map(g => ({ Ref_Key: g, СтавкаНДС_Key: G(90) })),
      ...over.extra,
    }
    const all = data[set] ?? []
    const skip = Number(/[?&]\$skip=(\d+)/.exec(url)?.[1] ?? 0)
    const top = Number(/[?&]\$top=(\d+)/.exec(url)?.[1] ?? all.length)
    return Response.json({ value: all.slice(skip, skip + top) })
  }
  return { calls, client: new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch }) }
}
const opts = { warehouseNames: ['Основной склад'], enabled: true, now: new Date('2026-10-21T09:00:00Z') }

describe('заказ по OData: тело документа', () => {
  it('цена без НДС, НДС с суммы строки, итог документа с НДС', () => {
    const r = req()
    r.items = [{ itemGuid: G(10), qty: 3, price: 1.23, vatRate: 20 }, { itemGuid: G(11), qty: 1, price: 10, vatRate: 0 }]
    const b = orderBody(r, { agreement: { Ref_Key: G(3) }, counterparty: G(6), warehouse: G(50), zone: null, address: 'a', vat: new Map() }, opts.now)
    expect(b.ЦенаВключаетНДС).toBe(false)
    expect((b.Товары as object[])[0]).toMatchObject({ Цена: 1.23, Сумма: 3.69, СуммаНДС: 0.74, СуммаСНДС: 4.43 })
    expect(b.СуммаДокумента).toBe(14.43)
    // Ставки нет — НДС и итоги не заполняем (не считаем по нулю).
    r.items = [{ itemGuid: G(10), qty: 3, price: 1.23 }]
    const n = orderBody(r, { agreement: { Ref_Key: G(3) }, counterparty: G(6), warehouse: G(50), zone: null, address: 'a', vat: new Map() }, opts.now)
    expect(n.СуммаДокумента).toBeUndefined()
    expect((n.Товары as Record<string, unknown>[])[0]).toMatchObject({ Цена: 1.23, Сумма: 3.69 })
    expect((n.Товары as Record<string, unknown>[])[0]).not.toHaveProperty('СуммаНДС')
  })

  it('маркер заявки, ссылки, строки, дата по Минску; пустые ссылки не уходят', () => {
    const b = orderBody(req(), { agreement: { Ref_Key: G(3), Договор_Key: G(4), Организация_Key: '00000000-0000-0000-0000-000000000000', ВидЦен_Key: G(30) }, counterparty: G(6), warehouse: G(50), zone: null, address: 'ул. Ленина, 1', vat: new Map([[G(10), G(90)]]) }, opts.now)
    expect(b).toMatchObject({ Date: '2026-10-21T12:00:00', Партнер_Key: PARTNER, Контрагент_Key: G(6), Соглашение_Key: G(3), Склад_Key: G(50), НомерПоДаннымКлиента: 'ЛК-123', ДатаОтгрузки: '2026-10-25T00:00:00', АдресДоставки: 'ул. Ленина, 1', ХозяйственнаяОперация: 'РеализацияКлиенту', ЦенаВключаетНДС: false })
    expect(b).not.toHaveProperty('Организация_Key')
    expect(b).not.toHaveProperty('ЗонаДоставки_Key')
    expect((b.Товары as object[])[0]).toMatchObject({ LineNumber: '1', Номенклатура_Key: G(10), Количество: 3, Цена: 12.5, Сумма: 37.5, СтавкаНДС_Key: G(90), ВидЦены_Key: G(30) })
  })

  it('порядок расчётов из договора и форма оплаты из соглашения; пустые не уходят', () => {
    const refs = { agreement: { Ref_Key: G(3), ФормаОплаты: 'Безналичная' }, counterparty: G(6), warehouse: G(50), zone: null, address: 'a', vat: new Map(), settlement: 'ПоНакладным' }
    expect(orderBody(req(), refs, opts.now)).toMatchObject({ ПорядокРасчетов: 'ПоНакладным', ФормаОплаты: 'Безналичная' })
    const bare = orderBody(req(), { ...refs, agreement: { Ref_Key: G(3) }, settlement: null }, opts.now)
    expect(bare).not.toHaveProperty('ПорядокРасчетов')
    expect(bare).not.toHaveProperty('ФормаОплаты')
  })

  it('менеджер заказа — основной менеджер партнёра; пустой не уходит', () => {
    const refs = { agreement: { Ref_Key: G(3) }, counterparty: G(6), warehouse: G(50), zone: null, address: 'a', vat: new Map() }
    expect(orderBody(req(), { ...refs, manager: G(70) }, opts.now)).toMatchObject({ Менеджер_Key: G(70) })
    expect(orderBody(req(), refs, opts.now)).not.toHaveProperty('Менеджер_Key')
  })

  it('дата заявки ЛК — в «Дата по данным клиента»; без даты поле не уходит', () => {
    const refs = { agreement: { Ref_Key: G(3) }, counterparty: G(6), warehouse: G(50), zone: null, address: 'a', vat: new Map() }
    expect(orderBody({ ...req(), requestDate: '2026-11-25' }, refs, opts.now)).toMatchObject({ ДатаПоДаннымКлиента: '2026-11-25T00:00:00' })
    expect(orderBody(req(), refs, opts.now)).not.toHaveProperty('ДатаПоДаннымКлиента')
  })

  it('маркер — только безопасные символы: кавычка в фильтр не попадёт', () => {
    expect(orderMarker('deal-15')).toBe('ЛК-deal-15')
    expect(orderMarker('1'.repeat(37))).toHaveLength(40)
    expect(() => orderMarker('1'.repeat(38))).toThrow(expect.objectContaining({ kind: 'contract' }))
    expect(() => orderMarker("1' or 1 eq 1")).toThrow(expect.objectContaining({ kind: 'contract' }))
  })
})

describe('заказ по OData: запись', () => {
  it('контрагент — из договора соглашения (торговая точка без своего контрагента); без договора — по партнёру', async () => {
    const t = onec({ extra: { Catalog_ДоговорыКонтрагентов: [{ Ref_Key: G(4), Контрагент_Key: G(8) }], Catalog_Контрагенты: [] } })
    await createOdataOrder(t.client, req(), opts)
    expect(t.calls.find(c => c.method === 'POST')!.body).toMatchObject({ Контрагент_Key: G(8) })
    expect(t.calls.some(c => c.url.includes('Catalog_Контрагенты'))).toBe(false)
    const none = onec({ extra: { Catalog_Контрагенты: [] } })
    await expect(createOdataOrder(none.client, req(), opts)).rejects.toThrow('client has no counterparty')
  })

  it('три точки: заказ каждой содержит своего партнёра, соглашение и адрес при общем контрагенте', async () => {
    for (const n of [1, 2, 3]) {
      const partner = G(n)
      const agreement = G(100 + n)
      const address = `Адрес точки ${n}`
      const t = onec({ extra: {
        Catalog_СоглашенияСКлиентами: [{ Ref_Key: agreement, Статус: 'Действует', Партнер_Key: partner, Валюта_Key: G(40), Договор_Key: G(4), Организация_Key: G(5), ВидЦен_Key: G(30) }],
        Catalog_ДоговорыКонтрагентов: [{ Ref_Key: G(4), Контрагент_Key: G(8) }],
        Catalog_Партнеры: [{ Ref_Key: partner }],
        Catalog_Партнеры_КонтактнаяИнформация: [{ Ref_Key: partner, LineNumber: '1', Тип: 'Адрес', Вид_Key: G(60), Город: 'Минск', Представление: address }],
      } })
      const request = req({ clientGuid: partner, contractGuid: agreement, deliveryAddressGuid: addressGuid(partner, G(60), `Минск|${address}`) })
      await createOdataOrder(t.client, request, opts)
      expect(t.calls.find(c => c.method === 'POST')!.body).toMatchObject({ Партнер_Key: partner, Соглашение_Key: agreement, Контрагент_Key: G(8), АдресДоставки: address })
    }
  })
  it('пишет документ непроведённым: не проводит, резерв — количество (резервирует 1С при проведении)', async () => {
    const t = onec()
    const r = await createOdataOrder(t.client, req(), opts)
    expect(r).toEqual({ orderGuid: G(77), number: 'ЗК-0001', status: 'new', items: [{ itemGuid: G(10), price: 12.5, reserved: 3 }] })
    const post = t.calls.find(c => c.method === 'POST')!
    expect(post.body).toMatchObject({ Контрагент_Key: G(6), ЗонаДоставки_Key: G(51), Менеджер_Key: G(71), Склад_Key: G(50) })
    expect(post.url).toBe('https://x/b/odata/standard.odata/Document_ЗаказКлиента?$format=json')
    expect(post.headers).toMatchObject({ 'content-type': 'application/json', 'authorization': 'Bearer t' })
    expect(t.calls.filter(c => c.method === 'POST')).toHaveLength(1)
  })

  it('повтор находит документ (самый ранний по номеру), а не пишет второй; GUID в любом регистре', async () => {
    const again = onec({ existing: [{ Ref_Key: G(77), Number: 'ЗК-0001', Posted: true, Статус: 'КОбеспечению', Партнер_Key: PARTNER.toUpperCase() }] })
    expect(await createOdataOrder(again.client, req(), opts)).toMatchObject({ orderGuid: G(77), status: 'confirmed' })
    expect(again.calls.some(c => c.method === 'POST')).toBe(false)
    expect(again.calls[0]!.url).toContain("НомерПоДаннымКлиента eq 'ЛК-123'")
    expect(again.calls[0]!.url).toContain('$orderby=Number')
  })

  it('запись выключена — отказ 501 без записи; тестовый заказ при этом работает', async () => {
    const t = onec()
    await expect(createOdataOrder(t.client, req(), { ...opts, enabled: false })).rejects.toMatchObject({ status: 501 })
    expect(t.calls).toHaveLength(0)
    expect(await createOdataOrder(onec().client, req({ test: true }), { ...opts, enabled: false })).toMatchObject({ number: 'ТЕСТ-123' })
  })

  it('соглашение не действует или чьё-то в верхнем регистре своё', async () => {
    await expect(createOdataOrder(onec({ agreementStatus: 'Закрыто' }).client, req(), opts)).rejects.toMatchObject({ kind: 'contract' })
    expect((await createOdataOrder(onec({ agreementPartner: PARTNER.toUpperCase() }).client, req(), opts)).orderGuid).toBe(G(77))
  })

  it('НДС — пачками по длине адреса (IIS режет строку длиннее ~2 КБ)', async () => {
    const items = Array.from({ length: 41 }, (_, i) => G(100 + i))
    const t = onec({ items })
    await createOdataOrder(t.client, req({ items: items.map(g => ({ itemGuid: g, qty: 1, price: 1 })) }), opts)
    const calls = t.calls.filter(c => c.url.includes('Catalog_Номенклатура'))
    expect(calls.length).toBeGreaterThan(1)
    for (const c of calls) expect(encodeURI(c.url).split('?')[1]!.length).toBeLessThan(2048)
  })

  it('чужой заказ с тем же номером заявки, чужое соглашение, нет адреса или товара — отказ без записи', async () => {
    const foreign = onec({ existing: [{ Ref_Key: G(77), Партнер_Key: G(9) }] })
    await expect(createOdataOrder(foreign.client, req(), opts)).rejects.toMatchObject({ status: 409 })
    for (const [t, input] of [[onec({ agreementPartner: G(9) }), req()], [onec(), req({ deliveryAddressGuid: G(99) })], [onec({ items: [] }), req()]] as const) {
      await expect(createOdataOrder(t.client, input, opts)).rejects.toMatchObject({ kind: 'contract' })
      expect(t.calls.some(c => c.method === 'POST')).toBe(false)
    }
  })

  it('тестовый заказ стенда: всё проверяет, документ не создаёт и существующий не ищет', async () => {
    const t = onec({ existing: [{ Ref_Key: G(77), Партнер_Key: PARTNER }] })
    const r = await createOdataOrder(t.client, req({ test: true }), opts)
    expect(r).toMatchObject({ orderGuid: testOrderGuid('123'), number: 'ТЕСТ-123' })
    expect(t.calls.some(c => c.method === 'POST')).toBe(false)
    expect(t.calls.filter(c => c.url.includes('Document_ЗаказКлиента'))).toHaveLength(0)
    await expect(createOdataOrder(onec({ agreementPartner: G(9) }).client, req({ test: true }), opts)).rejects.toMatchObject({ kind: 'contract' })
  })
})

describe('суммы строк 1С с налогом и скидкой', () => {
  const line = { Ref_Key: G(77), LineNumber: '1', Номенклатура_Key: G(10), Количество: 6, Цена: 10.15, Сумма: 56.04, СуммаНДС: 11.21, СуммаСНДС: 67.25, СтавкаНДС_Key: G(90), Отменено: false }

  it('читает сумму документа и точную ставку строки, не пересчитывая скидку по цене', async () => {
    const t = onec({ extra: { Document_ЗаказКлиента_Товары: [line], Catalog_СтавкиНДС: [{ Ref_Key: G(90), Ставка: 20, Description: '20%' }] } })
    const rows = await readOrderLines(t.client, [G(77)])
    expect(orderLinesOf(rows.get(G(77))!)).toEqual([{ itemGuid: G(10), lineNumber: '1', qty: 6, price: 10.15, netTotal: 56.04, vatAmount: 11.21, total: 67.25, vatRate: 20, cancelled: false }])
  })

  it('при недоступном справочнике не подменяет неизвестный налог нулём', async () => {
    const t = onec({ extra: { Document_ЗаказКлиента_Товары: [line] }, fail: ['Catalog_СтавкиНДС'] })
    const rows = await readOrderLines(t.client, [G(77)])
    expect(orderLinesOf(rows.get(G(77))!)[0]).toMatchObject({ netTotal: 56.04, vatAmount: 11.21, total: 67.25 })
    expect(orderLinesOf(rows.get(G(77))!)[0]).not.toHaveProperty('vatRate')
  })

  it('при отсутствии дополнительного поля сохраняет совместимость прежнего состава', async () => {
    const fetch: typeof globalThis.fetch = async (input) => {
      const url = decodeURIComponent(String(input))
      if (Number(/[?&]\$skip=(\d+)/.exec(url)?.[1] ?? 0) > 0) return Response.json({ value: [] })
      if (url.includes('СтавкаНДС_Key')) return Response.json({ 'odata.error': { message: { value: 'Сегмент пути СтавкаНДС_Key не найден!' } } }, { status: 400 })
      return Response.json({ value: [{ Ref_Key: G(77), LineNumber: '1', Номенклатура_Key: G(10), Количество: 6, Цена: 10.15, СуммаСНДС: 67.25, Отменено: false }] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch })
    const rows = await readOrderLines(client, [G(77)])
    expect(orderLinesOf(rows.get(G(77))!)).toEqual([{ itemGuid: G(10), lineNumber: '1', qty: 6, price: 10.15, total: 67.25, cancelled: false }])
  })
})
describe('заказ по OData: статусы', () => {
  it('статус по документу', () => {
    expect(orderStatusOf({ Ref_Key: 'x', DeletionMark: true, Posted: true, Статус: 'Закрыт' })).toBe('cancelled')
    expect(orderStatusOf({ Ref_Key: 'x', DeletionMark: true, Posted: false })).toBe('cancelled')
    expect(orderStatusOf({ Ref_Key: 'x', Posted: false, Статус: 'КОтгрузке' })).toBe('new')
    expect(orderStatusOf({ Ref_Key: 'x', Posted: true, Статус: 'НеСогласован' })).toBe('new')
    expect(orderStatusOf({ Ref_Key: 'x', Posted: true, Статус: 'КОбеспечению' })).toBe('confirmed')
    expect(orderStatusOf({ Ref_Key: 'x', Posted: true, Статус: 'КОтгрузке' })).toBe('assembled')
    expect(orderStatusOf({ Ref_Key: 'x', Posted: true, Статус: 'Закрыт' })).toBe('shipped')
  })

  it('статус по состоянию заказа из регистра — главнее статуса документа', () => {
    const doc = { Ref_Key: 'x', Posted: true, Статус: 'КОбеспечению' }
    const want: Record<string, string> = {
      ОжидаетсяСогласование: 'new', НеСогласован: 'new',
      ОжидаетсяПредоплатаДоОбеспечения: 'confirmed', ОжидаетсяОбеспечение: 'confirmed', ОжидаетсяПредоплатаДоОтгрузки: 'confirmed',
      ГотовКОтгрузке: 'assembled',
      ВПроцессеОтгрузки: 'assembled', ОжидаетсяОплатаПослеОтгрузки: 'shipped', ГотовКЗакрытию: 'shipped', Закрыт: 'shipped',
    }
    for (const [state, status] of Object.entries(want)) expect(orderStatusOf(doc, state), state).toBe(status)
    expect(Object.keys(ORDER_STATE_STATUS).sort()).toEqual(Object.keys(want).sort())
    // Незнакомое или пустое состояние — откат на статус документа.
    expect(orderStatusOf(doc, 'Неведомое')).toBe('confirmed')
    expect(orderStatusOf(doc, '')).toBe('confirmed')
    // Ключи прототипа объекта — не состояние.
    for (const k of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) expect(orderStatusOf(doc, k), k).toBe('confirmed')
    expect(orderStatusOf({ ...doc, Статус: 'КОтгрузке' })).toBe('assembled')
    // Пометка удаления и непроведённый — главнее состояния.
    expect(orderStatusOf({ ...doc, DeletionMark: true }, 'Закрыт')).toBe('cancelled')
    expect(orderStatusOf({ ...doc, Posted: false }, 'Закрыт')).toBe('new')
  })

  it('readOrderStatuses: состояние из регистра в статусе и версии; регистр — один раз; сбой — откат', async () => {
    const doc = { Ref_Key: G(77), Number: 'ЗК-1', НомерПоДаннымКлиента: 'ЛК-55', DataVersion: 'v1', Posted: true, Статус: 'КОбеспечению' }
    const t = onec({ existing: [doc], extra: { InformationRegister_СостоянияЗаказовКлиентов: [{ Заказ: G(77).toUpperCase(), Состояние: 'ОжидаетсяОплатаПослеОтгрузки' }] } })
    const rows = await readOrderStatuses(t.client, new Date('2026-10-21T09:00:00Z'))
    expect(rows).toEqual([{ row: expect.objectContaining({ status: 'shipped' }), version: 'v1|shipped||0|due-uncertain' }])
    // «К выполнению» — сверка доставки берёт уже прочитанное состояние.
    const w = onec({ existing: [{ ...doc, Статус: 'КОтгрузке' }], extra: { InformationRegister_СостоянияЗаказовКлиентов: [{ Заказ: G(77), Состояние: 'ГотовКОтгрузке' }] } })
    await readOrderStatuses(w.client, new Date('2026-10-21T09:00:00Z'))
    expect(w.calls.filter(c => c.url.includes('СостоянияЗаказовКлиентов'))).toHaveLength(2)
    const f = onec({ existing: [doc] })
    const list = f.client.list.bind(f.client)
    f.client.list = (async (set: string, q: never) => {
      if (set.includes('СостоянияЗаказов')) throw new Error('HTTP 500')
      return list(set, q)
    }) as typeof f.client.list
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fb = await readOrderStatuses(f.client, new Date('2026-10-21T09:00:00Z'))
    expect(fb[0]!.row.status).toBe('confirmed')
    // Предупреждение есть, и в нём нет текста ошибки (адрес, фильтр, номер заказа).
    expect(warn).toHaveBeenCalledTimes(1)
    const msg = String(warn.mock.calls[0]![0])
    expect(msg).toContain('order states unavailable')
    expect(msg).not.toContain('HTTP 500')
    expect(msg).not.toContain('ЛК-55')
    warn.mockRestore()
  })

  it('регистр не читается для закрытых, непроведённых и удалённых документов', async () => {
    const base = { Number: 'ЗК', DataVersion: 'v', НомерПоДаннымКлиента: 'ЛК-1' }
    const t = onec({ existing: [
      { ...base, Ref_Key: G(1), Posted: true, Статус: 'Закрыт' },
      { ...base, Ref_Key: G(2), Posted: false, Статус: 'КОбеспечению' },
      { ...base, Ref_Key: G(3), Posted: true, DeletionMark: true, Статус: 'КОбеспечению' },
    ] })
    const rows = await readOrderStatuses(t.client, new Date('2026-10-21T09:00:00Z'))
    expect(rows.map(r => r.row.status)).toEqual(['shipped', 'new', 'cancelled'])
    expect(t.calls.filter(c => c.url.includes('СостоянияЗаказовКлиентов'))).toHaveLength(0)
    // Открытый проведённый — читается, и только он.
    const o = onec({ existing: [{ ...base, Ref_Key: G(4), Posted: true, Статус: 'КОбеспечению' }, { ...base, Ref_Key: G(1), Posted: true, Статус: 'Закрыт' }] })
    await readOrderStatuses(o.client, new Date('2026-10-21T09:00:00Z'))
    const reg = o.calls.filter(c => c.url.includes('СостоянияЗаказовКлиентов'))
    expect(reg).toHaveLength(1)
    expect(reg[0]!.url).toContain(G(4))
    expect(reg[0]!.url).not.toContain(G(1))
  })

  it('строка контракта только для заказов ЛК; дата отгрузки 0001 — нет', () => {
    expect(orderStatusRow({ Ref_Key: G(77), НомерПоДаннымКлиента: 'чужой' }, '2026-10-21T00:00:00+03:00')).toBeNull()
    const r = orderStatusRow({ Ref_Key: G(77).toUpperCase(), Number: 'ЗК-1', НомерПоДаннымКлиента: 'ЛК-55', ДатаОтгрузки: '0001-01-01T00:00:00' }, '2026-10-21T00:00:00+03:00')!
    expect(r).toMatchObject({ orderGuid: G(77), externalId: '55', shipmentDate: null, tripGuid: null })
    expect(OrderStatusRow.safeParse(r).success).toBe(true)
  })

  it('readOrderStatuses: окно по дате и маркер в фильтре', async () => {
    const t = onec({ existing: [{ Ref_Key: G(77), Number: 'ЗК-1', НомерПоДаннымКлиента: 'ЛК-55', DataVersion: 'v1', Posted: true, Статус: 'КОтгрузке', ДатаОтгрузки: '2026-10-25T00:00:00' }] })
    const rows = await readOrderStatuses(t.client, new Date('2026-10-21T09:00:00Z'))
    expect(rows).toEqual([{ row: expect.objectContaining({ status: 'assembled', shipmentDate: '2026-10-25' }), version: 'v1|assembled|2026-10-25|0' }])
    expect(t.calls[0]!.url).toContain("Date ge datetime'2026-07-23T12:00:00' and startswith(НомерПоДаннымКлиента, 'ЛК-')")
  })
})

describe('OdataOnec: заказы', async () => {
  const { DatabaseSync } = await import('node:sqlite')
  const { migrate } = await import('../server/db/sqlite')
  const { OdataOnec } = await import('../server/services/onecOdataSource')
  const { sqliteVersionStore } = await import('../server/utils/odataVersions')
  it('createOrder берёт склад из настроек, orderStatus — страница с моментом по версии', async () => {
    const db = new DatabaseSync(':memory:')
    migrate(db)
    const t = onec({ existing: [] })
    const api = new OdataOnec(t.client, sqliteVersionStore(db), { warehouseNames: ['Основной склад'], ordersEnabled: true, ttlMs: 0, now: () => new Date('2026-10-21T09:00:00Z') })
    expect((await api.createOrder(req())).orderGuid).toBe(G(77))
    const off = new OdataOnec(onec().client, sqliteVersionStore(db), { warehouseNames: ['Основной склад'] })
    await expect(off.createOrder(req())).rejects.toMatchObject({ status: 501 })
    const s = onec({ existing: [{ Ref_Key: G(77), Number: 'ЗК-1', НомерПоДаннымКлиента: 'ЛК-55', DataVersion: 'v1', Posted: true, Статус: 'Закрыт' }] })
    const api2 = new OdataOnec(s.client, sqliteVersionStore(db), { ttlMs: 0, now: () => new Date('2026-10-21T09:00:00Z') })
    const page = await api2.orderStatus({})
    expect(page.items).toEqual([expect.objectContaining({ orderGuid: G(77), status: 'shipped', changedAt: '2026-10-21T09:00:00.000Z' })])
  })
})

describe('ODataClient.send', () => {
  const mk = (res: Response, seen: { url?: string, init?: RequestInit } = {}) => new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata/', auth: { kind: 'basic', login: 'u', password: 'p' }, fetch: async (u, i) => { seen.url = String(u); seen.init = i; return res } })
  it('адрес с параметрами, тело JSON, пустой ответ — null, не JSON — contract, ошибка — текст 1С', async () => {
    const seen: { url?: string, init?: RequestInit } = {}
    expect(await mk(new Response('', { status: 200 }), seen).send('POST', 'D(guid\'1\')/Post?A=1', 'D', { x: 1 })).toBeNull()
    expect(seen.url).toBe("https://x/b/odata/standard.odata/D(guid'1')/Post?A=1&$format=json")
    expect(seen.init?.body).toBe('{"x":1}')
    await expect(mk(new Response('oops', { status: 200 })).send('POST', 'D', 'D')).rejects.toMatchObject({ kind: 'contract' })
    await expect(mk(new Response('{"odata.error":{"message":{"value":"нет  прав"}}}', { status: 403 })).send('POST', 'D', 'D')).rejects.toThrow('HTTP 403 — нет прав')
  })
})

describe('«точно приедет»: четыре статуса (решение клиента 2026-10-27)', () => {
  const extra = (over: { state?: string, issue?: string, trip?: string } = {}) => ({
    InformationRegister_СостоянияЗаказовКлиентов: [{ Заказ: G(77), Состояние: over.state ?? 'ГотовКЗакрытию' }],
    Document_РасходныйОрдерНаТовары_ТоварыПоРаспоряжениям: [{ Ref_Key: G(80), Распоряжение: G(77) }],
    Document_РасходныйОрдерНаТовары: [{ Ref_Key: G(80), Статус: over.issue ?? 'КОтгрузке', Posted: true, ЗаданиеНаПеревозку_Key: G(81) }],
    Document_ЗаданиеНаПеревозку: [{ Ref_Key: G(81), Статус: over.trip ?? 'Закрыто' }],
  })
  it('все четыре — подтверждено; любое не то — нет', async () => {
    expect([...await readDeliveryConfirmed(onec({ extra: extra() }).client, [G(77)])]).toEqual([G(77)])
    for (const o of [{ state: 'ОжидаетсяОплата' }, { issue: 'КОтбору' }, { trip: 'Отправлено' }]) {
      expect((await readDeliveryConfirmed(onec({ extra: extra(o) }).client, [G(77)])).size, JSON.stringify(o)).toBe(0)
    }
  })
  it('в статусах — только для заказа «К выполнению»', async () => {
    const doc = { Ref_Key: G(77), Number: 'ЗК-1', НомерПоДаннымКлиента: 'ЛК-55', DataVersion: 'v1', Posted: true }
    const yes = await readOrderStatuses(onec({ existing: [{ ...doc, Статус: 'КОтгрузке' }], extra: extra() }).client, new Date('2026-10-21T09:00:00Z'))
    expect(yes[0]!.row.deliveryConfirmed).toBe(true)
    // Документ «К обеспечению», но состояние «Готов к закрытию» — тоже кандидат.
    const byState = await readOrderStatuses(onec({ existing: [{ ...doc, Статус: 'КОбеспечению' }], extra: extra() }).client, new Date('2026-10-21T09:00:00Z'))
    expect(byState[0]!.row.deliveryConfirmed).toBe(true)
    const no = await readOrderStatuses(onec({ existing: [{ ...doc, Статус: 'КОбеспечению' }], extra: extra({ state: 'ОжидаетсяОплатаПослеОтгрузки' }) }).client, new Date('2026-10-21T09:00:00Z'))
    expect(no[0]!.row.deliveryConfirmed).toBe(false)
  })
  it('регистр не прочитался — сверку пропускаем, регистр второй раз не читаем', async () => {
    const t = onec({ existing: [{ Ref_Key: G(77), Number: 'ЗК-1', НомерПоДаннымКлиента: 'ЛК-55', DataVersion: 'v1', Posted: true, Статус: 'КОтгрузке' }], extra: extra() })
    const list = t.client.list.bind(t.client)
    let reg = 0
    t.client.list = (async (set: string, q: never) => {
      if (set.includes('СостоянияЗаказов')) { reg++; throw new Error('HTTP 500') }
      return list(set, q)
    }) as typeof t.client.list
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rows = await readOrderStatuses(t.client, new Date('2026-10-21T09:00:00Z'))
    warn.mockRestore()
    expect(reg).toBe(1)
    expect(rows[0]!.row.deliveryConfirmed).toBe(false)
    // Задание «Закрыто» — доставлено и без регистра; цепочка прочитана один раз.
    expect(rows[0]!.row.status).toBe('delivered')
    expect(t.calls.filter(c => c.url.includes('ЗаданиеНаПеревозку?'))).toHaveLength(2)
  })
})

describe('статусы по 1С: задание на перевозку и отмена (ответы программиста 1С 2026-11-13)', () => {
  const doc = { Ref_Key: G(77), Number: 'ЗК-1', НомерПоДаннымКлиента: 'ЛК-55', DataVersion: 'v1', Posted: true, Статус: 'КОтгрузке', ДатаОтгрузки: '2026-10-25T00:00:00' }
  const chain = (trip: object | null, issue: object = {}) => ({
    Document_РасходныйОрдерНаТовары_ТоварыПоРаспоряжениям: [{ Ref_Key: G(80), Распоряжение: G(77) }],
    Document_РасходныйОрдерНаТовары: [{ Ref_Key: G(80), Статус: 'КОтбору', Posted: true, ЗаданиеНаПеревозку_Key: G(81), ...issue }],
    Document_ЗаданиеНаПеревозку: trip ? [{ Ref_Key: G(81), Date: '2026-10-27T08:00:00', ...trip }] : [],
  })
  const run = async (d: object, extra: Record<string, unknown[]>) => readOrderStatuses(onec({ existing: [d], extra }).client, new Date('2026-10-21T09:00:00Z'))

  it('«Отправлено» — shipped, дата отгрузки — дата задания; «Закрыто» — delivered', async () => {
    const sent = await run(doc, chain({ Статус: 'Отправлено' }))
    expect(sent[0]).toEqual({ row: expect.objectContaining({ status: 'shipped', shipmentDate: '2026-10-27' }), version: 'v1|shipped|2026-10-27|0|due-uncertain' })
    const closed = await run(doc, chain({ Статус: 'Закрыто' }))
    expect(closed[0]!.row).toMatchObject({ status: 'delivered', shipmentDate: '2026-10-27' })
    // Смена статуса задания меняет версию при той же версии заказа.
    expect(closed[0]!.version).not.toBe(sent[0]!.version)
  })

  it('«Формируется», «К погрузке», удалённое задание, непроведённый ордер — статус по заказу', async () => {
    for (const [trip, issue] of [[{ Статус: 'Формируется' }, {}], [{ Статус: 'КПогрузке' }, {}], [{ Статус: 'Закрыто', DeletionMark: true }, {}], [{ Статус: 'Закрыто' }, { Posted: false }]] as const) {
      const r = await run(doc, chain(trip, issue))
      expect(r[0]!.row, JSON.stringify([trip, issue])).toMatchObject({ status: 'assembled', shipmentDate: '2026-10-25' })
    }
  })

  it('несколько заданий: одно «Отправлено» — частичная отгрузка, shipped с поздней датой', async () => {
    const extra = {
      Document_РасходныйОрдерНаТовары_ТоварыПоРаспоряжениям: [{ Ref_Key: G(80), Распоряжение: G(77) }, { Ref_Key: G(82), Распоряжение: G(77) }],
      Document_РасходныйОрдерНаТовары: [{ Ref_Key: G(80), Posted: true, ЗаданиеНаПеревозку_Key: G(81) }, { Ref_Key: G(82), Posted: true, ЗаданиеНаПеревозку_Key: G(83) }],
      Document_ЗаданиеНаПеревозку: [{ Ref_Key: G(81), Статус: 'Закрыто', Date: '2026-10-26T00:00:00' }, { Ref_Key: G(83), Статус: 'Отправлено', Date: '2026-10-28T00:00:00' }],
    }
    expect((await run(doc, extra))[0]!.row).toMatchObject({ status: 'shipped', shipmentDate: '2026-10-28' })
    const both = { ...extra, Document_ЗаданиеНаПеревозку: [{ Ref_Key: G(81), Статус: 'Закрыто', Date: '2026-10-29T00:00:00' }, { Ref_Key: G(83), Статус: 'Закрыто', Date: '2026-10-26T00:00:00' }] }
    expect((await run(doc, both))[0]!.row).toMatchObject({ status: 'delivered', shipmentDate: '2026-10-29' })
  })

  it('учитывает незакрытое задание на следующей странице распоряжений', async () => {
    const order = G(77)
    const issueRows = [
      ...Array.from({ length: ODATA_PAGE }, (_, index) => ({ Ref_Key: G(80), LineNumber: String(index + 1), Распоряжение: order })),
      { Ref_Key: G(82), LineNumber: '1', Распоряжение: order },
    ]
    const sets: Record<string, object[]> = {
      Document_РасходныйОрдерНаТовары_ТоварыПоРаспоряжениям: issueRows,
      Document_РасходныйОрдерНаТовары: [{ Ref_Key: G(80), Posted: true, ЗаданиеНаПеревозку_Key: G(81) }, { Ref_Key: G(82), Posted: true, ЗаданиеНаПеревозку_Key: G(83) }],
      Document_ЗаданиеНаПеревозку: [{ Ref_Key: G(81), Статус: 'Закрыто' }, { Ref_Key: G(83), Статус: 'Отправлено' }],
    }
    const client = { list: async (set: string, query: Record<string, string>) => (sets[set] ?? []).slice(Number(query.$skip ?? 0), Number(query.$skip ?? 0) + Math.min(Number(query.$top ?? ODATA_PAGE), 1000)) } as unknown as ODataClient
    const result = await readShipping(client, [order], new Set([order]))
    expect(result.trips.get(order)?.status).toBe('shipped')
  })

  it('отклоняет неподдерживаемое серверное продолжение вместо неполного статуса', async () => {
    const fetch: typeof globalThis.fetch = async () => Response.json({ value: [{ Ref_Key: G(80), Распоряжение: G(77) }], 'odata.nextLink': 'next' })
    const client = new ODataClient({ baseUrl: 'https://x/odata', auth: { kind: 'bearer', token: 't' }, fetch })
    await expect(readShipping(client, [G(77)], new Set())).rejects.toThrow('unsupported server continuation')
  })

  it('не считает заказ доставленным при недостающем звене второго перемещения', async () => {
    const issueRows = [{ Ref_Key: G(80), Распоряжение: G(77) }, { Ref_Key: G(82), Распоряжение: G(77) }]
    const active = { Ref_Key: G(80), Posted: true, ЗаданиеНаПеревозку_Key: G(81) }
    const second = { Ref_Key: G(82), Posted: true, ЗаданиеНаПеревозку_Key: G(83) }
    const closed = { Ref_Key: G(81), Статус: 'Закрыто', Date: '2026-10-26T00:00:00' }
    for (const issueList of [[active], [active, second], [active, { ...second, Posted: false }], [active, { ...second, ЗаданиеНаПеревозку_Key: '' }]]) {
      const extra = { Document_РасходныйОрдерНаТовары_ТоварыПоРаспоряжениям: issueRows, Document_РасходныйОрдерНаТовары: issueList, Document_ЗаданиеНаПеревозку: [closed] }
      expect((await run(doc, extra))[0]!.row.status).toBe('shipped')
    }
  })

  it('исключает помеченные на удаление перемещения, но учитывает закрытые', async () => {
    const base = {
      Document_РасходныйОрдерНаТовары_ТоварыПоРаспоряжениям: [{ Ref_Key: G(80), Распоряжение: G(77) }, { Ref_Key: G(82), Распоряжение: G(77) }],
      Document_РасходныйОрдерНаТовары: [{ Ref_Key: G(80), Posted: true, ЗаданиеНаПеревозку_Key: G(81) }, { Ref_Key: G(82), Posted: true, ЗаданиеНаПеревозку_Key: G(83) }],
      Document_ЗаданиеНаПеревозку: [{ Ref_Key: G(81), Статус: 'Закрыто' }, { Ref_Key: G(83), Статус: 'Отправлено', DeletionMark: true }],
    }
    expect((await run(doc, base))[0]!.row.status).toBe('delivered')
    const removedIssue = { ...base, Document_РасходныйОрдерНаТовары: [base.Document_РасходныйОрдерНаТовары[0]!, { ...base.Document_РасходныйОрдерНаТовары[1]!, DeletionMark: true }] }
    expect((await run(doc, removedIssue))[0]!.row.status).toBe('delivered')
  })

  it('aggregateTrips: все закрыты — delivered; есть иное — shipped; только иное — нет', () => {
    const c = (date: string) => ({ status: 'delivered' as const, date })
    expect(aggregateTrips([c('2026-10-01'), c('2026-10-05')])).toEqual({ status: 'delivered', date: '2026-10-05' })
    expect(aggregateTrips([c('2026-10-05'), { status: 'other', date: '2026-10-09' }])).toEqual({ status: 'shipped', date: '2026-10-05' })
    expect(aggregateTrips([c('2026-10-01'), { status: 'shipped', date: '2026-10-03' }])).toEqual({ status: 'shipped', date: '2026-10-03' })
    expect(aggregateTrips([{ status: 'other', date: '2026-10-09' }])).toBeUndefined()
  })

  it('дата задания — только у shipped/delivered, не у отменённого', () => {
    const r = orderStatusRow({ ...doc, DeletionMark: true }, '2026-10-21T00:00:00+03:00', undefined, { trip: { status: 'delivered', date: '2026-10-27' } })!
    expect(r).toMatchObject({ status: 'cancelled', shipmentDate: '2026-10-25' })
  })

  it(`закрытый документом старше ${CLOSED_SKIP_DAYS} дней — без цепочки заданий и строк`, async () => {
    expect(CLOSED_SKIP_DAYS).toBe(30)
    const lines = { Document_ЗаказКлиента_Товары: [{ Ref_Key: G(77), Отменено: true }] }
    const old = onec({ existing: [{ ...doc, Статус: 'Закрыт', Date: '2026-09-15T00:00:00' }], extra: { ...lines, ...chain({ Статус: 'Закрыто' }) } })
    const r = await readOrderStatuses(old.client, new Date('2026-10-21T09:00:00Z'))
    expect(r[0]!.row.status).toBe('shipped')
    expect(old.calls.filter(c => c.url.includes('РасходныйОрдер') || c.url.includes('Document_ЗаказКлиента_Товары'))).toHaveLength(0)
    const fresh = onec({ existing: [{ ...doc, Статус: 'Закрыт', Date: '2026-10-01T00:00:00' }], extra: { ...lines } })
    expect((await readOrderStatuses(fresh.client, new Date('2026-10-21T09:00:00Z')))[0]!.row.status).toBe('cancelled')
  })

  it('не подтверждает статус при ошибке чтения отгрузки', async () => {
    const t = onec({ existing: [doc], fail: ['Document_РасходныйОрдерНаТовары_ТоварыПоРаспоряжениям'] })
    const log = vi.spyOn(console, 'error').mockImplementation(() => {})
    try {
      const [row] = await readOrderStatuses(t.client, new Date('2026-10-21T09:00:00Z'))
      expect(row!.row.statusUncertain).toBe(true)
    }
    finally { log.mockRestore() }
  })

  it('при ошибке графика оплаты статус отмечает дату как недостоверную', async () => {
    const t = onec({
      existing: [{ ...doc, Статус: 'Закрыт' }],
      fail: ['Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты'],
    })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const rows = await readOrderStatuses(t.client, new Date('2026-10-21T09:00:00Z'))
      expect(rows[0]!.row.paymentDueUncertain).toBe(true)
      expect(rows[0]!.version).toContain('due-uncertain')
    }
    finally {
      warn.mockRestore()
    }
  })
  it('состав заказа (2797): строки 1С в статусе, версия меняется от правки строк', async () => {
    const lines = (qty: number) => ({ Document_ЗаказКлиента_Товары: [{ Ref_Key: G(77), LineNumber: '1', Номенклатура_Key: G(10), Количество: qty, Цена: 12.5, СуммаСНДС: 15 * qty, Отменено: false }] })
    const a = (await run(doc, lines(3)))[0]!
    expect(a.row.lines).toEqual([{ itemGuid: G(10), qty: 3, price: 12.5, total: 45, cancelled: false, lineNumber: '1' }])
    const b = (await run(doc, lines(2)))[0]!
    expect(b.version).not.toBe(a.version)
    expect((await run(doc, lines(3)))[0]!.version).toBe(a.version)
  })

  it('версия статуса меняется при изменении только суммы строки', async () => {
    const lines = (total: number) => ({ Document_ЗаказКлиента_Товары: [{ Ref_Key: G(77), LineNumber: '1', Номенклатура_Key: G(10), Количество: 3, Цена: 12.5, СуммаСНДС: total, Отменено: false }] })
    const before = (await run(doc, lines(45)))[0]!
    const after = (await run(doc, lines(46)))[0]!
    expect(after.row.lines![0]!.total).toBe(46)
    expect(after.version).not.toBe(before.version)
  })
  it('закрыт и все строки отменены — cancelled; не все или не закрыт — нет', async () => {
    const lines = (...off: boolean[]) => ({ Document_ЗаказКлиента_Товары: off.map(o => ({ Ref_Key: G(77), Отменено: o })) })
    const closed = { ...doc, Статус: 'Закрыт' }
    expect((await run(closed, lines(true, true)))[0]!.row.status).toBe('cancelled')
    expect((await run(closed, lines(true, false)))[0]!.row.status).toBe('shipped')
    expect((await run(closed, lines()))[0]!.row.status).toBe('shipped')
    expect((await run(doc, lines(true, true)))[0]!.row.status).toBe('assembled')
    // Закрыт по состоянию регистра — тоже.
    const byState = await run({ ...doc, Статус: 'КОбеспечению' }, { ...lines(true), InformationRegister_СостоянияЗаказовКлиентов: [{ Заказ: G(77), Состояние: 'Закрыт' }] })
    expect(byState[0]!.row.status).toBe('cancelled')
    // Отменённый целиком — задания не читаем.
    const t = onec({ existing: [closed], extra: { ...lines(true), ...chain({ Статус: 'Закрыто' }) } })
    await readOrderStatuses(t.client, new Date('2026-10-21T09:00:00Z'))
    expect(t.calls.filter(c => c.url.includes('РасходныйОрдер'))).toHaveLength(0)
  })

  it('не подтверждает доставку при пустом ответе по отменам закрытого заказа', async () => {
    const order = G(77)
    const t = onec({ existing: [{ Ref_Key: order, Number: 'ЛК-77', НомерПоДаннымКлиента: 'ЛК-77', DataVersion: 'v1', Posted: true, Статус: 'Закрыт' }], extra: {
      Document_ЗаказКлиента_Товары: [{ Ref_Key: order, LineNumber: '1', Номенклатура_Key: G(10), Количество: 1, Цена: 10, СуммаСНДС: 12, Отменено: true }],
    } })
    const list = t.client.list.bind(t.client)
    t.client.list = (async (set: string, query: Record<string, string | number>) => {
      if (set === 'Document_ЗаказКлиента_Товары' && query.$select === 'Ref_Key,LineNumber,Отменено') return []
      return list(set, query)
    }) as typeof t.client.list
    const [result] = await readOrderStatuses(t.client, opts.now)
    expect(result!.row.statusUncertain).toBe(true)
  })

  it('приоритет: отмена строк важнее задания «Закрыто»; удаление и непроведён — важнее всего', () => {
    const d = { Ref_Key: G(77), Posted: true, Статус: 'Закрыт' }
    const trip = { status: 'delivered' as const, date: '2026-10-27' }
    expect(orderStatusOf(d, undefined, { allLinesCancelled: true, trip })).toBe('cancelled')
    expect(orderStatusOf({ ...d, Posted: false }, undefined, { allLinesCancelled: true, trip })).toBe('new')
    expect(orderStatusOf({ ...d, DeletionMark: true }, undefined, { trip })).toBe('cancelled')
    expect(orderStatusOf(d, 'ГотовКОтгрузке', { trip })).toBe('delivered')
    expect(orderStatusOf(d, 'ГотовКОтгрузке', { trip: { status: 'shipped', date: null } })).toBe('shipped')
    expect(orderStatusOf(d, 'ГотовКОтгрузке', { trip: { status: 'shipped', date: null }, allLinesCancelled: false })).toBe('shipped')
  })

  it('поля «Отменено» нет — правило пропущено, предупреждение без ПДн', async () => {
    const t = onec({ existing: [{ ...doc, Статус: 'Закрыт' }], extra: { Document_ЗаказКлиента_Товары: [{ Ref_Key: G(77), Отменено: true }] } })
    const list = t.client.list.bind(t.client)
    t.client.list = (async (set: string, q: never) => {
      if (set === 'Document_ЗаказКлиента_Товары') throw new Error('HTTP 400 Отменено ЛК-55')
      return list(set, q)
    }) as typeof t.client.list
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const rows = await readOrderStatuses(t.client, new Date('2026-10-21T09:00:00Z'))
    expect(rows[0]!.row.status).toBe('shipped')
    expect(String(warn.mock.calls[0]![0])).not.toContain('ЛК-55')
    warn.mockRestore()
  })
})

describe('заказ по OData: график оплаты из соглашения (08.12.2026)', () => {
  const stages = { Catalog_СоглашенияСКлиентами_ЭтапыГрафикаОплаты: [{ Ref_Key: G(3), LineNumber: '1', ВариантОплаты: 'Кредит', ВариантОтсчета: 'ОтДатыОтгрузки', Сдвиг: '14', ПроцентПлатежа: 100 }] }
  const posts = (calls: Array<{ method: string, body?: unknown }>) => calls.filter(c => c.method === 'POST').map(c => c.body as Record<string, unknown>)

  it('этапы соглашения — в заказ', async () => {
    const t = onec({ extra: stages })
    await createOdataOrder(t.client, req(), opts)
    expect(posts(t.calls)[0]!.ЭтапыГрафикаОплаты).toMatchObject([{ ВариантОплаты: 'Кредит', ДатаПлатежа: '2026-11-08T00:00:00' }])
  })

  it('1С отвергла тело с графиком (400) — повтор без графика; заказ всё равно создан', async () => {
    const t = onec({ extra: stages, post: b => (b.ЭтапыГрафикаОплаты ? new Response('{"odata.error":{}}', { status: 400 }) : Response.json({ Ref_Key: G(77), Number: 'ЗК-0002' }, { status: 201 })) })
    expect(await createOdataOrder(t.client, req(), opts)).toMatchObject({ number: 'ЗК-0002' })
    const p = posts(t.calls)
    expect(p).toHaveLength(2)
    expect(p[1]).not.toHaveProperty('ЭтапыГрафикаОплаты')
    // Без графика 400 — не наша беда: без повтора.
    const u = onec({ post: () => new Response('{}', { status: 400 }) })
    await expect(createOdataOrder(u.client, req(), opts)).rejects.toThrow('400')
    expect(posts(u.calls)).toHaveLength(1)
  })

  it('этапы соглашения не читаются — заказ без графика', async () => {
    const t = onec({ extra: stages, fail: ['Catalog_СоглашенияСКлиентами_ЭтапыГрафикаОплаты'] })
    expect(await createOdataOrder(t.client, req(), opts)).toMatchObject({ number: 'ЗК-0001' })
    expect(posts(t.calls)[0]).not.toHaveProperty('ЭтапыГрафикаОплаты')
  })
})

describe('резерв в статусе заказа 1С', () => {
  it('передаёт частичный резерв и меняет версию после его снятия', async () => {
    const order = G(121)
    const item = G(122)
    const characteristic = G(123)
    const existing = [{ Ref_Key: order, Number: 'ЛК-121', НомерПоДаннымКлиента: 'ЛК-121', Posted: true, Статус: 'НаСогласовании', DataVersion: 'v1' }]
    const goods = [{ Ref_Key: order, LineNumber: '2', Номенклатура_Key: item, Характеристика_Key: characteristic, Количество: 346 }]
    const record = {
      ЗаказНаОтгрузку: order, ЗаказНаОтгрузку_Type: 'StandardODATA.Document_ЗаказКлиента',
      Номенклатура_Key: item, Характеристика_Key: characteristic,
      ТипЗаписиРаспределенияЗапасов: 1,
    }
    const read = async (reserved: number) => {
      const t = onec({ existing, extra: {
        Document_ЗаказКлиента_Товары: goods,
        InformationRegister_РаспределениеЗапасов: [
          { ...record, Состояние: 'ОжидаемаяОтгрузка', Зарезервировано: 0 },
          { ...record, Состояние: 'ВРезерве', Зарезервировано: reserved },
        ],
      } })
      const [row] = await readOrderStatuses(t.client, opts.now)
      expect(t.calls.some(c => c.url.includes('РаспределениеЗапасов') && c.url.includes(order))).toBe(true)
      return row!
    }
    const partial = await read(196)
    expect(OrderStatusRow.parse(partial.row).lines?.[0]).toMatchObject({ qty: 346, reservedQty: 196 })
    const released = await read(0)
    expect(released.row.reserveReadComplete).toBe(true)
    expect(released.row.lines?.[0]).not.toHaveProperty('reservedQty')
    expect(released.version).not.toBe(partial.version)
    const offline = onec({ existing, extra: { Document_ЗаказКлиента_Товары: goods }, fail: ['InformationRegister_РаспределениеЗапасов'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    try {
      const [unavailable] = await readOrderStatuses(offline.client, opts.now)
      expect(unavailable!.row.reserveReadComplete).toBeUndefined()
      expect(unavailable!.row.lines?.[0]).not.toHaveProperty('reservedQty')
      expect(unavailable!.version).not.toBe(released.version)
    }
    finally { warn.mockRestore() }
  })
})

describe('закрытие заказа через чек ККМ', () => {
  const order = G(125)
  const receiptReason = '28da17d6-90fb-11ea-9528-00155d008d00'
  const receiptLine = { Ref_Key: order, LineNumber: '1', Номенклатура_Key: G(10), Количество: 3, Отменено: true, ПричинаОтмены_Key: receiptReason }

  const read = async (comment: string, goods = [receiptLine]) => {
    const t = onec({
      existing: [{ Ref_Key: order, Number: 'ЛК-125', НомерПоДаннымКлиента: 'ЛК-125', Posted: true, Статус: 'Закрыт', Комментарий: comment }],
      extra: { Document_ЗаказКлиента_Товары: goods },
    })
    const [result] = await readOrderStatuses(t.client, opts.now)
    return { row: result!.row, calls: t.calls }
  }

  it('считает полную выдачу по чеку выполненной и не запрашивает дату оплаты', async () => {
    const { row, calls } = await read('Продажа\n#касса от 08.12.2026')
    expect(row).toMatchObject({ status: 'delivered', paymentDueUncertain: true, lines: [{ qty: 3, cancelled: false }] })
    expect(calls.some(c => c.url.includes('ЭтапыГрафикаОплаты'))).toBe(false)
  })

  it('не считает выдачей обычную отмену или кассовую отметку без подтверждённой причины', async () => {
    expect((await read('Отказ')).row.status).toBe('cancelled')
    expect((await read('#касса', [{ ...receiptLine, ПричинаОтмены_Key: G(90) }])).row.status).toBe('cancelled')
  })

  it('считает заказ выполненным, но оставляет отменённой строку с другой причиной', async () => {
    const { row } = await read('#касса', [receiptLine, { ...receiptLine, LineNumber: '2', ПричинаОтмены_Key: G(90) }])
    expect(row.status).toBe('delivered')
    expect(row.lines?.map(line => line.cancelled)).toEqual([false, true])
  })
})

describe('полный состав 1С перед обновлением сделки', () => {
  const order = G(71)
  const good = { Ref_Key: order, LineNumber: '1', Номенклатура_Key: G(10), Количество: 96, Цена: 7.53, Сумма: 665.28, СуммаНДС: 133.06, СуммаСНДС: 798.34, СтавкаНДС_Key: G(90), Отменено: false }
  const source = (goods: object[], doc: object = { Ref_Key: order, DeletionMark: false, СуммаДокумента: 798.34, DataVersion: 'v1' }, extra: Record<string, unknown[]> = {}) => onec({
    existing: [doc], extra: { Document_ЗаказКлиента_Товары: goods, Catalog_СтавкиНДС: [{ Ref_Key: G(90), Ставка: 20 }], ...extra },
  }).client

  it('возвращает полный состав с точной суммой и НДС', async () => {
    expect(await readCompleteOrderLines(source([good]), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).toMatchObject([{ qty: 96, total: 798.34, vatRate: 20 }])
  })

  it('подтверждает полную отмену по актуальному состоянию регистра', async () => {
    const cancelled = { ...good, Отменено: true, ПричинаОтмены_Key: G(91) }
    const doc = { Ref_Key: order, DeletionMark: false, СуммаДокумента: 0, DataVersion: 'v1', Posted: true, Статус: 'КОбеспечению' }
    await expect(readCompleteOrderLines(source([cancelled], doc), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('status is not confirmed')
    const extra = { InformationRegister_СостоянияЗаказовКлиентов: [{ Заказ: order, Состояние: 'Закрыт' }] }
    expect(await readCompleteOrderLines(source([cancelled], doc, extra), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).toMatchObject([{ cancelled: true }])
  })

  it('не подтверждает доставку для полностью отменённых товаров', async () => {
    const cancelled = { ...good, Отменено: true, ПричинаОтмены_Key: G(91) }
    const doc = { Ref_Key: order, DeletionMark: false, СуммаДокумента: 0, DataVersion: 'v1', Posted: true, Статус: 'Закрыт' }
    await expect(readCompleteOrderLines(source([cancelled], doc), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN', status: 'delivered', documentVersion: 'v1' })).rejects.toThrow('status changed')
  })

  it('отклоняет повреждённую строку, отсутствующий налог и удалённый документ', async () => {
    await expect(readCompleteOrderLines(source([{ ...good, Номенклатура_Key: null }]), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('incomplete')
    await expect(readCompleteOrderLines(source([good]), order, { orderId: 72, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('request or client')
    await expect(readCompleteOrderLines(source([good]), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN', status: 'delivered' })).rejects.toThrow('no longer posted')
    await expect(readCompleteOrderLines(source([good]), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN', documentVersion: 'changed' })).rejects.toThrow('status version is stale')
    await expect(readCompleteOrderLines(source([good]), order, { orderId: 71, dealId: 68408, clientGuid: G(99), currency: 'BYN' })).rejects.toThrow('request or client')
    await expect(readCompleteOrderLines(source([{ ...good, Количество: 0 }]), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('incomplete')
    await expect(readCompleteOrderLines(source([{ ...good, СтавкаНДС_Key: null }]), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('incomplete')
    await expect(readCompleteOrderLines(source([good], { Ref_Key: order, DeletionMark: true, DataVersion: 'v1' }), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('deleted')
    await expect(readCompleteOrderLines(source([]), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('empty')
    await expect(readCompleteOrderLines(source([{ ...good, Отменено: true, ПричинаОтмены_Key: '28da17d6-90fb-11ea-9528-00155d008d00' }], { Ref_Key: order, DeletionMark: false, СуммаДокумента: 0, DataVersion: 'v1', Posted: true, Статус: 'Закрыт', Комментарий: '#касса' }), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('cash receipt')
    await expect(readCompleteOrderLines(source([good], { Ref_Key: order, DeletionMark: false, СуммаДокумента: 1000, DataVersion: 'v1' }), order, { orderId: 71, dealId: 68408, clientGuid: PARTNER, currency: 'BYN' })).rejects.toThrow('document total')
  })
})