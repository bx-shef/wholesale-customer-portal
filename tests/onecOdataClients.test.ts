import { DatabaseSync } from 'node:sqlite'
import { describe, expect, it } from 'vitest'
import { migrate } from '../server/db/sqlite'
import { ODataClient } from '../server/services/onecOdata'
import { addressGuid, agreementActive, emptyClientStats, mapClients, paymentTermsOf, readClientSources, readClientSourcesFor, type ClientSources } from '../server/services/onecOdataClients'
import { minskDay, OdataOnec } from '../server/services/onecOdataSource'
import { sqliteVersionStore } from '../server/utils/odataVersions'
import { Client } from '../shared/onec/schemas'

const G = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const TODAY = '2026-10-21'
const base = (over: Partial<ClientSources> = {}): ClientSources => ({
  partners: [{ Ref_Key: G(1).toUpperCase(), Description: ' ООО Ромашка ', Клиент: true, ЗонаДоставки_Key: G(50) }],
  counterparties: [{ Ref_Key: G(2), Партнер_Key: G(1), ИНН: ' 190000001 ' }],
  agreements: [{ Ref_Key: G(3), Партнер_Key: G(1), Статус: 'Действует', Номер: 'С-1', Дата: '2026-01-10T00:00:00', ВидЦен_Key: G(30), Валюта_Key: G(40), Договор_Key: G(4) }],
  contracts: [{ Ref_Key: G(4), Номер: 'Д-1', ДопустимаяСуммаЗадолженности: 1000.555 }],
  contacts: [{ Ref_Key: G(1), LineNumber: '1', Тип: 'Адрес', Вид_Key: G(60), Представление: 'Минск, ул. Ленина, 1', Город: 'Минск' }],
  zones: new Map([[G(50), 'Минск-Север']]),
  currencies: new Map([[G(40), 'BYN']]),
  blocked: new Set(),
  ...over,
})

describe('agreementActive', () => {
  const a = { Ref_Key: G(3), Статус: 'Действует' }
  it('статус, пометка удаления и даты действия', () => {
    expect(agreementActive(a, TODAY)).toBe(true)
    expect(agreementActive({ ...a, Статус: 'Закрыто' }, TODAY)).toBe(false)
    expect(agreementActive({ ...a, DeletionMark: true }, TODAY)).toBe(false)
    expect(agreementActive({ ...a, ДатаОкончанияДействия: '2026-10-20T00:00:00' }, TODAY)).toBe(false)
    expect(agreementActive({ ...a, ДатаОкончанияДействия: '2026-10-21T00:00:00' }, TODAY)).toBe(true)
    expect(agreementActive({ ...a, ДатаОкончанияДействия: '0001-01-01T00:00:00' }, TODAY)).toBe(true)
    expect(agreementActive({ ...a, ДатаНачалаДействия: '2026-10-22T00:00:00' }, TODAY)).toBe(false)
  })
})

