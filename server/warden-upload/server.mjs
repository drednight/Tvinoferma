// server/warden-upload/server.mjs
// Минимальный приёмник добровольных записей PW Warden.
// Без внешних зависимостей Node.js 20+; хранилище — S3-совместимое или папка.
// Запуск: node server.mjs; тесты: node --test server.test.mjs.

import crypto from 'node:crypto';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createStorage } from './storage.mjs';

const ALLOWED_FILES = new Set(['recording.pcap.age', 'keys.txt.age', 'description.txt.age', 'session_start.txt.age']);
const REQUIRED_FILES = ['recording.pcap.age', 'keys.txt.age'];
const MAX_MANIFEST_BYTES = 64 * 1024;
const MAX_JSON_BYTES = 64 * 1024;
const SHA256_RE = /^[0-9a-f]{64}$/;
const INSTALL_RE = /^[A-Za-z0-9_-]{8,64}$/;
const UUID_RE = /^[a-f0-9-]{36}$/;

const sha256hex = data => crypto.createHash('sha256').update(data).digest('hex');

function jsonReply(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': body.length,
    'cache-control': 'no-store'
  });
  res.end(body);
}

function errorReply(res, status, code, message = code) {
  jsonReply(res, status, { error: { code, message } });
}

async function readJson(req, limit = MAX_JSON_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw Object.assign(new Error('payload_too_large'), { status: 413, code: 'payload_too_large' });
    chunks.push(chunk);
  }
  if (!chunks.length) throw Object.assign(new Error('bad_json'), { status: 400, code: 'bad_json' });
  try {
    const value = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('bad_json');
    return value;
  } catch {
    throw Object.assign(new Error('bad_json'), { status: 400, code: 'bad_json' });
  }
}

function tokenMatches(expected, actual) {
  if (!expected || typeof actual !== 'string') return false;
  const a = Buffer.from(expected);
  const b = Buffer.from(actual);
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}

function safeFilename(name) {
  return typeof name === 'string' && ALLOWED_FILES.has(name);
}

function validateInit(body, config) {
  const installId = String(body.installId || '');
  if (!INSTALL_RE.test(installId))
    throw Object.assign(new Error('bad_install_id'), { status: 400, code: 'bad_install_id' });
  const appVersion = String(body.appVersion || '').slice(0, 64);
  const gameVersion = String(body.gameVersion || '').slice(0, 64);
  if (!Array.isArray(body.files) || body.files.length < 1 || body.files.length > ALLOWED_FILES.size) {
    throw Object.assign(new Error('bad_files'), { status: 400, code: 'bad_files' });
  }
  const names = new Set();
  const files = [];
  let total = 0;
  for (const item of body.files) {
    const name = String(item?.name || '');
    if (!safeFilename(name) || names.has(name)) {
      throw Object.assign(new Error('bad_files'), { status: 400, code: 'bad_files' });
    }
    names.add(name);
    const size = Number(item?.size);
    if (!Number.isSafeInteger(size) || size <= 0) {
      throw Object.assign(new Error('bad_files'), { status: 400, code: 'bad_files' });
    }
    if (!SHA256_RE.test(String(item.sha256 || '').toLowerCase())) {
      throw Object.assign(new Error('bad_sha256'), { status: 400, code: 'bad_sha256' });
    }
    total += size;
    files.push({ name, size, sha256: String(item.sha256).toLowerCase() });
  }
  for (const required of REQUIRED_FILES) {
    if (!names.has(required)) throw Object.assign(new Error('missing_files'), { status: 400, code: 'missing_files' });
  }
  if (total > config.maxUploadBytes) {
    throw Object.assign(new Error('upload_too_large'), { status: 413, code: 'upload_too_large' });
  }
  return { installId, appVersion, gameVersion, files };
}

function hitLimit(map, key, max, windowMs) {
  const now = Date.now();
  const list = (map.get(key) || []).filter(t => now - t < windowMs);
  if (list.length >= max) {
    map.set(key, list);
    return false;
  }
  list.push(now);
  map.set(key, list);
  if (map.size > 10000) {
    for (const [k, v] of map) if (!v.some(t => now - t < windowMs)) map.delete(k);
  }
  return true;
}

function clientIp(req) {
  const forwarded = String(req.headers['x-forwarded-for'] || '')
    .split(',')[0]
    .trim();
  return forwarded || req.socket?.remoteAddress || 'unknown';
}

function baseUrl(req, config) {
  if (config.publicBaseUrl) return config.publicBaseUrl.replace(/\/$/, '');
  const proto =
    String(req.headers['x-forwarded-proto'] || 'http')
      .split(',')[0]
      .trim() || 'http';
  const host = req.headers.host || `127.0.0.1:${config.port}`;
  return `${proto}://${host}`;
}

