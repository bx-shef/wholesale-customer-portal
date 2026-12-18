/**
 * Клиент 1С по стандартному OData (docs/onec-odata.md): собирает из объектов 1С те же формы, что
 * контракт `shared/onec/schemas.ts`, поэтому синхронизации и страницы ЛК от транспорта не зависят.
 *
 * Каталог, картинки, цены и остатки. Сопоставление полей и открытые вопросы — в документе.
 * Ответ проверяется схемой контракта: «прошло здесь» значит «ЛК прочитает».
 */
import { createHash } from 'node:crypto'
import type { z } from 'zod'
import { CatalogPage, ImageFile, PAGE_SIZE_MAX, Price, Stock, type ImageFileT, type ItemT, type PriceT, type SectionT, type StockT } from '../../shared/onec/schemas'
import { OnecError, onecAuthHeader, type OnecAuth } from './onec'
import { sniffImage } from '../utils/imageStore'

/** Пустая ссылка 1С: поле `_Key` без значения. */
export const EMPTY_REF = '00000000-0000-0000-0000-000000000000'
/** Раздел для товаров без вида номенклатуры: в контракте у каждого товара есть раздел. */
export const ROOT_SECTION: SectionT = { guid: EMPTY_REF, parentGuid: null, name: 'Без группы' }

export interface ODataOptions {
  /** `https://…/<база>/odata/standard.odata` */
  baseUrl: string
  auth: OnecAuth
  fetch?: typeof fetch
  timeoutMs?: number
  /** Предел страниц на объект; по умолчанию `ODATA_MAX_PAGES` (меньше — в тестах). */
  maxPages?: number
  /** Время ответа: у объектов 1С нет даты изменения, `changedAt` — момент чтения. */
  now?: () => Date
  /**
   * Склады, остаток которых видит клиент, — по наименованию (`ONEC_STOCK_WAREHOUSES`).
   * Пусто — все склады. Решение владельца 2026-10-21: только «Основной склад».
   */
  stockWarehouses?: string[]
  /** Журнал запросов (стенд): что спросили, сколько шло, сколько строк или какая ошибка. Без данных. */
  onRequest?: (e: { label: string, ms: number, rows?: number, error?: string }) => void
  /**
   * Подписи упаковок, уже лежащие в базе ЛК (GUID в нижнем регистре → подпись). Берутся, когда
   * справочник упаковок прочитать не удалось: подписи не стираются и версии товаров не меняются.
   */
  previousPackLabels?: () => Map<string, string>
}

/** Склады по умолчанию для остатков клиенту (решение владельца 2026-10-21). */
export const DEFAULT_STOCK_WAREHOUSES = ['Основной склад']

/** Поля номенклатуры, которые читаем: `$select` бережёт 1С — у объекта больше сотни полей. */
export const NOMENCLATURE_FIELDS = [
  'Ref_Key', 'DataVersion', 'Description', 'Parent_Key', 'IsFolder', 'DeletionMark',
  'Артикул', 'art_НаименованиеДляСайта', 'Описание', 'ЕдиницаИзмерения_Key', 'Марка_Key', 'ФайлКартинки_Key', 'ВидНоменклатуры_Key',
  'ДополнительныеРеквизиты',
] as const

export interface NomenclatureRow {
  Ref_Key: string
  DataVersion?: string
  Description?: string
  Parent_Key?: string
  IsFolder?: boolean
  DeletionMark?: boolean
  Артикул?: string
  art_НаименованиеДляСайта?: string
  Описание?: string
  ЕдиницаИзмерения_Key?: string
  Марка_Key?: string
  ФайлКартинки_Key?: string
  ВидНоменклатуры_Key?: string
  /** Характеристики товара: табличная часть «Дополнительные реквизиты». */
  ДополнительныеРеквизиты?: PropertyRow[]
}

export interface PropertyRow { Свойство_Key?: string, Значение?: string | number | boolean, Значение_Type?: string }

/** Справочники, которые могут быть ещё не опубликованы: без них поле заполняется запасным значением. */
export interface CatalogLookups {
  units: Map<string, string>
  brands: Map<string, string>
  /** Названия характеристик (план видов характеристик «Дополнительные реквизиты и сведения»). */
  properties?: Map<string, string>
  /** Значения-ссылки характеристик: «Значения свойств объектов», их иерархия, страны мира. */
  propertyValues?: Map<string, string>
}

const PROPERTY_REF_TYPES = ['Catalog_ЗначенияСвойствОбъектов', 'Catalog_ЗначенияСвойствОбъектовИерархия', 'Catalog_СтраныМира']
const PROPERTIES_MAX = 40

/**
 * Характеристики товара для карточки: «название → значение». Строки и числа — как есть, ссылки —
 * по справочникам значений. Флажки (Edm.Boolean) и непонятные типы пропускаем: это служебные
 * признаки вроде «выгружать на сайт», клиенту они ни о чём не говорят.
 */
export function mapProperties(rows: PropertyRow[] | undefined, lookups: CatalogLookups): Record<string, string> {
  const out: Record<string, string> = {}
  for (const r of rows ?? []) {
    const name = r.Свойство_Key && lookups.properties?.get(r.Свойство_Key.toLowerCase())
    if (!name || out[name] !== undefined || Object.keys(out).length >= PROPERTIES_MAX) continue
    const type = (r.Значение_Type ?? '').replace(/^StandardODATA\./, '')
    let value = ''
    if (type === 'Edm.String') value = String(r.Значение ?? '')
    else if (/^Edm\.(Double|Decimal|Int\d+)$/.test(type)) value = String(r.Значение ?? '')
    else if (PROPERTY_REF_TYPES.includes(type) && typeof r.Значение === 'string') value = lookups.propertyValues?.get(r.Значение.toLowerCase()) ?? ''
    value = value.trim().slice(0, 300)
    if (value) out[name.slice(0, 100)] = value
  }
  return out
}

const ref = (v: string | undefined) => (v && v !== EMPTY_REF ? v.toLowerCase() : null)

