import { nextDelivery } from '../../../shared/delivery'
import { cityInText } from '../../utils/orders'
import { ordersPage } from '../../../shared/orderList'
import { hasLineChanges, hasLineTotalChanges, mergeOrderLines } from '../../../shared/orderLines'

// «Мои заявки» — только компании из сессии, новые сверху, по вкладкам и страницам (#153). Рейс — из заданий на перевозку 1С.
export default defineEventHandler(async (event) => {
  const ctx = await orderContext(event)
  const delivery = useDelivery()
  const { rows, ...pageInfo } = ordersPage(ctx.session, getQuery(event), useOrderStore())
  // «Точно приедет» (решение клиента 2026-10-27): доставка подтверждена в 1С по четырём статусам —
  // клиенту ближайший день по графику его города. График недоступен — подсветки нет, заявки показываем.
  let schedules: Awaited<ReturnType<typeof cachedSchedules>> | null = null
  if (rows.some(r => r.deliveryConfirmed)) schedules = await cachedSchedules().catch(() => null)
  const now = new Date()
  const items = rows.map(({ tripGuid, deliveryConfirmed, onecLines, onecTotal, ...o }) => {
    // Состав из 1С после правок менеджера (2797): строки заявки с отметками и добавленные; названия
    // добавленных — из каталога. 1С ещё не прислала — показываем заявку как есть.
    const lines = onecLines ? mergeOrderLines(o.items, onecLines, (g) => { const it = ctx.store.item(g); return it ? { name: it.name, sku: it.sku, unit: it.unit } : undefined }) : null
    const totalChanged = onecTotal !== null && Math.round(onecTotal * 100) !== Math.round(o.total * 100)
    const changed = !!lines && (hasLineChanges(lines) || hasLineTotalChanges(o.items, lines) || totalChanged)
    const showReserve = o.status === 'new' && lines?.some(l => l.reservedQty !== undefined)
    const trip = tripGuid ? delivery.trip(tripGuid) : null
    // Заказ уже собран и в закрытом рейсе — отсечка приёма заявок не важна: ближайший день графика, включая сегодня.
    const days = schedules?.map(s => ({ ...s, cutoffDaysBefore: 0, cutoffMinutes: 1439 }))
    const slot = deliveryConfirmed && days ? nextDelivery(days, [cityInText(days, o.address)], now) : null
    // Клиенту — дата и статус рейса, без машины и номера задания: это внутреннее у поставщика.
    return { ...o, soldByCashReceipt: o.status === 'delivered' && !!onecLines?.some(l => l.soldByCashReceipt), total: changed && onecTotal !== null ? onecTotal : o.total, lines: changed || showReserve ? lines : null, trip: trip ? { plannedStart: trip.plannedStart, status: trip.status } : null, confirmedDate: slot?.date ?? null }
  })
  return { items, ...pageInfo }
})
