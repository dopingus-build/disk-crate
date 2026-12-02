'use strict';

const { describe, it } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');

const {
  fetch: workerFetch,
  signToken,
  verifyToken,
  validateSyncPayload,
  getAllowedOrigins,
  getUtcDateString,
  getNextUtcMidnightIso,
  getHourWindow,
  extractRawSheetGid
} = require('../../worker/index.js');

const DEFAULT_ORIGIN = 'https://dopingus-build.github.io';
const DEFAULT_REDIRECT = 'https://dopingus-build.github.io/disk-crate/';
const TEST_JWT_SECRET = 'test-hmac-secret-at-least-32-bytes-long-012345';

function createMockD1() {
  const dailyUsage = new Map();
  const userState = new Map();

  function cloneRow(row) {
    return row ? Object.assign({}, row) : null;
  }

  return {
    dailyUsage,
    userState,
    prepare(sql) {
      const normalized = sql.replace(/\s+/g, ' ').trim();
      return {
        bind(...params) {
          return {
            async first() {
              if (normalized.startsWith('SELECT utc_date, req_count, write_count FROM daily_usage WHERE utc_date = ?')) {
                return cloneRow(dailyUsage.get(params[0]));
              }
              if (normalized.startsWith('SELECT github_id, github_login, state_json, updated_at, hour_window, hour_writes FROM user_state WHERE github_id = ?')) {
                return cloneRow(userState.get(params[0]));
              }
              if (normalized.startsWith('SELECT github_login, state_json, updated_at FROM user_state WHERE github_id = ?')) {
                return cloneRow(userState.get(params[0]));
              }
              if (normalized.startsWith('SELECT updated_at, hour_window, hour_writes FROM user_state WHERE github_id = ?')) {
                const row = userState.get(params[0]);
                return row
                  ? { updated_at: row.updated_at, hour_window: row.hour_window, hour_writes: row.hour_writes }
                  : null;
              }
              throw new Error('Unhandled mock D1 first() query: ' + normalized);
            },
            async run() {
              if (normalized.startsWith('INSERT INTO daily_usage')) {
                const [utcDate, writeDelta] = params;
                const existing = dailyUsage.get(utcDate);
                if (existing) {
                  existing.req_count += 1;
                  existing.write_count += Number(writeDelta) || 0;
                } else {
                  dailyUsage.set(utcDate, {
                    utc_date: utcDate,
                    req_count: 1,
                    write_count: Number(writeDelta) || 0
                  });
                }
                return { success: true };
              }
              if (normalized.startsWith('INSERT INTO user_state')) {
                const [githubId, githubLogin, stateJson, updatedAt, hourWindow] = params;
                const existing = userState.get(githubId);
                if (existing) {
                  const nextWrites = existing.hour_window === hourWindow ? existing.hour_writes + 1 : 1;
                  existing.github_login = githubLogin;
                  existing.state_json = stateJson;
                  existing.updated_at = updatedAt;
                  existing.hour_window = hourWindow;
                  existing.hour_writes = nextWrites;
                } else {
                  userState.set(githubId, {
                    github_id: githubId,
                    github_login: githubLogin,
                    state_json: stateJson,
                    updated_at: updatedAt,
                    hour_window: hourWindow,
                    hour_writes: 1
                  });
                }
                return { success: true };
              }
              throw new Error('Unhandled mock D1 run() query: ' + normalized);
            }
          };
        }
      };
    }
  };
}

function makeEnv(overrides = {}) {
  return Object.assign(
    {
      DB: createMockD1(),
      ALLOWED_ORIGINS: DEFAULT_ORIGIN,
      APP_REDIRECT_URL: DEFAULT_REDIRECT,
      GITHUB_CLIENT_ID: 'gh-client-id-123',
      GITHUB_CLIENT_SECRET: 'gh-client-secret-456',
      JWT_SECRET: TEST_JWT_SECRET,
      DAILY_REQ_LIMIT: '80000',
      DAILY_WRITE_LIMIT: '80000',
      USER_HOURLY_WRITE_LIMIT: '60',
      MAX_PAYLOAD_BYTES: '131072',
      PAUSE_SYNC: 'false'
    },
    overrides
  );
}

function makeValidPayload(overrides = {}) {
  return Object.assign(
    {
      schemaVersion: 1,
      updatedAt: 1795138200000,
      activeCatalogUrl: 'https://raw.githubusercontent.com/dopingus-build/cd-metadata/main/2026-japan.json',
      catalogs: {
        cd_hunt_osaka_cd_cover_a1b2c3d4: {
          updatedAt: 1795138200000,
          checklist: { 'cd-01': true },
          customCovers: {
            'cd-01': {
              variants: [{ url: 'https://custom.example/cover.jpg', label: '通常盤 Regular', source: 'custom', isRegular: true }],
              selectedIndex: 0
            }
          },
          selectedVariants: {
            'cd-02': { url: 'https://coverartarchive.org/release/abc/front-500', selectedIndex: 0 }
          },
          viewMode: 'grid',
          noteDismissed: false
        }
      }
    },
    overrides
  );
}

module.exports = {
  fetch: workerFetch, workerFetch, signToken, verifyToken, validateSyncPayload,
  getAllowedOrigins, getUtcDateString, getNextUtcMidnightIso, getHourWindow,
  extractRawSheetGid, DEFAULT_ORIGIN, DEFAULT_REDIRECT, TEST_JWT_SECRET,
  createMockD1, makeEnv, makeValidPayload
};