/** Раздел ЛК — вид номенклатуры 1С (решение владельца, onec-contract.md §2.2). */
export function mapSection(row: { Ref_Key: string, Description?: string, Parent_Key?: string }): SectionT {
  return { guid: row.Ref_Key, parentGuid: ref(row.Parent_Key), name: (row.Description ?? '').trim() }
}

/** Строка `Catalog_УпаковкиЕдиницыИзмерения` (КА 2.5). Имена полей — типовые, на живой 1С не сверены. */
export interface PackRow {
  Ref_Key?: string
  /**
   * Владелец: в 1С клиента (замер 2026-11-11) — составной `Owner` + `Owner_Type`. `Owner_Key` и
   * `Коэффициент` в этой базе нет; поддержаны для других конфигураций, но в `$select` их не ставим (400).
   */
  Owner?: string
  Owner_Key?: string
  Owner_Type?: string
  Description?: string
  DeletionMark?: boolean
  Коэффициент?: number
  Числитель?: number
  Знаменатель?: number
}

/** Сколько единиц в упаковке: `Коэффициент`, иначе `Числитель / Знаменатель`; не прочиталось — 0. */
export function packFactor(r: PackRow): number {
  if (typeof r.Коэффициент === 'number' && r.Коэффициент > 0) return r.Коэффициент
  if (typeof r.Числитель === 'number' && typeof r.Знаменатель === 'number' && r.Знаменатель > 0) return r.Числитель / r.Знаменатель
  return 0
}

/** Поля справочника упаковок, которые читаем (`$select`): остальные 1С не отдаёт. */
export const PACK_FIELDS = ['Ref_Key', 'Owner', 'Owner_Type', 'Description', 'DeletionMark', 'Числитель', 'Знаменатель'] as const

/** Предел длины подписи упаковки: справка клиенту, а не описание. */
export const PACK_LABEL_MAX = 60

/** Упаковка-кандидат товара: коэффициент и подпись. */
export interface PackCandidate { factor: number, label: string }

/**
 * Добавляет упаковки страницы к кандидатам (GUID товара в нижнем регистре → упаковки с
 * коэффициентом больше 1). Упаковки наборов (не номенклатуры), помеченные на удаление и без
 * названия — пропускаем: подпись только для справки, без неё товар не хуже.
 */
export function foldPackRows(acc: Map<string, PackCandidate[]>, rows: PackRow[]): Map<string, PackCandidate[]> {
  for (const r of rows) {
    if (r.DeletionMark) continue
    if (r.Owner_Type && !r.Owner_Type.endsWith('Catalog_Номенклатура')) continue
    const owner = ref(r.Owner_Key ?? r.Owner)
    const label = (r.Description ?? '').trim().slice(0, PACK_LABEL_MAX).trim()
    const factor = packFactor(r)
    if (!owner || !label || factor <= 1) continue
    const list = acc.get(owner)
    if (list) list.push({ factor, label })
    else acc.set(owner, [{ factor, label }])
  }
  return acc
}

/**
 * Подпись упаковки товара: упаковка с коэффициентом, равным кратности товара, иначе самая
 * большая. При равенстве — первая по названию, чтобы подпись не менялась от порядка строк 1С.
 */
export function choosePack(cands: PackCandidate[] | undefined, packQty: number): string | undefined {
  if (!cands?.length) return undefined
  const sorted = [...cands].sort((x, y) => (x.label < y.label ? -1 : x.label > y.label ? 1 : 0))
  const exact = sorted.find(c => c.factor === packQty)
  if (exact) return exact.label
  let best = sorted[0]!
  for (const c of sorted) if (c.factor > best.factor) best = c
  return best.label
}

/** Подписи упаковок сразу по строкам (GUID в нижнем регистре → подпись); кратность — `packQtyOf`. */
export function packLabels(rows: PackRow[], packQtyOf: (guid: string) => number = () => 1): Map<string, string> {
  const acc = foldPackRows(new Map(), rows)
  return new Map([...acc].map(([k, v]) => [k, choosePack(v, packQtyOf(k))!]))
}

/**
 * Товар контракта из строки номенклатуры. Чего OData пока не даёт — запасные значения:
 * единица «шт», кратность и минимум 1, свойств и аналогов нет (docs/onec-odata.md).
 */
export function mapItem(row: NomenclatureRow, lookups: CatalogLookups, changedAt: string): ItemT {
  const unitKey = ref(row.ЕдиницаИзмерения_Key)
  const brandKey = ref(row.Марка_Key)
  const image = ref(row.ФайлКартинки_Key)
  return {
    guid: row.Ref_Key,
    sku: (row.Артикул ?? '').trim(),
    name: (row.art_НаименованиеДляСайта || row.Description || '').trim(),
    sectionGuid: ref(row.ВидНоменклатуры_Key) ?? ROOT_SECTION.guid,
    brand: (brandKey && lookups.brands.get(brandKey)) || '',
    unit: (unitKey && lookups.units.get(unitKey)) || 'шт',
    packQty: 1,
    minQty: 1,
    description: (row.Описание ?? '').trim(),
    properties: mapProperties(row.ДополнительныеРеквизиты, lookups),
    // Хэш картинки — по ссылке на файл: версию файла узнаем, когда дойдём до загрузки картинок.
    images: image ? [{ id: image, hash: image.replaceAll('-', '') }] : [],
    analogs: [],
    changedAt,
    deleted: row.DeletionMark === true,
  }
}

export class ODataClient {
  private readonly fetchImpl: typeof fetch
  private readonly base: string

  constructor(private readonly options: ODataOptions) {
    this.fetchImpl = options.fetch ?? fetch
    this.base = options.baseUrl.replace(/\/+$/, '')
  }

  /** Строки набора: `value` из ответа 1С. */
  list<T>(set: string, query: Record<string, string | number>, maxBytes?: number, rejectContinuation = false): Promise<T[]> {
    return this.listPath(encodeURIComponent(set), set, query, maxBytes, rejectContinuation)
  }

