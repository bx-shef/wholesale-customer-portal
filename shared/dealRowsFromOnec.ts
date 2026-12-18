import type { OnecLine } from './orderLines'

export interface ProductIdentity {
  name: string
  sku: string
  unit: string
}

export interface SyncedDealRow {
  PRODUCT_ID: number
  PRODUCT_NAME: string
  PRICE: number
  PRICE_EXCLUSIVE: number
  PRICE_NETTO: number
  QUANTITY: number
  MEASURE_NAME: string
  MEASURE_CODE?: number
  TAX_RATE: number
  TAX_INCLUDED: 'N'
  SORT: number
}

/** Товарные строки 1С для сделки. Неизвестные товары и налоги останавливают всю замену. */
export function dealRowsFromOnec(
  lines: OnecLine[],
  lookup: (guid: string) => ProductIdentity | undefined,
): SyncedDealRow[] {
  if (!lines.length) throw new Error('Пустой состав не подтверждён')
  if (lines.some(line => !Number.isFinite(line.qty) || line.qty < 0 || !line.guid)) {
    throw new Error('Некорректный товар или количество в 1С')
  }
  const active = lines.filter(line => !line.cancelled && line.qty > 0)
  if (!active.length) {
    if (lines.every(line => line.cancelled)) return []
    throw new Error('Нет подтверждённых активных позиций для записи')
  }
  return active.map((line, index) => {
    const item = lookup(line.guid)
    if (!item?.name) throw new Error('Не найдено название товара из 1С')
    if (line.netTotal === undefined || line.vatAmount === undefined || line.vatRate === undefined) {
      throw new Error('Нет подтверждённых суммы или НДС строки 1С')
    }
    if (![line.qty, line.total, line.netTotal, line.vatAmount, line.vatRate].every(Number.isFinite)
      || line.total < 0 || line.netTotal < 0 || line.vatAmount < 0 || line.vatRate < 0 || line.vatRate > 100
      || Math.abs(Math.round((line.netTotal + line.vatAmount) * 100) - Math.round(line.total * 100)) > 0) {
      throw new Error('Некорректная сумма строки 1С')
    }
    return {
      PRODUCT_ID: 0,
      PRODUCT_NAME: item.sku ? `${item.name} (${item.sku})` : item.name,
      PRICE: line.total / line.qty,
      PRICE_EXCLUSIVE: line.netTotal / line.qty,
      PRICE_NETTO: line.netTotal / line.qty,
      QUANTITY: line.qty,
      MEASURE_NAME: item.unit,
      TAX_RATE: line.vatRate,
      TAX_INCLUDED: 'N',
      SORT: (index + 1) * 10,
    }
  })
}

/** Проверка ответа CRM по позициям и округлённым суммам, прежде чем подтверждать обмен. */
export function sameDealRows(expected: SyncedDealRow[], actual: Array<{
  PRODUCT_NAME?: string
  PRODUCT_ID?: number | string
  MEASURE_NAME?: string
  MEASURE_CODE?: number | string
  QUANTITY?: number | string
  PRICE?: number | string
  TAX_RATE?: number | string | null
  PRICE_NETTO?: number | string | null
  PRICE_EXCLUSIVE?: number | string | null
  TAX_INCLUDED?: string
}>): boolean {
  if (!Array.isArray(actual) || expected.length !== actual.length) return false
  return expected.every((row, index) => {
    const got = actual[index]
    if (!got || got.PRODUCT_NAME !== row.PRODUCT_NAME || got.MEASURE_NAME !== row.MEASURE_NAME || (row.MEASURE_CODE !== undefined && Number(got.MEASURE_CODE) !== row.MEASURE_CODE)) return false
    const numeric = [got.PRODUCT_ID, got.QUANTITY, got.PRICE, got.TAX_RATE, got.PRICE_NETTO, got.PRICE_EXCLUSIVE]
    if (numeric.some(value => (typeof value !== 'number' && typeof value !== 'string') || (typeof value === 'string' && value.trim() === '') || !Number.isFinite(Number(value)))) return false
    if (Number(got.PRODUCT_ID) !== row.PRODUCT_ID) return false
    const qty = Number(got.QUANTITY)
    const price = Number(got.PRICE)
    const net = got.PRICE_NETTO === null || got.PRICE_NETTO === undefined ? Number.NaN : Number(got.PRICE_NETTO)
    const exclusive = got.PRICE_EXCLUSIVE === null || got.PRICE_EXCLUSIVE === undefined ? Number.NaN : Number(got.PRICE_EXCLUSIVE)
    const rate = got.TAX_RATE === null || got.TAX_RATE === undefined ? Number.NaN : Number(got.TAX_RATE)
    return Number.isFinite(qty) && Number.isFinite(price) && Number.isFinite(rate) && Number.isFinite(net) && Number.isFinite(exclusive) && got.TAX_INCLUDED === row.TAX_INCLUDED
      && Math.abs(qty - row.QUANTITY) < 0.000001
      && Math.abs(rate - row.TAX_RATE) < 0.000001
      && Math.round(net * qty * 100) === Math.round(row.PRICE_NETTO * row.QUANTITY * 100)
      && Math.round(exclusive * qty * 100) === Math.round(row.PRICE_EXCLUSIVE * row.QUANTITY * 100)
      && Math.round(price * qty * 100) === Math.round(row.PRICE * row.QUANTITY * 100)
  })
}

export interface DealRowSummary {
  PRODUCT_NAME?: string
  QUANTITY?: number | string
  PRICE?: number | string
}

/** Текст отличий по полному составу; одинаковые названия сопоставляются только при уникальности. */
export function describeDealRowChanges(before: DealRowSummary[], after: SyncedDealRow[]): string {
  const totals = (rows: DealRowSummary[]) => rows.reduce((sum, row) => {
    const price = Number(row.PRICE)
    const quantity = Number(row.QUANTITY)
    if (!Number.isFinite(price) || !Number.isFinite(quantity)) throw new Error('Некорректные данные сделки')
    return sum + Math.round(price * quantity * 100)
  }, 0)
  const fmt = (cents: number) => (cents / 100).toFixed(2).replace('.', ',')
  const count = (rows: DealRowSummary[], name: string) => rows.filter(row => row.PRODUCT_NAME === name).length
  const parts: string[] = []
  for (const item of before) {
    const name = item.PRODUCT_NAME
    if (!name || count(before, name) !== 1 || count(after, name) > 1) continue
    const next = after.find(row => row.PRODUCT_NAME === name)
    if (!next) parts.push(`${name}: снят`)
    else {
      const oldQty = Number(item.QUANTITY)
      const oldTotal = Math.round(Number(item.PRICE) * oldQty * 100)
      const newTotal = Math.round(next.PRICE * next.QUANTITY * 100)
      if (oldQty !== next.QUANTITY || oldTotal !== newTotal) {
        parts.push(`${name}: количество ${oldQty} → ${next.QUANTITY}, сумма ${fmt(oldTotal)} → ${fmt(newTotal)}`)
      }
    }
  }
  for (const item of after) {
    if (!before.some(row => row.PRODUCT_NAME === item.PRODUCT_NAME)) {
      parts.push(`${item.PRODUCT_NAME}: добавлен, количество ${item.QUANTITY}, сумма ${fmt(Math.round(item.PRICE * item.QUANTITY * 100))}`)
    }
  }
  const summary = `Товары синхронизированы с 1С. Сумма ${fmt(totals(before))} → ${fmt(totals(after))}.`
  return parts.length ? `${summary} ${parts.join('; ')}.` : summary
}
