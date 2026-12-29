/** Ограничение выдачи ключей ролью 1С: ошибки 1С не превращаем в разрешение. */
import type { AccessDirectory, B24Call, CompanyInfo } from '../services/b24Access'
import { contactOnecGuid } from '../services/onecContactRole'
import type { OnecApi } from '../services/onec'
import { useAccessDirectory, useB24Call } from './b24'
import { readServerEnv } from './env'
import { useOnec } from './onec'

export type RoleAccessDirectory = AccessDirectory & { eligibleContactIds?: (companyId: number, contactIds: number[]) => Promise<number[]> }

export function roleAccessDirectory(base: AccessDirectory, deps: { roleGuid: string, call: B24Call, onec: () => OnecApi }): RoleAccessDirectory {
  if (!deps.roleGuid) return base
  // Кэш только на один запрос: дубли проверяем по всем контактам компании; при выдаче запрашиваем заново.
  const links = new Map<number, Promise<Map<number, string | null>>>()
  const roles = new Map<string, Promise<Set<string>>>()
  function roleContacts(partnerGuid: string): Promise<Set<string>> {
    let pending = roles.get(partnerGuid)
    if (!pending) {
      const onec = deps.onec()
      if (!onec.roleContactGuids) throw new Error('1C contact role check unavailable')
      pending = onec.roleContactGuids(partnerGuid, deps.roleGuid).then(ids => new Set(ids))
      roles.set(partnerGuid, pending)
    }
    return pending
  }
  function contactLinks(companyId: number): Promise<Map<number, string | null>> {
    let pending = links.get(companyId)
    if (!pending) {
      pending = (async () => {
        const rows = await deps.call('crm.company.contact.items.get', { id: companyId })
        if (!Array.isArray(rows) || rows.length > 50) throw new Error('CRM contact links unavailable or too many')
        const ids: number[] = []
        for (const row of rows) {
          if (!row || typeof row !== 'object') throw new Error('CRM contact link invalid')
          const id = Number((row as { CONTACT_ID?: unknown }).CONTACT_ID)
          if (!Number.isSafeInteger(id) || id <= 0) throw new Error('CRM contact link invalid')
          if (!ids.includes(id)) ids.push(id)
        }
        const result = new Map<number, string | null>()
        for (const id of ids) {
          const contact = await deps.call('crm.contact.get', { id })
          if (!contact || typeof contact !== 'object' || Array.isArray(contact)) throw new Error('CRM contact unavailable')
          const item = contact as Record<string, unknown>
          if (Number(item.ID) !== id) throw new Error('CRM contact identity mismatch')
          result.set(id, contactOnecGuid(item))
        }
        return result
      })()
      links.set(companyId, pending)
    }
    return pending
  }
  const companies = new Map<number, Promise<CompanyInfo | null>>()
  function companyInfo(companyId: number): Promise<CompanyInfo | null> {
    let pending = companies.get(companyId)
    if (!pending) {
      pending = base.getCompany(companyId).then((company) => {
        if (company && company.id !== companyId) throw new Error('CRM company identity mismatch')
        return company
      })
      companies.set(companyId, pending)
    }
    return pending
  }
  async function eligibleContactIds(companyId: number, contactIds: number[]): Promise<number[]> {
    const company = await companyInfo(companyId)
    if (!company?.onecGuid) return []
    const contacts = await contactLinks(companyId)
    const counts = new Map<string, number>()
    for (const guid of contacts.values()) if (guid) counts.set(guid, (counts.get(guid) ?? 0) + 1)
    const unique = contactIds.filter((id) => {
      const guid = contacts.get(id)
      return !!guid && counts.get(guid) === 1
    })
    if (!unique.length) return []
    const roleIds = await roleContacts(company.onecGuid)
    return unique.filter(id => roleIds.has(contacts.get(id)!))
  }
  return {
    ...base,
    getCompany: companyInfo,
    eligibleContactIds,
    async upsertAccess(contactId, companyId, keyHash, expiresAt) {
      if (!base.upsertAccessFull) throw new Error('Full access write unavailable')
      return base.upsertAccessFull(contactId, companyId, keyHash, expiresAt)
    },
    async revokeAccess(contactId, companyId) {
      if (!base.revokeAccessFull) throw new Error('Full access revoke unavailable')
      return base.revokeAccessFull(contactId, companyId)
    },
    async contactInCompany(contactId, companyId) {
      if (!await base.contactInCompany(contactId, companyId)) return false
      return (await eligibleContactIds(companyId, [contactId])).includes(contactId)
    },
  }
}

/** Справочник для выдачи и списка; существующие сеансы и отзыв не меняем. */
export function useRoleAccessDirectory(): RoleAccessDirectory {
  const base = useAccessDirectory()
  const roleGuid = readServerEnv().onecAccessRoleGuid
  return roleAccessDirectory(base, { roleGuid, call: (method, params) => useB24Call()(method, params), onec: () => useOnec() })
}