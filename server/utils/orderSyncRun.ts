// Запуск синхронизации заявок: один на процесс (расписание и ручной вызов не идут вдвоём).
import type { OrderRequestT, OrderStatusRowT } from '../../shared/onec/schemas'
import { applyOnecLines, applyOnecStatuses, reportPaymentDue, reportToCrm, syncOrders } from './orderSync'
import { runFlow, sqliteSyncStore } from './onecSync'
import { deliverPendingDealCommentsBatch, syncDealRowsBatch } from './dealRowSync'
import { OnecCashReceiptError, OnecDeletedOrderError } from '../services/onec'

/** До фиксации необратимого статуса подтверждаем ту же версию и состояние документа 1С. */
export async function validateTerminalSnapshot(
  row: OrderStatusRowT,
  order: { id: number, deal_id: number | null, client_guid: string, currency: string },
  read: NonNullable<ReturnType<typeof useOnec>['completeOrderLines']>,
): Promise<void> {
  if (row.status !== 'cancelled' && row.status !== 'delivered') return
  if (!row.documentVersion || !order.deal_id) throw new Error('Terminal order status has no document version or deal')
  try {
    const lines = await read(row.orderGuid, { orderId: order.id, dealId: order.deal_id, clientGuid: order.client_guid, currency: order.currency, status: row.status, documentVersion: row.documentVersion })
    if (row.status === 'cancelled' && (!lines.length || !lines.every(line => line.cancelled))) throw new Error('Terminal cancellation not confirmed by order lines')
  }
  catch (error) {
    if (error instanceof OnecDeletedOrderError && row.status === 'cancelled') return
    if (error instanceof OnecCashReceiptError && row.status === 'delivered') return
    throw error
  }
}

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
        if (!onec.completeOrderLines) {
          applied = applyOnecStatuses(rows, deps)
          return
        }
        // Отклонённые терминальные статусы переживают курсор и повторяются отдельно.
        const pending = [
          ...state.prepare("SELECT key, value FROM app_state WHERE key LIKE 'terminal-order-pending:%' ORDER BY updated_at, key LIMIT 4").all(),
          ...state.prepare("SELECT key, value FROM app_state WHERE key LIKE 'terminal-order-orphan:%' ORDER BY updated_at, key LIMIT 1").all(),
        ] as Array<{ key: string, value: string }>
        const byGuid = new Map<string, OrderStatusRowT>()
        for (const row of rows) byGuid.set(row.orderGuid.toLowerCase(), row)
        for (const saved of pending) {
          const old = JSON.parse(saved.value) as OrderStatusRowT
          if (byGuid.has(old.orderGuid.toLowerCase())) continue
          // Устаревшую версию не применяем: документ мог измениться вне окна общего чтения.
          try {
            const fresh = await onec.refreshOrderStatus?.(old.orderGuid)
            if (fresh) byGuid.set(fresh.orderGuid.toLowerCase(), fresh)
          }
          catch { console.error('[sync:orders] pending order refresh unavailable') }
          finally { state.prepare('UPDATE app_state SET updated_at = ? WHERE key = ?').run(new Date().toISOString(), saved.key) }
        }
        for (const row of byGuid.values()) {
          const order = deps.orders.findForStatus(row.orderGuid)
          if (!order || !row.clientGuid || row.clientGuid.toLowerCase() !== order.client_guid.toLowerCase()
            || ![String(order.id), String(order.deal_id)].includes(row.externalId)) {
            // Не удаляем свидетельство: переносим устаревшую связь из активной очереди на проверку.
            const saved = pending.find(item => (JSON.parse(item.value) as OrderStatusRowT).orderGuid.toLowerCase() === row.orderGuid.toLowerCase())
            if (saved) {
              state.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
                .run(saved.key.replace('terminal-order-pending:', 'terminal-order-orphan:'), saved.value, new Date().toISOString())
              if (saved.key.startsWith('terminal-order-pending:')) state.prepare('DELETE FROM app_state WHERE key = ?').run(saved.key)
            }
            continue
          }
          const pendingKey = `terminal-order-pending:${order.id}`
          try {
            if (row.statusUncertain) throw new Error('Order status is uncertain')
            // Проверяем непосредственно перед сохранением этого заказа, не всей партии.
            if (row.status !== order.status) await validateTerminalSnapshot(row, order, (guid, expected) => onec.completeOrderLines!(guid, expected))
            if (row.documentVersion) state.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
              .run(`deal-rows-status:${order.id}`, JSON.stringify({ status: row.status, version: row.documentVersion }), new Date().toISOString())
            if (row.reserveReadComplete && row.lines) {
              const snapshot = row.lines.filter(line => line.reservedQty !== undefined).map(line => ({
                itemGuid: line.itemGuid, lineNumber: line.lineNumber, qty: line.qty, reservedQty: line.reservedQty,
              }))
              state.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
                ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
                .run(`deal-rows-reserve:${order.id}`, JSON.stringify(snapshot), new Date().toISOString())
            }
            applied += applyOnecStatuses([row], deps, { suppressLineNote: true, skipLineStorage: true, requireOwnership: true })
            state.prepare('DELETE FROM app_state WHERE key IN (?, ?)').run(pendingKey, `terminal-order-orphan:${order.id}`)
          }
          catch (error) {
            state.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
              ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
              .run(pendingKey, JSON.stringify(row), new Date().toISOString())
            console.error(`[sync:orders] terminal order ${order.id}: ${error instanceof Error ? error.name : 'error'}`)
          }
        }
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
      summary.reported += await reportPaymentDue(deps, eligible)
    }
    const terminalPending = onec.completeOrderLines ? Number((state.prepare("SELECT COUNT(*) AS n FROM app_state WHERE key LIKE 'terminal-order-pending:%'").get() as { n: number }).n) : 0
    const terminalOrphan = onec.completeOrderLines ? Number((state.prepare("SELECT COUNT(*) AS n FROM app_state WHERE key LIKE 'terminal-order-orphan:%'").get() as { n: number }).n) : 0
    return { ...summary, statuses: applied, statusRun: run.status, ...(onec.completeOrderLines ? { terminalPending, terminalOrphan } : {}), ...(dealSync ? { dealSync } : {}) }
    }
    finally { wakeCommentWorker(useDb(), deps.b24) }
  })().finally(() => {
    running = undefined
  })
  return running
}
