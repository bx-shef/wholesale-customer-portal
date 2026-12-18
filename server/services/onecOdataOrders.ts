/**
 * Заказы 1С по OData (docs/onec-odata.md, «Заказ из ЛК»): запись `Document_ЗаказКлиента` по заявке
 * ЛК и статусы заказов в форме контракта. Документ пишется **непроведённым**: OData минует формы
 * и согласование 1С, а проведение сразу резервирует товар — согласует и проводит менеджер в 1С
 * (ревью PR #65). Чистые части — `orderBody`, `orderStatusOf`,
 * `orderMarker`; чтение и запись — `createOdataOrder`, `readOrderStatuses`.
 *
 * Повтор без дубля: номер заявки ЛК пишется в `НомерПоДаннымКлиента` (`ЛК-<externalId>`), перед
 * записью ищем документ с ним. Тестовый заказ стенда (`test: true`) проверяет все ссылки и
 * документ не создаёт (onec-contract.md §1.7).
 *
 * Значения перечислений 1С (`Статус`, `ХозяйственнаяОперация`) взяты из типовой конфигурации и
 * не проверены на тестовой базе — проверить стендом до включения `ONEC_ODATA_ORDERS`.
 */
import { createHash } from 'node:crypto'
import { reserveQuantities } from '../../shared/orderReserve'
import { OrderCreated, OrderRequest, type OrderStatusRowT, type OrderStatusT } from '../../shared/onec/schemas'
import type { z } from 'zod'
import { OnecCashReceiptError, OnecDeletedOrderError, OnecError } from './onec'
import { lineAmounts, sumMoney } from '../../shared/vat'
import { assertGuid, currencyCode, EMPTY_REF, ODATA_MAX_PAGES, ODATA_PAGE, ONEC_TZ, orFilters, type ODataClient } from './onecOdata'
import { addressGuid, agreementActive, type ContactRow } from './onecOdataClients'

export const ORDER_SET = 'Document_ЗаказКлиента'
/** Префикс номера заявки ЛК в `НомерПоДаннымКлиента`: по нему ЛК находит свои заказы. */
export const ORDER_MARK = 'ЛК-'
/** Сколько дней назад смотреть заказы для статусов: старше — уже доставлены или отменены. */
export const ORDER_STATUS_DAYS = 90
/** Хозяйственная операция заказа, если соглашение её не задаёт. */
export const DEFAULT_OPERATION = 'РеализацияКлиенту'

const ref = (v: string | undefined) => (v && v !== EMPTY_REF ? v.toLowerCase() : null)

export interface AgreementForOrder {
  Ref_Key: string
  Партнер_Key?: string
  Валюта_Key?: string
  Договор_Key?: string
  Организация_Key?: string
  Склад_Key?: string
  ВидЦен_Key?: string
  ХозяйственнаяОперация?: string
  ФормаОплаты?: string
  DeletionMark?: boolean
  Статус?: string
  ДатаНачалаДействия?: string
  ДатаОкончанияДействия?: string
}

export interface OrderRefs {
  agreement: AgreementForOrder
  counterparty: string
  warehouse: string
  zone: string | null
  /** Основной менеджер партнёра: без него 1С ставит в заказ автора — служебного пользователя REST. */
  manager?: string | null
  /** «Порядок расчётов» договора (в форме 1С — «Детализация расчётов»): по заказам, по накладным… */
  settlement?: string | null
  address: string
  vat: Map<string, string>
  /** Этапы графика оплаты соглашения: копируются в заказ (ответ программиста 1С 08.12.2026). */
  paymentStages?: AgreementPaymentStage[]
}

/** Строка `Catalog_СоглашенияСКлиентами_ЭтапыГрафикаОплаты`. */
export interface AgreementPaymentStage {
  LineNumber?: string | number
  ВариантОплаты?: string
  Сдвиг?: string | number
  ПроцентПлатежа?: number
  ВариантОтсчета?: string
}

const addDays = (day: string, n: number) => new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10)

/**
 * Этапы графика оплаты заказа по этапам соглашения (как заполняет 1С по соглашению; ответ
 * программиста 1С 08.12.2026): вариант, сдвиг и процент — копией; дата — от даты заказа
 * (`ОтДатыЗаказа`) или отгрузки (иначе) плюс сдвиг в календарных днях; сумма — доля итога, остаток
 * копеек — последнему этапу. Итог неизвестен — без сумм: 1С посчитает сама. Окончательные даты 1С
 * пересчитывает при проведении заказа или реализации. Этапов нет или процент не 100 — пусто:
 * пусть 1С заполнит по соглашению сама, а не мы наполовину.
 */
export function paymentStagesFor(stages: AgreementPaymentStage[], at: { orderDay: string, shipmentDay: string, total?: number }): Record<string, unknown>[] {
  const rows = [...stages].sort((x, y) => Number(x.LineNumber ?? 0) - Number(y.LineNumber ?? 0))
  const pct = rows.reduce((n, r) => n + (Number(r.ПроцентПлатежа) || 0), 0)
  if (!rows.length || Math.abs(pct - 100) > 0.001) return []
  let left = at.total === undefined ? 0 : Math.round(at.total * 100)
  return rows.map((r, i) => {
    const shift = Math.max(0, Math.trunc(Number(r.Сдвиг) || 0))
    const from = (r.ВариантОтсчета ?? '').trim() === 'ОтДатыЗаказа' ? at.orderDay : at.shipmentDay
    const share = Number(r.ПроцентПлатежа) || 0
    let sum: number | undefined
    if (at.total !== undefined) {
      // Доля — от целых копеек; последнему — остаток, но не меньше нуля.
      const cents = i === rows.length - 1 ? Math.max(0, left) : Math.min(Math.max(0, left), Math.round(Math.round(at.total * 100) * share / 100))
      left -= cents
      sum = cents / 100
    }
    return {
      LineNumber: String(i + 1),
      ВариантОплаты: (r.ВариантОплаты ?? '').trim(),
      ...((r.ВариантОтсчета ?? '').trim() ? { ВариантОтсчета: r.ВариантОтсчета!.trim() } : {}),
      Сдвиг: String(shift),
      ПроцентПлатежа: share,
      ДатаПлатежа: `${addDays(from, shift)}T00:00:00`,
      ...(sum === undefined ? {} : { СуммаПлатежа: sum }),
    }
  })
}

/**
 * Маркер заявки ЛК в 1С. `externalId` — номер заявки ЛК (как в «Моих заявках»; заказы до 01.12.2026 — с ID сделки): только безопасные символы (кавычки в фильтр
 * не попадут) и не длиннее 37 — маркер (`ЛК-` + номер, до 40 знаков) должен влезть в
 * `НомерПоДаннымКлиента` без обрезки, иначе повтор документ не найдёт и запишет второй.
 */
export function orderMarker(externalId: string): string {
  if (!/^[\w-]{1,37}$/.test(externalId)) throw new OnecError('contract', '1C OData order: externalId has unsafe characters')
  return `${ORDER_MARK}${externalId}`
}

