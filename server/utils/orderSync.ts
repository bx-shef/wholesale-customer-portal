/**
 * Заявки ЛК ↔ CRM ↔ 1С по расписанию (docs/spec.md §1, шаги 6–7). Чистые шаги с внедряемыми
 * зависимостями — tests/orderSync.test.ts.
 *
 * 1. Досылка: заявка без сделки (CRM упала, клиент закрыл вкладку) уходит в CRM сама; пауза между
 *    попытками растёт до часа.
 * 2. Подтверждение: менеджер перевёл сделку дальше «Проявил активность» («Покупка инициирована»;
 *    в прежней воронке «Заявки ЛК» — дальше первой рабочей) — заявка уходит заказом в 1С (`externalId` = номер заявки ЛК, тот же, что клиент видит в «Моих заявках»; повтор возвращает тот
 *    же заказ). Дата доставки пересчитывается на момент подтверждения (§8: успели до отсечки —
 *    ближайший рейс, нет — следующий). Сделка проиграна или удалена — заявка отменена, в 1С ничего.
 *    Сделки проверяются по кругу (давно не проверенные — первыми), не больше 50 за запуск.
 *    Событие `ONCRMDEALUPDATE` не используем: `event.bind` требует контекста приложения.
 * 3. Статусы 1С (`GET /orders/status` по курсору) → база ЛК, только вперёд по жизненному циклу;
 *    курсор зависит лишь от записи в базу, а не от CRM.
 * 4. Сообщение в сделку: где статус в базе опережает сообщённый — комментарий в ленте и стадия по
 *    «Схеме 1» (`targetStage`: подтверждена → «Потребность выявлена», собрана → «Подготовлен к
 *    отгрузке», в пути → «Отгружен», доставлена → успех, отменена → «Разовый отказ» с причиной
 *    «Отменен менеджером в 1С»). Дата платежа по остатку — в «Дату последнего платежа» отгруженной
 *    сделки. Сбой CRM повторяется следующим запуском.
 * 5. Копия закрытой сделки роботом клиента на «Базе клиентов» — без наших товаров и суммы.
 */
import type { OrderLineFactT, OrderRequestT, OrderStatusRowT, OrderStatusT } from '../../shared/onec/schemas'
import { createHash } from 'node:crypto'
import { sameDealRows, type SyncedDealRow } from '../../shared/dealRowsFromOnec'
import { neutralizeBb } from '../../shared/cart'
import { MINSK_OFFSET_MIN, nextDelivery, type TripSchedule } from '../../shared/delivery'
import type { DealStage, B24Orders } from '../services/b24Orders'
import { isConfirmedStage, shouldMove, stageCategory, targetStage } from '../../shared/dealFunnels'
import { OnecError } from '../services/onec'
import type { ClientStore } from './clients'
import { cityInText, COPY_GIVE_UP_MS, dealClientName, sendToCrm, type OrderItem, type OrderRowDb, type OrderStore } from './orders'
import { lineChangesNote, onecLinesKey, type OnecLine } from '../../shared/orderLines'
import { sumMoney } from '../../shared/vat'

export interface OrderSyncDeps {
  orders: OrderStore
  clients: ClientStore
  b24: Pick<B24Orders, 'createDeal' | 'stages' | 'stagesOf' | 'dealStage' | 'moveDeal' | 'comment' | 'setPaymentDue' | 'clearRobotCopy' | 'dealRowsForSync' | 'dealAmountForSync' | 'dealAutoAmountForSync' | 'commentDealSync' | 'hasDealSyncComment'>
  createOnecOrder: (order: OrderRequestT) => Promise<{ orderGuid: string, number: string, status: OrderStatusT, items: OrderLineFactT[] }>
  schedules: () => Promise<TripSchedule[]>
  /**
   * Заказы в 1С включены. `false` (OData без `ONEC_ODATA_ORDERS`): подтверждённые заявки ждут, а
   * досылка в CRM и отчёт в сделки работают — это не запись в 1С.
   */
  onecOrders?: boolean
  /** Название компании из CRM для подписи сделки (#77). */
  companyTitle?: (companyId: number) => Promise<string | null>
  now?: () => Date
}

