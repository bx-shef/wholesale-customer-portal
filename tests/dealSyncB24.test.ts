import { describe, expect, it } from 'vitest'
import { createB24Orders, DEAL_ORIGINATOR } from '../server/services/b24Orders'
import type { SyncedDealRow } from '../shared/dealRowsFromOnec'

const rows: SyncedDealRow[] = [{ PRODUCT_ID: 0, PRODUCT_NAME: 'Товар', PRICE: 798.34 / 96, PRICE_EXCLUSIVE: 665.28 / 96, PRICE_NETTO: 665.28 / 96, QUANTITY: 96, MEASURE_NAME: 'шт', TAX_RATE: 20, TAX_INCLUDED: 'N', SORT: 10 }]

describe('защита сделок по решению владельца', () => {
  it('не отправляет строки и комментарии защищённой сделке', async () => {
    const calls: string[] = []
    const api = createB24Orders(async (method) => {
      calls.push(method)
      if (method === 'crm.item.get') return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'Y', stageSemanticId: 'P', opportunity: 0 } }
      if (method === 'crm.deal.productrows.get') return []
      if (method === 'crm.deal.productrows.set' || method === 'crm.timeline.comment.add') return true
      throw new Error(method)
    }, { protectedDealIds: new Set([68408]) })
    await expect(api.dealStage(68408)).rejects.toThrow('protected from changes')
    expect(await api.dealRowsForSync(68408, 'req', { companyId: 1, currency: 'BYN' })).toBeNull()
    expect(await api.syncDealRows(68408, 'req', rows, { companyId: 1, currency: 'BYN' })).toBe('skip')
    expect(await api.setPaymentDue(68408, '2027-01-15', 'req', { companyId: 1, currency: 'BYN' })).toBe('skip')
    await expect(api.comment(68408, 'test')).rejects.toThrow('protected from changes')
    expect(calls).not.toContain('crm.deal.productrows.set')
    expect(calls).not.toContain('crm.item.update')
    expect(calls).not.toContain('crm.timeline.comment.add')
  })
})

