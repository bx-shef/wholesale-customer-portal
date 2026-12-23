/**
 * Доставка из 1С (решение владельца 2026-10-19): график по регионам и задания на перевозку
 * только читаются — база ЛК, мок, вкладка «Ближайшие доставки» в Битрикс24.
 */
import { describe, expect, it, vi } from 'vitest'
import { openDatabase } from '../server/db/sqlite'
import { createDeliveryStore } from '../server/utils/delivery'
import { deliveriesWindow, readDeliveries } from '../server/utils/deliveriesTab'
import { createClientStore } from '../server/utils/clients'
import { deliveryView, nextDelivery, parseScheduleEnv, scheduleFromOnec } from '../shared/delivery'
import { createMockState, handleMockRequest, ORDER_TIMELINE, type MockRequest } from '../server/mocks/onec/mock'
import type { DeliveryScheduleT, TripT } from '../shared/onec/schemas'

const g = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const brest: DeliveryScheduleT = { regionGuid: g(1).toUpperCase(), regionName: 'Брест', weekdays: [2, 5], cutoffDaysBefore: 1, cutoffTime: '16:00', arrivalFrom: '10:00', arrivalTo: '14:00', exceptions: [] }
const trip = (over: Partial<TripT> = {}): TripT => ({
  guid: g(10), number: 'ЦБ-00001048', status: 'loading', plannedStart: '2026-10-20T08:00:00.000+03:00', plannedEnd: null, actualStart: null, actualEnd: null,
  vehicle: 'АМ 3634-1', regionGuids: [g(1)], orders: [{ orderGuid: g(20), number: '00ЦБ-000224', clientGuid: g(30) }], changedAt: '2026-10-19T09:00:00.000Z', deleted: false, ...over,
})

describe('график доставки из 1С', () => {
  it('ближайший рейс считается по бизнес-региону клиента, а не по городу', () => {
    const s = scheduleFromOnec(brest)
    expect(s).toMatchObject({ region: g(1), cutoffMinutes: 16 * 60, arrivalFromMinutes: 600, arrivalToMinutes: 840 })
    // Понедельник 19.10.2026 12:00 по Минску: до отсечки в 16:00 — рейс во вторник.
    expect(nextDelivery([s], g(1), new Date('2026-10-19T09:00:00Z'))?.date).toBe('2026-10-20')
    expect(nextDelivery([s], null, new Date('2026-10-19T09:00:00Z'))).toBeNull()
    expect(nextDelivery([s], g(2), new Date('2026-10-19T09:00:00Z'))).toBeNull()
  })

  it('график приходит целиком: регион, пропавший из ответа, удаляется', () => {
    const store = createDeliveryStore(openDatabase(':memory:'))
    store.saveSchedules([brest, { ...brest, regionGuid: g(2), regionName: 'Гомель' }])
    store.saveSchedules([brest])
    expect(store.schedules().map(s => s.region)).toEqual([g(1)])
  })
})

describe('задания на перевозку в базе ЛК', () => {
  it('окно недели, удалённые скрыты, имя клиента и региона — из базы', () => {
    const db = openDatabase(':memory:')
    const store = createDeliveryStore(db)
    store.saveSchedules([brest])
    createClientStore(db).save([{ guid: g(30), name: 'ООО «Клиент»', unp: '', address: '', city: 'Брест', region: { guid: g(1), name: 'Брест' }, shipmentBlocked: true, managerEmail: '', contract: null, deliveryAddresses: [], changedAt: '2026-10-01T00:00:00Z', deleted: false }])
    store.saveTrips([trip(), trip({ guid: g(11), deleted: true }), trip({ guid: g(12), plannedStart: '2026-11-30T08:00:00.000+03:00' })])
    const { from, to } = deliveriesWindow(new Date('2026-10-19T21:30:00Z'))
    expect(from.toISOString()).toBe('2026-10-19T21:00:00.000Z')
    const up = store.upcoming(from, to)
    expect(up.map(t => t.guid)).toEqual([g(10)])
    expect(up[0]).toMatchObject({ regions: ['Брест'], orders: [{ number: '00ЦБ-000224', clientName: 'ООО «Клиент»' }] })
    expect(createClientStore(db).get(g(30))).toMatchObject({ regionGuid: g(1), shipmentBlocked: true })
    expect(store.trip(g(10))).toMatchObject({ status: 'loading' })
  })
})