export const ONEC_STATUS_LABEL: Record<OrderStatusT, string> = {
  new: 'Новая', confirmed: 'Подтверждена', assembled: 'Собрана', shipped: 'В пути', delivered: 'Доставлена', cancelled: 'Отменена',
}

/** Порядок жизненного цикла: старый статус из 1С не откатывает новый, закрытые не «воскресают». */
const RANK: Record<string, number> = { new: 1, confirmed: 2, assembled: 3, shipped: 4, delivered: 9, cancelled: 9 }
export function isForward(from: string, to: string): boolean {
  return (RANK[to] ?? 0) > (RANK[from] ?? 0)
}

const MINSK_SHIFT = MINSK_OFFSET_MIN * 60_000
/** Дата доставки для 1С: день рейса по Минску; рейса нет — завтра по Минску (дату согласует менеджер). */
export function deliveryDateFor(deliveryFrom: string | null, now: Date): string {
  if (deliveryFrom) return new Date(Date.parse(deliveryFrom) + MINSK_SHIFT).toISOString().slice(0, 10)
  return new Date(now.getTime() + MINSK_SHIFT + 86_400_000).toISOString().slice(0, 10)
}

/**
 * Расхождения между заявкой и тем, с чем 1С приняла заказ (§2.6): цена и резерв по строкам.
 * Нет расхождений — `null`. Текст — для ленты сделки (BB-разметка), поэтому название — через neutralizeBb.
 */
export function orderFactsDiff(items: OrderItem[], facts: OrderLineFactT[]): string | null {
  const byGuid = new Map(facts.map(f => [f.itemGuid.toLowerCase(), f]))
  const money = (v: number) => v.toFixed(2).replace('.', ',')
  const lines: string[] = []
  for (const it of items) {
    const f = byGuid.get(it.guid.toLowerCase())
    if (!f) {
      lines.push(`${neutralizeBb(it.sku || it.name)}: 1С не вернула строку`)
      continue
    }
    const parts: string[] = []
    if (Math.abs(f.price - it.price) >= 0.005) parts.push(`цена ${money(it.price)} → ${money(f.price)}`)
    if (f.reserved < it.qty) parts.push(`резерв ${f.reserved} из ${it.qty} ${it.unit}`)
    if (parts.length) lines.push(`${neutralizeBb(it.sku || it.name)}: ${parts.join('; ')}`)
  }
  return lines.length ? `Расхождения при создании заказа в 1С — согласуйте с клиентом:\n${lines.join('\n')}` : null
}

export interface SyncSummary { resent: number, ordered: number, cancelled: number, reported: number, failed: number }

/**
 * Класс ошибки для журнала и строки заявки. У ошибки 1С — ещё вид, статус и наш текст причины
 * («delivery address not found», «agreement is not active»): без него «OnecError» не чинится
 * (стенд 2026-10-27). Секретов в тексте нет — его собирает клиент 1С; переводы строк убраны, длина ограничена.
 */
export function errKind(e: unknown): string {
  const name = (e as Error)?.name || 'Error'
  if (!(e instanceof OnecError)) return name
  const why = [e.kind, e.status, e.code].filter(Boolean).join(' ')
  return `${name}(${why}): ${e.message.replace(/\s+/g, ' ')}`.slice(0, 300)
}

