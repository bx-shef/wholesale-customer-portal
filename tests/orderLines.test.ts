import { describe, expect, it } from 'vitest'
import { hasLineChanges, hasLineTotalChanges, lineChangesNote, mergeOrderLines, onecLinesKey, type OnecLine, type RequestLine } from '../shared/orderLines'

const G = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const req: RequestLine[] = [
  { guid: G(1), name: 'Штукатурка', sku: 'A1', unit: 'шт', qty: 5, price: 9.53 },
  { guid: G(2), name: 'Клей', sku: 'B2', unit: 'шт', qty: 2, price: 4 },
]
const line = (guid: string, qty: number, price: number, total: number, cancelled = false): OnecLine => ({ guid, qty, price, total, cancelled })

describe('mergeOrderLines', () => {
  it('без правок — все строки «same», изменений нет', () => {
    const shown = mergeOrderLines(req, [line(G(1), 5, 9.53, 57.18), line(G(2), 2, 4, 9.6)])
    expect(shown.map(l => l.change)).toEqual(['same', 'same'])
    expect(hasLineChanges(shown)).toBe(false)
  })

  it('количество, цена, снят, добавлен, отменённая строка 1С — как снятая', () => {
    const shown = mergeOrderLines(req, [line(G(1), 3, 9.53, 34.31), line(G(2), 2, 5, 12, true), line(G(3), 1, 10, 12)], g => (g === G(3) ? { name: 'Грунт', sku: 'C3', unit: 'л' } : undefined))
    expect(shown).toMatchObject([
      { guid: G(1), change: 'qty', qty: 3, wasQty: 5, wasPrice: null, total: 34.31 },
      { guid: G(2), change: 'removed', qty: 0, wasQty: 2, total: 0 },
      { guid: G(3), change: 'added', name: 'Грунт', unit: 'л', qty: 1, total: 12 },
    ])
    expect(hasLineChanges(shown)).toBe(true)
  })

  it('один товар двумя строками в 1С — складываются; цена изменилась — отметка цены', () => {
    const shown = mergeOrderLines(req.slice(0, 1), [line(G(1), 2, 9, 21.6), line(G(1), 3, 9, 32.4)])
    expect(shown[0]).toMatchObject({ change: 'price', qty: 5, total: 54, wasPrice: 9.53 })
  })

  it('видит перераспределение суммы между товарами при неизменном итоге заказа', () => {
    const original = req.map(item => ({ ...item, vatRate: 20 }))
    const shown = mergeOrderLines(original, [line(G(1), 5, 9.53, 58.18), line(G(2), 2, 4, 8.6)])
    expect(shown.map(item => item.change)).toEqual(['same', 'same'])
    expect(hasLineTotalChanges(original, shown)).toBe(true)
    const unchanged = mergeOrderLines(original, [line(G(1), 5, 9.53, 57.18), line(G(2), 2, 4, 9.6)])
    expect(hasLineTotalChanges(original, unchanged)).toBe(false)
  })

  it('добавленный без каталога — «Товар из заказа»', () => {
    expect(mergeOrderLines([], [line(G(9), 1, 1, 1.2)])[0]).toMatchObject({ name: 'Товар из заказа', change: 'added' })
  })
})

describe('lineChangesNote', () => {
  it('первый состав совпал с заявкой — заметки нет', () => {
    expect(lineChangesNote(req, null, [line(G(1), 5, 9.53, 57.18), line(G(2), 2, 4, 9.6)])).toBeNull()
  })

  it('изменения против заявки — по пунктам', () => {
    expect(lineChangesNote(req, null, [line(G(1), 3, 9.53, 1), line(G(3), 2, 1, 1)]))
      .toBe('Заказ изменён в 1С: Штукатурка: кол-во 5 → 3; Клей — снят; новый товар — добавлен, 2.')
  })

  it('сообщает о пересчёте скидки, даже когда цена и количество прежние', () => {
    const before = [line(G(1), 5, 9.53, 57.18)]
    expect(lineChangesNote(req, before, [line(G(1), 5, 9.53, 51.46)]))
      .toBe('Заказ изменён в 1С: Штукатурка: сумма с НДС 57,18 → 51,46.')
  })
  it('второе изменение — против прошлого состава 1С, а не заявки', () => {
    const before = [line(G(1), 3, 9.53, 1), line(G(2), 2, 4, 1)]
    expect(lineChangesNote(req, before, [line(G(1), 3, 9.53, 1), line(G(2), 2, 4.5, 1)])).toBe('Заказ изменён в 1С: Клей: цена 4 → 4,5.')
  })
})

describe('onecLinesKey', () => {
  it('не зависит от порядка строк и меняется от отмены', () => {
    const a = [line(G(1), 1, 1, 1), line(G(2), 2, 2, 2)]
    expect(onecLinesKey(a)).toBe(onecLinesKey([...a].reverse()))
    expect(onecLinesKey(a)).not.toBe(onecLinesKey([line(G(1), 1, 1, 1.2), line(G(2), 2, 2, 2)]))
    expect(onecLinesKey(a)).not.toBe(onecLinesKey([line(G(1), 1, 1, 1, true), line(G(2), 2, 2, 2)]))
  })
})
