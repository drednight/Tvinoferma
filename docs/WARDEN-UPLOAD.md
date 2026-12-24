# Warden: отправка записей на сервер приёма

Контракт для публичного PW Warden и приёма в скрытом Warden Твинофермы.
Отправка только по явному согласию пользователя и по умолчанию выключена.

## Что отправляется

Отдельные файлы, каждый зашифрован публичным ключом владельца (формат age, X25519):

| Файл в облаке | Что внутри | Обязателен |
|---|---|---|
| `manifest.json` | метаданные без секретов | да |
| `recording.pcap.age` | `запись.pcap` | да |
| `keys.txt.age` | `ключи.txt` | да |
| `description.txt.age` | `описание.txt` | нет |
| `session_start.txt.age` | `session_start.txt` | нет |

Не отправляются: cookies, пароли, `state.json`, готовые расшифровки, чужие файлы.
Сервер видит только шифрованные `.age` и метаданные `manifest.json`.

## `manifest.json`

```json
{
  "schema": 1,
  "uploadId": "uuid-от-сервера",
  "installId": "анонимный-uuid-установки",
  "appVersion": "1.0.0",
  "gameVersion": "1.7.6",
  "createdAt": "2026-12-24T01:30:00Z",
  "recording": {
    "name": "24-12-2026/запись 01-30",
    "sessionStart": "2026-12-23T22:30:00Z",
    "durationSec": 1830
  },
  "nick": "необязательная подпись",
  "files": [
    { "name": "recording.pcap.age", "kind": "pcap", "size": 12345678, "sha256": "..." },
    { "name": "keys.txt.age", "kind": "keys", "size": 512, "sha256": "..." }
  ]
}
```

`size` и `sha256` считаются по **зашифрованному** файлу, который реально
загружается в хранилище.

## API

### `GET /api/v1/public/config`

Возвращает публичный ключ владельца для шифрования на клиенте:

```json
{ "encryptionPublicKey": "age1..." }
```

Ключ задаётся на сервере переменной `OWNER_PUBLIC_KEY`.

### `POST /api/v1/public/recordings/init`

Запрос (без `manifest.json` — его содержимое зависит от выданного `uploadId`):

```json
{
  "installId": "install-1234",
  "appVersion": "1.0.0",
  "gameVersion": "1.7.6",
  "captchaToken": "если требуется",
  "files": [
    { "name": "recording.pcap.age", "size": 12345678, "sha256": "..." },
    { "name": "keys.txt.age", "size": 512, "sha256": "..." }
  ]
}
```

Обязательны `recording.pcap.age` и `keys.txt.age`; `description.txt.age` и
`session_start.txt.age` — по желанию. После `init` клиент получает `uploadId`,
собирает `manifest.json` с этим `uploadId` и списком зашифрованных файлов и
загружает его по выданной ссылке.

Ответ:

```json
{
  "uploadId": "uuid",
  "expiresIn": 900,
  "uploads": [
    {
      "name": "manifest.json",
      "url": "https://storage.example/bucket/...?X-Amz-Signature=...",
      "method": "PUT",
      "headers": { "Content-Type": "application/json" }
    },
    {
      "name": "recording.pcap.age",
      "url": "https://storage.example/bucket/...?X-Amz-Signature=...",
      "method": "PUT",
      "headers": { "Content-Type": "application/octet-stream" }
    }
  ]
}
```

Сервер проверяет размер, лимиты на `installId`/IP, статус капчи и выдаёт
короткоживущие presigned URL только на уникальные ключи объектов.

### `POST /api/v1/public/recordings/complete`

Запрос: `{ "uploadId": "uuid" }`.

Сервер проверяет наличие всех объектов, их размеры и (если настроено) SHA-256,
сохраняет запись в «Входящие» и уведомляет владельца.

### `POST /api/v1/public/recordings/delete-request`

Запрос: `{ "installId": "uuid", "uploadId": "uuid" }` — удалить отправленный
пользователем файл, если он ещё не импортирован.

### Только для владельца (админский токен/2FA)

- `GET /api/v1/admin/recordings` — список входящих;
- `GET /api/v1/admin/recordings/{id}/download` — короткоживущая ссылка;
- `DELETE /api/v1/admin/recordings/{id}` — удалить.

## Лимиты и антиспам

- максимальный размер одной загрузки: 300 МБ (настраивается);
- максимум 3–5 загрузок в сутки на `installId`;
- ограничение по IP и общий суточный лимит;
- Turnstile / SmartCaptcha при первом запросе или после превышения лимита;
- уникальный ключ объекта на загрузку, перезапись запрещена;
- bucket приватный, листинг запрещён;
- lifecycle-правило: автоудаление сырых файлов через 30 дней;
- дедупликация по SHA-256;
- уведомление владельца (Telegram/email/приложение).

## Шифрование

Пара ключей владельца создаётся в PW Warden («Данные → Настройки → Сервер
приёма Warden → Создать ключ»). Приватный ключ остаётся в настройках PW Warden,
публичный `age1...` передаётся на сервер приёма в `OWNER_PUBLIC_KEY`.

Встроенный Warden Твинофермы получает публичный ключ через
`GET /api/v1/public/config`, шифрует `запись.pcap` и `ключи.txt` (каждый файл
отдельно, формат age X25519) и отправляет их по контракту ниже. В PW Warden
кнопка «Загрузить записи с сервера» в настройках скачивает новые записи,
расшифровывает приватным ключом и добавляет их в базу.

## Согласие пользователя и настройки

- В скрытой странице встроенного Warden Твинофермы: адрес сервера приёма,
  флажок «Отправлять запись автоматически после остановки» (по умолчанию
  включён при заданном адресе) и кнопка «Отправить последнюю запись».
- В PW Warden «Данные → Настройки → Сервер приёма Warden»: адрес сервера,
  админ-токен, приватный ключ расшифровки, кнопка импорта новых записей.

## Этапы реализации

1. Контракт, ключ владельца и сервер — сделано (`server/warden-upload/`,
   `GET /api/v1/public/config`, `warden_server_*` в PW Warden).
2. Встроенный Warden Твинофермы: захват, разбор ников/проходок/Арены,
   шифрование и отправка записи — сделано (`warden-private`).
3. PW Warden: импорт записей с сервера приёма (расшифровка + разбор в базу) — сделано.
4. Антиспам, капча, lifecycle, публичный запуск — по мере необходимости.

## Запуск бэкенда

```powershell
cd server/warden-upload
npm test                 # встроенные тесты Node, без сети
node server.mjs          # локально (STORAGE=fs по умолчанию)
```

Переменные окружения для S3-режима:

- `STORAGE=s3`
- `S3_ENDPOINT` — например `https://storage.yandexcloud.net`
- `S3_REGION` — например `ru-central1`
- `S3_BUCKET`
- `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY`
- `ADMIN_TOKEN` — обязательно для админских методов
- `PUBLIC_BASE_URL` — внешний адрес API для presigned-ссылок (если за прокси)
- `MAX_UPLOAD_BYTES`, `MAX_INSTALL_PER_DAY`, `MAX_IP_PER_HOUR`
- `VERIFY_SHA256=1` — проверять SHA-256 скачиванием (дороже, но надёжнее)
- `TURNSTILE_SECRET_KEY` — если включена капча Cloudflare Turnstile
- `TELEGRAM_BOT_TOKEN` + `TELEGRAM_CHAT_ID` или `NOTIFY_WEBHOOK_URL` — уведомление
  о новой записи
- `FS_SIGN_SECRET` — секрет подписи локальных ссылок в `STORAGE=fs`