describe('mapClients', () => {
  it('переносит партнёра, УНП, зону, адрес и соглашение в форму контракта', () => {
    const [r] = mapClients(base(), TODAY)
    expect(r!.client).toMatchObject({
      guid: G(1), name: 'ООО Ромашка', unp: '190000001', city: 'Минск', address: 'Минск, ул. Ленина, 1',
      region: { guid: G(50), name: 'Минск-Север' }, shipmentBlocked: false, deleted: false,
      contract: { guid: G(3), number: 'С-1', date: '2026-01-10', priceTypeGuid: G(30), currency: 'BYN', creditLimit: 1000.56, debt: 0 },
    })
    expect(r!.client.deliveryAddresses).toHaveLength(1)
    expect(Client.safeParse({ ...r!.client, changedAt: '2026-10-21T00:00:00+03:00' }).success).toBe(true)
  })

  it('несколько действующих соглашений — самое позднее; без соглашения — договора нет', () => {
    const stats = emptyClientStats()
    const two = base({ agreements: [...base().agreements, { ...base().agreements[0]!, Ref_Key: G(5), Дата: '2026-05-01T00:00:00' }] })
    expect(mapClients(two, TODAY, stats)[0]!.client.contract?.guid).toBe(G(5))
    // Все действующие — для выбора в корзине (#46), основное первым.
    expect(mapClients(two, TODAY)[0]!.client.contracts.map(c => c.guid)).toEqual([G(5), G(3)])
    expect(stats.manyAgreements).toBe(1)
    const none = mapClients(base({ agreements: [] }), TODAY, stats)
    expect(none[0]!.client.contract).toBeNull()
    // Без соглашения клиент остаётся (вход решает CRM), просто без договора: цен и заказа нет.
    expect(none[0]!.client.deleted).toBe(false)
    expect(stats.noAgreement).toBe(1)
  })

  it('без вида цен или валюты — договора нет; соглашение с видом цен выигрывает у более позднего без него', () => {
    const s = emptyClientStats()
    const a0 = base().agreements[0]!
    expect(mapClients(base({ agreements: [{ ...a0, ВидЦен_Key: undefined }] }), TODAY, s)[0]!.client.contract).toBeNull()
    expect(s.noPriceType).toBe(1)
    // Соглашение действует, но без вида цен — клиент остаётся (договора нет), а не удалённым.
    expect(mapClients(base({ agreements: [{ ...a0, ВидЦен_Key: undefined }] }), TODAY)[0]!.client.deleted).toBe(false)
    // Истёкшее соглашение — как его отсутствие: договора нет.
    expect(mapClients(base({ agreements: [{ ...a0, ДатаОкончанияДействия: '2026-10-20T00:00:00' }] }), TODAY)[0]!.client.contract).toBeNull()
    expect(mapClients(base({ currencies: new Map([[G(40), 'USD']]) }), TODAY, s)[0]!.client.contract?.currency).toBe('USD')
    expect(mapClients(base({ currencies: new Map() }), TODAY, s)[0]!.client.contract).toBeNull()
    expect(s.noCurrency).toBe(1)
    // Типовое соглашение (ссылка на типовое заполнена) клиенту не отдаём; единственное типовое — договора нет.
    const typical = { ...a0, Ref_Key: G(8), Дата: '2026-09-01T00:00:00', Типовое: false, Соглашение_Key: G(9) }
    expect(mapClients(base({ agreements: [a0, typical] }), TODAY)[0]!.client.contracts.map(c => c.guid)).toEqual([G(3)])
    expect(mapClients(base({ agreements: [typical] }), TODAY)[0]!.client.contract).toBeNull()
    const late = { ...a0, Ref_Key: G(7), Дата: '2026-09-01T00:00:00', ВидЦен_Key: undefined }
    expect(mapClients(base({ agreements: [a0, late] }), TODAY)[0]!.client.contract?.guid).toBe(G(3))
  })

  it('равные даты — по ссылке, не по порядку; начало действия важнее даты', () => {
    const a0 = base().agreements[0]!
    const b = { ...a0, Ref_Key: G(2) }
    expect(mapClients(base({ agreements: [a0, b] }), TODAY)[0]!.client.contract?.guid).toBe(G(2))
    expect(mapClients(base({ agreements: [b, a0] }), TODAY)[0]!.client.contract?.guid).toBe(G(2))
    const started = { ...a0, Ref_Key: G(9), Дата: '2025-01-01T00:00:00', ДатаНачалаДействия: '2026-06-01T00:00:00' }
    expect(mapClients(base({ agreements: [a0, started] }), TODAY)[0]!.client.contract?.guid).toBe(G(9))
  })

  it('номер и дата — из договора, если у соглашения пусто; без обеих дат — 2000-01-01', () => {
    const a0 = { ...base().agreements[0]!, Номер: '', Дата: '0001-01-01T00:00:00' }
    const c = mapClients(base({ agreements: [a0], contracts: [{ Ref_Key: G(4), Номер: 'Д-1', Дата: '2025-03-04T00:00:00' }] }), TODAY)[0]!.client.contract!
    expect(c).toMatchObject({ number: 'Д-1', date: '2025-03-04' })
    expect(mapClients(base({ agreements: [a0], contracts: [] }), TODAY)[0]!.client.contract!.date).toBe('2000-01-01')
  })

  it('ссылки в верхнем регистре сопоставляются; удалённый контрагент и не-адрес не берутся; адреса без дублей', () => {
    const s = emptyClientStats()
    const H = 'abcdef00-0000-0000-0000-00000000000a'
    const up = mapClients(base({ partners: [{ Ref_Key: H, Клиент: true }], counterparties: [{ Ref_Key: G(2), Партнер_Key: H.toUpperCase(), ИНН: '7' }], agreements: [{ ...base().agreements[0]!, Партнер_Key: H.toUpperCase() }] }), TODAY)[0]!.client
    expect(up).toMatchObject({ unp: '7', contract: { guid: G(3) } })
    const r = mapClients(base({
      counterparties: [{ Ref_Key: G(2), Партнер_Key: G(1).toUpperCase(), ИНН: '1', DeletionMark: true }, { Ref_Key: G(3), Партнер_Key: G(1).toUpperCase(), ИНН: '2' }],
      agreements: [{ ...base().agreements[0]!, Партнер_Key: G(1).toUpperCase() }],
      contacts: [
        ...base().contacts, ...base().contacts,
        { Ref_Key: G(1), Тип: 'Телефон', Представление: '+375 29 000' },
      ],
    }), TODAY, s)[0]!.client
    expect(r.unp).toBe('2')
    expect(r.contract).not.toBeNull()
    expect(r.deliveryAddresses).toHaveLength(1)
    const none = mapClients(base({ counterparties: [{ Ref_Key: G(2), Партнер_Key: G(1), ИНН: '1', DeletionMark: true }] }), TODAY, s)[0]!.client
    expect(none.unp).toBe('')
  })

  it('checkedClients: строка, ломающая контракт, — ошибка contract', async () => {
    const { checkedClients } = await import('../server/services/onecOdataClients')
    const [ok] = mapClients(base(), TODAY)
    expect(checkedClients([ok!])).toHaveLength(1)
    expect(() => checkedClients([{ ...ok!, client: { ...ok!.client, region: { guid: 'x', name: 'z' } } }])).toThrow(expect.objectContaining({ kind: 'contract' }))
  })

  it('unsupportedFlowsFor: потока «clients» больше нет — компании заводит обмен 1С', async () => {
    const { unsupportedFlowsFor } = await import('../server/services/onecOdataSource')
    expect(unsupportedFlowsFor({ onecMock: false, onecMode: 'odata', onecOdataOrders: false, onecOdataTrips: false })).toEqual(['orders', 'trips', 'images', 'schedule'])
    expect(unsupportedFlowsFor({ onecMock: false, onecMode: 'odata', onecOdataOrders: true, onecOdataTrips: true, onecOdataImages: true })).toEqual(['schedule'])
  })

  it('sampleName: организации — как есть, прочее (ИП — ФИО) — скрыто', async () => {
    const { sampleName } = await import('../server/utils/odataProbe')
    expect(sampleName('ООО «Ромашка»')).toBe('ООО «Ромашка»')
    expect(sampleName('Частное унитарное предприятие «Бета»')).toBe('Частное унитарное предприятие «Бета»')
    expect(sampleName('Частное лицо Иванов И.И.')).toBe('Ча… (24 симв.)')
    expect(sampleName('Уп Иванов')).toBe('Уп… (9 симв.)')
    expect(sampleName('Иванов Иван Иванович')).toBe('Ив… (20 симв.)')
    expect(sampleName('ИП Иванов')).toBe('ИП… (9 симв.)')
  })

  it('адрес доставки точки имеет приоритет над юридическим, запасной адрес сохраняется', () => {
    const legal = { Ref_Key: G(1), Тип: 'Адрес', Вид_Key: G(60), Представление: 'Юридический адрес', Город: 'Ивацевичи' }
    const delivery = { ...legal, Вид_Key: 'f442b76e-be7a-11e5-93ed-00226408a4de', Представление: 'Адрес точки' }
    const selected = mapClients(base({ contacts: [legal, delivery] }), TODAY)[0]!.client
    expect(selected.deliveryAddresses.map(a => a.address)).toEqual(['Адрес точки'])
    expect(selected.address).toBe('Адрес точки')
    expect(mapClients(base({ contacts: [legal] }), TODAY)[0]!.client.deliveryAddresses.map(a => a.address)).toEqual(['Юридический адрес'])
  })
  it('город доставки — бизнес-регион партнёра; без него — зона (2026-11-18)', () => {
    const partners = [{ ...base().partners[0]!, БизнесРегион_Key: G(70) }]
    const regions = new Map([[G(70), 'Иваново']])
    // зоны нет — GUID бизнес-региона
    const noZone = [{ ...partners[0]!, ЗонаДоставки_Key: undefined }]
    expect(mapClients(base({ partners: noZone, regions }), TODAY)[0]!.client.region).toEqual({ guid: G(70), name: 'Иваново' })
    // справочник не опубликован — зона
    expect(mapClients(base({ partners, regions: new Map() }), TODAY)[0]!.client.region).toEqual({ guid: G(50), name: 'Минск-Север' })
    // есть и зона, и бизнес-регион: GUID зоны (ключ рейсов 1С), имя бизнес-региона
    expect(mapClients(base({ partners, regions }), TODAY)[0]!.client.region).toEqual({ guid: G(50), name: 'Иваново' })
  })

  it('справочник бизнес-регионов: 404 — пусто, другой сбой — ошибка', async () => {
    const { readRegions } = await import('../server/services/onecOdataClients')
    const { OnecError } = await import('../server/services/onec')
    const fail = (st: number) => ({ list: async () => { throw new OnecError('http', 'x', st) } }) as never
    expect((await readRegions(fail(404))).size).toBe(0)
    await expect(readRegions(fail(500))).rejects.toThrow()
  })

  it('запрет отгрузки, без зоны, не клиент, помечен на удаление', () => {
    const s = emptyClientStats()
    const rows = mapClients(base({
      partners: [...base().partners, { Ref_Key: G(9), Клиент: false }, { Ref_Key: G(8), DeletionMark: true, Клиент: true }],
      blocked: new Set([G(1)]),
      zones: new Map(),
    }), TODAY, s)
    expect(rows.map(r => r.client.guid)).toEqual([G(1), G(8)])
    expect(rows[0]!.client).toMatchObject({ shipmentBlocked: true, region: null })
    expect(rows[1]!.client).toMatchObject({ deleted: true, unp: '', contract: null, deliveryAddresses: [] })
    expect(s).toMatchObject({ clients: 2, blocked: 1, noZone: 2, noUnp: 1, noAddress: 1 })
  })

  it('версия меняется, когда меняется видимое клиенту; адрес — устойчивый GUID', async () => {
    const v1 = mapClients(base(), TODAY)[0]!.version
    expect(mapClients(base(), TODAY)[0]!.version).toBe(v1)
    expect(mapClients(base({ zones: new Map([[G(50), 'Минск-Юг']]) }), TODAY)[0]!.version).not.toBe(v1)
    const { clientVersion } = await import('../server/services/onecOdataClients')
    const c = mapClients(base(), TODAY)[0]!.client
    expect(clientVersion({ ...c, changedAt: '2026-01-01T00:00:00+03:00' })).toBe(clientVersion(c))
    expect(addressGuid(G(1), G(60), 'А')).toBe(addressGuid(G(1), G(60), 'А'))
    expect(addressGuid(G(1), G(60), 'А')).not.toBe(addressGuid(G(1), G(60), 'Б'))
    expect(addressGuid(G(1), G(60), 'А')).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/)
  })
})