async function verifyCaptchaIfNeeded(body, req, config) {
  if (!config.turnstileSecret) return;
  if (!body.captchaToken) {
    throw Object.assign(new Error('captcha_required'), { status: 403, code: 'captcha_required' });
  }
  const form = new URLSearchParams({
    secret: config.turnstileSecret,
    response: String(body.captchaToken),
    remoteip: clientIp(req)
  });
  const response = await fetch('https://challenges.cloudflare.com/turnstile/v0/siteverify', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: form
  });
  const result = await response.json().catch(() => ({}));
  if (!result.success) throw Object.assign(new Error('captcha_invalid'), { status: 403, code: 'captcha_invalid' });
}

async function notifyOwner(meta, config) {
  const text = `Новая запись Warden: ${meta.recording?.name || meta.uploadId} · ${meta.files?.length || 0} файлов · ${meta.installId}`;
  try {
    if (typeof config.notify === 'function') {
      await config.notify(meta);
      return;
    }
    if (config.telegramToken && config.telegramChatId) {
      await fetch(`https://api.telegram.org/bot${config.telegramToken}/sendMessage`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ chat_id: config.telegramChatId, text })
      });
      return;
    }
    if (config.webhookUrl) {
      await fetch(config.webhookUrl, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ type: 'warden_upload_complete', text, meta })
      });
    }
  } catch {
    /* уведомление не должно ломать приём файла */
  }
}

async function verifyManifest(meta, storage) {
  const manifestKey = meta.manifestKey;
  const head = await storage.head(manifestKey);
  if (!head)
    throw Object.assign(new Error('manifest_missing_object'), { status: 422, code: 'manifest_missing_object' });
  if (head.size <= 0 || head.size > MAX_MANIFEST_BYTES) {
    throw Object.assign(new Error('manifest_too_large'), { status: 422, code: 'manifest_too_large' });
  }
  const text = await storage.getText(manifestKey);
  if (text == null)
    throw Object.assign(new Error('manifest_missing_object'), { status: 422, code: 'manifest_missing_object' });
  let manifest;
  try {
    manifest = JSON.parse(text);
  } catch {
    throw Object.assign(new Error('invalid_manifest'), { status: 422, code: 'invalid_manifest' });
  }
  if (!manifest || typeof manifest !== 'object' || manifest.uploadId !== meta.uploadId) {
    throw Object.assign(new Error('invalid_manifest'), { status: 422, code: 'invalid_manifest' });
  }
  if (!Array.isArray(manifest.files)) {
    throw Object.assign(new Error('invalid_manifest'), { status: 422, code: 'invalid_manifest' });
  }
  for (const file of meta.files) {
    const listed = manifest.files.find(item => item?.name === file.name);
    if (!listed || Number(listed.size) !== file.size || String(listed.sha256 || '').toLowerCase() !== file.sha256) {
      throw Object.assign(new Error('manifest_mismatch'), { status: 422, code: 'manifest_mismatch' });
    }
  }
  return { key: manifestKey, size: head.size, sha256: sha256hex(Buffer.from(text, 'utf8')) };
}

