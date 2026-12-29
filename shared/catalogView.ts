/** Формы ответов каталога для экранов — одно описание для сервера и страниц. */
export type PriceStatus = 'ok' | 'no-contract' | 'unavailable'

/** `value` — цена с НДС, `net` — без НДС (прайс 1С). */
export interface ItemPriceView { value: number, net: number, currency: string, vatRate: number }

export interface CatalogItemView {
  guid: string
  sku: string
  name: string
  sectionGuid: string
  brand: string
  unit: string
  packQty: number
  minQty: number
  /** Упаковка для справки — «уп (12 шт)»; пусто — не показываем. */
  packLabel: string
  available: number
  image: string | null
  price: ItemPriceView | null
}

/** Группа поиска: точный раздел товара и число совпадений во всей выборке. */
export interface CatalogSearchGroup { guid: string, path: string[], count: number }

export interface CatalogPageView { items: CatalogItemView[], total: number, priceStatus: PriceStatus, groups: CatalogSearchGroup[] }

export interface CatalogItemDetailsView extends CatalogItemView {
  description: string
  properties: Record<string, string>
  images: string[]
  stock: { warehouseGuid: string, warehouseName: string, available: number }[]
  analogs: CatalogItemView[]
}

/** Подпись цены, когда её нет: «нет договора» и «не ответила система» — разные вещи для клиента. */
export function missingPriceText(status: PriceStatus): string {
  if (status === 'no-contract') return 'Цены появятся после подключения договора — обратитесь к менеджеру'
  if (status === 'unavailable') return 'Цена временно недоступна'
  return 'Цена по запросу у менеджера'
}
