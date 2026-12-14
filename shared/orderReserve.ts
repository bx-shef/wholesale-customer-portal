interface StockPosition {
  itemGuid: string
  characteristicGuid: string
}

export interface ReserveOrderLine extends StockPosition {
  quantity: number
  cancelled: boolean
}

export interface ReserveRecord extends StockPosition {
  state: string
  recordType: number
  reserved: number
}

function positionKey(position: StockPosition): string {
  return [position.itemGuid.toLowerCase(), position.characteristicGuid.toLowerCase()].join(':')
}

/** Записи относятся к одному заказу. Резерв для одинаковых строк нельзя распределить по отдельности. */
export function reserveQuantities(lines: ReserveOrderLine[], records: ReserveRecord[]): Array<number | undefined> {
  const occurrences = new Map<string, number>()
  for (const line of lines) {
    if (line.cancelled) continue
    const key = positionKey(line)
    occurrences.set(key, (occurrences.get(key) ?? 0) + 1)
  }

  const byPosition = new Map<string, ReserveRecord[]>()
  for (const record of records) {
    const key = positionKey(record)
    const group = byPosition.get(key) ?? []
    group.push(record)
    byPosition.set(key, group)
  }

  return lines.map((line) => {
    const key = positionKey(line)
    if (line.cancelled || !Number.isFinite(line.quantity) || line.quantity <= 0 || occurrences.get(key) !== 1) return undefined
    const matching = byPosition.get(key) ?? []
    if (matching.some(r => !Number.isFinite(r.reserved) || r.reserved < 0)) return undefined
    const positive = matching.filter(r => r.reserved > 0)
    // До проверки распределения по нескольким складам не складываем несколько положительных записей.
    if (positive.length !== 1) return undefined
    const [record] = positive
    if (!record || record.state !== 'ВРезерве' || record.recordType !== 1 || record.reserved > line.quantity) return undefined
    return record.reserved
  })
}