export async function syncOrders(deps: OrderSyncDeps, options: { deferPaymentDue?: boolean, deferCrmStatus?: boolean } = {}): Promise<SyncSummary> {
  const now = deps.now?.() ?? new Date()
  const iso = now.toISOString()
  const summary: SyncSummary = { resent: 0, ordered: 0, cancelled: 0, reported: 0, failed: 0 }

  // 1. Досылка зависших без сделки. Название компании — один запрос в CRM на компанию за прогон.
  const titles = new Map<number, Promise<string | null>>()
  const companyTitle = deps.companyTitle && ((id: number) => {
    if (!titles.has(id)) titles.set(id, deps.companyTitle!(id))
    return titles.get(id)!
  })
  for (const row of deps.orders.toResend(now)) {
    if (!deps.orders.claim(row.id, now)) continue
    const client = deps.clients.get(row.client_guid)
    if (await sendToCrm(row, await dealClientName(row.company_id, client?.name ?? '', companyTitle), deps, now)) summary.resent++
    else summary.failed++
  }

  let stages: DealStage[] | undefined
  const getStages = async () => (stages ??= await deps.b24.stages())

  // 2. Подтверждение менеджером → заказ в 1С.
  const waiting = deps.onecOrders === false ? [] : deps.orders.awaitingConfirmation()
  if (waiting.length) {
    const all = await getStages()
    const byId = new Map(all.map(s => [s.id, s]))
    const ownCats = new Set(all.map(s => s.categoryId))
    let schedules: TripSchedule[] | null | undefined
    for (const row of waiting) {
      deps.orders.checked(row.id, iso)
      try {
        const stageId = await deps.b24.dealStage(row.deal_id!)
        if (stageId === null) {
          // Сделку удалили — заявки больше нет; в 1С ничего не уходит.
          deps.orders.setStatus(row.id, 'cancelled', iso)
          summary.cancelled++
          continue
        }
        const own = byId.get(stageId)
        // Новая стадия своей воронки (кэш стадий ещё старый) — не чужая воронка: ждём обновления кэша.
        if (!own && ownCats.has(stageCategory(stageId))) continue
        // Сделку унесли из воронок ЛК — стадию узнаём по её воронке: проигрыш там тоже отмена.
        const stage = own ?? (await deps.b24.stagesOf(stageCategory(stageId))).find(s => s.id === stageId)
        if (stage?.semantics === 'failure') {
          deps.orders.setStatus(row.id, 'cancelled', iso)
          summary.cancelled++
          continue
        }
        if (!own) {
          // Чужая воронка: заказ в 1С не создаём, но и не молчим — причина в строке заявки и в
          // журнале; менеджер вернёт сделку или проиграет её (тогда — отмена выше).
          const why = `deal in another funnel: ${stageId}`.slice(0, 200)
          if (row.error !== why) {
            deps.orders.note(row.id, why, iso)
            console.error(`[orders:sync] order ${row.id}: ${why}`)
          }
          continue
        }
        // Подтверждение — сделка дальше начальной стадии своей воронки («Покупка инициирована» и
        // дальше). Чужая воронка, «База клиентов», незнакомая семантика — ждём человека: лучше
        // подождать, чем отправить в 1С не ту сделку.
        if (!isConfirmedStage(stage, all)) continue
        // Дата — на момент подтверждения: менеджер мог подтвердить уже после отсечки.
        if (schedules === undefined) schedules = await deps.schedules().catch(() => null)
        const client = deps.clients.get(row.client_guid)
        // Новый адрес (#124): в 1С его нет — заказ на запасной адрес партнёра, текст — в «Адрес доставки».
        const isNew = row.address_guid === ''
        const city = isNew ? (schedules ? cityInText(schedules, row.address_text) : null) : (() => { const a = client?.addresses.find(x => x.guid === row.address_guid); return a ? (a.city || (schedules ? cityInText(schedules, a.address) : null)) : null })()
        const slot = schedules ? nextDelivery(schedules, isNew ? [city] : [city, client?.regionName, client?.regionGuid], now) : null
        const addressGuid = isNew ? client?.addresses[0]?.guid : row.address_guid
        if (!addressGuid) throw new OnecError('contract', 'new delivery address: client has no address in 1C to fall back on')
        const from = slot?.arrivalFrom ?? null
        const items = JSON.parse(row.items) as OrderItem[]
        const created = await deps.createOnecOrder({
          externalId: String(row.id),
          clientGuid: row.client_guid,
          contractGuid: row.contract_guid,
          deliveryAddressGuid: addressGuid,
          ...(isNew ? { deliveryAddressText: row.address_text } : {}),
          deliveryDate: deliveryDateFor(from, now),
          requestDate: requestDay(row.created_at),
          comment: row.comment,
          items: items.map(i => ({ itemGuid: i.guid, qty: i.qty, price: i.price, vatRate: i.vatRate })),
        })
        if (deps.orders.setOnecOrder(row.id, created.orderGuid, created.number, created.status, { from, to: slot?.arrivalTo ?? null }, iso)) {
          summary.ordered++
          // Сверка цен и остатков — здесь (§2.6): расхождения — менеджеру в сделку. Заказ уже создан,
          // поэтому сбой комментария его не откатывает.
          const diff = orderFactsDiff(items, created.items)
          if (diff) await deps.b24.comment(row.deal_id!, diff).catch(e => console.error(`[orders:sync] diff comment ${row.id}: ${errKind(e)}`))
        }
      }
      catch (e) {
        // Одна заявка не держит остальные: класс ошибки — в строке, повтор — следующим кругом.
        deps.orders.note(row.id, errKind(e), iso)
        console.error(`[orders:sync] order ${row.id}: ${errKind(e)}`)
        summary.failed++
      }
    }
  }

  // 4. Сообщить в сделки то, что ещё не сообщено.
  if (!options.deferCrmStatus) summary.reported = await reportToCrm(deps, getStages)
  summary.reported += await reportLineChanges(deps)
  if (!options.deferPaymentDue) summary.reported += await reportPaymentDue(deps)
  // 5. Копия закрытой сделки роботом клиента — без наших товаров (ТЗ 08.12.2026).
  await clearRobotCopies(deps, now)
  return summary
}