describe('readClientSources и OdataOnec.clients', () => {
  const fake = (fail: string[] = []): typeof fetch => async (u) => {
    const url = decodeURIComponent(String(u))
    const set = /standard\.odata\/([^?]+)\?/.exec(url)![1]!
    if (fail.includes(set)) return new Response('', { status: 404 })
    const data: Record<string, unknown[]> = {
      Catalog_Партнеры: base().partners,
      Catalog_Контрагенты: base().counterparties,
      Catalog_СоглашенияСКлиентами: base().agreements,
      Catalog_ДоговорыКонтрагентов: base().contracts,
      Catalog_Партнеры_КонтактнаяИнформация: base().contacts,
      Catalog_ЗоныДоставки: [{ Ref_Key: G(50), Description: 'Минск-Север' }],
      Catalog_Валюты: [{ Ref_Key: G(40), Code: '933', Description: 'BYN' }],
      Catalog_СегментыПартнеров: [{ Ref_Key: G(70), ЗапретОтгрузки: true }, { Ref_Key: G(71), ЗапретОтгрузки: false }],
      Catalog_СегментыПартнеров_ПартнерыПоСегменту: [{ Ref_Key: G(70), Партнер_Key: G(1) }, { Ref_Key: G(71), Партнер_Key: G(2) }],
    }
    if (set === 'Catalog_Партнеры') expect(url).toContain('$filter=Клиент eq true')
    return Response.json({ value: data[set] ?? [] })
  }
  const client = (f: typeof fetch) => new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: f })

  it('читает всё, запрет отгрузки — по сегменту с запретом', async () => {
    const src = await readClientSources(client(fake()))
    expect([...src.blocked]).toEqual([G(1)])
  })

  it('обязательные наборы: не прочитались — прогон падает', async () => {
    for (const set of ['Catalog_Партнеры', 'Catalog_Контрагенты', 'Catalog_СоглашенияСКлиентами', 'Catalog_ДоговорыКонтрагентов', 'Catalog_Партнеры_КонтактнаяИнформация', 'Catalog_ЗоныДоставки', 'Catalog_Валюты'])
      await expect(readClientSources(client(fake([set]))), set).rejects.toBeInstanceOf(Error)
  })

  it('сегменты убраны из публикации (404) — клиенты грузятся без запрета отгрузки (стенд 2026-10-30)', async () => {
    for (const set of ['Catalog_СегментыПартнеров', 'Catalog_СегментыПартнеров_ПартнерыПоСегменту']) {
      const r = await readClientSources(client(fake([set])))
      expect(r.blocked.size, set).toBe(0)
      expect(r.partners.length, set).toBeGreaterThan(0)
    }
  })

  it('пустой набор соглашений при живых партнёрах — сбой, а не «все удалены»', async () => {
    const f: typeof fetch = async (u, i) => decodeURIComponent(String(u)).includes('Catalog_СоглашенияСКлиентами?') ? Response.json({ value: [] }) : fake()(u, i)
    await expect(readClientSources(client(f))).rejects.toThrow('no rows')
  })

  it('без сегментов с запретом участников не спрашиваем; удалённый сегмент не блокирует', async () => {
    const urls: string[] = []
    const f = fake()
    const spy: typeof fetch = async (u, i) => {
      const url = decodeURIComponent(String(u))
      urls.push(url)
      if (url.includes('Catalog_СегментыПартнеров?')) return Response.json({ value: [{ Ref_Key: G(70), ЗапретОтгрузки: true, DeletionMark: true }] })
      return f(u, i)
    }
    const src = await readClientSources(client(spy))
    expect(src.blocked.size).toBe(0)
    expect(urls.some(u => u.includes('ПартнерыПоСегменту'))).toBe(false)
  })

  it('OdataOnec.clients: страница контракта, момент держится, пока клиент не изменился', async () => {
    const db = new DatabaseSync(':memory:')
    migrate(db)
    let clock = new Date('2026-10-21T10:00:00Z')
    const api = new OdataOnec(client(fake()), sqliteVersionStore(db), { now: () => clock, ttlMs: 0 })
    const p1 = await api.clients({})
    expect(p1.items.map(c => c.guid)).toEqual([G(1)])
    expect(p1.items[0]!.shipmentBlocked).toBe(true)
    clock = new Date('2026-10-21T11:00:00Z')
    expect((await api.clients({})).items[0]!.changedAt).toBe(p1.items[0]!.changedAt)
  })

  it('minskDay — дата по Минску', () => {
    expect(minskDay(new Date('2026-10-20T21:30:00Z'))).toBe('2026-10-21')
    expect(minskDay(new Date('2026-10-20T20:59:00Z'))).toBe('2026-10-20')
  })
})

