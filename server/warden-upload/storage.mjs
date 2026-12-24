// server/warden-upload/storage.mjs
// Два драйвера хранилища для приёма записей Warden:
// - FsStorage  — локальная папка (разработка, тесты, простой VPS);
// - S3Storage  — S3-совместимое хранилище (Yandex Object Storage, Selectel,
//                MinIO, Cloudflare R2) с presigned PUT/GET и SigV4.
// Зависимостей нет: только стандартная библиотека Node.js и fetch.

import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

const sha256hex = data => crypto.createHash('sha256').update(data).digest('hex');

function hmac(key, value) {
  return crypto.createHmac('sha256', key).update(value).digest();
}

function encodeKey(key) {
  return String(key)
    .split('/')
    .map(segment => encodeURIComponent(segment))
    .join('/');
}

function safeKey(key) {
  const value = String(key || '');
  if (
    !value ||
    value.startsWith('/') ||
    value.startsWith('\\') ||
    value.includes('\0') ||
    value.split(/[\\/]/).some(part => !part || part === '.' || part === '..')
  ) {
    throw new Error('invalid_storage_key');
  }
  return value.replaceAll('\\', '/');
}

function safeJoin(root, key) {
  const clean = safeKey(key);
  const full = path.resolve(root, ...clean.split('/'));
  const base = path.resolve(root);
  if (full !== base && !full.startsWith(base + path.sep)) throw new Error('invalid_storage_key');
  return full;
}

export class FsStorage {
  constructor({ dir, publicBaseUrl = '', secret = crypto.randomBytes(32).toString('hex') }) {
    this.kind = 'fs';
    this.dir = path.resolve(dir);
    this.publicBaseUrl = publicBaseUrl;
    this.secret = secret;
  }

  async init() {
    await fsp.mkdir(this.dir, { recursive: true });
    await fsp.mkdir(path.join(this.dir, '_meta'), { recursive: true });
  }

  sign(kind, key, expires) {
    return crypto
      .createHmac('sha256', this.secret)
      .update(`${kind}:${safeKey(key)}:${expires}`)
      .digest('hex');
  }

  localUrl(kind, key, expires, baseUrl) {
    const base = String(baseUrl || this.publicBaseUrl || '').replace(/\/$/, '');
    const route = kind === 'put' ? 'put' : 'get';
    const sig = this.sign(kind, key, expires);
    return `${base}/api/v1/dev-${route}/${encodeURIComponent(safeKey(key))}?expires=${expires}&sig=${sig}`;
  }

  async presignPut(key, ttlSeconds, baseUrl = '') {
    const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
    return {
      url: this.localUrl('put', key, expires, baseUrl),
      headers: {}
    };
  }

  async presignGet(key, ttlSeconds, baseUrl = '') {
    const expires = Math.floor(Date.now() / 1000) + ttlSeconds;
    return {
      url: this.localUrl('get', key, expires, baseUrl),
      headers: {}
    };
  }

  verifyDevUrl(kind, key, expiresRaw, signature) {
    const expires = Number(expiresRaw);
    if (!Number.isInteger(expires) || expires < Math.floor(Date.now() / 1000)) return false;
    const expected = this.sign(kind, key, expires);
    if (typeof signature !== 'string' || signature.length !== expected.length) return false;
    return crypto.timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
  }

  async putStream(key, readable, maxBytes) {
    const full = safeJoin(this.dir, key);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    const temp = `${full}.part-${crypto.randomUUID()}`;
    const out = fs.createWriteStream(temp, { flags: 'wx' });
    let total = 0;
    try {
      await new Promise((resolve, reject) => {
        readable.on('data', chunk => {
          total += chunk.length;
          if (total > maxBytes) {
            reject(new Error('too_large'));
            readable.destroy();
            return;
          }
          if (!out.write(chunk)) readable.pause();
        });
        readable.on('end', () => out.end());
        readable.on('error', reject);
        out.on('drain', () => readable.resume());
        out.on('error', reject);
        out.on('finish', resolve);
      });
      await fsp.rename(temp, full);
      return total;
    } catch (error) {
      out.destroy();
      await fsp.rm(temp, { force: true });
      throw error;
    }
  }

  async putBuffer(key, buffer) {
    const full = safeJoin(this.dir, key);
    await fsp.mkdir(path.dirname(full), { recursive: true });
    await fsp.writeFile(full, buffer);
    return buffer.length;
  }

