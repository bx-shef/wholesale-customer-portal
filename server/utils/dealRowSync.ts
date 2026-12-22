import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { dealRowsFromOnec, describeDealRowChanges, sameDealRows, type DealRowSummary, type ProductIdentity, type SyncedDealRow } from '../../shared/dealRowsFromOnec'
import { neutralizeBb } from '../../shared/cart'
import { DealRowsMismatchError } from '../services/b24Orders'
import { OnecCashReceiptError, OnecDeletedOrderError } from '../services/onec'

// Проход заметок и основной обмен не обрабатывают одну заявку одновременно.
const busyOrders = new Set<number>()

interface PendingSync {
  marker: string
  text: string
  rows: SyncedDealRow[]
  confirmed?: boolean
}

export interface DealSyncApi {
  prepareDealRowsForSync?(rows: SyncedDealRow[]): Promise<SyncedDealRow[]>
  dealRowsForSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<DealRowSummary[] | null>
  dealAmountForSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<number | null>
  dealAutoAmountForSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<boolean>
  dealRowsWriteSafe(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<boolean | null>
  syncDealRows(dealId: number, requestId: string, rows: SyncedDealRow[], expected: { companyId: number, currency: string }): Promise<'changed' | 'same' | 'skip'>
  hasDealSyncComment(dealId: number, marker: string): Promise<boolean>
  commentDealSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }, text: string): Promise<void>
}

/** Подтверждённая заметка переносится в отдельную очередь до следующей записи товаров. */
function queueConfirmedComment(db: DatabaseSync, orderId: number, pending: PendingSync): void {
  const key = `deal-rows-sync:${orderId}`
  db.exec('BEGIN')
  try {
    db.prepare('INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)')
      .run(`deal-rows-comment:${orderId}:${randomUUID()}`, JSON.stringify(pending), new Date().toISOString())
    db.prepare('DELETE FROM app_state WHERE key = ?').run(key)
    db.exec('COMMIT')
  }
  catch (error) { db.exec('ROLLBACK'); throw error }
}

/** Повторяем подтверждённые заметки отдельно от обмена товарами. */
export async function deliverConfirmedComment(
  db: DatabaseSync, api: DealSyncApi,
  order: { id: number, dealId: number, requestId: string, companyId: number, currency: string },
): Promise<void> {
  const saved = db.prepare('SELECT value FROM app_state WHERE key = ?').get(`deal-rows-sync:${order.id}`) as { value: string } | undefined
  if (saved) {
    const pending = JSON.parse(saved.value) as PendingSync
    if (pending.confirmed) queueConfirmedComment(db, order.id, pending)
    else {
      // Незавершённая новая запись не задерживает ранее подтверждённые заметки.
      try {
        if (api.prepareDealRowsForSync) pending.rows = await api.prepareDealRowsForSync(pending.rows)
        const actual = await api.dealRowsForSync(order.dealId, order.requestId, order)
        const amount = await api.dealAmountForSync(order.dealId, order.requestId, order)
        const automatic = await api.dealAutoAmountForSync(order.dealId, order.requestId, order)
        if (actual !== null && amount !== null && automatic) {
          const target = pending.rows.reduce((sum, row) => sum + Math.round(row.PRICE * row.QUANTITY * 100), 0)
          const matches = sameDealRows(pending.rows, actual) && Math.round(amount * 100) === target
          const again = matches ? await api.dealRowsForSync(order.dealId, order.requestId, order) : null
          const amountAgain = matches ? await api.dealAmountForSync(order.dealId, order.requestId, order) : null
          const confirmed = !!again && amountAgain !== null && sameDealRows(pending.rows, again) && Math.round(amountAgain * 100) === target && await api.dealAutoAmountForSync(order.dealId, order.requestId, order)
          if (confirmed) queueConfirmedComment(db, order.id, { ...pending, confirmed: true })
        }
      }
      catch { console.warn(`[orders:deal-rows] pending write requires review for order ${order.id}`) }
    }
  }
  const cursorKey = `deal-rows-comment-position:${order.id}`
  const cursor = Number((db.prepare('SELECT value FROM app_state WHERE key = ?').get(cursorKey) as { value: string } | undefined)?.value ?? 0)
  const select = db.prepare('SELECT rowid AS position, key, value FROM app_state WHERE key LIKE ? AND rowid > ? ORDER BY rowid LIMIT 50')
  type Note = { position: number, key: string, value: string }
  let notes = select.all(`deal-rows-comment:${order.id}:%`, cursor) as unknown as Note[]
  if (!notes.length && cursor > 0) notes = select.all(`deal-rows-comment:${order.id}:%`, 0) as unknown as Note[]
  for (const note of notes) {
    const pending = JSON.parse(note.value) as PendingSync
    try {
      if (await api.dealRowsForSync(order.dealId, order.requestId, order) === null) return
      if (!await api.hasDealSyncComment(order.dealId, pending.marker)) await api.commentDealSync(order.dealId, order.requestId, order, pending.text)
      db.prepare('DELETE FROM app_state WHERE key = ?').run(note.key)
    }
    catch { console.warn(`[orders:deal-rows] comment pending for order ${order.id}`) }
    db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(cursorKey, String(note.position), new Date().toISOString())
  }
}

