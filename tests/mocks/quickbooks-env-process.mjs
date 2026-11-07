import OAuthClient from 'intuit-oauth';
import http from 'node:http';
import { pathToFileURL } from 'node:url';

// Exercise the real client and filesystem without opening OAuth or making HTTP calls.
http.createServer = () => { throw new Error('Interactive OAuth is forbidden in this test'); };
let request;
OAuthClient.prototype.refreshUsingToken = async function (refreshToken) {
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
};

try {
  const { quickbooksClient } = await import(pathToFileURL(process.argv[2]).href);
  process.send({ status: 'ready' });
  process.once('message', async () => {
    try {
      if (process.env.TEST_RESELECT_ENV_FILE) {
        process.env.QUICKBOOKS_ENV_FILE = process.env.TEST_RESELECT_ENV_FILE;
      }
      await quickbooksClient.authenticate();
      process.send({ status: 'refreshed', request });
    } catch (error) {
      process.send({ status: 'error', message: error instanceof Error ? error.message : String(error) });
    } finally {
      process.disconnect();
    }
  });
} catch (error) {
  process.send({ status: 'error', message: error instanceof Error ? error.message : String(error) });
  process.disconnect();
}
