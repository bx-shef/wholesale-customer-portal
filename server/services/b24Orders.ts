/**
 * Заявки ЛК в CRM коробки (docs/spec.md §4, задача 2795): сделка клиента в воронке А_ФЕРМЕРЫ или
 * В_ФЕРМЕРЫ с товарами (какую занять — `chooseDeal`), дело менеджеру «Обработать заявку из ЛК»,
 * ближайший «Заказать звонок» — делом ответственному за компанию.
 * Транспорт — `call(method, params)` (B24Hook), в тестах — подделка.
 */
import { sameDealRows, type SyncedDealRow } from '../../shared/dealRowsFromOnec'
import { chooseDeal, FEEDER_FUNNELS, isKeyDeal, KEY_DEAL_ORIGIN, LK_ORIGINATOR, FUNNEL_A, FUNNEL_B, initialStage, LEGACY_FUNNEL, stageByRole, stageCategory, type ClientDeal, type FunnelStage } from '../../shared/dealFunnels'
import { lineAmounts, sumMoney } from '../../shared/vat'
import { isNotFound, type B24Call } from './b24Access'

export class DealRowsMismatchError extends Error {
  override name = 'DealRowsMismatchError'
}

/** Источник сделок ЛК: по паре ORIGINATOR_ID + ORIGIN_ID повторная отправка находит уже созданную. */
export const DEAL_ORIGINATOR = LK_ORIGINATOR

/** Стадия воронки; `unknown` — семантика, которую мы не знаем: по такой стадии заказ не создаём. */
export type DealStage = FunnelStage

/** `price` — цена без НДС (прайс 1С), `vatRate` — ставка в процентах. */
export interface DealRow { name: string, price: number, qty: number, unit: string, vatRate: number }

export interface DealInput {
  requestId: string
  companyId: number
  contactId: number
  title: string
  comments: string
  total: number
  currency: string
  rows: DealRow[]
}

/** Воронки по названию: А_ФЕРМЕРЫ обязательна, прочих может не быть. */
export interface FunnelIds { a: number, b: number | null, feeders: number[], legacy: number | null }

const stageEntity = (categoryId: number) => (categoryId === 0 ? 'DEAL_STAGE' : `DEAL_STAGE_${categoryId}`)

/** Поля сделки клиента — по названию: коды пользовательских полей у портала свои (ТЗ 08.12.2026). */
export const DEAL_FIELD_REASON = 'Причина отказа'
export const REASON_CANCELLED_IN_1C = 'Отменен менеджером в 1С'
export const DEAL_FIELD_PAYMENT_DUE = 'Дата последнего платежа'

/** Что дописать в сделку вместе со стадией: причину отказа «из 1С» и дату платежа по остатку. */
export interface DealExtras { cancelledIn1C?: boolean, paymentDue?: string | null, expectedOriginId?: string, expectedCompanyId?: number, expectedCurrency?: string, expectedStageId?: string, expectedRows?: SyncedDealRow[] }

/** Окно создания копии роботом от закрытия нашей сделки (`movedTime`): робот копирует за секунды. */
export const COPY_BEFORE_MS = 60_000
export const COPY_AFTER_MS = 10 * 60_000

/** `ГГГГ-ММ-ДДTЧЧ:ММ:СС+00:00` — фильтр даты портала, без миллисекунд. */
export const b24Time = (ms: number) => `${new Date(ms).toISOString().slice(0, 19)}+00:00`

/** Сколько живут воронки и стадии в памяти: правку воронок администратором подхватываем без рестарта. */
export const FUNNEL_TTL_MS = 10 * 60_000

export interface B24OrdersOptions {
  /** Часы для кэша, в тестах — подделка. */
  now?: () => number
  /** Сделки, которые по решению владельца нельзя изменять. */
  protectedDealIds?: ReadonlySet<number>
}

const validDealAmount = (value: unknown) => (typeof value === 'number' || (typeof value === 'string' && value.trim() !== '')) && Number.isFinite(Number(value)) && Number(value) >= 0

