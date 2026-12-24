/** Проверка роли контактного лица 1С перед выдачей доступа в кабинет. */
import { z } from 'zod'
import { ONEC_ORIGINATOR } from '../../shared/onecLink'
import { assertGuid, EMPTY_REF, type ODataClient } from './onecOdata'
import { OnecError } from './onec'

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const roleRow = z.object({ Ref_Key: z.string().regex(GUID), РольКонтактногоЛица_Key: z.string().regex(GUID) })
const contactRow = z.object({
  Ref_Key: z.string().regex(GUID),
  Owner_Key: z.string().regex(GUID),
  DeletionMark: z.boolean(),
  ДатаРегистрацииСвязи: z.string(),
  ДатаПрекращенияСвязи: z.string(),
  РолиКонтактногоЛица: z.array(roleRow),
})

/** Идентификатор обмена контакта: только 1С, с историческим префиксом CL_ или без него. */
export function contactOnecGuid(contact: Record<string, unknown>): string | null {
  if (contact.ORIGINATOR_ID !== ONEC_ORIGINATOR) return null
  const id = String(contact.ORIGIN_ID ?? '').trim().replace(/^CL_/i, '')
  return GUID.test(id) && id.toLowerCase() !== EMPTY_REF ? id.toLowerCase() : null
}

/** Даты 1С: пустая дата 0001-01-01 означает отсутствие ограничения. */
function dateLimit(value: string): string | null {
  if (/^0001-01-01(?:T.*)?$/.test(value)) return null
  if (!/^\d{4}-\d{2}-\d{2}(?:T.*)?$/.test(value)) throw new OnecError('contract', '1C contact role: invalid date')
  const date = value.slice(0, 10)
  const parsed = new Date(`${date}T00:00:00Z`)
  if (!Number.isFinite(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) throw new OnecError('contract', '1C contact role: invalid date')
  return date
}

/** Список контактов партнёра с действующей ролью; страницы ограничены и проверяются целиком. */
export async function onecContactsWithRole(
  client: Pick<ODataClient, 'list'>,
  input: { partnerGuid: string, roleGuid: string, today: string },
): Promise<string[]> {
  const partner = assertGuid(input.partnerGuid).toLowerCase()
  const role = assertGuid(input.roleGuid).toLowerCase()
  if ([partner, role].includes(EMPTY_REF)) throw new OnecError('contract', '1C contact role: empty reference')
  const pageSize = 100
  const maxPages = 20
  const seen = new Set<string>()
  const eligible: string[] = []
  for (let page = 0; page < maxPages; page++) {
    const rows = await client.list<unknown>('Catalog_КонтактныеЛицаПартнеров', {
      $select: 'Ref_Key,Owner_Key,DeletionMark,ДатаРегистрацииСвязи,ДатаПрекращенияСвязи,РолиКонтактногоЛица',
      $filter: `Owner_Key eq guid'${partner}'`,
      $orderby: 'Ref_Key',
      $top: pageSize,
      $skip: page * pageSize,
    }, undefined, true)
    if (rows.length > pageSize) throw new OnecError('contract', '1C contact role: oversized page')
    for (const raw of rows) {
      const parsed = contactRow.safeParse(raw)
      if (!parsed.success) throw new OnecError('contract', '1C contact role: invalid response')
      const row = parsed.data
      const contact = row.Ref_Key.toLowerCase()
      if (row.Owner_Key.toLowerCase() !== partner || contact === EMPTY_REF || seen.has(contact)) throw new OnecError('contract', '1C contact role: filter or identity mismatch')
      if (row.РолиКонтактногоЛица.some(r => r.Ref_Key.toLowerCase() !== contact)) throw new OnecError('contract', '1C contact role: nested identity mismatch')
      seen.add(contact)
      const from = dateLimit(row.ДатаРегистрацииСвязи)
      const to = dateLimit(row.ДатаПрекращенияСвязи)
      if (!row.DeletionMark && (!from || from <= input.today) && (!to || to >= input.today) && row.РолиКонтактногоЛица.some(r => r.РольКонтактногоЛица_Key.toLowerCase() === role)) eligible.push(contact)
    }
    if (rows.length < pageSize) return eligible
  }
  throw new OnecError('contract', '1C contact role: too many pages')
}