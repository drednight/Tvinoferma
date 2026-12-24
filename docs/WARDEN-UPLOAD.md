# Warden: добровольная отправка записей автору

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

Публичный ключ владельца создаётся в скрытом Warden Твинофермы
(`warden_encryption_setup`) и хранится в OS vault. Публичный ключ имеет формат
`age1...` и передаётся в публичный PW Warden. Приватный ключ никогда не покидает
хранилище ОС.

PW Warden шифрует каждый файл отдельно через `age` перед загрузкой. Приватный
ключ нужен только в скрытом Warden Твинофермы для расшифровки входящих.

## Согласие пользователя

В настройках PW Warden:

- переключатель «Отправлять новые записи автору автоматически» — по умолчанию
  выключен;
- текст: что отправляется, что в записи могут быть ники/чат/IP, что ключи
  позволяют расшифровать трафик;
- ссылка на политику и контакт автора;
- кнопка «Отправить последнюю запись» для ручного режима;
- статус последней отправки и история.

## Этапы реализации

1. Контракт и ключевая пара владельца — сделано (`docs/WARDEN-UPLOAD.md`,
   `warden_encryption_status/setup`).
2. Бэкенд — сделано в `server/warden-upload/`: Node.js без зависимостей,
   S3-совместимое хранилище (Yandex Object Storage / Selectel / MinIO / R2)
   или локальная папка для разработки, `init/complete/delete-request/admin`.
3. PW Warden: ручная отправка (`manifest` + `.age` + presigned PUT).
4. Твиноферма: «Входящие» — список, скачивание, расшифровка, импорт, удаление.
5. PW Warden: автоматическая отправка по настройке.
6. Антиспам, капча, lifecycle, публичный запуск.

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
