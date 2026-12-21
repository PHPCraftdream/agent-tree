# Карта миграции настроек Agent Tree (§1)

**Статус.** Проектный документ к задаче #59, пункт §1 плана [portable-memory.md](portable-memory.md) (базовая ревизия `4b040f3`, движок и формат дерева — `6`, `ENGINE_FORMAT_VERSION = 6`). Ничего из предложенного здесь не реализовано. Документ фиксирует факты текущего кода и отдельно — предложенный контракт для §2–4.

**Статус обновления.** §3 реализован в этом worktree (#75): слой настроек `skills/agent-new/assets/settings/` (schema/fence/store/migrate), формат дерева 7 (`config.ktav`, приватный `_meta/local.ktav`, fence-only `_meta/config.json`), команды `migrate --check` / `migrate` / `migrate --rollback`, обновлённые читатели/писатели, обновление `.gitignore` и зарезервированные имена `config.ktav` / `local.ktav` / `agent.ktav`. Остальная часть документа сохраняет исходную карту §1; её формулировки «не реализовано» описывают базовую ревизию. Уточнения ревью #75: старые локальные параметры по умолчанию остаются в приватном local.ktav и публикуются в config.ktav только явным выбором владельца (migrate --portable); откат ведёт явную возобновляемую фазу rolling_back, восстанавливает приватный оригинал с правами 0600 и блокирует прямую миграцию поверх незавершённого отката; Git-проверки fail-closed (статус 128 и родительский репозиторий) и проверяют игнорирование snapshot/record/local до записи; перед записями выполняется проверка приватности целевого layout (пути приватных файлов untracked+ignored по правилам целевого Ktav), а каждая запись (config/local/fence) после записи сверяется по хэшу перед продолжением.

## Как читать

- **Факт** — наблюдение по исходникам этого worktree; рядом указан путь и строка в виде `` `путь:строка` ``. Факт не является результатом исполняемой проверки.
- **Предложение (не реализовано)** — целевой контракт для следующих задач. Он не существует в коде и не должен читаться как доступная возможность.
- **Ограничение** — предел статического анализа, непроверенное допущение или остаточный риск.

**Границы §1.** Задача — только карта §1: настройки, их источники, приватность, приоритеты, конфликты, совместимость со старыми движками, откат, проверка установщика/фикстур/активации/backend-параметров/зарезервированных имён. Соседние пункты §2–15 (подключение Ktav, реализация миграции, профили, документы, индекс, задачи и т. д.) вне задачи; реализации и проверок кода здесь нет. План §1: `dev/docs/design/portable-memory.md:17-24`; границы всего плана: `dev/docs/design/portable-memory.md:9-15`.

**Обозначения отката (предложение).** В таблицах ниже колонка «Откат» ссылается на классы:

- **R-T** — переносимый слой дерева (`config.ktav`, fence `config.json`): вернуть исходные байты/значения из приватного снимка до переключения; снимок хранится только в ignored/вне индекса, восстановление не пишет приватные настройки в tracked-путь (см. §3.5); откат допустим только если затронутые файлы/настройки не менялись после миграции; при неопределённости оставить fence > 6.
- **R-L** — локальный слой (`local.ktav` и локальные поля старого `config.json`/паспорта): восстановить из приватного снимка по слоям; снимок хранится только в ignored/вне индекса, восстановление не пишет приватные настройки в tracked-путь (см. §3.5); не перезаписывать изменившиеся runtime-данные паспорта; при расхождении — отказ и сверка.
- **R-P** — профиль узла (`agent.ktav`/старый `node.json` и его зеркала): вернуть прежние байты профиля и зеркал, только если они не менялись после публикации; иначе отказ.
- **R-K** — не файл настроек проекта (код адаптера/процессное значение): откат не применяется.

Сверка формулировок с существующими пояснениями (не источник кода): `skills/agent/SKILL.md`, `skills/agent-new/SKILL.md`, `skills/agent/references/integration.md`, `dev/docs/knowledge/coordination.md`, `dev/docs/knowledge/backend.md`.

## 1. Фактическое состояние

### 1.1. Что сегодня является настройками и где лежит

| Объект | Фактический путь | Приватность и отслеживаемость (факт) |
| --- | --- | --- |
| Конфигурация дерева | `.agents/_meta/config.json` (`CONFIG_PATH`, `skills/agent-new/assets/lib/foundation/state/paths.js:19`) | Локальная, не переносится. Игнорируется правилом `.agents/_meta/`: корневой `.gitignore:14` и шаблон `ensureProjectGitignore` (`skills/agent-new/assets/lib/foundation/git/repository.js:99-101`). В чистый клон не попадает; фикстура `dev/test/fixtures/portability-v5/` и тест `dev/test/e2e/portability/portability-v5.test.js:88-107,146` это подтверждают. |
| Портативный профиль узла | `.agents/<address>/node.json` | Переносимый, отслеживается Git (лежит в клетке проекта). Схемы 1 и 2: `PROFILE_ID_PATTERN`, `NODE_PROFILE_SCHEMA_VERSION = 2`, `LEGACY_NODE_PROFILE_SCHEMA_VERSION = 1` (`skills/agent-new/assets/lib/work/profiles/profile-schema.js:4-8`). Поля: `schema_version`, `id`, `role`, `state`, `competencies`, `boundaries`. Схема 1 читается без списков (`profile-schema.js:54-67`). |
| Приватный паспорт узла | `.agents/_meta/<address>/passport.json` (`metaDir`/`passportPath`, `paths.js:229-230`) | Локальный, под игнорируемым `_meta/`. Хранит сессии, ledger, `limits`, `policy`, `model`, `effort`, `local_activation`, `restored_from_profile`, `restored_portable_state`, а также зеркала `role`, `node_id`/legacy `id`, `competencies`, `boundaries`, `state`. |
| Контракт backend-модулей | `skills/agent-new/assets/backends/` (`README.md`, `claude.js`, `rush.js`, `codex.js`, подкаталоги адаптеров) | Поставляемый код движка, а не настройка проекта. Загружается реестром из установленного `assets/backends/` (`skills/agent-new/assets/lib/foundation/state/registry.js:9-10,32-50`). |
| Процессные переменные | `AGENT_TREE_*` (`AGENT_TREE_ENGINE`, `AGENT_TREE_PROJECT`, `AGENT_TREE_ADDRESS`, `AGENT_TREE_CALLER`), `AGENT_TREE_DETACHED_RUN`; тестовые `AT_*` | Не файлы настроек. `AGENT_TREE_CALLER` читается резолвером вызывающего (`skills/agent-new/assets/lib/foundation/state/caller.js:13,50-59`); `AGENT_TREE_DETACHED_RUN` — внутренний маркер detached-процесса (`skills/agent-new/assets/lib/lifecycle/wake/detach.js:31,141-143`); `AT_MUTEX_WAIT_MS`, `AT_DETACH_WAIT_MS`, `AT_GIT_TIMEOUT_MS`, `AT_RECLAIM_PAUSE_MS` — тестовые швы. |
| Дополнительные прямые читатели `config.json`/`format_version` | `dev/scripts/promote.js`, `work/profile-export.js`, `work/profile-restore.js`, `foundation/git/repository.js`, `views/cold/move-preview-scan.js` | `promote.js` читает `format_version` из `.agents/_meta/config.json` (`dev/scripts/promote.js:133-144`) и сверяет с `ENGINE_FORMAT_VERSION` целевого коммита (`124-130,204-208,239-243`). `profile export` поддерживает только исходные форматы 5 и 6 (`profile-export.js:317-323`); `profile restore` — только локальный формат 6 (`profile-restore.js:138-141`). `cellCommitsMode()` читает `config.json` напрямую на каждом вызове (`repository.js:185-197`). `move-preview-scan.js` читает конфиг через `readConfig` только после lstat-проверки (`197-210`). |
| Установщик | `installer/lib/source.js`, `installer/lib/installer.js` | Копирует `skills/` (`ALL_SKILLS = ['agent', 'agent-new']`, `source.js:6,11-21`; `package.json:39-45` включает `skills/`). `.agents/` не создаёт и не мигрирует: установщик работает только с каталогом skills (`installer.js:16-58,66-99`). |

### 1.2. Главная таблица: поля дерева (`_meta/config.json`)

Значения по умолчанию: `CONFIG_DEFAULTS = { depth_max: 4, fanout_max: 6, budget_usd: null, hand_worker: 'hl', policy: {...POLICY_DEFAULTS}, cell_commits: 'current', prompt_retention: 'local' }` (`args.js:56`); `POLICY_DEFAULTS = { agent_engine: 'deny', agent_push: 'deny', initiative: 'reactive' }` (`policy.js:7-8`).

| Поле / ключ | Текущий файл (факт) | Читатели (факт) | Писатели (факт) | Новый файл (предложение) | Приватность (предложение) | Приоритет / конфликт (предложение) | Откат (предложение) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `format_version` | `.agents/_meta/config.json`; отсутствие поля = формат 0 (`coordination/format.js:30-37`) | `readTreeFormat`, `checkTreeFormat`, `refuseWakeOnOldTree`, `migrate`, `stampFirstBirth` (`format.js`), `config set` (`views/display/config.js:61-65`), `profile export/restore`, `promote.js`, тесты | `migrate` (`runMigrationStep`, `views/cold/migrate.js:51-69`), `stampFirstBirth` (`format.js:121-131`), `config set` сохраняет существующий | Значение версии — в `.agents/config.ktav`; в `.agents/_meta/config.json` остаётся только tracked fence `{"format_version": N}`, предложение `N = 7` (точное значение фиксируют §2/§3) | `config.ktav` — публичный tracked; fence `config.json` — tracked, без настроек и секретов | Fence и `config.ktav` обязаны совпадать; отсутствие/лишние поля/несовпадение → отказ. Старый движок ≤6 должен отказать по fence (включая `migrate`) | R-T; fence не понижать, пока старые настройки не восстановлены и не проверены |
| `depth_max` | `.agents/_meta/config.json` (`args.js:56`) | `preflightBirth` через `resolveLimit(parent, 'depth_max', config)` (`birth/preflight.js:64-68`), `config get/set`, `move preview` (через `safeResolveLimit`), тесты | `config set` (`views/display/config.js:74`), `new --depth-max`, `profile configure` (в паспорт), `migrate`/`stampFirstBirth` сохраняют ключ | `.agents/config.ktav` (дерево); локальный override — `.agents/_meta/local.ktav` (секция дерева); per-node pin — `local.ktav` в секции адреса (`limits.depth_max`) | `config.ktav` — публичный tracked; `local.ktav` — приватный ignored; pin узла — приватный | Дефолт < `config.ktav` < локальный tree override в `local.ktav` < ближайший per-node pin в `local.ktav` (per field). Отсутствие, `null` и `0` различать; `0` — допустимый нулевой лимит, не дефолт | R-T для `config.ktav`; R-L для локального override/pin |
| `fanout_max` | `.agents/_meta/config.json` | `preflightBirth` и `reserveChildSlot` через `resolveLimit(parent, 'fanout_max', config)` (`birth/preflight.js:82-85`, `birth/impl.js:160-163`), `config get/set`, `move preview`, тесты | `config set`, `new --fanout-max`, `limits approve`/`profile configure` (в паспорт), `migrate`/`stampFirstBirth` сохраняют | `.agents/config.ktav`; локальный tree override — `local.ktav`; per-node pin — `local.ktav` (`limits.fanout_max`) | как у `depth_max` | как у `depth_max`, независимо по ключу | R-T / R-L |
| `budget_usd` | `.agents/_meta/config.json`; `null` по умолчанию = без лимита (`args.js:46-49,56`) | `resolveLimit(..., 'budget_usd', config)` при рождении (`birth/impl.js:273`), пробуждении (`wake/core.js:42`), `session new` (`sessions.js:142`); `config get/set`; `profile configure` | `config set` (`parseBudgetArg`), `new --budget`, `limits approve`, `profile configure`, `migrate`/`stampFirstBirth` сохраняют | `.agents/config.ktav`; локальный tree override — `local.ktav`; per-node pin — `local.ktav` (`limits.budget_usd`) | как у `depth_max` | как у `depth_max`, но `budget_usd: null` — явное «без cap», `0` — нулевой cap (действующий лимит), отсутствие — наследование/дефолт | R-T / R-L |
| `hand_worker` | `.agents/_meta/config.json` (`args.js:56`) | Фактических runtime-читателей не найдено: только `CONFIG_DEFAULTS` (`args.js:41-45,56`), `config get/set`, тесты | `config set --hand-worker` (`views/display/config.js:77`), `migrate`/`stampFirstBirth` сохраняют | `.agents/config.ktav` | публичный tracked | Значение только уровня дерева; локальный/проектный конфликт — отказ; неизвестное значение не валидируется сегодня (см. «неизвестные поля» и §2/§3) | R-T |
| `policy.agent_engine` | `.agents/_meta/config.json` `policy` (`policy.js:7-8`); per-key merge при чтении (`meta/impl.js:216`) | `readConfig` → `resolvePolicy` (`meta/impl.js:250-267`) → `admitCallPolicy`/`assertPolicyHonored` (`271-275`, `registry.js:72-88`); `assertRestrictionsEnforced` (`registry.js:102-110`); `config get` | `config set --policy key=value`; `migrate`/`stampFirstBirth` сохраняют; ключ `format_version` не ниже `POLICY_FORMAT=2` при `--policy` (`meta/impl.js:278-295`) | Только `.agents/_meta/local.ktav` (секция дерева `policy.agent_engine` и/или секция адреса `policy.agent_engine`); в `config.ktav` запрещено | Приватный ignored (`local.ktav`); не публикуется и не попадает в чистый клон | Дефолт `deny` < `local.ktav` tree policy < ближайший node/ancestor local policy. Project-файл не может назначить/смягчить policy. Правило (rule key, не advisory): до оплачиваемого вызова нужен backend, перечисляющий ключ в `policyKeys`, и учёт `policyEnforced`/ack | R-L |
| `policy.agent_push` | `.agents/_meta/config.json` `policy` | то же, что `policy.agent_engine` | то же, что `policy.agent_engine` | Только `.agents/_meta/local.ktav` (tree/per-address `policy.agent_push`); в `config.ktav` запрещено | приватный ignored | то же; правило (rule key); `allow` в проекте невозможно, локальный запрет `deny` сильнее проекта | R-L |
| `policy.initiative` | `.agents/_meta/config.json` `policy` | то же; `POLICY_ADVISORY = ['initiative']` (`policy.js:18`), advisory-ключ не требует `policy-unenforced=ack` и не входит в `policyEnforced` (`registry.js:27-29`) | то же | Только `.agents/_meta/local.ktav`; в `config.ktav` запрещено | приватный ignored | Дефолт `reactive` < tree local < ближайший node/ancestor local; advisory (текст системного промпта, не rule) | R-L |
| `cell_commits` | `.agents/_meta/config.json`; допустимые значения `current`, `task`, `off` (`args.js:57`) | `cellCommitsMode()` читает сырой `config.json` на каждом вызове (`repository.js:185-197`); от значения зависят `initCellGit`, `commitCell`, `turnCommitCell`, `commitTaskCell` и `task open/done` (`views/display/tasks.js:132-140,229`) | `config set --cell-commits` (`views/display/config.js:79`); `migrate`/`stampFirstBirth` сохраняют | `.agents/config.ktav`; локальный override — `.agents/_meta/local.ktav` (секция дерева) | `config.ktav` публичный; локальный override приватный | Дефолт `current` < `config.ktav` < локальный override `local.ktav` (локальный запрет `off` сильнее проекта). Неизвестное/нечитаемое значение сейчас fail-safe → `off` | R-T / R-L |
| `prompt_retention` | `.agents/_meta/config.json`; значения `local`, `off`, `tracked`, дефолт `local` (`args.js:54-58`) | `recordPrompt` через `readConfig().prompt_retention` (`work/prompts/record.js:80-85`); `subtree/knowledge` и `listPromptFiles` читают файлы; `config get` | `config set --prompt-retention` (`views/display/config.js:80`); `profile restore` bootstrap пишет `{format_version:6,prompt_retention:'local'}` (`profile-restore.js:151`); `migrate` только штампует версию | Только `.agents/_meta/local.ktav` (секция дерева); в `config.ktav` запрещено | Приватный ignored: `local` пишет в `_meta/<addr>/prompt-journal/`, `tracked` явно публикует в клетку `prompts/` (сырой текст и имена), `off` не пишет | Только `local.ktav`, иначе встроенный дефолт `local`. Проектный файл не может включить `tracked` или снять локальный `off`. Смена режима не двигает/не переписывает старые файлы и историю | R-L |
| Устаревший `prompt_journal` | `.agents/_meta/config.json` (может присутствовать в старом конфиге) | `readConfig` (`meta/impl.js:200-214`): `on` → в памяти `prompt_retention:local`, `off` → `off`; неизвестное → отказ exit 1; явный `prompt_retention` побеждает; чтение не пишет на диск | Только явный `config set --prompt-journal on` или `off` (deprecated, warning; `views/display/config.js:81-84`) либо `config set` материализует merged-конфиг и удаляет `prompt_journal` (`meta/impl.js:214`) | В новых файлах отсутствует; не переносится | Старые tracked-копии/история не удаляются и не переписываются | Только compat-чтение старого `config.json`; явный `prompt_retention` сильнее; неизвестное значение → отказ | R-L (старые файлы не трогать) |
| Неизвестные поля | `.agents/_meta/config.json` | `readConfig` сохраняет их (spread `{...CONFIG_DEFAULTS, ...stored}`), валидации нет (`meta/impl.js:182-217`); `cellCommitsMode` читает только своё поле | `config set` пишет merged-объект с сохранением неизвестных полей; `migrate`/`stampFirstBirth` сохраняют сырой объект (`format.js:96-99,121-126`) | В `config.ktav`/`local.ktav` неизвестное поле → отказ (не игнорировать). В старом `config.json` при миграции — явный отказ/решение владельца, не молчаливый перенос | Зависит от слоя; в новых файлах запрещены к безусловному копированию | Неизвестное поле не должно становиться настройкой по умолчанию; победителя между источниками не угадывать | R-T/R-L: исходник в приватном снимке, без молчаливой потери |

### 1.3. Таблица: профиль узла и зеркала в паспорте

Факт: `profileFor` отображает `passport.state === 'retired'` в `node.json.state = 'retired'`, `live` в `'active'` (`profile-export.js:30-42`); `profile update` требует обе границы и компетенции и обновляет `node.json` и зеркала паспорта (`profile-update.js:21-58`); `profile restore` создаёт локальный паспорт с `node_id`, `role`, `state`, `restored_from_profile: true`, `restored_portable_state` (`profile-restore.js:72-77`).

| Поле / ключ | Текущий файл (факт) | Читатели (факт) | Писатели (факт) | Новый файл (предложение) | Приватность (предложение) | Приоритет / конфликт (предложение) | Откат (предложение) |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `schema_version` | `.agents/<addr>/node.json` | `readPortableProfile` (`profile-schema.js:54-67`): схема 1 — только `schema_version,id,role,state`; схема 2 обязательна с `competencies`/`boundaries`; иначе отказ | `writeNodeProfile`/`profileFor` (пишет 2; сохраняет 1 у существующего legacy без обновления, `profile-export.js:39-41`), `profile export --apply` (создаёт недостающий `node.json`), birth (создаёт `node.json`), `cell-retire` (через `writeNodeProfile`); `profile restore` пишет только локальный паспорт, не `node.json` | `.agents/<addr>/agent.ktav`; схема 2 при записи; схема 1 читается с пустыми списками | Публичный tracked | Профиль — описательные данные, не полномочия; неизвестная версия/конфликт → отказ | R-P |
| `id` | `.agents/<addr>/node.json` | `readPortableProfile` (UUID v4 pattern), `storedIdAt`/`profile restore` (дубли и конфликты id), `move-preview-scan.readNodeId`, `specialist search` | `writeNodeProfile` (стабилен; `createOnly` и lifecycle), `profile export --apply` (создаёт `node.json` по паспорту/текущему), `cell-retire` (стабильный), birth (новый UUID); `profile restore` пишет `node_id` в локальный паспорт, не в `node.json` | `.agents/<addr>/agent.ktav` | Публичный tracked; не секрет, но и не разрешение | Идентичность стабильна; конфликт `node_id`/legacy `id`/профиля → отказ; дубли id в дереве → отказ | R-P |
| `role` | `.agents/<addr>/node.json` | `readPortableProfile`, `specialist search`, `profile export/restore/update`, `profileFor` (пустая роль → отказ) | `writeNodeProfile`, `profile export --apply`, birth (создаёт профиль); `cell-retire` сохраняет; `profile restore` пишет `role` в локальный паспорт, не в `node.json` | `.agents/<addr>/agent.ktav` | Публичный tracked | Текст — untrusted descriptive data, не назначение роли/полномочий; конфликт с паспортом → отказ | R-P |
| `state` | `.agents/<addr>/node.json`: `active`/`retired` | `readPortableProfile`; `profile restore` (портативный `retired` постоянен), `profile configure`/`session new`/wake/preflight (отказы для retired), `specialist search` (исключает retired) | `writeNodeProfile` (lifecycle-переход active↔retired), `cell-retire` (через `writeNodeProfile`), birth (создаёт `active`); `profile restore` отражает состояние в локальном паспорте, но `node.json` не пишет | `.agents/<addr>/agent.ktav` | Публичный tracked | Отображение: `active`↔паспорт `live`, `retired`↔`retired`; retired постоянен для портативного импорта (нельзя активировать `profile configure`/wake). Расхождение состояний → отказ | R-P |
| `competencies` | `.agents/<addr>/node.json` (схема 2; у схемы 1 отсутствует и читается как пустой список) | `readPortableProfile` + `validatePortableFields` (≤7 записей, ≤500 UTF-8 байт, уникальность после NFC/lower, без control-символов: `profile-schema.js:7-8,13-39`), `specialist search`, `profile export/restore/update` | `profile update` (owner-only, пишет `node.json` и паспорт), `profile export --apply` (создаёт недостающий `node.json`), birth создаёт пустые; `profile restore` пишет паспорт из `node.json`, сам `node.json` не меняет | `.agents/<addr>/agent.ktav` | Публичный tracked | Портативный список; текст не является разрешением; конфликт с зеркалом → отказ | R-P |
| `boundaries` | `.agents/<addr>/node.json` (аналогично схеме 1) | то же; `validatePortableFields` запрещает дублировать компетенцию | то же | `.agents/<addr>/agent.ktav` | Публичный tracked | то же; в поиске границы — предупреждение, не отказ | R-P |
| Зеркала в паспорте: `node_id` (legacy `id`), `role`, `competencies`, `boundaries`, `state` | `.agents/_meta/<addr>/passport.json` | `profile export` сверяет и отказывает при конфликте (`profile-export.js:341-357`); `profile update` сверяет; `profile restore` сверяет локальные паспорта (`profile-restore.js:193-209`); `specialist search`/tree/status читают паспорт; `writeMeta` дополнительно пишет legacy-зеркало `session_id` (`meta/impl.js:73-80`) | `writeMeta`/`updateMeta`: birth пишет только `role` и `state` (без `node_id`/`competencies`/`boundaries`); `profile update` пишет `node_id`, `competencies`, `boundaries`; `profile restore` пишет `node_id`, `role`, `state`, `competencies`, `boundaries` (schema 2; schema 1 — без списков); `cell-retire`/`unretire` пишут `state`, причём `cell-retire` при отсутствии добавляет `node_id`/`competencies`/`boundaries`; `writeMeta` также ведёт legacy-зеркало `session_id` | Предложение: убрать переносимые поля из паспорта как второй источник либо оставить производный кэш только для чтения; `agent.ktav` — единственный переносимый профиль | Паспорт остаётся приватным ignored; зеркала не публикуются | После переключения зеркало не второй источник: расхождение `agent.ktav`/производного кэша → отказ; писать только `agent.ktav` (`profile update`) и при необходимости пересчитывать кэш под cell mutex | R-P / R-L для локальных полей паспорта |

### 1.4. Таблица: локальные настройки узла (`passport.json`)

Все поля ниже сейчас лежат в `.agents/_meta/<addr>/passport.json` (приватный ignored локальный файл). В предложении они переходят в `.agents/_meta/local.ktav` (приватный ignored слой) в секцию адреса/узла; `local.ktav` не публикуется и в чистый клон не попадает.

| Поле / ключ | Читатели (факт) | Писатели (факт) | Новый файл / ключ (предложение) | Приватность (предложение) | Приоритет / конфликт (факт → предложение) | Откат (предложение) |
| --- | --- | --- | --- | --- | --- | --- |
| `model` | backend call (`foundation/backend-call/invoke.js:32`), birth, `session new`, `profile configure`, area-запросы/одобрение (`area/backend.js` `mainSessionOf`/`requestModel`/`approvalModel`, `area/list.js`), проверки `requireLocalActivation`; `requireLocalActivation` сверяет `meta.model` с `activation.model` (`wake/commands.js:31-40`, `sessions.js:71-75,168-170`) | birth (`MODEL_DEFAULT` при отсутствии флага — `birth/impl.js:195`), `profile configure` (`profile-configure.js:26`), `profile restore` ставит `null` | `local.ktav` → секция адреса `model` | Приватный ignored | Узловое поле (не per-session); дефолт `MODEL_DEFAULT = 'claude-haiku-4-5'` (`args.js:21`) — код, не переносимое поле. У restored `model: null` до configure не равно валидной активации. Конфликт со слоем/активацией → отказ | R-L |
| `effort` | `wake`/backend opts, birth, `session new`; `requireLocalActivation` не проверяет effort напрямую, но активация задаёт `low` | birth (`EFFORT_DEFAULT` — `birth/impl.js:196`), `profile configure` пишет `EFFORT_DEFAULT` (`profile-configure.js:27`), `profile restore` ставит `null` | `local.ktav` → секция адреса `effort` | Приватный ignored | Узловое поле; дефолт `EFFORT_DEFAULT = 'low'` (`args.js:22`) — код. `profile configure` для restored active всегда ставит `low`. Missing/`null` ≠ валидная активация | R-L |
| `limits.depth_max` | `resolveLimit` при рождении (`fromAddress = parent`) и в `move preview`; при пробуждении не перепроверяется, pin узла действует на потомков, а не на глубину самого узла (`meta/impl.js:235-245`, `birth/preflight.js:63-68`) | `new --depth-max`, `limits approve`, `profile configure` (`m.limits = {...}`), birth создаёт только переданные limits | `local.ktav` → секция адреса `limits.depth_max` | Приватный ignored | Цепочка: собственный ключ узла/предка с `hasOwnProperty` (включая `0`/`null`) → `config`; ключи независимы. `0` — допустимый нулевой лимит, отсутствие — наследование. В предложении: дефолт < `config.ktav` < локальный tree override < ближайший pin | R-L |
| `limits.fanout_max` | `resolveLimit(parent, 'fanout_max', config)` в `preflightBirth` и `reserveChildSlot`; pin родителя ограничивает число детей | `new --fanout-max`, `limits approve`, `profile configure` | `local.ktav` → секция адреса `limits.fanout_max` | Приватный ignored | Та же цепочка; `0` означает «новых детей нет» (count ≥ 0 отказ), не дефолт | R-L |
| `limits.budget_usd` | `resolveLimit(parent,'budget_usd')` при birth; `resolveLimit(address,'budget_usd')` при wake/session new (`wake/core.js:42`, `sessions.js:142`); `journal.reserveBudget` при `budget !== null` | `new --budget N` или `--budget off`, `limits approve`, `profile configure` | `local.ktav` → секция адреса `limits.budget_usd` | Приватный ignored | Та же цепочка. Явный `null` узла снимает унаследованный cap (например, config 25 → off), явный `0` ставит нулевой cap; missing ≠ null ≠ 0 | R-L |
| `policy.*` (per key: `agent_engine`, `agent_push`, `initiative`) | `resolvePolicy(fromAddress, config, own)` (`meta/impl.js:250-267`): собственные overrides (при рождении) → паспорт узла/ближайшего предка с ключом → `config.policy` → `POLICY_DEFAULTS`; `admitCallPolicy`/`assertPolicyHonored` до оплачиваемого вызова; `assertRestrictionsEnforced` до оплачиваемого вызова | `new --policy key=value` (birth сохраняет own overrides в `meta.policy`, если непусто — `birth/impl.js:387`); `area approve` передаёт `policyArgv: []`; `config set --policy` пишет tree policy | Только `local.ktav`: секция дерева `policy.*` и секция адреса `policy.*` | Приватный ignored | Ключи независимы; собственный override узла сильнее предка; ближайший предок сильнее `config.policy`; отсутствие → дефолт. В предложении `config.ktav` не хранит policy; локальный `deny` нельзя снять проектом. `policy-unenforced=ack` — не policy-ключ, а опция сессии | R-L |
| `local_activation.backend` | `preflightBirth` (родитель restored active), `session new` (обязательна и фиксирует backend), `requireLocalActivation` в `send`/`up`/`relay` (`wake/commands.js:31-40`) | `profile configure` (owner-only; `profile-configure.js:28`); `profile restore` не задаёт активацию | `local.ktav` → секция адреса `local_activation.backend` | Приватный ignored | Для restored active обязательна полная активация до рождения/пробуждения/`session new`; `session new` с другим `--backend` → отказ; backend сессии фиксируется на `activation.backend` | R-L |
| `local_activation.model` | те же проверки: `activation.model` должен быть строкой и совпадать с `meta.model` | `profile configure` пишет `model` и в `local_activation.model` | `local.ktav` → `local_activation.model` | Приватный ignored | Должен совпадать с `model` узла; расхождение/частичная активация → отказ | R-L |
| `local_activation.depth_max` / `fanout_max` / `budget_usd` | те же проверки целостности активации: целые для depth/fanout, конечное неотрицательное число для budget | `profile configure` пишет `local_activation` и параллельно `m.limits = {depth_max,fanout_max,budget_usd}` | `local.ktav` → `local_activation.{depth_max,fanout_max,budget_usd}` | Приватный ignored | Частичная/некорректная активация → отказ; при `profile configure` лимиты также становятся `limits` узла | R-L |
| `restored_from_profile` | `requireLocalActivation`, `session new`, `profile configure`, `profile export/restore` (частично), тесты | `profile restore` ставит `true` (`profile-restore.js:76`); `profile configure` проверяет и сохраняет | `local.ktav` → секция адреса (`restored_from_profile` или производный локальный маркер) | Приватный ignored | Локальный маркер восстановления; не публикуется и не переносится. Без него restored-логика не активируется | R-L |
| `restored_portable_state` | проверки retired во всех wake/configure/session new/preflight (`sessions.js:68`, `wake/commands.js:51,68,166,241`, `wake/core.js:55`, `profile-configure.js:20`); тесты | `profile restore` пишет `active`/`retired` из профиля | `local.ktav` → секция адреса (`restored_portable_state` или производный маркер) | Приватный ignored | `retired` постоянен для восстановленного узла: configure/пробуждение запрещены; `active` требует явной локальной активации | R-L |
| `sessions.<name>.backend` | `wake/core.js:39` (`sess.backend || 'claude'`), `session new` (fork/память/restored), `compact` (`sess.backend || 'claude'`), `detach` (`meta.sessions[session].backend || 'claude'`) | birth (`meta.sessions.main.backend = backendName`), `session new` (`sess.backend = backendName`), restore создаёт `sessions: {}` | `local.ktav` → секция адреса `sessions.<name>.backend` | Приватный ignored | Backend выбирается per session и фиксируется при создании; новый backend — только новой сессией. Fork никогда не переносит id в другой backend (`sessions.js:121-127,191-195`); restored pin — `activation.backend`; `--memory` без явного `--backend` сохраняет прежний backend узла (`sessions.js:89-96,129-133`) | R-L |
| `sessions.<name>.backendOpts` (включая `timeout`) | `wake/core.js:46,100` передаёт в backend; `backendTimeoutMs(backendName, opts)` для lock stale (birth/session new/wake/compact); `compact` меняет opts (`compact.js:49-55,74-80`) | birth/session new сохраняют переданные `--backend-opt` (`birth/impl.js:414`, `sessions.js:274`); `compact` заменяет на новые | `local.ktav` → секция адреса `sessions.<name>.backendOpts` (в схематическом примере §4.2 — `backend_opts`) | Приватный ignored | Опции сессии; `timeout` по умолчанию 20m, максимум 24h (`backends/shared/duration.js:11,35-45`); проверяются до оплачиваемой работы (`validateBackendOpts` в preflight/session new/compact). `compact` может заменить opts | R-L |
| `sessions.<name>.backendOpts["policy-unenforced"] = "ack"` | Движковый ключ `POLICY_ACK_OPT = 'policy-unenforced'` (`registry.js:92-97`): принимается только значение `ack` (`registry.js:112-119`), проверяется `assertRestrictionsEnforced` (`102-110`), вырезается перед backend `backendOptsForBackend`; хранится в backendOpts сессии; `area mainSessionOf` вырезает его (`area/backend.js:12-17`), запрос с ack запрещён (`area/request.js:74-75`, `area/backend.js:51-56`), агент-решатель с ack запрещён (`area/backend.js:59-66`) | `new` — owner-only (`caller.js:67`); `area approve` — агент-решатель отклоняется (`refuseAgentAck`); `session new`/`compact` принимают `--backend-opt` через общий парсер и проверяют только значение `ack` (`validateBackendOpts`); хранится с сессией. Фактический пробел: owner-only проверка ack в текущем коде не распространяется на `session new` и `compact` — `caller.js:66-83` не помечает их owner-only, а `validateBackendOpts` принимает `ack`; агент, которому разрешены эти команды в своей/дочерней области, может передать ack. Это расхождение с документацией о решении владельца. | `local.ktav` → только конкретная локальная сессия (локальный one-time ack); не в дерево/профиль | Приватный ignored | Только конкретная локальная сессия; не наследуется в `delegate area`/approval по умолчанию, не уходит в backend, не продлевается на другие сессии/узлы. Проектный файл не может его задать. В предложении ack owner-only на всех путях, только локальная сессия, не наследуется и не продлевается; пробел закрыть в §3/§4. | R-L |

### 1.5. Backend-контракт и дефолты как НЕ переносимые поля

| Поле/значение (факт) | Где определено | Фактические значения | Статус (предложение) | Откат |
| --- | --- | --- | --- | --- |
| `MODEL_DEFAULT` | `args.js:21` | `'claude-haiku-4-5'` | Код движка, не настройка проекта; не хранится в `config.ktav`/`agent.ktav`; используется как дефолт при рождении/выборе модели | R-K |
| `EFFORT_DEFAULT` | `args.js:22` | `'low'` | Код; не переносится; `profile configure` пишет именно `low` | R-K |
| Backend по умолчанию | `area/backend.js:8` `DEFAULT_BACKEND = 'claude'`; fallback `'claude'` в `wake/core.js:39`, `sessions.js:129-133`, `birth/impl.js:198`, `compact.js:51,55`, `detach.js:73` | `claude` | Не поле проекта; проект не выбирает доверенный модуль/команду backend; выбор — только по имени из установленного `assets/backends/` | R-K |
| `POLICY_KEYS`, `POLICY_VALUES`, `POLICY_DEFAULTS`, `POLICY_ADVISORY`, `POLICY_RULE_KEYS`, `POLICY_FORMAT` | `policy.js:7-23` | ключи `agent_engine`, `agent_push`, `initiative`; значения deny/allow, deny/allow, reactive/free; дефолты deny/deny/reactive; advisory `['initiative']`; rule keys `['agent_engine','agent_push']`; `POLICY_FORMAT = 2` | Код/контракт, не хранится | R-K |
| `AGENT_ENV_KEYS` | `policy.js:27` | `['AGENT_TREE_ENGINE','AGENT_TREE_PROJECT','AGENT_TREE_ADDRESS','AGENT_TREE_CALLER']` | Код; env-переменные процесса, не файлы настроек | R-K |
| `permissionModel` | `backends/README.md:25-38`; `registry.js:12,22-23` | допустимые метки: `path-scoped`, `sandbox`, `tool-scoped`, `none`; фактически: claude `path-scoped`, rush `none`, codex `sandbox` (`backends/claude.js:50`, `rush.js:27`, `codex.js:21`) | Самооценка адаптера, не разрешение и не настройка проекта | R-K |
| `policyKeys`, `policyEnforced`, `envKeys` | `backends/README.md:39-66`; `registry.js:18-30,72-110` | Фактические значения адаптеров ниже | Контракт поставляемых модулей; проект не может подменить модуль или объявить за него ключи | R-K |
| `validateOpts(backendOpts)` / `timeoutMs(backendOpts)` | `backends/README.md:137-153`; `shared/duration.js:35-45` | Все три адаптера принимают только `timeout`: `KNOWN_OPTS = ['timeout']` (`claude/opts.js:9`, `rush/opts.js:6`, `codex/opts.js:6`); неизвестный ключ — ошибка; значение: единицы `ms`, `s`, `m`, `h`, голое число = минуты; ноль/отрицательное/non-finite/>24h/мусор — отказ; `timeoutMs` возвращает default 20m или распарсенное значение | Код/контракт адаптера; `timeout` хранится в сессии (`backendOpts`), влияет на lock stale; не проектное поле `config.ktav` | R-K |

**Фактические значения адаптеров (факт):**

| Адаптер | `permissionModel` | `policyKeys` | `policyEnforced` | `envKeys` | Источник |
| --- | --- | --- | --- | --- | --- |
| `claude` | `path-scoped` | `['agent_engine','agent_push','initiative']` | `['agent_engine','agent_push']` | все четыре `AGENT_TREE_*` | `skills/agent-new/assets/backends/claude.js:49-61` |
| `rush` | `none` | `['agent_engine','agent_push','initiative']` | `[]` | все четыре `AGENT_TREE_*` | `skills/agent-new/assets/backends/rush.js:26-30` |
| `codex` | `sandbox` | `['agent_push','initiative']` | `[]` | отсутствует (не экспортируется) | `skills/agent-new/assets/backends/codex.js:20-23` |

Все три адаптера: `TIMEOUT_DEFAULT_MS = 20 * 60 * 1000` (`claude/opts.js:8`, `rush/opts.js:5`, `codex/opts.js:5`), общий `TIMEOUT_MAX_MS = 24 * 60 * 60 * 1000` (`shared/duration.js:11`).

**Следствия (факт):** `assertPolicyHonored` отказывает до оплачиваемого вызова, если непустой не-дефолтный ключ policy не перечислен в `policyKeys`; для `agent_engine=allow` дополнительно требуется, чтобы `envKeys` содержал все четыре `AGENT_TREE_*` (`registry.js:72-88`). `assertRestrictionsEnforced` отказывает до оплачиваемого вызова, если restrictive-значение rule-ключа (`agent_engine`, `agent_push`) не перечислено в `policyEnforced`, пока нет `policy-unenforced=ack`; advisory `initiative` никогда не требует ack (`registry.js:102-110`, `policy.js:14-20`). `codex` не перечисляет `agent_engine` в `policyKeys` и не экспортирует `envKeys`, поэтому `agent_engine=allow` для него отказывается; `rush` и `codex` имеют пустой `policyEnforced`, поэтому при дефолтной restrictive policy им нужен ack (это отражено в комментариях `codex.js:12-17`, `rush.js:13-17`).

### 1.6. Фактические приоритеты и цепочки разрешения

**Лимиты.** `resolveLimit(fromAddress, field, config)` идёт от `fromAddress` вверх по `parentAddress` и возвращает первое значение, у которого в `m.limits` есть собственное свойство `field` (`Object.prototype.hasOwnProperty.call(m.limits, field)`), включая `0` и `null`; иначе возвращает `{value: config[field], scopeAddress: null}` (`meta/impl.js:224-245`). При рождении вызывается `resolveLimit(parent, ...)` для `depth_max`, `fanout_max`, `budget_usd` (`birth/preflight.js:63-68,82-85`, `birth/impl.js:161,273`); при пробуждении/`session new` — `resolveLimit(address, 'budget_usd', config)` (`wake/core.js:42`, `sessions.js:142`). `depth_max` при рождении считается относительно `scopeAddress` (`segCount(address) - segCount(depthScope)`), поэтому pin узла ограничивает потомков, а не глубину самого узла (`birth/preflight.js:63-68`). Ключи независимы. Валидация значений: `depth_max`/`fanout_max` — неотрицательные целые, `budget_usd` — неотрицательное число или `off/none/unlimited` → `null` (`args.js:134-154`).

**Policy.** `resolvePolicy(fromAddress, config, own)` начинает с `{...POLICY_DEFAULTS, ...config.policy}`, затем берёт `own` overrides (при рождении это `--policy`, и они сохраняются в паспорте узла, если непусты), затем идёт от `fromAddress` вверх и для каждого ещё не решённого ключа берёт ключ из `m.policy` ближайшего паспорта (`meta/impl.js:247-267`, `birth/impl.js:387`). Каждый ключ независим; собственное значение даже равное дефолту фиксирует ключ и не пропускает предка (проверка через `hasOwnProperty`). `agent_engine` и `agent_push` — rule keys; `initiative` — advisory. `admitCallPolicy` вызывает `resolvePolicy` и `assertPolicyHonored` до взятия lock/journal intent (`meta/impl.js:269-275`, `wake/core.js:43-44`, `sessions.js:137-138`). `assertRestrictionsEnforced` вызывается в `preflightBirth` (если не `deferEnforcement`) и в `session new`; для запроса `delegate area` проверка ack отложена до `area approve` (`birth/preflight.js:73`, `sessions.js:138`, `area/request.js:81-83`, `area/decide.js:39-53`). `policy-unenforced=ack` принимается только как `ack`, хранится в `sessions.<name>.backendOpts`, но вырезается перед backend (`backendOptsForBackend`) и не наследуется в `area request` (`mainSessionOf` вырезает его, `refuseAckInRequest` запрещает ack в запросе) (`registry.js:92-119`, `area/backend.js:12-17,51-56`).

**Model/effort и локальная активация.** `model` и `effort` — узловые поля паспорта, не per-session. Дефолты — константы кода `MODEL_DEFAULT='claude-haiku-4-5'`, `EFFORT_DEFAULT='low'`. `profile configure` для restored active (state `live`, `restored_portable_state !== 'retired'`, пустые сессии) пишет `model`, `effort = EFFORT_DEFAULT` (`low`), `local_activation` и одновременно `limits.depth_max/fanout_max/budget_usd` (`profile-configure.js:4-31`). `profile restore` создаёт паспорт с `model: null`, `effort: null`, пустыми сессиями и `restored_from_profile: true`, `restored_portable_state: active|retired` (`profile-restore.js:72-77`). Портативный `retired` постоянен: `profile configure` отказывает, wake/`session new`/`send`/`up`/`relay`/`preflightBirth` для retired отказывают (`profile-configure.js:20,24`, `sessions.js:68,167`, `wake/commands.js:51,68,166,241`, `wake/core.js:55`, `birth/preflight.js:45-47`). `session new` требует полную активацию (backend, model совпадает с `meta.model`, целые depth/fanout, конечный неотрицательный budget), запрещает `--backend`, отличный от `activation.backend`, и под lifecycle-lock повторно проверяет, что `activation.backend`/`model` не изменились (`sessions.js:69-75,85-88,129-133,165-170`). `send`/`up`/`relay` и `preflightBirth` требуют полную активацию для restored active (`wake/commands.js:31-40`, `birth/preflight.js:48-61`). В чистом клоне `local_activation` отсутствует, поэтому для restored-узла явный `profile configure` обязателен до первой сессии/рождения.

**Session backend/opts.** Backend выбирается per session и фиксируется в `sessions.<name>.backend` при создании (`birth/impl.js:393`, `sessions.js:273`); `wake` использует `sess.backend || 'claude'`, `session new` — `activation.backend` для restored, `src.backend` для fork, `priorBackend(meta.sessions) || 'claude'` для `--memory` без явного `--backend`, иначе `requestedBackend || 'claude'` (`sessions.js:129-133`). Fork с `--from` запрещён, если backend источника неизвестен/не совпадает с целевым, в том числе для restored (`sessions.js:99-128,177-197`). `session new --memory --backend` — owner-only (`caller.js:79-80`); обычный `--backend` на `session new` проверяется по правилам fork/restored. `backendOpts` хранятся в `sessions.<name>.backendOpts` и передаются в backend; `validateBackendOpts` вызывается в `preflightBirth` (до вызова), в `session new` (до lock/billing) и в `compact` при смене opts; `compact` может заменить opts сессии (`sessions.js:134-138`, `birth/preflight.js:70-71`, `compact.js:49-55,74-80`). `timeout` влияет на lock stale через `backendTimeoutMs` (`args.js`/`registry.js:59-66`); дефолт 20m, максимум 24h.

**`cell_commits`.** `cellCommitsMode()` читает сырой `.agents/_meta/config.json` на каждом вызове (`repository.js:185-197`): отсутствие файла → `current`; отсутствие поля → `current`; неизвестное значение → `off` с однократным stderr-примечанием; ошибка чтения/parse → `off` с примечанием (fail-safe). От режима зависит, делает ли движок git-вызовы (`initCellGit`, `commitCell`, `turnCommitCell`) и разрешены ли `--track`/`--confirm` (`views/display/tasks.js:132-140,229`). При `task` нет birth-коммита и per-turn коммитов; коммит закрытия задачи — по путям брифа и подтверждённым связанным файлам.

**`prompt_retention`.** `recordPrompt` берёт `retention ?? readConfig().prompt_retention` (`record.js:80`). `off` → ничего не пишет (возвращает `null`). `local` → приватный `_meta/<addr>/prompt-journal/...` (`layout.js:66-72`); `tracked` → явно клетка `<addr>/prompts/...` (`layout.js:57-64`), сырой текст и имена файлов публикуются. Неизвестное значение → предупреждение и ничего не записывается (`record.js:82-85`). Устаревший `prompt_journal`: `on` → `local`, `off` → `off`; явный `prompt_retention` побеждает; неизвестное значение legacy → exit 1 (`meta/impl.js:200-214`). Существующий `config.json` без `prompt_retention` (и без `prompt_journal`) даёт предупреждение и `local`; `readConfig` не переписывает диск. `config set` при явной записи материализует merged defaults/policy и удаляет `prompt_journal` из записываемого объекта (`views/display/config.js:72-87`, `meta/impl.js:214`), но только после прохождения проверки формата (на формате <6 с узлами `config set` отказывает до mutex — `views/display/config.js:59-65`).

**`hand_worker`.** Фактических runtime-читателей не найдено; только `CONFIG_DEFAULTS`, `config get/set` и тесты. В предложении остаётся переносимым полем дерева `config.ktav`; локальный/проектный конфликт — отказ.

### 1.7. Фактические блокировки, конфликты, атомарность

- **Config mutex.** `config set` выполняет read-modify-write под `withConfigMutex` (`_meta/locks/_config.mutex`) после предварительной валидации аргументов и проверки формата (`views/display/config.js:53-87`). `migrate` (`applyMigration`) и `stampFirstBirth` также работают под `withConfigMutex` (`views/cold/migrate.js:51-69`, `format.js:121-131`). `readConfig` mutex не берёт (`meta/impl.js:182-217`).
- **Атомарная запись.** `writeJsonAtomic` пишет временный файл `${p}.tmp-${process.pid}` и делает `renameSync` (атомарная замена в том же каталоге) (`paths.js:215-219`). `writeConfig` использует его (`meta/impl.js:219-222`). Обычный `readConfig` следует symlink (нет lstat-проверки); `move-preview-scan.safeConfig` перед вызовом `readConfig` проверяет lstat `_meta` и `config.json` и отклоняет symlink/non-file (`views/cold/move-preview-scan.js:197-210`). `safeResolveLimit` в move preview проверяет каждый паспорт на цепочке (`move-preview-scan.js:134-145`).
- **Cell mutex и re-read.** `updateMeta` под `withCellMutex` заново читает паспорт, применяет мутатор к свежему объекту и пишет (`meta/impl.js:97-105`). `postCallCellRetry` один раз повторяет post-call секцию при mutex timeout (`meta/impl.js:122-135`). Обычные read-modify-write паспорта (`profile configure/update/restore`, retire, area request) используют `updateMeta`/`withCellMutex` или собственные проверки.
- **Профиль `node.json`.** `writeNodeProfile` проверяет lstat/тип (symlink/non-file → отказ), при существующем файле сверяет `dev/ino/bytes` до записи, при lifecycle-замене использует temp + hard-link backup, проверяет `dev/ino/bytes` и публикует через `linkSync` (атомарно падает `EEXIST`, если путь занят), с откатом/сохранением backup при ошибке (`profile-export.js:23-28,94-198`). `captureNodeProfile`/`rollbackNodeProfile`/`removeNodeProfile` сверяют `dev/ino/bytes` (`200-274`). `profile export` и `profile restore` отклоняют symlink/junction, конфликты id/role/state/полей и не перезаписывают изменившийся или чужой файл (`profile-export.js:282-400,402-475`, `profile-restore.js:10-33,79-103,119-263`). `move-preview-scan` не следует symlink/junction и сообщает их как `unsafe_path` (`move-preview-scan.js`).
- **Пробел в защите чтения/миграции.** `readConfig` не проверяет symlink; `migrate` под config mutex отказывает с exit 7 при live node lock (`views/cold/migrate.js:37-46,51-69`; `liveNodeLocks` считает live по `lockEntriesReadOnly`, учитывая stale/`gitOrphanSuspected`), но **не доказывает отсутствие уже запущенного старого процесса**, который не держит наблюдаемый lock или уже прошёл проверку формата. Для нового контракта этого недостаточно: нужна quiescence (нет старых процессов/live locks) и обнаружение испорченного/изменённого fence или старых ключей в `config.json`.

### 1.8. Старые движки, формат дерева и совместимость

Факты по `skills/agent-new/assets/lib/coordination/format.js`, `views/cold/migrate.js`, `views/cold/move-preview-scan.js`, `profile-export.js`, `profile-restore.js`, `dev/scripts/promote.js`:

- `format_version` отсутствует или файла нет → формат `0` (`format.js:30-37`). `ENGINE_FORMAT_VERSION = 6` (`format.js:11`). `readTreeFormat` отклоняет нецелое/отрицательное значение (exit 1); `readRawConfig` отклоняет повреждённый JSON и не-объект (`format.js:15-37`).
- `MIGRATION_STEPS` (`format.js:58-81`):
  - `0 → 1`: удалить legacy `_meta/<addr>/lock.json` (не `locks/lock.json` сессии с именем `lock`) и проставить `format_version: 1`;
  - `1 → 2`: принять optional tree policy (config `policy`, passport `policy`), ничего не переписывать, штамп 2; `POLICY_FORMAT = 2` (`policy.js:23`); `assertPolicyFormat` отказывает при формате ниже 2, если есть узлы или значение `format_version` задано <2 (`meta/impl.js:287-295`);
  - `2 → 3`: перенести вложенный `.git` каждой клетки в `_meta/<address>/legacy-cell.git` (под git mutex, с проверками; `format.js:64-66`);
  - `3 → 4`: принять pending area requests (`pending_requests`, kind `area`), ничего не переписывать, штамп 4;
  - `4 → 5`: pending area requests получают `backend`/`backend_opts`, ничего не переписывать, штамп 5;
  - `5 → 6`: семантика `prompt_retention`; меняется только `format_version` в `_meta/config.json`, prompt-файлы/другая конфигурация/Git-история не трогаются (`format.js:76-81`, `views/cold/migrate.js:96-98`).
- `runMigrationStep` выполняет шаг и последним пишет `writeConfig({...(readRawConfig() ?? {}), format_version: step.to})` (`format.js:96-99`); `stampFirstBirth` штампует `ENGINE_FORMAT_VERSION` только если формат 0, под config mutex; ошибка штампа не роняет birth (`format.js:116-131`).
- `checkTreeFormat` пропускает `migrate`; при `format > engine` отказывает exit 1 (`newerTreeMessage`), при `format < engine` и непустом дереве (`treeIsEmpty` = нет config и нет узлов) печатает предупреждение `migrate --check`, затем `migrate` (`format.js:159-172`).
- `refuseWakeOnOldTree` для команд, которые «будят» узел (`new`, `send`, `up`, `relay`, `delegate`, `compact`, `session new`, `area approve`; `format.js:135-139`), отказывает exit 1, если `format < ENGINE_FORMAT_VERSION` и есть узлы (`format.js:147-157`).
- `migrate` (`applyMigration`) отказывает exit 1 при `format > ENGINE_FORMAT_VERSION`, отказывает exit 7 при live node lock, иначе применяет шаги под config mutex (`views/cold/migrate.js:51-69`). `migrate --check` только читает, печатает формат и читает коллизии имён (без переименования) (`views/cold/migrate.js:71-100`, `format.js:159-172`).
- `config set` сам проверяет формат до mutex: при `format < 6` и наличии узлов отказывает (`views/display/config.js:61-65`), а `--policy` дополнительно вызывает `assertPolicyFormat(readConfig())` (`views/display/config.js:66`). При этом `checkTreeFormat` в диспетчере уже отказывает команде на дереве новее движка.
- `profile export` поддерживает только исходные форматы 5 и 6 (`profile-export.js:317-323`); `profile restore` поддерживает только локальный формат 6, а при отсутствующем config и пустом `_meta` может bootstrap-нуть `{format_version: 6, prompt_retention: 'local'}`; при отсутствующем config и непустом `_meta` отказывает (`profile-restore.js:127-151`).
- `promote.js` читает `format_version` из `.agents/_meta/config.json` (отсутствие → 0) и отказывает, если формат дерева новее формата движка целевого коммита (`dev/scripts/promote.js:133-144,204-208`; rollback — `239-243`), а также запускает `migrate --check`/`migrate` новым движком (`147-159`).
- **Остаточная гонка старого `config set`.** В текущем `cmdConfig('set')` проверка формата выполняется **до** взятия config mutex (`views/display/config.js:61-65` против `72-87`). Если старый процесс уже прошёл эту проверку до переключения на новое дерево, он затем под mutex прочитает и перепишет `config.json` (в том числе мог бы затереть fence и вернуть старый конфиг). Поэтому одного fence недостаточно против уже запущенного старого процесса: новые движки должны проверять fence/старые ключи до и после записи и отказывать при неопределённости; требуется quiescence. Абсолютную защиту от произвольно параллельного старого процесса обещать нельзя.

## 2. Семантика отсутствия, null, нуля и старых настроек приватности

Правила, которые должны сохраниться в новом контракте (факт текущего поведения + требование к предложению):

| Ситуация | Факт сегодня | Что должно сохраниться в предложении (не реализовано) |
| --- | --- | --- |
| Нет файла `config.json` | `readConfig()` возвращает все `CONFIG_DEFAULTS` и `POLICY_DEFAULTS` в `policy`; `readTreeFormat()` возвращает 0 (`meta/impl.js:182-217`, `format.js:30-37`) | Отсутствие файла — все встроенные дефолты; отсутствие `format_version` = 0, не 6/7; fence/`config.ktav` отсутствуют — различать «нет настроек» и «формат 0» |
| Нет поля в `config.json` | Spread дефолтов даёт дефолт (`CONFIG_DEFAULTS`); `format_version` остаётся отсутствующим (0); `policy` мержится per key с дефолтами (`meta/impl.js:216`) | Отсутствие поля — дефолт/наследование, не `null` и не `0`; в новых файлах отсутствие — не то же самое, что явное значение |
| `budget_usd: null` | `null` = cap off; `budget !== null` проверяется при admission (`birth/impl.js:291-293`, `wake/core.js:87-89`, `sessions.js:202-204`); `parseBudgetArg('off'/'none'/'unlimited') → null` (`args.js:134-141`) | `null` = отсутствие cap; явный `null` в узле снимает унаследованный cap; не трактовать как `0` |
| `budget_usd: 0` | `parseLimitFieldValue` допускает `0`; `budget !== null` истинно, значит применяется нулевой cap (reserve/refusal) (`args.js:149-154`) | `0` — допустимый нулевой лимит (действующий cap), не «off» и не дефолт |
| `depth_max`/`fanout_max` = 0 | Валидируются как неотрицательные целые (`args.js:149-154`); `0` реально ограничивает: `relDepth > 0` отказ, `count >= 0` отказ (`birth/preflight.js:63-68,82-85`) | `0` — допустимый нулевой лимит (нет соответствующей возможности), не дефолт; отсутствие поля — наследование |
| Per-node `null`/`0` в `limits` | `resolveLimit` использует `hasOwnProperty`: `null`/`0` считаются собственными значениями и останавливают подъём (`meta/impl.js:235-245`) | Явный `null` снимает унаследованный cap; явный `0` ставит нулевой лимит; отсутствие ключа — идти к предку/config |
| `policy` отсутствует | `readConfig` мержит `{...POLICY_DEFAULTS, ...assertPolicyObject(stored.policy)}`; `assertPolicyObject(undefined) → {}` (`meta/impl.js:216`, `policy.js:36-45`) | Отсутствие `policy` → дефолты; мерж per key |
| `policy` = `null`/не объект/неизвестный ключ/недопустимое значение | `assertPolicyObject` отказывает при чтении config (`policy.js:36-45`); `resolvePolicy` проверяет `m.policy` паспорта и отказывает с именем узла (`meta/impl.js:262-265`) | Отказ при чтении/разрешении (не игнорировать и не подменять дефолтом); неизвестный ключ/значение — отказ |
| Явное значение policy равно дефолту | `resolvePolicy.take` помечает ключ решённым по `hasOwnProperty`, значение фиксируется (`meta/impl.js:250-267`) | Явная настройка (в т.ч. равная дефолту) остаётся явной и перекрывает источник ниже; per-key независимость |
| `prompt_journal: on` / `off` | В памяти: `on → prompt_retention: 'local'`, `off → 'off'`; неизвестное → exit 1; явный `prompt_retention` побеждает; чтение не переписывает файл (`meta/impl.js:200-214`) | Старые значения читать как compat: `on → local`, `off → off`; явный `prompt_retention` сильнее; неизвестное → отказ; существующие tracked-копии и история Git не удаляются/не переписываются |
| Существующий `config.json` без `prompt_retention` и без `prompt_journal` | Предупреждение на stderr и дефолт `local`; диск не меняется (`meta/impl.js:200-202`) | Предупреждение и приватный `local` по умолчанию; чтение не мигрирует и не переписывает |
| `prompt_retention: tracked` | Явный owner-choice; `recordPrompt` пишет в клетку `prompts/`, сырой текст и имена попадают в обычные коммиты (`record.js:63-71,80-85`, `layout.js:57-64`); `config set` предупреждает (`views/display/config.js:94-98`) | Только явный локальный выбор; проектный файл не может включить `tracked` или снять локальный `off`; старые файлы не перемещаются |
| `prompt_retention` неизвестное значение | `readConfig` отказывает exit 1 (`meta/impl.js:210-212`); `recordPrompt` с неизвестным режимом предупреждает и ничего не пишет (`record.js:82-85`) | Отказ при чтении конфигурации; при разрешении неизвестного режима — ничего не писать (fail-closed) |
| `config set` материализация | `config set` читает merged-конфиг (дефолты + policy + известные/неизвестные поля), пишет его и удаляет `prompt_journal`; только по явной записи (`views/display/config.js:72-87`) | Чтение не мигрирует; миграция/запись только явной операцией; не терять чужие/неизвестные поля молча |
| `restored model/effort = null` | `profile restore` ставит `model: null`, `effort: null`; активации нет (`profile-restore.js:75-76`) | `null` до `profile configure` не равно валидной активации; отсутствующая/частичная активация → отказ wake/session/birth |
| `local_activation` отсутствует/частична | Проверки полноты в `preflightBirth`, `session new`, `requireLocalActivation` (`birth/preflight.js:52-60`, `sessions.js:69-75`, `wake/commands.js:31-40`) | Отказ до оплачиваемой работы; активация только локальная, не переносится из `config.ktav`/`agent.ktav` |
| `restored_portable_state: 'retired'` | `profile configure`, `session new`, wake/send/up/relay/preflight отказывают (`profile-configure.js:20`, `sessions.js:68`, `wake/commands.js:51,68,166,241`, `wake/core.js:55`) | Портативный `retired` постоянен: не активируется и не пробуждается; локальные маркеры не публикуются |
| `node.json` schema 1 | Читается без списков (`profile-schema.js:54-67`); при восстановлении/проекции списки трактуются как пустые (`portableFieldsFor` использует `[]` по умолчанию, `profile-schema.js:69-73`; `profile-restore.js:73-75` для schema 1 не записывает списки) | Читать schema 1; `competencies`/`boundaries` считать пустыми; запись новой версии — schema 2; неизвестная схема → отказ |
| Отсутствие `id`/`node_id` в legacy паспорте | `storedIdAt` возвращает `null`, если нет ни `node_id`, ни `id`; `profile export` различает отсутствие id и конфликт (`profile-export.js:52-62,340-344`); `profile update` может проставить `node_id` из профиля (`profile-update.js:41,55`) | Legacy-паспорт без id допустим как fallback (не считать конфликтом); конфликт `node_id` и `id` или с профилем → отказ; дубли id в дереве → отказ |
| `node.json` `state` active/retired ↔ паспорт `live`/`retired` | `profileFor` отображает `live→active`, `retired→retired`; `profile restore` пишет `state` (`live` или `retired`) и `restored_portable_state` (`active` или `retired`); `cell-retire` меняет оба (`profile-export.js:30-42`, `profile-restore.js:72-77`, `cell-retire.js:72-109`) | Сохранить отображение и запрет расхождения; retired — постоянное портативное состояние |

## 3. Предложенный контракт Ktav (НЕ реализован)

> Всё в этом разделе — **предложение / не реализовано**. Синтаксис, экранирование, комментарии, парсер и точные имена/формат номеров определяет §2; здесь зафиксирована семантика и границы.

### 3.1. Файлы, уровни, разрешённые поля, приватность

**`.agents/config.ktav` — переносимый публичный слой (tracked).**
- Разрешённые поля ровно: `format_version`, `depth_max`, `fanout_max`, `budget_usd`, `hand_worker`, `cell_commits`.
- Запрещено: `policy` и любые policy-ключи, `prompt_retention`, `prompt_journal`, `model`, `effort`, `backend`, `backendOpts`, сессии, `local_activation`, `restored_*`, ack, `caller`/`command`/`engine`/пути backend-модулей, секреты, сырые промпты, ID сессий, машинные пути.
- Неизвестное поле — отказ (не игнорировать). Файл не хранит секреты, ID сессий и сырые промпты.
- Приватность: публичный tracked; попадает в чистый клон.

**`.agents/_meta/local.ktav` — локальный приватный слой (ignored).**
- Не публикуется и не попадает в чистый клон; проектный слой не может его ослабить.
- Разрешённые поля уровня дерева: `policy` (все три ключа: `agent_engine`, `agent_push`, `initiative`), `prompt_retention`, локальные overrides для `depth_max`, `fanout_max`, `budget_usd`, `hand_worker`, `cell_commits`.
- Разрешённые секции адресов (узлов): `model`, `effort`, `limits.{depth_max,fanout_max,budget_usd}`, `policy.{agent_engine,agent_push,initiative}`, `local_activation.{backend,model,depth_max,fanout_max,budget_usd}`, `restored_from_profile`/`restored_portable_state` (или производные локальные маркеры), `sessions.<name>.backend`, `sessions.<name>.backendOpts` (включая `timeout` и движковый `policy-unenforced=ack`).
- Локальный one-time `ack` хранится только в конкретной локальной сессии; не наследуется и не продлевается.
- Приватность: ignored `_meta/`; в чистый клон не попадает. Проектные файлы не могут задавать эти поля.

**`.agents/<address>/agent.ktav` — переносимый профиль узла (tracked).**
- Разрешённые поля ровно: `schema_version`, `id`, `role`, `state`, `competencies`, `boundaries`.
- `schema_version`: запись — 2; схема 1 читается с пустыми списками (`competencies`/`boundaries`).
- Никаких authority/private полей: ни паролей, ни backend-настроек, ни бюджета, ни сессий, ни `local_activation`, ни `restored_*`, ни абсолютных путей.
- Текстовые поля — untrusted descriptive data, не разрешения и не полномочия.
- `profile update` меняет только `agent.ktav` (и при необходимости производный кэш; см. ниже).
- После переключения зеркала в паспорте не второй источник: либо удалить их, либо оставить как производный кэш только для чтения; расхождение `agent.ktav` с кэшем → отказ.
- Приватность: публичный tracked; попадает в чистый клон.

**`.agents/_meta/config.json` — ТОЛЬКО compatibility fence.**
- Содержимое: `{"format_version": N}`; предложение `N = 7` (точное значение фиксируют §2/§3). Не источник настроек, не хранит секретов.
- Fence должен быть **tracked** и попадать в чистый клон. Иначе старый движок в чистом клоне увидит формат 0, сможет выполнить `migrate` и молча работать на дефолтах. Для этого нужно исключение из ignore ровно для этого файла (например, перестроить шаблон на `.agents/_meta/*` + `!.agents/_meta/config.json`; точные правила и миграция существующих `.gitignore` — §3). Сейчас `.agents/_meta/` игнорируется целиком (`.gitignore:14`, `repository.js:99-101`).
- Исключение из ignore относится ТОЛЬКО к точному пути fence `_meta/config.json`; оно не должно открывать каталог `_meta/` или любые другие файлы. Резервная копия старого `config.json` с приватными/local данными и любые локальные настройки НИКОГДА не пишутся на отслеживаемый путь и не попадают в индекс Git, даже при введении отслеживаемой заглушки: хранить их только в отдельном гарантированно ignored приватном пути (например, отдельный ignored подкаталог `_meta/...`) или вне репозитория, проверить, что никакое negation-правило не захватывает этот путь, не использовать `git add -f`, не класть в `config.ktav`/`agent.ktav`/fence. Если игнорирование резервного пути не гарантируется — миграцию не начинать. Даже `git add -A` не должен захватывать резерв.
- Старый движок (≤6) читает fence и должен отказать как для более нового дерева: `checkTreeFormat` отказывает на всех командах кроме `migrate`, а `migrate` (`applyMigration`) сам отказывает при `format > engine` (`format.js:161-172`, `views/cold/migrate.js:51-58`). Для этого fence обязан быть виден в чистом клоне.
- Новый движок сверяет fence с `config.ktav`; при несовпадении/лишних полях в fence/отсутствии fence (когда `config.ktav` есть) → отказ.
- Fence не содержит настроек и секретов.

### 3.2. Доверие и полномочия (предложение)

Проектный файл (`config.ktav`, `agent.ktav`) **не может**:
- назначать доверенную команду/движок, путь backend-модуля, `caller`, владельца;
- снимать локальный запрет: `policy` deny, `prompt_retention: off`, `cell_commits: off`, локальный cap;
- продлевать разовое разрешение (`policy-unenforced=ack`, сессионные опции) на другие сессии/узлы.

Backend выбирается только по имени из установленного `assets/backends/` (реестр проверяет контракт: `name`, `permissionModel`, `policyKeys`, `policyEnforced`, `envKeys`; `registry.js:18-30,32-57`). `caller` определяется только окружением/cwd (`AGENT_TREE_CALLER`, cwd внутри клетки, иначе владелец; `caller.js:50-59`), не из файла дерева. Локальный слой авторитетнее проектного: для каждого поля явное локальное значение/запрет сильнее проекта; локальный запрет нельзя снять проектом (кроме служебного `format_version`/fence, который сверяется отдельно и не является обычным пользовательским значением). Политики и приватность — только `local.ktav`.

### 3.3. Предложенный приоритет (предложение)

- Для лимитов/настроек дерева и узла: встроенные дефолты < `config.ktav` < локальный tree override в `local.ktav` < ближайший per-node pin в `local.ktav` (per key / per field).
- Для policy: встроенные дефолты < `local.ktav` tree policy < ближайший node/ancestor policy в `local.ktav`. В `config.ktav` policy отсутствует.
- Для `prompt_retention`: только `local.ktav`, иначе встроенный дефолт `local`. Проектный слой не влияет.
- Для `ack`: owner-only на всех путях (включая `session new`/`compact`), только конкретная локальная сессия; не наследуется другим сессиям/узлам и не продлевается; не уходит backend.
- Отсутствие ≠ `null` ≠ `0` сохраняются на всех уровнях (см. раздел 2).

### 3.4. Конфликты, двойные источники, блокировки, старые движки (предложение)

- **После переключения два активных источника запрещены.** `config.json` — только fence; `node.json` удалён/архивирован; паспорт не дублирует переносимые поля профиля как источник. Наличие одновременно старых и новых settings-файлов (вне управляемой фазы миграции с журналом) → отказ; победителя не угадывать. При расхождении значений в controlled migration → отказ и откат/повтор.
- **Читатели старых файлов** остаются read-only для совместимости. Запись в два источника запрещена; новые записи — только в Ktav. Миграция явная: `migrate --check`, затем `migrate` или отдельная операция §3; чтение не должно молча мигрировать/перезаписывать.
- **Запись и блокировки:**
  - Любая замена общего файла `config.ktav`, `_meta/local.ktav` и fence `_meta/config.json` выполняется целиком под ОДНИМ взаимным исключением уровня дерева (существующий `_config.mutex` либо единый Ktav-mutex; не под cell mutex). Это включает точечные правки секций отдельных адресов в общем `local.ktav`: read-modify-write всего общего файла под этим единым mutex; иначе два узла под разными cell mutex потеряют изменения друг друга. `local.ktav` нельзя менять под `withCellMutex(address)`.
  - `agent.ktav` — отдельный файл клетки; его замена — под cell mutex этой клетки.
  - Явное правило порядка блокировок без инверсии: если нужны обе, сначала берётся cell mutex, затем tree-wide mutex (config/git; как уже принято для `_git.mutex` в `mutex.js:241-247`: tree-wide берётся ВНУТРИ cell mutex, никогда наоборот). Обратный порядок запрещён. Никогда не удерживать два cell mutex одновременно. Для операций над несколькими клетками (миграция/массовый откат) не вкладывать cell mutex друг в друга: либо последовательные шаги `cell → config` с журналом/повтором, либо quiescence + tree-wide mutex без захвата cell mutex; live lock/процесс блокирует.
  - Сохранить требования: temp + атомарная публикация; перечитать/проверить ожидаемую ревизию/хэш под mutex; symlink/junction/non-file → отказ; неизвестные поля → отказ; сохранять комментарии/чужой текст (требование §2/§3, здесь не решается).
- **Защита от старых движков:** fence имеет формат > 6. Новый движок отказывает при fence ниже требуемого/несовпадении с `config.ktav`/наличии старых settings-файлов. Старый движок ≤6 должен отказывать по fence (включая `migrate`), а не работать на дефолтах. Требование tracked fence — обязательное условие; без tracked fence в чистом клоне гарантии нет.
- **Остаточная гонка.** Уже запущенный старый процесс, прошедший проверку формата до переключения, может затем перезаписать `config.json` (старый `cmdConfig` не перепроверяет формат под mutex; `views/display/config.js:61-72`). Поэтому требуется quiescence (нет старых процессов и live locks) и новый движок при обнаружении потерянного/изменённого fence или старых ключей в `config.json` отказывает и не продолжает. Абсолютную защиту от произвольно параллельного старого процесса обещать нельзя.
- **Старые движки в чистом клоне:** защищает только tracked fence; без него гарантии нет — это обязательное условие/ограничение, а не пожелание.

### 3.5. Откат (предложение)

- До переключения сохранить приватный снимок исходных байтов/значений в ignored `_meta/` (включая исходный `config.json`, локальные значения, подлежащие переносу, старые `node.json`). Снимок хранится только в ignored-пути/вне индекса Git и никогда не публикуется; это относится и к старому `config.json` с приватными данными.
- До переключения проверить равенство эффективных настроек (см. §4); вести журнал ревизий/хэшей затронутых файлов.
- Откат допустим только если затронутые настройки/файлы не изменены после миграции; иначе — отказ и ручная/трёхсторонняя сверка.
- Не перезаписывать весь паспорт поверх изменившихся runtime-данных; восстанавливать настройки по слоям (R-T/R-L/R-P), удалять/архивировать новые settings-файлы.
- **Откат не публикует настройки.** Автоматический откат не записывает восстановленные настройки в отслеживаемый путь — ни в `config.ktav`, ни в fence `_meta/config.json`, ни в `agent.ktav`/другой tracked-путь; локальные настройки восстанавливаются только в ignored-слой. Поскольку fence в новом дереве tracked, запись старых настроек в `_meta/config.json` до снятия его с учёта Git опубликовала бы приватные данные; поэтому для возврата к старому движку владелец сначала отдельной явной Git-операцией снимает fence с учёта/удаляет его из индекса и восстанавливает ignore-правила, и только затем локальный слой может занять старое место; до этого fence остаётся >6, и старый движок отказывает, а не работает на дефолтах. Возврат/удаление публичных переносимых файлов (`config.ktav`, `agent.ktav`, старый `node.json`) — отдельная явная Git-операция владельца, не автоматическая публикация настроек.
- Замена общих `local.ktav`/`config.ktav`/fence при откате подчиняется тому же единому config mutex и порядку `cell → config`; два cell mutex одновременно не удерживаются; массовый откат — шаги с журналом/quiescence.
- Не понижать fence, пока старые настройки не восстановлены и не проверены (иначе старый движок молча включит дефолты).
- Не удалять старые tracked prompt-копии и историю Git.
- **Неопределённость.** При неопределённости оставлять fence > 6 (старый движок отказывает).
- После последующих правок автоматический откат запрещён.

## 4. Эталонные примеры старого и нового дерева

> Примеры ниже — эталон для проверки равенства эффективных настроек. Синтаксис Ktav-примеров **схематический**: точный синтаксис/экранирование/комментарии определяет §2; здесь зафиксирована только семантика полей по коду.

### 4.1. Старое дерево (формат 6)

Листинг файлов настроек и профилей (память клеток — `charter.md`, `notes/`, `tasks/` — не показана):

```text
.agents/
  _meta/
    config.json                  # локальный, ignored; в чистом клоне отсутствует
    lead/passport.json           # приватный локальный
    lead/db/passport.json        # приватный локальный
    ops/passport.json            # приватный локальный
  lead/
    node.json                    # переносимый tracked (schema 2)
    db/
      node.json                  # переносимый tracked (schema 2)
  ops/
    node.json                    # переносимый tracked (schema 2)
```

`.agents/_meta/config.json`:

```json
{
  "format_version": 6,
  "depth_max": 3,
  "fanout_max": 4,
  "budget_usd": 25,
  "hand_worker": "hl",
  "policy": { "agent_push": "deny", "initiative": "free" },
  "cell_commits": "task",
  "prompt_retention": "local"
}
```

`lead/node.json`:

```json
{
  "schema_version": 2,
  "id": "11111111-1111-4111-8111-111111111111",
  "role": "lead",
  "state": "active",
  "competencies": ["planning"],
  "boundaries": ["no-push"]
}
```

`lead/db/node.json`:

```json
{
  "schema_version": 2,
  "id": "22222222-2222-4222-8222-222222222222",
  "role": "db",
  "state": "active",
  "competencies": ["sql"],
  "boundaries": ["no-migrations"]
}
```

`ops/node.json`:

```json
{
  "schema_version": 2,
  "id": "33333333-3333-4333-8333-333333333333",
  "role": "ops",
  "state": "active",
  "competencies": ["oncall"],
  "boundaries": []
}
```

Фрагменты паспортов (показаны только поля, участвующие в карте; runtime-поля `ledger`, `children`, зеркала профиля, `pending_requests`, `born` и пр. опущены; `sessions.main.id` — пример):

`lead`:

```json
{
  "address": "lead",
  "role": "lead",
  "node_id": "11111111-1111-4111-8111-111111111111",
  "state": "live",
  "model": "claude-haiku-4-5",
  "effort": "low",
  "limits": { "fanout_max": 2, "budget_usd": null },
  "policy": { "agent_push": "allow" },
  "sessions": { "main": { "id": "s-lead-main", "backend": "claude" } }
}
```

У `lead` нет `backendOpts` (ключ отсутствует, это не пустой объект).

`lead/db`:

```json
{
  "address": "lead/db",
  "role": "db",
  "node_id": "22222222-2222-4222-8222-222222222222",
  "state": "live",
  "model": "claude-haiku-4-5",
  "effort": "low",
  "limits": { "budget_usd": 0 },
  "sessions": { "main": { "id": "s-db-main", "backend": "claude" } }
}
```

У `lead/db` нет `policy`, нет `depth_max`/`fanout_max`/`budget_usd` (кроме своего `0`) и нет `backendOpts`.

`ops`:

```json
{
  "address": "ops",
  "role": "ops",
  "node_id": "33333333-3333-4333-8333-333333333333",
  "state": "live",
  "model": "claude-sonnet-4-5",
  "effort": "low",
  "limits": { "depth_max": 2, "fanout_max": 3, "budget_usd": 5 },
  "local_activation": { "backend": "claude", "model": "claude-sonnet-4-5", "depth_max": 2, "fanout_max": 3, "budget_usd": 5 },
  "restored_from_profile": true,
  "restored_portable_state": "active",
  "sessions": { "main": { "id": "s-ops-main", "backend": "claude", "backendOpts": { "timeout": "90m" } } }
}
```

### 4.2. Новое дерево (предложение, НЕ реализовано)

Листинг файлов настроек/совместимости (память клеток не меняется и не перечислена):

```text
.agents/
  config.ktav                    # переносимый tracked
  _meta/
    config.json                  # tracked fence {"format_version": 7}
    local.ktav                   # приватный ignored; в чистом клоне отсутствует
  lead/
    agent.ktav                   # переносимый tracked
    db/
      agent.ktav                 # переносимый tracked
  ops/
    agent.ktav                   # переносимый tracked
```

`.agents/config.ktav` (схематично):

```text
# СХЕМАТИЧЕСКИЙ пример; синтаксис Ktav не зафиксирован (см. §2)
format_version: 7
depth_max: 3
fanout_max: 4
budget_usd: 25
hand_worker: hl
cell_commits: task
```

`.agents/_meta/config.json` (fence, tracked; JSON):

```json
{"format_version": 7}
```

`.agents/_meta/local.ktav` (схематично; локальный ignored слой):

```text
# СХЕМАТИЧЕСКИЙ пример; не реализовано
policy:
  agent_push: deny
  initiative: free
prompt_retention: local

lead:
  model: claude-haiku-4-5
  effort: low
  limits:
    fanout_max: 2
    budget_usd: null
  policy:
    agent_push: allow
  sessions:
    main:
      backend: claude

lead/db:
  model: claude-haiku-4-5
  effort: low
  limits:
    budget_usd: 0
  sessions:
    main:
      backend: claude

ops:
  model: claude-sonnet-4-5
  effort: low
  limits:
    depth_max: 2
    fanout_max: 3
    budget_usd: 5
  local_activation:
    backend: claude
    model: claude-sonnet-4-5
    depth_max: 2
    fanout_max: 3
    budget_usd: 5
  restored_from_profile: true
  restored_portable_state: active
  sessions:
    main:
      backend: claude
      backend_opts:
        timeout: 90m
```

`agent.ktav` для `lead` (схематично):

```text
schema_version: 2
id: 11111111-1111-4111-8111-111111111111
role: lead
state: active
competencies: [planning]
boundaries: [no-push]
```

`lead/db/agent.ktav`:

```text
schema_version: 2
id: 22222222-2222-4222-8222-222222222222
role: db
state: active
competencies: [sql]
boundaries: [no-migrations]
```

`ops/agent.ktav`:

```text
schema_version: 2
id: 33333333-3333-4333-8333-333333333333
role: ops
state: active
competencies: [oncall]
boundaries: []
```

В `config.ktav` отсутствуют `policy` и `prompt_retention` (они только в `local.ktav`); `agent.ktav` не содержит полномочий, backend, сессий и активации.

### 4.3. Равенство эффективных настроек (одно и то же рабочее дерево)

| Область | Поле / ключ | Старое дерево (факт-эквивалент) | Новое дерево (предложение) | Эффективное значение | Почему равно |
| --- | --- | --- | --- | --- | --- |
| Дерево | `format_version` | `config.json` = 6 | `config.ktav` = 7 + fence 7 | 7 (после миграции) | Версия формата намеренно поднимается; не является пользовательской настройкой. Fence гарантирует отказ старого движка |
| Дерево | `depth_max` | config 3 | `config.ktav` 3, в `local.ktav` tree override нет | 3 (для узлов без своего pin; у `ops` свой 2) | Оба слоя дают 3; `ops` перекрывает своим `limits.depth_max=2` в обоих деревьях |
| Дерево | `fanout_max` | config 4 | `config.ktav` 4 | 4 (для узлов без pin; `lead`/`db` — 2, `ops` — 3) | `lead` имеет собственный pin 2 в обоих деревьях; `db` наследует 2; `ops` имеет 3 |
| Дерево | `budget_usd` | config 25 | `config.ktav` 25 | 25 (для узлов без pin; `lead` — off/`null`, `db` — 0, `ops` — 5) | Значения дерева равны; узлы перекрывают явно |
| Дерево | `hand_worker` | config `hl` | `config.ktav` `hl` | `hl` | Одинаково |
| Дерево | `cell_commits` | config `task` | `config.ktav` `task` | `task` | Одинаково; локального override нет |
| Дерево | `prompt_retention` | config `local` | `local.ktav` tree `local` | `local` | Одинаково; в чистом клоне `local.ktav` отсутствует, тогда действует встроенный дефолт `local` — см. примечание ниже |
| Дерево | `policy.agent_engine` | config отсутствует → дефолт `deny` | `config.ktav` не хранит policy; `local.ktav` tree не задаёт ключ → дефолт `deny` | `deny` (у `lead`, `lead/db`, `ops` — также `deny`) | Ни один узел не задаёт `agent_engine`; дефолт один и тот же |
| Дерево | `policy.agent_push` | config `deny` | `local.ktav` tree `deny` | `deny` (у `ops`; у `lead`/`db` override `allow`) | Tree default одинаков; `lead` перекрывает `allow`, `db` наследует `lead` |
| Дерево | `policy.initiative` | config `free` | `local.ktav` tree `free` | `free` (у всех трёх узлов; собственных override нет) | Одинаково |
| `lead` | `model` / `effort` | passport `claude-haiku-4-5` / `low` | `local.ktav` `lead` `claude-haiku-4-5` / `low` | `claude-haiku-4-5` / `low` | Значения совпадают |
| `lead` | `limits.depth_max` | не задан в паспорте → config 3 | не задан в `local.ktav` → `config.ktav` 3 | 3 | Наследование дерева |
| `lead` | `limits.fanout_max` | own 2 | own `local.ktav` 2 | 2 | Собственный pin |
| `lead` | `limits.budget_usd` | own `null` (снимает config 25 → off) | own `local.ktav` `null` | `null` (cap off) | Явный `null` сохранён; не равен 0 и не наследует 25 |
| `lead` | `policy.agent_engine` | нет ключа → config default `deny` | нет ключа в `local.ktav` → дефолт `deny` | `deny` | Дефолт |
| `lead` | `policy.agent_push` | own `allow` | own `local.ktav` `allow` | `allow` | Собственный override узла |
| `lead` | `policy.initiative` | нет ключа → config `free` | нет ключа → `local.ktav` tree `free` | `free` | Наследование tree policy |
| `lead` | `sessions.main.backend` | `claude` | `local.ktav` `claude` | `claude` | Совпадает |
| `lead` | `sessions.main.backendOpts` | ключ отсутствует | ключ `backend_opts` отсутствует | отсутствие | Отсутствие сохранено как отсутствие, не `{}` |
| `lead` | `local_activation` / `restored_*` | отсутствуют | отсутствуют | отсутствуют | Узел не restored |
| `lead/db` | `model` / `effort` | `claude-haiku-4-5` / `low` | `local.ktav` `lead/db` те же | `claude-haiku-4-5` / `low` | Совпадает |
| `lead/db` | `limits.depth_max` | не задан → наследует `lead` (нет) → config 3 | не задан → `config.ktav` 3 | 3 | Наследование |
| `lead/db` | `limits.fanout_max` | не задан в паспорте `db` → `lead` own 2 | не задан в `local.ktav` `db` → `lead` own 2 | 2 | Наследование от `lead` |
| `lead/db` | `limits.budget_usd` | own `0` | own `local.ktav` `0` | `0` (нулевой cap) | Явный `0` сохранён; не `null` и не наследует `lead` `null`/config 25 |
| `lead/db` | `policy.agent_engine` | нет → default `deny` | нет → default `deny` | `deny` | Дефолт |
| `lead/db` | `policy.agent_push` | нет своего → `lead` `allow` | нет своего → `lead` `allow` | `allow` | Наследование от `lead` |
| `lead/db` | `policy.initiative` | нет → config `free` | нет → tree local `free` | `free` | Наследование tree policy |
| `lead/db` | `sessions.main.backend` | `claude` | `claude` | `claude` | Совпадает |
| `lead/db` | `sessions.main.backendOpts` | ключ отсутствует | ключ `backend_opts` отсутствует | отсутствие | Отсутствие сохранено |
| `lead/db` | `local_activation` / `restored_*` | отсутствуют | отсутствуют | отсутствуют | Узел не restored |
| `ops` | `model` / `effort` | `claude-sonnet-4-5` / `low` | `local.ktav` `ops` те же | `claude-sonnet-4-5` / `low` | Совпадает |
| `ops` | `limits.depth_max` / `fanout_max` / `budget_usd` | own `2` / `3` / `5` | own `local.ktav` `2` / `3` / `5` | `2` / `3` / `5` | Собственные значения совпадают |
| `ops` | `local_activation` | `backend claude`, `model claude-sonnet-4-5`, `depth_max 2`, `fanout_max 3`, `budget_usd 5` | `local.ktav` те же значения | полная активация `claude` / `claude-sonnet-4-5` / 2 / 3 / 5 | Совпадает поле в поле |
| `ops` | `restored_from_profile` / `restored_portable_state` | `true` / `active` | `local.ktav` `true` / `active` | `true` / `active` | Совпадает |
| `ops` | `policy` | нет своего → tree `agent_push deny`, `initiative free`, default `agent_engine deny` | нет своего → `local.ktav` tree `agent_push deny`, `initiative free`, default `agent_engine deny` | `{agent_engine: deny, agent_push: deny, initiative: free}` | Совпадает |
| `ops` | `sessions.main.backend` | `claude` | `claude` | `claude` | Совпадает |
| `ops` | `sessions.main.backendOpts.timeout` | `"90m"` | `backend_opts.timeout: 90m` | `90m` только у `ops` | Совпадает; у `lead` и `db` опций нет |
| Профили | `schema_version`, `id`, `role`, `state`, `competencies`, `boundaries` | `node.json` для `lead`, `lead/db`, `ops` | `agent.ktav` для тех же адресов | значения совпадают | JSON-профиль ↔ семантически тот же Ktav-профиль; `state: active` сохраняется |

**Примечание о чистом клоне (важное различие).** Равенство выше — для одного и того же рабочего дерева, где присутствует локальный `local.ktav`. В чистом клоне `local.ktav` отсутствует (он ignored), поэтому локальные policy, локальные overrides лимитов, `model`/`effort`, `sessions.*` и `local_activation`/`restored_*` не переносятся и не должны считаться восстановленными. В чистом клоне переносятся только tracked-слои: `config.ktav` (дерево) и `agent.ktav` (профили) плюс tracked fence. Это намеренное отличие от равенства в том же рабочем дереве; для restored-узла после клона потребуется явная локальная активация (`profile configure`).

**Мини-примеры legacy-совместимости (не реализовано):**

- `prompt_journal: on` (старый `config.json`) читается как `prompt_retention: local`; `prompt_journal: off` → `prompt_retention: off`; явный `prompt_retention` побеждает; старые tracked-копии и история не удаляются.
- `node.json` schema 1: `{ "schema_version": 1, "id": "...", "role": "...", "state": "active" }` читается; `competencies`/`boundaries` считаются пустыми; запись обновления — schema 2.
- Отсутствие поля `limits.budget_usd` у узла → наследование; `limits.budget_usd: null` → явное снятие cap; `limits.budget_usd: 0` → явный нулевой cap.

## 5. Проверка обязательных областей (факт и следствия для §2–4)

### 5.1. Установщик

Факт: `installer/lib/source.js:6-21` перечисляет `ALL_SKILLS = ['agent','agent-new']` и читает все файлы соответствующего `skills/<name>/`; `installer/lib/installer.js:16-58` устанавливает свои файлы атомарно, перезаписывает owned-файлы, foreign навык (SKILL.md без sentinel) пропускает, лишние пользовательские файлы сохраняет и сообщает о них; uninstall удаляет только owned-файлы и сохраняет каталог с extras (`66-99`). `.agents` установщик не трогает. `package.json:39-45` включает `skills/` в `files` (а также `installer/`, лицензии, `dev/docs/CHANGELOG.md`).

Следствие (предложение): новые Ktav-модули и файлы должны лежать внутри `skills/agent-new/assets/` (поставляемое дерево), не требовать `npm install`/`node_modules` пользовательского проекта и устанавливаться как owned-файлы. `dev/scripts/check-embedded-src.js:6-9,29-43` проверяет только две embedded worker-строки (`GIT_SUPERVISOR_SRC` в `foundation/git/runner.js` и `buildWorkerSrc` в `backends/shared/worker-src.js`), а не настройки/Ktav.

**Ограничения структуры и артефактов (факт).** `check:structure` (`dev/scripts/structure.js`): не более 500 строк на `.js/.ts`-файл и не более 7 папок/кодовых файлов на каталог (Markdown, JSON и прочие data-файлы не считаются); поэтому этот Markdown-документ и `.ktav`-примеры не расходуют лимит, а будущие Ktav-модули/тесты §2/§3 должны разбиваться под лимиты. `check:artifacts` (`dev/scripts/artifacts.js`): проверяет markdown-ссылки (должны вести на tracked-файл/папку), имена `npm run`-скриптов и отсутствие машинно-специфичных drive/home-путей; в этом документе относительные ссылки ведут на существующие документы (`portable-memory.md`, `settings-migration-map.md` в README), машинных путей нет. CI (`.github/workflows/ci.yml:17-35`) на Ubuntu/Windows и Node 18.17/20/22/24 запускает `npm run test:coverage`, `check:tests`, `check:embedded`, `check:structure`, `check:artifacts`; выполнение этих проверок относится к GitHub CI, а не к документу.

### 5.2. Встроенная/замороженная копия

Факт: в этом worktree фактически один исходник движка — `skills/agent-new/assets/`; `dev/scripts/promote.js` перемещает замороженную копию в отдельном worktree на ветке `dev/engine-stable` (поиск по `git worktree list --porcelain`, `promote.js:84-98`), проверяет чистоту, отсутствие блокирующих live locks, формат дерева против формата движка целевого коммита, артефакты и затем запускает новый движок для `migrate --check`/`migrate` (`147-159,166-184,186-224`). `promote.js` сам читает `.agents/_meta/config.json` (`treeFormat`, `133-144`) и `ENGINE_FORMAT_VERSION` регулярным выражением из `format.js` (`engineFormatAt`, `124-130`), а `dev/scripts/artifacts.js:204-228` проверяет монотонность шагов формата и упоминание `format_version` в `CHANGELOG`. `dev/scripts/promote.js` при введении `config.ktav`/fence потребуется обновить/учесть: старый `treeFormat` читает только `config.json` как источник, а fence 7 без обновления даст отказ «tree format newer than engine» (`promote.js:206,241-243`). Сам worktree `dev/engine-stable` настоящим документом не исследован (см. раздел 6).

### 5.3. Фикстуры и представительные тесты (что они фиксируют фактически)

Таблица составлена по исходникам тестов; результаты исполнения здесь не приводятся.

| Путь | Что фиксирует (факт по коду) |
| --- | --- |
| `dev/test/fixtures/portability-v5/README.md`, `.../.agents/_meta/config.json` | Эталон формата 5: `.agents/_meta/config.json` с `format_version: 5`; исходный `.gitignore` теста исключает `.agents/_meta/`, поэтому файл отсутствует в чистом клоне; tracked-память клеток присутствует; локальная запись в `_meta` остаётся ignored и не попадает в следующий клон; конфликт/abort не меняет сервисные и нативные файлы. |
| `dev/test/e2e/portability/portability-v5.test.js` | Подтверждает отсутствие `_meta/config.json` в чистом клоне, `check-ignore`, присутствие tracked-заметок, отдельность service/native state; конфликт `conflict.txt` оставляет local service/native байты неизменными (`99-181`). |
| `dev/test/unit/interface/migrate.test.js` | `readTreeFormat`: нет файла/поля → 0, невалидные значения → exit 1; порядок `migrationPlan`; `applyMigration` штампует формат, удаляет legacy lock, сохраняет прочие ключи; 5→6 только меняет `format_version` и печатает предупреждение, prompt-файлы не трогает; повторный `migrate` — no-op без изменения байтов; live lock → exit 7 без изменений; stale lock не блокирует; дерево новее движка → отказ (`37-150`). |
| `dev/test/unit/interface/policy.test.js` | Парсинг `--policy`, валидация policy-объекта; `readConfig` мержит policy per key и дефолты; legacy `prompt_journal on/off` → `local/off` без записи на диск, предупреждение для конфига без `prompt_retention`; `config set` на format-5 дереве с узлами отказывает до записи и не создаёт lock; режимы `prompt_retention` и маршрутизация `recordPrompt` (`off/local/tracked`), пути private vs cell; `resolvePolicy` per key/ближайший предок/own override; отказ невалидной policy в паспорте; `policyKeys`/`policyEnforced`/advisory/`envKeys` (`30-395`). |
| `dev/test/e2e/lifecycle/cover-format.test.js` | Повреждённый/не-объектный `readRawConfig`, невалидный `format_version`, `treeHasNodes`/`treeIsEmpty`, `treeAddresses`, `stampFirstBirth`, `refuseWakeOnOldTree`, `checkTreeFormat`, `migrationPlan`/`runMigrationStep`, legacy lock step, `migrate --check` (включая диагностику коллизий без записи), `config set` отказы/валидная запись, `limits approve` (`52-366`). |
| `dev/test/unit/lifecycle/birth.test.js` | Валидация admission до оплаты; `--policy` сохраняется в паспорте и передаётся в backend, плохой ключ отклоняется до вызова; существующий `node.json` (schema 1/2/неизвестная) отказ без изменения байтов; откат профиля при сбое записи паспорта; root birth; отказ live/recreated маркеров; stamp первого рождения только в пустом дереве (`19-460`). |
| `dev/test/unit/lifecycle/session.test.js` | Retire-откат байтов профиля; порядок commit после passport; `session new` с инжектированным backend; `compact` (squeeze+rebirth); отказы/ошибки `session new`, fork-проверки, degraded bookkeeping (`15-465`). |
| `dev/test/unit/lifecycle/wake/wake.test.js` | Admission wake (retired/closed/missing), успешный путь, failed turn, partial consult, внешний lock/orphan, degraded bookkeeping, `up`/`relay`, отказ restored без локальной конфигурации и пин backend/model (`34-460`). |
| `dev/test/unit/interface/handlers/profile-export.test.js` | Портативный профиль содержит только 6 полей schema 2; форматы 5/6 dry-run без записи; `--apply` требует точный абсолютный `--confirm-root`; неизвестная схема/конфликты/симлинки/дубли id/посев адресов отклоняются до записи; откат создания и удаление только совпадающего профиля; lifecycle сохраняет id и отвергает чужие байты (`34-374`). |
| `dev/test/unit/core/state-more.test.js` | `profile restore` (дубликаты/конфликты/симлинки/формат 6/отсутствие config), `profile configure` только локально и не для retired; реестр backend; пути/имена; атомарная запись; `runs`/lock-дескрипторы; restore публикует parent/child и исключает вложенные memory-пути (`18-485`). |
| `dev/test/e2e/lifecycle/stub-engine.test.js` | Lifecycle-команды в temp-песочнице с локальным stub backend; budget/refusal и failed backend оставляют долговременные записи; полный CLI-поток `restore → configure → session new` на чистом клоне использует только stub (`51-111`). |
| `dev/test/e2e/memory/session-memory.test.js` | `session new --memory` находит решение в заметке без старой истории, между двумя backend; restored profile `--memory` после configure и отказ при конфликтующем backend (`77-193`). |
| `dev/test/unit/core/git/repository-commit-paths.test.js` | `samePath`; нечитаемый `config.json` → `cell_commits off` с примечанием; неизвестное значение → `off`; `off/current/отсутствие` читаются собой; git вне проекта → отказ с примечанием и без stage; прочие git-отказы; обработка kill-unconfirmed (`18-143`). |
| `dev/test/unit/core/git/shared-git.test.js` | Общий репозиторий проекта: клетка без своего `.git`; области коммита и исключение child; `index.lock`, merge, конфликт, detached HEAD, owner `.gitignore`, отсутствие repo; `cell_commits off` и legacy `.git`; `config set --cell-commits` (`51-221`). |
| `dev/test/unit/core/git/legacy-migrate.test.js`, `legacy-refusals.test.js` | Формат 2→3: перенос вложенных `.git` в `legacy-cell.git`, коммит pending-работы, идемпотентность, отказы (занятый архив, merge, file-.git, gitlink и т.п.); `refuseWakeOnOldTree`; `ENGINE_FORMAT_VERSION = 6` (`legacy-migrate.test.js:57-140`, `legacy-refusals.test.js:39-105`). |
| `dev/test/unit/core/git/git-runner.test.js`, `git-orphan.test.js`, `embedded-supervisor.test.js` | Supervisor/runner, пины identity, `ensureProjectGitignore`, scoped commit, retries, отказы/маркеры git-orphan, embedded worker (`git-runner.test.js:16-319`, `git-orphan.test.js:14-63`, `embedded-supervisor.test.js:77-129`). |
| `dev/test/e2e/git/task-commits*.test.js` | `cell_commits=task`: `cellCommitsMode` и deferral, `--track`/`--confirm`, pending retries, staged/ambiguous/удаления, plumbing-публикация, CAS/index lock, реальный git и fake git; `off` не коммитит (`task-commits.test.js:74-462`, `task-commits-track.test.js`, `task-commits-store.test.js`, `task-commits-cmd.test.js`, `task-commits-confirm.test.js`, `task-commits-history.test.js` и др.). |
| `dev/test/unit/core/coordination/specialist.test.js` | `specialist search`: read-only, caller-scope, symlink-защита, schema 1/2, исключение retired, совпадение/конфликты профилей; `profile export` ловит конфликт id, но допускает legacy паспорт без id; `profile update` ограничен и отказывает retired; лимиты 7×500 (`25-286`). |
| `dev/test/unit/core/coordination/events-names.test.js` | Резервирование имён `events.jsonl`/`events-key.json`: legacy-чтение exact/Windows-folded остаётся; новое создание отклоняет exact/folded; near-miss не задевает; restore отклоняет event-имена до записи; legacy-источник читается (`28-105`). |
| `dev/test/process/misc/cwd-gitignore.test.js` | `--cwd .` даёт абсолютные `addDir`/`agentsRootAbs`; сгенерированный `.gitignore` содержит `.agents/**/.git/` и `.agents/_meta/**/locks/`; зарезервированные root service-имена отклоняются до оплаты; child reserved paths отклоняют `new`/`delegate area`/legacy `area approve` без записи; `migrate --check` диагностирует коллизии read-only; case-алиасы root читаются (`51-299`). |

**Отдельно (не существует сегодня; будущие проверки §2/§3 в CI):** нет существующих фикстур/тестов для Ktav-синтаксиса и парсера, для равенства старого/нового дерева из §4, для tracked fence в чистом клоне, для отказа старого движка на новом дереве, для конфликта двух источников настроек, для управляемой миграции и отката, для `config.ktav`/`local.ktav`/`agent.ktav` и зарезервированных имён `config.ktav`/`local.ktav`/`agent.ktav`. Это будущие проверки задач §2/§3 (и §4 для профилей) в GitHub CI.

### 5.4. Локальная активация (факт + следствия)

- `profile restore` создаёт локальные паспорта из портативных профилей, сохраняя `node_id`, `role`, `state` (`live` или `retired`), `competencies`/`boundaries` (schema 2; schema 1 → пустые/отсутствующие), выставляет `restored_from_profile: true`, `restored_portable_state` (`active` или `retired`), `model: null`, `effort: null`, пустые `sessions`/`limits`; локальную активацию не задаёт (`profile-restore.js:72-77`). Требует локальный формат 6 либо bootstrap только при пустом `_meta` (`127-151`); при отсутствии профилей ничего не делает.
- `profile configure` — owner-only (`caller.js:71`), только для `restored_from_profile === true`, state `live`, не `retired`, с пустыми сессиями; задаёт `model`, `effort='low'`, `local_activation`, синхронизирует `limits` (`profile-configure.js:4-31`); backend вызывается только проверкой имени через `resolveBackendModule` (без оплачиваемого вызова).
- `wake`/`cmdSend`/`preflightSend`/`up`/`relay` требуют полную локальную активацию для restored узла (`wake/commands.js:31-40` в `cmdSend`, `preflightSend`, `up`, `relay`); `preflightBirth` требует полную активацию у restored-родителя (кроме `restored_portable_state === 'retired'`) (`birth/preflight.js:48-61`); `session new` требует полную активацию и дополнительно сверяет её под lifecycle lock, запрещая конфликтующий `--backend` и изменения `activation.backend`/`model` (`sessions.js:69-75,85-88,165-170`).
- `restored_portable_state === 'retired'` постоянен: `profile configure` отказывает (exit 6), `session new`/`send`/`up`/`relay`/`wake`/`preflightBirth` отказывают (exit 6) (`profile-configure.js:20-24`, `sessions.js:68,167`, `wake/commands.js:51,68,166,241`, `wake/core.js:55`, `birth/preflight.js:45-47`).
- В чистом клоне портативный профиль (в новом дереве — `agent.ktav`) переносим, но локальная активация (сейчас только passport в ignored `_meta`, в предложении — `local.ktav`) отсутствует; явный owner-вызов `profile configure` обязателен до первой сессии/рождения. `profile update` (owner-only, `caller.js:72`) меняет только портативные `competencies`/`boundaries` и отказывает retired (`profile-update.js:8-73`).

### 5.5. Параметры backend (факт + следствия)

- Backend и `backendOpts` выбираются per session и хранятся в `sessions.<name>.backend`/`sessions.<name>.backendOpts` паспорта; `wake` передаёт их в `callBackend` (`wake/core.js:39,46,96-103`); `compact` может заменить opts (`compact.js:49-55,74-80`).
- Валидация до оплачиваемой работы: `validateBackendOpts` в `preflightBirth` (`birth/preflight.js:70-71`), в `session new` (`sessions.js:134-138`), в `compact` при смене opts (`compact.js:49-52`); registry проверяет контракт модуля при загрузке (`registry.js:18-30,32-50`).
- `timeout`: все три адаптера принимают только `timeout`; дефолт 20 минут, максимум 24 часа; неизвестные ключи, ноль/отрицательные, non-finite, overflow и мусор отклоняются (`shared/duration.js:11,14-45`, `claude/opts.js`, `rush/opts.js`, `codex/opts.js`); значение влияет на lock stale через `backendTimeoutMs` (`registry.js:59-66`).
- `policy-unenforced=ack`: движковый ключ, только значение `ack`; хранится в opts сессии; не передаётся backend (`backendOptsForBackend`); не наследуется и не принимается в `delegate area` запросе (`mainSessionOf` вырезает, `refuseAckInRequest` запрещает), агент-решатель с ack отклоняется (`area/backend.js:12-17,51-66`, `area/request.js:74-75`); `new` owner-only (`caller.js:67`), в `session new`/`compact` ключ проходит общий `parseBackendOpts`/`validateBackendOpts` (только значение `ack`); `assertRestrictionsEnforced` учитывает ack только для restrictive rule-ключей (`registry.js:102-110`). Фактический пробел: `caller.js:66-83` не делает `session new`/`compact` owner-only, поэтому агент с доступом к ним может передать ack; предложение требует owner-only на всех путях.
- `permissionModel` и `policyKeys`/`policyEnforced`/`envKeys` — самоописание/контракт адаптера, не настройка проекта; проект не может назначить путь модуля или команду (реестр загружает только `skills/agent-new/assets/backends/*.js` по имени). `AGENT_TREE_*` env-переменные передаются только при `agent_engine=allow` и требуют всех четырёх в `envKeys` (`registry.js:72-88`; `backend-call/agent-env.js`).

### 5.6. Резервирование имён (факт + предложение)

**Факт (текущие множества):**
- `ROOT_RESERVED_META_NAMES = Set(['config.json','cost-journal.jsonl','root_orphan_ledger.json','preamble.md'])` (`paths.js:86`); `ROOT_RESERVED_META_NAMES_NEW = ROOT_RESERVED_META_NAMES + ['events.jsonl','events-key.json']` (`paths.js:95`). Новые event-имена применяются только при birth-admission и в folded-map, legacy-чтение остаётся exact (`paths.js:87-95,283-300,327-351`).
- `CHILD_RESERVED_PATHS = ['charter.md','notes','tasks','prompts','preamble.md','node.json','.git','.gitignore','prompt-journal']` (`paths.js:276-278`). Сравнение после NFC, удаления хвостовых `.`/пробелов и lower-case (`foldPathName`, `paths.js:279-282`); проверяются все не-root сегменты, включая предков (`childPathCollision`, `306-319`; birth-admission `327-351`).
- Legacy-чтение/диагностика `existingAddressCollision` (`352-374`) использует классический набор и остаётся read-only; `migrate --check` печатает диагностику без переименования (`views/cold/migrate.js:15-32,71-100`); `move preview` использует безопасные проверки lstat.

**Предложение (не реализовано):**
- Зарезервировать `config.ktav` как root-имя: физический файл `.agents/config.ktav`; корневая клетка с таким именем создала бы каталог на месте файла.
- Зарезервировать `local.ktav` как root-имя: файл `.agents/_meta/local.ktav`; корневой адрес `local.ktav` дал бы `.agents/_meta/local.ktav/passport.json` и коллизию с файлом.
- Зарезервировать `agent.ktav` как child-имя: файл `.agents/<parent>/agent.ktav` в клетке родителя; дочерняя клетка `.agents/<parent>/agent.ktav/` дала бы коллизию.
- Старые существующие коллизии с новыми именами — диагностировать read-only, не переименовывать; новые рождения/восстановления отклонять (по аналогии с `events-*`). Будущие §3/§4 должны добавить эти имена в ROOT/CHILD-резервы и тесты (включая `cwd-gitignore` / admission / restore / `migrate --check`).

## 6. Ограничения и непроверенное

1. **Граница анализа.** Документ основан на статическом чтении исходников этого worktree и не содержит результатов исполняемых проверок: тесты, сборки, линтеры, проверочные скрипты, установка зависимостей, сетевые вызовы и публикация в объём документа не входят.
2. **Проверка контракта — GitHub CI.** Исполняемая проверка изменённого контракта относится к GitHub CI (матрица Ubuntu/Windows, Node 18.17/20/22/24); документ не утверждает, что проверки пройдены. Текущий контекст: версия проекта `0.1.0`, `ENGINE_FORMAT_VERSION = 6`; зависимость `@ktav-lang/ktav` 0.9.0 — план §2, в этом контракте не подключена.
3. **Замороженная копия движка** в `worktrees/engine-stable`/ветке `dev/engine-stable` настоящим документом не исследована; выводы о `promote.js` — по его исходнику в этом worktree.
4. **Синтаксис/парсер Ktav не проверялся исполнением.** Грамматика, экранирование, комментарии, многострочные значения и поведение библиотеки `@ktav-lang/ktav` — предмет §2; Ktav-примеры в §4 схематические (`key: value`), их синтаксис не является контрактом.
5. **Точные параметры предложения не зафиксированы окончательно.** Число формата `N = 7`, имя `local.ktav`, имена секций/полей (`backend_opts` vs `backendOpts`), форма fence `{"format_version": N}` и способ исключения fence из `.gitignore` должны быть окончательно выбраны в §2/§3; здесь это предложение, а не реализованное решение.
6. **Поведение старого движка на новом дереве выведено из исходников формата 6 в этом worktree**, а не из исполнения старого бинарника/копии. Утверждение «старый движок откажет по fence» опирается на `checkTreeFormat`/`applyMigration`/`profile export/restore` этого исходника; произвольные внешние версии движка не проверялись исполнением.
7. **Остаточная гонка старого процесса.** Уже запущенный старый процесс, прошедший проверку формата до переключения, может перезаписать `config.json` (старый `cmdConfig` проверяет формат до mutex). Требуются quiescence и проверка fence/старых ключей новым движком; абсолютная защита от произвольно параллельного старого процесса не обещается и не проверялась исполнением.
8. **Tracked fence меняет ignore-модель.** Сейчас `.agents/_meta/` игнорируется целиком (`.gitignore:14`, `ensureProjectGitignore`); чтобы fence попадал в чистый клон, потребуется перестройка правил ignore и, возможно, миграция пользовательских `.gitignore`/тестов. Это не реализовано и не проверялось исполнением; без tracked fence гарантии для чистого клона нет.
9. **Обычный `readConfig` следует symlink.** Защита от symlink есть выборочно (`move-preview-scan.safeConfig`, export/restore/move-apply); новый общий слой должен явно отклонять symlink/junction/non-file. Текущая защита не универсальна, и это не проверялось исполнением.
10. **Сохранение комментариев/оформления/чужого текста при точечной правке Ktav** не проверялось исполнением; это требование §2/§3. Здесь зафиксировано только, что переписывание должно отказывать при невозможности безопасной правки.
11. **Миграция и откат не реализованы и не тестировались.** Нет фикстур/тестов для Ktav, равенства старого/нового дерева, tracked fence в чистом клоне, конфликта двух источников, управляемой миграции/отката, зарезервированных имён `config.ktav`/`local.ktav`/`agent.ktav`. Конкурентная запись/порядок блокировок, сохранность приватного резерва при ignore и непубликация отката также не проверялись исполнением.
12. **Поведение backend-адаптеров не перепроверялось исполнением.** Значения `permissionModel`, `policyKeys`, `policyEnforced`, `envKeys` и параметры `timeout` взяты из кода; реальные CLI-прогоны, live-проверки, сеть и платные вызовы не проверялись исполнением.
13. **Установщик и `check:embedded`.** Выводы об установке/сохранении файлов и о двух embedded worker-строках сделаны чтением `installer/lib/*` и `dev/scripts/check-embedded-src.js`; фактическое поведение на реальной установке не проверялось исполнением.
14. **`dev/scripts/promote.js`/`artifacts.js`.** Их будущая адаптация к `config.ktav`/fence — следствие по коду; фактический promote/rollback и артефактная проверка в CI не проверялись исполнением.
15. **Примеры и пути.** Примеры используют только относительные пути `.agents/...`; машинно-специфичных абсолютных путей нет. Все ссылки на код даны в виде `` `путь:строка` ``; markdown-ссылки относительные и ведут на существующие файлы этого репозитория.

## 7. Реализация §4 (задача #81)

Раздел фиксирует реализацию §4: переносимые профили `agent.ktav`, адресные секции приватного local-слоя и миграцию профилей/локальных настроек. Исторические факты §1–§6 выше сохранены без изменений как базовая ревизия.

### 7.1 Контракт переносимого профиля `.agents/<address>/agent.ktav`

- Файл tracked; ровно ключи `schema_version`, `id`, `role`, `state`, `competencies`, `boundaries`; `schema_version` 1 (списки считаются пустыми) и 2 (оба списка обязательны). Описательные метаданные недоверенные; полей authority/private/passport нет. Значения проверяются строгим разбором Ktav + существующим валидатором профиля.
- Легаси `.agents/<address>/node.json` остаётся читаемым везде. Оба файла для одного адреса — отказ (победителя нет).
- Обновления сохраняют существующий вид файла. Новые профили на дереве формата 7 или на пустом/новом дереве создаются как `agent.ktav`, на легаси-деревьях 5/6 — как `node.json`. `profile export --apply` следует тому же правилу (формат 7 → `agent.ktav`; 5/6 → `node.json`).

### 7.2 Приватный local-слой `.agents/_meta/local.ktav` (ignored, 0600)

- Помимо tree-ключей появились адресные секции, ключ — адрес. Разрешённые поля из карты §1: `model`, `effort` (nullable), `limits.{depth_max,fanout_max,budget_usd}`, `policy.{agent_engine,agent_push,initiative}`, `local_activation.{backend,model,depth_max,fanout_max,budget_usd}`, `restored_from_profile`, `restored_portable_state`, `sessions.<name>.backend`, `sessions.<name>.backend_opts` (канонический snake; camel `backendOpts` принимается при чтении для совместимости; оба сразу — отказ; `timeout` — строка или конечное число; при policy-unenforced — только `ack`).
- Имена адресов, совпадающие с tree-ключами (`depth_max`, `fanout_max`, `budget_usd`, `hand_worker`, `cell_commits`, `prompt_retention`, `policy`), отклоняются; неизвестные поля/типы отклоняются; различаются «отсутствует» / `null` / `0`.

### 7.3 Чтение и запись

- `readMeta` накладывает адресную секцию на паспортное представление; при расхождении паспорта и секции — fail-closed. Легаси-деревья/отсутствие секции — прежнее паспортное поведение.
- `writeMeta` переносит локальные настройки в `local.ktav`, когда у адреса уже есть секция или паспорт — восстановленный профиль на дереве формата 7 Ktav (cell mutex, затем config mutex; local-first, fail-closed); перенесённые поля вырезаются из `passport.json` (зеркало профиля role/state/node_id/competencies/boundaries остаётся как производный совместимый кэш; runtime-поля sessions id/state/history остаются в паспорте).
- Обновлённые потребители: profile export/restore/update/configure, specialist search, move preview (id читается из любого вида; оба — `node_id_conflict`), identity в area handoff, identity/retirement в area return (оба вида профилей; конфликт — `conflicting`).

### 7.4 Миграция

- `migrate --check` read-only сообщает о необходимости/наличии миграции профилей. `migrate` (после достижения деревом формата 7, тот же config mutex + live-lock exit 7) переводит легаси `node.json` в `agent.ktav` (сохраняя `schema_version`, с проверкой round-trip) и вырезает перенесённые локальные настройки паспорта в адресные секции `local.ktav`, складывая приватные snapshot+record под игнорируемым `_meta/settings-migration/` (`original-profiles.json`, `profiles-record.json`); приватные пути git-защищены до записи; миграция возобновляема (`in_progress`), план проверяется хешами.
- `migrate --rollback` сначала откатывает миграцию профилей через явную возобновляемую фазу `rolling_back`, проверяет, что файлы соответствуют запланированному пост-миграционному состоянию, и отказывается поверх более новых изменений (record не трогается); восстанавливает точные исходные байты `node.json`/паспорта/`local.ktav` с правами 0644/0600/0600 (или удаляет созданные файлы), затем выполняет откат настроек, если есть его record.
- Завершённый record (`phase: complete`) не продлевается: заново появившиеся легаси `node.json` или возвращённые в паспорт локальные настройки дают fail-closed отказ вместо ложного «уже сделано» — сначала `migrate --rollback` или ручное разрешение, затем повторный `migrate`; чистое завершённое дерево по-прежнему сообщает «уже сделано» без записи.