/** GUID тестового заказа: документ не создаётся, а контракт требует GUID — детерминирован от заявки. */
export function testOrderGuid(externalId: string): string {
  const h = createHash('sha1').update(`test-order|${externalId}`).digest('hex')
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-8${h.slice(17, 20)}-${h.slice(20, 32)}`
}

/**
 * Денежные поля строки заказа: цена без НДС, сумма, НДС с суммы и итог с НДС (так считает 1С).
 * Ставки нет (заявка старше хранения ставки) — передаём только цену и сумму: налог 1С посчитает
 * по ставке товара сама, а не мы по нулю.
 */
export function orderLineAmounts(price: number, qty: number, vatRate: number | undefined) {
  if (vatRate === undefined) return { Цена: price, Сумма: lineAmounts(price, qty, 0).sum }
  const a = lineAmounts(price, qty, vatRate)
  return { Цена: price, Сумма: a.sum, СуммаНДС: a.vat, СуммаСНДС: a.total }
}

/** Тело `Document_ЗаказКлиента` по заявке и найденным ссылкам. Пустые ссылки не передаём. */
export function orderBody(o: z.infer<typeof OrderRequest>, refs: OrderRefs, now: Date): Record<string, unknown> {
  const a = refs.agreement
  const shipment = `${o.deliveryDate}T00:00:00`
  const docDate = new Date(now.getTime() + 3 * 3_600_000).toISOString().slice(0, 19)
  const total = o.items.every(it => it.vatRate !== undefined) ? sumMoney(o.items.map(it => lineAmounts(it.price, it.qty, it.vatRate!).total)) : undefined
  const stages = paymentStagesFor(refs.paymentStages ?? [], { orderDay: docDate.slice(0, 10), shipmentDay: o.deliveryDate, total })
  const keys = (fields: Record<string, string | null | undefined>) =>
    Object.fromEntries(Object.entries(fields).filter(([, v]) => v && v !== EMPTY_REF))
  return {
    Date: docDate,
    ...keys({
      Партнер_Key: o.clientGuid,
      Контрагент_Key: refs.counterparty,
      Соглашение_Key: o.contractGuid,
      Договор_Key: a.Договор_Key,
      Организация_Key: a.Организация_Key,
      Склад_Key: refs.warehouse,
      Валюта_Key: a.Валюта_Key,
      ЗонаДоставки_Key: refs.zone,
      Менеджер_Key: refs.manager,
    }),
    ХозяйственнаяОперация: a.ХозяйственнаяОперация || DEFAULT_OPERATION,
    ...(refs.settlement ? { ПорядокРасчетов: refs.settlement } : {}),
    ...(a.ФормаОплаты?.trim() ? { ФормаОплаты: a.ФормаОплаты.trim() } : {}),
    // Прайс 1С — без НДС (замечание клиента 2026-11-10): налог сверху, суммы строк — как считает 1С.
    ЦенаВключаетНДС: false,
    ДатаОтгрузки: shipment,
    АдресДоставки: o.deliveryAddressText || refs.address,
    Комментарий: o.comment ?? '',
    НомерПоДаннымКлиента: orderMarker(o.externalId),
    ...(o.requestDate ? { ДатаПоДаннымКлиента: `${o.requestDate}T00:00:00` } : {}),
    Товары: o.items.map((it, i) => ({
      LineNumber: String(i + 1),
      Номенклатура_Key: it.itemGuid,
      Количество: it.qty,
      КоличествоУпаковок: it.qty,
      ...keys({ ВидЦены_Key: a.ВидЦен_Key, СтавкаНДС_Key: refs.vat.get(it.itemGuid.toLowerCase()), Склад_Key: refs.warehouse }),
      ...orderLineAmounts(it.price, it.qty, it.vatRate),
      ДатаОтгрузки: shipment,
    })),
    // Итог документа — только когда ставка известна у всех строк, иначе его считает 1С.
    ...(total === undefined ? {} : { СуммаДокумента: total }),
    // График оплаты — по соглашению: без него у заказа нет «К оплате …», а у сделки — даты платежа.
    ...(stages.length ? { ЭтапыГрафикаОплаты: stages } : {}),
  }
}

export interface OrderDocRow {
  Комментарий?: string
  Ref_Key: string
  Number?: string
  Date?: string
  DataVersion?: string
  DeletionMark?: boolean
  Posted?: boolean
  Статус?: string
  НомерПоДаннымКлиента?: string
  ДатаОтгрузки?: string
  Партнер_Key?: string
}

/**
 * Статус заказа ЛК. Порядок проверок:
 * 1. пометка удаления — `cancelled`;
 * 2. документ не проведён — `new`;
 * 3. состояние заказа из регистра `СостоянияЗаказовКлиентов` (`ORDER_STATE_STATUS`), если оно
 *    известно и знакомо;
 * 4. иначе `Статус` документа: `КОбеспечению` — `confirmed`, `КОтгрузке` — `assembled`,
 *    `Закрыт` — `shipped`.
 * Ответы программиста 1С (2026-11-13) — `facts` от чтения прогона, между шагами 2 и 3:
 * 2а. заказ закрыт и во всех строках «Товары» `Отменено` — `cancelled`;
 * 2б. все задания на перевозку заказа «Закрыто» — `delivered`;
 * 2в. хотя бы одно «Отправлено» или «Закрыто», но не все закрыты — `shipped`.
 */
export function orderStatusOf(d: OrderDocRow, state?: string, facts: OrderFacts = {}): OrderStatusT {
  if (d.DeletionMark) return 'cancelled'
  if (!d.Posted) return 'new'
  if (facts.allLinesCancelled) return 'cancelled'
  if (facts.trip?.status === 'delivered') return 'delivered'
  if (facts.trip?.status === 'shipped') return 'shipped'
  // Состояние из регистра точнее статуса документа: отгруженный заказ остаётся «К обеспечению»
  // (замер 2026-11-11, 00ЦБ-032500 — состояние «Ожидается оплата после отгрузки»).
  // Object.hasOwn: «constructor» и прочие ключи прототипа — не состояние.
  const key = (state ?? '').trim()
  if (Object.hasOwn(ORDER_STATE_STATUS, key)) return ORDER_STATE_STATUS[key]!
  switch ((d.Статус ?? '').trim()) {
    case 'КОбеспечению': return 'confirmed'
    case 'КОтгрузке': return 'assembled'
    case 'Закрыт': return 'shipped'
    default: return 'new'
  }
}

/**
 * Статус ЛК по состоянию заказа (`InformationRegister_СостоянияЗаказовКлиентов.Состояние`,
 * перечисление КА 2.5). Незнакомое значение — откат на `Статус` документа. «Доставлена» — по
 * заданию на перевозку, не из карты состояний.
 */
export const ORDER_STATE_STATUS: Readonly<Record<string, OrderStatusT>> = {
  ОжидаетсяСогласование: 'new',
  НеСогласован: 'new',
  ОжидаетсяПредоплатаДоОбеспечения: 'confirmed',
  ОжидаетсяОбеспечение: 'confirmed',
  ОжидаетсяПредоплатаДоОтгрузки: 'confirmed',
  ГотовКОтгрузке: 'assembled',
  ВПроцессеОтгрузки: 'assembled',
  ОжидаетсяОплатаПослеОтгрузки: 'shipped',
  ГотовКЗакрытию: 'shipped',
  Закрыт: 'shipped',
}

/**
 * Задания на перевозку заказа: все «Закрыто» — `delivered` (дата — самая поздняя из закрытых),
 * иначе при «Отправлено»/«Закрыто» — `shipped` (дата — самая поздняя из них).
 */
export interface OrderTrip { status: 'shipped' | 'delivered', date: string | null }
/** Факты прогона для статуса: отмена всех строк и задание на перевозку. */
export interface OrderFacts { allLinesCancelled?: boolean, trip?: OrderTrip }

/** Строка статуса контракта; не наш заказ (без маркера) — `null`. Дата отгрузки — дата задания, если оно есть. */
export function orderStatusRow(d: OrderDocRow, changedAt: string, state?: string, facts: OrderFacts = {}): OrderStatusRowT | null {
  const mark = (d.НомерПоДаннымКлиента ?? '').trim()
  if (!mark.startsWith(ORDER_MARK)) return null
  const doc = d.ДатаОтгрузки && !d.ДатаОтгрузки.startsWith('0001') ? d.ДатаОтгрузки.slice(0, 10) : null
  const status = orderStatusOf(d, state, facts)
  const ship = (status === 'shipped' || status === 'delivered') && facts.trip?.date ? facts.trip.date : doc
  return {
    orderGuid: d.Ref_Key.toLowerCase(),
    externalId: mark.slice(ORDER_MARK.length),
    ...(ref(d.Партнер_Key) ? { clientGuid: ref(d.Партнер_Key)! } : {}),
    ...(d.DataVersion ? { documentVersion: d.DataVersion } : {}),
    number: (d.Number ?? '').trim() || d.Ref_Key,
    status,
    shipmentDate: ship,
    tripGuid: null,
    deliveryConfirmed: false,
    changedAt,
  }
}

const one = async <T>(client: ODataClient, set: string, filter: string, select: string, orderby?: string): Promise<T | undefined> =>
  (await client.list<T>(set, { $select: select, $filter: filter, $top: 1, ...(orderby ? { $orderby: orderby } : {}) }))[0]

/** Ссылки для документа: соглашение клиента, контрагент, склад, зона, текст адреса, ставки НДС. */
export async function resolveOrderRefs(client: ODataClient, o: z.infer<typeof OrderRequest>, opts: { warehouseNames: string[], today: string }): Promise<OrderRefs> {
  const partner = assertGuid(o.clientGuid).toLowerCase()
  const agreement = await one<AgreementForOrder>(client, 'Catalog_СоглашенияСКлиентами', `Ref_Key eq guid'${assertGuid(o.contractGuid)}'`,
    'Ref_Key,Партнер_Key,Валюта_Key,Договор_Key,Организация_Key,Склад_Key,ВидЦен_Key,ХозяйственнаяОперация,ФормаОплаты,DeletionMark,Статус,ДатаНачалаДействия,ДатаОкончанияДействия')
  // Соглашение чужого клиента — отказ: заказ ушёл бы по чужим условиям.
  if (!agreement || ref(agreement.Партнер_Key) !== partner) throw new OnecError('contract', '1C OData order: agreement does not belong to the client')
  if (!agreementActive(agreement, opts.today)) throw new OnecError('contract', '1C OData order: agreement is not active')
  // Детализация расчётов — из договора соглашения (ТЗ клиента 26.11); договора нет — 1С решит сама.
  const contractKey = ref(agreement.Договор_Key)
  const dog = contractKey ? await one<{ ПорядокРасчетов?: string, Контрагент_Key?: string }>(client, 'Catalog_ДоговорыКонтрагентов', `Ref_Key eq guid'${contractKey}'`, 'Ref_Key,ПорядокРасчетов,Контрагент_Key') : null
  // Контрагент — из договора соглашения: у торговой точки (партнёр-«филиал») своего контрагента в 1С
  // нет, он висит на головном партнёре (заявка №22, 02.12). Договора нет — ищем по партнёру.
  let counterparty = ref(dog?.Контрагент_Key)
  if (!counterparty) {
    const cps = await client.list<{ Ref_Key: string, DeletionMark?: boolean }>('Catalog_Контрагенты', { $select: 'Ref_Key,DeletionMark', $filter: `Партнер_Key eq guid'${partner}'` })
    counterparty = cps.find(c => !c.DeletionMark)?.Ref_Key ?? null
  }
  if (!counterparty) throw new OnecError('contract', '1C OData order: client has no counterparty')
  let warehouse = ref(agreement.Склад_Key)
  if (!warehouse) {
    const { map } = await client.names('Catalog_Склады')
    const want = opts.warehouseNames.map(n => n.trim().toLowerCase())
    warehouse = [...map].find(([, n]) => want.includes(n.trim().toLowerCase()))?.[0] ?? null
  }
  if (!warehouse) throw new OnecError('contract', '1C OData order: warehouse not found')
  const p = await one<{ ЗонаДоставки_Key?: string, ОсновнойМенеджер_Key?: string }>(client, 'Catalog_Партнеры', `Ref_Key eq guid'${partner}'`, 'Ref_Key,ЗонаДоставки_Key,ОсновнойМенеджер_Key')
  const contacts = await readAllOrderPages<ContactRow>(client, 'Catalog_Партнеры_КонтактнаяИнформация', { $select: 'Ref_Key,LineNumber,Тип,Вид_Key,Представление,Город', $filter: `Ref_Key eq guid'${partner}'` }, 'Ref_Key,LineNumber')
  const want = assertGuid(o.deliveryAddressGuid).toLowerCase()
  const row = contacts.find(c => (c.Тип ?? '').trim() === 'Адрес' && addressGuid(partner, ref(c.Вид_Key) ?? '', `${(c.Город ?? '').trim()}|${(c.Представление ?? '').trim()}`) === want)
  if (!row) throw new OnecError('contract', '1C OData order: delivery address not found')
  const vat = new Map<string, string>()
  const items = [...new Set(o.items.map(i => assertGuid(i.itemGuid).toLowerCase()))]
  const found = new Set<string>()
  for (const $filter of orFilters(items.map(g => `Ref_Key eq guid'${g}'`))) {
    const rows = await client.list<{ Ref_Key: string, СтавкаНДС_Key?: string }>('Catalog_Номенклатура', { $select: 'Ref_Key,СтавкаНДС_Key', $filter })
    for (const r of rows) {
      found.add(r.Ref_Key.toLowerCase())
      if (ref(r.СтавкаНДС_Key)) vat.set(r.Ref_Key.toLowerCase(), r.СтавкаНДС_Key!)
    }
  }
  const missing = items.filter(g => !found.has(g))
  if (missing.length) throw new OnecError('contract', `1C OData order: items not found: ${missing.length}`)
  // График оплаты — не повод не создать заказ: сбой чтения — заказ без него, 1С заполнит по соглашению сама.
  let paymentStages: AgreementPaymentStage[] = []
  try {
    paymentStages = await readAllOrderPages<AgreementPaymentStage>(client, 'Catalog_СоглашенияСКлиентами_ЭтапыГрафикаОплаты', { $select: 'Ref_Key,LineNumber,ВариантОплаты,Сдвиг,ПроцентПлатежа,ВариантОтсчета', $filter: `Ref_Key eq guid'${assertGuid(o.contractGuid)}'` }, 'Ref_Key,LineNumber')
  }
  catch (e) {
    console.warn(`[orders:odata] agreement payment stages unavailable, order without them: ${(e as Error).name}`)
  }
  return { agreement, counterparty, warehouse, zone: ref(p?.ЗонаДоставки_Key), manager: ref(p?.ОсновнойМенеджер_Key), settlement: (dog?.ПорядокРасчетов ?? '').trim() || null, address: (row.Представление ?? '').trim(), vat, paymentStages }
}

/**
 * Создать заказ по заявке ЛК (§2.6). Тестовый заказ (`test: true`) проверяет все ссылки и ничего не
 * пишет — даже когда запись заказов выключена. Настоящий: уже есть документ с этим номером заявки —
 * вернуть его, не создавая второй (несколько — самый ранний по номеру); нет — записать непроведённым.
 * `enabled: false` — запись выключена (`ONEC_ODATA_ORDERS`): отказ для любого вызывающего, включая MCP.
 */
export async function createOdataOrder(client: ODataClient, input: z.input<typeof OrderRequest>, opts: { warehouseNames: string[], enabled: boolean, now?: Date }): Promise<z.infer<typeof OrderCreated>> {
  const o = OrderRequest.parse(input)
  const mark = orderMarker(o.externalId)
  const now = opts.now ?? new Date()
  const today = new Date(now.getTime() + 3 * 3_600_000).toISOString().slice(0, 10)
  // Резерв ставит 1С при проведении менеджером; по OData его не узнать — расхождением не считаем.
  const facts = o.items.map(i => ({ itemGuid: i.itemGuid, price: i.price, reserved: i.qty }))
  if (o.test) {
    await resolveOrderRefs(client, o, { warehouseNames: opts.warehouseNames, today })
    return OrderCreated.parse({ orderGuid: testOrderGuid(o.externalId), number: `ТЕСТ-${o.externalId}`, status: 'new', items: facts })
  }
  if (!opts.enabled) throw new OnecError('http', '1C OData order: writing orders is off (ONEC_ODATA_ORDERS)', 501)
  const existing = await one<OrderDocRow>(client, ORDER_SET, `НомерПоДаннымКлиента eq '${mark}'`, 'Ref_Key,Number,DeletionMark,Posted,Статус,НомерПоДаннымКлиента,Партнер_Key', 'Number')
  if (existing) {
    // Чужой заказ с тем же номером заявки — не отдаём: показали бы его другому клиенту.
    if (ref(existing.Партнер_Key) !== o.clientGuid.toLowerCase()) throw new OnecError('http', '1C OData order: externalId already used by another client', 409)
    return OrderCreated.parse({ orderGuid: existing.Ref_Key.toLowerCase(), number: (existing.Number ?? '').trim() || mark, status: orderStatusOf(existing), items: facts })
  }
  const refs = await resolveOrderRefs(client, o, { warehouseNames: opts.warehouseNames, today })
  let created: OrderDocRow | null | undefined
  try {
    created = await client.send<OrderDocRow>('POST', encodeURIComponent(ORDER_SET), ORDER_SET, orderBody(o, refs, now))
  }
  catch (e) {
    // 1С отвергла тело (400), а в нём наш график оплаты — повтор без графика: заказ важнее, график
    // 1С заполнит по соглашению сама. Перед повтором — нет ли уже заказа (повтор без дубля).
    if (!(e instanceof OnecError && e.status === 400 && refs.paymentStages?.length)) throw e
    console.warn('[orders:odata] order with payment stages rejected (400), retrying without them')
    const again = await one<OrderDocRow>(client, ORDER_SET, `НомерПоДаннымКлиента eq '${mark}'`, 'Ref_Key,Number,DeletionMark,Posted,Статус,НомерПоДаннымКлиента,Партнер_Key', 'Number')
    if (again) return OrderCreated.parse({ orderGuid: again.Ref_Key.toLowerCase(), number: (again.Number ?? '').trim() || mark, status: orderStatusOf(again), items: facts })
    created = await client.send<OrderDocRow>('POST', encodeURIComponent(ORDER_SET), ORDER_SET, orderBody(o, { ...refs, paymentStages: [] }, now))
  }
  if (!created?.Ref_Key) throw new OnecError('contract', '1C OData order: no Ref_Key in response')
  return OrderCreated.parse({ orderGuid: assertGuid(created.Ref_Key).toLowerCase(), number: (created.Number ?? '').trim() || mark, status: 'new', items: facts })
}

/** Заказы ЛК за `ORDER_STATUS_DAYS` дней с версией документа — для статусов (§2.7). */
export async function readOrderStatuses(client: ODataClient, now: Date, onlyGuid?: string): Promise<Array<{ row: OrderStatusRowT, version: string }>> {
  const since = new Date(now.getTime() - ORDER_STATUS_DAYS * 86_400_000 + 3 * 3_600_000).toISOString().slice(0, 19)
  const docs = await readAllOrderPages<OrderDocRow>(client, ORDER_SET, {
    $select: 'Ref_Key,Number,Date,DataVersion,DeletionMark,Posted,Статус,НомерПоДаннымКлиента,ДатаОтгрузки,Комментарий,Партнер_Key',
    $filter: onlyGuid ? `Ref_Key eq guid'${assertGuid(onlyGuid)}' and startswith(НомерПоДаннымКлиента, '${ORDER_MARK}')` : `Date ge datetime'${since}' and startswith(НомерПоДаннымКлиента, '${ORDER_MARK}')`,
  })
  // Состояния заказов — один раз на прогон и только там, где они что-то меняют: проведённый,
  // не помеченный на удаление и не закрытый документом (закрытый — `shipped` и без регистра).
  // Сбой — откат на `Статус` документа.
  let states: Map<string, string> | undefined
  try {
    states = await readOrderStates(client, docs.filter(d => !d.DeletionMark && d.Posted && (d.Статус ?? '').trim() !== 'Закрыт').map(d => d.Ref_Key.toLowerCase()))
  }
  catch (e) {
    // Без текста ошибки: в нём может быть адрес и фильтр запроса.
    console.warn(`[orders:odata] order states unavailable, fallback to document status: ${(e as Error).name}`)
  }
  // Отмена всех строк — только у закрытых (документ или состояние «Закрыт»). Сбой или нет поля
  // `Отменено` — правило не применяем.
  // Закрытые документом больше `CLOSED_SKIP_DAYS` дней назад — без заданий и строк «Отменено»:
  // статус уже не меняется, а цепочка на 90 днях заказов — лишняя нагрузка на 1С.
  const cutoff = new Date(now.getTime() - CLOSED_SKIP_DAYS * 86_400_000).toISOString().slice(0, 10)
  const cashTagged = (d: OrderDocRow) => /(?:^|\s)#касса(?=\s|$)/iu.test(d.Комментарий ?? '')
  const settled = (d: OrderDocRow) => !onlyGuid && !cashTagged(d) && (d.Статус ?? '').trim() === 'Закрыт' && !!d.Date && d.Date.slice(0, 10) < cutoff
  const live = docs.filter(d => !d.DeletionMark && d.Posted && !settled(d))
  const keyOf = (d: OrderDocRow) => d.Ref_Key.toLowerCase()
  let cancelled = new Set<string>()
  const cancellationCandidates = live.filter(d => (d.Статус ?? '').trim() === 'Закрыт' || states?.get(keyOf(d)) === 'Закрыт').map(keyOf)
  const cancellationSeen = new Set<string>()
  let cancellationReadComplete = false
  try {
    cancelled = await readAllLinesCancelled(client, cancellationCandidates, cancellationSeen)
    cancellationReadComplete = true
  }
  catch (e) {
    console.warn(`[orders:odata] order lines cancel flag unavailable, rule skipped: ${(e as Error).name}`)
  }
  // Задания на перевозку — один проход цепочки на прогон: «Отправлено»/«Закрыто» для заказов в
  // отгрузке и после, и «точно приедет» (кандидаты — состояние «Готов к закрытию» или документ
  // «К выполнению»; без регистра — не подтверждаем). Сбой не роняет статусы.
  let shipping: Shipping = { confirmed: new Set(), trips: new Map() }
  let shippingFailed = false
  const confirmable = new Set(states ? live.filter(d => STATE_READY.has(states?.get(keyOf(d)) ?? '') || ORDER_IN_WORK.has((d.Статус ?? '').trim())).map(keyOf) : [])
  const tripCandidates = live.filter((d) => {
    if (cancelled.has(keyOf(d))) return false
    const base = orderStatusOf(d, states?.get(keyOf(d)))
    return confirmable.has(keyOf(d)) || base === 'assembled' || base === 'shipped'
  }).map(keyOf)
  try {
    shipping = await readShipping(client, tripCandidates, confirmable, states)
  }
  catch (e) {
    // Без текста ошибки: в нём может быть адрес и фильтр запроса.
    shippingFailed = true
    console.error(`[orders:odata] trips of orders unavailable: ${(e as Error).name}`)
  }
  // Состав заказов после правок менеджера (2797) — у неотменённых и ещё не закрытых давно; проводить
  // заказ не обязательно: менеджер правит и непроведённый. Сбой — состав не трогаем, статусы идут.
  let lines: Map<string, OrderLineRow[]> | null = null
  try {
    lines = await readOrderLines(client, docs.filter(d => !d.DeletionMark && !settled(d)).map(keyOf))
  }
  catch (e) {
    console.warn(`[orders:odata] order lines unavailable, composition unchanged: ${(e as Error).name}`)
  }
  const reserveReadComplete = new Set<string>()
  if (lines) {
    const reserveKeys = live.filter(d => !cancelled.has(keyOf(d)) && orderStatusOf(d, states?.get(keyOf(d)), { trip: shipping.trips.get(keyOf(d)) }) === 'new').map(keyOf)
    try {
      await applyOrderReserves(client, lines, reserveKeys)
      reserveKeys.forEach(key => reserveReadComplete.add(key))
    }
    catch (e) {
      console.warn(`[orders:odata] order reserves unavailable: ${(e as Error).name}`)
    }
  }

  // В ALGENA выданные по чеку строки помечаются отменёнными с этой причиной.
  // Другие отменённые строки в том же заказе не считаем проданными.
  const soldByReceipt = (item: OrderLineRow) => item.Отменено === true
    && ref(item.ПричинаОтмены_Key) === '28da17d6-90fb-11ea-9528-00155d008d00'
  const cashReceipts = new Set<string>()
  for (const d of live) {
    const key = keyOf(d)
    const own = lines?.get(key)
    if ((d.Статус ?? '').trim() !== 'Закрыт' || !cashTagged(d) || !own?.length) continue
    if (own.some(soldByReceipt) && own.every(item => item.Отменено === true)) {
      cashReceipts.add(key)
    }
  }
  // Дата платежа по остатку — только отгруженным и доставленным (ТЗ: «при переходе на Отгружен»):
  // у реализации её считает 1С при проведении. Сбой — без даты, статусы идут.
  let due = new Map<string, string | null>()
  const shippedKeys = docs.filter((d) => {
    if (d.DeletionMark || !d.Posted) return false
    if (cashReceipts.has(keyOf(d)) || cancelled.has(keyOf(d))) return false
    const st = orderStatusOf(d, states?.get(keyOf(d)), { trip: shipping.trips.get(keyOf(d)) })
    return st === 'shipped' || st === 'delivered'
  }).map(keyOf)
  const shipped = new Set(shippedKeys)
  try {
    due = await readPaymentDue(client, shippedKeys)
  }
  catch (e) {
    console.warn(`[orders:odata] payment schedule unavailable, no payment date: ${(e as Error).name}`)
    due = new Map(shippedKeys.map(key => [key, null]))
  }
  return docs.flatMap((d) => {
    const k = keyOf(d)
    const row = orderStatusRow(d, `2000-01-01T00:00:00${ONEC_TZ}`, states?.get(k), { allLinesCancelled: cancelled.has(k), trip: shipping.trips.get(k) })
    if (!row) return []
    if ((!states && !d.DeletionMark && d.Posted && !settled(d)) || (shippingFailed && tripCandidates.includes(k))) row.statusUncertain = true
    if (!d.DeletionMark && ['shipped', 'delivered', 'cancelled'].includes(row.status)
      && (!states || !cancellationReadComplete || (cancellationCandidates.includes(k) && !cancellationSeen.has(k)))) row.statusUncertain = true
    if (cashReceipts.has(k)) {
      row.status = 'delivered'
      row.paymentDueUncertain = true
    }
    row.deliveryConfirmed = shipping.confirmed.has(row.orderGuid)
    if (due.has(k)) {
      const day = due.get(k)
      if (day === null) row.paymentDueUncertain = true
      else if (day) row.paymentDue = day
    }
    else if (shipped.has(k)) row.paymentDueUncertain = true
    const own = lines?.get(k)
    if (reserveReadComplete.has(k)) row.reserveReadComplete = true
    if (own?.length) row.lines = orderLinesOf(cashReceipts.has(k) ? own.map(item => soldByReceipt(item) ? { ...item, Отменено: false, soldByCashReceipt: true } : item) : own)
    const linesKey = row.lines ? createHash('sha1').update(row.lines.map(l => `${l.itemGuid}:${l.qty}:${l.price}:${l.total}:${l.cancelled ? 1 : 0}:${l.lineNumber ?? ''}:${l.netTotal ?? ''}:${l.vatAmount ?? ''}:${l.vatRate ?? ''}:${l.reservedQty ?? ''}:${l.soldByCashReceipt ? 1 : 0}`).join('|')).digest('hex').slice(0, 12) : ''
    // Без DataVersion — пустая версия: такой заказ считается изменённым на каждом прогоне.
    // Подтверждение доставки и задание (статус, дата) — в версии через статус и дату отгрузки:
    // меняются по другим документам, а не по заказу.
    // Дата платежа — тоже в версии: её пишет проведение реализации, а не правка заказа.
    return [{ row, version: d.DataVersion ? `${d.DataVersion}|${row.status}|${row.shipmentDate ?? ''}|${row.deliveryConfirmed ? 1 : 0}${linesKey ? `|${linesKey}` : ''}${row.reserveReadComplete ? '|reserve-complete' : ''}${row.statusUncertain ? '|status-uncertain' : ''}${row.paymentDue ? `|${row.paymentDue}` : ''}${row.paymentDueUncertain ? '|due-uncertain' : ''}` : '' }]
  })
}

/** Самая поздняя дата этапов графика оплаты по заказу; пустая дата 1С (`0001-…`) — не дата. */
export function latestPaymentDay(rows: Array<{ key: string, ДатаПлатежа?: string }>): Map<string, string> {
  const out = new Map<string, string>()
  for (const r of rows) {
    const day = (r.ДатаПлатежа ?? '').slice(0, 10)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day) || day.startsWith('0001')) continue
    if (!out.has(r.key) || day > out.get(r.key)!) out.set(r.key, day)
  }
  return out
}

/**
 * Дата платежа по остатку для заказов: этапы графика оплаты проведённых реализаций по заказу (их
 * даты 1С считает при проведении реализации — ответ программиста 1С 08.12.2026), у кого такой
 * реализации с этапами нет — этапы самого заказа.
 */
export async function readPaymentDue(client: ODataClient, orders: string[]): Promise<Map<string, string | null>> {
  if (!orders.length) return new Map()
  const stages: Array<{ doc: string, key: string, ДатаПлатежа?: string }> = []
  for (const $filter of orFilters(orders.map(g => `Заказ eq ${orderRef(g)}`))) {
    const rows = await readAllOrderPages<{ Ref_Key: string, LineNumber?: string, Заказ?: string, ДатаПлатежа?: string }>(client, 'Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты', { $select: 'Ref_Key,LineNumber,Заказ,ДатаПлатежа', $filter }, 'Ref_Key,LineNumber')
    for (const r of rows) if (r.Заказ) stages.push({ doc: r.Ref_Key.toLowerCase(), key: r.Заказ.toLowerCase(), ДатаПлатежа: r.ДатаПлатежа })
  }
  // Только проведённые и не помеченные на удаление реализации: черновик или удалённая с поздней
  // датой не должны сдвинуть дату платежа.
  const live = new Set<string>()
  const expectedStageDocs = [...new Set(stages.map(r => r.doc))]
  const seenStageDocs = new Set<string>()
  for (const $filter of orFilters(expectedStageDocs.map(g => `Ref_Key eq guid'${assertGuid(g)}'`))) {
    const docs = await readAllOrderPages<{ Ref_Key: string, Posted?: boolean, DeletionMark?: boolean }>(client, 'Document_РеализацияТоваровУслуг', { $select: 'Ref_Key,Posted,DeletionMark', $filter })
    for (const d of docs) {
      if (!d.Ref_Key || typeof d.Posted !== 'boolean' || typeof d.DeletionMark !== 'boolean') throw new OnecError('contract', '1C payment document state unavailable')
      const id = d.Ref_Key.toLowerCase()
      seenStageDocs.add(id)
      if (d.Posted && !d.DeletionMark) live.add(id)
    }
  }
  if (expectedStageDocs.some(id => !seenStageDocs.has(id))) throw new OnecError('contract', '1C payment document missing')
  const out: Map<string, string | null> = latestPaymentDay(stages.filter(r => live.has(r.doc)))

  // Пустой заказ этапа связываем с шапкой только если все товарные строки относятся к этому заказу.
  const uncertain = new Set<string>()
  try {
    const headers = new Map<string, string | null>()
    const requested = new Set(orders.map(g => g.toLowerCase()))
    const involved = new Map<string, Set<string>>()
    const remember = (doc: string, order: string | null) => {
      if (!order || !requested.has(order)) return
      if (!involved.has(doc)) involved.set(doc, new Set())
      involved.get(doc)!.add(order)
    }
    for (const stage of stages) if (live.has(stage.doc)) remember(stage.doc, stage.key)
    for (const $filter of orFilters(orders.map(g => `ЗаказКлиента eq ${orderRef(g)}`))) {
      const docs = await readAllOrderPages<{ Ref_Key: string, ЗаказКлиента?: string, Posted?: boolean, DeletionMark?: boolean }>(
        client, 'Document_РеализацияТоваровУслуг',
        { $select: 'Ref_Key,ЗаказКлиента,Posted,DeletionMark', $filter },
      )
      for (const d of docs) {
        if (!d.Ref_Key || typeof d.Posted !== 'boolean' || typeof d.DeletionMark !== 'boolean') throw new OnecError('contract', '1C payment document state unavailable')
        const order = ref(d.ЗаказКлиента)
        if (!order) throw new OnecError('contract', '1C payment document order unavailable')
        const doc = d.Ref_Key.toLowerCase()
        if (d.Posted && !d.DeletionMark && order && requested.has(order)) {
          headers.set(doc, order)
          remember(doc, order)
        }
      }
      // В общей реализации заказ может быть указан в товаре, а шапка относится к другому заказу.
      const goods = await readAllOrderPages<{ Ref_Key: string, LineNumber?: string, ЗаказКлиента?: string }>(
        client, 'Document_РеализацияТоваровУслуг_Товары',
        { $select: 'Ref_Key,LineNumber,ЗаказКлиента', $filter }, 'Ref_Key,LineNumber',
      )
      for (const item of goods) remember(item.Ref_Key.toLowerCase(), ref(item.ЗаказКлиента))
    }
    const missingHeaders = [...involved.keys()].filter(doc => !headers.has(doc))
    const seenHeaders = new Set<string>()
    for (const $filter of orFilters(missingHeaders.map(g => `Ref_Key eq guid'${assertGuid(g)}'`))) {
      const docs = await readAllOrderPages<{ Ref_Key: string, ЗаказКлиента?: string, Posted?: boolean, DeletionMark?: boolean }>(
        client, 'Document_РеализацияТоваровУслуг',
        { $select: 'Ref_Key,ЗаказКлиента,Posted,DeletionMark', $filter },
      )
      for (const d of docs) {
        if (!d.Ref_Key || typeof d.Posted !== 'boolean' || typeof d.DeletionMark !== 'boolean') throw new OnecError('contract', '1C payment document state unavailable')
        const doc = d.Ref_Key.toLowerCase()
        seenHeaders.add(doc)
        if (!d.Posted || d.DeletionMark) continue
        const order = ref(d.ЗаказКлиента)
        headers.set(doc, order)
        remember(doc, order)
      }
    }
    if (missingHeaders.some(id => !seenHeaders.has(id))) throw new OnecError('contract', '1C payment document missing')
    const valid = new Set<string>()
    const mixed = new Set<string>()

    const headerStages: Array<{ doc: string, key: string | null, ДатаПлатежа?: string }> = []
    for (const $filter of orFilters([...headers.keys()].map(g => `Ref_Key eq guid'${assertGuid(g)}'`))) {
      const items = await readAllOrderPages<{ Ref_Key: string, LineNumber?: string, ЗаказКлиента?: string, ЗаказКлиента_Type?: string }>(
        client, 'Document_РеализацияТоваровУслуг_Товары',
        { $select: 'Ref_Key,LineNumber,ЗаказКлиента,ЗаказКлиента_Type', $filter }, 'Ref_Key,LineNumber',
      )
      for (const item of items) {
        const doc = item.Ref_Key.toLowerCase()
        const order = headers.get(doc)
        if (!headers.has(doc)) continue
        const itemOrder = ref(item.ЗаказКлиента)
        remember(doc, itemOrder)
        if (itemOrder === order && item.ЗаказКлиента_Type === 'StandardODATA.Document_ЗаказКлиента') valid.add(doc)
        else mixed.add(doc)
      }
      const rows = await readAllOrderPages<{ Ref_Key: string, LineNumber?: string, Заказ?: string, ДатаПлатежа?: string }>(
        client, 'Document_РеализацияТоваровУслуг_ЭтапыГрафикаОплаты',
        { $select: 'Ref_Key,LineNumber,Заказ,ДатаПлатежа', $filter }, 'Ref_Key,LineNumber',
      )
      for (const row of rows) {
        const doc = row.Ref_Key.toLowerCase()
        const order = headers.get(doc)
        const stageOrder = ref(row.Заказ)
        if (!headers.has(doc)) continue
        remember(doc, stageOrder)
        if (stageOrder && stageOrder !== order) mixed.add(doc)
        if (!stageOrder) headerStages.push({ doc, key: order ?? null, ДатаПлатежа: row.ДатаПлатежа })
      }
    }
    for (const row of headerStages) {
      if (!row.key || !valid.has(row.doc) || mixed.has(row.doc)) {
        for (const order of involved.get(row.doc) ?? []) uncertain.add(order)
      }
    }
    for (const order of uncertain) out.set(order, null)
    const safeStages = headerStages.flatMap(r => r.key && valid.has(r.doc) && !mixed.has(r.doc) && !uncertain.has(r.key) ? [{ key: r.key, ДатаПлатежа: r.ДатаПлатежа }] : [])
    for (const [order, day] of latestPaymentDay(safeStages)) {
      if (!out.has(order) || day > (out.get(order) ?? '')) out.set(order, day)
    }
  }
  catch (error) {
    // Старые публикации могут не содержать поля или табличную часть; сетевые ошибки не скрываем.
    const missing = error instanceof OnecError && error.kind === 'http' && error.status === 400
      && /Сегмент пути (ЗаказКлиента|ЗаказКлиента_Type|Document_РеализацияТоваровУслуг_Товары) не найден/i.test(error.message)
    if (!missing) throw error
    console.warn('[orders:odata] payment date: header fallback unavailable in this publication')
    for (const order of orders) if (!out.has(order.toLowerCase())) uncertain.add(order.toLowerCase())
    for (const order of uncertain) out.set(order, null)
  }

  const rest = orders.filter(g => !out.has(g) && !uncertain.has(g.toLowerCase()))
  const own: Array<{ key: string, ДатаПлатежа?: string }> = []
  for (const $filter of orFilters(rest.map(g => `Ref_Key eq guid'${assertGuid(g)}'`))) {
    const rows = await readAllOrderPages<{ Ref_Key: string, LineNumber?: string, ДатаПлатежа?: string }>(client, 'Document_ЗаказКлиента_ЭтапыГрафикаОплаты', { $select: 'Ref_Key,LineNumber,ДатаПлатежа', $filter }, 'Ref_Key,LineNumber')
    for (const r of rows) own.push({ key: r.Ref_Key.toLowerCase(), ДатаПлатежа: r.ДатаПлатежа })
  }
  for (const [k, v] of latestPaymentDay(own)) out.set(k, v)
  return out
}

/**
 * Заказы, у которых в табличной части «Товары» есть строки и все отменены (`Отменено`).
 * Поля нет — 1С отвечает ошибкой на `$select`, вызывающий правило пропускает.
 */
export async function readAllLinesCancelled(client: ODataClient, orders: string[], seen?: Set<string>): Promise<Set<string>> {
  const lines = new Map<string, { all: number, off: number, invalid: boolean }>()
  for (const $filter of orFilters(orders.map(g => `Ref_Key eq guid'${assertGuid(g)}'`))) {
    const rows = await readAllOrderPages<{ Ref_Key: string, Отменено?: boolean }>(client, 'Document_ЗаказКлиента_Товары', { $select: 'Ref_Key,LineNumber,Отменено', $filter }, 'Ref_Key,LineNumber')
    for (const r of rows) {
      const k = r.Ref_Key.toLowerCase()
      const c = lines.get(k) ?? { all: 0, off: 0, invalid: false }
      c.all++
      if (typeof r.Отменено !== 'boolean') c.invalid = true
      if (r.Отменено === true) c.off++
      lines.set(k, c)
    }
  }
  for (const [key, c] of lines) if (!c.invalid) seen?.add(key)
  return new Set([...lines].filter(([, c]) => !c.invalid && c.off === c.all).map(([k]) => k))
}

async function applyOrderReserves(client: ODataClient, lines: Map<string, OrderLineRow[]>, orders: string[]): Promise<void> {
  interface StockRow {
    ЗаказНаОтгрузку: string
    ЗаказНаОтгрузку_Type: string
    Номенклатура_Key: string
    Характеристика_Key: string
    Состояние: string
    ТипЗаписиРаспределенияЗапасов: number
    Зарезервировано: number
  }
  const byOrder = new Map<string, StockRow[]>()
  for (const $filter of orFilters(orders.map(g => `ЗаказНаОтгрузку eq ${orderRef(g)}`))) {
    const rows = await readAllOrderPages<StockRow>(client, 'InformationRegister_РаспределениеЗапасов', {
      $filter,
      $select: 'ЗаказНаОтгрузку,ЗаказНаОтгрузку_Type,Номенклатура_Key,Характеристика_Key,Состояние,ТипЗаписиРаспределенияЗапасов,Зарезервировано',
    }, 'ЗаказНаОтгрузку,Номенклатура_Key,Характеристика_Key,Склад,Назначение_Key,Состояние,ЗаказНаПоступление,ДатаПоступления,ЖелаемаяДатаОтгрузки,ТипЗаписиРаспределенияЗапасов')
    for (const row of rows) {
      if (row.ЗаказНаОтгрузку_Type !== 'StandardODATA.Document_ЗаказКлиента') continue
      if (typeof row.ЗаказНаОтгрузку !== 'string' || typeof row.Номенклатура_Key !== 'string' || typeof row.Характеристика_Key !== 'string') continue
      const key = row.ЗаказНаОтгрузку.toLowerCase()
      const own = byOrder.get(key) ?? []
      own.push(row)
      byOrder.set(key, own)
    }
  }
  for (const [order, records] of byOrder) {
    const own = lines.get(order)
    if (!own?.length || own.some(r => typeof r.Номенклатура_Key !== 'string' || typeof r.Характеристика_Key !== 'string')) continue
    const quantities = reserveQuantities(own.map(r => ({
      itemGuid: r.Номенклатура_Key!,
      characteristicGuid: r.Характеристика_Key!,
      quantity: Number(r.Количество),
      cancelled: r.Отменено === true,
    })), records.map(r => ({
      itemGuid: r.Номенклатура_Key,
      characteristicGuid: r.Характеристика_Key,
      state: r.Состояние,
      recordType: r.ТипЗаписиРаспределенияЗапасов,
      reserved: r.Зарезервировано,
    })))
    own.forEach((r, index) => { r.reservedQty = quantities[index] })
  }
}

export interface OrderLineRow {
  Ref_Key: string
  LineNumber?: string | number
  Номенклатура_Key?: string
  Характеристика_Key?: string
  reservedQty?: number
  Количество?: number
  Цена?: number
  Сумма?: number
  СуммаНДС?: number
  СуммаСНДС?: number
  СтавкаНДС_Key?: string
  vatRate?: number
  soldByCashReceipt?: boolean
  ПричинаОтмены_Key?: string
  Отменено?: boolean
}

/** Строки «Товары» заказов (задача 2797): что сейчас в заказе после правок менеджера. */
export async function readOrderLines(client: ODataClient, orders: string[]): Promise<Map<string, OrderLineRow[]>> {
  const out = new Map<string, OrderLineRow[]>()
  const basic = 'Ref_Key,LineNumber,Номенклатура_Key,Количество,Цена,СуммаСНДС,Отменено'
  const detailed = `${basic},Сумма,СуммаНДС,СтавкаНДС_Key,ПричинаОтмены_Key,Характеристика_Key`
  let extended = true
  for (const $filter of orFilters(orders.map(g => `Ref_Key eq guid'${assertGuid(g)}'`))) {
    let rows: OrderLineRow[]
    try {
      rows = await readAllOrderPages<OrderLineRow>(client, 'Document_ЗаказКлиента_Товары', { $select: extended ? detailed : basic, $filter }, 'Ref_Key,LineNumber')
    }
    catch (error) {
      const missing = extended && error instanceof OnecError && error.kind === 'http' && error.status === 400
        && /Сегмент пути (Сумма|СуммаНДС|СтавкаНДС_Key|ПричинаОтмены_Key|Характеристика_Key) не найден/i.test(error.message)
      if (!missing) throw error
      // Старые публикации продолжают отдавать состав без полей для обновления суммы сделки.
      extended = false
      console.warn('[orders:odata] order tax details unavailable in this publication')
      rows = await readAllOrderPages<OrderLineRow>(client, 'Document_ЗаказКлиента_Товары', { $select: basic, $filter }, 'Ref_Key,LineNumber')
    }
    for (const row of rows) {
      const key = row.Ref_Key.toLowerCase()
      out.set(key, [...(out.get(key) ?? []), row])
    }
  }
  const rows = [...out.values()].flat()
  const keys = [...new Set(rows.map(row => ref(row.СтавкаНДС_Key)).filter((key): key is string => !!key))]
  if (keys.length) {
    try {
      const rates = new Map<string, number>()
      for (const $filter of orFilters(keys.map(key => `Ref_Key eq guid'${assertGuid(key)}'`))) {
        const found = await readAllOrderPages<{ Ref_Key: string, Ставка?: number, Description?: string }>(
          client, 'Catalog_СтавкиНДС', { $select: 'Ref_Key,Ставка,Description', $filter },
        )
        for (const row of found) {
          const match = /(\d+(?:[.,]\d+)?)\s*%/.exec(row.Description ?? '')
          const rate = typeof row.Ставка === 'number' && Number.isFinite(row.Ставка)
            ? row.Ставка
            : match ? Number(match[1]!.replace(',', '.')) : /без\s*ндс/i.test(row.Description ?? '') ? 0 : null
          if (rate !== null && rate >= 0 && rate <= 100) rates.set(row.Ref_Key.toLowerCase(), rate)
        }
      }
      for (const row of rows) {
        const key = ref(row.СтавкаНДС_Key)
        const rate = key ? rates.get(key) : undefined
        if (rate !== undefined) row.vatRate = rate
      }
    }
    catch (error) {
      // Без точной ставки состав останется доступен; строку с неизвестным налогом в CRM не записываем.
      console.warn(`[orders:odata] order tax rates unavailable: ${(error as Error).name}`)
    }
  }
  return out
}

/**
 * Свежий полный состав конкретного заказа для синхронизации сделки.
 * Нельзя преобразовывать повреждённую строку в нулевую или молча пропускать её.
 */
export async function readCompleteOrderLines(client: ODataClient, orderGuid: string, expected: { orderId: number, dealId: number, clientGuid: string, currency: string, status?: string, documentVersion?: string }): Promise<NonNullable<OrderStatusRowT['lines']>> {
  const order = assertGuid(orderGuid).toLowerCase()
  const readDoc = () => client.getPath<{ Ref_Key: string, DeletionMark?: boolean, СуммаДокумента?: number, DataVersion?: string, Комментарий?: string, Posted?: boolean, Статус?: string, НомерПоДаннымКлиента?: string, Партнер_Key?: string, Валюта_Key?: string, Товары?: OrderLineRow[] }>(
    `${encodeURIComponent('Document_ЗаказКлиента')}(guid'${order}')`, 'Document_ЗаказКлиента',
  )
  const doc = await readDoc()
  if (doc.Ref_Key?.toLowerCase() !== order || typeof doc.DeletionMark !== 'boolean') throw new OnecError('contract', '1C order not found or deleted')
  if (![orderMarker(String(expected.orderId)), orderMarker(String(expected.dealId))].includes(doc.НомерПоДаннымКлиента ?? '') || ref(doc.Партнер_Key) !== expected.clientGuid.toLowerCase()) {
    throw new OnecError('contract', '1C order does not match request or client')
  }
  if (!doc.DataVersion) throw new OnecError('contract', '1C document version unavailable')
  if (expected.documentVersion && doc.DataVersion !== expected.documentVersion) throw new OnecError('contract', '1C order status version is stale')
  if (!doc.DeletionMark && expected.status && !['new', 'sent', 'cancelled'].includes(expected.status) && doc.Posted !== true) throw new OnecError('contract', '1C order is no longer posted')
  const currencyKey = ref(doc.Валюта_Key)
  if (!currencyKey) throw new OnecError('contract', '1C currency unavailable')
  const currency = await client.getPath<{ Ref_Key: string, Code?: string, Description?: string }>(`${encodeURIComponent('Catalog_Валюты')}(guid'${assertGuid(currencyKey)}')`, 'Catalog_Валюты')
  if (currency.Ref_Key?.toLowerCase() !== currencyKey || currencyCode(currency.Code, currency.Description) !== expected.currency.toUpperCase()) throw new OnecError('contract', '1C currency differs from request')
  if (doc.DeletionMark) {
    const after = await readDoc()
    if (after.Ref_Key?.toLowerCase() !== order || after.DeletionMark !== true || after.DataVersion !== doc.DataVersion) {
      throw new OnecError('contract', '1C deleted document changed while reading')
    }
    throw new OnecDeletedOrderError()
  }
  const rows = doc.Товары
  if (!Array.isArray(rows) || !rows.length) throw new OnecError('contract', '1C order lines unavailable or empty')
  const keys = [...new Set(rows.map(row => ref(row.СтавкаНДС_Key)).filter((key): key is string => !!key))]
  const rates = new Map<string, number>()
  for (const key of keys) {
    const rate = await client.getPath<{ Ref_Key: string, Ставка?: number, Description?: string }>(
      `${encodeURIComponent('Catalog_СтавкиНДС')}(guid'${assertGuid(key)}')`, 'Catalog_СтавкиНДС',
    )
    if (rate.Ref_Key?.toLowerCase() !== key) throw new OnecError('contract', '1C tax rate mismatch')
    const match = /(\d+(?:[.,]\d+)?)\s*%/.exec(rate.Description ?? '')
    const value = typeof rate.Ставка === 'number' && Number.isFinite(rate.Ставка)
      ? rate.Ставка : match ? Number(match[1]!.replace(',', '.')) : /без\s*ндс/i.test(rate.Description ?? '') ? 0 : null
    if (value !== null && value >= 0 && value <= 100) rates.set(key, value)
  }
  for (const row of rows) {
    const key = ref(row.СтавкаНДС_Key)
    if (key && rates.has(key)) row.vatRate = rates.get(key)
  }
  const after = await readDoc()
  if (after.Ref_Key?.toLowerCase() !== order || after.DeletionMark !== false || after.DataVersion !== doc.DataVersion) {
    throw new OnecError('contract', '1C document changed while reading')
  }
  if (rows.some(row => !ref(row.Номенклатура_Key)
    || typeof row.Количество !== 'number' || !Number.isFinite(row.Количество) || row.Количество < 0
    || typeof row.Цена !== 'number' || !Number.isFinite(row.Цена) || row.Цена < 0
    || typeof row.Отменено !== 'boolean'
    || (row.Отменено && (typeof row.ПричинаОтмены_Key !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(row.ПричинаОтмены_Key)))
    || (row.Количество === 0 && row.Отменено === false && (row.СуммаСНДС !== 0 || row.Сумма !== 0 || row.СуммаНДС !== 0))
    || typeof row.СуммаСНДС !== 'number' || !Number.isFinite(row.СуммаСНДС)
    || typeof row.Сумма !== 'number' || !Number.isFinite(row.Сумма)
    || typeof row.СуммаНДС !== 'number' || !Number.isFinite(row.СуммаНДС)
    || row.vatRate === undefined)) {
    throw new OnecError('contract', '1C order lines incomplete')
  }
  const total = doc.СуммаДокумента
  if (typeof total !== 'number' || !Number.isFinite(total) || total < 0) {
    throw new OnecError('contract', '1C document total unavailable')
  }
  const activeTotal = rows.filter(row => !row.Отменено).reduce((sum, row) => sum + Math.round(row.СуммаСНДС! * 100), 0)
  if (activeTotal !== Math.round(total * 100)) throw new OnecError('contract', '1C order rows do not match document total')
  if (rows.every(row => row.Отменено)) {
    if (doc.Posted !== true) throw new OnecError('contract', '1C cancelled order status is not confirmed')
    if ((doc.Статус ?? '').trim() !== 'Закрыт') {
      const state = (await readOrderStates(client, [order])).get(order)
      const repeat = (await readOrderStates(client, [order])).get(order)
      const latest = await readDoc()
      if (state !== 'Закрыт' || repeat !== 'Закрыт' || latest.DataVersion !== doc.DataVersion || latest.DeletionMark !== false) {
        throw new OnecError('contract', '1C cancelled order status is not confirmed')
      }
    }
  }
  if (rows.some(row => row.Отменено && ref(row.ПричинаОтмены_Key) === '28da17d6-90fb-11ea-9528-00155d008d00')) {
    const completeCashSale = doc.Posted === true && (doc.Статус ?? '').trim() === 'Закрыт'
      && /(?:^|\s)#касса(?=\s|$)/iu.test(doc.Комментарий ?? '') && rows.every(row => row.Отменено === true)
    if (!completeCashSale) throw new OnecError('contract', '1C partial cash receipt requires review')
    throw new OnecCashReceiptError(orderLinesOf(rows.map(row => ref(row.ПричинаОтмены_Key) === '28da17d6-90fb-11ea-9528-00155d008d00'
      ? { ...row, Отменено: false, soldByCashReceipt: true } : row)))
  }
  if (expected.documentVersion && expected.status && ['confirmed', 'assembled', 'shipped', 'delivered'].includes(expected.status)) {
    const currentStatus = async () => {
      const states = await readOrderStates(client, [order])
      const base = orderStatusOf(doc, states.get(order))
      const confirmable = STATE_READY.has(states.get(order) ?? '') || ORDER_IN_WORK.has((doc.Статус ?? '').trim())
      const candidate = !rows.every(row => row.Отменено) && (confirmable || base === 'assembled' || base === 'shipped')
      const shipping = candidate ? await readShipping(client, [order], confirmable ? new Set([order]) : new Set(), states) : { trips: new Map<string, OrderTrip>() }
      return orderStatusOf(doc, states.get(order), { allLinesCancelled: rows.every(row => row.Отменено), trip: shipping.trips.get(order) })
    }
    const status = await currentStatus()
    const statusAgain = await currentStatus()
    const latest = await readDoc()
    if (status !== expected.status || statusAgain !== expected.status || latest.DataVersion !== doc.DataVersion || latest.DeletionMark !== false) {
      throw new OnecError('contract', '1C order status changed while reading')
    }
  }
  return orderLinesOf(rows)
}
/** Строки 1С → строки контракта; без товара — пропуск. */
export function orderLinesOf(rows: OrderLineRow[]): NonNullable<OrderStatusRowT['lines']> {
  return rows.flatMap((row) => {
    const guid = ref(row.Номенклатура_Key)
    if (!guid) return []
    const money = (value: number | undefined) => (typeof value === 'number' && Number.isFinite(value) ? Math.round(value * 100) / 100 : 0)
    const knownMoney = (value: number | undefined) => typeof value === 'number' && Number.isFinite(value)
    const number = String(row.LineNumber ?? '').trim()
    return [{
      itemGuid: guid, qty: Math.max(0, Number(row.Количество) || 0), price: money(row.Цена),
      total: money(row.СуммаСНДС), cancelled: row.Отменено === true,
      ...(row.reservedQty !== undefined ? { reservedQty: row.reservedQty } : {}),
      ...(row.soldByCashReceipt ? { soldByCashReceipt: true } : {}),
      ...(number ? { lineNumber: number } : {}),
      ...(knownMoney(row.Сумма) ? { netTotal: money(row.Сумма) } : {}),
      ...(knownMoney(row.СуммаНДС) ? { vatAmount: money(row.СуммаНДС) } : {}),
      ...(row.vatRate !== undefined ? { vatRate: row.vatRate } : {}),
    }]
  })
}

/** Закрытый документом заказ старше стольких дней (по дате документа) по цепочке заданий не проверяем. */
export const CLOSED_SKIP_DAYS = 30

/** Заказ «К выполнению»: в ERP значение перечисления — `КОтгрузке` (в интерфейсе «К выполнению»). */
export const ORDER_IN_WORK = new Set(['КВыполнению', 'КОтгрузке'])
const STATE_READY = new Set(['ГотовКЗакрытию'])
const ISSUE_READY = 'КОтгрузке'
const TRIP_CLOSED = 'Закрыто'
/** Задание «Отправлено» (в интерфейсе 1С так же; имя значения перечисления не сверено на живой базе). */
const TRIP_SENT = 'Отправлено'
const orderRef = (g: string) => `cast(guid'${assertGuid(g)}', 'Document_ЗаказКлиента')`

/** Состояние заказов из регистра `СостоянияЗаказовКлиентов`: заказ (строчными) → `Состояние`. */
export async function readOrderStates(client: ODataClient, orders: string[]): Promise<Map<string, string>> {
  const out = new Map<string, string>()
  for (const $filter of orFilters(orders.map(g => `Заказ eq ${orderRef(g)}`))) {
    const rows = await readAllOrderPages<{ Заказ?: string, Состояние?: string }>(client, 'InformationRegister_СостоянияЗаказовКлиентов', { $select: 'Заказ,Состояние', $filter }, 'Заказ,Состояние')
    for (const r of rows) if (r.Заказ) out.set(r.Заказ.toLowerCase(), (r.Состояние ?? '').trim())
  }
  return out
}

/** Читаем до пустой страницы: сервер 1С может вернуть меньше запрошенного лимита. */
async function readAllOrderPages<T>(client: ODataClient, set: string, query: Record<string, string>, orderby = 'Ref_Key'): Promise<T[]> {
  const out: T[] = []
  for (let page = 0; page < ODATA_MAX_PAGES; page++) {
    const rows = await client.list<T>(set, { ...query, $orderby: orderby, $top: ODATA_PAGE, $skip: out.length }, undefined, true)
    if (!rows.length) return out
    out.push(...rows)
  }
  throw new OnecError('contract', `1C OData ${set}: order pagination did not finish`)
}

/** Итог цепочки заказ → расходный ордер → задание на перевозку. */
export interface Shipping { confirmed: Set<string>, trips: Map<string, OrderTrip> }

/**
 * Заказы с подтверждённой доставкой (решение клиента 2026-10-27), все четыре условия:
 * заказ «К выполнению» (отбирает вызывающий), состояние заказа «Готов к закрытию»,
 * расходный ордер по заказу «К отгрузке» и его задание на перевозку «Закрыто».
 */
export async function readDeliveryConfirmed(client: ODataClient, orders: string[], states?: Map<string, string>): Promise<Set<string>> {
  if (!orders.length) return new Set()
  const known = states ?? await readOrderStates(client, orders)
  return (await readShipping(client, orders.filter(g => STATE_READY.has(known.get(g.toLowerCase()) ?? '')), new Set(orders.map(g => g.toLowerCase())), known)).confirmed
}

/**
 * Один проход цепочки заказ → расходный ордер → задание на перевозку (ответы программиста 1С,
 * 2026-11-13). `trips`: задание «Закрыто» — `delivered`, только если ВСЕ непомеченные на удаление
 * задания заказа «Закрыто»; иначе при «Отправлено»/«Закрыто» — `shipped`. Дата — `Date` задания:
 * у `delivered` самая поздняя из закрытых, у `shipped` — из «Отправлено»/«Закрыто». `confirmed` — «точно приедет»
 * для заказов из `confirmable` с состоянием «Готов к закрытию» и ордером «К отгрузке».
 */
export async function readShipping(client: ODataClient, orders: string[], confirmable: Set<string>, states?: Map<string, string>): Promise<Shipping> {
  const out: Shipping = { confirmed: new Set(), trips: new Map() }
  if (!orders.length) return out
  // 1. Расходные ордера по заказу — строки «Товары по распоряжениям».
  const issueOf = new Map<string, Set<string>>()
  for (const $filter of orFilters(orders.map(g => `Распоряжение eq ${orderRef(g)}`))) {
    const rows = await readAllOrderPages<{ Ref_Key: string, Распоряжение?: string }>(client, 'Document_РасходныйОрдерНаТовары_ТоварыПоРаспоряжениям', { $select: 'Ref_Key,LineNumber,Распоряжение', $filter }, 'Ref_Key,LineNumber')
    for (const r of rows) {
      const g = (r.Распоряжение ?? '').toLowerCase()
      if (!issueOf.has(g)) issueOf.set(g, new Set())
      issueOf.get(g)!.add(r.Ref_Key.toLowerCase())
    }
  }
  const issues = [...new Set([...issueOf.values()].flatMap(s => [...s]))]
  if (!issues.length) return out
  // 2. Ордер проведён и с заданием на перевозку; «К отгрузке» — для «точно приедет».
  const tripOfIssue = new Map<string, { trip: string, ready: boolean }>()
  const deletedIssues = new Set<string>()
  for (const $filter of orFilters(issues.map(g => `Ref_Key eq guid'${assertGuid(g)}'`))) {
    const rows = await readAllOrderPages<{ Ref_Key: string, Статус?: string, Posted?: boolean, DeletionMark?: boolean, ЗаданиеНаПеревозку_Key?: string }>(client, 'Document_РасходныйОрдерНаТовары', { $select: 'Ref_Key,Статус,Posted,DeletionMark,ЗаданиеНаПеревозку_Key', $filter })
    for (const r of rows) {
      const trip = (r.ЗаданиеНаПеревозку_Key ?? '').toLowerCase()
      if (r.DeletionMark) deletedIssues.add(r.Ref_Key.toLowerCase())
      if (r.Posted && !r.DeletionMark && trip && trip !== EMPTY_REF) tripOfIssue.set(r.Ref_Key.toLowerCase(), { trip, ready: (r.Статус ?? '').trim() === ISSUE_READY })
    }
  }
  const tripIds = [...new Set([...tripOfIssue.values()].map(t => t.trip))]
  if (!tripIds.length) return out
  // 3. Статус и дата задания.
  const tripState = new Map<string, { status: 'delivered' | 'shipped' | 'other', date: string | null }>()
  const deletedTrips = new Set<string>()
  for (const $filter of orFilters(tripIds.map(g => `Ref_Key eq guid'${assertGuid(g)}'`))) {
    const rows = await readAllOrderPages<{ Ref_Key: string, Статус?: string, Date?: string, DeletionMark?: boolean }>(client, 'Document_ЗаданиеНаПеревозку', { $select: 'Ref_Key,Статус,Date,DeletionMark', $filter })
    for (const r of rows) {
      if (r.DeletionMark) { deletedTrips.add(r.Ref_Key.toLowerCase()); continue }
      const st = (r.Статус ?? '').trim()
      // Прочие статусы («Формируется», «К погрузке») тоже помним: с ними заказ не доставлен.
      const status = st === TRIP_CLOSED ? 'delivered' : st === TRIP_SENT ? 'shipped' : 'other'
      tripState.set(r.Ref_Key.toLowerCase(), { status, date: r.Date && !r.Date.startsWith('0001') ? r.Date.slice(0, 10) : null })
    }
  }
  for (const [order, set] of issueOf) {
    const seen = new Map<string, { status: 'delivered' | 'shipped' | 'other', date: string | null }>()
    let incomplete = false
    let readyClosed = false
    for (const i of set) {
      if (deletedIssues.has(i)) continue
      const link = tripOfIssue.get(i)
      if (link && deletedTrips.has(link.trip)) continue
      const t = link && tripState.get(link.trip)
      if (!link || !t) { incomplete = true; continue }
      seen.set(link.trip, t)
      if (t.status === 'delivered' && link.ready) readyClosed = true
    }
    const values = [...seen.values()]
    if (incomplete) values.push({ status: 'other', date: null })
    const trip = aggregateTrips(values)
    if (trip) out.trips.set(order, trip)
    if (!incomplete && trip?.status === 'delivered' && readyClosed && confirmable.has(order) && STATE_READY.has(states?.get(order) ?? '')) out.confirmed.add(order)
  }
  return out
}

/** Итог по заданиям заказа: все «Закрыто» — delivered, иначе есть движение — shipped. */
export function aggregateTrips(trips: Array<{ status: 'delivered' | 'shipped' | 'other', date: string | null }>): OrderTrip | undefined {
  const moved = trips.filter(t => t.status !== 'other')
  if (!moved.length) return undefined
  const latest = (xs: typeof trips) => xs.reduce<string | null>((m, t) => (t.date && (!m || t.date > m) ? t.date : m), null)
  if (moved.length === trips.length && trips.every(t => t.status === 'delivered')) return { status: 'delivered', date: latest(trips) }
  return { status: 'shipped', date: latest(moved) }
}