  /**
   * Строки по готовому пути: набор с функцией 1С (`…/SliceLast()`, `…/Balance(…)`).
   * `path` уже закодирован, `label` — для текста ошибки.
   */
  async listPath<T>(path: string, label: string, query: Record<string, string | number>, maxBytes = ODATA_MAX_RESPONSE, rejectContinuation = false): Promise<T[]> {
    const started = Date.now()
    const what = `${label}${query.$top !== undefined ? ` [$top=${query.$top}${query.$skip ? `, $skip=${query.$skip}` : ''}]` : ''}`
    try {
      const rows = await this.listPathRaw<T>(path, label, query, maxBytes, rejectContinuation)
      this.options.onRequest?.({ label: what, ms: Date.now() - started, rows: rows.length })
      return rows
    }
    catch (e) {
      this.options.onRequest?.({ label: what, ms: Date.now() - started, error: (e as Error).message })
      throw e
    }
  }

  private async listPathRaw<T>(path: string, label: string, query: Record<string, string | number>, maxBytes: number, rejectContinuation: boolean): Promise<T[]> {
    const set = label
    const qs = Object.entries({ ...query, $format: 'json' })
      .map(([k, v]) => `${k}=${encodeURIComponent(String(v))}`).join('&')
    const url = `${this.base}/${path}?${qs}`
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        headers: { authorization: onecAuthHeader(this.options.auth), accept: 'application/json' },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
      })
    }
    catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
      throw new OnecError(timeout ? 'timeout' : 'network', `1C OData ${set}: ${timeout ? 'timeout' : (e as Error).message}`)
    }
    if (!res.ok) {
      // Текст ошибки 1С — про запрос, а не про данные; режем до 200 знаков, чтобы стенд показал причину.
      throw new OnecError('http', `1C OData ${set}: HTTP ${res.status}${await errorDetail(res, query)}`, res.status)
    }
    // Предел ответа — до разбора: огромный ответ кладёт процесс ЛК по памяти (502, 2026-10-21).
    const tooBig = () => new OnecError('contract', `1C OData ${set}: response is larger than ${Math.round(maxBytes / 1048576)} MB`, res.status)
    if (Number(res.headers.get('content-length') ?? 0) > maxBytes) throw tooBig()
    const text = await readBodyLimited(res, maxBytes)
    if (text === null) throw tooBig()
    let body: { value?: unknown, 'odata.nextLink'?: unknown, '@odata.nextLink'?: unknown, '__next'?: unknown } | null
    try {
      body = JSON.parse(text) as NonNullable<typeof body>
    }
    catch {
      body = null
    }
    if (!body || !Array.isArray(body.value)) throw new OnecError('contract', `1C OData ${set}: no "value" array`, res.status)
    if (rejectContinuation && (body['odata.nextLink'] || body['@odata.nextLink'] || body.__next)) throw new OnecError('contract', `1C OData ${set}: unsupported server continuation`, res.status)
    return body.value as T[]
  }

  /** Чтение одного объекта по ключу: некоторые публикации 1С не допускают фильтр Ref_Key. */
  async getPath<T>(path: string, label: string): Promise<T> {
    let res: Response
    try {
      res = await this.fetchImpl(`${this.base}/${path}?$format=json`, {
        headers: { authorization: onecAuthHeader(this.options.auth), accept: 'application/json' },
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
      })
    }
    catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
      throw new OnecError(timeout ? 'timeout' : 'network', `1C OData ${label}: ${timeout ? 'timeout' : (e as Error).message}`)
    }
    if (!res.ok) throw new OnecError('http', `1C OData ${label}: HTTP ${res.status}`, res.status)
    const text = await readBodyLimited(res, ODATA_MAX_RESPONSE)
    if (text === null) throw new OnecError('contract', `1C OData ${label}: response is too large`, res.status)
    try {
      const body: unknown = JSON.parse(text)
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw new Error('object expected')
      return body as T
    }
    catch { throw new OnecError('contract', `1C OData ${label}: invalid object`, res.status) }
  }

  /**
   * Запись в 1С: `POST`/`PATCH` по готовому пути (`Document_X`, `Document_X(guid'…')/Post()`).
   * Ответ — объект 1С (или пусто у действий); ошибка 1С — текстом до 200 знаков, как у чтения.
   */
  async send<T = Record<string, unknown>>(method: 'POST' | 'PATCH', path: string, label: string, body?: unknown): Promise<T | null> {
    const started = Date.now()
    const url = `${this.base}/${path}${path.includes('?') ? '&' : '?'}$format=json`
    let res: Response
    try {
      res = await this.fetchImpl(url, {
        method,
        headers: { 'authorization': onecAuthHeader(this.options.auth), 'accept': 'application/json', 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 60_000),
      })
    }
    catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError')
      this.options.onRequest?.({ label: `${method} ${label}`, ms: Date.now() - started, error: timeout ? 'timeout' : 'network' })
      throw new OnecError(timeout ? 'timeout' : 'network', `1C OData ${method} ${label}: ${timeout ? 'timeout' : (e as Error).message}`)
    }
    const text = await readBodyLimited(res, ODATA_MAX_RESPONSE)
    if (!res.ok) {
      const why = odataErrorText(text)
      this.options.onRequest?.({ label: `${method} ${label}`, ms: Date.now() - started, error: `HTTP ${res.status}` })
      throw new OnecError('http', `1C OData ${method} ${label}: HTTP ${res.status}${why ? ` — ${why}` : ''}`, res.status)
    }
    this.options.onRequest?.({ label: `${method} ${label}`, ms: Date.now() - started, rows: 1 })
    if (!text) return null
    try {
      return JSON.parse(text) as T
    }
    catch {
      throw new OnecError('contract', `1C OData ${method} ${label}: response is not JSON`, res.status)
    }
  }

  /** Справочник «ссылка → наименование»; не опубликован или не читается — пустой, с причиной. */
  /** Названия характеристик: «Заголовок», если задан (так их видит пользователь), иначе наименование. */
  async propertyNames(): Promise<{ map: Map<string, string>, error?: string }> {
    const set = 'ChartOfCharacteristicTypes_ДополнительныеРеквизитыИСведения'
    try {
      const rows = await this.list<{ Ref_Key: string, Description?: string, Заголовок?: string }>(set, { $select: 'Ref_Key,Description,Заголовок' })
      return { map: new Map(rows.map(r => [r.Ref_Key.toLowerCase(), (r.Заголовок || r.Description || '').trim()])) }
    }
    catch {
      return this.names(set)
    }
  }

  async names(set: string): Promise<{ map: Map<string, string>, error?: string }> {
    try {
      const rows = await this.list<{ Ref_Key: string, Description?: string }>(set, { $select: 'Ref_Key,Description' })
      return { map: new Map(rows.map(r => [r.Ref_Key.toLowerCase(), (r.Description ?? '').trim()])) }
    }
    catch (e) {
      return { map: new Map(), error: (e as Error).message }
    }
  }

  /**
   * Страница каталога по контракту. Курсора нет — `changedSince` не поддерживается, каждый прогон
   * полный (docs/onec-odata.md). Разделы — группы номенклатуры, все на первой странице.
   */
  async catalog(params: { page?: number, pageSize?: number } = {}, lookups?: CatalogLookups): Promise<z.infer<typeof CatalogPage>> {
    const page = params.page ?? 1
    const pageSize = Math.min(params.pageSize ?? PAGE_SIZE_MAX, PAGE_SIZE_MAX)
    const changedAt = (this.options.now?.() ?? new Date()).toISOString()
    const look = lookups ?? await this.catalogLookups()
    const select = NOMENCLATURE_FIELDS.join(',')
    const sections = page === 1 ? await this.sections() : []
    // Одной строкой больше страницы — чтобы понять, есть ли следующая, без отдельного $count.
    const rows = await this.list<NomenclatureRow>('Catalog_Номенклатура', {
      $select: select,
      $filter: 'IsFolder eq false',
      $orderby: 'Ref_Key',
      $top: pageSize + 1,
      $skip: (page - 1) * pageSize,
    })
    const result = {
      sections,
      items: rows.slice(0, pageSize).map(r => mapItem(r, look, changedAt)),
      nextPage: rows.length > pageSize ? page + 1 : null,
    }
    const parsed = CatalogPage.safeParse(result)
    if (!parsed.success) {
      const where = parsed.error.issues.slice(0, 3).map(i => i.path.join('.')).join(', ')
      throw new OnecError('contract', `1C OData catalog: breaks contract at ${where}`)
    }
    return parsed.data
  }

  /** Разделы — виды номенклатуры, кроме помеченных на удаление, и «Без группы». */
  async sections(): Promise<SectionT[]> {
    const rows = await this.list<{ Ref_Key: string, Description?: string, Parent_Key?: string, DeletionMark?: boolean }>('Catalog_ВидыНоменклатуры', { $select: 'Ref_Key,Description,Parent_Key,DeletionMark' })
    return [ROOT_SECTION, ...rows.filter(r => !r.DeletionMark).map(mapSection)]
  }

  /**
   * Упаковки всех товаров — страницами по `ODATA_PAGE`: так запросов меньше, чем отбором по товарам.
   * Читаем только `PACK_FIELDS`; 1С не поняла `$select` (400 на первой странице) — читаем без него.
   * Страницы сворачиваются в кандидатов сразу, все строки в памяти не держим. Любой сбой (набор не
   * опубликован, 5xx, таймаут, слишком много страниц) — `null`: «упаковки неизвестны», а не «нет»;
   * каталог из-за справки не падает.
   */
  async loadPackLabels(): Promise<Map<string, PackCandidate[]> | null> {
    const set = 'Catalog_УпаковкиЕдиницыИзмерения'
    const maxPages = this.options.maxPages ?? ODATA_MAX_PAGES
    const acc = new Map<string, PackCandidate[]>()
    let select: string | undefined = PACK_FIELDS.join(',')
    try {
      for (let page = 0; ; page++) {
        if (page >= maxPages) throw new OnecError('contract', `1C OData ${set}: more than ${maxPages} pages`)
        const query = { $orderby: 'Ref_Key', $top: ODATA_PAGE, $skip: page * ODATA_PAGE }
        let part: PackRow[]
        try {
          part = await this.list<PackRow>(set, select ? { ...query, $select: select } : query)
        }
        catch (e) {
          if (!(select && page === 0 && e instanceof OnecError && e.status === 400)) throw e
          select = undefined
          part = await this.list<PackRow>(set, query)
        }
        foldPackRows(acc, part)
        if (part.length < ODATA_PAGE) break
      }
    }
    catch (e) {
      console.warn(`[onec:odata] packages unknown: ${(e as Error).message.slice(0, 120)}`)
      return null
    }
    return acc
  }

  /**
   * Каталог целиком — для синхронизации: разделы и все товары с версией объекта (`DataVersion`),
   * страницами по `ODATA_PAGE` строк. Момент изменения проставляет вызывающий по версии.
   */
  async catalogSnapshot(): Promise<{ sections: SectionT[], items: Array<{ item: ItemT, version: string }> }> {
    const look = await this.catalogLookups()
    const sections = await this.sections()
    const packs = await this.loadPackLabels()
    // Упаковки неизвестны — прежние подписи из базы: не стираем и версии не трогаем.
    const previous = packs ? null : (this.options.previousPackLabels?.() ?? new Map<string, string>())
    const select = NOMENCLATURE_FIELDS.join(',')
    const items: Array<{ item: ItemT, version: string }> = []
    for (let page = 0; ; page++) {
      if (page >= (this.options.maxPages ?? ODATA_MAX_PAGES)) throw new OnecError('contract', `1C OData Catalog_Номенклатура: more than ${this.options.maxPages ?? ODATA_MAX_PAGES} pages`)
      const rows = await this.list<NomenclatureRow>('Catalog_Номенклатура', { $select: select, $filter: 'IsFolder eq false', $orderby: 'Ref_Key', $top: ODATA_PAGE, $skip: page * ODATA_PAGE })
      for (const r of rows) {
        const item = mapItem(r, look, '')
        const guid = r.Ref_Key.toLowerCase()
        const packLabel = packs ? choosePack(packs.get(guid), item.packQty) : previous!.get(guid)
        if (packLabel) item.packLabel = packLabel
        // Характеристики и упаковка — часть версии: поменяли справочник 1С, а товар не трогали —
        // карточка всё равно обновится. Без упаковки хеш прежний (только характеристики): выкат
        // подписей не пересохраняет весь каталог.
        const hashed = packLabel ? [item.properties, packLabel] : item.properties
        items.push({ item, version: `${r.DataVersion ?? ''}|${createHash('sha1').update(JSON.stringify(hashed)).digest('hex').slice(0, 12)}` })
      }
      if (rows.length < ODATA_PAGE) break
    }
    return { sections, items }
  }

  /**
   * Картинка товара (§2.3) из `Catalog_НоменклатураПрисоединенныеФайлы`: хранится в базе 1С
   * (ответ программиста 2026-10-20). Тип — по расширению; не картинка — ошибка контракта.
   */
  async image(id: string): Promise<ImageFileT> {
    assertGuid(id)
    const set = 'Catalog_НоменклатураПрисоединенныеФайлы'
    const rows = await this.list<{ Ref_Key: string, Расширение?: string, ФайлХранилище_Base64Data?: string }>(set, {
      $select: 'Ref_Key,Расширение,ФайлХранилище_Base64Data',
      $filter: `Ref_Key eq guid'${id}'`,
      $top: 1,
    }, IMAGE_MAX_RESPONSE)
    const row = rows[0]
    if (!row) throw new OnecError('http', `1C OData ${set}: not found`, 404)
    let data = (row.ФайлХранилище_Base64Data ?? '').replace(/\s+/g, '')
    // Хранилище справочника пусто — данные файла в регистре «ДвоичныеДанныеФайлов» (так в БСП;
    // опубликован 2026-10-27). Измерение «Файл» составного типа — отбор через cast.
    if (!data) data = await this.fileBinary(set, id)
    // Тип — по содержимому: в 1С расширение бывает пустым или не тем (png с расширением jpg,
    // замер 2026-10-27: 25 из 300). Не картинка ни по содержимому, ни по расширению — отказ.
    const contentType = sniffImage(Buffer.from(data.slice(0, 24), 'base64')) ?? IMAGE_EXT[(row.Расширение ?? '').toLowerCase().replace(/^\./, '')]
    if (!contentType) throw new OnecError('contract', `1C OData ${set}: not an image (${(row.Расширение ?? '').slice(0, 10)})`)
    const parsed = ImageFile.safeParse({ id, hash: id.replaceAll('-', ''), contentType, data })
    if (!parsed.success) throw new OnecError('contract', `1C OData ${set}: image breaks contract at ${parsed.error.issues[0]?.path.join('.')}`)
    return parsed.data
  }

  /** Двоичные данные присоединённого файла из регистра; нет записи или поля — пустая строка. */
  private async fileBinary(fileSet: string, id: string): Promise<string> {
    const rows = await this.list<{ ДвоичныеДанныеФайла_Base64Data?: string }>('InformationRegister_ДвоичныеДанныеФайлов', {
      $filter: `Файл eq cast(guid'${id}', '${fileSet}')`,
      $top: 1,
    }, IMAGE_MAX_RESPONSE)
    return (rows[0]?.ДвоичныеДанныеФайла_Base64Data ?? '').replace(/\s+/g, '')
  }

  async catalogLookups(): Promise<CatalogLookups & { missing: string[] }> {
    // По очереди: 1С держим на одном запросе за раз (onecGuard).
    const units = await this.names('Catalog_УпаковкиЕдиницыИзмерения')
    const brands = await this.names('Catalog_Марки')
    const properties = await this.propertyNames()
    const propertyValues = new Map<string, string>()
    const missing = [units.error && 'Catalog_УпаковкиЕдиницыИзмерения', brands.error && 'Catalog_Марки', properties.error && 'ChartOfCharacteristicTypes_ДополнительныеРеквизитыИСведения']
    for (const set of PROPERTY_REF_TYPES) {
      const v = await this.names(set)
      for (const [k, n] of v.map) propertyValues.set(k, n)
      missing.push(v.error && set)
    }
    return { units: units.map, brands: brands.map, properties: properties.map, propertyValues, missing: missing.filter((x): x is string => !!x) }
  }

  /**
   * Прайс по видам цен (§2.4) — действующие цены: срез последних
   * `InformationRegister_ЦеныНоменклатуры_RecordType/SliceLast()` страницами; запасной путь —
   * `InformationRegister_ЦеныНоменклатуры/SliceLast()`; оба отказали — пустой результат, причины в `tried`.
   * Курсора нет: каждый прогон полный. `priceTypes` — только эти виды цен (меньше читать).
   */
  async prices(opts: { priceTypes?: string[], limit?: number, items?: string[] } = {}): Promise<PricesResult> {
    const filter: Record<string, string> = opts.priceTypes?.length ? { $filter: opts.priceTypes.map(g => `ВидЦены_Key eq guid'${assertGuid(g)}'`).join(' or ') } : {}
    // Цены продажи — в `ЦеныНоменклатуры` (ответ программиста 1С 2026-10-21; `ЦеныНоменклатуры25`
    // пуст). Срез последних 1С отдаёт; читаем его страницами: в регистре более 4 млн записей (история цен),
    // один большой ответ кладёт процесс ЛК по памяти (502 того же дня).
    const register = PRICE_REGISTERS[0]
    const pageSize = Math.min(opts.limit ?? ODATA_PAGE, ODATA_PAGE)
    const tried: string[] = []
    const via: PricesResult['via'] = 'slice'
    // Регистр подчинён регистратору: `…/SliceLast()` у самого набора 1С отвергает («лишние
    // сегменты в запросе к контейнеру сущностей», прогон 2026-10-21) — срез берём у `_RecordType`.
    // Прежний путь оставлен запасным: на какой из них ответит база, видно в `tried`.
    let rows: PriceRow[] = []
    // Только нужные поля: без `$select` 1С отдаёт строку целиком, и срез 121 тыс. строк весил ~100 МБ
    // и ронял контейнер (512 МБ) на стенде 2026-10-23. Не примет `$select` — читаем как раньше.
    // Наборы полей — по очереди: имена измерений у баз разные (тестовая база 2026-10-26 не знает
    // `ХарактеристикаЦО_Key`, #97). Ни один не подошёл — срез целиком.
    const attempts = [`${register}_RecordType`, register].flatMap(base => [
      ...(base.endsWith('_RecordType') ? [PRICE_SELECT_CO] : []),
      PRICE_SELECT_PLAIN,
      PRICE_SELECT_MIN,
      null,
    ].map(select => ({ base, select })))
    for (const { base, select } of attempts) {
      const slice = `${encodeURIComponent(base)}/SliceLast()`
      try {
        rows = []
        for (let page = 0; ; page++) {
          const chunk = await this.listPath<PriceRow>(slice, `${base}/SliceLast`, { ...filter, ...(select ? { $select: select } : {}), $top: pageSize, $skip: page * pageSize })
          // Держим только поля строки цены: остальное в ответе (без `$select`) — лишняя память.
          for (const r of chunk) rows.push(slimPriceRow(r))
          if (chunk.length < pageSize || (opts.limit && rows.length >= opts.limit)) break
          if (page >= (this.options.maxPages ?? ODATA_MAX_PAGES)) throw new OnecError('contract', `1C OData ${base}/SliceLast: more than ${this.options.maxPages ?? ODATA_MAX_PAGES} pages`)
        }
        break
      }
      catch (e) {
        if (!(e instanceof OnecError) || e.kind !== 'http') throw e
        tried.push(`${base}/SliceLast${select ? ' $select' : ''}: ${e.message}`)
      }
    }
    const currencies = await this.currencies()
    const vat = await this.vatByItem(opts.items ?? (opts.limit ? [...new Set(rows.map(r => r.Номенклатура_Key))].slice(0, 20) : undefined))
    const stats = emptyPriceStats()
    const items = mapPrices(rows, { currencies: currencies.map, vat: vat.map }, stats)
    return {
      items: checked(Price, items, 'prices'),
      via,
      register,
      tried,
      stats,
      missing: [currencies.error && 'Catalog_Валюты', vat.error && 'Catalog_СтавкиНДС'].filter((x): x is string => !!x),
    }
  }

  /**
   * Записи регистра, подчинённого регистратору: набор `InformationRegister_X` — это наборы записей
   * документов (`Recorder` + `RecordSet`). Читаем страницами и разворачиваем строки.
   */
  async recordSets(set: string, pageSize = 200, maxPages = 2000, partial = false): Promise<PriceRow[]> {
    const out: PriceRow[] = []
    for (let page = 0; page < maxPages; page++) {
      const sets = await this.list<{ RecordSet?: PriceRow[] }>(set, { $top: pageSize, $skip: page * pageSize })
      for (const rs of sets) out.push(...(rs.RecordSet ?? []))
      if (sets.length < pageSize) return out
    }
    if (partial) return out
    throw new OnecError('contract', `1C OData ${set}: more than ${maxPages} pages`)
  }

  /** Остатки (§2.5): `ВНаличии − КОтгрузке` по номенклатуре и складу. */
  async stock(): Promise<StockT[]> {
    const set = 'AccumulationRegister_ТоварыНаСкладах'
    const rows = await this.listPath<StockRow>(
      `${encodeURIComponent(set)}/Balance(Dimensions='${encodeURIComponent('Номенклатура,Склад')}')`,
      `${set}/Balance`,
      { $select: 'Номенклатура_Key,Склад_Key,ВНаличииBalance,КОтгрузкеBalance' },
    )
    const warehouses = await this.names('Catalog_Склады')
    const changedAt = (this.options.now?.() ?? new Date()).toISOString()
    const only = new Set((this.options.stockWarehouses ?? []).map(n => n.trim().toLowerCase()).filter(Boolean))
    const all = mapStock(rows, warehouses.map, changedAt)
    return checked(Stock, only.size ? all.filter(s => only.has(s.warehouseName.trim().toLowerCase())) : all, 'stock')
  }

  /** Валюта по ссылке: буквенный код из наименования или по числовому коду. */
  async currencies(): Promise<{ map: Map<string, string>, error?: string }> {
    try {
      const rows = await this.list<{ Ref_Key: string, Code?: string, Description?: string }>('Catalog_Валюты', { $select: 'Ref_Key,Code,Description' })
      return { map: new Map(rows.flatMap((r) => {
        const code = currencyCode(r.Code, r.Description)
        return code ? [[r.Ref_Key.toLowerCase(), code] as const] : []
      })) }
    }
    catch (e) {
      return { map: new Map(), error: (e as Error).message }
    }
  }

  /** Ставка НДС товара в процентах: номенклатура → `Catalog_СтавкиНДС`. */
  /** `items` — только эти товары (стенд): весь справочник ради образца не читаем. */
  async vatByItem(items?: string[]): Promise<{ map: Map<string, number>, error?: string }> {
    try {
      const rates = await this.list<{ Ref_Key: string, Description?: string, Ставка?: number }>('Catalog_СтавкиНДС', {})
      const rate = new Map(rates.map(r => [r.Ref_Key.toLowerCase(), vatPercent(r.Ставка, r.Description)]))
      if (items && !items.length) return { map: new Map() }
      const filter = items ? items.map(g => `Ref_Key eq guid'${assertGuid(g)}'`).join(' or ') : 'IsFolder eq false'
      const rows = await this.list<{ Ref_Key: string, СтавкаНДС_Key?: string }>('Catalog_Номенклатура', { $select: 'Ref_Key,СтавкаНДС_Key', $filter: filter })
      return { map: new Map(rows.flatMap((i) => {
        const v = ref(i.СтавкаНДС_Key) && rate.get(ref(i.СтавкаНДС_Key)!)
        return typeof v === 'number' ? [[i.Ref_Key.toLowerCase(), v] as const] : []
      })) }
    }
    catch (e) {
      return { map: new Map(), error: (e as Error).message }
    }
  }
}