describe('стенд: runODataClientsProbe', async () => {
  const { runODataClientsProbe } = await import('../server/utils/odataProbe')
  it('счётчики, распределения и образец; партнёры не читаются — fail с причиной', async () => {
    const data: Record<string, unknown[]> = {
      Catalog_Партнеры: base().partners,
      Catalog_СоглашенияСКлиентами: [...base().agreements, { Ref_Key: G(6), Партнер_Key: G(1), Статус: 'Закрыто' }],
      Catalog_ЗоныДоставки: [{ Ref_Key: G(50), Description: 'Минск-Север' }],
      Catalog_ВидыЦен: [{ Ref_Key: G(30), Description: 'Опт' }],
      Catalog_Валюты: [{ Ref_Key: G(40), Code: '933', Description: 'BYN' }],
    }
    const fake: typeof fetch = async (u) => {
      const set = /standard\.odata\/([^?]+)\?/.exec(decodeURIComponent(String(u)))![1]!
      return Response.json({ value: data[set] ?? [] })
    }
    const [c, order] = await runODataClientsProbe({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: fake })
    // Адресов в данных нет — тестовый заказ пропущен, а не упал.
    expect(order).toMatchObject({ id: 'order', status: 'skip' })
    expect(c).toMatchObject({ status: 'ok' })
    expect(c!.detail).toContain('клиентов: 1, с соглашением: 1')
    const fields = Object.fromEntries(c!.fields!.map(f => [f.name, f.properties.map(p => p.name)]))
    expect(fields['Статусы соглашений']).toEqual(['Действует: 1', 'Закрыто: 1'])
    expect(fields['Виды цен в соглашениях']).toEqual(['Опт: 1'])
    expect(fields['Образец']![0]).toContain('ОО… (11 симв.) · УНП нет · Минск-Север · соглашение С-1 · Опт · BYN')
    const bad = await runODataClientsProbe({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: async () => new Response('', { status: 403 }) })
    expect(bad[0]).toMatchObject({ status: 'fail' })
    expect(bad[0]!.detail).toContain('403')
  })
})

