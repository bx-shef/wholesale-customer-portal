import { describe, expect, it } from 'vitest'
import { reserveQuantities } from '../shared/orderReserve'

const position = { itemGuid: 'product', characteristicGuid: 'variant' }
const orderLine = { ...position, quantity: 346, cancelled: false }
const record = { ...position, state: 'ВРезерве', recordType: 1, reserved: 196 }

describe('резерв позиции заказа из регистра 1С', () => {
  it('считает частичный резерв по записи ВРезерве и не прибавляет ожидаемую отгрузку', () => {
    expect(reserveQuantities([orderLine], [
      { ...record, state: 'ОжидаемаяОтгрузка', reserved: 0 },
      record,
    ])).toEqual([196])
  })

  it('не распределяет общий резерв между одинаковыми строками и не показывает отменённую строку', () => {
    expect(reserveQuantities([orderLine, orderLine], [record])).toEqual([undefined, undefined])
    expect(reserveQuantities([{ ...orderLine, cancelled: true }, orderLine], [record])).toEqual([undefined, undefined])
    expect(reserveQuantities([{ ...orderLine, cancelled: true }], [record])).toEqual([undefined])
  })

  it('не выдаёт неизвестный резерв за нулевой и исключает неподтверждённые записи', () => {
    expect(reserveQuantities([orderLine], [])).toEqual([undefined])
    expect(reserveQuantities([{ ...orderLine, quantity: Number.NaN }], [record])).toEqual([undefined])
    expect(reserveQuantities([orderLine], [record, record])).toEqual([undefined])
    expect(reserveQuantities([orderLine], [{ ...record, reserved: 347 }])).toEqual([undefined])
    expect(reserveQuantities([orderLine], [{ ...record, recordType: 2 }])).toEqual([undefined])
  })
})