/** Регистры цен по порядку попыток (docs/onec-odata.md). */
export const PRICE_REGISTERS = ['InformationRegister_ЦеныНоменклатуры'] as const
/** Строк за один запрос OData (каталог, срез цен) и предел страниц: 500 × 5000 = 2,5 млн строк. */
export const ODATA_PAGE = 5000

/**
 * Предел `$filter` в адресе (после кодирования). IIS перед 1С режет строку запроса длиннее ~2 КБ
 * ответом «404.15» (стенд 2026-11-02: 40 ссылок через `or` — а кириллица в адресе в 6 раз длиннее).
 */
export const FILTER_MAX_ENCODED = 1200

/** Условия `a or b or …` пачками, чтобы закодированный `$filter` не превысил предел IIS. */
export function orFilters(terms: string[], max = FILTER_MAX_ENCODED): string[] {
  const out: string[] = []
  let cur: string[] = []
  let len = 0
  for (const t of terms) {
    const add = encodeURIComponent(cur.length ? ` or ${t}` : t).length
    if (cur.length && len + add > max) {
      out.push(cur.join(' or '))
      cur = []
      len = 0
    }
    len += encodeURIComponent(cur.length ? ` or ${t}` : t).length
    cur.push(t)
  }
  if (cur.length) out.push(cur.join(' or '))
  return out
}

