const fs = require('fs');
const path = require('path');
const https = require('https');
const crypto = require('crypto');

class YahooAuth {
  constructor(options = {}) {
    this.clientId = options.clientId || process.env.YAHOO_CLIENT_ID;
    this.clientSecret = options.clientSecret || process.env.YAHOO_CLIENT_SECRET;
    this.redirectUri = options.redirectUri || process.env.YAHOO_REDIRECT_URI || 'https://localhost:3000/auth/callback';
    this.tokenFile = options.tokenFile || path.join(process.cwd(), '.yahoo-token.json');
    this.certsDir = options.certsDir || path.join(process.cwd(), 'certs');
    this.token = null;
    this._refreshTimer = null;
    this._refreshPromise = null; // mutex for concurrent refresh calls
    this._log = options.log || ((type, msg) => console.log(`[YahooAuth] ${msg}`));

    // Load token from disk on construction
    this.loadToken();
  }

  loadToken() {
    if (fs.existsSync(this.tokenFile)) {
      try {
        this.token = JSON.parse(fs.readFileSync(this.tokenFile, 'utf-8'));
        if (!this.token.access_token) {
          this._log('error', `Token file ${this.tokenFile} exists but is missing access_token — re-authenticate`);
          this.token = null;
        } else {
          this._log('info', `Loaded token (expires ${new Date(this.token.expires_at).toISOString()})`);
        }
      } catch (e) {
        this._log('error', `Token file ${this.tokenFile} exists but could not be read: ${e.message}`);
      }
    }
    return this.token;
  }

  saveToken(token) {
    if (!token.access_token || !token.expires_at) {
      throw new Error('Invalid token: missing access_token or expires_at');
    }
    this.token = token;
    fs.writeFileSync(this.tokenFile, JSON.stringify(token, null, 2), { mode: 0o600 });
    this._log('info', `Token saved (expires ${new Date(token.expires_at).toISOString()})`);
  }

  isAuthenticated() {
    return !!this.token;
  }

  /**
   * Returns a valid access token, refreshing proactively if within 5 minutes of expiry.
   */
  async getAccessToken() {
    if (!this.token) throw new Error('Not authenticated with Yahoo');
    const REFRESH_BUFFER = 5 * 60 * 1000;
    if (Date.now() >= this.token.expires_at - REFRESH_BUFFER) {
      this._log('info', 'Proactive token refresh (expires soon)');
      await this.refreshToken();
    }
    return this.token.access_token;
  }

  /**
   * Build the Yahoo OAuth authorization URL.
   */
  getAuthUrl(state) {
    const params = new URLSearchParams({
      client_id: this.clientId,
      redirect_uri: this.redirectUri,
      response_type: 'code',
      state: state || crypto.randomBytes(16).toString('hex'),
    });
    return `https://api.login.yahoo.com/oauth2/request_auth?${params}`;
  }

  /**
   * Exchange an authorization code for tokens.
   */
  async handleCallback(code) {
    const params = new URLSearchParams({
      grant_type: 'authorization_code',
      code,
      redirect_uri: this.redirectUri,
    });

    const basicAuth = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    let res;
    try {
      res = await fetch('https://api.login.yahoo.com/oauth2/get_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basicAuth}`,
        },
        body: params.toString(),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      const text = await res.text();
      throw new Error(`Token exchange failed (${res.status})`);
    }

    const data = await res.json();
    this.saveToken({
      access_token: data.access_token,
      refresh_token: data.refresh_token,
      expires_at: Date.now() + data.expires_in * 1000,
    });
    return this.token;
  }

  /**
   * Refresh the access token using the refresh token.
   */
  async refreshToken() {
    // Mutex: if a refresh is already in progress, piggyback on it
    // instead of firing a second token exchange (which could invalidate
    // the refresh token).
    if (this._refreshPromise) {
      return this._refreshPromise;
    }

    this._refreshPromise = this._doRefresh();
    try {
      return await this._refreshPromise;
    } finally {
      this._refreshPromise = null;
    }
  }

