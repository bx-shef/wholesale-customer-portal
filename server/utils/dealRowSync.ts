import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { describeDealRowChanges, sameDealRows, type DealRowSummary, type SyncedDealRow } from '../../shared/dealRowsFromOnec'
import { neutralizeBb } from '../../shared/cart'
import { DealRowsMismatchError } from '../services/b24Orders'
import { OnecCashReceiptError, OnecDeletedOrderError } from '../services/onec'

interface PendingSync {
  marker: string
  text: string
  rows: SyncedDealRow[]
  confirmed?: boolean
}

export interface DealSyncApi {
  dealRowsForSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<DealRowSummary[] | null>
  dealAmountForSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<number | null>
  syncDealRows(dealId: number, requestId: string, rows: SyncedDealRow[], expected: { companyId: number, currency: string }): Promise<'changed' | 'same' | 'skip'>
  hasDealSyncComment(dealId: number, marker: string): Promise<boolean>
  commentDealSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }, text: string): Promise<void>
}

/** Доставляем уже подтверждённый комментарий независимо от доступности 1С. */
export async function deliverConfirmedComment(
  db: DatabaseSync, api: DealSyncApi,
  order: { id: number, dealId: number, requestId: string, companyId: number, currency: string },
): Promise<void> {
  const key = `deal-rows-sync:${order.id}`
  const saved = db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined
  if (!saved) return
  const pending = JSON.parse(saved.value) as PendingSync
  if (!pending.confirmed) return
  if (await api.dealRowsForSync(order.dealId, order.requestId, order) === null) return
  if (!await api.hasDealSyncComment(order.dealId, pending.marker)) await api.commentDealSync(order.dealId, order.requestId, order, pending.text)
  db.prepare('DELETE FROM app_state WHERE key = ?').run(key)
}

/**
 * Отдельная устойчивая запись до обращения к CRM.
 * При потере ответа ищем уникальный маркер в ленте, а товары перечитываем.
 */
export async function reconcileDeal(
  db: DatabaseSync,
  api: DealSyncApi,
  order: { id: number, dealId: number, requestId: string, companyId: number, currency: string },
  desired: SyncedDealRow[],
): Promise<'same' | 'changed' | 'skip'> {
  const key = `deal-rows-sync:${order.id}`
  const read = () => db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined
  const save = (pending: PendingSync) => db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, JSON.stringify(pending), new Date().toISOString())
  const clear = () => db.prepare('DELETE FROM app_state WHERE key = ?').run(key)
  let current = await api.dealRowsForSync(order.dealId, order.requestId, order)
  if (current === null) return 'skip'
  const old = read()
  if (old) {
    const pending = JSON.parse(old.value) as PendingSync
    if (sameDealRows(pending.rows, current) && sameDealRows(pending.rows, desired)) {
      if (await api.syncDealRows(order.dealId, order.requestId, pending.rows, order) === 'skip') return 'skip'
      if (!await api.hasDealSyncComment(order.dealId, pending.marker)) await api.commentDealSync(order.dealId, order.requestId, order, pending.text)
      clear()
      current = await api.dealRowsForSync(order.dealId, order.requestId, order)
      if (current === null) return 'skip'
    }
    else {
      // CRM могла принять запись до потери ответа, а затем измениться. Не теряем событие.
      const message = pending.confirmed ? pending.text : neutralizeBb(`Попытка синхронизации товаров с 1С: результат прежней записи не подтверждён; текущий состав будет сверен заново. ${pending.marker}`)
      if (!await api.hasDealSyncComment(order.dealId, pending.marker)) await api.commentDealSync(order.dealId, order.requestId, order, message)
      clear()
    }
  }
  const amount = await api.dealAmountForSync(order.dealId, order.requestId, order)
  if (amount === null) return 'skip'
  const target = desired.reduce((sum, row) => sum + Math.round(row.PRICE * row.QUANTITY * 100), 0)
  if (sameDealRows(desired, current) && Math.round(amount * 100) === target) {
    return await api.syncDealRows(order.dealId, order.requestId, desired, order)
  }
  const marker = `синхронизация ЛК ${randomUUID()}`
  const amountNote = Math.round(amount * 100) === target ? '' : ` Сумма сделки: ${amount.toFixed(2)} → ${(target / 100).toFixed(2)}.`
  const text = neutralizeBb(`${describeDealRowChanges(current, desired)}${amountNote} ${marker}`)
  save({ marker, text, rows: desired })
  const result = await api.syncDealRows(order.dealId, order.requestId, desired, order)
  if (result === 'skip') { clear(); return 'skip' }
  save({ marker, text, rows: desired, confirmed: true })
  if (!await api.hasDealSyncComment(order.dealId, marker)) await api.commentDealSync(order.dealId, order.requestId, order, text)
  clear()
  return 'changed'
}

