import { describe, expect, it, vi } from 'vitest'
import type { AccessDirectory, B24Call } from '../server/services/b24Access'
import { roleAccessDirectory } from '../server/utils/roleAccess'
import { issueAccessKey } from '../server/utils/accessAdmin'

const G = (n: number) => `00000000-0000-0000-0000-${String(n).padStart(12, '0')}`
function setup(opts: { duplicate?: boolean, role?: boolean, fail?: boolean, wrongId?: boolean, badLink?: boolean } = {}) {
  const base = {
    contactInCompany: vi.fn(async () => true),
    getCompany: vi.fn(async () => ({ id: 7, title: 'Точка', onecGuid: G(1), assignedById: 1 })),
    upsertAccess: vi.fn(async () => 77),
    upsertAccessFull: vi.fn(async () => 77),
    revokeAccessFull: vi.fn(async () => 1),
  } as unknown as AccessDirectory
  const call: B24Call = vi.fn(async (method, params) => {
    if (method === 'crm.company.contact.items.get') return opts.badLink ? [{ CONTACT_ID: 'bad' }] : opts.duplicate ? [{ CONTACT_ID: 5 }, { CONTACT_ID: 6 }] : [{ CONTACT_ID: 5 }]
    if (method === 'crm.contact.get') return { ID: opts.wrongId ? 99 : params.id, ORIGINATOR_ID: 'ONE_C', ORIGIN_ID: Number(params.id) === 5 ? `CL_${G(2)}` : G(2) }
    throw new Error('unexpected method')
  })
  const roleContactGuids = vi.fn(async () => { if (opts.fail) throw new Error('1C unavailable'); return (opts.role ?? true) ? [G(2)] : [] })
  const dir = roleAccessDirectory(base, { roleGuid: G(3), call, onec: () => ({ roleContactGuids }) as never })
  return { dir, base, call, roleContactGuids }
}

describe('выдача ключа с ролью 1С', () => {
  it('проверяет принадлежность, точную роль и выдаёт ключ только разрешённому контакту', async () => {
    const s = setup()
    expect(await issueAccessKey(s.dir, { contactId: 5, companyId: 7 })).toMatchObject({ ok: true, accessId: 77 })
    expect(s.roleContactGuids).toHaveBeenCalledWith(G(1), G(3))
    expect(s.base.upsertAccessFull).toHaveBeenCalledTimes(1)
    const denied = setup({ role: false })
    expect(await issueAccessKey(denied.dir, { contactId: 5, companyId: 7 })).toEqual({ ok: false, error: 'contact_not_in_company' })
    expect(denied.base.upsertAccessFull).not.toHaveBeenCalled()
  })
  it('ошибочная компания или чужая связь не разрешают выдачу', async () => {
    const wrong = setup()
    wrong.base.getCompany = async () => ({ id: 8, title: 'Другая', onecGuid: G(1), assignedById: 1 })
    await expect(issueAccessKey(wrong.dir, { contactId: 5, companyId: 7 })).rejects.toThrow('company identity mismatch')
    expect(wrong.base.upsertAccessFull).not.toHaveBeenCalled()
    const unlinked = setup()
    unlinked.base.contactInCompany = async () => false
    expect(await issueAccessKey(unlinked.dir, { contactId: 5, companyId: 7 })).toEqual({ ok: false, error: 'contact_not_in_company' })
    expect(unlinked.roleContactGuids).not.toHaveBeenCalled()
  })
  it('повреждённые связи или неверный ID карточки CRM не разрешают выдачу', async () => {
    for (const opts of [{ wrongId: true }, { badLink: true }]) {
      const s = setup(opts)
      await expect(issueAccessKey(s.dir, { contactId: 5, companyId: 7 })).rejects.toThrow()
      expect(s.base.upsertAccessFull).not.toHaveBeenCalled()
    }
  })
  it('дубликат связи не позволяет выдать ключ ни одной карточке', async () => {
    const s = setup({ duplicate: true })
    expect(await issueAccessKey(s.dir, { contactId: 5, companyId: 7 })).toEqual({ ok: false, error: 'contact_not_in_company' })
    expect(s.roleContactGuids).not.toHaveBeenCalled()
    expect(s.base.upsertAccessFull).not.toHaveBeenCalled()
  })
  it('административный отзыв использует полный список и не зависит от 1С', async () => {
    const s = setup({ fail: true })
    expect(await s.dir.revokeAccess(5, 7)).toBe(1)
    expect(s.base.revokeAccessFull).toHaveBeenCalledWith(5, 7)
    expect(s.roleContactGuids).not.toHaveBeenCalled()
  })
  it('сбой 1С запрещает выдачу; старый режим сохраняется до настройки роли', async () => {
    const s = setup({ fail: true })
    await expect(issueAccessKey(s.dir, { contactId: 5, companyId: 7 })).rejects.toThrow('1C unavailable')
    expect(s.base.upsertAccessFull).not.toHaveBeenCalled()
    const plain = roleAccessDirectory(s.base, { roleGuid: '', call: s.call, onec: () => { throw new Error('not called') } })
    expect(plain).toBe(s.base)
  })
})