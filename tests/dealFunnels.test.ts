import { describe, expect, it } from 'vitest'
import { chooseDeal, isConfirmedStage, isKeyDeal, shouldMove, stageCategory, targetStage, type FunnelStage } from '../shared/dealFunnels'

const st = (categoryId: number, id: string, name: string, sort: number, semantics: FunnelStage['semantics'] = 'process'): FunnelStage => ({ id, name, sort, semantics, categoryId })
// А_ФЕРМЕРЫ (2), В_ФЕРМЕРЫ (12) — как на портале клиента; прежняя «Заявки ЛК» (14).
const stages: FunnelStage[] = [
  st(2, 'C2:BASE', 'База клиентов', 10),
  st(2, 'C2:NEW', 'Проявил активность', 20),
  st(2, 'C2:INIT', 'Покупка инициирована', 30),
  st(2, 'C2:1', 'Потребность выявлена', 40),
  st(2, 'C2:EXEC', 'Подготовлен к отгрузке', 60),
  st(2, 'C2:FIN', 'Отгружен', 70),
  st(2, 'C2:WON', 'Сделка успешна', 80, 'success'),
  st(2, 'C2:REF', 'Разовый отказ', 90, 'failure'),
  st(12, 'C12:NEW', 'База клиентов', 10),
  st(12, 'C12:ACT', 'Проявил активность', 20),
  st(14, 'C14:NEW', 'Новая', 10),
  st(14, 'C14:WORK', 'В работе', 20),
  st(14, 'C14:WON', 'Сделка успешна', 30, 'success'),
  st(14, 'C14:LOSE', 'Сделка провалена', 40, 'failure'),
]
const by = (id: string) => stages.find(s => s.id === id)!
const f = { a: 2, b: 12, feeders: [0, 4, 11] }
const d = (id: number, categoryId: number, stageId: string, originatorId = '', opportunity = 0) => ({ id, categoryId, stageId, originatorId, opportunity })