/**
 * Причина отказа 1С для журнала: текст `odata.error`, а если ответ не JSON (404 без текста от
 * веб-сервера, стенд 2026-11-02) — начало тела и какие параметры запроса были. Без значений отбора:
 * только имена параметров и длина адреса.
 */
export async function errorDetail(res: Response, query: Record<string, string | number> = {}): Promise<string> {
  const text = await res.text().catch(() => '')
  let raw: string
  try {
    raw = (JSON.parse(text) as { 'odata.error'?: { message?: { value?: string } } })?.['odata.error']?.message?.value ?? ''
  }
  catch {
    raw = text.replace(/<[^>]+>/g, ' ')
  }
  const why = raw.replace(/\s+/g, ' ').trim().slice(0, 200)
  const params = Object.keys(query).join(',')
  return why ? ` — ${why}` : ` — пустой ответ (параметры: ${params || 'нет'})`
}
/** Предел одного ответа OData и ответа с картинкой (base64 до 5 МБ файла — около 7 МБ строки). */
export const ODATA_MAX_RESPONSE = 64 * 1024 * 1024
export const IMAGE_MAX_RESPONSE = 8 * 1024 * 1024
const IMAGE_EXT: Record<string, 'image/jpeg' | 'image/png' | 'image/webp'> = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp' }
export const ODATA_MAX_PAGES = 500

