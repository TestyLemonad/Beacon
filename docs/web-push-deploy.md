# Web Push: Firebase → Rust → Cloudflare Tunnel

## Что изменилось

Статика остаётся без сборщика. `services/chat.js` после успешной записи обычного сообщения/опроса вызывает `services/push.js`, не задерживая отправку. Существующие настройки уведомлений включают FCM. `firebase-messaging-sw.js` обслуживает фоновые data-only сообщения; в foreground остаются RTDB-уведомления UI.

API получает **`{ "chatId": "…", "messageId": "…" }`**, а не произвольные title/body/recipientUids/url. Сам проверяет ID token, бан/удаление отправителя, участие в чате, авторство и возраст сообщения (до 5 минут); адресатов и текст читает из RTDB. Поэтому чужой ID token нельзя использовать для произвольной рассылки или фишинговых ссылок. Клик ведёт только на текущий origin и проверенный ID чата. Приватность превью, типы чатов, mute, блокировка отправителя проверяются сервером.

Токены: **`/fcmTokens/{uid}/{sha256(token)}`**, не `/users/{uid}`: существующее разрешение чтения `/users` наследуется и не может быть запрещено вложенным правилом. В отдельной ветке только владелец читает/пишет токены; сервисный аккаунт получает административный доступ через IAM. Токены, ключи и Authorization не логируются.

## 1. Firebase

1. Откройте Firebase Console → проект **testy-beacon** → Project settings → Cloud Messaging.
2. В Web configuration → Web Push certificates нажмите Generate key pair (или используйте существующую пару). Скопируйте **публичный Key pair / VAPID key** в `push-config.js`, поле `vapidKey`. Это публичный ключ, его можно публиковать. Приватный ключ сюда не вставлять.
3. Проверьте, что **Firebase Cloud Messaging API (HTTP v1)** включён. При необходимости включите его в Google Cloud APIs & Services этого проекта. Legacy server key не нужен.
4. Project settings → Service accounts → Firebase Admin SDK → Generate new private key. Скачайте JSON и переименуйте в `service-account.json`. Это секрет: только сервер, никогда Git, сайт или чат.
5. Для отдельного сервисного аккаунта нужны права FCM `cloudmessaging.messages.create` (роль Firebase Cloud Messaging API Admin) и административный доступ к RTDB (Firebase Realtime Database Admin). Не выдавайте Owner. OAuth scope сам по себе не предоставляет IAM-права. Аккаунт должен принадлежать `testy-beacon`.
6. В Realtime Database → Rules опубликуйте **весь обновлённый `RTDB-rules.json`**. Изменение файла в Git само не публикует правила. `structure-template.json` — пример, **не импортировать поверх живой базы**.
7. Фактическая база из фронтенда: `https://testy-beacon-default-rtdb.firebaseio.com`.
8. Другого основного `sw.js` в проекте нет. `services/push.js` регистрирует `/firebase-messaging-sw.js` с корневой областью видимости и передаёт именно эту регистрацию в `getToken({ serviceWorkerRegistration })`. Не регистрируйте второй worker на `/`. Воркер инициализирует Firebase `testy-beacon`, показывает data-only FCM с заголовком, текстом, `/icon.png` и `notification.data.url`. URL берётся из `data.url` либо строится из `chatId`; разрешён только маршрут `/?chat=…` того же origin. При клике он переходит в чат в существующей вкладке и фокусирует её, либо открывает новую. Проверка владельца `uid` сохранена, чтобы после выхода не показывать пуши прежнего аккаунта.
9. После изменения VAPID выполните `node tools/version.mjs` и выложите статику, включая новые JS-файлы и worker **в корень сайта**. `/firebase-messaging-sw.js` должен возвращать JS, не HTML/404/редирект. Worker обновляется браузером отдельно от версии модулей.

## 2. DNS в SpaceWeb: важное ограничение

**На обычном Free/Pro тарифе Cloudflare нельзя просто добавить независимую зону `api.beacon.testylemonad.ru` и делегировать её двумя выдуманными NS.** Отдельная дочерняя зона (Subdomain Setup) обычно требует Enterprise; доступность проверяется в вашем аккаунте Cloudflare.

### Рекомендуемый путь: вся DNS-зона в Cloudflare