  async putJson(key, value) {
    return this.putBuffer(key, Buffer.from(JSON.stringify(value), 'utf8'));
  }

  async getBuffer(key) {
    try {
      return await fsp.readFile(safeJoin(this.dir, key));
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  readStream(key) {
    return fs.createReadStream(safeJoin(this.dir, key));
  }

  async getText(key) {
    try {
      return await fsp.readFile(safeJoin(this.dir, key), 'utf8');
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async getJson(key) {
    const text = await this.getText(key);
    if (text == null) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  async head(key) {
    try {
      const stat = await fsp.stat(safeJoin(this.dir, key));
      if (!stat.isFile()) return null;
      return { size: stat.size };
    } catch (error) {
      if (error.code === 'ENOENT') return null;
      throw error;
    }
  }

  async listKeys(prefix) {
    const cleanPrefix = String(prefix || '');
    const results = [];
    const walk = async dir => {
      let entries;
      try {
        entries = await fsp.readdir(dir, { withFileTypes: true });
      } catch (error) {
        if (error.code === 'ENOENT') return;
        throw error;
      }
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) await walk(full);
        else if (entry.isFile()) {
          const relative = path.relative(this.dir, full).split(path.sep).join('/');
          if (relative.startsWith(cleanPrefix)) results.push(relative);
        }
      }
    };
    await walk(this.dir);
    return results;
  }

  async delete(key) {
    await fsp.rm(safeJoin(this.dir, key), { force: true });
  }

  async deleteMany(keys) {
    for (const key of keys) await this.delete(key);
  }
}

export class S3Storage {
  constructor({ endpoint, region = 'ru-central1', bucket, accessKeyId, secretAccessKey, forcePathStyle = true }) {
    if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) throw new Error('s3_config_incomplete');
    this.kind = 's3';
    this.endpoint = endpoint.replace(/\/$/, '');
    this.region = region;
    this.bucket = bucket;
    this.accessKeyId = accessKeyId;
    this.secretAccessKey = secretAccessKey;
    this.forcePathStyle = forcePathStyle !== false;
  }

  async init() {}

  objectUrl(key) {
    const clean = safeKey(key);
    if (this.forcePathStyle) return `${this.endpoint}/${encodeURIComponent(this.bucket)}/${encodeKey(clean)}`;
    const host = new URL(this.endpoint).host.replace(/^[^.]*/, this.bucket);
    return `${new URL(this.endpoint).protocol}//${host}/${encodeKey(clean)}`;
  }

  signKey(date) {
    return hmac(hmac(hmac(hmac(`AWS4${this.secretAccessKey}`, date), this.region), 's3'), 'aws4_request');
  }

  presign(method, key, ttlSeconds, headers = {}) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const date = amzDate.slice(0, 8);
    const url = new URL(this.objectUrl(key));
    const host = url.host;
    const signedHeaders = 'host';
    const query = {
      'X-Amz-Algorithm': 'AWS4-HMAC-SHA256',
      'X-Amz-Credential': `${this.accessKeyId}/${date}/${this.region}/s3/aws4_request`,
      'X-Amz-Date': amzDate,
      'X-Amz-Expires': String(ttlSeconds),
      'X-Amz-SignedHeaders': signedHeaders
    };
    const canonicalQuery = Object.entries(query)
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`)
      .join('&');
    const canonicalHeaders = `host:${host}\n`;
    const canonicalRequest = [
      method,
      url.pathname,
      canonicalQuery,
      canonicalHeaders,
      signedHeaders,
      'UNSIGNED-PAYLOAD'
    ].join('\n');
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
    const signature = hmac(this.signKey(date), stringToSign).toString('hex');
    return {
      url: `${url.origin}${url.pathname}?${canonicalQuery}&X-Amz-Signature=${signature}`,
      headers
    };
  }

  async presignPut(key, ttlSeconds) {
    return this.presign('PUT', key, ttlSeconds);
  }

  async presignGet(key, ttlSeconds) {
    return this.presign('GET', key, ttlSeconds);
  }

  async request(method, key = null, { query = {}, body = null, headers = {} } = {}) {
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const date = amzDate.slice(0, 8);
    const url = new URL(key ? this.objectUrl(key) : `${this.endpoint}/${encodeURIComponent(this.bucket)}`);
    const queryPairs = Object.entries(query)
      .filter(([, v]) => v !== undefined && v !== null)
      .sort(([a], [b]) => a.localeCompare(b));
    url.search = queryPairs.map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(v)}`).join('&');
    const payload = body == null ? Buffer.alloc(0) : Buffer.isBuffer(body) ? body : Buffer.from(String(body), 'utf8');
    const payloadHash = sha256hex(payload);
    const allHeaders = {
      host: url.host,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
      ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), String(v)]))
    };
    const signedNames = Object.keys(allHeaders).sort();
    const canonicalHeaders = signedNames.map(name => `${name}:${allHeaders[name].trim()}\n`).join('');
    const signedHeaders = signedNames.join(';');
    const canonicalRequest = [
      method,
      url.pathname,
      url.search ? url.search.slice(1) : '',
      canonicalHeaders,
      signedHeaders,
      payloadHash
    ].join('\n');
    const scope = `${date}/${this.region}/s3/aws4_request`;
    const stringToSign = ['AWS4-HMAC-SHA256', amzDate, scope, sha256hex(canonicalRequest)].join('\n');
    const signature = hmac(this.signKey(date), stringToSign).toString('hex');
    const authorization = `AWS4-HMAC-SHA256 Credential=${this.accessKeyId}/${scope}, SignedHeaders=${signedHeaders}, Signature=${signature}`;
    const fetchHeaders = { ...allHeaders, authorization };
    delete fetchHeaders.host;
    const response = await fetch(url, {
      method,
      headers: fetchHeaders,
      body: method === 'GET' || method === 'HEAD' ? undefined : payload
    });
    return response;
  }

  async putBuffer(key, buffer, contentType = 'application/octet-stream') {
    const response = await this.request('PUT', key, {
      body: buffer,
      headers: { 'content-type': contentType }
    });
    if (!response.ok) throw new Error(`s3_put_failed_${response.status}`);
    return buffer.length;
  }

  async putJson(key, value) {
    return this.putBuffer(key, Buffer.from(JSON.stringify(value), 'utf8'), 'application/json');
  }

  async getBuffer(key) {
    const response = await this.request('GET', key);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`s3_get_failed_${response.status}`);
    return Buffer.from(await response.arrayBuffer());
  }

  async getText(key) {
    const response = await this.request('GET', key);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`s3_get_failed_${response.status}`);
    return response.text();
  }

  async getJson(key) {
    const text = await this.getText(key);
    if (text == null) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }

  async head(key) {
    const response = await this.request('HEAD', key);
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`s3_head_failed_${response.status}`);
    const size = Number(response.headers.get('content-length') || 0);
    return { size };
  }

  async listKeys(prefix) {
    const response = await this.request('GET', null, { query: { 'list-type': '2', prefix } });
    if (!response.ok) throw new Error(`s3_list_failed_${response.status}`);
    const xml = await response.text();
    const keys = [];
    for (const match of xml.matchAll(/<Key>([\s\S]*?)<\/Key>/g)) {
      const key = match[1]
        .replaceAll('&lt;', '<')
        .replaceAll('&gt;', '>')
        .replaceAll('&amp;', '&')
        .replaceAll('&quot;', '"')
        .replaceAll('&apos;', "'");
      keys.push(key);
    }
    return keys;
  }

  async delete(key) {
    const response = await this.request('DELETE', key);
    if (!response.ok && response.status !== 404) throw new Error(`s3_delete_failed_${response.status}`);
  }

  async deleteMany(keys) {
    for (const key of keys) await this.delete(key);
  }
}

export function createStorage(env = process.env) {
  if ((env.STORAGE || 'fs').toLowerCase() === 's3') {
    return new S3Storage({
      endpoint: env.S3_ENDPOINT,
      region: env.S3_REGION || 'ru-central1',
      bucket: env.S3_BUCKET,
      accessKeyId: env.S3_ACCESS_KEY_ID,
      secretAccessKey: env.S3_SECRET_ACCESS_KEY,
      forcePathStyle: env.S3_FORCE_PATH_STYLE !== 'false'
    });
  }
  return new FsStorage({
    dir: env.STORAGE_DIR || './data',
    publicBaseUrl: env.PUBLIC_BASE_URL || '',
    secret: env.FS_SIGN_SECRET || crypto.randomBytes(32).toString('hex')
  });
}
