import { describe, expect, it, vi } from 'vitest'
import { contactOnecGuid, onecContactsWithRole } from '../server/services/onecContactRole'

const G = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const input = { partnerGuid: G(1), roleGuid: G(3), today: '2026-12-24' }
const row = (over: Record<string, unknown> = {}) => ({ Ref_Key: G(2), Owner_Key: G(1), DeletionMark: false, ДатаРегистрацииСвязи: '2020-01-01T00:00:00', ДатаПрекращенияСвязи: '0001-01-01T00:00:00', РолиКонтактногоЛица: [{ Ref_Key: over.Ref_Key ?? G(2), РольКонтактногоЛица_Key: G(3) }], ...over })
const source = (rows: unknown[]) => ({ list: vi.fn(async () => rows) }) as never

describe('контакт и роль 1С', () => {
  it('принимает только штатные идентификаторы обмена 1С с CL_ и без', () => {
    expect(contactOnecGuid({ ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: `CL_${G(2)}` })).toBe(G(2))
    expect(contactOnecGuid({ ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: G(2).toUpperCase() })).toBe(G(2))
    expect(contactOnecGuid({ ORIGINATOR_ID: 'OTHER', ORIGIN_ID: G(2) })).toBeNull()
    expect(contactOnecGuid({ ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: 'CL_not-a-guid' })).toBeNull()
    expect(contactOnecGuid({ ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: G(0) })).toBeNull()
  })
  it('возвращает только действующие связи партнёра с нужной ролью', async () => {
    expect(await onecContactsWithRole(source([row()]), input)).toEqual([G(2)])
    for (const r of [row({ РолиКонтактногоЛица: [{ Ref_Key: G(2), РольКонтактногоЛица_Key: G(4) }] }), row({ DeletionMark: true }), row({ ДатаПрекращенияСвязи: '2026-12-23T00:00:00' }), row({ ДатаРегистрацииСвязи: '2026-12-25T00:00:00' })]) {
      expect(await onecContactsWithRole(source([r]), input)).toEqual([])
    }
    expect(await onecContactsWithRole(source([]), input)).toEqual([])
    await expect(onecContactsWithRole(source([row()]), { ...input, roleGuid: G(0) })).rejects.toMatchObject({ kind: 'contract' })
  })
  it('ошибка фильтра, повреждённый ответ или повтор не дают выдать доступ', async () => {
    for (const rows of [[row({ Owner_Key: G(8) })], [row({ Ref_Key: G(0) })], [row({ РолиКонтактногоЛица: undefined })], [row({ РолиКонтактногоЛица: [{ Ref_Key: G(9), РольКонтактногоЛица_Key: G(3) }] })], [row(), row()]]) {
      await expect(onecContactsWithRole(source(rows), input)).rejects.toMatchObject({ kind: 'contract' })
    }
  })
  it('собирает несколько страниц и не принимает неполный результат при превышении предела', async () => {
    const full = Array.from({ length: 100 }, (_, i) => row({ Ref_Key: G(i + 10) }))
    const list = vi.fn(async (_set, query: Record<string, number>) => query.$skip === 0 ? full : [row()])
    expect(await onecContactsWithRole({ list } as never, input)).toHaveLength(101)
    const looping = vi.fn(async (_set, query: Record<string, number>) => Array.from({ length: 100 }, (_, i) => row({ Ref_Key: G(query.$skip + i + 10) })))
    await expect(onecContactsWithRole({ list: looping } as never, input)).rejects.toMatchObject({ kind: 'contract' })
    expect(looping).toHaveBeenCalledTimes(20)
  })
})