1. Добавьте **`testylemonad.ru`** в Cloudflare. Сначала скопируйте существующие DNS-записи (особенно MX, SPF, DKIM, DMARC, GitHub Pages/Beacon и остальные поддомены).
2. Cloudflare выдаст **две конкретные NS-записи для вашей зоны**. В SpaceWeb в управлении доменом измените авторитетные NS всего `testylemonad.ru` на эти два значения. Здесь нельзя заранее назвать правильные имена. Это изменение серверов имён у регистратора, не добавление NS к имени `api.beacon`.
3. При включённом DNSSEC сначала согласуйте снятие старой DS-записи с регистратором, затем после активации зоны включите DNSSEC Cloudflare и опубликуйте новую DS. Иначе возможен SERVFAIL.
4. Хостинг сайта/почты остаётся прежним, меняется только DNS. Дождитесь статуса Active. Существующий Beacon не нужно переносить на другой веб-сервер.

### Если доступен Enterprise Subdomain Setup

Добавьте дочернюю зону **`api.beacon.testylemonad.ru`** в Cloudflare. В родительской зоне на SpaceWeb создайте **NS** с именем **`api.beacon`** (или полным FQDN, если панель требует), по одной записи на каждый NS, выданный Cloudflare. Уберите конфликтующие A/AAAA/CNAME на самом делегированном имени; изменения делать только после проверки плана миграции. Если делегирована вместо этого зона `beacon.testylemonad.ru`, NS-имя будет `beacon`, а записи существующего сайта необходимо перенести в дочернюю зону.

Если перенос всей зоны неприемлем и Enterprise нет, нужен другой домен в Cloudflare; поменяйте `apiBaseUrl` во фронтенде. Обычный CNAME на tunnel UUID без зоны/сертификата Cloudflare не заменяет эту настройку.

## 3. Cloudflare Tunnel: локальный конфиг и credentials JSON

Используется **locally managed tunnel**, уже созданный командой `cloudflared tunnel create beacon-api`. Создавать второй туннель или получать dashboard token не нужно; `CF_TUNNEL_TOKEN` больше не используется.

1. На Windows найдите файл `C:\Users\<user>\.cloudflared\<TUNNEL_ID>.json`. Сделайте копию с именем **`tunnel-credentials.json`**. Tunnel ID можно посмотреть через `cloudflared tunnel list` на машине, где выполнен login. JSON не редактируйте и не публикуйте.
2. Скопируйте `server-launcher/config.example.yml` в **`config.yml`**, замените `YOUR_TUNNEL_ID` на UUID существующего туннеля. `credentials-file: ./tunnel-credentials.json` указывает на переименованный файл; оба файла должны лежать в `/home/container`.
3. На машине с авторизацией Cloudflare выполните:
   ```sh
   cloudflared tunnel route dns YOUR_TUNNEL_ID api.beacon.testylemonad.ru
   ```
   Команда создаёт DNS-маршрут на `<TUNNEL_ID>.cfargotunnel.com` в доступной зоне Cloudflare. Уберите конфликтующий A/AAAA/CNAME только после проверки. Это **не заменяет делегирование зоны**, описанное выше. Для управления DNS на локальной машине может требоваться `cert.pem` от `cloudflared tunnel login`; на сервер его **не загружайте** — runtime использует только tunnel credentials JSON.
4. Маршрутизация задаётся локальным `config.yml`, не dashboard Published application routes:
   ```yaml
   tunnel: YOUR_TUNNEL_ID
   credentials-file: ./tunnel-credentials.json

   ingress:
     - hostname: api.beacon.testylemonad.ru
       service: http://127.0.0.1:28561
     - service: http_status:404
   ```
   Последнее правило обязательно: неизвестный hostname получает 404. TLS снаружи завершает Cloudflare; локальный origin использует HTTP.
5. Лаунчер запускает из `/home/container`:
   ```sh
   ./cloudflared tunnel --no-autoupdate --config ./config.yml run
   ```
   До запуска обоих процессов он проверяет открытие `config.yml` и `tunnel-credentials.json`, а при отсутствии/недоступности файла выводит его имя и инструкцию в консоль. Синтаксис YAML и соответствие UUID проверяет cloudflared; при необходимости выполните `./cloudflared tunnel --config ./config.yml ingress validate` перед Start.
6. Не закрывайте hostname интерактивным Cloudflare Access login и не ставьте JS challenge на `/api/notify`/OPTIONS: браузер использует Firebase Bearer.
7. Входящие порты не нужны. Разрешите исходящие DNS, HTTPS к Google/RTDB и UDP/TCP 7844 для cloudflared. Если QUIC заблокирован, задайте `TUNNEL_TRANSPORT_PROTOCOL=http2` в окружении или `.env`, проверьте TCP 7844 у провайдера.

## 4. Сборка в GitHub Actions

