/**
 * Расписание доставки (docs/spec.md §8): рейс в город — по дням недели, с отсечкой приёма заявок
 * и окном прибытия; исключения — даты, когда рейса нет. Заявка до отсечки едет ближайшим рейсом,
 * позже — следующим. Чистые функции: часы и расписание передаются аргументами.
 *
 * Время — по Минску. Беларусь живёт в UTC+3 без перехода на летнее время, поэтому смещение
 * постоянное и не зависит от часового пояса сервера.
 */
export const MINSK_OFFSET_MIN = 180
const DAY_MS = 86_400_000
const LOOKAHEAD_DAYS = 28

export interface TripSchedule {
  /** Бизнес-регион 1С (GUID): график ведёт логист в 1С по регионам (docs/onec-contract.md §2.8). */
  region: string
  /** Дни недели ISO: 1 — понедельник … 7 — воскресенье. */
  weekdays: number[]
  /** Отсечка: за сколько дней до рейса и до какого времени (минуты от полуночи по Минску). */
  cutoffDaysBefore: number
  cutoffMinutes: number
  arrivalFromMinutes: number
  arrivalToMinutes: number
  /** Даты без рейса, `ГГГГ-ММ-ДД`. */
  exceptions: string[]
}

export interface DeliverySlot {
  /** Дата рейса, `ГГГГ-ММ-ДД` по Минску. */
  date: string
  arrivalFrom: string
  arrivalTo: string
  cutoffAt: string
}

/** По первым двум буквам: «пн» и «понедельник», «пт» и «пятница» — одно и то же. */
const WEEKDAY_WORDS: Record<string, number> = { пн: 1, по: 1, вт: 2, ср: 3, чт: 4, че: 4, пт: 5, пя: 5, сб: 6, су: 6, вс: 7, во: 7 }

/** «пн, ср, пт» или «1,3,5» → [1, 3, 5]. Непонятное отбрасывается. */
export function parseWeekdays(text: string): number[] {
  const out = new Set<number>()
  for (const part of text.toLowerCase().split(/[\s,;]+/).filter(Boolean)) {
    const n = WEEKDAY_WORDS[part.slice(0, 2)] ?? Number(part)
    if (Number.isInteger(n) && n >= 1 && n <= 7) out.add(n)
  }
  return [...out].sort()
}

/** «16:00» → 960. Непонятное — null. */
export function parseTime(text: string): number | null {
  const m = /^\s*(\d{1,2})[:.](\d{2})\s*$/.exec(text)
  if (!m) return null
  const h = Number(m[1])
  const min = Number(m[2])
  return h < 24 && min < 60 ? h * 60 + min : null
}

/** Список дат исключений: «2026-11-07, 07.11.2026» → ['2026-11-07']. */
export function parseDates(text: string): string[] {
  const out: string[] = []
  for (const part of text.split(/[\s,;]+/).filter(Boolean)) {
    const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(part)
    const ru = /^(\d{2})\.(\d{2})\.(\d{4})$/.exec(part)
    if (iso) out.push(part)
    else if (ru) out.push(`${ru[3]}-${ru[2]}-${ru[1]}`)
  }
  return out
}

/** Полночь даты по Минску в мс UTC. */
const minskMidnight = (date: string) => Date.parse(`${date}T00:00:00Z`) - MINSK_OFFSET_MIN * 60_000
/** Дата по Минску для момента. */
const minskDate = (ms: number) => new Date(ms + MINSK_OFFSET_MIN * 60_000).toISOString().slice(0, 10)
/** ISO-день недели даты: 1 … 7. */
const isoWeekday = (date: string) => ((new Date(`${date}T00:00:00Z`).getUTCDay() + 6) % 7) + 1
const atMinutes = (date: string, minutes: number) => new Date(minskMidnight(date) + minutes * 60_000).toISOString()

/**
 * Город для сравнения: регистр, «ё», и хвост зоны доставки 1С — «Брест город», «Брест район» → «брест»
 * (бизнес-регион клиента = город, решение владельца 2026-11-18; график в .env — по городам).
 */
export const regionKey = (s: string) => s.trim().toLowerCase().replace(/ё/g, 'е').replace(/\s+(город|район|р-н)$/, '').trim()
const sameRegion = (a: string, b: string) => regionKey(a) === regionKey(b)

/**
 * Ближайший рейс, на который заявка ещё успевает. `region` — ключ графика или кандидаты ПО ПРИОРИТЕТУ:
 * город адреса → название зоны доставки клиента (зона = город) → GUID региона 1С. Берётся первый
 * кандидат, для которого нашёлся рейс: зона не перебивает город адреса более ранним днём.
 * Нет региона, графика или рейсов на 4 недели — null.
 */
