/** Проверка роли контактного лица 1С перед выдачей доступа в кабинет. */
import { z } from 'zod'
import { ONEC_ORIGINATOR } from '../../shared/onecLink'
import { assertGuid, EMPTY_REF, type ODataClient } from './onecOdata'
import { OnecError } from './onec'

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
const roleRow = z.object({ РольКонтактногоЛица_Key: z.string().regex(GUID) })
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

/** Только точный контакт нужного партнёра с действующей связью и явно заданной ролью. */
export async function onecContactHasRole(
  client: Pick<ODataClient, 'list'>,
  input: { partnerGuid: string, contactGuid: string, roleGuid: string, today: string },
): Promise<boolean> {
  const partner = assertGuid(input.partnerGuid).toLowerCase()
  const contact = assertGuid(input.contactGuid).toLowerCase()
  const role = assertGuid(input.roleGuid).toLowerCase()
  if ([partner, contact, role].includes(EMPTY_REF)) throw new OnecError('contract', '1C contact role: empty reference')
  const rows = await client.list<unknown>('Catalog_КонтактныеЛицаПартнеров', {
    $select: 'Ref_Key,Owner_Key,DeletionMark,ДатаРегистрацииСвязи,ДатаПрекращенияСвязи,РолиКонтактногоЛица',
    $filter: `Ref_Key eq guid'${contact}' and Owner_Key eq guid'${partner}'`,
    $top: 2,
  }, undefined, true)
  if (rows.length === 0) return false
  if (rows.length !== 1) throw new OnecError('contract', '1C contact role: ambiguous contact')
  const parsed = contactRow.safeParse(rows[0])
  if (!parsed.success) throw new OnecError('contract', '1C contact role: invalid response')
  const row = parsed.data
  if (row.Ref_Key.toLowerCase() !== contact || row.Owner_Key.toLowerCase() !== partner) throw new OnecError('contract', '1C contact role: filter mismatch')
  const from = dateLimit(row.ДатаРегистрацииСвязи)
  const to = dateLimit(row.ДатаПрекращенияСвязи)
  if (row.DeletionMark || (from && from > input.today) || (to && to < input.today)) return false
  return row.РолиКонтактногоЛица.some(r => r.РольКонтактногоЛица_Key.toLowerCase() === role)
}