describe('вкладка «Ближайшие доставки»', () => {
  const upcoming = vi.fn(() => [])
  it('только с портала, где стоит приложение, и с живым токеном сотрудника', async () => {
    const userCall = vi.fn(async () => ({ ID: '5', UF_DEPARTMENT: [1] }))
    expect((await readDeliveries({ domain: 'evil.by', authId: 't' }, { allowedHosts: ['crm.algena.by'], userCall, upcoming })).status).toBe(403)
    expect(userCall).not.toHaveBeenCalled()
    const failing = vi.fn(async () => { throw new Error('expired_token') })
    expect((await readDeliveries({ domain: 'https://crm.algena.by', authId: 't' }, { allowedHosts: ['crm.algena.by'], userCall: failing, upcoming })).status).toBe(403)
    const ok = await readDeliveries({ domain: 'https://crm.algena.by', authId: 't' }, { allowedHosts: ['crm.algena.by'], userCall, upcoming })
    expect(ok.status).toBe(200)
    expect(userCall).toHaveBeenCalledWith('crm.algena.by', 't', 'user.current', {})
  })

  it('экстранет и внешние пользователи без подразделения — отказ, если не администратор', async () => {
    const extranet = vi.fn(async (_h: string, _t: string, m: string) => (m === 'user.current' ? { ID: '9', UF_DEPARTMENT: [] } : false))
    expect((await readDeliveries({ domain: 'crm.algena.by', authId: 't' }, { allowedHosts: ['crm.algena.by'], userCall: extranet, upcoming })).status).toBe(403)
    const admin = vi.fn(async (_h: string, _t: string, m: string) => (m === 'user.current' ? { ID: '1' } : true))
    expect((await readDeliveries({ domain: 'crm.algena.by', authId: 't' }, { allowedHosts: ['crm.algena.by'], userCall: admin, upcoming })).status).toBe(200)
  })
})

describe('мок 1С: график и рейсы', () => {
  const req = (r: Partial<MockRequest>): MockRequest => ({ method: 'GET', path: '/', query: {}, authorization: 'Bearer t', ...r })
  it('собранный заказ попадает в рейс своего региона, статус рейса идёт за заказом', () => {
    const state = createMockState('t')
    const T0 = Date.parse('2026-10-19T08:00:00Z')
    const client = state.data.clients[0]!
    const body = { externalId: 'd1', clientGuid: client.guid, contractGuid: client.contract!.guid, deliveryAddressGuid: client.deliveryAddresses[0]!.guid, deliveryDate: '2026-10-20', items: [{ itemGuid: state.data.items[0]!.guid, qty: 1, price: 1 }] }
    const created = handleMockRequest(state, req({ method: 'POST', path: '/order', body }), T0).body as { orderGuid: string }
    const statusAt = (t: number) => (handleMockRequest(state, req({ path: '/orders/status' }), t).body as { items: { tripGuid: string | null }[] }).items[0]!.tripGuid
    expect(statusAt(T0)).toBeNull()
    const assembled = T0 + ORDER_TIMELINE.find(([s]) => s === 'assembled')![1] * 1000
    const tripGuid = statusAt(assembled)
    expect(tripGuid).not.toBeNull()
    const trips = (handleMockRequest(state, req({ path: '/trips' }), assembled).body as { items: TripT[] }).items
    const mine = trips.find(t => t.guid === tripGuid)!
    expect(mine).toMatchObject({ status: 'loading', regionGuids: [client.region!.guid] })
    expect(mine.orders.map(o => o.orderGuid)).toEqual([created.orderGuid])
    const delivered = T0 + ORDER_TIMELINE.at(-1)![1] * 1000
    expect((handleMockRequest(state, req({ path: '/trips' }), delivered).body as { items: TripT[] }).items.find(t => t.guid === tripGuid)!.status).toBe('closed')
    const schedule = (handleMockRequest(state, req({ path: '/delivery-schedule' }), T0).body as { items: DeliveryScheduleT[] }).items
    expect(schedule.map(s => s.regionGuid)).toContain(client.region!.guid)
  })
})

describe('рейс заказа из статусов 1С', () => {
  it('рейс записывается и без смены статуса: 1С может перенести заказ в другой рейс', async () => {
    const { applyOnecStatuses } = await import('../server/utils/orderSync')
    const setTrip = vi.fn(() => true)
    const applyStatus = vi.fn()
    const orders = { findForStatus: () => ({ id: 7, status: 'assembled' }), setTrip, applyStatus, setDeliveryConfirmed: vi.fn() } as never
    const row = { orderGuid: g(20), externalId: '1', number: 'ЗК-1', status: 'assembled' as const, shipmentDate: null, tripGuid: g(10), changedAt: '2026-10-19T09:00:00.000Z' }
    expect(applyOnecStatuses([row], { orders })).toBe(0)
    expect(setTrip).toHaveBeenCalledWith(7, g(10))
    expect(applyStatus).not.toHaveBeenCalled()
  })
})

