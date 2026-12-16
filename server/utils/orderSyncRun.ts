// Запуск синхронизации заявок: один на процесс (расписание и ручной вызов не идут вдвоём).
import type { OrderRequestT, OrderStatusRowT } from '../../shared/onec/schemas'
import { applyOnecLines, applyOnecStatuses, reportPaymentDue, reportToCrm, syncOrders } from './orderSync'
import { runFlow, sqliteSyncStore } from './onecSync'
import { syncDealRowsBatch } from './dealRowSync'

let running: Promise<unknown> | undefined

export function runOrderSync() {
  running ??= (async () => {
    // OData без ONEC_ODATA_ORDERS: в 1С не пишем и статусы не читаем, CRM-часть работает.
    const onecOrders = !onecUnsupportedFlows().includes('orders')
    const deps = {
      onecOrders,
      orders: useOrderStore(),
      clients: useClientStore(),
      b24: useB24Orders(),
      createOnecOrder: (o: OrderRequestT) => useOnec().createOrder(o),
      schedules: () => cachedSchedules(),
      companyTitle: async (id: number) => (await useAccessDirectory().getCompany(id))?.title ?? null,
    }
    const summary = await syncOrders(deps, { deferPaymentDue: onecOrders, deferCrmStatus: onecOrders })
    if (!onecOrders) return { ...summary, statuses: 0, statusRun: 'skipped' as const }
    // Статусы 1С → база (курсор зависит только от записи в базу), затем сразу — в сделки.
    let applied = 0
    const onec = useOnec()
    const run = await runFlow<OrderStatusRowT>({
      name: 'orders',
      key: r => r.orderGuid.toLowerCase(),
      load: p => onec.orderStatus(p),
      consume: async (rows) => {
        applied = applyOnecStatuses(rows, deps, { suppressLineNote: !!onec.completeOrderLines })
      },
    }, sqliteSyncStore(useDb()))
    if (run.status === 'failed') console.error(`[sync:orders] statuses: ${run.error}`)
    if (run.status === 'done') {
      // После отказа 1С ранее сохранённая дата может быть устаревшей.
      if (onec.completeOrderLines) {
        await syncDealRowsBatch(useDb(), deps.b24, (guid, expected) => onec.completeOrderLines!(guid, expected), (guid) => {
          const item = useCatalog().item(guid)
          return item ? { name: item.name, sku: item.sku, unit: item.unit } : undefined
        }, (guid, lines) => {
          const order = deps.orders.findForStatus(guid)
          if (!order) return
          // Резерв приходит отдельным обменом; сохраняем его только у неизменившейся строки.
          const previous = order.onec_lines ? JSON.parse(order.onec_lines) as import('../../shared/orderLines').OnecLine[] : []
          const withReserve = lines.map((line) => {
            const match = previous.find(old => old.guid === line.itemGuid.toLowerCase() && old.lineNumber === line.lineNumber && old.qty === line.qty)
            return match?.reservedQty === undefined ? line : { ...line, reservedQty: match.reservedQty }
          })
          applyOnecLines(order, withReserve, deps.orders, { suppressNote: true })
        })
      }
      summary.reported += await reportToCrm(deps, () => deps.b24.stages())
      summary.reported += await reportPaymentDue(deps)
    }
    return { ...summary, statuses: applied, statusRun: run.status }
  })().finally(() => {
    running = undefined
  })
  return running
}
