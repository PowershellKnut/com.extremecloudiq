'use strict';

// ExtremeCloud IQ client (free tier). Uses core `https`, not global `fetch`: fetch loads undici
// into the heap (~17 MB on a 512 MB Homey). Calls use a bearer token; SSO+cookies only mint one.

const https = require('https');
const { URL } = require('url');

const SSO_LOGIN = 'https://sso.extremecloudiq.com/login';
const API = 'https://api.extremecloudiq.com';

// One keep-alive socket reused across polls — avoids a fresh TLS handshake (and the heap churn
// that comes with it) every 30s.
const agent = new https.Agent({ keepAlive: true, maxSockets: 2, maxFreeSockets: 1, timeout: 60000 });

const SCOPES = {
  readonly: ['logout', 'auth', 'auth:r', 'account', 'account:home',
    'device', 'device:r', 'device:list', 'device:view',
    'client', 'client:r', 'client-user-grid', 'client-user-reports'],
};
SCOPES.control = [...SCOPES.readonly, 'device:reboot'];

function jwtExp(token) {
  try {
    return (JSON.parse(Buffer.from(token.split('.')[1], 'base64').toString('utf8')).exp || 0) * 1000;
  } catch (e) {
    return 0;
  }
}

function request(method, urlStr, { headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = https.request(
      { method, hostname: u.hostname, path: u.pathname + u.search, headers, agent, timeout: 30000 },
      (res) => {
        let data = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { data += c; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, text: data }));
      },
    );
    req.on('error', reject);
    req.on('timeout', () => req.destroy(new Error('request timeout')));
    if (body) req.write(body);
    req.end();
  });
}

// minimal cookie jar for the SSO token-mint flow (https won't carry cross-domain cookies itself)
function jarSet(jar, urlHost, setCookie) {
  const [pair, ...attrs] = setCookie.split(';');
  const eq = pair.indexOf('=');
  if (eq < 0) return;
  let domain = urlHost;
  for (const a of attrs) {
    const [k, v] = a.split('=');
    if (k.trim().toLowerCase() === 'domain' && v) domain = v.trim().replace(/^\./, '');
  }
  jar.set(`${domain}|${pair.slice(0, eq).trim()}`, { domain, name: pair.slice(0, eq).trim(), value: pair.slice(eq + 1).trim() });
}

function jarHeader(jar, urlHost) {
  const out = [];
  for (const { domain, name, value } of jar.values()) {
    if (urlHost === domain || urlHost.endsWith(`.${domain}`)) out.push(`${name}=${value}`);
  }
  return out.join('; ');
}

async function requestJar(jar, method, urlStr, { headers = {}, body } = {}, maxRedirects = 10) {
  for (let i = 0; i < maxRedirects; i++) {
    const host = new URL(urlStr).host;
    const h = { ...headers };
    const cookie = jarHeader(jar, host);
    if (cookie) h.cookie = cookie;
    const res = await request(method, urlStr, { headers: h, body });
    for (const sc of res.headers['set-cookie'] || []) jarSet(jar, host, sc);
    const loc = res.headers.location;
    if (res.status >= 300 && res.status < 400 && loc) {
      urlStr = new URL(loc, urlStr).href;
      if (res.status === 303 || (method === 'POST' && (res.status === 301 || res.status === 302))) {
        method = 'GET';
        body = undefined;
        delete headers['content-type'];
      }
      continue;
    }
    return res;
  }
  throw new Error('too many redirects');
}

class XiqApi {
  constructor({ username, password, host = 'se.extremecloudiq.com', token = null, log = () => {} }) {
    this.username = username;
    this.password = password;
    this.host = host;
    this.log = log;
    this.token = token;
    this.tokenExp = token ? jwtExp(token) : 0;
    this.static = !!token;
  }

  async _ssoLogin() {
    const jar = new Map();
    await requestJar(jar, 'POST', SSO_LOGIN, {
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({ username: this.username, password: this.password }).toString(),
    });
    await requestJar(jar, 'GET', `https://${this.host}/oauth2/authorization/sso-agent-client-oidc`);
    const at = jar.get('extremecloudiq.com|api_access_token');
    if (!at) throw new Error('Login failed: bad username/password, MFA, or wrong region host.');
    return at.value;
  }

  async refresh() {
    if (this.token && this.tokenExp - Date.now() > 5 * 60 * 1000) return this.token;
    if (this.static) {
      if (!this.token) throw new Error('No API token set.');
      throw new Error('API token has expired — regenerate it in the app settings.');
    }
    this.token = await this._ssoLogin();
    this.tokenExp = jwtExp(this.token);
    this.log(`XIQ session refreshed, valid until ${new Date(this.tokenExp).toISOString()}`);
    return this.token;
  }

  async _bearer(path, { method = 'GET', params, body } = {}) {
    await this.refresh();
    const url = new URL(API + path);
    if (params) for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
    const headers = { authorization: `Bearer ${this.token}` };
    let payload;
    if (body !== undefined) { headers['content-type'] = 'application/json'; payload = JSON.stringify(body); }
    const res = await request(method, url.href, { headers, body: payload });
    if (res.status >= 400) throw new Error(`XIQ ${method} ${path} → ${res.status}: ${res.text.slice(0, 160)}`);
    return JSON.parse(res.text);
  }

  getDevices() {
    return this._bearer('/devices', { params: { page: 1, limit: 100 } }).then((d) => d.data || []);
  }

  getActiveClients() {
    return this._bearer('/clients/active', { params: { page: 1, limit: 100 } }).then((d) => d.data || []);
  }

  rebootDevice(id) {
    return this._bearer(`/devices/${id}/:reboot`, { method: 'POST', body: {} });
  }

  async createApiToken({ days, level = 'control' }) {
    const web = await this._ssoLogin();
    const permissions = SCOPES[level] || SCOPES.control;
    const expire_time = days && days > 0 ? Math.floor(Date.now() / 1000) + days * 86400 : null;
    const res = await request('POST', `${API}/auth/apitoken`, {
      headers: { authorization: `Bearer ${web}`, 'content-type': 'application/json' },
      body: JSON.stringify({ expire_time, description: 'Homey ExtremeCloud IQ app', permissions }),
    });
    const data = JSON.parse(res.text);
    if (res.status >= 400 || !data.access_token) {
      throw new Error(`Token creation failed → ${res.status}: ${res.text.slice(0, 160)}`);
    }
    return data;
  }

  static async info(token) {
    const res = await request('GET', `${API}/auth/apitoken/info`, { headers: { authorization: `Bearer ${token}` } });
    if (res.status >= 400) {
      let msg;
      try { msg = JSON.parse(res.text).error_message; } catch (e) { /* ignore */ }
      return { valid: false, error: msg };
    }
    return { valid: true, ...JSON.parse(res.text) };
  }

  static async revoke(token) {
    const res = await request('POST', `${API}/logout`, { headers: { authorization: `Bearer ${token}` } });
    return res.status === 200;
  }
}

module.exports = { XiqApi, jwtExp, SCOPES };
