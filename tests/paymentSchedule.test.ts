import { describe, expect, it } from 'vitest'
import { ODataClient } from '../server/services/onecOdata'
import { latestPaymentDay, orderBody, paymentStagesFor, readPaymentDue } from '../server/services/onecOdataOrders'
import { OrderRequest } from '../shared/onec/schemas'

// ТЗ1 «Дата последнего платежа» (08.12.2026): этапы графика оплаты — в заказ по соглашению,
// дата по остатку — самая поздняя дата этапов реализации, иначе заказа.
const G = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const at = { orderDay: '2026-12-08', shipmentDay: '2026-12-10' }

describe('этапы графика оплаты заказа по соглашению', () => {
  it('аванс от даты заказа и остаток от отгрузки: даты со сдвигом в календарных днях, суммы — доли итога', () => {
    const rows = paymentStagesFor([
      { LineNumber: '2', ВариантОплаты: 'КредитПослеОтгрузки', ВариантОтсчета: 'ОтДатыОтгрузки', Сдвиг: '14', ПроцентПлатежа: 70 },
      { LineNumber: '1', ВариантОплаты: 'ПредоплатаДоОтгрузки', ВариантОтсчета: 'ОтДатыЗаказа', Сдвиг: 3, ПроцентПлатежа: 30 },
    ], { ...at, total: 100.01 })
    expect(rows).toEqual([
      { LineNumber: '1', ВариантОплаты: 'ПредоплатаДоОтгрузки', ВариантОтсчета: 'ОтДатыЗаказа', Сдвиг: '3', ПроцентПлатежа: 30, ДатаПлатежа: '2026-12-11T00:00:00', СуммаПлатежа: 30 },
      { LineNumber: '2', ВариантОплаты: 'КредитПослеОтгрузки', ВариантОтсчета: 'ОтДатыОтгрузки', Сдвиг: '14', ПроцентПлатежа: 70, ДатаПлатежа: '2026-12-24T00:00:00', СуммаПлатежа: 70.01 },
    ])
  })

  it('итог неизвестен — без сумм; отсчёт не задан — от отгрузки; отрицательный сдвиг — ноль', () => {
    expect(paymentStagesFor([{ ВариантОплаты: 'Кредит', Сдвиг: -5, ПроцентПлатежа: 100 }], at))
      .toEqual([{ LineNumber: '1', ВариантОплаты: 'Кредит', Сдвиг: '0', ПроцентПлатежа: 100, ДатаПлатежа: '2026-12-10T00:00:00' }])
  })

  it('три равные доли: копейки целые, последнему — остаток, не меньше нуля', () => {
    const three = [1, 2, 3].map(n => ({ LineNumber: n, ВариантОплаты: 'Кредит', ПроцентПлатежа: n === 3 ? 33.34 : 33.33 }))
    expect(paymentStagesFor(three, { ...at, total: 100.01 }).map(r => r.СуммаПлатежа)).toEqual([33.33, 33.33, 33.35])
    expect(paymentStagesFor(three, { ...at, total: 0.01 }).map(r => r.СуммаПлатежа)).toEqual([0, 0, 0.01])
  })

  it('этапов нет или процент не 100 — пусто: 1С заполнит по соглашению сама', () => {
    expect(paymentStagesFor([], at)).toEqual([])
    expect(paymentStagesFor([{ ВариантОплаты: 'Кредит', ПроцентПлатежа: 99 }], at)).toEqual([])
  })

  it('этапы и итог уходят в тело заказа; без этапов — поля нет', () => {
    const r = OrderRequest.parse({ externalId: '1', clientGuid: G(1), contractGuid: G(3), deliveryAddressGuid: G(2), deliveryDate: '2026-12-10', items: [{ itemGuid: G(10), qty: 2, price: 10, vatRate: 20 }] })
    const refs = { agreement: { Ref_Key: G(3) }, counterparty: G(6), warehouse: G(50), zone: null, address: 'a', vat: new Map() }
    const b = orderBody(r, { ...refs, paymentStages: [{ ВариантОплаты: 'Кредит', ВариантОтсчета: 'ОтДатыОтгрузки', Сдвиг: 7, ПроцентПлатежа: 100 }] }, new Date('2026-12-08T09:00:00Z'))
    expect(b.ЭтапыГрафикаОплаты).toEqual([{ LineNumber: '1', ВариантОплаты: 'Кредит', ВариантОтсчета: 'ОтДатыОтгрузки', Сдвиг: '7', ПроцентПлатежа: 100, ДатаПлатежа: '2026-12-17T00:00:00', СуммаПлатежа: 24 }])
    expect(orderBody(r, refs, new Date('2026-12-08T09:00:00Z'))).not.toHaveProperty('ЭтапыГрафикаОплаты')
  })
})