describe('readClientSourcesFor — один клиент по GUID', () => {
  const sets: string[] = []
  const fake = (partners: unknown[], extra: Record<string, unknown[]> = {}): typeof fetch => async (u) => {
    const url = decodeURIComponent(String(u))
    const set = /standard\.odata\/([^?]+)\?/.exec(url)![1]!
    sets.push(`${set} ${/\$filter=([^&]*)/.exec(url)?.[1] ?? ''}`)
    const data: Record<string, unknown[]> = {
      Catalog_Партнеры: partners,
      Catalog_Контрагенты: base().counterparties,
      Catalog_СоглашенияСКлиентами: base().agreements,
      Catalog_ДоговорыКонтрагентов: base().contracts,
      Catalog_Партнеры_КонтактнаяИнформация: base().contacts,
      Catalog_ЗоныДоставки: [{ Ref_Key: G(50), Description: 'Минск-Север' }],
      Catalog_Валюты: [{ Ref_Key: G(40), Code: '933', Description: 'BYN' }],
      Catalog_СегментыПартнеров_ПартнерыПоСегменту: [],
      Catalog_СегментыПартнеров: [],
      ...extra,
    }
    return Response.json({ value: data[set] ?? [] })
  }
  const client = (f: typeof fetch) => new ODataClient({ baseUrl: 'https://x/b/odata/standard.odata', auth: { kind: 'bearer', token: 't' }, fetch: f })

  it('каждый запрос — с фильтром по этому партнёру; клиент в форме контракта', async () => {
    sets.length = 0
    const src = await readClientSourcesFor(client(fake(base().partners)), G(1))
    expect(src).not.toBeNull()
    for (const s of sets.filter(s => /Контрагенты|Соглашения|КонтактнаяИнформация|ПартнерыПоСегменту/.test(s))) expect(s, s).toContain(`guid'${G(1)}'`)
    expect(sets.find(s => s.startsWith('Catalog_Партнеры '))).toContain(`Ref_Key eq guid'${G(1)}'`)
    expect(sets.find(s => s.startsWith('Catalog_ДоговорыКонтрагентов'))).toContain(`Ref_Key eq guid'${G(4)}'`)
    expect(mapClients(src!, TODAY)[0]!.client.contract?.guid).toBe(G(3))
  })

  it('нет партнёра или он не клиент — null; сегмент с запретом — запрет отгрузки', async () => {
    expect(await readClientSourcesFor(client(fake([])), G(1))).toBeNull()
    expect(await readClientSourcesFor(client(fake([{ ...base().partners[0]!, Клиент: false }])), G(1))).toBeNull()
    const src = await readClientSourcesFor(client(fake(base().partners, {
      Catalog_СегментыПартнеров_ПартнерыПоСегменту: [{ Ref_Key: G(70), Партнер_Key: G(1) }],
      Catalog_СегментыПартнеров: [{ Ref_Key: G(70), ЗапретОтгрузки: true }],
    })), G(1))
    expect([...src!.blocked]).toEqual([G(1)])
  })

  it('OdataOnec.clientByGuid: клиент с моментом изменения; чужой GUID в фильтр не подставить', async () => {
    const db = new DatabaseSync(':memory:')
    migrate(db)
    const api = new OdataOnec(client(fake(base().partners)), sqliteVersionStore(db), { now: () => new Date('2026-10-21T09:00:00Z') })
    const c = await api.clientByGuid(G(1))
    expect(c?.guid).toBe(G(1))
    expect(c?.changedAt).toBeTruthy()
    await expect(api.clientByGuid("x' or 1 eq 1")).rejects.toThrow()
  })
})

