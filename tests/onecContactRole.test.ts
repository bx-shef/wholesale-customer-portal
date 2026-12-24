import { describe, expect, it, vi } from 'vitest'
import { contactOnecGuid, onecContactHasRole } from '../server/services/onecContactRole'

const G = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const input = { partnerGuid: G(1), contactGuid: G(2), roleGuid: G(3), today: '2026-12-24' }
const row = (over: Record<string, unknown> = {}) => ({ Ref_Key: G(2), Owner_Key: G(1), DeletionMark: false, ДатаРегистрацииСвязи: '2020-01-01T00:00:00', ДатаПрекращенияСвязи: '0001-01-01T00:00:00', РолиКонтактногоЛица: [{ РольКонтактногоЛица_Key: G(3) }], ...over })
const source = (rows: unknown[]) => ({ list: vi.fn(async () => rows) }) as never

describe('контакт и роль 1С', () => {
  it('принимает только штатные идентификаторы обмена 1С с CL_ и без', () => {
    expect(contactOnecGuid({ ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: `CL_${G(2)}` })).toBe(G(2))
    expect(contactOnecGuid({ ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: G(2).toUpperCase() })).toBe(G(2))
    expect(contactOnecGuid({ ORIGINATOR_ID: 'OTHER', ORIGIN_ID: G(2) })).toBeNull()
    expect(contactOnecGuid({ ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: 'CL_not-a-guid' })).toBeNull()
    expect(contactOnecGuid({ ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: G(0) })).toBeNull()
  })
  it('разрешает только действующую связь партнёра с нужной ролью', async () => {
    expect(await onecContactHasRole(source([row()]), input)).toBe(true)
    for (const r of [row({ РолиКонтактногоЛица: [{ РольКонтактногоЛица_Key: G(4) }] }), row({ DeletionMark: true }), row({ ДатаПрекращенияСвязи: '2026-12-23T00:00:00' }), row({ ДатаРегистрацииСвязи: '2026-12-25T00:00:00' })]) {
      expect(await onecContactHasRole(source([r]), input)).toBe(false)
    }
    expect(await onecContactHasRole(source([]), input)).toBe(false)
    await expect(onecContactHasRole(source([row()]), { ...input, roleGuid: G(0) })).rejects.toMatchObject({ kind: 'contract' })
  })
  it('ошибка фильтра, повреждённый ответ или несколько строк не дают выдать доступ', async () => {
    for (const rows of [[row({ Owner_Key: G(8) })], [row({ Ref_Key: G(9) })], [row({ РолиКонтактногоЛица: undefined })], [row(), row()]]) {
      await expect(onecContactHasRole(source(rows), input)).rejects.toMatchObject({ kind: 'contract' })
    }
  })
})