/** Доставляем подтверждённые комментарии даже при недоступности обмена с 1С. */
export async function deliverPendingDealCommentsBatch(db: DatabaseSync, api: DealSyncApi): Promise<void> {
  type CommentOrder = { id: number, dealId: number, requestId: string, companyId: number, currency: string }
  const key = 'deal-rows-comment-cursor'
  const cursor = Number((db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? 0)
  const select = db.prepare(`SELECT id, deal_id AS dealId, request_id AS requestId, company_id AS companyId, currency
    FROM order_request o WHERE id > ? AND deal_id IS NOT NULL AND EXISTS (SELECT 1 FROM app_state s
      WHERE s.key LIKE ('deal-rows-comment:' || o.id || ':%') OR s.key = ('deal-rows-sync:' || o.id)) ORDER BY id LIMIT 5`)
  let orders = select.all(cursor) as unknown as CommentOrder[]
  if (!orders.length && cursor > 0) orders = select.all(0) as unknown as CommentOrder[]
  for (const order of orders) {
    if (!busyOrders.has(order.id)) {
      busyOrders.add(order.id)
      try { await deliverConfirmedComment(db, api, order) }
      catch { console.warn(`[orders:deal-rows] comment queue unavailable for order ${order.id}`) }
      finally { busyOrders.delete(order.id) }
    }
    db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, String(order.id), new Date().toISOString())
  }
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
  desired = api.prepareDealRowsForSync ? await api.prepareDealRowsForSync(desired) : desired
  const key = `deal-rows-sync:${order.id}`
  const read = () => db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined
  const save = (pending: PendingSync) => db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(key, JSON.stringify(pending), new Date().toISOString())
  const clear = () => db.prepare('DELETE FROM app_state WHERE key = ?').run(key)
  const confirmReadOnly = async (expectedRows: SyncedDealRow[]) => {
    const target = expectedRows.reduce((sum, row) => sum + Math.round(row.PRICE * row.QUANTITY * 100), 0)
    for (let attempt = 0; attempt < 2; attempt++) {
      const actual = await api.dealRowsForSync(order.dealId, order.requestId, order)
      const amount = await api.dealAmountForSync(order.dealId, order.requestId, order)
      const automatic = await api.dealAutoAmountForSync(order.dealId, order.requestId, order)
      if (!actual || !sameDealRows(expectedRows, actual) || amount === null || Math.round(amount * 100) !== target || !automatic) {
        throw new DealRowsMismatchError('CRM rows or amount not confirmed')
      }
    }
  }
  let current = await api.dealRowsForSync(order.dealId, order.requestId, order)
  if (current === null) return 'skip'
  const old = read()
  if (old) {
    const pending = JSON.parse(old.value) as PendingSync
    if (!pending.confirmed && api.prepareDealRowsForSync) pending.rows = await api.prepareDealRowsForSync(pending.rows)
    if (pending.confirmed) {
      queueConfirmedComment(db, order.id, pending)
    }
    else if (sameDealRows(pending.rows, current)) {
      await confirmReadOnly(pending.rows)
      save({ ...pending, confirmed: true })
      queueConfirmedComment(db, order.id, { ...pending, confirmed: true })
      current = await api.dealRowsForSync(order.dealId, order.requestId, order)
      if (current === null) return 'skip'
    }
    else {
      // Неизвестный результат предыдущей записи нельзя заменять новыми товарами без сверки.
      throw new DealRowsMismatchError('Previous CRM write was not confirmed')
    }
  }
  const amount = await api.dealAmountForSync(order.dealId, order.requestId, order)
  if (amount === null) return 'skip'
  const target = desired.reduce((sum, row) => sum + Math.round(row.PRICE * row.QUANTITY * 100), 0)
  const automatic = await api.dealAutoAmountForSync(order.dealId, order.requestId, order)
  if (sameDealRows(desired, current) && Math.round(amount * 100) === target && automatic) {
    await confirmReadOnly(desired)
    return 'same'
  }
  const marker = `синхронизация ЛК ${randomUUID()}`
  const amountNote = Math.round(amount * 100) === target ? '' : ` Сумма сделки: ${amount.toFixed(2)} → ${(target / 100).toFixed(2)}.`
  const modeNote = automatic ? '' : ' Включён автоматический расчёт суммы.'
  const text = neutralizeBb(`${describeDealRowChanges(current, desired)}${amountNote}${modeNote} ${marker}`)
  save({ marker, text, rows: desired })
  const result = await api.syncDealRows(order.dealId, order.requestId, desired, order)
  if (result === 'skip') { clear(); return 'skip' }
  if (!automatic) await confirmReadOnly(desired)
  save({ marker, text, rows: desired, confirmed: true })
  queueConfirmedComment(db, order.id, { marker, text, rows: desired, confirmed: true })
  return 'changed'
}