export function nextDelivery(schedules: TripSchedule[], region: string | null | undefined | (string | null | undefined)[], now: Date): DeliverySlot | null {
  for (const k of (Array.isArray(region) ? region : [region])) {
    if (!k || !k.trim()) continue
    const slot = nextDeliveryFor(schedules, k, now)
    if (slot) return slot
  }
  return null
}

function nextDeliveryFor(schedules: TripSchedule[], key: string, now: Date): DeliverySlot | null {
  const today = minskDate(now.getTime())
  let best: DeliverySlot | null = null
  for (const s of schedules) {
    if (!sameRegion(s.region, key) || s.weekdays.length === 0) continue
    for (let d = 0; d <= LOOKAHEAD_DAYS; d++) {
      const date = minskDate(minskMidnight(today) + d * DAY_MS + 12 * 3_600_000)
      if (!s.weekdays.includes(isoWeekday(date)) || s.exceptions.includes(date)) continue
      const cutoffDate = minskDate(minskMidnight(date) - s.cutoffDaysBefore * DAY_MS + 12 * 3_600_000)
      const cutoffAt = atMinutes(cutoffDate, s.cutoffMinutes)
      if (Date.parse(cutoffAt) <= now.getTime()) continue
      const slot = { date, arrivalFrom: atMinutes(date, s.arrivalFromMinutes), arrivalTo: atMinutes(date, s.arrivalToMinutes), cutoffAt }
      if (!best || slot.arrivalFrom < best.arrivalFrom) best = slot
      break
    }
  }
  return best
}

/** Строка графика из 1С (§2.8) → расписание для расчёта. Время уже проверено схемой (`ЧЧ:ММ`). */
export function scheduleFromOnec(row: { regionGuid: string, weekdays: number[], cutoffDaysBefore: number, cutoffTime: string, arrivalFrom: string, arrivalTo: string, exceptions: string[] }): TripSchedule {
  const min = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5))
  return {
    region: row.regionGuid.toLowerCase(),
    weekdays: row.weekdays,
    cutoffDaysBefore: row.cutoffDaysBefore,
    cutoffMinutes: min(row.cutoffTime),
    arrivalFromMinutes: min(row.arrivalFrom),
    arrivalToMinutes: min(row.arrivalTo),
    exceptions: row.exceptions,
  }
}

/**
 * График из env: «Пн: Береза@0/16:00; Вт: Пинск@1/16:00».
 * После @ — за сколько дней до рейса и до какого времени принимается заказ (Минск).
 * Без @ действует прежнее правило: до 23:59 предыдущего дня.
 */
export function parseScheduleEnv(text: string): { schedules: TripSchedule[], warnings: string[] } {
  const byCity = new Map<string, { city: string, days: Set<number>, before: number, minutes: number }>()
  const warnings: string[] = []
  for (const part of text.split(';').map(p => p.trim()).filter(Boolean)) {
    const m = /^([^:]+):(.*)$/.exec(part)
    const day = m ? parseWeekdays(m[1]!)[0] : undefined
    if (!m || !day) {
      warnings.push(`не понят день в «${part.slice(0, 20)}» — ожидается «Пн: Город, Город»`)
      continue
    }
    for (const entry of m[2]!.split(',').map(c => c.trim()).filter(Boolean)) {
      const match = /^([^@]+?)(?:@(\d+)\/(\d{1,2}:\d{2}))?$/.exec(entry)
      const before = match?.[2] === undefined ? 1 : Number(match[2])
      const minutes = match?.[3] === undefined ? 1439 : parseTime(match[3])
      if (!match || before > 6 || minutes === null) {
        warnings.push(`не понят город или срок в «${entry}»`)
        continue
      }
      const city = match[1]!.trim()
      if (!city) {
        warnings.push(`не понят город или срок в «${entry}»`)
        continue
      }
      const key = `${city.toLowerCase().replace(/ё/g, 'е')}|${before}|${minutes}`
      const e = byCity.get(key) ?? { city, days: new Set<number>(), before, minutes }
      e.days.add(day)
      byCity.set(key, e)
    }
  }
  const schedules = [...byCity.values()].map(e => ({
    region: e.city,
    weekdays: [...e.days].sort(),
    cutoffDaysBefore: e.before,
    cutoffMinutes: e.minutes,
    arrivalFromMinutes: 0,
    arrivalToMinutes: 0,
    exceptions: [],
  }))
  return { schedules, warnings }
}
/** День календаря доставок: какие города едут в этот день и до какого времени принимается заявка. */
export interface CalendarDay {
  /** `ГГГГ-ММ-ДД` по Минску. */
  date: string
  cities: Array<{ city: string, cutoffAt: string, open: boolean }>
}

