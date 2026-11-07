import OAuthClient from 'intuit-oauth';
import http from 'node:http';
import { pathToFileURL } from 'node:url';
import { once } from 'node:events';
import fs from 'node:fs';

let consentCallbacks;
let consentTokenCalls = 0;
let consentServerClosed = false;
let lateCallbackStatus;

// Exercise the real client and filesystem without opening OAuth or making HTTP calls.
http.createServer = handle => {
  if (!process.env.TEST_COMPLETE_CONSENT) throw new Error('Interactive OAuth is forbidden in this test');
  const server = { listen() {}, on() {}, close() { consentServerClosed = true; } };
  queueMicrotask(() => {
    consentCallbacks = (async () => {
      await handle({ method: 'GET', url: '/callback?code=mock-consent' }, { writeHead() {}, end() {} });
      if (process.env.TEST_CONSENT_FAILURE_THEN_LATE) {
        await handle({ method: 'GET', url: '/callback?code=late-consent' }, {
          writeHead(status) { lateCallbackStatus = status; }, end() {},
        });
      }
    })();
  });
  return server;
};
OAuthClient.prototype.createToken = async () => {
  consentTokenCalls++;
  if (process.env.TEST_CONSENT_FAILURE_THEN_LATE && consentTokenCalls === 1) throw new Error('Mock consent failed');
  return { token: { access_token: 'consent-access', refresh_token: 'consent-refresh', realmId: 'consent-realm' } };
};
let request;
let oauthCalls = 0;
OAuthClient.prototype.refreshUsingToken = async function (refreshToken) {
  oauthCalls++;
  const activePath = process.env.TEST_ACTIVE_REFRESH;
  const active = activePath ? fs.openSync(activePath, 'wx') : undefined;
  try {
    if (process.env.TEST_FAIL_REFRESH) throw new Error('Mock OAuth refresh failed');
    if (process.env.TEST_PAUSE_REFRESH) {
      process.send({ status: 'refreshing' });
      await once(process, 'message');
    }
    request = {
      clientId: this.clientId,
      clientSecret: this.clientSecret,
      environment: this.environment,
      redirectUri: this.redirectUri,
      refreshToken,
    };
    return {
      token: {
        access_token: 'test-access-token',
        expires_in: 3600,
        refresh_token: process.env.TEST_ROTATED_TOKEN,
      },
    };
  } finally {
    if (active !== undefined) {
      fs.closeSync(active);
      fs.unlinkSync(activePath);
    }
  }
};

try {
  const { quickbooksClient } = await import(pathToFileURL(process.argv[2]).href);
  process.send({ status: 'ready' });
  process.once('message', async () => {
    try {
      if (process.env.TEST_RESELECT_ENV_FILE) {
        process.env.QUICKBOOKS_ENV_FILE = process.env.TEST_RESELECT_ENV_FILE;
      }
      const refresh = quickbooksClient.authenticate();
      if (process.env.TEST_REPORT_REQUEST) process.send({ status: 'requesting' });
      await refresh;
      process.send({ status: 'refreshed', request });
    } catch (error) {
      await consentCallbacks;
      const consent = process.env.TEST_CONSENT_FAILURE_THEN_LATE ? { consentTokenCalls, consentServerClosed, lateCallbackStatus } : {};
      process.send({ status: 'error', message: error instanceof Error ? error.message : String(error), oauthCalls, ...consent });
    } finally {
      process.disconnect();
    }
  });
} catch (error) {
  process.send({ status: 'error', message: error instanceof Error ? error.message : String(error) });
  process.disconnect();
}