describe('график доставки из env (табличка логиста)', () => {
  const ENV = 'Пн: Ивацевичи, Береза; Вт: Пинск, Кобрин; Чт: Кобрин, Ивацевичи; Хз: Мир'
  it('город — свои дни; ё/е и регистр не важны; кривой день — предупреждение', async () => {
    const { parseScheduleEnv, nextDelivery } = await import('../shared/delivery')
    const { schedules, warnings } = parseScheduleEnv(ENV)
    expect(schedules.find(s => s.region === 'Кобрин')!.weekdays).toEqual([2, 4])
    expect(warnings.length).toBe(1)
    // Пятница 2026-10-30, 10:00 по Минску → ближайший рейс в Берёзу — понедельник 2 ноября.
    const now = new Date('2026-10-30T07:00:00Z')
    expect(nextDelivery(schedules, ['БЕРЁЗА'], now)?.date).toBe('2026-11-02')
    // Город не в графике, регион 1С тоже — рейса нет.
    expect(nextDelivery(schedules, ['Минск', null], now)).toBeNull()
    // Понедельник 2026-11-02: сегодняшний рейс уже не успеть (заявка — до конца прошлого дня), следующий — чт.
    expect(nextDelivery(schedules, 'Ивацевичи', new Date('2026-11-02T06:00:00Z'))?.date).toBe('2026-11-05')
  })
  it('сроки по городам и дням: сегодня, накануне и за два дня; после срока — следующий рейс', async () => {
    const { deliveryCalendar } = await import('../shared/delivery')
    const { schedules, warnings } = parseScheduleEnv('Пн: Береза@0/16:00, Ивацевичи@0/12:00; Вт: Пинск@1/16:00; Чт: Ивацевичи@1/16:00; Пт: Пинск@2/16:00, Белоозерск@1/16:00')
    expect(warnings).toEqual([])
    const monday = new Date('2026-12-28T08:00:00Z')
    const cal = deliveryCalendar(schedules, monday, 5)
    expect(cal[0]!.cities.find(c => c.city === 'Ивацевичи')!.cutoffAt).toBe('2026-12-28T09:00:00.000Z')
    expect(cal[0]!.cities.find(c => c.city === 'Береза')!.cutoffAt).toBe('2026-12-28T13:00:00.000Z')
    expect(cal[4]!.cities.find(c => c.city === 'Пинск')!.cutoffAt).toBe('2026-12-30T13:00:00.000Z')
    expect(cal[4]!.cities.find(c => c.city === 'Белоозерск')!.cutoffAt).toBe('2026-12-31T13:00:00.000Z')
    expect(nextDelivery(schedules, 'Ивацевичи', new Date('2026-12-28T09:01:00Z'))?.date).toBe('2026-12-31')
    expect(parseScheduleEnv('Пн: Береза@x/16:00, Брест@0/25:00').warnings).toHaveLength(2)
  })
  it('без окна прибытия formatSlot показывает только день', async () => {
    const { formatSlot } = await import('../shared/delivery')
    expect(formatSlot({ arrivalFrom: '2026-11-01T21:00:00.000Z', arrivalTo: '2026-11-01T21:00:00.000Z' })).not.toMatch(/\d{2}:\d{2}/)
  })
})

describe('календарь доставок (#79)', () => {
  it('по дням — города графика и отсечка; города клиента; регионы-GUID не показываются', async () => {
    const { deliveryCalendar, parseScheduleEnv } = await import('../shared/delivery')
    const { schedules } = parseScheduleEnv('Пн: Брест, Береза; Ср: Минск')
    const guid = { ...schedules[0]!, region: '00000000-0000-4000-8000-000000000001', weekdays: [1, 2, 3, 4, 5, 6, 7] }
    // Пн 2 ноября 2026, 10:00 по Минску.
    const cal = deliveryCalendar([...schedules, guid], new Date('2026-11-02T07:00:00Z'), 14)
    expect(cal).toHaveLength(14)
    expect(cal[0]).toMatchObject({ date: '2026-11-02', cities: [{ city: 'Береза', open: false }, { city: 'Брест', open: false }] })
    expect(cal[2]!.cities.map(c => c.city)).toEqual(['Минск'])
    expect(cal[2]!.cities[0]!.open).toBe(true)
    expect(cal[1]!.cities).toEqual([])
    const mine = deliveryCalendar(schedules, new Date('2026-11-02T07:00:00Z'), 14, ['брест'])
    expect(mine.flatMap(d => d.cities.map(c => c.city))).toEqual(['Брест', 'Брест'])
  })
})