/**
 * Календарь доставок по графику на `days` дней с сегодняшнего (#79): по дням — города и отсечка.
 * `only` — города клиента (без учёта регистра и «ё»); пусто — все. Регионы 1С без названия (GUID)
 * не показываются — показать их нечем. `open` — заявка на этот рейс ещё успевает.
 */
export function deliveryCalendar(schedules: TripSchedule[], now: Date, days = 14, only?: string[]): CalendarDay[] {
  const today = minskDate(now.getTime())
  const keep = only?.filter(c => c && c.trim())
  const out: CalendarDay[] = []
  for (let d = 0; d < days; d++) {
    const date = minskDate(minskMidnight(today) + d * DAY_MS + 12 * 3_600_000)
    const cities = schedules
      .filter(s => !/^[0-9a-f]{8}-[0-9a-f]{4}-/i.test(s.region) && s.weekdays.includes(isoWeekday(date)) && !s.exceptions.includes(date))
      .filter(s => !keep || keep.some(k => sameRegion(s.region, k)))
      .map((s) => {
        const cutoffDate = minskDate(minskMidnight(date) - s.cutoffDaysBefore * DAY_MS + 12 * 3_600_000)
        const cutoffAt = atMinutes(cutoffDate, s.cutoffMinutes)
        return { city: s.region, cutoffAt, open: Date.parse(cutoffAt) > now.getTime() }
      })
      .sort((a, b) => a.city.localeCompare(b.city, 'ru'))
    out.push({ date, cities })
  }
  return out
}

/** «пт, 16 октября, 10:00–14:00» — как в docs/spec.md §8; без окна прибытия — только день. */
export function formatSlot(slot: Pick<DeliverySlot, 'arrivalFrom' | 'arrivalTo'>): string {
  const opts = { timeZone: 'Europe/Minsk' } as const
  const day = new Date(slot.arrivalFrom).toLocaleDateString('ru-RU', { ...opts, weekday: 'short', day: 'numeric', month: 'long' })
  if (slot.arrivalFrom === slot.arrivalTo) return day
  const time = (iso: string) => new Date(iso).toLocaleTimeString('ru-RU', { ...opts, hour: '2-digit', minute: '2-digit' })
  return `${day}, ${time(slot.arrivalFrom)}–${time(slot.arrivalTo)}`
}

/** Отсечка для людей: «до чт, 15 октября, 16:00». */
export function formatCutoff(iso: string): string {
  return new Date(iso).toLocaleString('ru-RU', { timeZone: 'Europe/Minsk', weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' })
}

/** Что показать в разделе «Доставка» (#79): дни в города клиента, общий график или подсказку про адрес без города. */
export type DeliveryView = 'none' | 'unavailable' | 'own' | 'general' | 'no-city'

/**
 * Режим страницы: есть рейсы в города клиента — «own» (общий график свёрнут); у клиента нет ни одного
 * города в адресах — «no-city»; нет договора и прочие отказы — «none» (плашка про адрес и общий график); города есть, рейсов нет — «general».
 */
export function deliveryView(status: string, ownDays: number, cities: number): DeliveryView {
  if (status === 'unavailable') return 'unavailable'
  if (status !== 'ok') return 'none'
  if (ownDays > 0) return 'own'
  return cities > 0 ? 'general' : 'no-city'
}

/** Клетка календаря доставок: день недели в сетке; `day` — данные дня из графика, если день в окне. */
export interface CalendarCell { date: string, inRange: boolean, past: boolean, day: CalendarDay | null }

/**
 * Сетка календаря доставок (2026-11-19): недели пн–вс от понедельника первой недели окна до
 * воскресенья последней. Клетки вне окна `inRange: false`, дни раньше сегодня — `past`.
 * `from` — первый день окна (сегодня), `count` — сколько дней в окне.
 */
export function calendarWeeks(from: string, count: number, days: CalendarDay[]): CalendarCell[][] {
  const byDate = new Map(days.map(d => [d.date, d]))
  const start = minskMidnight(from) - (isoWeekday(from) - 1) * DAY_MS
  const last = minskMidnight(from) + (count - 1) * DAY_MS
  const end = last + (7 - isoWeekday(minskDate(last + 12 * 3_600_000))) * DAY_MS
  const weeks: CalendarCell[][] = []
  for (let t = start; t <= end; t += 7 * DAY_MS) {
    const week: CalendarCell[] = []
    for (let i = 0; i < 7; i++) {
      const date = minskDate(t + i * DAY_MS + 12 * 3_600_000)
      const inRange = date >= from && minskMidnight(date) <= last
      week.push({ date, inRange, past: date < from, day: inRange ? byDate.get(date) ?? null : null })
    }
    weeks.push(week)
  }
  return weeks
}

/** Сегодняшняя дата по Минску `ГГГГ-ММ-ДД` — первый день окна календаря доставок. */
export const minskToday = (now: Date) => minskDate(now.getTime())