describe('выбор сделки под заявку (2795)', () => {
  it('«База клиентов» в А — её; в А и В — А; только в В — В', () => {
    expect(chooseDeal([d(5, 12, 'C12:NEW'), d(6, 2, 'C2:BASE')], f, stages)).toEqual({ kind: 'reuse', dealId: 6, categoryId: 2 })
    expect(chooseDeal([d(5, 12, 'C12:NEW')], f, stages)).toEqual({ kind: 'reuse', dealId: 5, categoryId: 12 })
  })

  it('сделка в работе в А или В — новая в той же воронке, а не перехват', () => {
    expect(chooseDeal([d(5, 12, 'C12:ACT'), d(7, 4, 'C4:NEW')], f, stages)).toEqual({ kind: 'new', categoryId: 12 })
    expect(chooseDeal([d(5, 2, 'C2:INIT')], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
  })

  it('РОЗНИЦА / ХАНТЕРЫ / НА ПРОРАБОТКУ — переносим в А; ничего — новая в А', () => {
    expect(chooseDeal([d(7, 0, 'NEW')], f, stages)).toEqual({ kind: 'reuse', dealId: 7, categoryId: 2 })
    expect(chooseDeal([d(9, 3, 'C3:NEW')], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
    expect(chooseDeal([], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
  })

  it('сделку с чужой меткой источника не занимаем', () => {
    expect(chooseDeal([d(6, 2, 'C2:BASE', 'ONE_C')], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
    expect(chooseDeal([d(7, 4, 'C4:NEW', 'wholesale-portal')], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
  })

  it('сделку с суммой (товары менеджера) не занимаем: в А/В — новая в той же воронке, в питающей — новая в А', () => {
    expect(chooseDeal([d(6, 12, 'C12:NEW', '', 1500)], f, stages)).toEqual({ kind: 'new', categoryId: 12 })
    expect(chooseDeal([d(7, 4, 'C4:NEW', '', 0.01)], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
    expect(chooseDeal([d(6, 12, 'C12:NEW', '', 1500), d(8, 2, 'C2:BASE')], f, stages)).toEqual({ kind: 'reuse', dealId: 8, categoryId: 2 })
  })

  it('воронка по коду стадии: C12:NEW — 12, общая воронка — 0', () => {
    expect(stageCategory('C12:NEW')).toBe(12)
    expect(stageCategory('C4:PREPAYMENT_INVOIC')).toBe(4)
    expect(stageCategory('NEW')).toBe(0)
  })
})

describe('стадии по «Схеме 1»', () => {
  it('подтверждение — дальше «Проявил активность»; «База клиентов», провал и сама стадия — нет', () => {
    expect(isConfirmedStage(by('C2:INIT'), stages)).toBe(true)
    expect(isConfirmedStage(by('C2:WON'), stages)).toBe(true)
    expect(isConfirmedStage(by('C2:NEW'), stages)).toBe(false)
    expect(isConfirmedStage(by('C2:BASE'), stages)).toBe(false)
    expect(isConfirmedStage(by('C2:REF'), stages)).toBe(false)
    expect(isConfirmedStage(undefined, stages)).toBe(false)
  })

  it('прежняя воронка: подтверждение — дальше первой рабочей', () => {
    expect(isConfirmedStage(by('C14:WORK'), stages)).toBe(true)
    expect(isConfirmedStage(by('C14:NEW'), stages)).toBe(false)
  })

  it('статус 1С → стадия', () => {
    const t = (s: string) => targetStage(stages, 2, s)?.id
    expect([t('new'), t('confirmed'), t('assembled'), t('shipped'), t('delivered'), t('cancelled')]).toEqual([undefined, 'C2:1', 'C2:EXEC', 'C2:FIN', 'C2:WON', 'C2:REF'])
    expect(targetStage(stages, 14, 'shipped')).toBeUndefined()
    expect(targetStage(stages, 14, 'cancelled')?.id).toBe('C14:LOSE')
  })

  it('двигаем только вперёд, только открытую и только в своей воронке; отмена — из любой рабочей', () => {
    expect(shouldMove(by('C2:INIT'), by('C2:1'))).toBe(true)
    expect(shouldMove(by('C2:FIN'), by('C2:EXEC'))).toBe(false)
    expect(shouldMove(by('C2:WON'), by('C2:REF'))).toBe(false)
    expect(shouldMove(by('C2:FIN'), by('C2:REF'))).toBe(true)
    expect(shouldMove(by('C12:ACT'), by('C2:1'))).toBe(false)
    expect(shouldMove(by('C2:1'), by('C2:1'))).toBe(false)
    // Провал с SORT меньше текущей стадии — всё равно закрываем: отмена не «назад».
    const early = { ...by('C2:REF'), sort: 5 }
    expect(shouldMove(by('C2:FIN'), early)).toBe(true)
  })
})

describe('сделка выдачи ключа (компания 5794, 08.12.2026)', () => {
  const key = (id: number, categoryId: number, stageId: string, opportunity = 0, originId = 'access-7') => ({ ...d(id, categoryId, stageId, 'wholesale-portal', opportunity), originId })

  it('своя пустая сделка ключа на «Проявил активность» — первая заявка занимает её, даже если есть «База клиентов»', () => {
    expect(chooseDeal([d(6, 2, 'C2:BASE'), key(9, 2, 'C2:NEW')], f, stages)).toEqual({ kind: 'reuse', dealId: 9, categoryId: 2 })
    expect(chooseDeal([key(9, 12, 'C12:ACT')], f, stages)).toEqual({ kind: 'reuse', dealId: 9, categoryId: 12 })
  })

  it('с суммой, ушедшая дальше, чужая воронка или не ключ — по обычным правилам', () => {
    expect(chooseDeal([key(9, 2, 'C2:NEW', 50)], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
    expect(chooseDeal([key(9, 2, 'C2:INIT')], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
    expect(chooseDeal([key(9, 4, 'C4:NEW')], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
    expect(chooseDeal([key(9, 2, 'C2:NEW', 0, 'req-1')], f, stages)).toEqual({ kind: 'new', categoryId: 2 })
  })

  it('isKeyDeal: только наш источник, метка access-, без суммы', () => {
    expect(isKeyDeal({ originatorId: 'wholesale-portal', originId: 'access-7', opportunity: 0 })).toBe(true)
    expect(isKeyDeal({ originatorId: 'ONE_C', originId: 'access-7', opportunity: 0 })).toBe(false)
    expect(isKeyDeal({ originatorId: 'wholesale-portal', originId: 'access-7', opportunity: 0.01 })).toBe(false)
    expect(isKeyDeal({ originatorId: 'wholesale-portal', opportunity: 0 })).toBe(false)
  })
})