export interface PriceStats {
  read: number
  inactive: number
  /** Цена характеристики или упаковки — ЛК продаёт товар целиком. */
  variant: number
  noRef: number
  noCurrency: number
  /** Товаров без ставки НДС: цена клиенту — по ставке 0. */
  noVat: number
  noPrice: number
  /** Цена 0 — уходит как удалённая: в ЛК «нет цены». */
  zero: number
}
export const emptyPriceStats = (): PriceStats => ({ read: 0, inactive: 0, variant: 0, noRef: 0, noCurrency: 0, noPrice: 0, zero: 0, noVat: 0 })

export interface PricesResult {
  items: PriceT[]
  via: 'slice' | 'records'
  /** Регистр, из которого прочитаны цены. */
  register: string
  /** Что не сработало до удачного пути — для стенда. */
  tried: string[]
  stats: PriceStats
  missing: string[]
}

/** Поля среза цен: регистр `…_RecordType` — с измерениями «ЦО», прежний — без них. */
export const PRICE_SELECT_CO = 'Period,Active,Номенклатура_Key,ВидЦены_Key,Цена,Валюта_Key,ХарактеристикаЦО_Key,УпаковкаЦО_Key'
export const PRICE_SELECT_PLAIN = 'Period,Active,Номенклатура_Key,ВидЦены_Key,Цена,Валюта_Key,Характеристика_Key,Упаковка_Key'
/** Минимум для цены: без измерений характеристики и упаковки (по ответу 1С они не используются). */
export const PRICE_SELECT_MIN = 'Period,Номенклатура_Key,ВидЦены_Key,Цена,Валюта_Key'

