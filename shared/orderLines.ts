import { lineAmounts } from './vat'

/**
 * Состав заказа после правок менеджера в 1С (задача 2797, ТЗ клиента 20.11, задание 4): строки
 * заказа 1С против строк заявки ЛК. Чистые функции — и для «Моих заявок», и для комментария в
 * сделку; тесты — tests/orderLines.test.ts.
 */

/** Строка заказа 1С: цена без НДС, итог строки с НДС — как в документе. Отменённая — `cancelled`. */
export interface OnecLine {
  guid: string
  qty: number
  price: number
  total: number
  soldByCashReceipt?: boolean
  lineNumber?: string
  cancelled: boolean
  reservedQty?: number
  netTotal?: number
  vatAmount?: number
  vatRate?: number
}

/** Строка заявки ЛК — то, что клиент отправил (цена без НДС). */
export interface RequestLine { guid: string, name: string, sku: string, unit: string, qty: number, price: number, vatRate?: number }

export type LineChange = 'same' | 'qty' | 'price' | 'qty_price' | 'added' | 'removed'

export interface ShownLine {
  guid: string
  name: string
  sku: string
  unit: string
  qty: number
  /** Цена без НДС за единицу (из 1С, если строка есть в заказе). */
  price: number
  /** Итог строки с НДС из 1С; у снятой строки — 0. */
  total: number
  change: LineChange
  reservedQty?: number
  wasQty: number | null
  wasPrice: number | null
}

const eq = (a: number, b: number) => Math.abs(a - b) < 0.005

/** Строки 1С по товару: одинаковые товары складываются, отменённые не считаются. */
function sumByGuid(lines: OnecLine[]): Map<string, { qty: number, price: number, total: number, reservedQty?: number }> {
  const out = new Map<string, { qty: number, price: number, total: number, reservedQty?: number }>()
  for (const l of lines) {
    if (l.cancelled || l.qty <= 0) continue
    const k = l.guid.toLowerCase()
    const prev = out.get(k)
    out.set(k, prev
      ? { qty: Math.round((prev.qty + l.qty) * 1000) / 1000, price: l.price, total: Math.round((prev.total + l.total) * 100) / 100 }
      : { qty: l.qty, price: l.price, total: l.total, reservedQty: l.reservedQty })
  }
  return out
}

/**
 * Состав для клиента: строки заявки в их порядке с отметкой изменения, затем добавленные
 * менеджером. Названия добавленных — из `names` (каталог), иначе «Товар из заказа».
 */
export function mergeOrderLines(items: RequestLine[], onec: OnecLine[], names: (guid: string) => { name: string, sku: string, unit: string } | undefined = () => undefined): ShownLine[] {
  const now = sumByGuid(onec)
  const seen = new Set<string>()
  const out: ShownLine[] = []
  for (const it of items) {
    const k = it.guid.toLowerCase()
    seen.add(k)
    const o = now.get(k)
    if (!o) {
      out.push({ guid: k, name: it.name, sku: it.sku, unit: it.unit, qty: 0, price: it.price, total: 0, change: 'removed', wasQty: it.qty, wasPrice: null })
      continue
    }
    const q = !eq(o.qty, it.qty)
    const p = !eq(o.price, it.price)
    out.push({
      guid: k, name: it.name, sku: it.sku, unit: it.unit, qty: o.qty, price: o.price, total: o.total,
      change: q && p ? 'qty_price' : q ? 'qty' : p ? 'price' : 'same',
      reservedQty: o.reservedQty, wasQty: q ? it.qty : null,
      wasPrice: p ? it.price : null,
    })
  }
  for (const [k, o] of now) {
    if (seen.has(k)) continue
    const n = names(k)
    out.push({ guid: k, name: n?.name || 'Товар из заказа', sku: n?.sku ?? '', unit: n?.unit ?? '', qty: o.qty, price: o.price, total: o.total, change: 'added', reservedQty: o.reservedQty, wasQty: null, wasPrice: null })
  }
  return out
}

/** Итог отдельной позиции мог измениться из-за скидки при прежних цене и количестве. */
export function hasLineTotalChanges(items: RequestLine[], lines: ShownLine[]): boolean {
  return lines.some((line) => {
    const original = items.find(item => item.guid.toLowerCase() === line.guid)
    if (!original || original.vatRate === undefined || line.change !== 'same') return false
    return Math.round(line.total * 100) !== Math.round(lineAmounts(original.price, original.qty, original.vatRate).total * 100)
  })
}

/** Есть ли отличия заказа 1С от заявки — для подписи «Состав изменён менеджером». */
export function hasLineChanges(lines: ShownLine[]): boolean {
  return lines.some(l => l.change !== 'same')
}

/** Отпечаток строк 1С: меняется только при изменении состава, количества, цены, суммы или отмены. */
export function onecLinesKey(lines: OnecLine[]): string {
  return [...lines].map(l => `${l.guid.toLowerCase()}:${l.qty}:${l.price}:${l.total}:${l.cancelled ? 1 : 0}:${l.lineNumber ?? ""}:${l.netTotal ?? ""}:${l.vatAmount ?? ""}:${l.vatRate ?? ""}:${l.reservedQty ?? ""}:${l.soldByCashReceipt ? 1 : 0}`).sort().join('|')
}

const fmt = (n: number) => String(n).replace('.', ',')

/**
 * Текст для сделки: что изменилось между прошлым составом и новым (оба — строки 1С; прошлого нет —
 * сравнение с заявкой). Без изменений — null.
 */
export function lineChangesNote(items: RequestLine[], before: OnecLine[] | null, after: OnecLine[]): string | null {
  const base: OnecLine[] = before ?? items.map(i => ({ guid: i.guid, qty: i.qty, price: i.price, total: 0, cancelled: false }))
  const names = new Map(items.map(i => [i.guid.toLowerCase(), i.name]))
  const prev = sumByGuid(base)
  const next = sumByGuid(after)
  const parts: string[] = []
  for (const [k, p] of prev) {
    const n = next.get(k)
    const name = names.get(k) ?? 'товар'
    if (!n) parts.push(`${name} — снят`)
    else if (!eq(n.qty, p.qty) || !eq(n.price, p.price) || (before !== null && !eq(n.total, p.total))) {
      const bits = [!eq(n.qty, p.qty) ? `кол-во ${fmt(p.qty)} → ${fmt(n.qty)}` : '', !eq(n.price, p.price) ? `цена ${fmt(p.price)} → ${fmt(n.price)}` : '', before !== null && !eq(n.total, p.total) ? `сумма с НДС ${fmt(p.total)} → ${fmt(n.total)}` : ''].filter(Boolean)
      parts.push(`${name}: ${bits.join(', ')}`)
    }
  }
  for (const [k, n] of next) if (!prev.has(k)) parts.push(`${names.get(k) ?? 'новый товар'} — добавлен, ${fmt(n.qty)}`)
  return parts.length ? `Заказ изменён в 1С: ${parts.join('; ')}.` : null
}