describe('вкладка «Ближайшие доставки» — календарь на две недели (#79)', () => {
  it('ответ несёт календарь; сбой графика не прячет рейсы', async () => {
    const userCall = vi.fn(async (_h: string, _t: string, m: string) => (m === 'user.current' ? { ID: 1, UF_DEPARTMENT: [1] } : null))
    const ok = await readDeliveries({ domain: 'crm.algena.by', authId: 't' }, { allowedHosts: ['crm.algena.by'], userCall, upcoming: () => [], calendar: async () => [{ date: '2026-11-02', cities: [] }] })
    expect(ok).toMatchObject({ status: 200, body: { calendar: [{ date: '2026-11-02' }] } })
    const broken = await readDeliveries({ domain: 'crm.algena.by', authId: 't' }, { allowedHosts: ['crm.algena.by'], userCall, upcoming: () => [], calendar: async () => { throw new Error('x') } })
    expect(broken).toMatchObject({ status: 200, body: { calendar: [] } })
  })
})

describe('раздел «Доставка» для клиента (#79)', () => {
  it('пункт меню, страница, только города адресов клиента', async () => {
    const { readFileSync } = await import('node:fs')
    const { isClientRoute } = await import('../shared/clientData')
    expect(readFileSync('app/layouts/default.vue', 'utf8')).toContain("{ label: 'Доставка', icon: CalendarIcon, to: '/delivery'")
    expect(isClientRoute('/delivery')).toBe(true)
    const api = readFileSync('server/api/delivery-calendar.get.ts', 'utf8')
    expect(api).toContain('deliveryCalendar(schedules, now, CLIENT_CALENDAR_DAYS, cities)')
    expect(api).toContain('deliveryCalendar(schedules, now, CLIENT_CALENDAR_DAYS)')
    // Города и адреса без города — по правилу calendarCities (tests/deliveryCities.test.ts).
    expect(api).toContain('calendarCities(schedules, client.addresses, client.regionName)')
  })
})

describe('режим раздела «Доставка»', () => {
  it('рейсы в города клиента есть — свои дни, общий график свёрнут', () => {
    expect(deliveryView('ok', 3, 1)).toBe('own')
  })
  it('городов в адресах нет — плашка про адрес и общий график', () => {
    expect(deliveryView('ok', 0, 0)).toBe('no-city')
  })
  it('города есть, рейсов нет — общий график', () => {
    expect(deliveryView('ok', 0, 2)).toBe('general')
  })
  it('нет договора — без графика', () => {
    expect(deliveryView('no-contract', 0, 0)).toBe('none')
  })
  it('график недоступен — предупреждение', () => {
    expect(deliveryView('unavailable', 0, 2)).toBe('unavailable')
  })
})

describe('зона доставки клиента = город (2026-11-18)', () => {
  const { schedules } = parseScheduleEnv('Ср: Брест; Пт: Пинск')
  const now = new Date('2026-11-16T09:00:00Z')
  it('«Брест город» и «Брест район» находят «Брест»', () => {
    expect(nextDelivery(schedules, ['', 'Брест город'], now)?.date).toBe('2026-11-18')
    expect(nextDelivery(schedules, [null, 'брест район'], now)?.date).toBe('2026-11-18')
  })
  it('город адреса главнее зоны: Пинск + зона «Брест город» → пятница', () => {
    expect(nextDelivery(schedules, ['Пинск', 'Брест город'], now)?.date).toBe('2026-11-20')
  })
  it('«ё» и «р-н»', () => {
    const { schedules: b } = parseScheduleEnv('Ср: Берёза')
    expect(nextDelivery(b, ['Береза р-н'], now)?.date).toBe('2026-11-18')
  })
  it('«город» не в конце не срезается', () => {
    expect(nextDelivery(schedules, ['Брест город центр'], now)).toBeNull()
  })
  it('чужой город — не находит', () => {
    expect(nextDelivery(schedules, ['Гродно город'], now)).toBeNull()
  })
})
