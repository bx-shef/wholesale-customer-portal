import { describe, expect, it } from 'vitest'
import { dealRowsFromOnec, sameDealRows, describeDealRowChanges } from '../shared/dealRowsFromOnec'
import type { OnecLine } from '../shared/orderLines'

const line: OnecLine = { guid: 'g1', qty: 96, price: 7.53, total: 798.34, netTotal: 665.28, vatAmount: 133.06, vatRate: 20, cancelled: false }
const lookup = () => ({ name: 'Товар', sku: 'A', unit: 'шт' })

describe('строки 1С для сделки', () => {
  it('сохраняет итог со скидкой и НДС при количестве 96', () => {
    const [row] = dealRowsFromOnec([line], lookup)
    expect(row).toMatchObject({ PRODUCT_NAME: 'Товар (A)', QUANTITY: 96, TAX_RATE: 20 })
    expect(Math.round(row!.PRICE * row!.QUANTITY * 100)).toBe(79834)
    expect(Math.round(row!.PRICE_NETTO * row!.QUANTITY * 100)).toBe(66528)
  })

  it('отклоняет заказ целиком при неизвестном товаре, налоге или несовпадающей сумме', () => {
    expect(() => dealRowsFromOnec([line], () => undefined)).toThrow()
    expect(() => dealRowsFromOnec([], lookup)).toThrow()
    expect(() => dealRowsFromOnec([{ ...line, qty: Number.NaN }], lookup)).toThrow()
    expect(() => dealRowsFromOnec([{ ...line, vatRate: undefined }], lookup)).toThrow()
    expect(() => dealRowsFromOnec([{ ...line, vatAmount: 0 }], lookup)).toThrow()
  })

  it('обнаруживает расхождение фактически сохранённого товара, количества, налога и суммы', () => {
    const expected = dealRowsFromOnec([line], lookup)
    const row = expected[0]!
    expect(sameDealRows(expected, [row])).toBe(true)
    expect(sameDealRows(expected, [{ ...row, PRICE: 8.32 }])).toBe(false)
    expect(sameDealRows(expected, [{ ...row, QUANTITY: 95 }])).toBe(false)
    expect(sameDealRows(expected, [{ ...row, TAX_RATE: 10 }])).toBe(false)
    expect(sameDealRows(expected, [{ ...row, PRICE_EXCLUSIVE: 0 }])).toBe(false)
    expect(sameDealRows(expected, [{ ...row, PRODUCT_NAME: 'Другой' }])).toBe(false)
    expect(sameDealRows(expected, [{ ...row, MEASURE_NAME: 'кг' }])).toBe(false)
    expect(sameDealRows(expected, [{ ...row, PRODUCT_ID: 42 }])).toBe(false)
    expect(sameDealRows(expected, [])).toBe(false)
  })
  it('не подтверждает пустые значения числовых полей CRM как нули', () => {
    const expected = dealRowsFromOnec([{ ...line, price: 0, total: 0, netTotal: 0, vatAmount: 0, vatRate: 0 }], lookup)
    const row = expected[0]!
    for (const field of ['PRODUCT_ID', 'QUANTITY', 'PRICE', 'TAX_RATE', 'PRICE_NETTO', 'PRICE_EXCLUSIVE'] as const) {
      expect(sameDealRows(expected, [{ ...row, [field]: '' }])).toBe(false)
      expect(sameDealRows(expected, [{ ...row, [field]: '   ' }])).toBe(false)
      expect(sameDealRows(expected, [{ ...row, [field]: null }])).toBe(false)
      expect(sameDealRows(expected, [{ ...row, [field]: false } as unknown as typeof row])).toBe(false)
      expect(sameDealRows(expected, [{ ...row, [field]: [] } as unknown as typeof row])).toBe(false)
    }
  })
  it('описывает изменение суммы и добавленный товар', () => {
    const next = dealRowsFromOnec([line], lookup)
    const text = describeDealRowChanges([{ PRODUCT_NAME: 'Старый', QUANTITY: 1, PRICE: 10 }], next)
    expect(text).toContain('10,00 → 798,34')
    expect(text).toContain('Старый: снят')
    expect(text).toContain('Товар (A): добавлен')
  })
  it('не отправляет отменённые позиции', () => {
    expect(dealRowsFromOnec([{ ...line, cancelled: true }], lookup)).toEqual([])
  })
})
