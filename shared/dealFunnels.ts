/**
 * Сделки ЛК в воронках клиентов (задача 2795, «Схема 1» клиента, чат 04.12.2026): правила выбора
 * сделки и стадий. Чистые функции — tests/dealFunnels.test.ts.
 *
 * Воронки и стадии ищем по названию: идентификаторы стадий в А_ФЕРМЕРЫ и В_ФЕРМЕРЫ разные
 * (`C2:NEW` и `C12:PREPAYMENT_INVOIC` — обе «Проявил активность»), названия одинаковые.
 */

export const FUNNEL_A = 'А_ФЕРМЕРЫ'
export const FUNNEL_B = 'В_ФЕРМЕРЫ'
/** Воронки, из которых открытую сделку клиента забираем в А_ФЕРМЕРЫ. */
export const FEEDER_FUNNELS = ['РОЗНИЦА', 'ХАНТЕРЫ', 'НА ПРОРАБОТКУ']
/** Прежняя воронка заявок (до 07.12.2026): в ней доживают старые сделки, новые не создаются. */
export const LEGACY_FUNNEL = 'Заявки ЛК (deprecated)'

export type StageRole = 'base' | 'activity' | 'initiated' | 'need' | 'ready' | 'shipped' | 'refused'

/** Роль стадии воронки фермеров по её названию. */
export const STAGE_NAMES: Record<StageRole, string> = {
  base: 'База клиентов',
  activity: 'Проявил активность',
  initiated: 'Покупка инициирована',
  need: 'Потребность выявлена',
  ready: 'Подготовлен к отгрузке',
  shipped: 'Отгружен',
  refused: 'Разовый отказ',
}

export interface FunnelStage {
  id: string
  name: string
  sort: number
  semantics: 'process' | 'success' | 'failure' | 'unknown'
  categoryId: number
}

const norm = (s: string) => s.trim().toLowerCase().replace(/ё/g, 'е')

export function stageByRole(stages: FunnelStage[], categoryId: number, role: StageRole): FunnelStage | undefined {
  return stages.find(s => s.categoryId === categoryId && norm(s.name) === norm(STAGE_NAMES[role]))
}

/**
 * Стадия, с которой заявка ждёт менеджера: в воронках фермеров — «Проявил активность», в прежней
 * воронке — первая рабочая.
 */
export function initialStage(stages: FunnelStage[], categoryId: number): FunnelStage | undefined {
  return stageByRole(stages, categoryId, 'activity')
    ?? stages.filter(s => s.categoryId === categoryId && s.semantics === 'process').sort((a, b) => a.sort - b.sort)[0]
}

/** Воронка по «Схеме 1»: есть стадия «Проявил активность». Иначе — прежняя воронка «Заявки ЛК». */
export function isFarmerFunnel(stages: FunnelStage[], categoryId: number): boolean {
  return !!stageByRole(stages, categoryId, 'activity')
}

/**
 * Менеджер подтвердил заявку: сделка ушла дальше начальной стадии в той же воронке
 * («Покупка инициирована» и дальше). Провал сюда не входит — это отмена, её решает вызывающий.
 * Возврат на «Базу клиентов», чужая воронка, незнакомая семантика — не подтверждение.
 */
export function isConfirmedStage(stage: FunnelStage | undefined, stages: FunnelStage[]): boolean {
  if (!stage || stage.semantics === 'unknown' || stage.semantics === 'failure') return false
  const initial = initialStage(stages, stage.categoryId)
  return !!initial && stage.sort > initial.sort
}

/**
 * Куда двигать сделку по статусу заказа из 1С («Схема 1»): подтверждена — «Потребность выявлена»,
 * собрана — «Подготовлен к отгрузке», в пути — «Отгружен», доставлена — успех, отменена —
 * «Разовый отказ». В прежней воронке — только закрытие, как раньше.
 */
export function targetStage(stages: FunnelStage[], categoryId: number, status: string): FunnelStage | undefined {
  const own = stages.filter(s => s.categoryId === categoryId)
  if (status === 'delivered') return own.find(s => s.semantics === 'success')
  if (!isFarmerFunnel(stages, categoryId)) return status === 'cancelled' ? own.find(s => s.semantics === 'failure') : undefined
  const role: StageRole | undefined = ({ confirmed: 'need', assembled: 'ready', shipped: 'shipped', cancelled: 'refused' } as Record<string, StageRole>)[status]
  return role ? stageByRole(stages, categoryId, role) : undefined
}

/**
 * Двигать ли сделку: только вперёд внутри своей воронки и только открытую — менеджер, ушедший
 * дальше, или закрытая сделка не откатываются. Отмена закрывает любую открытую.
 */
