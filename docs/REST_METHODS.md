# Исходящие вызовы REST Битрикс24

> Last reviewed: 2026-12-21

Реестр каждого метода, который зовёт ЛК. Добавили вызов в код — добавьте строку сюда:
`tests/repoGuards.test.ts` сверяет имена методов в `app/`, `server/`, `shared/`, `scripts/` с этим
файлом и краснеет на пропуске. Формат — из bx-shef/invoice-from-tasks.

Сигнатуры не дублируются: источник — MCP `b24-dev-mcp`. Здесь — кто зовёт, каким транспортом и
какие грабли уже известны.

**Транспорт.** «Приложение» — токен локального приложения коробки на сервере ЛК
(`server/utils/b24.ts`; вебхук отменён 14.10.2026, им пользуется только `pnpm b24:setup` на
тестовом стенде). «Приложение (фрейм)» — вызов из страницы встройки в браузере сотрудника.
«Токен фрейма сотрудника» — вызов сервера от имени менеджера, открывшего вкладку: его права CRM.

**Статус.** 📄 — сверено с документацией MCP, на живом портале не проверялось; ✅ — проверено на
тестовой коробке.

| Метод | Кто зовёт | Транспорт | Статус | Заметки |
| --- | --- | --- | --- | --- |
| `crm.type.list` | `shared/b24SetupRun.ts`, `server/services/b24Access.ts`, `b24Orders.ts` | приложение | 📄 | ответ `result.types[]`; `id` типа ≠ `entityTypeId` |
| `crm.type.add` | `shared/b24Setup.ts` | приложение | 📄 | «Доступ в ЛК» («Рейсы» сняты 2026-10-19: график ведётся в 1С) |
| `userfieldconfig.list` | `shared/b24SetupRun.ts` | приложение | 📄 | `entityId` смарт-процесса — `CRM_<id типа>` |
| `userfieldconfig.add` | `shared/b24Setup.ts` | приложение | 📄 | код поля `UF_CRM_<id типа>_<POSTFIX>` |
| `crm.category.list` | `shared/b24SetupRun.ts`, `server/services/b24Orders.ts` | приложение | 📄 | ответ `result.categories[]`; воронки сделок — по названию (А_ФЕРМЕРЫ, В_ФЕРМЕРЫ, РОЗНИЦА, ХАНТЕРЫ, НА ПРОРАБОТКУ, «Заявки ЛК (deprecated)», `shared/dealFunnels.ts`) |
| `crm.item.fields` | `server/services/b24Access.ts`, `b24Orders.ts` | приложение | 📄 | ключи UF в `crm.item.*` — camelCase, правило не описано: ищем по исходному коду поля; «Причина отказа» и «Дата последнего платежа» — по названию поля (`title`), значение списка — по тексту (кэш 10 минут) |
| `crm.duplicate.findbycomm` | `server/services/b24Access.ts` | приложение | 📄 | контакт по телефону/email; до 20 значений; пустой ответ — массив, не объект; телефон шлём в двух записях (с «+» и без) — как CRM хранит «+», не описано |
| `crm.item.list` | `server/services/b24Access.ts`, `b24Orders.ts`, `server/utils/guidCheck.ts` | приложение | 📄 | «Доступ в ЛК» по одному `contactId` (оператор «в списке» не описан); результат перепроверяем; сверка с 1С — 5 последних компаний обмена (`originatorId = ONE_C`, `order: updatedTime DESC`), источник перепроверяем по ответу |
| `crm.item.get` | `server/services/b24Access.ts`, `b24Orders.ts`, `server/api/callback.post.ts` | приложение | 📄 | запись доступа; компания (`entityTypeId: 4`) — название и GUID 1С из связи обмена (`originatorId = ONE_C`, `originId`, `shared/onecLink.ts`). «Нет записи» — только NOT_FOUND; прочие сбои пробрасываются (иначе простой CRM = отзыв ключа); контакт (`entityTypeId: 3`) — имя для «Заказать звонок»; сделка (`entityTypeId: 2`) — `stageId`, `assignedById` (кому дело «Обработать заявку из ЛК»), `originId` (перечитать метку после занятия), `title` (повтор: занятая или своя); компания — `assignedById` (ответственный новой сделки); `movedTime` своей закрытой сделки — окно поиска копии робота |
| `crm.item.add` | `server/services/b24Access.ts` | приложение | 📄 | новая запись доступа с `contactId`, `companyId` (компании ЛК не создаёт — решение владельца 2026-10-22) |
| `crm.item.update` | `server/services/b24Access.ts`, `b24Orders.ts` | приложение | 📄 | перевыпуск, отзыв, последний вход; стадия сделки по статусу 1С; занять сделку клиента под заявку — `categoryId` + `stageId` + `originatorId`/`originId`; при отмене в 1С — «Причина отказа» вместе со стадией; «Дата последнего платежа» при «Отгружен» (смена воронки через `categoryId` в карточке метода не описана — проверено на портале клиента 07.12.2026) |
| `crm.contact.company.items.get` | `server/services/b24Access.ts` | приложение | 📄 | ключ выдаётся только контакту, привязанному к компании |
| `user.get` | `server/utils/profile.ts` | приложение | 📄 | менеджер компании по `ASSIGNED_BY_ID` для профиля |
| `crm.deal.list` | `server/services/b24Orders.ts` | приложение | 📄 | поиск сделки по `ORIGINATOR_ID` + `ORIGIN_ID` — повторная отправка заявки не плодит сделок; открытые сделки компании (`COMPANY_ID`, `CLOSED: 'N'`, `OPPORTUNITY` — с суммой не занимаем) — какую занять под заявку; проверка возможных копий перед изменением закрытой сделки: окно от −1 до +10 минут, в рабочих воронках стадия «База клиентов», в прежней без этой стадии — любая; фильтр перепроверяем по ответу |
| `crm.deal.add` | `server/services/b24Orders.ts` | приложение | 📄 | заявка: воронка А_ФЕРМЕРЫ или В_ФЕРМЕРЫ, `STAGE_ID` «Проявил активность», `ASSIGNED_BY_ID` — ответственный компании, `COMPANY_ID`, `CONTACT_IDS`; та же сделка без товаров — при выдаче ключа клиенту без открытых сделок (`ORIGIN_ID = access-{companyId}`); `COMMENTS` поддерживает BB-коды — текст клиента обезврежен (`neutralizeBb`) |
| `crm.deal.productrows.get` | `server/services/b24Orders.ts` | приложение | 📄 | чтение товаров своей сделки и возможных копий перед синхронизацией; метод помечен устаревшим, как `set` |
| `crm.deal.productrows.set` | `server/services/b24Orders.ts` | приложение | 📄 | товары без каталога Б24 (`PRODUCT_ID: 0`), прайс 1С без НДС — `TAX_INCLUDED: 'N'`, `PRICE` — с налогом (итог строки / количество, без округления: итог совпадает с корзиной и 1С), `PRICE_EXCLUSIVE`/`PRICE_NETTO` — без налога; метод помечен устаревшим; перезаписывает строки целиком, повтор безопасен |
| `crm.activity.todo.add` | `server/services/b24Orders.ts` | приложение | 📄 | «Заказать звонок»: дело на компании (`ownerTypeId: 4`) ответственному; «Обработать заявку из ЛК» — дело на сделке (`ownerTypeId: 2`); срок +1 ч, напоминание сразу; ответ `{ id }` |
| `crm.status.list` | `server/services/b24Orders.ts` | приложение | 📄 | стадии воронок А_ФЕРМЕРЫ, В_ФЕРМЕРЫ и прежней «Заявки ЛК» (кэш 10 минут); чужой воронки — по требованию, если сделку унесли: `ENTITY_ID: DEAL_STAGE_<id воронки>` (у воронки 0 — `DEAL_STAGE`), роль стадии — по названию; семантика из `SEMANTICS` / `EXTRA.SEMANTICS` (рабочая, успех, провал) — по ней, а не по шаблону ID стадии, решаем «подтверждена» и «закрыта» |
| `crm.timeline.comment.list` | `server/services/b24Orders.ts` | приложение | 📄 | поиск маркера синхронизации в комментариях сделки по страницам для повтора после сбоя |
| `crm.timeline.comment.add` | `server/services/b24Orders.ts` | приложение | 📄 | комментарий в ленте сделки: заказ 1С создан, статус из 1С; текст заявки в занятой сделке клиента (`ENTITY_TYPE: 'deal'`) |
| `crm.company.contact.items.get` | `server/services/b24Access.ts` | токен фрейма сотрудника | 📄 | контакты компании для вкладки; несуществующая компания — пустой массив, не ошибка |
| `crm.contact.get` | `server/services/b24Access.ts` | токен фрейма сотрудника | 📄 | имя, `PHONE[]`, `EMAIL[]` (мультиполя `{ VALUE }`) контакта для вкладки |
| `crm.company.get` | `server/utils/managerTab.ts` | токен фрейма сотрудника | 📄 | сотрудник видит компанию; сверяем `ID`, `ASSIGNED_BY_ID` — ответственный |
| `user.current` | `server/utils/managerTab.ts`, `deliveriesTab.ts` | токен фрейма сотрудника | 📄 | кто открыл вкладку: `ID` сверяем с ответственным за компанию |
| `user.admin` | `server/utils/managerTab.ts`, `deliveriesTab.ts` | токен фрейма сотрудника | 📄 | администратор портала выдаёт ключи и не будучи ответственным; ответ — `true`/`false` |
| `placement.unbind` | `app/pages/b24/install.vue` | приложение (фрейм) | 📄 | перед `bind` при переустановке — сменить обработчик иначе нельзя; ошибку глотаем |
| `placement.bind` | `app/pages/b24/install.vue` | приложение (фрейм) | 📄 | вкладка `CRM_COMPANY_DETAIL_TAB` «Личный кабинет»; вебхуком нельзя (`WRONG_AUTH_TYPE`) |

