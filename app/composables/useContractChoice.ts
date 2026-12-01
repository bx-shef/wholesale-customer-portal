import type { ClientDataResponse } from '~~/shared/clientData'

/**
 * Выбор соглашения клиентом (#46) — общий для корзины и профиля: список действующих соглашений,
 * выбранное и смена через `POST /api/contract`. После смены каталог без сети стирается (в нём цены
 * прежнего соглашения), затем вызывается `onChanged` — страница перечитывает свои данные.
 */
export function useContractChoice(onChanged: () => unknown | Promise<unknown>) {
  const clientData = useState<ClientDataResponse | null>('client-data', () => null)
  const items = computed(() => (clientData.value?.contracts ?? []).map(c => ({ label: c.label, value: c.guid })))
  const guid = ref(clientData.value?.selected ?? '')
  watch(() => clientData.value?.selected, (v) => { if (v && !guid.value) guid.value = v })
  const error = ref('')
  async function choose(next: string) {
    if (!next || next === clientData.value?.selected) return
    error.value = ''
    try {
      const r = await $fetch<{ selected: string | null }>('/api/contract', { method: 'POST', body: { guid: next } })
      if (clientData.value) clientData.value = { ...clientData.value, selected: r.selected }
      const companyId = useNuxtData<{ company: { id: number } }>('me').data.value?.company.id
      await clearCatalogCache()
      if (companyId) setCacheCompany(companyId)
      await onChanged()
    }
    catch {
      error.value = 'Не удалось сменить соглашение. Повторите.'
      guid.value = clientData.value?.selected ?? ''
    }
  }
  watch(guid, choose)
  return { items, guid, error }
}
