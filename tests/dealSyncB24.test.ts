import { describe, expect, it } from 'vitest'
import { createB24Orders, DEAL_ORIGINATOR } from '../server/services/b24Orders'
import type { SyncedDealRow } from '../shared/dealRowsFromOnec'

const rows: SyncedDealRow[] = [{ PRODUCT_ID: 0, PRODUCT_NAME: 'Товар', PRICE: 798.34 / 96, PRICE_EXCLUSIVE: 665.28 / 96, PRICE_NETTO: 665.28 / 96, QUANTITY: 96, MEASURE_NAME: 'шт', TAX_RATE: 20, TAX_INCLUDED: 'N', SORT: 10 }]

describe('сохранение товарных строк сделки', () => {
  it('проверяет привязку, итог и повтор после потерянного ответа', async () => {
    let stored: SyncedDealRow[] = []
    let lost = true
    let writes = 0
    const api = createB24Orders(async (method, params) => {
      if (method === 'crm.item.get') return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'N', stageSemanticId: 'P', opportunity: stored.length ? 798.34 : 0 } }
      if (method === 'crm.deal.productrows.get') return stored
      if (method === 'crm.deal.productrows.set') {
        stored = params.rows as SyncedDealRow[]
        writes++
        if (lost) { lost = false; throw new Error('response lost') }
        return true
      }
      throw new Error(method)
    })
    await expect(api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).rejects.toThrow('response lost')
    expect(await api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).toBe('same')
    expect(writes).toBe(1)
    expect(await api.syncDealRows(11, 'other', rows, { companyId: 1, currency: 'BYN' })).toBe('skip')
    expect(writes).toBe(1)
  })

  it('останавливается при расхождении суммы после записи', async () => {
    let stored: SyncedDealRow[] = []
    const api = createB24Orders(async (method, params) => {
      if (method === 'crm.item.get') return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'N', stageSemanticId: 'P', opportunity: 1 } }
      if (method === 'crm.deal.productrows.get') return stored
      if (method === 'crm.deal.productrows.set') { stored = params.rows as SyncedDealRow[]; return true }
      throw new Error(method)
    })
    await expect(api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).rejects.toThrow('did not confirm')
  })

  it('не меняет сделку другой компании или валюты и не пишет товары при ручном итоге', async () => {
    let deal = { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 2, currencyId: 'BYN', isManualOpportunity: 'N', stageSemanticId: 'P', opportunity: 0 }
    let writes = 0
    const api = createB24Orders(async (method) => {
      if (method === 'crm.item.get') return { item: deal }
      if (method === 'crm.deal.productrows.get') return []
      if (method === 'crm.deal.productrows.set') { writes++; return true }
      throw new Error(method)
    })
    const expected = { companyId: 1, currency: 'BYN' }
    expect(await api.syncDealRows(11, 'req', rows, expected)).toBe('skip')
    deal = { ...deal, companyId: 1, currencyId: 'EUR' }
    expect(await api.syncDealRows(11, 'req', rows, expected)).toBe('skip')
    deal = { ...deal, currencyId: 'BYN', isManualOpportunity: 'Y' }
    await expect(api.syncDealRows(11, 'req', rows, expected)).rejects.toThrow('manual amount')
    expect(writes).toBe(0)
  })


  it('снимает полностью отменённый заказ и подтверждает нулевую сумму', async () => {
    let stored = [...rows]
    let amount = 798.34
    let updates = 0
    const api = createB24Orders(async (method, params) => {
      if (method === 'crm.item.get') return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'N', stageSemanticId: 'P', opportunity: amount } }
      if (method === 'crm.deal.productrows.get') return stored
      if (method === 'crm.deal.productrows.set') { stored = params.rows as SyncedDealRow[]; return true }
      if (method === 'crm.item.update') { amount = 0; updates++; return { item: {} } }
      throw new Error(method)
    })
    const expected = { companyId: 1, currency: 'BYN' }
    expect(await api.syncDealRows(11, 'req', [], expected)).toBe('changed')
    expect(stored).toEqual([])
    expect(amount).toBe(0)
    expect(await api.syncDealRows(11, 'req', [], expected)).toBe('same')
    expect(updates).toBe(1)
  })


  it('ищет маркер в длинной ленте и останавливает зациклившуюся пагинацию', async () => {
    let stuck = false
    let pages = 0
    const api = createB24Orders(async (method, params) => {
      if (method !== 'crm.timeline.comment.list') throw new Error(method)
      pages++
      const start = Number(params.start ?? 0)
      if (!stuck && start >= 10000) return []
      const first = stuck ? 30000 : 30000 - start
      return Array.from({ length: 50 }, (_, i) => ({ ID: first - i, COMMENT: '' }))
    })
    expect(await api.hasDealSyncComment(11, 'несуществующий маркер')).toBe(false)
    expect(pages).toBe(201)
    stuck = true
    await expect(api.hasDealSyncComment(11, 'несуществующий маркер')).rejects.toThrow('pagination did not progress')
  })


  it('не меняет строки при пропаже суммы перед записью и не подтверждает пустой ответ после неё', async () => {
    let reads = 0
    let writes = 0
    let afterWrite = false
    let stored: SyncedDealRow[] = []
    const api = createB24Orders(async (method, params) => {
      if (method === 'crm.item.get') {
        reads++
        return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'N', stageSemanticId: 'P', opportunity: reads === 2 || afterWrite ? null : 0 } }
      }
      if (method === 'crm.deal.productrows.get') return stored
      if (method === 'crm.deal.productrows.set') { stored = params.rows as SyncedDealRow[]; writes++; afterWrite = true; return true }
      throw new Error(method)
    })
    const expected = { companyId: 1, currency: 'BYN' }
    await expect(api.syncDealRows(11, 'req', rows, expected)).rejects.toThrow('amount is unavailable before write')
    expect(writes).toBe(0)
    reads = 2
    await expect(api.syncDealRows(11, 'req', rows, expected)).rejects.toThrow('did not confirm')
    expect(writes).toBe(1)
  })

})
