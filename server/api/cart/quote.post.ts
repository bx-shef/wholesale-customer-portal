import { chooseContract } from '../../utils/clients'
// Пересчёт корзины на сервере: цены договора, кратность, остатки, итог.
export default defineEventHandler(async (event) => {
  const ctx = await orderContext(event)
  takeLimit(limits.quote, ctx.session.contactId)
  // Минимальная сумма — по соглашению, которое выбрано для заявки (#46).
  const client = ctx.pricing.status === 'ok' ? useClientStore().get(ctx.pricing.clientGuid) : null
  const contract = client && !client.deleted && ctx.pricing.status === 'ok' ? chooseContract(client, ctx.pricing.contractGuid) : null
  return quoteCart(parseCartLines(await readBody(event)), ctx.store, ctx.pricing, ctx.prices, readServerEnv().orderStockMode, contract?.minOrderSum ?? 0)
})