// Тестовые ответы завершаются пустой страницей; один сценарий содержит строку на второй.
const paged = (fetch: typeof globalThis.fetch): typeof globalThis.fetch => async (input, init) => {
  const url = new URL(String(input))
  const skip = Number(url.searchParams.get('$skip') ?? 0)
  const special = decodeURIComponent(url.pathname).endsWith('Document_РеализацияТоваровУслуг_Товары') && skip === 5000
  if (skip > 0 && !special) return Response.json({ value: [] })
  return fetch(input, init)
}

describe('дата платежа по остатку из 1С', () => {
  it('самая поздняя дата по заказу; пустая дата 1С — не дата', () => {
    expect(latestPaymentDay([
      { key: 'a', ДатаПлатежа: '2026-12-11T00:00:00' },
      { key: 'a', ДатаПлатежа: '2026-12-24T00:00:00' },
      { key: 'a', ДатаПлатежа: '2026-12-01T00:00:00' },
      { key: 'b', ДатаПлатежа: '0001-01-01T00:00:00' },
      { key: 'c' },
    ])).toEqual(new Map([['a', '2026-12-24']]))
  })

  it('не теряет дату по явной ссылке, когда поле заказа в шапке не опубликовано', async () => {
    const fetch: typeof globalThis.fetch = async (u) => {
      const url = decodeURIComponent(String(u))
      if (url.includes('Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты')) return Response.json({ value: [
        { Ref_Key: G(90), Заказ: G(1), ДатаПлатежа: '2027-01-15T00:00:00' },
      ] })
      if (url.includes('ЗаказКлиента eq')) return Response.json({ 'odata.error': { message: { value: 'Сегмент пути ЗаказКлиента не найден!' } } }, { status: 400 })
      return Response.json({ value: [{ Ref_Key: G(90), Posted: true, DeletionMark: false }] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: paged(fetch) })
    expect(await readPaymentDue(client, [G(1)])).toEqual(new Map([[G(1), '2027-01-15']]))
  })

  it('не подставляет дату заказа, если реализация из этапа оплаты отсутствует', async () => {
    const fetch: typeof globalThis.fetch = async (u) => {
      const url = decodeURIComponent(String(u))
      if (url.includes('Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты')) return Response.json({ value: [{ Ref_Key: G(90), Заказ: G(1), ДатаПлатежа: '2027-01-15T00:00:00' }] })
      return Response.json({ value: [] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: paged(fetch) })
    await expect(readPaymentDue(client, [G(1)])).rejects.toThrow('payment document missing')
  })

  it('не подменяет результат при сетевой ошибке чтения шапки', async () => {
    const fetch: typeof globalThis.fetch = async (u) => {
      const url = decodeURIComponent(String(u))
      if (url.includes('ЗаказКлиента eq')) throw new Error('network')
      return Response.json({ value: [] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: paged(fetch) })
    await expect(readPaymentDue(client, [G(1)])).rejects.toThrow()
  })

  it('проверяет товарные строки на всех страницах реализации', async () => {
    const fetch: typeof globalThis.fetch = async (u) => {
      const url = new URL(String(u))
      const set = decodeURIComponent(url.pathname.split('/').at(-1)!)
      if (set === 'Document_РеализацияТоваровУслуг') return Response.json({ value: [
        { Ref_Key: G(90), ЗаказКлиента: G(1), Posted: true, DeletionMark: false },
      ] })
      if (set === 'Document_РеализацияТоваровУслуг_Товары') {
        const row = { Ref_Key: G(90), ЗаказКлиента: G(1), ЗаказКлиента_Type: 'StandardODATA.Document_ЗаказКлиента' }
        return Response.json({ value: url.searchParams.get('$skip') === '0'
          ? Array.from({ length: 5000 }, (_, i) => ({ ...row, LineNumber: String(i + 1) }))
          : [{ ...row, LineNumber: '5001', ЗаказКлиента: G(2) }] })
      }
      if (set === 'Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты' && url.searchParams.get('$filter')?.includes('Ref_Key eq')) return Response.json({ value: [
        { Ref_Key: G(90), LineNumber: '1', Заказ: '', ДатаПлатежа: '2027-01-15T00:00:00' },
      ] })
      return Response.json({ value: [] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: paged(fetch) })
    expect(await readPaymentDue(client, [G(1)])).toEqual(new Map([[G(1), null]]))
  })
  it.each([true, false])('не подставляет дату при неоднозначной реализации, есть явный этап: %s', async (hasExplicit) => {
    const fetch: typeof globalThis.fetch = async (u) => {
      const url = new URL(String(u))
      const set = decodeURIComponent(url.pathname.split('/').at(-1)!)
      const filter = url.searchParams.get('$filter') ?? ''
      if (set === 'Document_РеализацияТоваровУслуг') return Response.json({ value: [
        { Ref_Key: G(90), ЗаказКлиента: G(1), Posted: true, DeletionMark: false },
      ] })
      if (set === 'Document_РеализацияТоваровУслуг_Товары') return Response.json({ value: [
        { Ref_Key: G(90), LineNumber: '1', ЗаказКлиента: G(1), ЗаказКлиента_Type: 'StandardODATA.Document_ЗаказКлиента' },
        { Ref_Key: G(90), LineNumber: '2', ЗаказКлиента: G(2), ЗаказКлиента_Type: 'StandardODATA.Document_ЗаказКлиента' },
      ] })
      if (set === 'Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты') {
        const explicit = hasExplicit ? [{ Ref_Key: G(90), LineNumber: '1', Заказ: G(1), ДатаПлатежа: '2027-01-10T00:00:00' }] : []
        return Response.json({ value: filter.includes('Ref_Key eq')
          ? [...explicit, { Ref_Key: G(90), LineNumber: '2', Заказ: '', ДатаПлатежа: '2027-01-15T00:00:00' }]
          : explicit })
      }
      return Response.json({ value: [
        { Ref_Key: G(1), ДатаПлатежа: '2027-01-05T00:00:00' },
        { Ref_Key: G(2), ДатаПлатежа: '2027-01-05T00:00:00' },
      ] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: paged(fetch) })
    expect(await readPaymentDue(client, [G(1), G(2)])).toEqual(new Map([[G(1), null], [G(2), null]]))
  })
  it('находит неоднозначную реализацию по товару, если заказ шапки вне выборки', async () => {
    const fetch: typeof globalThis.fetch = async (u) => {
      const url = new URL(String(u))
      const set = decodeURIComponent(url.pathname.split('/').at(-1)!)
      const filter = url.searchParams.get('$filter') ?? ''
      if (set === 'Document_РеализацияТоваровУслуг') return Response.json({ value: filter.includes('ЗаказКлиента eq') ? [] : [
        { Ref_Key: G(90), ЗаказКлиента: G(1), Posted: true, DeletionMark: false },
      ] })
      if (set === 'Document_РеализацияТоваровУслуг_Товары') return Response.json({ value: [
        { Ref_Key: G(90), LineNumber: '1', ЗаказКлиента: G(2), ЗаказКлиента_Type: 'StandardODATA.Document_ЗаказКлиента' },
      ] })
      if (set === 'Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты') return Response.json({ value: filter.includes('Ref_Key eq') ? [
        { Ref_Key: G(90), LineNumber: '1', Заказ: '', ДатаПлатежа: '2027-01-15T00:00:00' },
      ] : [] })
      return Response.json({ value: [{ Ref_Key: G(2), ДатаПлатежа: '2027-01-05T00:00:00' }] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: paged(fetch) })
    expect(await readPaymentDue(client, [G(2)])).toEqual(new Map([[G(2), null]]))
  })
  it('дата берётся из этапа реализации, если заказ указан только в шапке', async () => {
    const fetch: typeof globalThis.fetch = async (u) => {
      const url = decodeURIComponent(String(u))
      const set = decodeURIComponent(new URL(String(u)).pathname.split('/').at(-1)!)
      if (set === 'Document_РеализацияТоваровУслуг') {
        if (url.includes('ЗаказКлиента')) return Response.json({ value: [
          { Ref_Key: G(90), ЗаказКлиента: G(1), Posted: true, DeletionMark: false },
          { Ref_Key: G(91), ЗаказКлиента: G(1), Posted: true, DeletionMark: true },
          { Ref_Key: G(92), ЗаказКлиента: G(1), Posted: false, DeletionMark: false },
          { Ref_Key: G(93), ЗаказКлиента: G(2), Posted: true, DeletionMark: false },
        ] })
        return Response.json({ value: [{ Ref_Key: G(93), Posted: true, DeletionMark: false }] })
      }
      if (set === 'Document_РеализацияТоваровУслуг_Товары') return Response.json({ value: [
        { Ref_Key: G(90), LineNumber: '1', ЗаказКлиента: G(1), ЗаказКлиента_Type: 'StandardODATA.Document_ЗаказКлиента' },
      ] })
      if (set === 'Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты') {
        if (url.includes('Заказ eq')) return Response.json({ value: [
          { Ref_Key: G(93), Заказ: G(1), ДатаПлатежа: '2027-01-10T00:00:00' },
        ] })
        return Response.json({ value: [
          { Ref_Key: G(90), LineNumber: '1', Заказ: '', ДатаПлатежа: '2027-01-15T00:00:00' },
          { Ref_Key: G(91), LineNumber: '1', Заказ: '', ДатаПлатежа: '2028-01-01T00:00:00' },
          { Ref_Key: G(92), LineNumber: '1', Заказ: '', ДатаПлатежа: '2029-01-01T00:00:00' },
        ] })
      }
      return Response.json({ value: [] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: paged(fetch) })
    expect(await readPaymentDue(client, [G(1)])).toEqual(new Map([[G(1), '2027-01-15']]))
  })
  it('реализация главнее заказа; без реализации — этапы заказа', async () => {
    const asked: string[] = []
    const fetch: typeof globalThis.fetch = async (u) => {
      const url = decodeURIComponent(String(u))
      const set = /standard\.odata\/([^?(]+)/.exec(url)![1]!
      asked.push(set)
      const data: Record<string, unknown[]> = {
        Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты: [
          { Ref_Key: G(90), Заказ: G(1).toUpperCase(), ДатаПлатежа: '2026-12-30T00:00:00' },
          // Удалённая реализация с поздней датой и непроведённая — не в счёт.
          { Ref_Key: G(91), Заказ: G(1), ДатаПлатежа: '2027-03-01T00:00:00' },
          { Ref_Key: G(92), Заказ: G(2), ДатаПлатежа: '2027-03-01T00:00:00' },
        ],
        Document_РеализацияТоваровУслуг: [{ Ref_Key: G(90), ЗаказКлиента: G(1), Posted: true, DeletionMark: false }, { Ref_Key: G(91), ЗаказКлиента: G(1), Posted: true, DeletionMark: true }, { Ref_Key: G(92), ЗаказКлиента: G(2), Posted: false, DeletionMark: false }],
        Document_ЗаказКлиента_ЭтапыГрафикаОплаты: [{ Ref_Key: G(2), ДатаПлатежа: '2026-12-20T00:00:00' }],
      }
      return Response.json({ value: data[set] ?? [] })
    }
    const client = new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: paged(fetch) })
    expect(await readPaymentDue(client, [G(1), G(2)])).toEqual(new Map([[G(1), '2026-12-30'], [G(2), '2026-12-20']]))
    expect(asked).toEqual(['Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты', 'Document_РеализацияТоваровУслуг', 'Document_РеализацияТоваровУслуг', 'Document_РеализацияТоваровУслуг_Товары', 'Document_РеализацияТоваровУслуг_Товары', 'Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты', 'Document_ЗаказКлиента_ЭтапыГрафикаОплаты'])
    expect(await readPaymentDue(client, [])).toEqual(new Map())
  })
})