/** Строки статусов из 1С → база ЛК. Только вперёд по жизненному циклу; заказы не из ЛК пропускаются. */
export function applyOnecStatuses(rows: OrderStatusRowT[], deps: Pick<OrderSyncDeps, 'orders' | 'now'>, opts: { suppressLineNote?: boolean, skipLineStorage?: boolean, requireOwnership?: boolean } = {}): number {
  const iso = (deps.now?.() ?? new Date()).toISOString()
  let applied = 0
  for (const r of rows) {
    const order = deps.orders.findForStatus(r.orderGuid)
    if (!order || r.statusUncertain) continue
    if (opts.requireOwnership && (!r.clientGuid || r.clientGuid.toLowerCase() !== order.client_guid.toLowerCase()
      || ![String(order.id), String(order.deal_id)].includes(r.externalId))) continue
    deps.orders.setTrip(order.id, r.tripGuid)
    deps.orders.setDeliveryConfirmed(order.id, r.deliveryConfirmed === true)
    if (r.lines && !opts.skipLineStorage) applyOnecLines(order, r.lines, deps.orders, { suppressNote: opts.suppressLineNote })
    // Дата платежа — и без смены статуса: 1С ставит её при проведении реализации.
    if (r.paymentDueUncertain) deps.orders.setPaymentDue(order.id, null)
    else if (r.paymentDue) deps.orders.setPaymentDue(order.id, r.paymentDue)
    // Исправляем ранее ошибочно отменённую заявку только при подтверждённой выдаче по чеку.
    const restoreCashSale = order.status === 'cancelled' && r.status === 'delivered'
      && r.lines?.some(line => line.soldByCashReceipt === true && !line.cancelled)
    if (!restoreCashSale && !isForward(order.status, r.status)) continue
    deps.orders.applyStatus(order.id, r.status, r.shipmentDate, r.number, iso)
    applied++
  }
  return applied
}

/**
 * Состав заказа из 1С (2797): записать, если изменился, и подготовить заметку в сделку. Первый
 * состав — без заметки: иначе после выкатки в сделки ушли бы заметки по всем уже правленым
 * заказам разом (отличие от заявки клиент и так видит в «Моих заявках»). Дальше — против прошлого.
 */
