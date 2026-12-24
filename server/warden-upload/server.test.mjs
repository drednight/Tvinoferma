// Тесты приёмника Warden: локальное FsStorage + настоящий HTTP-сервер.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createApp } from './server.mjs';

const sha256 = data => crypto.createHash('sha256').update(data).digest('hex');

async function start(env = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'warden-upload-'));
  const notified = [];
  const app = await createApp({
    env: {
      STORAGE_DIR: dir,
      ADMIN_TOKEN: 'test-admin',
      MAX_UPLOAD_BYTES: '2000000',
      MAX_INSTALL_PER_DAY: '10',
      MAX_IP_PER_HOUR: '100',
      VERIFY_SHA256: '1',
      ...env
    },
    notify: async meta => notified.push(meta)
  });
  await new Promise(resolve => app.server.listen(0, '127.0.0.1', resolve));
  const { port } = app.server.address();
  const base = `http://127.0.0.1:${port}`;
  return {
    dir,
    base,
    notified,
    close: () =>
      new Promise(resolve => {
        app.server.close(resolve);
        fs.rmSync(dir, { recursive: true, force: true });
      })
  };
}

async function post(base, route, body, headers = {}) {
  return fetch(base + route, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify(body)
  });
}

async function initUpload(base, installId = 'install-1234') {
  const pcap = Buffer.from('encrypted-pcap-data');
  const keys = Buffer.from('encrypted-keys-data');
  const files = [
    { name: 'recording.pcap.age', size: pcap.length, sha256: sha256(pcap) },
    { name: 'keys.txt.age', size: keys.length, sha256: sha256(keys) }
  ];
  const response = await post(base, '/api/v1/public/recordings/init', {
    installId,
    appVersion: '1.0.0',
    gameVersion: '1.7.6',
    files
  });
  assert.equal(response.status, 200);
  const data = await response.json();
  const manifest = {
    schema: 1,
    uploadId: data.uploadId,
    installId,
    appVersion: '1.0.0',
    gameVersion: '1.7.6',
    files
  };
  const contents = {
    'manifest.json': Buffer.from(JSON.stringify(manifest)),
    'recording.pcap.age': pcap,
    'keys.txt.age': keys
  };
  for (const upload of data.uploads) {
    const put = await fetch(upload.url, {
      method: upload.method,
      headers: upload.headers,
      body: contents[upload.name]
    });
    assert.equal(put.status, 200, `upload ${upload.name}`);
  }
  return { uploadId: data.uploadId, manifest, pcap, keys };
}

test('публичная конфигурация отдаёт ключ шифрования владельца', async () => {
  const t = await start({ OWNER_PUBLIC_KEY: 'age1testkey' });
  try {
    const res = await fetch(`${t.base}/api/v1/public/config`);
    assert.equal(res.status, 200);
    assert.deepEqual(await res.json(), { encryptionPublicKey: 'age1testkey' });
  } finally {
    await t.close();
  }
});