describe('единицы измерения сделки', () => {
  it('передаёт код из справочника и не угадывает неоднозначную единицу', async () => {
    const api = createB24Orders(async (method) => {
      if (method === 'crm.measure.list') return [
        { ID: '1', CODE: '796', SYMBOL_RUS: 'шт', MEASURE_TITLE: 'Штука' },
        { ID: '2', CODE: '736', SYMBOL_RUS: 'рул', MEASURE_TITLE: 'рул' },
        { ID: '3', CODE: '112', SYMBOL_RUS: 'л.', MEASURE_TITLE: 'Литр' },
        { ID: '4', CODE: '625', SYMBOL_RUS: 'л.', MEASURE_TITLE: 'л.' },
      ]
      throw new Error(method)
    })
    const units = await api.prepareDealRowsForSync([{ ...rows[0]!, MEASURE_NAME: 'рул' }, { ...rows[0]!, MEASURE_NAME: 'Штука' }])
    expect(units.map(row => row.MEASURE_CODE)).toEqual([736, 796])
    expect(units.map(row => row.MEASURE_NAME)).toEqual(['рул', 'шт'])
    const litre = await api.prepareDealRowsForSync([{ ...rows[0]!, MEASURE_NAME: 'Литр' }])
    expect(litre[0]).toMatchObject({ MEASURE_CODE: 112, MEASURE_NAME: 'л.' })
    expect(await api.prepareDealRowsForSync(litre)).toEqual(litre)
    expect((await api.prepareDealRowsForSync([{ ...rows[0]!, MEASURE_NAME: 'шт', MEASURE_CODE: 736 }]))[0]!.MEASURE_CODE).toBe(736)
    await expect(api.prepareDealRowsForSync([{ ...rows[0]!, MEASURE_NAME: 'л.' }])).rejects.toThrow('ambiguous')
    await expect(api.prepareDealRowsForSync([{ ...rows[0]!, MEASURE_NAME: 'неизвестно' }])).rejects.toThrow('missing')
  })
})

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
    await expect(api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).rejects.toThrow('synchronization requires review')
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

  it('не меняет сделку другой компании или валюты', async () => {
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
    expect(writes).toBe(0)
  })


  it('переключает ручную сумму, затем сохраняет товары и подтверждает итог', async () => {
    let deal = { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'Y', stageSemanticId: 'P', stageId: 'C2:NEW', categoryId: 2, movedTime: '2026-01-01', opportunity: 900 }
    let stored: SyncedDealRow[] = []
    const calls: string[] = []
    const api = createB24Orders(async (method, params) => {
      calls.push(method)
      if (method === 'crm.item.get') return { item: deal }
      if (method === 'crm.item.update') { expect(params.fields).toEqual({ isManualOpportunity: 'N' }); deal = { ...deal, isManualOpportunity: 'N', opportunity: 0 }; return { item: deal } }
      if (method === 'crm.deal.productrows.get') return stored
      if (method === 'crm.deal.productrows.set') { stored = params.rows as SyncedDealRow[]; deal = { ...deal, opportunity: 798.34 }; return true }
      throw new Error(method)
    })
    expect(await api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).toBe('changed')
    expect(calls.indexOf('crm.item.update')).toBeLessThan(calls.indexOf('crm.deal.productrows.set'))
    expect(deal.isManualOpportunity).toBe('N')
    expect(deal.opportunity).toBe(798.34)
  })

  it('не теряет операцию, если сделка изменилась после переключения режима', async () => {
    let switched = false
    let reads = 0
    let writes = 0
    const api = createB24Orders(async (method) => {
      if (method === 'crm.item.get') {
        reads++
        return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: switched ? 'N' : 'Y', stageSemanticId: 'P', stageId: switched && reads > 4 ? 'C2:OTHER' : 'C2:NEW', categoryId: 2, movedTime: '2026-01-01', opportunity: 100 } }
      }
      if (method === 'crm.item.update') { switched = true; return { item: {} } }
      if (method === 'crm.deal.productrows.get') return []
      if (method === 'crm.deal.productrows.set') { writes++; return true }
      throw new Error(method)
    })
    await expect(api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).rejects.toThrow('changed after automatic amount switch')
    expect(writes).toBe(0)
  })

  it('считает потерю ответа после переключения неподтверждённой операцией', async () => {
    let switched = false
    let writes = 0
    const api = createB24Orders(async (method) => {
      if (method === 'crm.item.get') {
        if (switched) throw new Error('network unavailable')
        return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'Y', stageSemanticId: 'P', stageId: 'C2:NEW', categoryId: 2, movedTime: '2026-01-01', opportunity: 100 } }
      }
      if (method === 'crm.item.update') { switched = true; return { item: {} } }
      if (method === 'crm.deal.productrows.set') { writes++; return true }
      throw new Error(method)
    })
    await expect(api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).rejects.toThrow('switch or follow-up was not confirmed')
    expect(writes).toBe(0)
  })

  it('не переключает сумму, если данные сделки неполны', async () => {
    let updates = 0
    const api = createB24Orders(async (method) => {
      if (method === 'crm.item.get') return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'Y', stageSemanticId: 'P', opportunity: false } }
      if (method === 'crm.item.update') { updates++; return {} }
      throw new Error(method)
    })
    await expect(api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).rejects.toThrow('amount is unavailable')
    expect(updates).toBe(0)
  })

  it('не меняет товары, если переключение ручной суммы не подтверждено', async () => {
    let writes = 0
    const api = createB24Orders(async (method) => {
      if (method === 'crm.item.get') return { item: { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', isManualOpportunity: 'Y', stageSemanticId: 'P', stageId: 'C2:NEW', categoryId: 2, movedTime: '2026-01-01', opportunity: 100 } }
      if (method === 'crm.item.update') return { item: {} }
      if (method === 'crm.deal.productrows.set') { writes++; return true }
      throw new Error(method)
    })
    await expect(api.syncDealRows(11, 'req', rows, { companyId: 1, currency: 'BYN' })).rejects.toThrow('switch was not confirmed')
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


  it('проверяет все открытые сделки старой воронки, где нет базы клиентов', async () => {
    const now = Date.parse('2026-12-21T12:00:00Z')
    let deal = { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', stageSemanticId: 'S', categoryId: 14, movedTime: '2026-11-23T14:34:02Z' }
    let candidates: Record<string, unknown>[] = []
    let copyRows: unknown[] = []
    let readCount = 0
    let changeAfterRead = false
    const api = createB24Orders(async (method, params) => {
      if (method === 'crm.item.get') {
        readCount++
        return { item: changeAfterRead && readCount > 1 ? { ...deal, originId: 'другая заявка' } : deal }
      }
      if (method === 'crm.category.list') return { categories: [{ id: 2, name: 'А_ФЕРМЕРЫ' }, { id: 14, name: 'Заявки ЛК (deprecated)' }] }
      if (method === 'crm.status.list') return [{ STATUS_ID: 'C14:NEW', NAME: 'Новая', SORT: 10 }]
      if (method === 'crm.deal.list') {
        expect(params.filter).not.toHaveProperty('STAGE_ID')
        return candidates
      }
      if (method === 'crm.deal.productrows.get') return copyRows
      throw new Error(method)
    }, { now: () => now })
    const expected = { companyId: 1, currency: 'BYN' }
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(true)
    candidates = [{ ID: '12', COMPANY_ID: '1', CATEGORY_ID: '14', STAGE_ID: 'C14:NEW', CLOSED: 'N', DATE_CREATE: '2026-11-23T14:34:03Z', OPPORTUNITY: '5' }]
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
    candidates[0]!.OPPORTUNITY = '0'
    copyRows = [{ PRODUCT_NAME: 'неочищенный товар', QUANTITY: 1, PRICE: 1 }]
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
    copyRows = []
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(true)
    candidates = []
    copyRows = []
    readCount = 0
    changeAfterRead = true
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
    changeAfterRead = false
    deal = { ...deal, categoryId: 9 }
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
    deal = { ...deal, categoryId: 14, movedTime: '2026-12-21T11:30:00Z' }
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
  })

  it('разрешает закрытую сделку только после окна робота и отсутствия необработанных копий', async () => {
    const now = Date.parse('2026-12-11T12:00:00Z')
    let deal = { originatorId: DEAL_ORIGINATOR, originId: 'req', companyId: 1, currencyId: 'BYN', stageSemanticId: 'S', categoryId: 2, movedTime: '2026-12-11T11:00:01Z' }
    let candidates: Record<string, unknown>[] = []
    let copyRows: unknown[] = []
    const api = createB24Orders(async (method) => {
      if (method === 'crm.item.get') return { item: deal }
      if (method === 'crm.category.list') return { categories: [{ id: 2, name: 'А_ФЕРМЕРЫ' }] }
      if (method === 'crm.status.list') return [{ STATUS_ID: 'C2:BASE', NAME: 'База клиентов', SORT: 10 }]
      if (method === 'crm.deal.list') return candidates
      if (method === 'crm.deal.productrows.get') return copyRows
      throw new Error(method)
    }, { now: () => now })
    const expected = { companyId: 1, currency: 'BYN' }
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
    deal = { ...deal, movedTime: '2026-12-11T10:00:00Z' }
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(true)
    candidates = [{ ID: '12', COMPANY_ID: '1', CATEGORY_ID: '2', STAGE_ID: 'C2:BASE', CLOSED: 'N', DATE_CREATE: '2026-12-11T10:00:01Z', OPPORTUNITY: '5' }]
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
    candidates[0]!.OPPORTUNITY = '0'
    copyRows = [{ PRODUCT_NAME: 'ещё не очищен', QUANTITY: 1, PRICE: 1 }]
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
    copyRows = []
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(true)
    delete candidates[0]!.OPPORTUNITY
    expect(await api.dealRowsWriteSafe(11, 'req', expected)).toBe(false)
    expect(await api.dealRowsWriteSafe(11, 'other', expected)).toBeNull()
  })

})