export function applyOnecLines(order: OrderRowDb, rows: NonNullable<OrderStatusRowT['lines']>, orders: Pick<OrderStore, 'setOnecLines'>, opts: { suppressNote?: boolean } = {}): boolean {
  const next: OnecLine[] = rows.map(l => ({
    guid: l.itemGuid.toLowerCase(), qty: l.qty, price: l.price, total: l.total, cancelled: l.cancelled,
    ...(l.soldByCashReceipt ? { soldByCashReceipt: true } : {}),
    ...(l.lineNumber !== undefined ? { lineNumber: l.lineNumber } : {}),
    ...(l.reservedQty !== undefined ? { reservedQty: l.reservedQty } : {}),
    ...(l.netTotal !== undefined ? { netTotal: l.netTotal } : {}),
    ...(l.vatAmount !== undefined ? { vatAmount: l.vatAmount } : {}),
    ...(l.vatRate !== undefined ? { vatRate: l.vatRate } : {}),
  }))
  const prev = order.onec_lines ? JSON.parse(order.onec_lines) as OnecLine[] : null
  if (prev && onecLinesKey(prev) === onecLinesKey(next)) return false
  const items = JSON.parse(order.items) as OrderItem[]
  const note = prev && !opts.suppressNote ? lineChangesNote(items.map(i => ({ guid: i.guid, name: i.name, sku: i.sku, unit: i.unit, qty: i.qty, price: i.price })), prev, next) : null
  const total = sumMoney(next.filter(l => !l.cancelled).map(l => l.total))
  orders.setOnecLines(order.id, next, total, note ? neutralizeBb(note) : null)
  return true
}

/** Заметки об изменении состава — в сделку; сбой CRM — повтор следующим кругом. */
export async function reportLineChanges(deps: Pick<OrderSyncDeps, 'orders' | 'b24'>): Promise<number> {
  let n = 0
  for (const row of deps.orders.pendingLineNotes()) {
    try {
      await deps.b24.commentDealSync(row.deal_id!, row.request_id, { companyId: row.company_id, currency: row.currency }, row.lines_note!)
      deps.orders.lineNoteReported(row.id, row.lines_note!)
      n++
    }
    catch (e) {
      console.error(`[orders:sync] line note ${row.id}: ${errKind(e)}`)
    }
  }
  return n
}

/** Комментарий и закрытие сделки по статусу из базы. Каждая сделка — отдельно; сбой повторится. */
export async function reportToCrm(deps: Pick<OrderSyncDeps, 'orders' | 'b24' | 'now'>, getStages: () => Promise<DealStage[]>, eligible?: ReadonlySet<number>, verifiedRows?: Readonly<Record<number, SyncedDealRow[]>>): Promise<number> {
  let reported = 0
  const candidates = eligible ? [...eligible].map(id => deps.orders.byId(id)).filter((row): row is NonNullable<typeof row> => !!row && !!row.deal_id && !!row.onec_order_guid && row.crm_status !== row.status) : deps.orders.crmBehind()
  for (const row of candidates) {
    try {
      const status = row.status as OrderStatusT
      const expected = { companyId: row.company_id, currency: row.currency }
      if (eligible) {
        const currentRows = await deps.b24.dealRowsForSync(row.deal_id!, row.request_id, expected)
        if (currentRows === null) continue
        const rows = verifiedRows?.[row.id]
        if (rows) {
          const amount = await deps.b24.dealAmountForSync(row.deal_id!, row.request_id, expected)
          const target = rows.reduce((sum, line) => sum + Math.round(line.PRICE * line.QUANTITY * 100), 0)
          if (!sameDealRows(rows, currentRows) || amount === null || Math.round(amount * 100) !== target
            || !await deps.b24.dealAutoAmountForSync(row.deal_id!, row.request_id, expected)) continue
        }
      }
      // Стадия — по «Схеме 1» (в прежней воронке — только закрытие), только вперёд и только открытая.
      const all = await getStages()
      const stageId = await deps.b24.dealStage(row.deal_id!)
      const current = all.find(s => s.id === stageId)
      const target = current && targetStage(all, current.categoryId, status)
      // Отмена из 1С — с причиной «Отменен менеджером в 1С» (ТЗ 08.12.2026): в отчётах клиента
      // отказ без причины не учитывается. Сделку, закрытую раньше менеджером, не трогаем.
      let stageMoved = false
      if (target && shouldMove(current, target)) {
        const paymentDue = (status === 'shipped' || status === 'delivered') && row.payment_due
        await deps.b24.moveDeal(row.deal_id!, target.id, {
          cancelledIn1C: status === 'cancelled' && target.semantics === 'failure',
          ...(paymentDue ? { paymentDue, expectedOriginId: row.request_id } : {}),
          ...(eligible ? { expectedOriginId: row.request_id, expectedCompanyId: row.company_id, expectedCurrency: row.currency, expectedStageId: stageId! } : {}),
        })
        stageMoved = true
      }
      if ((status === 'delivered' || status === 'cancelled') && (stageMoved || current?.semantics === 'success' || current?.semantics === 'failure')) {
        deps.orders.copyStageSeen(row.id, (deps.now?.() ?? new Date()).toISOString())
      }
      const number = neutralizeBb(row.onec_number ?? '')
      const receipt = status === 'delivered' && row.onec_lines && (JSON.parse(row.onec_lines) as OnecLine[]).some(l => l.soldByCashReceipt)
      const statusLabel = receipt ? 'Выполнена (чек ККМ)' : (ONEC_STATUS_LABEL[status] ?? status)
      const text = row.crm_status === null
        ? `Заказ в 1С создан: № ${number}. Статус: ${statusLabel}.`
        : `Статус в 1С: ${statusLabel}${row.shipment_date ? `, отгрузка ${row.shipment_date}` : ''}.`
      if (eligible) {
        const marker = `статус ЛК ${createHash('sha256').update(`${row.id}:${row.status}`).digest('hex').slice(0, 20)}`
        if (!await deps.b24.hasDealSyncComment(row.deal_id!, marker)) await deps.b24.commentDealSync(row.deal_id!, row.request_id, expected, `${text} ${marker}`)
      }
      else await deps.b24.comment(row.deal_id!, text)
      deps.orders.crmReported(row.id, status, (deps.now?.() ?? new Date()).toISOString())
      reported++
    }
    catch (e) {
      console.error(`[orders:sync] report order ${row.id}: ${errKind(e)}`)
    }
  }
  return reported
}