/** Копия строки цены только с нужными полями: сырые строки OData без `$select` в разы тяжелее. */
export function slimPriceRow(r: PriceRow): PriceRow {
  const out: PriceRow = { Номенклатура_Key: r.Номенклатура_Key, ВидЦены_Key: r.ВидЦены_Key }
  for (const k of ['Period', 'Active', 'Цена', 'Валюта_Key', 'ХарактеристикаЦО_Key', 'УпаковкаЦО_Key', 'Характеристика_Key', 'Упаковка_Key'] as const) {
    if (r[k] !== undefined) (out as unknown as Record<string, unknown>)[k] = r[k]
  }
  return out
}

export interface PriceRow {
  Period?: string
  Active?: boolean
  Номенклатура_Key: string
  ВидЦены_Key: string
  Цена?: number
  Валюта_Key?: string
  ХарактеристикаЦО_Key?: string
  УпаковкаЦО_Key?: string
  /** Прежний регистр `ЦеныНоменклатуры`: те же измерения без «ЦО». */
  Характеристика_Key?: string
  Упаковка_Key?: string
}

export interface StockRow {
  Номенклатура_Key: string
  Склад_Key: string
  ВНаличииBalance?: number
  КОтгрузкеBalance?: number
}

/** Часовой пояс дат 1С: база в Минске, даты в OData без смещения. */
export const ONEC_TZ = '+03:00'
const ISO_NUM: Record<string, string> = { 933: 'BYN', 643: 'RUB', 840: 'USD', 978: 'EUR', 156: 'CNY', 985: 'PLN' }