export function createB24Orders(rawCall: B24Call, opts: B24OrdersOptions = {}) {
  const call: B24Call = async (method, params) => {
    const fields = params.fields && typeof params.fields === 'object' ? params.fields as Record<string, unknown> : {}
    let dealId = 0
    if (method === 'crm.item.update' && Number(params.entityTypeId) === 2) dealId = Number(params.id)
    if (method === 'crm.deal.productrows.set') dealId = Number(params.id)
    if (method === 'crm.timeline.comment.add' && String(fields.ENTITY_TYPE ?? '').toLowerCase() === 'deal') dealId = Number(fields.ENTITY_ID)
    if (method === 'crm.activity.todo.add' && Number(params.ownerTypeId) === 2) dealId = Number(params.ownerId)
    if (dealId && opts.protectedDealIds?.has(dealId)) throw new Error('CRM deal is protected from changes')
    return rawCall(method, params)
  }
  const clock = opts.now ?? Date.now
  // Кэш с TTL; ошибка не кэшируется: после правки воронок следующий вызов найдёт их заново.
  const cached = <T>(load: () => Promise<T>) => {
    let cur: { p: Promise<T>, at: number } | undefined
    return () => {
      if (cur && clock() - cur.at < FUNNEL_TTL_MS) return cur.p
      const p = load().catch((e) => {
        if (cur?.p === p) cur = undefined
        throw e
      })
      cur = { p, at: clock() }
      return p
    }
  }

  // Заявки одной компании — по очереди: две разом заняли бы одну сделку клиента. Процесс ЛК один.
  const queues = new Map<number, Promise<unknown>>()
  const serial = <T>(companyId: number, run: () => Promise<T>): Promise<T> => {
    const prev = queues.get(companyId) ?? Promise.resolve()
    const next = prev.catch(() => {}).then(run)
    const tail = next.catch(() => {})
    queues.set(companyId, tail)
    void tail.then(() => {
      if (queues.get(companyId) === tail) queues.delete(companyId)
    })
    return next
  }

  const getFunnels = cached(async (): Promise<FunnelIds> => {
    const { categories } = await call('crm.category.list', { entityTypeId: 2 }) as { categories: { id: number, name: string }[] }
    const id = (name: string) => {
      const c = categories.find(x => x.name.trim() === name)
      return c ? Number(c.id) : null
    }
    const a = id(FUNNEL_A)
    if (a === null) throw new Error(`Deal category «${FUNNEL_A}» not found`)
    return { a, b: id(FUNNEL_B), feeders: FEEDER_FUNNELS.map(id).filter((x): x is number => x !== null), legacy: id(LEGACY_FUNNEL) }
  })

  const loadStages = async (categoryId: number): Promise<DealStage[]> => {
    const rows = await call('crm.status.list', { filter: { ENTITY_ID: stageEntity(categoryId) }, order: { SORT: 'ASC' } }) as Record<string, unknown>[]
    return rows.map((r) => {
      const extra = (r.EXTRA ?? {}) as Record<string, unknown>
      const sem = String(r.SEMANTICS ?? extra.SEMANTICS ?? '').toLowerCase()
      // Рабочая стадия у портала — пустая семантика или «P»/«process»; всё прочее незнакомое — unknown.
      const semantics: DealStage['semantics'] = sem === 's' || sem === 'success' ? 'success' : sem === 'f' || sem === 'failure' ? 'failure' : sem === '' || sem === 'p' || sem === 'process' ? 'process' : 'unknown'
      return { id: String(r.STATUS_ID), name: String(r.NAME ?? ''), sort: Number(r.SORT ?? 0), semantics, categoryId }
    }).sort((x, y) => x.sort - y.sort)
  }

  const getStages = cached(async () => {
    const f = await getFunnels()
    const cats = [f.a, f.b, f.legacy].filter((x): x is number => x !== null)
    return (await Promise.all(cats.map(loadStages))).flat()
  })

  // Стадии прочих воронок — по требованию: сделку заявки менеджер мог унести в чужую воронку.
  const otherStages = new Map<number, () => Promise<DealStage[]>>()
  const stagesOf = (categoryId: number) => {
    if (!otherStages.has(categoryId)) otherStages.set(categoryId, cached(() => loadStages(categoryId)))
    return otherStages.get(categoryId)!()
  }

  // Коды полей «Причина отказа» (и значения «Отменен менеджером в 1С») и «Дата последнего платежа».
  // Нет поля или значения — null: заявка идёт, поле не пишем, в журнале одна строка за загрузку.
  const getDealFields = cached(async () => {
    const { fields } = await call('crm.item.fields', { entityTypeId: 2 }) as { fields: Record<string, { title?: string, type?: string, items?: { ID: string | number, VALUE: string }[] }> }
    const norm = (v: string) => v.trim().toLowerCase().replace(/ё/g, 'е')
    // Два поля с одним названием — не гадаем, какое: не пишем ни в одно.
    const byTitle = (title: string) => {
      const hits = Object.entries(fields).filter(([, f]) => norm(f.title ?? '') === norm(title))
      return hits.length === 1 ? hits[0] : undefined
    }
    const reason = byTitle(DEAL_FIELD_REASON)
    const value = reason?.[1].items?.find(i => norm(String(i.VALUE)) === norm(REASON_CANCELLED_IN_1C))
    const due = byTitle(DEAL_FIELD_PAYMENT_DUE)
    const out = {
      reason: reason && value ? { key: reason[0], value: Number(value.ID) } : null,
      paymentDue: due && due[1].type === 'date' ? due[0] : null,
    }
    if (!out.reason) console.error(`[b24] deal field «${DEAL_FIELD_REASON}» with «${REASON_CANCELLED_IN_1C}» not found or ambiguous`)
    if (!out.paymentDue) console.error(`[b24] deal date field «${DEAL_FIELD_PAYMENT_DUE}» not found or ambiguous`)
    return out
  })

  const extraFields = async (x: DealExtras): Promise<Record<string, unknown>> => {
    if (!x.cancelledIn1C && !x.paymentDue) return {}
    // Сбой чтения полей не держит стадию: она главнее причины и даты.
    const f = await getDealFields().catch((e: unknown) => {
      console.error(`[b24] crm.item.fields failed: ${e instanceof Error ? e.name : 'error'}`)
      return { reason: null, paymentDue: null }
    })
    return {
      ...(x.cancelledIn1C && f.reason ? { [f.reason.key]: f.reason.value } : {}),
      ...(x.paymentDue && f.paymentDue ? { [f.paymentDue]: x.paymentDue } : {}),
    }
  }

  const getMeasures = cached(async () => {
    const measures: Array<{ ID?: string | number, CODE?: string | number, SYMBOL_RUS?: string, MEASURE_TITLE?: string }> = []
    let previous = 0
    for (let start = 0; start < 10000; start += 50) {
      const page = await call('crm.measure.list', { order: { ID: 'ASC' }, select: ['ID', 'CODE', 'SYMBOL_RUS', 'MEASURE_TITLE'], start }) as typeof measures
      if (!Array.isArray(page)) throw new Error('CRM measures unavailable')
      measures.push(...page)
      if (page.length < 50) break
      const last = Number(page[page.length - 1]?.ID)
      if (!Number.isSafeInteger(last) || last <= previous || start + 50 >= 10000) throw new Error('CRM measures pagination invalid')
      previous = last
    }
    return measures
  })

  /** Строки товаров сделки «название, количество, цена» по порядку — отпечаток для поиска копии. */
  const rowsOf = async (dealId: number) => {
    const rows = await call('crm.deal.productrows.get', { id: dealId }) as { PRODUCT_NAME?: string, QUANTITY?: number | string, PRICE?: number | string }[]
    const list = rows.map(r => [String(r.PRODUCT_NAME ?? '').trim(), Number(r.QUANTITY ?? 0), Number(r.PRICE ?? 0)] as const)
    return { list, key: list.length ? JSON.stringify([...list].sort()) : '' }
  }

  /** Закрытая сделка безопасна после окна робота, если рядом нет незавершённой копии. */
  const rowsWriteSafe = async (dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<boolean | null> => {
    const deal = await getDeal(dealId)
    if (!deal || deal.originatorId !== DEAL_ORIGINATOR || deal.originId !== requestId || Number(deal.companyId) !== expected.companyId || deal.currencyId !== expected.currency) return null
    const semantic = String(deal.stageSemanticId ?? '')
    if (semantic === 'P') return true
    if (semantic !== 'S' && semantic !== 'F') return null
    const moved = Date.parse(String(deal.movedTime ?? ''))
    if (!Number.isFinite(moved) || clock() - moved < 60 * 60_000) return false
    const categoryId = Number(deal.categoryId)
    const base = stageByRole(await getStages(), categoryId, 'base')
    // Если в прежней воронке нет «Базы клиентов», проверяем открытые сделки компании на всех стадиях.
    if (!base && (await getFunnels()).legacy !== categoryId) return false
    const from = moved - COPY_BEFORE_MS
    const to = moved + COPY_AFTER_MS
    let previousId = 0
    for (let start = 0; start < 10000; start += 50) {
      const candidates = await call('crm.deal.list', {
        filter: { COMPANY_ID: expected.companyId, CATEGORY_ID: categoryId, ...(base ? { STAGE_ID: base.id } : {}), CLOSED: 'N', '>=DATE_CREATE': b24Time(from), '<=DATE_CREATE': b24Time(to) },
        select: ['ID', 'COMPANY_ID', 'CATEGORY_ID', 'STAGE_ID', 'CLOSED', 'DATE_CREATE', 'OPPORTUNITY'],
        order: { ID: 'ASC' }, start,
      }) as Array<Record<string, unknown>>
      if (!Array.isArray(candidates)) throw new Error('CRM copy candidates unavailable')
      for (const row of candidates) {
        const id = Number(row.ID)
        const created = Date.parse(String(row.DATE_CREATE ?? ''))
        if (!Number.isSafeInteger(id) || id <= 0 || !Number.isFinite(created)
          || row.COMPANY_ID === undefined || row.COMPANY_ID === null || row.CATEGORY_ID === undefined || row.CATEGORY_ID === null
          || row.STAGE_ID === undefined || row.STAGE_ID === null || row.CLOSED === undefined || row.CLOSED === null
          || row.OPPORTUNITY === undefined || row.OPPORTUNITY === null || String(row.OPPORTUNITY).trim() === '') return false
        if (id === dealId || Number(row.COMPANY_ID) !== expected.companyId || Number(row.CATEGORY_ID) !== categoryId || (base && String(row.STAGE_ID) !== base.id) || row.CLOSED !== 'N' || created < from || created > to) continue
        const amount = Number(row.OPPORTUNITY)
        if (!Number.isFinite(amount) || amount < 0 || Math.round(amount * 100) !== 0 || (await rowsOf(id)).key) return false
      }
      if (candidates.length < 50) {
        const latest = await getDeal(dealId)
        return !!latest && latest.originatorId === DEAL_ORIGINATOR && latest.originId === requestId
          && Number(latest.companyId) === expected.companyId && latest.currencyId === expected.currency
          && Number(latest.categoryId) === categoryId && String(latest.stageSemanticId ?? '') === semantic
          && String(latest.movedTime ?? '') === String(deal.movedTime ?? '')
      }
      const lastId = Number(candidates[candidates.length - 1]?.ID)
      if (!Number.isSafeInteger(lastId) || lastId <= previousId) return false
      previousId = lastId
    }
    return false
  }

  const activityStage = async (categoryId: number) => {
    const st = stageByRole(await getStages(), categoryId, 'activity')
    if (!st) throw new Error(`Deal category ${categoryId} has no stage «Проявил активность»`)
    return st.id
  }

  /** Открытые сделки компании в воронках клиентов (фермеры и «питающие»). */
  const openDeals = async (companyId: number): Promise<ClientDeal[]> => {
    const f = await getFunnels()
    const cats = new Set([f.a, ...(f.b === null ? [] : [f.b]), ...f.feeders])
    const rows = await call('crm.deal.list', {
      filter: { COMPANY_ID: companyId, CLOSED: 'N' },
      select: ['ID', 'COMPANY_ID', 'CATEGORY_ID', 'STAGE_ID', 'ORIGINATOR_ID', 'ORIGIN_ID', 'OPPORTUNITY', 'CLOSED'],
    }) as Record<string, unknown>[]
    // Фильтр перепроверяем по ответу: портал мог его проигнорировать.
    return rows
      .filter(r => Number(r.COMPANY_ID) === companyId && r.CLOSED !== 'Y' && cats.has(Number(r.CATEGORY_ID)))
      .map(r => ({ id: Number(r.ID), categoryId: Number(r.CATEGORY_ID), stageId: String(r.STAGE_ID ?? ''), originatorId: String(r.ORIGINATOR_ID ?? ''), opportunity: Number(r.OPPORTUNITY ?? 0) || 0, originId: String(r.ORIGIN_ID ?? '') }))
  }

  /** Сделка целиком (`crm.item.get`); нет — null. */
  const getDeal = async (id: number): Promise<Record<string, unknown> | null> => {
    try {
      const { item } = await call('crm.item.get', { entityTypeId: 2, id }) as { item?: Record<string, unknown> }
      return item ?? null
    }
    catch (e) {
      if (isNotFound(e)) return null
      throw e
    }
  }

  const assigneeOf = async (entityTypeId: number, id: number): Promise<number | null> => {
    try {
      const { item } = await call('crm.item.get', { entityTypeId, id }) as { item?: { assignedById?: number | string } }
      return Number(item?.assignedById) || null
    }
    catch (e) {
      if (isNotFound(e)) return null
      throw e
    }
  }

  /** Новая сделка — ответственному за компанию. */
  const newDeal = async (fields: Record<string, unknown>, companyId: number) => {
    const assignee = await assigneeOf(4, companyId)
    const id = Number(await call('crm.deal.add', { fields: { ...fields, COMPANY_ID: companyId, ...(assignee ? { ASSIGNED_BY_ID: assignee } : {}) } }))
    if (!id) throw new Error('crm.deal.add returned no id')
    return id
  }

  /** Дело с напоминанием сразу, срок — через час. */
  const todo = async (input: { ownerTypeId: number, ownerId: number, responsibleId: number | null, title: string, description: string, now?: Date }) => {
    const deadline = new Date((input.now ?? new Date()).getTime() + 60 * 60_000).toISOString()
    const result = await call('crm.activity.todo.add', {
      ownerTypeId: input.ownerTypeId,
      ownerId: input.ownerId,
      deadline,
      title: input.title,
      description: input.description,
      ...(input.responsibleId ? { responsibleId: input.responsibleId } : {}),
      pingOffsets: [0],
    }) as { id?: number } | number
    return typeof result === 'number' ? result : Number(result?.id ?? 0)
  }

  /**
   * Хвост заявки на уже помеченной сделке: товары, комментарий занятой сделке (своя новая несёт
   * текст в `COMMENTS`), дело. Сбой товаров или комментария — исключение, повтор доделает; дело
   * идёт последним и заявку не роняет: сделка уже на стадии, менеджер её увидит.
   */
  const finish = async (dealId: number, input: DealInput, reused: boolean) => {
    await call('crm.deal.productrows.set', { id: dealId, rows: productRows(input.rows) })
    if (reused) await call('crm.timeline.comment.add', { fields: { ENTITY_ID: dealId, ENTITY_TYPE: 'deal', COMMENT: `${input.title}\n${input.comments}` } })
    try {
      await todo({ ownerTypeId: 2, ownerId: dealId, responsibleId: await assigneeOf(2, dealId), title: 'Обработать заявку из ЛК', description: input.title })
    }
    catch (e) {
      console.error(`[b24] todo for deal ${dealId}: ${(e as Error).name}`)
    }
  }

  return {
    /**
     * Сделка под заявку с товарами: занимает сделку клиента или создаёт новую (`chooseDeal`), ставит
     * на «Проявил активность» и даёт менеджеру дело. Заявки одной компании — по очереди.
     *
     * Повтор с тем же requestId (прошлая попытка упала посередине) находит прежнюю сделку по метке
     * `ORIGIN_ID` и доделывает хвост — товары, комментарий занятой сделке, дело, — но только пока
     * сделка на начальной стадии: взятую менеджером в работу не трогаем.
     */
    createDeal(input: DealInput): Promise<number> {
      return serial(input.companyId, async () => {
        const found = await call('crm.deal.list', {
          filter: { ORIGINATOR_ID: DEAL_ORIGINATOR, ORIGIN_ID: input.requestId },
          select: ['ID', 'ORIGIN_ID'],
        }) as { ID: string, ORIGIN_ID: string }[]
        const existing = Number(found.find(d => d.ORIGIN_ID === input.requestId)?.ID ?? 0)
        if (existing) {
          if (opts.protectedDealIds?.has(existing)) throw new Error('CRM deal is protected from changes')
          const item = await getDeal(existing)
          const stageId = String(item?.stageId ?? '')
          const initial = initialStage(await getStages(), stageCategory(stageId))
          // Своя новая сделка несёт название и комментарий заявки; занятая — свои. Менеджер мог
          // переименовать нашу — тогда совпадёт комментарий: лишней записи в ленте не будет.
          const reused = String(item?.title ?? '') !== input.title && String(item?.comments ?? '') !== input.comments
          if (item && initial?.id === stageId) await finish(existing, input, reused)
          return existing
        }
        // Итог — сумма итогов строк (НДС с суммы строки, как в корзине и 1С), а не цена × количество.
        const opportunity = sumMoney(input.rows.map(r => lineAmounts(r.price, r.qty, r.vatRate).total))
        const choice = chooseDeal((await openDeals(input.companyId)).filter(deal => !opts.protectedDealIds?.has(deal.id)), await getFunnels(), await getStages())
        const stageId = await activityStage(choice.categoryId)
        // Перед записью — свежий взгляд на сделку: метку уже поставил другой источник — не трогаем её.
        const before = choice.kind === 'reuse' ? await getDeal(choice.dealId) : null
        // Свободна — без чужой метки; своя сделка выдачи ключа без товаров тоже свободна.
        // Сделка ключа — только этой компании, своя метка `access-{companyId}` и всё ещё «Проявил активность».
        const keyFree = !!before && isKeyDeal({ originatorId: String(before.originatorId ?? ''), originId: String(before.originId ?? ''), opportunity: Number(before.opportunity ?? 0) || 0 })
          && String(before.originId) === `${KEY_DEAL_ORIGIN}${input.companyId}` && Number(before.companyId) === input.companyId && String(before.stageId) === stageId
        const existingRows = choice.kind === 'reuse' && before ? await call('crm.deal.productrows.get', { id: choice.dealId }) : null
        // Нулевая сумма сама по себе не доказывает, что товарная часть пуста.
        const free = !!before && (!String(before.originatorId ?? '') || keyFree) && Array.isArray(existingRows) && existingRows.length === 0
        if (choice.kind === 'reuse' && !free) console.error(`[b24] deal ${choice.dealId} already taken, creating a new one`)
        if (choice.kind === 'reuse' && free) {
          // Метка ORIGIN_ID — первым же вызовом: сбой дальше повторится на этой сделке, а не на новой.
          await call('crm.item.update', { entityTypeId: 2, id: choice.dealId, fields: { categoryId: choice.categoryId, stageId, originatorId: DEAL_ORIGINATOR, originId: input.requestId, opportunity, currencyId: input.currency } })
          // Перечитываем: метку мог перехватить другой источник между выбором и записью.
          const after = await getDeal(choice.dealId)
          if (String(after?.originId ?? '') === input.requestId) {
            await finish(choice.dealId, input, true)
            return choice.dealId
          }
          console.error(`[b24] deal ${choice.dealId} taken by another source, creating a new one`)
        }
        const dealId = await newDeal({
          TITLE: input.title,
          CATEGORY_ID: choice.categoryId,
          STAGE_ID: stageId,
          CONTACT_IDS: [input.contactId],
          COMMENTS: input.comments,
          OPPORTUNITY: opportunity,
          CURRENCY_ID: input.currency,
          ORIGINATOR_ID: DEAL_ORIGINATOR,
          ORIGIN_ID: input.requestId,
        }, input.companyId)
        await finish(dealId, input, false)
        return dealId
      })
    },

    /**
     * Менеджер выдал доступ, а открытых сделок в воронках клиентов нет — новая в А_ФЕРМЕРЫ на
     * «Проявил активность» (ответ клиента 04.12.2026), с меткой `ORIGIN_ID = access-{companyId}`.
     * Есть — ничего. Вернёт id новой или null.
     */
    ensureClientDeal(companyId: number, title: string): Promise<number | null> {
      return serial(companyId, async () => {
        if ((await openDeals(companyId)).length) return null
        const f = await getFunnels()
        return newDeal({ TITLE: title, CATEGORY_ID: f.a, STAGE_ID: await activityStage(f.a), ORIGINATOR_ID: DEAL_ORIGINATOR, ORIGIN_ID: `${KEY_DEAL_ORIGIN}${companyId}` }, companyId)
      })
    },

    funnels: getFunnels,

    /** Стадии воронок фермеров и прежней воронки — по SORT внутри воронки; кэш — `FUNNEL_TTL_MS`. */
    stages: getStages,

    /** Стадии любой воронки по id — для сделки, унесённой из воронок ЛК. */
    stagesOf,

    /** Стадия сделки; сделки нет — null. */
    async dealStage(dealId: number): Promise<string | null> {
      if (opts.protectedDealIds?.has(dealId)) throw new Error('CRM deal is protected from changes')
      const item = await getDeal(dealId)
      return item?.stageId ? String(item.stageId) : null
    },

    /** Стадия сделки и, по случаю, причина отказа «из 1С» и дата платежа — одной записью. */
    async moveDeal(dealId: number, stageId: string, extras: DealExtras = {}): Promise<void> {
      const fields = await extraFields(extras)
      if (extras.paymentDue && !Object.values(fields).includes(extras.paymentDue)) throw new Error('Payment date field unavailable')
      if (extras.paymentDue || extras.expectedOriginId !== undefined) {
        const deal = await getDeal(dealId)
        if (!deal || deal.originatorId !== DEAL_ORIGINATOR || (extras.expectedOriginId !== undefined && deal.originId !== extras.expectedOriginId)
          || (extras.expectedCompanyId !== undefined && Number(deal.companyId) !== extras.expectedCompanyId)
          || (extras.expectedCurrency !== undefined && deal.currencyId !== extras.expectedCurrency)
          || (extras.expectedStageId !== undefined && deal.stageId !== extras.expectedStageId)) {
          if (extras.expectedCompanyId !== undefined || extras.expectedStageId !== undefined) throw new Error('CRM deal identity or stage changed before update')
          return
        }
      }
      if (extras.expectedRows) {
        const rows = await call('crm.deal.productrows.get', { id: dealId }) as SyncedDealRow[]
        const total = extras.expectedRows.reduce((sum, row) => sum + Math.round(row.PRICE * row.QUANTITY * 100), 0)
        const deal = await getDeal(dealId)
        if (!Array.isArray(rows) || !sameDealRows(extras.expectedRows, rows) || !deal || deal.originatorId !== DEAL_ORIGINATOR
          || deal.originId !== extras.expectedOriginId || Number(deal.companyId) !== extras.expectedCompanyId || deal.currencyId !== extras.expectedCurrency
          || deal.stageId !== extras.expectedStageId || deal.isManualOpportunity !== 'N' || deal.opportunity === null || deal.opportunity === undefined
          || String(deal.opportunity).trim() === '' || !Number.isFinite(Number(deal.opportunity)) || Math.round(Number(deal.opportunity) * 100) !== total) {
          throw new DealRowsMismatchError('CRM rows or deal changed before stage update')
        }
      }
      await call('crm.item.update', { entityTypeId: 2, id: dealId, fields: { stageId, ...fields } })
    },

    /**
     * Дата платежа по остатку в сделку без смены стадии. `written` — дата записана или уже совпадала; `skip` — сделки нет
     * или она уже не наша (метку источника сменили): больше не пишем; `nofield` — поля на портале нет.
     */
    async setPaymentDue(dealId: number, day: string, expectedOriginId?: string, expected?: { companyId: number, currency: string }): Promise<'written' | 'skip' | 'nofield'> {
      if (opts.protectedDealIds?.has(dealId)) return 'skip'
      const fields = await extraFields({ paymentDue: day })
      if (!Object.keys(fields).length) return 'nofield'
      const deal = await getDeal(dealId)
      if (!deal || deal.originatorId !== DEAL_ORIGINATOR || (expectedOriginId !== undefined && deal.originId !== expectedOriginId)
        || (expected && (Number(deal.companyId) !== expected.companyId || deal.currencyId !== expected.currency))) return 'skip'
      const field = Object.keys(fields)[0]!
      // Повтор после потерянного ответа не должен снова изменять сделку и запускать её события.
      if (typeof deal[field] === 'string' && deal[field].slice(0, 10) === day) return 'written'
      await call('crm.item.update', { entityTypeId: 2, id: dealId, fields })
      return 'written'
    },

    async dealRowsForSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<Array<{ PRODUCT_NAME?: string, QUANTITY?: number | string, PRICE?: number | string, TAX_RATE?: number | string | null }> | null> {
      if (opts.protectedDealIds?.has(dealId)) return null
      const deal = await getDeal(dealId)
      if (!deal || deal.originatorId !== DEAL_ORIGINATOR || deal.originId !== requestId || Number(deal.companyId) !== expected.companyId || deal.currencyId !== expected.currency) return null
      return await call('crm.deal.productrows.get', { id: dealId }) as Array<{ PRODUCT_NAME?: string, QUANTITY?: number | string, PRICE?: number | string, TAX_RATE?: number | string | null }>
    },

    async dealAmountForSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<number | null> {
      const deal = await getDeal(dealId)
      if (!deal || deal.originatorId !== DEAL_ORIGINATOR || deal.originId !== requestId || Number(deal.companyId) !== expected.companyId || deal.currencyId !== expected.currency) return null
      if (!validDealAmount(deal.opportunity)) throw new Error('CRM amount is unavailable')
      const amount = Number(deal.opportunity)
      return amount
    },

    /** Перед записью подбираем код единицы по справочнику CRM; неоднозначные значения не угадываем. */
    async prepareDealRowsForSync(rows: SyncedDealRow[]): Promise<SyncedDealRow[]> {
      if (!rows.length) return rows
      if (rows.every(row => row.MEASURE_CODE !== undefined)) {
        if (rows.some(row => !Number.isSafeInteger(row.MEASURE_CODE) || row.MEASURE_CODE! <= 0 || !row.MEASURE_NAME.trim())) throw new Error('CRM measure code is invalid')
        return rows
      }
      const measures = await getMeasures()
      const normalize = (v: unknown) => typeof v === 'string' ? v.trim().toLocaleLowerCase('ru-RU') : ''
      return rows.map((row) => {
        if (row.MEASURE_CODE !== undefined) {
          if (!Number.isSafeInteger(row.MEASURE_CODE) || row.MEASURE_CODE <= 0 || !row.MEASURE_NAME.trim()) throw new Error('CRM measure code is invalid')
          return row
        }
        const name = normalize(row.MEASURE_NAME)
        const matches = measures.filter(m => name && [normalize(m.SYMBOL_RUS), normalize(m.MEASURE_TITLE)].includes(name))
        if (matches.some(m => !Number.isSafeInteger(Number(m.CODE)) || Number(m.CODE) <= 0)) throw new Error('CRM measure code is invalid')
        const codes = new Set(matches.map(m => Number(m.CODE)))
        if (codes.size !== 1) throw new Error('CRM measure is missing or ambiguous')
        const canonical = matches.find(m => typeof m.SYMBOL_RUS === 'string' && m.SYMBOL_RUS.trim())?.SYMBOL_RUS?.trim()
        if (!canonical) throw new Error('CRM measure name unavailable')
        return { ...row, MEASURE_CODE: [...codes][0]!, MEASURE_NAME: canonical }
      })
    },

    async dealRowsWriteSafe(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<boolean | null> {
      return rowsWriteSafe(dealId, requestId, expected)
    },

    async dealAutoAmountForSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }): Promise<boolean> {
      const deal = await getDeal(dealId)
      return !!deal && deal.originatorId === DEAL_ORIGINATOR && deal.originId === requestId && Number(deal.companyId) === expected.companyId
        && deal.currencyId === expected.currency && deal.isManualOpportunity === 'N'
    },

    /** Повтор после потери ответа на комментарий: ищем идентификатор операции в ленте. */
    async hasDealSyncComment(dealId: number, marker: string): Promise<boolean> {
      let previousLastId = Number.POSITIVE_INFINITY
      for (let start = 0; ; start += 50) {
        const rows = await call('crm.timeline.comment.list', {
          filter: { ENTITY_ID: dealId, ENTITY_TYPE: 'deal' }, select: ['ID', 'COMMENT'], order: { ID: 'DESC' }, start,
        }) as Array<{ ID?: number | string, COMMENT?: string }>
        if (!Array.isArray(rows)) throw new Error('CRM comments response invalid')
        if (rows.some(row => row.COMMENT?.includes(marker))) return true
        if (rows.length < 50) return false
        const lastId = Number(rows[rows.length - 1]?.ID)
        if (!Number.isSafeInteger(lastId) || lastId <= 0 || lastId >= previousLastId) throw new Error('CRM comments pagination did not progress')
        previousLastId = lastId
      }
    },
    /** Заменить товары только в сделке этой заявки и подтвердить результат чтением. */
    async syncDealRows(dealId: number, requestId: string, rows: SyncedDealRow[], expected: { companyId: number, currency: string }): Promise<'changed' | 'same' | 'skip'> {
      if (opts.protectedDealIds?.has(dealId)) return 'skip'
      let deal = await getDeal(dealId)
      if (!deal || deal.originatorId !== DEAL_ORIGINATOR || deal.originId !== requestId || Number(deal.companyId) !== expected.companyId || deal.currencyId !== expected.currency) return 'skip'
      let switched = false
      let switchedStage: Record<string, unknown> | undefined
      const unchangedStage = (value: Record<string, unknown>) => !switchedStage || (value.stageId === switchedStage.stageId && value.categoryId === switchedStage.categoryId && value.stageSemanticId === switchedStage.stageSemanticId && value.movedTime === switchedStage.movedTime)
      let attemptedSwitch = false
      try {
      const skipOrHold = (): 'skip' => {
        if (switched) throw new DealRowsMismatchError('CRM changed after automatic amount switch')
        return 'skip'
      }
      if (deal.isManualOpportunity !== 'N' && deal.isManualOpportunity !== 'Y') throw new DealRowsMismatchError('CRM amount mode is unknown')
      if (!validDealAmount(deal.opportunity)) throw new DealRowsMismatchError('CRM amount is unavailable')
      if (deal.isManualOpportunity === 'Y') {
        const validStage = (value: Record<string, unknown>) => typeof value.stageId === 'string' && !!value.stageId.trim()
          && (typeof value.categoryId === 'number' || (typeof value.categoryId === 'string' && value.categoryId.trim() !== ''))
          && Number.isSafeInteger(Number(value.categoryId)) && Number(value.categoryId) >= 0
          && typeof value.movedTime === 'string' && Number.isFinite(Date.parse(value.movedTime))
        if (!validDealAmount(deal.opportunity) || !validStage(deal)) throw new DealRowsMismatchError('CRM deal state is incomplete')
        // Источник суммы — 1С. Переключаем только проверенную сделку и перечитываем результат.
        if (await rowsWriteSafe(dealId, requestId, expected) !== true) return 'skip'
        const latest = await getDeal(dealId)
        if (!latest || latest.originatorId !== DEAL_ORIGINATOR || latest.originId !== requestId || Number(latest.companyId) !== expected.companyId || latest.currencyId !== expected.currency
          || latest.isManualOpportunity !== 'Y' || latest.stageSemanticId !== deal.stageSemanticId || latest.stageId !== deal.stageId || latest.categoryId !== deal.categoryId || latest.movedTime !== deal.movedTime
          || !validDealAmount(latest.opportunity) || !validStage(latest)) return 'skip'
        switchedStage = latest
        attemptedSwitch = true
        try { await call('crm.item.update', { entityTypeId: 2, id: dealId, fields: { isManualOpportunity: 'N' } }) }
        catch { throw new DealRowsMismatchError('CRM automatic amount switch was not confirmed') }
        switched = true
        deal = await getDeal(dealId)
        if (!deal || deal.originatorId !== DEAL_ORIGINATOR || deal.originId !== requestId || Number(deal.companyId) !== expected.companyId || deal.currencyId !== expected.currency
          || deal.isManualOpportunity !== 'N' || deal.stageSemanticId !== latest.stageSemanticId || deal.stageId !== latest.stageId || deal.categoryId !== latest.categoryId || deal.movedTime !== latest.movedTime) {
          throw new DealRowsMismatchError('CRM automatic amount switch was not confirmed')
        }
      }
      if (!validDealAmount(deal.opportunity)) throw new DealRowsMismatchError('CRM amount is unavailable')
      const readRows = async () => await call('crm.deal.productrows.get', { id: dealId }) as Array<{
        PRODUCT_NAME?: string
        QUANTITY?: number | string
        PRICE?: number | string
        TAX_RATE?: number | string | null
      }>
      const before = await readRows()
      const totalCents = rows.reduce((sum, row) => sum + Math.round(row.PRICE * row.QUANTITY * 100), 0)
      if (sameDealRows(rows, before) && Math.round(Number(deal.opportunity) * 100) === totalCents) {
        const confirmed = await getDeal(dealId)
        if (!confirmed || confirmed.originatorId !== DEAL_ORIGINATOR || confirmed.originId !== requestId || Number(confirmed.companyId) !== expected.companyId || confirmed.currencyId !== expected.currency || confirmed.isManualOpportunity !== 'N' || !unchangedStage(confirmed)
          || !validDealAmount(confirmed.opportunity) || Math.round(Number(confirmed.opportunity) * 100) !== totalCents) return skipOrHold()
        return 'same'
      }
      const beforeWrite = await getDeal(dealId)
      if (!beforeWrite || beforeWrite.originatorId !== DEAL_ORIGINATOR || beforeWrite.originId !== requestId || Number(beforeWrite.companyId) !== expected.companyId || beforeWrite.currencyId !== expected.currency || beforeWrite.isManualOpportunity !== 'N' || !unchangedStage(beforeWrite)) return skipOrHold()
      if (!validDealAmount(beforeWrite.opportunity)) throw new DealRowsMismatchError('CRM amount is unavailable before write')
      if (await rowsWriteSafe(dealId, requestId, expected) !== true) return skipOrHold()
      const latest = await getDeal(dealId)
      if (!latest || latest.originatorId !== DEAL_ORIGINATOR || latest.originId !== requestId || Number(latest.companyId) !== expected.companyId || latest.currencyId !== expected.currency || latest.isManualOpportunity !== 'N' || !unchangedStage(latest) || latest.stageSemanticId !== beforeWrite.stageSemanticId || latest.movedTime !== beforeWrite.movedTime) return skipOrHold()
      if (!validDealAmount(latest.opportunity)) throw new DealRowsMismatchError('CRM amount is unavailable before write')
      try {
        if (rows.length || !sameDealRows(rows, before)) {
          await call('crm.deal.productrows.set', { id: dealId, rows })
        }
        if (!rows.length) {
          const emptyDeal = await getDeal(dealId)
          if (!emptyDeal || emptyDeal.originatorId !== DEAL_ORIGINATOR || emptyDeal.originId !== requestId || Number(emptyDeal.companyId) !== expected.companyId || emptyDeal.currencyId !== expected.currency || emptyDeal.isManualOpportunity !== 'N' || !unchangedStage(emptyDeal)) {
            throw new DealRowsMismatchError('CRM deal identity changed after clearing rows')
          }
          if (await rowsWriteSafe(dealId, requestId, expected) !== true) throw new DealRowsMismatchError('CRM stage changed after clearing rows')
          const latestEmpty = await getDeal(dealId)
          if (!latestEmpty || latestEmpty.originatorId !== DEAL_ORIGINATOR || latestEmpty.originId !== requestId || Number(latestEmpty.companyId) !== expected.companyId || latestEmpty.currencyId !== expected.currency || latestEmpty.isManualOpportunity !== 'N' || !unchangedStage(latestEmpty) || latestEmpty.stageSemanticId !== emptyDeal.stageSemanticId || latestEmpty.movedTime !== emptyDeal.movedTime) throw new DealRowsMismatchError('CRM deal changed after clearing rows')
          if (!validDealAmount(latestEmpty.opportunity)) throw new DealRowsMismatchError('CRM amount is unavailable after clearing rows')
          if (Math.round(Number(latestEmpty.opportunity) * 100) !== 0) {
            await call('crm.item.update', { entityTypeId: 2, id: dealId, fields: { opportunity: 0, isManualOpportunity: 'N' } })
          }
        }
        const after = await readRows()
        const confirmed = await getDeal(dealId)
        if (!confirmed || confirmed.originatorId !== DEAL_ORIGINATOR || confirmed.originId !== requestId || Number(confirmed.companyId) !== expected.companyId || confirmed.currencyId !== expected.currency
          || confirmed.isManualOpportunity !== 'N' || !unchangedStage(confirmed) || !validDealAmount(confirmed.opportunity)
          || !sameDealRows(rows, after) || Math.round(Number(confirmed.opportunity) * 100) !== totalCents) {
          throw new DealRowsMismatchError('CRM did not confirm synchronized rows and amount')
        }
        return 'changed'
      }
      catch (error) {
        if (error instanceof DealRowsMismatchError) throw error
        throw new DealRowsMismatchError('CRM write or verification failed; synchronization requires review')
      }
      }
      catch (error) {
        if (error instanceof DealRowsMismatchError || !attemptedSwitch) throw error
        throw new DealRowsMismatchError('CRM automatic amount switch or follow-up was not confirmed')
      }
    },
    async commentDealSync(dealId: number, requestId: string, expected: { companyId: number, currency: string }, text: string): Promise<void> {
      const deal = await getDeal(dealId)
      if (!deal || deal.originatorId !== DEAL_ORIGINATOR || deal.originId !== requestId || Number(deal.companyId) !== expected.companyId || deal.currencyId !== expected.currency) {
        throw new Error('CRM deal identity changed before comment')
      }
      await call('crm.timeline.comment.add', { fields: { ENTITY_ID: dealId, ENTITY_TYPE: 'deal', COMMENT: text } })
    },

    async comment(dealId: number, text: string): Promise<void> {
      await call('crm.timeline.comment.add', { fields: { ENTITY_ID: dealId, ENTITY_TYPE: 'deal', COMMENT: text } })
    },

    /** «Заказать звонок»: дело на компании ответственному, срок — через час. */
    async requestCallback(input: { companyId: number, responsibleId: number | null, contactLabel: string, now?: Date }): Promise<number> {
      return todo({ ownerTypeId: 4, ownerId: input.companyId, responsibleId: input.responsibleId, title: 'Перезвонить клиенту из ЛК', description: `Клиент попросил перезвонить из личного кабинета: ${input.contactLabel}`, now: input.now })
    },
  }
}

export type B24Orders = ReturnType<typeof createB24Orders>

function productRows(rows: DealRow[]) {
  return rows.map((r, i) => ({
    PRODUCT_ID: 0,
    PRODUCT_NAME: r.name,
    // Прайс 1С — без НДС, налог сверху (TAX_INCLUDED N). PRICE по документации — цена за единицу
    // с налогом; берём итог строки / количество без округления до копеек: портал умножит обратно и
    // получит итог корзины и 1С (НДС с суммы строки). Округлённая цена ед. × количество разошлась бы:
    // 0.33 × 1000 при 20% — 400.00 вместо 396.00. Без налога — PRICE_EXCLUSIVE и PRICE_NETTO.
    PRICE: lineAmounts(r.price, r.qty, r.vatRate).total / r.qty,
    PRICE_EXCLUSIVE: r.price,
    PRICE_NETTO: r.price,
    QUANTITY: r.qty,
    MEASURE_NAME: r.unit,
    TAX_RATE: r.vatRate,
    TAX_INCLUDED: 'N',
    SORT: (i + 1) * 10,
  }))
}