## Долг: устаревшие методы

Документация (MCP `b24-dev-mcp`, карточки `crm.deal.get`, `crm.deal.fields`) помечает `crm.deal.*`
как DEPRECATED: «развитие метода остановлено», рекомендован `crm.item.*`. Заявки этапа 4а создаются
через `crm.deal.list`, `crm.deal.add`, `crm.deal.productrows.set` — они работают, но это долг:
перейти на `crm.item.list`/`crm.item.add` с `entityTypeId: 2` и `crm.item.productrow.set` с проверкой
на коробке и тестом идемпотентности по `originatorId`/`originId` — до пилота (этап 7). Новые вызовы
этапа 4б (стадия сделки, перевод стадии) уже идут через `crm.item.*`.

## Что делается только из контекста приложения

`placement.bind` (вкладка `CRM_COMPANY_DETAIL_TAB`) и `event.bind` требуют контекста приложения:
документация `placement.bind` прямо называет ошибку `WRONG_AUTH_TYPE … Application context
required`. Вкладку ставит страница установки локального приложения `/b24/install` (`docs/DEPLOY_BITRIXVM.md`).

### `crm.measure.list`

✅ Проверено в ALGENA: доступно приложению с правом `crm`, возвращает `CODE`, `MEASURE_TITLE` и `SYMBOL_RUS`; применяется для подбора кода единицы перед записью товарных строк. При неоднозначности запись откладывается. Предпочтительный `catalog.measure.list` требует отсутствующее у приложения право `catalog`. Документация: [crm.measure.list](https://apidocs.bitrix24.ru/api-reference/crm/outdated/measure/crm-measure-list.html).