export function currencyCode(code?: string, description?: string): string | null {
  const d = (description ?? '').trim().toUpperCase()
  if (/^[A-Z]{3}$/.test(d)) return d
  const c = (code ?? '').trim()
  if (/^[A-Z]{3}$/.test(c.toUpperCase())) return c.toUpperCase()
  return ISO_NUM[String(Number(c))] ?? null
}

/** «20%», «Без НДС», число из поля `Ставка`. */
export function vatPercent(rate?: number, description?: string): number {
  if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0) return rate
  const m = /(\d+(?:[.,]\d+)?)\s*%/.exec(description ?? '')
  return m ? Number(m[1]!.replace(',', '.')) : 0
}

/** GUID для `$filter`: в запрос 1С попадает только строго такой вид, без кавычек и операторов. */
export function assertGuid(g: string): string {
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(g)) throw new OnecError('contract', '1C OData: id is not a GUID')
  return g
}

const money = (v: number) => Math.round(v * 100) / 100

/**
 * Действующая цена на товар и вид цен. Цены характеристик и упаковок ЛК не продаёт — пропускаем;
 * при чтении записей (`records`) берём последнюю активную по дате. Без валюты строку не отдаём:
 * цену в неизвестной валюте клиенту не покажешь.
 */
export function mapPrices(rows: PriceRow[], look: { currencies: Map<string, string>, vat: Map<string, number> }, stats = emptyPriceStats()): PriceT[] {
  const last = new Map<string, PriceRow>()
  stats.read += rows.length
  for (const r of rows) {
    if (r.Active === false) { stats.inactive++; continue }
    if (ref(r.ХарактеристикаЦО_Key) || ref(r.УпаковкаЦО_Key) || ref(r.Характеристика_Key)) { stats.variant++; continue }
    const item = ref(r.Номенклатура_Key)
    const type = ref(r.ВидЦены_Key)
    if (!item || !type) { stats.noRef++; continue }
    const key = `${item}|${type}`
    const prev = last.get(key)
    if (!prev || (r.Period ?? '') >= (prev.Period ?? '')) last.set(key, r)
  }
  const noVat = new Set<string>()
  const vatOf = (item: string) => {
    const v = look.vat.get(item)
    if (v === undefined) noVat.add(item)
    return v ?? 0
  }
  const out: PriceT[] = []
  for (const r of last.values()) {
    const currency = ref(r.Валюта_Key) && look.currencies.get(ref(r.Валюта_Key)!)
    if (!currency) { stats.noCurrency++; continue }
    if (typeof r.Цена !== 'number' || r.Цена < 0) { stats.noPrice++; continue }
    // Цена 0 — «цены нет»: клиенту её не показываем и прежнюю ненулевую из ЛК убираем.
    if (money(r.Цена) === 0) stats.zero++
    const item = ref(r.Номенклатура_Key)!
    out.push({
      priceTypeGuid: ref(r.ВидЦены_Key)!,
      itemGuid: item,
      price: money(r.Цена),
      currency,
      vatRate: vatOf(item),
      changedAt: `${(r.Period ?? '2000-01-01T00:00:00').slice(0, 19)}${ONEC_TZ}`,
      deleted: money(r.Цена) === 0,
    })
  }
  stats.noVat += noVat.size
  // Один раз за прогон, без ПДн — только число: без ставки клиент увидит цену без НДС.
  if (noVat.size) console.warn(`[onec:prices] товаров без ставки НДС: ${noVat.size} — цена клиенту по ставке 0`)
  return out
}

/** Свободный остаток: `ВНаличии − КОтгрузке`, не меньше нуля; пустые склады и товары пропускаем. */
export function mapStock(rows: StockRow[], warehouses: Map<string, string>, changedAt: string): StockT[] {
  return rows.flatMap((r) => {
    const item = ref(r.Номенклатура_Key)
    const wh = ref(r.Склад_Key)
    if (!item || !wh) return []
    const available = Math.max(0, (r.ВНаличииBalance ?? 0) - (r.КОтгрузкеBalance ?? 0))
    return [{ itemGuid: item, warehouseGuid: wh, warehouseName: warehouses.get(wh) ?? '', available: Math.round(available * 1000) / 1000, changedAt }]
  })
}

function checked<T>(schema: z.ZodType<T>, rows: T[], what: string): T[] {
  for (const [i, row] of rows.entries()) {
    const parsed = schema.safeParse(row)
    if (!parsed.success) throw new OnecError('contract', `1C OData ${what}: row ${i} breaks contract at ${parsed.error.issues.slice(0, 3).map(x => x.path.join('.')).join(', ')}`)
  }
  return rows
}

/**
 * Тело ответа не больше `maxBytes` байт, иначе `null`. Читается потоком и обрывается на пределе:
 * ответ без `content-length` (chunked через прокси) иначе лёг бы в память целиком (ревью PR #62).
 */
export async function readBodyLimited(res: Response, maxBytes: number): Promise<string | null> {
  if (!res.body) return ''
  const reader = res.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > maxBytes) {
        await reader.cancel().catch(() => {})
        return null
      }
      chunks.push(value)
    }
  }
  catch {
    return ''
  }
  return Buffer.concat(chunks).toString('utf8')
}

/** Текст ошибки 1С из ответа OData, до 200 знаков; не разобрался — пусто. */
export function odataErrorText(text: string | null): string {
  try {
    return (JSON.parse(text ?? '') as { 'odata.error'?: { message?: { value?: string } } })['odata.error']?.message?.value?.replace(/\s+/g, ' ').slice(0, 200) ?? ''
  }
  catch {
    return ''
  }
}