describe('рейсы по OData включены по умолчанию (владелец 2026-10-27: руками не грузим)', () => {
  it('пустой ONEC_ODATA_TRIPS — включено, false — выключено', async () => {
    const { readServerEnv: readEnv } = await import('../server/utils/env')
    expect(readEnv({}).onecOdataTrips).toBe(true)
    expect(readEnv({ ONEC_ODATA_TRIPS: 'false' }).onecOdataTrips).toBe(false)
  })
})

describe('сегменты партнёров необязательны (стенд 2026-10-30: выпали из публикации)', () => {
  it('404 — пусто, прочий сбой — пробрасывается', async () => {
    const { optionalSet } = await import('../server/services/onecOdataClients')
    const { OnecError } = await import('../server/services/onec')
    expect(await optionalSet(async () => { throw new OnecError('http', 'not found', 404) })).toEqual([])
    await expect(optionalSet(async () => { throw new OnecError('http', 'boom', 500) })).rejects.toThrow('boom')
    expect(await optionalSet(async () => [1])).toEqual([1])
  })
})

describe('причина отказа 1С в журнале (стенд 2026-11-02: 404 без текста)', () => {
  it('JSON — текст 1С; не JSON — начало тела; пусто — имена параметров', async () => {
    const { errorDetail } = await import('../server/services/onecOdata')
    expect(await errorDetail(Response.json({ 'odata.error': { message: { value: 'Сущность не найдена' } } }, { status: 404 }))).toBe(' — Сущность не найдена')
    expect(await errorDetail(new Response('<html><h1>Not Found</h1></html>', { status: 404 }))).toBe(' — Not Found')
    expect(await errorDetail(new Response('', { status: 404 }), { $filter: "x eq 'секрет'", $top: 1 })).toBe(' — пустой ответ (параметры: $filter,$top)')
  })
})

