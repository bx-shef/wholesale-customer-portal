import { describe, expect, it, vi } from 'vitest'
import type { AccessDirectory, AccessRecord, B24Call } from '../server/services/b24Access'
import { onecContactsWithRole } from '../server/services/onecContactRole'
import { roleAccessDirectory } from '../server/utils/roleAccess'
import { runTabAction, type TabDeps, type TabRequest } from '../server/utils/managerTab'
import { verifyAccessKey } from '../server/utils/accessKeys'

const G = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
const now = new Date('2026-12-24T12:00:00Z')
const request = (action: TabRequest['action'], contactId?: number): TabRequest => ({ domain: 'test.example', authId: 'test', companyId: 10, action, contactId })

function fixture(opts: { duplicate?: boolean, outage?: boolean } = {}) {
  const records: AccessRecord[] = []
  const write = vi.fn(async (contactId: number, companyId: number, keyHash: string) => {
    records.push({ id: 77, contactId, companyId, keyHash, status: 'active', expiresAt: null })
    return 77
  })
  const revoke = vi.fn(async (contactId: number, companyId: number) => {
    const record = records.find(r => r.contactId === contactId && r.companyId === companyId && r.status === 'active')
    if (!record) return 0
    record.status = 'revoked'
    return 1
  })
  const base = {
    getCompany: async () => ({ id: 10, title: 'Тестовая компания', onecGuid: G(1), assignedById: 7 }),
    contactInCompany: async (id: number) => [5, 6].includes(id),
    listCompanyAccess: async () => records,
    upsertAccessFull: write,
    revokeAccessFull: revoke,
  } as unknown as AccessDirectory
  const call: B24Call = async (method, params) => {
    if (method === 'crm.company.contact.items.get') return [{ CONTACT_ID: 5 }, { CONTACT_ID: 6 }]
    if (method === 'crm.contact.get') return { ID: params.id, ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: G(Number(params.id) === 5 || opts.duplicate ? 2 : 4) }
    throw new Error('Неожиданный вызов CRM')
  }
  let roleActive = true
  const source = { list: async () => {
    if (opts.outage) throw new Error('1С недоступна')
    return [2, 4].map(id => ({ Ref_Key: G(id), Owner_Key: G(1), DeletionMark: false, ДатаРегистрацииСвязи: '2020-01-01T00:00:00', ДатаПрекращенияСвязи: '0001-01-01T00:00:00', РолиКонтактногоЛица: [{ Ref_Key: G(id), РольКонтактногоЛица_Key: G(id === 2 && roleActive ? 3 : 9) }] }))
  } }
  const deps = (): TabDeps => {
    const dir = roleAccessDirectory(base, { roleGuid: G(3), call, onec: () => ({ roleContactGuids: (partnerGuid: string, roleGuid: string) => onecContactsWithRole(source as never, { partnerGuid, roleGuid, today: '2026-12-24' }) }) as never })
    return {
      allowedHosts: ['test.example'],
      enforceContactRole: true,
      eligibleContactIds: dir.eligibleContactIds,
      dir,
      userCall: async (_host, _auth, method, params) => {
        if (method === 'crm.company.get') return { ID: params.id, ASSIGNED_BY_ID: 7 }
        if (method === 'user.current') return { ID: 7 }
        if (method === 'crm.contact.get') return { ID: params.id }
        throw new Error('Неожиданный вызов сотрудника')
      },
      listCompanyContacts: async () => [5, 6].map(id => ({ id, name: `Тестовый контакт ${id}`, phones: [], emails: [] })),
      forgetAccess: vi.fn(),
    }
  }
  return { deps, records, write, revoke, removeRole: () => { roleActive = false } }
}

describe('сквозная проверка выдачи по роли на тестовых данных', () => {
  it('показывает роль 1С, выдаёт ключ только подходящему контакту и отзывает его', async () => {
    const f = fixture()
    expect((await runTabAction(request('list'), f.deps(), now)).body).toMatchObject({ contacts: [{ id: 5 }], roleUnavailable: false })
    expect((await runTabAction(request('issue', 6), f.deps(), now)).status).toBe(409)
    expect(f.write).not.toHaveBeenCalled()
    const issued = await runTabAction(request('issue', 5), f.deps(), now)
    expect(issued.status).toBe(200)
    expect(f.records).toHaveLength(1)
    expect(await verifyAccessKey((issued.body as { key: string }).key, f.records[0]!.keyHash)).toBe(true)
    expect((await runTabAction(request('revoke', 5), f.deps(), now)).body).toEqual({ revoked: 1 })
    expect(f.records[0]!.status).toBe('revoked')
  })
  it('перепроверяет роль при выдаче, если её сняли после открытия списка', async () => {
    const f = fixture()
    expect((await runTabAction(request('list'), f.deps(), now)).body).toMatchObject({ contacts: [{ id: 5 }] })
    f.removeRole()
    expect((await runTabAction(request('issue', 5), f.deps(), now)).status).toBe(409)
    expect(f.write).not.toHaveBeenCalled()
  })
  it('не выдаёт доступ ни при дубле, ни при недоступности 1С', async () => {
    const duplicate = fixture({ duplicate: true })
    expect((await runTabAction(request('list'), duplicate.deps(), now)).body).toMatchObject({ contacts: [] })
    expect((await runTabAction(request('issue', 5), duplicate.deps(), now)).status).toBe(409)
    expect(duplicate.write).not.toHaveBeenCalled()
    const outage = fixture({ outage: true })
    expect((await runTabAction(request('list'), outage.deps(), now)).body).toMatchObject({ contacts: [], roleUnavailable: true })
    expect((await runTabAction(request('issue', 5), outage.deps(), now)).status).toBe(503)
    expect(outage.write).not.toHaveBeenCalled()
  })
})