test('init → upload → complete → admin download → imported/delete-request', async () => {
  const t = await start();
  try {
    const { uploadId, pcap } = await initUpload(t.base);
    const complete = await post(t.base, '/api/v1/public/recordings/complete', { uploadId });
    assert.equal(complete.status, 200);
    assert.deepEqual(await complete.json(), { uploadId, status: 'stored' });
    assert.equal(t.notified.length, 1);

    const unauth = await fetch(`${t.base}/api/v1/admin/recordings`);
    assert.equal(unauth.status, 401);
    const list = await fetch(`${t.base}/api/v1/admin/recordings`, {
      headers: { authorization: 'Bearer test-admin' }
    });
    assert.equal(list.status, 200);
    const listed = await list.json();
    assert.equal(listed.recordings.length, 1);
    assert.equal(listed.recordings[0].uploadId, uploadId);
    assert.equal(listed.recordings[0].status, 'stored');

    const download = await fetch(`${t.base}/api/v1/admin/recordings/${uploadId}/download`, {
      headers: { authorization: 'Bearer test-admin' }
    });
    const bundle = await download.json();
    assert.equal(bundle.files.length, 3);
    const pcapFile = bundle.files.find(f => f.name === 'recording.pcap.age');
    const got = await fetch(pcapFile.url);
    assert.deepEqual(Buffer.from(await got.arrayBuffer()), pcap);

    const wrong = await post(t.base, '/api/v1/public/recordings/delete-request', {
      installId: 'other-install',
      uploadId
    });
    assert.equal(wrong.status, 403);

    const imported = await fetch(`${t.base}/api/v1/admin/recordings/${uploadId}/imported`, {
      method: 'POST',
      headers: { authorization: 'Bearer test-admin' }
    });
    assert.equal(imported.status, 200);
    const denied = await post(t.base, '/api/v1/public/recordings/delete-request', {
      installId: 'install-1234',
      uploadId
    });
    assert.equal(denied.status, 409);

    const deleted = await fetch(`${t.base}/api/v1/admin/recordings/${uploadId}`, {
      method: 'DELETE',
      headers: { authorization: 'Bearer test-admin' }
    });
    assert.equal(deleted.status, 200);
    const after = await fetch(`${t.base}/api/v1/admin/recordings`, {
      headers: { authorization: 'Bearer test-admin' }
    });
    assert.equal((await after.json()).recordings.length, 0);
  } finally {
    await t.close();
  }
});

test('неполная загрузка и неверный manifest отклоняются', async () => {
  const t = await start();
  try {
    const response = await post(t.base, '/api/v1/public/recordings/init', {
      installId: 'install-incomplete',
      files: [
        { name: 'recording.pcap.age', size: 10, sha256: 'a'.repeat(64) },
        { name: 'keys.txt.age', size: 5, sha256: 'b'.repeat(64) }
      ]
    });
    const data = await response.json();
    const complete = await post(t.base, '/api/v1/public/recordings/complete', { uploadId: data.uploadId });
    assert.equal(complete.status, 422);
    assert.equal((await complete.json()).error.code, 'upload_incomplete');

    const pcap = Buffer.from('abc');
    const keys = Buffer.from('def');
    const files = [
      { name: 'recording.pcap.age', size: 3, sha256: sha256(pcap) },
      { name: 'keys.txt.age', size: 3, sha256: sha256(keys) }
    ];
    const init = await (
      await post(t.base, '/api/v1/public/recordings/init', { installId: 'install-mismatch', files })
    ).json();
    const badManifest = Buffer.from(
      JSON.stringify({
        uploadId: init.uploadId,
        files: [{ name: 'recording.pcap.age', size: 3, sha256: 'f'.repeat(64) }, files[1]]
      })
    );
    const map = { 'manifest.json': badManifest, 'recording.pcap.age': pcap, 'keys.txt.age': keys };
    for (const upload of init.uploads) {
      await fetch(upload.url, { method: upload.method, headers: upload.headers, body: map[upload.name] });
    }
    const mismatch = await post(t.base, '/api/v1/public/recordings/complete', { uploadId: init.uploadId });
    assert.equal(mismatch.status, 422);
    assert.equal((await mismatch.json()).error.code, 'manifest_mismatch');
  } finally {
    await t.close();
  }
});

test('лимит загрузок на installId возвращает 429', async () => {
  const t = await start({ MAX_INSTALL_PER_DAY: '1' });
  try {
    const first = await post(t.base, '/api/v1/public/recordings/init', {
      installId: 'install-limit',
      files: [
        { name: 'recording.pcap.age', size: 10, sha256: 'a'.repeat(64) },
        { name: 'keys.txt.age', size: 5, sha256: 'b'.repeat(64) }
      ]
    });
    assert.equal(first.status, 200);
    const second = await post(t.base, '/api/v1/public/recordings/init', {
      installId: 'install-limit',
      files: [
        { name: 'recording.pcap.age', size: 10, sha256: 'a'.repeat(64) },
        { name: 'keys.txt.age', size: 5, sha256: 'b'.repeat(64) }
      ]
    });
    assert.equal(second.status, 429);
    assert.equal((await second.json()).error.code, 'rate_limited_install');
  } finally {
    await t.close();
  }
});
