/** Ограничение выдачи ключей ролью 1С: ошибки 1С не превращаем в разрешение. */
import type { AccessDirectory, B24Call } from '../services/b24Access'
import { contactOnecGuid } from '../services/onecContactRole'
import type { OnecApi } from '../services/onec'
import { useAccessDirectory, useB24Call } from './b24'
import { readServerEnv } from './env'
import { useOnec } from './onec'

export function roleAccessDirectory(base: AccessDirectory, deps: { roleGuid: string, call: B24Call, onec: () => OnecApi }): AccessDirectory {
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
  return {
    ...base,
    async contactInCompany(contactId, companyId) {
      if (!await base.contactInCompany(contactId, companyId)) return false
      const company = await base.getCompany(companyId)
      if (!company?.onecGuid) return false
      const contacts = await contactLinks(companyId)
      const guid = contacts.get(contactId)
      if (!guid || [...contacts.values()].filter(value => value === guid).length !== 1) return false
      return (await roleContacts(company.onecGuid)).has(guid)
    },
  }
}

/** Справочник для выдачи и списка; существующие сеансы и отзыв не меняем. */
export function useRoleAccessDirectory(): AccessDirectory {
  const base = useAccessDirectory()
  const roleGuid = readServerEnv().onecAccessRoleGuid
  return roleAccessDirectory(base, { roleGuid, call: (method, params) => useB24Call()(method, params), onec: () => useOnec() })
}