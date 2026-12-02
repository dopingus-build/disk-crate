'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const vm = require('node:vm');

const dbMod = require('../../js/db.js');
const scannerManagerMod = require('../../js/scanner-manager.js');
const scannerDecodersMod = require('../../js/scanner-decoders.js');
const scannerWorkerMod = require('../../js/scanner-worker.js');

const DECODERS_PATH = path.join(__dirname, '..', '..', 'js', 'scanner-decoders.js');
const MANAGER_PATH = path.join(__dirname, '..', '..', 'js', 'scanner-manager.js');
const UI_PATH = path.join(__dirname, '..', '..', 'js', 'scanner-ui.js');

function makeMockCacheStorage() {
  const buckets = new Map();
  return {
    async has(name) {
      return buckets.has(name);
    },
    async open(name) {
      if (!buckets.has(name)) {
        buckets.set(name, new Map());
      }
      const map = buckets.get(name);
      return {
        async put(key, response) {
          const urlKey = typeof key === 'string' ? key : key.url;
          const bytes = Buffer.from(await response.arrayBuffer());
          const headers = new Map();
          if (response.headers && typeof response.headers.forEach === 'function') {
            response.headers.forEach((v, k) => headers.set(k.toLowerCase(), v));
          }
          map.set(urlKey, { bytes, headers, status: response.status || 200 });
        },
        async match(key) {
          const urlKey = typeof key === 'string' ? key : key.url;
          const hit = map.get(urlKey);
          if (!hit) return undefined;
          return {
            ok: true,
            status: hit.status,
            headers: { get: (k) => hit.headers.get(String(k).toLowerCase()) || null },
            async arrayBuffer() {
              return hit.bytes.buffer.slice(hit.bytes.byteOffset, hit.bytes.byteOffset + hit.bytes.byteLength);
            },
            async json() {
              return JSON.parse(hit.bytes.toString('utf8'));
            }
          };
        },
        async delete(key) {
          const urlKey = typeof key === 'string' ? key : key.url;
          return map.delete(urlKey);
        }
      };
    },
    async delete(name) {
      return buckets.delete(name);
    },
    _buckets: buckets
  };
}

function makeMemoryStorage() {
  const map = new Map();
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null; },
    setItem(k, v) { map.set(k, String(v)); },
    removeItem(k) { map.delete(k); },
    _map: map
  };
}


module.exports = {
  dbMod, scannerManagerMod, scannerDecodersMod, scannerWorkerMod,
  DECODERS_PATH, MANAGER_PATH, UI_PATH,
  makeMockCacheStorage, makeMemoryStorage
};