function prepareRows(
  lines: NonNullable<import('../../shared/onec/schemas').OrderStatusRowT['lines']>,
  lookup: (guid: string) => ProductIdentity | undefined,
): SyncedDealRow[] {
  return dealRowsFromOnec(lines.map(line => ({
    guid: line.itemGuid, qty: line.qty, price: line.price, total: line.total, cancelled: line.cancelled,
    netTotal: line.netTotal, vatAmount: line.vatAmount, vatRate: line.vatRate,
  })), lookup)
}

/** Не больше пяти прямых проверок за цикл; очередь проходит по всем связанным заявкам. */
export async function syncDealRowsBatch(
  db: DatabaseSync,
  api: DealSyncApi,
  readLines: (guid: string, expected: { orderId: number, dealId: number, clientGuid: string, currency: string, status?: string, documentVersion?: string }) => Promise<import('../../shared/onec/schemas').OrderStatusRowT['lines']>,
  lookup: (guid: string) => import('../../shared/dealRowsFromOnec').ProductIdentity | undefined,
  applyPortalLines?: (order: { id: number, onecGuid: string, clientGuid: string }, lines: NonNullable<import('../../shared/onec/schemas').OrderStatusRowT['lines']>) => void,
): Promise<{ checked: number, changed: number, failed: number, statusEligible: number[], verifiedRows: Record<number, SyncedDealRow[]> }> {
  const historyKey = 'deal-rows-sync-cursor'
  const priorityKey = 'deal-rows-priority-cursor'
  const readCursor = (key: string) => Number((db.prepare('SELECT value FROM app_state WHERE key = ?').get(key) as { value: string } | undefined)?.value ?? 0)
  type Row = { id: number, dealId: number, requestId: string, onecGuid: string, clientGuid: string, companyId: number, currency: string, status: string, crmStatus: string | null, cursorKey: string }
  const columns = `id, deal_id AS dealId, request_id AS requestId, onec_order_guid AS onecGuid, client_guid AS clientGuid, company_id AS companyId, currency, status, crm_status AS crmStatus`
  const prioritySelect = db.prepare(`SELECT ${columns} FROM order_request WHERE id > ? AND deal_id IS NOT NULL AND onec_order_guid IS NOT NULL
    AND (status NOT IN ('delivered', 'cancelled') OR crm_status IS NULL OR crm_status <> status) ORDER BY id LIMIT 4`)
  const historySelect = db.prepare(`SELECT ${columns} FROM order_request WHERE id > ? AND deal_id IS NOT NULL AND onec_order_guid IS NOT NULL ORDER BY id LIMIT 5`)
  const priorityCursor = readCursor(priorityKey)
  let priority = prioritySelect.all(priorityCursor) as unknown as Row[]
  if (!priority.length && priorityCursor > 0) priority = prioritySelect.all(0) as unknown as Row[]
  const historyCursor = readCursor(historyKey)
  let history = historySelect.all(historyCursor) as unknown as Row[]
  if (!history.length && historyCursor > 0) history = historySelect.all(0) as unknown as Row[]
  const selected = new Set(priority.map(row => row.id))
  // Приоритет уже обходит совпавший префикс; фон не должен застревать на последней странице.
  let duplicatePrefix = 0
  while (duplicatePrefix < history.length && selected.has(history[duplicatePrefix]!.id)) duplicatePrefix++
  if (duplicatePrefix) db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`)
    .run(historyKey, String(history[duplicatePrefix - 1]!.id), new Date().toISOString())
  history = history.filter(row => !selected.has(row.id)).slice(0, 5 - priority.length)
  const orders = [...priority.map(row => ({ ...row, cursorKey: priorityKey })), ...history.map(row => ({ ...row, cursorKey: historyKey }))]
  const result: { checked: number, changed: number, failed: number, statusEligible: number[], verifiedRows: Record<number, SyncedDealRow[]> } = { checked: 0, changed: 0, failed: 0, statusEligible: [], verifiedRows: {} }
  for (const order of orders) {
    if (busyOrders.has(order.id)) { result.failed++; result.checked++; continue }
    busyOrders.add(order.id)
    const blockKey = `deal-rows-sync-blocked:${order.id}`
    let blocked = false
    let statusCurrent = false
    let hasPendingWrite = false
    try {
      blocked = !!db.prepare('SELECT key FROM app_state WHERE key = ?').get(blockKey)
    const proofRow = db.prepare('SELECT value FROM app_state WHERE key = ?').get(`deal-rows-status:${order.id}`) as { value: string } | undefined
    const proof = proofRow ? JSON.parse(proofRow.value) as { status: string, version: string } : undefined
    hasPendingWrite = !!db.prepare('SELECT key FROM app_state WHERE key = ?').get(`deal-rows-sync:${order.id}`)
    const statusPending = db.prepare('SELECT key FROM app_state WHERE key IN (?, ?, ?)').get(`terminal-order-pending:${order.id}`, `terminal-order-orphan:${order.id}`, `deal-rows-sync:${order.id}`)
    statusCurrent = !statusPending && (order.crmStatus === order.status || (!!proof?.version && proof.status === order.status))
    const documentVersion = order.crmStatus !== order.status && proof?.status === order.status ? proof.version : undefined
      let verifiedFresh: NonNullable<import('../../shared/onec/schemas').OrderStatusRowT['lines']> | undefined
      if (blocked) {
        // До снятия карантина только читаем 1С и CRM: они обязаны уже совпасть.
        const fresh = await readLines(order.onecGuid, { orderId: order.id, dealId: order.dealId, clientGuid: order.clientGuid, currency: order.currency, status: order.status, ...(documentVersion ? { documentVersion } : {}) })
        if (!fresh?.length) throw new DealRowsMismatchError('Synchronization requires review')
        const rawExpected = prepareRows(fresh, lookup)
        const expected = api.prepareDealRowsForSync ? await api.prepareDealRowsForSync(rawExpected) : rawExpected
        const actual = await api.dealRowsForSync(order.dealId, order.requestId, order)
        const amount = await api.dealAmountForSync(order.dealId, order.requestId, order)
        const automatic = await api.dealAutoAmountForSync(order.dealId, order.requestId, order)
        const target = expected.reduce((sum, row) => sum + Math.round(row.PRICE * row.QUANTITY * 100), 0)
        if (!automatic || !actual || amount === null || !sameDealRows(expected, actual) || Math.round(amount * 100) !== target) {
          throw new DealRowsMismatchError('Synchronization requires review')
        }
        // Повторное чтение не позволяет соединить строки и сумму разных состояний CRM.
        const actualAgain = await api.dealRowsForSync(order.dealId, order.requestId, order)
        const amountAgain = await api.dealAmountForSync(order.dealId, order.requestId, order)
        if (!actualAgain || amountAgain === null || !sameDealRows(expected, actualAgain) || Math.round(amountAgain * 100) !== target
          || !await api.dealAutoAmountForSync(order.dealId, order.requestId, order)) throw new DealRowsMismatchError('Synchronization requires review')
        verifiedFresh = fresh
        db.prepare('DELETE FROM app_state WHERE key = ?').run(blockKey)
        blocked = false
      }
      const fresh = verifiedFresh ?? await readLines(order.onecGuid, { orderId: order.id, dealId: order.dealId, clientGuid: order.clientGuid, currency: order.currency, status: order.status, ...(documentVersion ? { documentVersion } : {}) })
      if (!fresh?.length) throw new Error('Fresh order lines unavailable')
      const rawRows = prepareRows(fresh, lookup)
      const rows = api.prepareDealRowsForSync ? await api.prepareDealRowsForSync(rawRows) : rawRows
      const outcome = await reconcileDeal(db, api, order, rows)
      if (outcome !== 'skip') applyPortalLines?.(order, fresh)
      if (outcome === 'changed') result.changed++
      if (outcome === 'skip') { result.failed++; console.warn(`[orders:deal-rows] order ${order.id}: deal identity not confirmed`) }
      if (outcome !== 'skip' && statusCurrent && (order.status !== 'cancelled' || fresh.every(line => line.cancelled))) {
        result.statusEligible.push(order.id)
        result.verifiedRows[order.id] = rows
      }
    }
    catch (error) {
      if (blocked) result.failed++
      else if (error instanceof OnecDeletedOrderError) {
        try {
          if (statusCurrent && order.status === 'cancelled' && await api.dealRowsForSync(order.dealId, order.requestId, order) !== null) result.statusEligible.push(order.id)
          else result.failed++
        }
        catch { result.failed++ }
      }
      else if (error instanceof OnecCashReceiptError) {
        // Кассовые товары не перезаписываем; строки для ЛК проверены прямым чтением.
        try {
          if (!hasPendingWrite && await api.dealRowsForSync(order.dealId, order.requestId, order) !== null) {
            applyPortalLines?.(order, error.lines)
            if (statusCurrent && order.status === 'delivered') result.statusEligible.push(order.id)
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
    finally { busyOrders.delete(order.id) }
    result.checked++
    db.prepare(`INSERT INTO app_state (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`).run(order.cursorKey, String(order.id), new Date().toISOString())
  }
  return result
}