describe('отбор «или» пачками по длине адреса (стенд 2026-11-02: IIS 404.15)', () => {
  it('каждая пачка после кодирования не длиннее предела, ничего не теряется', async () => {
    const { orFilters, FILTER_MAX_ENCODED } = await import('../server/services/onecOdata')
    const terms = Array.from({ length: 60 }, (_, i) => `Заказ eq cast(guid'00000000-0000-4000-8000-${String(i).padStart(12, '0')}', 'Document_ЗаказКлиента')`)
    const parts = orFilters(terms)
    expect(parts.length).toBeGreaterThan(1)
    for (const p of parts) expect(encodeURIComponent(p).length).toBeLessThanOrEqual(FILTER_MAX_ENCODED)
    expect(parts.join(' or ')).toBe(terms.join(' or '))
    expect(orFilters([])).toEqual([])
  })
})

describe('paymentTermsOf', () => {
  it('кредит со сдвигом — отсрочка в днях и текст (как у «Зоровавель», боевая 1С 2026-12-01)', () => {
    expect(paymentTermsOf([{ ВариантОплаты: 'КредитСдвиг', Сдвиг: '35', ПроцентПлатежа: 100, ВариантОтсчета: 'ОтДатыОтгрузки' }])).toEqual({ days: 35, text: 'Отсрочка 35 дн. от даты отгрузки' })
  })
  it('предоплата частью и кредит — оба этапа, отсрочка по кредиту', () => {
    expect(paymentTermsOf([{ ВариантОплаты: 'АвансДоОбеспечения', ПроцентПлатежа: 30 }, { ВариантОплаты: 'КредитСдвиг', Сдвиг: 10, ПроцентПлатежа: 70 }]))
      .toEqual({ days: 10, text: '30% — предоплата; 70% — отсрочка 10 дн. от даты отгрузки' })
  })
  it('кредит без сдвига: КредитСдвиг 0 — при отгрузке, по датам — отсрочка по графику', () => {
    expect(paymentTermsOf([{ ВариантОплаты: 'КредитСдвиг', Сдвиг: 0 }]).text).toBe('Оплата при отгрузке')
    expect(paymentTermsOf([{ ВариантОплаты: 'КредитПоДатам' }]).text).toBe('Отсрочка по графику')
  })
  it('этапов нет — пусто, а не «без отсрочки»', () => {
    expect(paymentTermsOf(undefined)).toEqual({ days: 0, text: '' })
    expect(paymentTermsOf([])).toEqual({ days: 0, text: '' })
  })
})