export async function createApp(options = {}) {
  const env = options.env || process.env;
  const storage = options.storage || createStorage(env);
  await storage.init();
  const config = {
    port: Number(env.PORT || 8790),
    publicBaseUrl: env.PUBLIC_BASE_URL || '',
    adminToken: options.adminToken ?? env.ADMIN_TOKEN ?? '',
    maxUploadBytes: Number(env.MAX_UPLOAD_BYTES || 300 * 1024 * 1024),
    maxInstallPerDay: Number(env.MAX_INSTALL_PER_DAY || 5),
    maxIpPerHour: Number(env.MAX_IP_PER_HOUR || 10),
    uploadTtlSec: Number(env.UPLOAD_TTL_SEC || 900),
    downloadTtlSec: Number(env.DOWNLOAD_TTL_SEC || 300),
    verifySha256: String(env.VERIFY_SHA256 || '') === '1' || options.verifySha256 === true,
    turnstileSecret: env.TURNSTILE_SECRET_KEY || '',
    telegramToken: env.TELEGRAM_BOT_TOKEN || '',
    telegramChatId: env.TELEGRAM_CHAT_ID || '',
    webhookUrl: env.NOTIFY_WEBHOOK_URL || '',
    // Публичный ключ владельца (age1...) для шифрования записей на клиенте.
    ownerPublicKey: String(env.OWNER_PUBLIC_KEY || '').trim(),
    notify: options.notify
  };
  const installHits = new Map();
  const ipHits = new Map();

  async function handle(req, res) {
    const url = new URL(req.url, 'http://local');
    const pathname = url.pathname;
    const method = req.method || 'GET';

    if (method === 'GET' && pathname === '/health') return jsonReply(res, 200, { ok: true, storage: storage.kind });
    if (method === 'GET' && pathname === '/api/v1/public/config') {
      return jsonReply(res, 200, { encryptionPublicKey: config.ownerPublicKey });
    }

    // Локальная отдача файлов для FsStorage (в S3 отдаёт само хранилище).
    if (storage.kind === 'fs' && (method === 'PUT' || method === 'GET') && pathname.startsWith('/api/v1/dev-')) {
      const isPut = pathname.startsWith('/api/v1/dev-put/');
      const key = decodeURIComponent(pathname.slice(isPut ? '/api/v1/dev-put/'.length : '/api/v1/dev-get/'.length));
      if (
        !storage.verifyDevUrl(isPut ? 'put' : 'get', key, url.searchParams.get('expires'), url.searchParams.get('sig'))
      ) {
        return errorReply(res, 403, 'bad_signature');
      }
      if (isPut) {
        if (Number(req.headers['content-length'] || 0) > config.maxUploadBytes) {
          return errorReply(res, 413, 'upload_too_large');
        }
        try {
          const wrote = await storage.putStream(key, req, config.maxUploadBytes);
          return jsonReply(res, 200, { ok: true, size: wrote });
        } catch (error) {
          return errorReply(
            res,
            error.message === 'too_large' ? 413 : 500,
            error.message === 'too_large' ? 'upload_too_large' : 'upload_failed'
          );
        }
      }
      try {
        const head = await storage.head(key);
        if (!head) return errorReply(res, 404, 'not_found');
        res.writeHead(200, {
          'content-type': 'application/octet-stream',
          'content-length': head.size,
          'cache-control': 'no-store'
        });
        storage.readStream(key).pipe(res);
        return;
      } catch {
        return errorReply(res, 404, 'not_found');
      }
    }

    try {
      if (method === 'POST' && pathname === '/api/v1/public/recordings/init') {
        const body = await readJson(req);
        const data = validateInit(body, config);
        const ip = clientIp(req);
        if (!hitLimit(installHits, data.installId, config.maxInstallPerDay, 24 * 60 * 60 * 1000)) {
          return errorReply(
            res,
            429,
            'rate_limited_install',
            'Слишком много загрузок с этого установленного приложения'
          );
        }
        if (!hitLimit(ipHits, ip, config.maxIpPerHour, 60 * 60 * 1000)) {
          return errorReply(res, 429, 'rate_limited_ip', 'Слишком много загрузок с этого адреса');
        }
        await verifyCaptchaIfNeeded(body, req, config);
        const uploadId = crypto.randomUUID();
        const now = new Date();
        const yyyy = String(now.getUTCFullYear());
        const mm = String(now.getUTCMonth() + 1).padStart(2, '0');
        const dd = String(now.getUTCDate()).padStart(2, '0');
        const prefix = `recordings/${yyyy}/${mm}/${dd}/${uploadId}`;
        const base = baseUrl(req, config);
        const files = [];
        const uploads = [];
        for (const file of data.files) {
          const key = `${prefix}/${file.name}`;
          const signed = await storage.presignPut(key, config.uploadTtlSec, base);
          files.push({ ...file, key });
          uploads.push({
            name: file.name,
            url: signed.url,
            method: 'PUT',
            headers: { ...signed.headers, 'Content-Type': 'application/octet-stream' }
          });
        }
        const manifestKey = `${prefix}/manifest.json`;
        const manifestSigned = await storage.presignPut(manifestKey, config.uploadTtlSec, base);
        uploads.unshift({
          name: 'manifest.json',
          url: manifestSigned.url,
          method: 'PUT',
          headers: { ...manifestSigned.headers, 'Content-Type': 'application/json' }
        });
        const meta = {
          schema: 1,
          uploadId,
          status: 'uploading',
          installId: data.installId,
          appVersion: data.appVersion,
          gameVersion: data.gameVersion,
          createdAt: now.toISOString(),
          ipHash: sha256hex(ip).slice(0, 16),
          manifestKey,
          files
        };
        await storage.putJson(`_meta/${uploadId}.json`, meta);
        return jsonReply(res, 200, {
          uploadId,
          expiresIn: config.uploadTtlSec,
          uploads
        });
      }

      if (method === 'POST' && pathname === '/api/v1/public/recordings/complete') {
        const body = await readJson(req);
        const uploadId = String(body.uploadId || '');
        if (!UUID_RE.test(uploadId)) return errorReply(res, 400, 'bad_upload_id');
        const metaKey = `_meta/${uploadId}.json`;
        const meta = await storage.getJson(metaKey);
        if (!meta) return errorReply(res, 404, 'upload_not_found');
        if (meta.status === 'stored' || meta.status === 'imported') {
          return jsonReply(res, 200, { uploadId, status: meta.status });
        }
        if (meta.status !== 'uploading') return errorReply(res, 409, 'upload_not_ready');
        for (const file of meta.files) {
          const head = await storage.head(file.key);
          if (!head || head.size !== file.size) {
            return errorReply(res, 422, 'upload_incomplete', `Файл ${file.name} не загружен или неверного размера`);
          }
        }
        const manifestInfo = await verifyManifest(meta, storage);
        if (config.verifySha256) {
          for (const file of meta.files) {
            const data = await storage.getBuffer(file.key);
            if (!data || sha256hex(data) !== file.sha256) {
              return errorReply(res, 422, 'sha256_mismatch', `SHA-256 не совпал: ${file.name}`);
            }
          }
        }
        meta.manifest = { name: 'manifest.json', ...manifestInfo };
        meta.status = 'stored';
        meta.storedAt = new Date().toISOString();
        await storage.putJson(metaKey, meta);
        await notifyOwner(meta, config);
        return jsonReply(res, 200, { uploadId, status: 'stored' });
      }

      if (method === 'POST' && pathname === '/api/v1/public/recordings/delete-request') {
        const body = await readJson(req);
        const uploadId = String(body.uploadId || '');
        const installId = String(body.installId || '');
        if (!UUID_RE.test(uploadId) || !INSTALL_RE.test(installId)) return errorReply(res, 400, 'bad_request');
        const metaKey = `_meta/${uploadId}.json`;
        const meta = await storage.getJson(metaKey);
        if (!meta) return errorReply(res, 404, 'upload_not_found');
        if (meta.installId !== installId) return errorReply(res, 403, 'forbidden');
        if (meta.status === 'imported') return errorReply(res, 409, 'already_imported');
        await storage.deleteMany([...meta.files.map(f => f.key), meta.manifestKey, metaKey]);
        return jsonReply(res, 200, { ok: true });
      }

      if (pathname.startsWith('/api/v1/admin/')) {
        if (!config.adminToken) return errorReply(res, 503, 'admin_disabled');
        const auth = String(req.headers.authorization || '');
        const actual = auth.startsWith('Bearer ') ? auth.slice(7) : String(req.headers['x-admin-token'] || '');
        if (!tokenMatches(config.adminToken, actual)) return errorReply(res, 401, 'unauthorized');

        if (method === 'GET' && pathname === '/api/v1/admin/recordings') {
          const keys = await storage.listKeys('_meta/');
          const recordings = [];
          for (const key of keys) {
            const meta = await storage.getJson(key);
            if (meta && meta.uploadId) recordings.push(meta);
          }
          recordings.sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)));
          return jsonReply(res, 200, { recordings });
        }

        const match = pathname.match(/^\/api\/v1\/admin\/recordings\/([a-f0-9-]{36})(?:\/(download|imported))?$/);
        if (match) {
          const [, uploadId, action] = match;
          const metaKey = `_meta/${uploadId}.json`;
          const meta = await storage.getJson(metaKey);
          if (!meta) return errorReply(res, 404, 'upload_not_found');
          if (method === 'GET' && action === 'download') {
            const base = baseUrl(req, config);
            const files = [];
            const allFiles = [...(meta.manifest ? [meta.manifest] : []), ...meta.files];
            for (const file of allFiles) {
              const key = file.key || meta.manifestKey;
              const signed = await storage.presignGet(key, config.downloadTtlSec, base);
              files.push({
                name: file.name,
                size: file.size,
                sha256: file.sha256,
                url: signed.url,
                method: 'GET'
              });
            }
            return jsonReply(res, 200, { uploadId, expiresIn: config.downloadTtlSec, files });
          }
          if (method === 'POST' && action === 'imported') {
            meta.status = 'imported';
            meta.importedAt = new Date().toISOString();
            await storage.putJson(metaKey, meta);
            return jsonReply(res, 200, { ok: true, status: 'imported' });
          }
          if (method === 'DELETE' && !action) {
            await storage.deleteMany([...meta.files.map(f => f.key), meta.manifestKey, metaKey]);
            return jsonReply(res, 200, { ok: true });
          }
        }
      }

      return errorReply(res, 404, 'not_found');
    } catch (error) {
      if (error?.status && error?.code) return errorReply(res, error.status, error.code, error.message);
      console.error('[warden-upload]', error?.message || error);
      return errorReply(res, 500, 'internal_error');
    }
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch(error => {
      console.error('[warden-upload]', error?.message || error);
      if (!res.headersSent) errorReply(res, 500, 'internal_error');
      else res.destroy();
    });
  });
  return { server, storage, config, handle };
}

const isEntry = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntry) {
  const app = await createApp();
  app.server.listen(app.config.port, '0.0.0.0', () => {
    console.log(`Warden upload server listening on :${app.config.port} (${app.storage.kind})`);
  });
}
