/**
 * Заявки ЛК в CRM коробки (docs/spec.md §4, задача 2795): сделка клиента в воронке А_ФЕРМЕРЫ или
 * В_ФЕРМЕРЫ с товарами (какую занять — `chooseDeal`), дело менеджеру «Обработать заявку из ЛК»,
 * ближайший «Заказать звонок» — делом ответственному за компанию.
 * Транспорт — `call(method, params)` (B24Hook), в тестах — подделка.
 */
import { chooseDeal, FEEDER_FUNNELS, FUNNEL_A, FUNNEL_B, initialStage, LEGACY_FUNNEL, stageByRole, stageCategory, type ClientDeal, type FunnelStage } from '../../shared/dealFunnels'
import { lineAmounts, sumMoney } from '../../shared/vat'
import { isNotFound, type B24Call } from './b24Access'

/** Источник сделок ЛК: по паре ORIGINATOR_ID + ORIGIN_ID повторная отправка находит уже созданную. */
export const DEAL_ORIGINATOR = 'wholesale-portal'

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

/** Сколько живут воронки и стадии в памяти: правку воронок администратором подхватываем без рестарта. */
export const FUNNEL_TTL_MS = 10 * 60_000

export interface B24OrdersOptions {
  /** Часы для кэша, в тестах — подделка. */
  now?: () => number
}

export function createB24Orders(call: B24Call, opts: B24OrdersOptions = {}) {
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
      select: ['ID', 'COMPANY_ID', 'CATEGORY_ID', 'STAGE_ID', 'ORIGINATOR_ID', 'OPPORTUNITY', 'CLOSED'],
    }) as Record<string, unknown>[]
    // Фильтр перепроверяем по ответу: портал мог его проигнорировать.
    return rows
      .filter(r => Number(r.COMPANY_ID) === companyId && r.CLOSED !== 'Y' && cats.has(Number(r.CATEGORY_ID)))
      .map(r => ({ id: Number(r.ID), categoryId: Number(r.CATEGORY_ID), stageId: String(r.STAGE_ID ?? ''), originatorId: String(r.ORIGINATOR_ID ?? ''), opportunity: Number(r.OPPORTUNITY ?? 0) || 0 }))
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
        const choice = chooseDeal(await openDeals(input.companyId), await getFunnels(), await getStages())
        const stageId = await activityStage(choice.categoryId)
        // Перед записью — свежий взгляд на сделку: метку уже поставил другой источник — не трогаем её.
        const before = choice.kind === 'reuse' ? await getDeal(choice.dealId) : null
        const free = !!before && !String(before.originatorId ?? '')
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
        return newDeal({ TITLE: title, CATEGORY_ID: f.a, STAGE_ID: await activityStage(f.a), ORIGINATOR_ID: DEAL_ORIGINATOR, ORIGIN_ID: `access-${companyId}` }, companyId)
      })
    },

    funnels: getFunnels,

    /** Стадии воронок фермеров и прежней воронки — по SORT внутри воронки; кэш — `FUNNEL_TTL_MS`. */
    stages: getStages,

    /** Стадии любой воронки по id — для сделки, унесённой из воронок ЛК. */
    stagesOf,

    /** Стадия сделки; сделки нет — null. */
    async dealStage(dealId: number): Promise<string | null> {
      const item = await getDeal(dealId)
      return item?.stageId ? String(item.stageId) : null
    },

    async moveDeal(dealId: number, stageId: string): Promise<void> {
      await call('crm.item.update', { entityTypeId: 2, id: dealId, fields: { stageId } })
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
