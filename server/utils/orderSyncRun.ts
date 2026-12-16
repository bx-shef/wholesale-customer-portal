// Запуск синхронизации заявок: один на процесс (расписание и ручной вызов не идут вдвоём).
import type { OrderRequestT, OrderStatusRowT } from '../../shared/onec/schemas'
import { applyOnecLines, applyOnecStatuses, reportPaymentDue, reportToCrm, syncOrders } from './orderSync'
import { runFlow, sqliteSyncStore } from './onecSync'
import { deliverPendingDealCommentsBatch, syncDealRowsBatch } from './dealRowSync'

let running: Promise<unknown> | undefined
let commentWorker: Promise<void> | undefined

function wakeCommentWorker(db: ReturnType<typeof useDb>, api: ReturnType<typeof useB24Orders>) {
  if (commentWorker) return
  commentWorker = deliverPendingDealCommentsBatch(db, api)
    .catch(() => { console.error('[sync:orders] comment queue unavailable') })
    .finally(() => { commentWorker = undefined })
}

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
    try {
    const summary = await syncOrders(deps, { deferPaymentDue: onecOrders, deferCrmStatus: onecOrders })
    if (!onecOrders) return { ...summary, statuses: 0, statusRun: 'skipped' as const }
    // Статусы 1С → база (курсор зависит только от записи в базу), затем сразу — в сделки.
    let applied = 0
    const state = useDb()
    const onec = useOnec()
    const run = await runFlow<OrderStatusRowT>({
      name: 'orders',
      key: r => r.orderGuid.toLowerCase(),
      load: p => onec.orderStatus(p),
      consume: async (rows) => {
        for (const row of onec.completeOrderLines ? rows : []) {
          const order = deps.orders.findForStatus(row.orderGuid)
          if (!order || row.statusUncertain || !row.clientGuid || row.clientGuid.toLowerCase() !== order.client_guid.toLowerCase()
            || ![String(order.id), String(order.deal_id)].includes(row.externalId)) continue
          if (row.documentVersion) state.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
            .run(`deal-rows-status:${order.id}`, JSON.stringify({ status: row.status, version: row.documentVersion }), new Date().toISOString())
          if (!row.reserveReadComplete || !row.lines) continue
          const snapshot = row.lines.filter(line => line.reservedQty !== undefined).map(line => ({
            itemGuid: line.itemGuid, lineNumber: line.lineNumber, qty: line.qty, reservedQty: line.reservedQty,
          }))
          state.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
            .run(`deal-rows-reserve:${order.id}`, JSON.stringify(snapshot), new Date().toISOString())
        }
        applied = applyOnecStatuses(rows, deps, { suppressLineNote: !!onec.completeOrderLines, skipLineStorage: !!onec.completeOrderLines, requireOwnership: !!onec.completeOrderLines })
      },
    }, sqliteSyncStore(useDb()))
    let dealSync: { checked: number, changed: number, failed: number } | undefined
    if (run.status === 'failed') console.error(`[sync:orders] statuses: ${run.error}`)
    if (run.status === 'done') {
      // После отказа 1С ранее сохранённая дата может быть устаревшей.
      let eligible: ReadonlySet<number> | undefined
      let verifiedRows: Record<number, import('../../shared/dealRowsFromOnec').SyncedDealRow[]> | undefined
      if (onec.completeOrderLines) {
        const dealResult = await syncDealRowsBatch(useDb(), deps.b24, (guid, expected) => onec.completeOrderLines!(guid, expected), (guid) => {
          const item = useCatalog().item(guid)
          return item ? { name: item.name, sku: item.sku, unit: item.unit } : undefined
        }, (expected, lines) => {
          const order = deps.orders.byId(expected.id)
          if (!order || order.onec_order_guid !== expected.onecGuid || order.client_guid !== expected.clientGuid) throw new Error('Portal order identity changed before update')
          // Резерв приходит отдельным обменом; сохраняем его только у неизменившейся строки.
          const previous = order.onec_lines ? JSON.parse(order.onec_lines) as import('../../shared/orderLines').OnecLine[] : []
          const saved = state.prepare('SELECT value FROM app_state WHERE key = ?').get(`deal-rows-reserve:${order.id}`) as { value: string } | undefined
          const reserves = saved ? JSON.parse(saved.value) as Array<{ itemGuid: string, lineNumber?: string, qty: number, reservedQty: number }> : []
          const withReserve = lines.map((line) => {
            const fresh = reserves.find(old => old.itemGuid.toLowerCase() === line.itemGuid.toLowerCase() && old.lineNumber === line.lineNumber && old.qty === line.qty)
            const previousMatch = previous.find(old => old.guid === line.itemGuid.toLowerCase() && old.lineNumber === line.lineNumber && old.qty === line.qty)
            const reservedQty = saved ? fresh?.reservedQty : previousMatch?.reservedQty
            return reservedQty === undefined ? line : { ...line, reservedQty }
          })
          applyOnecLines(order, withReserve, deps.orders, { suppressNote: true })
        })
        dealSync = { checked: dealResult.checked, changed: dealResult.changed, failed: dealResult.failed }
        if (dealResult.failed) console.error(`[sync:orders] deal rows: ${dealResult.failed} failed of ${dealResult.checked}`)
        eligible = new Set(dealResult.statusEligible)
        verifiedRows = dealResult.verifiedRows
      }
      summary.reported += await reportToCrm(deps, () => deps.b24.stages(), eligible, verifiedRows)
      summary.reported += await reportPaymentDue(deps)
    }
    return { ...summary, statuses: applied, statusRun: run.status, ...(dealSync ? { dealSync } : {}) }
    }
    finally { wakeCommentWorker(useDb(), deps.b24) }
  })().finally(() => {
    running = undefined
  })
  return running
}