/** Не больше пяти прямых проверок за цикл; очередь проходит по всем связанным заявкам. */
export async function syncDealRowsBatch(
  db: DatabaseSync,
  api: DealSyncApi,
  readLines: (guid: string, expected: { orderId: number, dealId: number, clientGuid: string, currency: string }) => Promise<import('../../shared/onec/schemas').OrderStatusRowT['lines']>,
  lookup: (guid: string) => import('../../shared/dealRowsFromOnec').ProductIdentity | undefined,
  applyPortalLines?: (guid: string, lines: NonNullable<import('../../shared/onec/schemas').OrderStatusRowT['lines']>) => void,
): Promise<{ checked: number, changed: number, failed: number, statusEligible: number[] }> {
  const key = 'deal-rows-sync-cursor'
  const cursor = Number((db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? 0)
  const select = db.prepare(`SELECT id, deal_id AS dealId, request_id AS requestId, onec_order_guid AS onecGuid, client_guid AS clientGuid, company_id AS companyId, currency, status
    FROM order_request WHERE id > ? AND deal_id IS NOT NULL AND onec_order_guid IS NOT NULL ORDER BY id LIMIT 5`)
  type Row = { id: number, dealId: number, requestId: string, onecGuid: string, clientGuid: string, companyId: number, currency: string, status: string }
  let orders = select.all(cursor) as unknown as Row[]
  if (!orders.length && cursor > 0) orders = select.all(0) as unknown as Row[]
  const result: { checked: number, changed: number, failed: number, statusEligible: number[] } = { checked: 0, changed: 0, failed: 0, statusEligible: [] }
  for (const order of orders) {
    try {
      const blockKey = `deal-rows-sync-blocked:${order.id}`
      if (db.prepare('SELECT key FROM app_state WHERE key = ?').get(blockKey)) {
        // Карантин снимаем только после подтверждения именно незавершённой записи в CRM.
        const saved = db.prepare('SELECT value FROM app_state WHERE key = ?').get(`deal-rows-sync:${order.id}`) as { value: string } | undefined
        if (!saved) throw new DealRowsMismatchError('Synchronization requires review')
        const pending = JSON.parse(saved.value) as PendingSync
        const actual = await api.dealRowsForSync(order.dealId, order.requestId, order)
        const amount = await api.dealAmountForSync(order.dealId, order.requestId, order)
        const target = pending.rows.reduce((sum, row) => sum + Math.round(row.PRICE * row.QUANTITY * 100), 0)
        if (!actual || amount === null || !sameDealRows(pending.rows, actual) || Math.round(amount * 100) !== target) {
          throw new DealRowsMismatchError('Synchronization requires review')
        }
        db.prepare('DELETE FROM app_state WHERE key = ?').run(blockKey)
      }
      await deliverConfirmedComment(db, api, order)
      const fresh = await readLines(order.onecGuid, { orderId: order.id, dealId: order.dealId, clientGuid: order.clientGuid, currency: order.currency })
      if (!fresh?.length) throw new Error('Fresh order lines unavailable')
      const { dealRowsFromOnec } = await import('../../shared/dealRowsFromOnec')
      const rows = dealRowsFromOnec(fresh.map(line => ({
        guid: line.itemGuid, qty: line.qty, price: line.price, total: line.total, cancelled: line.cancelled,
        netTotal: line.netTotal, vatAmount: line.vatAmount, vatRate: line.vatRate,
      })), lookup)
      applyPortalLines?.(order.onecGuid, fresh)
      const outcome = await reconcileDeal(db, api, order, rows)
      if (outcome === 'changed') result.changed++
      if (outcome !== 'skip' && (order.status !== 'cancelled' || fresh.every(line => line.cancelled))) result.statusEligible.push(order.id)
    }
    catch (error) {
      if (error instanceof OnecDeletedOrderError) {
        try {
          if (order.status === 'cancelled' && await api.dealRowsForSync(order.dealId, order.requestId, order) !== null) result.statusEligible.push(order.id)
          else result.failed++
        }
        catch { result.failed++ }
      }
      else if (error instanceof OnecCashReceiptError) {
        // Кассовые товары не перезаписываем; строки для ЛК проверены прямым чтением.
        try {
          if (await api.dealRowsForSync(order.dealId, order.requestId, order) !== null) {
            applyPortalLines?.(order.onecGuid, error.lines)
            if (order.status === 'delivered') result.statusEligible.push(order.id)
          }
          else result.failed++
        }
        catch { result.failed++ }
      }
      else result.failed++
      if (error instanceof DealRowsMismatchError) {
        db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
          ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
          .run(`deal-rows-sync-blocked:${order.id}`, 'CRM did not confirm rows or amount', new Date().toISOString())
      }
      console.error(`[orders:deal-rows] order ${order.id}: ${error instanceof Error ? error.name : 'error'}`)
    }
    result.checked++
    db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, String(order.id), new Date().toISOString())
  }
  return result
}