export function shouldMove(current: FunnelStage | undefined, target: FunnelStage | undefined): boolean {
  if (!current || !target || current.categoryId !== target.categoryId || current.id === target.id) return false
  if (current.semantics !== 'process') return false
  return target.semantics === 'failure' || target.sort > current.sort
}

/** Источник сделок ЛК (`ORIGINATOR_ID`): по паре с `ORIGIN_ID` повтор находит уже созданную. */
export const LK_ORIGINATOR = 'wholesale-portal'
/** `ORIGIN_ID` сделки, заведённой при выдаче ключа: `access-{companyId}`. */
export const KEY_DEAL_ORIGIN = 'access-'

/**
 * `opportunity` — сумма сделки: не ноль — у сделки уже есть товары менеджера, её не занимаем.
 * `originId` — метка источника: у сделки выдачи ключа — `access-{companyId}`.
 */
export interface ClientDeal { id: number, categoryId: number, stageId: string, originatorId: string, opportunity: number, originId?: string }

/** Своя сделка выдачи ключа без товаров: её может занять первая заявка клиента. */
export function isKeyDeal(d: Pick<ClientDeal, 'originatorId' | 'originId' | 'opportunity'>): boolean {
  return d.originatorId === LK_ORIGINATOR && (d.originId ?? '').startsWith(KEY_DEAL_ORIGIN) && !(d.opportunity > 0)
}

/**
 * Воронка по коду стадии: `C12:NEW` — 12, `NEW` (общая воронка) — 0. Сделку унесли в воронку, стадий
 * которой мы не грузили, — по коду узнаём, чьи стадии догрузить.
 */
export function stageCategory(stageId: string): number {
  const m = /^C(\d+):/.exec(stageId)
  return m ? Number(m[1]) : 0
}

export interface Funnels { a: number, b: number | null, feeders: number[] }

export type DealChoice =
  | { kind: 'reuse', dealId: number, categoryId: number }
  | { kind: 'new', categoryId: number }

/**
 * Какую сделку занять под заявку (правила клиента, чат 03–04.12.2026), среди ОТКРЫТЫХ сделок компании:
 * 0. Своя пустая сделка выдачи ключа (`access-…`) на «Проявил активность» в А или В — её и берём:
 *    иначе у клиента остаются две сделки — пустая с ключа и с заявкой (компания 5794, 08.12.2026).
 * 1. Сделка на «Базе клиентов» в А_ФЕРМЕРЫ, иначе в В_ФЕРМЕРЫ — её и берём.
 * 2. Сделка в работе в А или В (другая стадия) — новая сделка в той же воронке.
 * 3. Сделка в РОЗНИЦА / ХАНТЕРЫ / НА ПРОРАБОТКУ — переносим её в А_ФЕРМЕРЫ.
 * 4. Ничего нет — новая сделка в А_ФЕРМЕРЫ.
 * Занятая другим источником сделка (`ORIGINATOR_ID` не пуст) не берётся: её не пометить как нашу.
 * Сделка с суммой (товары менеджера) не берётся: товары заявки затёрли бы их — вместо неё новая
 * сделка (в той же воронке или в А). Занимать ли такую — открытый вопрос клиенту.
 */
export function chooseDeal(deals: ClientDeal[], f: Funnels, stages: FunnelStage[]): DealChoice {
  const free = deals.filter(d => !d.originatorId && !(d.opportunity > 0)).sort((x, y) => x.id - y.id)
  const farmers = [f.a, ...(f.b === null ? [] : [f.b])]
  // 0. Своя пустая сделка выдачи ключа — первая заявка клиента занимает её, а не плодит вторую.
  const keyDeal = deals.filter(d => isKeyDeal(d) && farmers.includes(d.categoryId) && d.stageId === stageByRole(stages, d.categoryId, 'activity')?.id).sort((x, y) => x.id - y.id)[0]
  if (keyDeal) return { kind: 'reuse', dealId: keyDeal.id, categoryId: keyDeal.categoryId }
  for (const cat of farmers) {
    const base = stageByRole(stages, cat, 'base')
    const hit = base && free.find(d => d.categoryId === cat && d.stageId === base.id)
    if (hit) return { kind: 'reuse', dealId: hit.id, categoryId: cat }
  }
  for (const cat of farmers) {
    if (deals.some(d => d.categoryId === cat)) return { kind: 'new', categoryId: cat }
  }
  const feeder = free.find(d => f.feeders.includes(d.categoryId))
  if (feeder) return { kind: 'reuse', dealId: feeder.id, categoryId: f.a }
  return { kind: 'new', categoryId: f.a }
}