1. Сохраните изменения коммитом **в рабочую ветку** `arena/e094a4eb-beacon` и отправьте только её.
2. Push изменений backend/workflow запускает **Build Beacon API**. Для ручного Run workflow файл обычно должен сначала присутствовать в default branch; до принятия PR используйте push-триггер рабочей ветки.
3. CI запускает Rust unit tests, проверяет лаунчер, собирает `cross` для **x86_64-unknown-linux-musl**, проверяет отсутствие ELF-интерпретатора. Системного OpenSSL нет.
4. Actions → нужный успешный запуск → Artifacts → **beacon-api-linux-amd64**. Скачайте **один ZIP**, в его корне находятся **beacon-api** и **cloudflared**, а также `VERSIONS.txt` и `SHA256SUMS`. Извлеките оба бинарника; ZIP вместо них не загружайте.
5. Локальный Rust здесь отсутствует и не устанавливался, бинарник локально не компилировался. Пока нет Cargo.lock, workflow генерирует lockfiles в CI и сохраняет отдельным artifact `cargo-lockfiles`. Для воспроизводимых следующих сборок сохраните эти lockfiles в соответствующие каталоги репозитория; уже существующие lockfiles workflow сохраняет. Release-команда использует `--locked`.
6. Workflow автоматически получает последний официальный стабильный релиз `cloudflare/cloudflared`, скачивает **cloudflared-linux-amd64** из GitHub Releases, переименовывает в `cloudflared` и выдаёт `+x`. Если GitHub предоставляет digest ассета, CI проверяет SHA-256; при его отсутствии выводит предупреждение. Версия и URL записаны в `VERSIONS.txt`, контрольные суммы обоих файлов — в `SHA256SUMS`. Сохраните архив для отката: latest может измениться в следующем запуске. Бинарники не коммитятся в Git. Права исполнения в ZIP могут не сохраниться — лаунчер повторно устанавливает 755.

## 5. Что загрузить в `/home/container`

Загрузите **содержимое** `server-launcher/`, не сам каталог:

```
/home/container/
  Cargo.toml                 # именно от server-launcher, без зависимостей!
  src/main.rs                # микро-лаунчер из server-launcher
  .env                       # по server-launcher/.env.example, без tunnel token
  config.yml                 # по config.example.yml, с реальным Tunnel ID
  tunnel-credentials.json    # переименованный <TUNNEL_ID>.json с Windows
  service-account.json       # секрет Firebase
  beacon-api                 # из Actions, Linux amd64 musl
  cloudflared                # из того же артефакта Actions
```

`config.yml` и `tunnel-credentials.json` исключены из Git. Храните credentials только на доверенном сервере, не отправляйте в чат/PR. Удалите старый `CF_TUNNEL_TOKEN` из `.env` и окружения панели.

В `.env` оставьте HOST=127.0.0.1, PORT=28561. Проверьте ALLOWED_ORIGINS: реальный сайт **https://beacon.testylemonad.ru** уже добавлен (в исходном задании домен был пропущен и повторён другой). Допустимы origin без завершающего `/`. Удалите localhost из production, если не нужен.

Лаунчер читает простые строки `KEY=value`, полнострочные комментарии и внешние кавычки; без `export`, подстановок, inline-комментариев и многострочных значений. Ключ JSON предпочтительно хранить файлом. Альтернатива — однострочный `FIREBASE_SERVICE_ACCOUNT_JSON` в защищённом окружении панели. Права секретов рекомендуется `600` (через SFTP/панель); исполняемые файлы получают `755` автоматически.

Нажмите **Start**, команда остаётся `cargo run --release`. Компилируется только микро-лаунчер на std, не `/backend`. Образы сервера должны содержать Rust/Cargo и системный linker для этого маленького проекта. Оба процесса наследуют stdout/stderr. При выходе любого дочернего процесса лаунчер завершает второй и выходит с ошибкой; настройте restart policy панели. Stop должен останавливать **весь контейнер/process group**, не только процесс cargo (std-лаунчер не реализует Unix signal forwarding).

## 6. Проверка по шагам (на временных аккаунтах/чатах)

1. В консоли хостинга проверьте `Beacon API listening on 127.0.0.1:28561` и подключение cloudflared.
2. На сервере: `curl -i http://127.0.0.1:28561/health`. Снаружи: `curl -i https://api.beacon.testylemonad.ru/health`. Ожидается 200 и `{"status":"ok"}`. Health проверяет HTTP/туннель, **не** валидность OAuth/IAM.
3. Проверьте CORS:
   ```sh
   curl -i -X OPTIONS https://api.beacon.testylemonad.ru/api/notify \
     -H 'Origin: https://beacon.testylemonad.ru' \
     -H 'Access-Control-Request-Method: POST' \
     -H 'Access-Control-Request-Headers: authorization,content-type'
   ```
   Ожидается allow-origin с точным origin. Неизвестный origin не должен получить разрешающий заголовок (CORS не заменяет Auth).