/**
 * Дата платежа по остатку → «Дата последнего платежа» сделки (ТЗ 08.12.2026): только сделки из ЛК,
 * только отгруженные и доставленные; поменялась в 1С — перепишем. Робот клиента ставит по ней дело.
 */
export async function reportPaymentDue(deps: Pick<OrderSyncDeps, 'orders' | 'b24'>): Promise<number> {
  let n = 0
  for (const row of deps.orders.paymentDueBehind()) {
    try {
      // Поля нет — повторим, когда администратор его заведёт; сделка не наша или удалена — больше не пишем.
      const res = await deps.b24.setPaymentDue(row.deal_id!, row.payment_due!, row.request_id)
      if (res === 'nofield') continue
      deps.orders.paymentDueReported(row.id, row.payment_due!)
      if (res === 'written') n++
    }
    catch (e) {
      console.error(`[orders:sync] payment date ${row.id}: ${errKind(e)}`)
    }
  }
  return n
}

/**
 * Копии закрытых сделок ЛК роботом клиента — без наших товаров (`clearRobotCopy`; окно копии — от
 * закрытия сделки в портале). Копии нет через час после закрытия заявки в ЛК — больше не ищем.
 * Сделка в портале ещё не закрыта (`open`) — ждём её закрытия до конца суточного окна: это один
 * `crm.item.get` за круг, а копия появится только после закрытия.
 */
export async function clearRobotCopies(deps: Pick<OrderSyncDeps, 'orders' | 'b24'>, now: Date): Promise<number> {
  let n = 0
  for (const row of deps.orders.closedForCopy(now)) {
    try {
      const res = await deps.b24.clearRobotCopy(row.deal_id!)
      if (res === 'cleared') n++
      if (res === 'cleared' || (res === 'none' && now.getTime() - Date.parse(row.updated_at) > COPY_GIVE_UP_MS)) deps.orders.copyDone(row.id)
    }
    catch (e) {
      console.error(`[orders:sync] robot copy ${row.id}: ${errKind(e)}`)
    }
  }
  return n
}

/** День заявки по Минску из `created_at` (ISO): «Дата по данным клиента» в заказе 1С. Не дата — не передаём. */
export function requestDay(createdAt: string): string | undefined {
  const t = Date.parse(createdAt)
  if (Number.isNaN(t)) return undefined
  return new Date(t + MINSK_OFFSET_MIN * 60_000).toISOString().slice(0, 10)
}