  async _doRefresh() {
    if (!this.token || !this.token.refresh_token) {
      throw new Error('No refresh token available');
    }
    this._log('info', 'Refreshing token...');

    const params = new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: this.token.refresh_token,
    });

    const basicAuth = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64');
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 30000);
    let res;
    try {
      res = await fetch('https://api.login.yahoo.com/oauth2/get_token', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Authorization: `Basic ${basicAuth}`,
        },
        body: params.toString(),
        signal: controller.signal,
      });
    } finally {
      clearTimeout(timeout);
    }

    if (!res.ok) {
      const text = await res.text();
      this._log('error', `Token refresh failed: ${text.substring(0, 300)}`);
      throw new Error(`Token refresh failed (${res.status})`);
    }

    const data = await res.json();
    if (!data.access_token || !data.expires_in) {
      throw new Error('Token refresh returned invalid response');
    }
    this.saveToken({
      access_token: data.access_token,
      refresh_token: data.refresh_token || this.token.refresh_token,
      expires_at: Date.now() + data.expires_in * 1000,
    });
    this._log('info', 'Token refreshed successfully');
    return this.token;
  }

  /**
   * Start a background timer that checks token expiry every intervalMs.
   */
  startBackgroundRefresh(intervalMs = 2 * 60 * 1000) {
    this.stopBackgroundRefresh();
    this._refreshTimer = setInterval(async () => {
      if (!this.token) return;
      const REFRESH_BUFFER = 5 * 60 * 1000;
      if (Date.now() >= this.token.expires_at - REFRESH_BUFFER) {
        this._log('info', 'Background token refresh (timer)');
        try {
          await this.refreshToken();
        } catch (e) {
          this._log('error', `Background refresh failed — will retry: ${e.message}`);
        }
      }
    }, intervalMs);
    // Don't prevent process exit if nothing else is keeping the event loop alive
    if (this._refreshTimer.unref) this._refreshTimer.unref();
  }

  stopBackgroundRefresh() {
    if (this._refreshTimer) {
      clearInterval(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  /**
   * Interactive OAuth: spin up temp HTTPS server, print auth URL, wait for callback.
   */
  async authenticateInteractive(port = 3000) {
    return new Promise((resolve, reject) => {
      const certPath = path.join(this.certsDir, 'cert.pem');
      const keyPath = path.join(this.certsDir, 'key.pem');

      if (!fs.existsSync(certPath) || !fs.existsSync(keyPath)) {
        reject(new Error(`Certs not found in ${this.certsDir}. Run: openssl req -x509 -newkey rsa:2048 -keyout key.pem -out cert.pem -days 365 -nodes`));
        return;
      }

      const sslOptions = {
        key: fs.readFileSync(keyPath),
        cert: fs.readFileSync(certPath),
      };

      const expectedState = crypto.randomBytes(16).toString('hex');

      const handler = async (req, res) => {
        const url = new URL(req.url, `https://localhost:${port}`);

        if (url.pathname === '/auth/callback') {
          const code = url.searchParams.get('code');
          const error = url.searchParams.get('error');
          const returnedState = url.searchParams.get('state');

          if (returnedState !== expectedState) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('Invalid state parameter');
            return; // don't close server — could be a stale/malicious callback
          }

          if (error) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end(`OAuth error: ${error}`);
            server.close();
            reject(new Error(`OAuth error: ${error}`));
            return;
          }

          if (!code) {
            res.writeHead(400, { 'Content-Type': 'text/plain' });
            res.end('No authorization code received');
            server.close();
            reject(new Error('No authorization code received'));
            return;
          }

          try {
            await this.handleCallback(code);
            res.writeHead(200, { 'Content-Type': 'text/html' });
            res.end('<h2>Authenticated! You can close this tab.</h2>');
            server.close();
            resolve(this.token);
          } catch (e) {
            res.writeHead(500, { 'Content-Type': 'text/plain' });
            res.end(`Auth error: ${e.message}`);
            server.close();
            reject(e);
          }
        } else {
          res.writeHead(404);
          res.end('Not found');
        }
      };

      const server = https.createServer(sslOptions, handler);

      // Timeout after 5 minutes if user never completes the flow
      const authTimeout = setTimeout(() => {
        server.close();
        reject(new Error('Authentication timed out after 5 minutes'));
      }, 5 * 60 * 1000);

      server.listen(port, () => {
        const authUrl = this.getAuthUrl(expectedState);
        console.log(`\nOpen this URL to authenticate:\n\n  ${authUrl}\n`);
        console.log(`Waiting for callback on https://localhost:${port}/auth/callback ...\n`);
      });

      server.on('close', () => clearTimeout(authTimeout));

      server.on('error', (e) => {
        clearTimeout(authTimeout);
        reject(new Error(`Server error: ${e.message}`));
      });
    });
  }
}

module.exports = { YahooAuth };