4. POST `{ "chatId": "test", "messageId": "test" }` без Authorization должен дать 401. Поддельный, просроченный JWT, другой aud/iss — тоже 401; корректный JWT, но чужое сообщение/чат — 403. Не копируйте реальные ID tokens в отчёты.
5. Два тестовых аккаунта A/B в двух профилях браузера. B → Настройки → Уведомления → Включить/Разрешить. В DevTools проверьте активный worker и отсутствие ошибок Firebase. В RTDB у B появляется `/fcmTokens/B/<hash>`.
6. Через Rules Playground / Emulator проверьте: B читает/пишет свои токены; A не может читать/писать B; неавторизованный пользователь тоже. Чтение всего `/fcmTokens` запрещено. Старое публичное `/users` не содержит токенов. JSON-парсинг файла сам по себе не проверяет семантику правил.
7. B открывает и фокусирует тестовый чат, A отправляет сообщение: push на это устройство не показывается. B сворачивает/закрывает вкладку, A отправляет другое сообщение: приходит push; клик открывает тот же чат. Если вкладка была аварийно закрыта сразу после heartbeat, дождитесь 90 секунд. На iOS Web Push требует поддерживаемую версию и установленный Home Screen web app; обычной вкладки недостаточно. Поддержка iOS/PWA отдельно не добавлялась.
8. Проверьте выключение общего переключателя, private/group/channel, mute, preview off (только «Новое сообщение»), sound off, блокировку отправителя. При штатном выходе токен этого браузера удаляется; worker перестаёт показывать сообщения прежнего аккаунта. Проверьте смену аккаунта и несколько вкладок.
9. В Network A найдите `/api/notify`: успешный ответ `{sent,failed}`. HTTP 200 с `failed > 0` — частичная ошибка, не успех всех получателей. Повтор одного messageId → duplicate. Удаление UNREGISTERED проверяйте только с настоящим отозванным токеном тестового устройства (произвольная строка обычно даёт INVALID_ARGUMENT и **не** удаляется).
10. Измерьте память **после прогрева TLS/JWKS/OAuth и серии уведомлений**, например `ps -o pid,rss,comm -C beacon-api -C cloudflared`, а также память контейнера через панель/cgroup. RSS <25 МБ у API — целевой ориентир, **не подтверждённый замером результат**; общий лимит 400 МБ включает cloudflared, cargo/лаунчер и остальные процессы.
11. После теста удалите только созданные тестовые чаты, сообщения, профили/токены и связанные индексы. Живые данные не трогать.

## Ограничения первой версии

- Best-effort уведомления от браузера после записи, не транзакционная очередь. Закрытие вкладки отправителя/сбой сети может потерять push, но не сообщение. Нет гарантии доставки при полностью остановленном браузере/ограничениях ОС.
- Для защиты маленького сервера: 2 параллельных запроса, 1 запрос/2 секунды на отправителя, до 100 получателей, первые 20 токенов пользователя, до 1 MiB на RTDB-ответ, JSON входа до 4 KiB. Бурст может получить 429; клиент не делает автоматического replay. Для массовых каналов/гарантированной доставки нужна отдельная очередь.
- Dedup ограничен 4096 сообщениями/6 минутами и памятью одного процесса; перезапуск сбрасывает его. Частично выполненный запрос не переотправляется автоматически. Комментарии не подключены, новые сообщения/опросы/пересылки — подключены.
- Firebase проверяется криптографически, но отзыв уже выданного ID token отдельно через Auth API не проверяется; срок токена и локальные бан/удаление проверяются.
- JWKS кешируется по Cache-Control (30–3600 сек); неизвестный kid отклоняется до следующего обновления, чтобы не позволять атакующим форсировать загрузку ключей.
- Фокус хранится на FCM-токен устройства, а не на вкладку: несколько вкладок могут перезаписывать heartbeat. Максимальный срок устаревания — 90 секунд. Для строгой мультивкладочной координации потребуется отдельная модель сессий.
- TTL FCM 5 минут. Настройки проверяются при отправке: уже поставленный в FCM push не отзывается последующим mute.
- Медиа/S3 не менялись. OAuth/JWKS/FCM с настоящими ключами, Cloudflare DNS/Tunnel, публикация Rules и RSS требуют ручной проверки на вашей инфраструктуре.

## Локальные проверки без Rust-сборки

```sh
node tools/test-push.mjs
node tools/version.mjs --check
node --input-type=module --check < services/push.js
```

Rust unit tests исполняются в CI, не на контейнерном хостинге. Ни сервисный аккаунт, ни credentials туннеля не нужны для unit tests.
