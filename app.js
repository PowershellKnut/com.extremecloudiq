'use strict';

const Homey = require('homey');
const { XiqApi } = require('./lib/XiqApi');

const DEFAULT_POLL = 30; // seconds

// ExtremeCloud IQ has no realtime push on the free tier, so we poll and diff snapshots to derive
// connect/disconnect events.
class XiqApp extends Homey.App {
  async onInit() {
    this.api = null;
    this.connectedMacs = new Set(); // for global connect/disconnect + first/last triggers
    this.clientAp = new Map();       // mac → apId, for roam detection
    this.apOnline = new Map();       // apId → bool, for online/offline triggers
    this.clientMeta = new Map();      // mac → last-seen tokens (name/ssid/ap), for disconnect events

    this._trigClientConnected = this.homey.flow.getTriggerCard('client_connected');
    this._trigClientDisconnected = this.homey.flow.getTriggerCard('client_disconnected');
    this._trigClientRoamed = this.homey.flow.getTriggerCard('client_roamed');
    this._trigFirstClient = this.homey.flow.getTriggerCard('first_client_connected');
    this._trigLastClient = this.homey.flow.getTriggerCard('last_client_disconnected');
    this._trigApOnline = this.homey.flow.getTriggerCard('ap_online');
    this._trigApOffline = this.homey.flow.getTriggerCard('ap_offline');
    // device-scoped triggers ("when THIS client/AP ...")
    this._trigWifiOnline = this.homey.flow.getDeviceTriggerCard('wifi_client_came_online');
    this._trigWifiOffline = this.homey.flow.getDeviceTriggerCard('wifi_client_went_offline');
    this._trigApClientsChanged = this.homey.flow.getDeviceTriggerCard('ap_clients_changed');

    this.homey.flow.getConditionCard('client_is_connected')
      .registerRunListener(async (args) => !!args.device.getCapabilityValue('connected'));
    this.homey.flow.getConditionCard('ap_is_online')
      .registerRunListener(async (args) => !!args.device.getCapabilityValue('connected'));
    this.homey.flow.getConditionCard('client_connected_to_ap')
      .registerRunListener(async (args) => {
        const ap = (args.device.getCapabilityValue('access_point') || '').toLowerCase();
        return !!args.device.getCapabilityValue('connected')
          && ap === (args.ap || '').trim().toLowerCase();
      });

    this.homey.flow.getActionCard('reboot_ap')
      .registerRunListener(async (args) => this.api.rebootDevice(args.device.getData().id));

    // Restart on credential/host/interval edits (debounced). Token changes restart explicitly
    // in generateToken/clearToken — settings.unset does NOT fire this event.
    this.homey.settings.on('set', (key) => {
      if (['username', 'password', 'host', 'poll_interval'].includes(key)) {
        if (this._restartTimer) this.homey.clearTimeout(this._restartTimer);
        this._restartTimer = this.homey.setTimeout(() => this._start().catch((e) => this.error(e)), 500);
      }
    });

    // Don't await/block onInit on the first poll: with a stored token it would run before
    // Homey has initialized the drivers. Fire it and let errors log instead of failing init.
    this._start().catch((e) => this.error('start:', e));
    this.log('ExtremeCloud IQ app initialized');
  }

  async onUninit() {
    if (this._timer) this.homey.clearInterval(this._timer);
    this._timer = null;
    this.api = null;
  }

  _settings() {
    const s = this.homey.settings;
    return {
      username: s.get('username'),
      password: s.get('password'),
      host: s.get('host') || 'se.extremecloudiq.com',
      poll: Number(s.get('poll_interval')) || DEFAULT_POLL,
      apiToken: s.get('api_token'),
    };
  }

  async _start() {
    if (this._timer) { this.homey.clearInterval(this._timer); this._timer = null; }
    const { username, password, host, poll, apiToken } = this._settings();
    if (apiToken) {
      this.api = new XiqApi({ token: apiToken, host, log: (m) => this.log(m) });
      this.log('Auth: stored API token.');
    } else if (username && password) {
      this.api = new XiqApi({ username, password, host, log: (m) => this.log(m) });
      this.log('Auth: email + password (SSO).');
    } else {
      this.api = null;
      this.log('Not configured yet — open app settings.');
      return;
    }
    await this.poll(); // validates auth; a bad token/password throws here
    this._timer = this.homey.setInterval(() => this.poll().catch((e) => this.error('poll:', e)), poll * 1000);
    this.log(`Polling every ${poll}s`);
  }

  // --- settings-page API (see /api.js) --------------------------------------

  // "Test" button: validate email/password by fetching devices.
  async testCredentials({ username, password, host }) {
    const api = new XiqApi({ username, password, host: host || 'se.extremecloudiq.com' });
    const devices = await api.getDevices();
    return { ok: true, deviceCount: devices.length };
  }

  // "Generate API token": revoke the previous one, mint a new one, store it, switch to it.
  async generateToken({ days, level }) {
    const { username, password, host } = this._settings();
    if (!username || !password) throw new Error('Enter username and password first.');
    this._pausePolling(); // don't let the current (about-to-be-revoked) token poll mid-swap
    const api = new XiqApi({ username, password, host });
    const old = this.homey.settings.get('api_token');
    if (old) { try { await XiqApi.revoke(old); } catch (e) { /* best effort */ } }
    const res = await api.createApiToken({ days: Number(days) || 0, level: level || 'control' });
    this.homey.settings.set('api_token', res.access_token);
    await this._start(); // switch to the new token now (unset/set of api_token isn't auto-watched)
    return { ok: true, expire_time: res.expire_time, scopes: res.permissions };
  }

  // Status panel: what's stored (password? token?) + token introspection. The password itself
  // is never sent back to the UI — only whether one exists.
  async getAuthStatus() {
    const t = this.homey.settings.get('api_token');
    return {
      username: this.homey.settings.get('username') || '',
      hasPassword: !!this.homey.settings.get('password'),
      hasToken: !!t,
      token: t ? await XiqApi.info(t) : null,
    };
  }

  // "Forget token": revoke it and fall back to password auth.
  async clearToken() {
    this._pausePolling();
    const t = this.homey.settings.get('api_token');
    if (t) { try { await XiqApi.revoke(t); } catch (e) { /* best effort */ } }
    this.homey.settings.unset('api_token');
    await this._start(); // unset doesn't fire the 'set' listener — restart into password mode here
    return { ok: true };
  }

  // "Clear credentials": drop the stored username + password (token-only, or fully unconfigured).
  async clearCredentials() {
    this._pausePolling();
    this.homey.settings.unset('username');
    this.homey.settings.unset('password');
    await this._start(); // unset doesn't fire 'set'; token keeps working, else "Not configured"
    return { ok: true, hasToken: !!this.homey.settings.get('api_token') };
  }

  _pausePolling() {
    if (this._timer) { this.homey.clearInterval(this._timer); this._timer = null; }
    this.api = null;
  }

  async poll() {
    if (!this.api) return;
    const [clients, devices] = await Promise.all([
      this.api.getActiveClients(),
      this.api.getDevices(),
    ]);
    const apById = new Map(devices.map((d) => [String(d.id), d]));
    this._diffClients(clients, apById);
    this._diffAps(devices);
    this._updateDevices(clients, devices, apById);
  }

  _diffClients(clients, apById) {
    const now = new Set(clients.filter((c) => c.connected).map((c) => String(c.mac_address)));
    const wasEmpty = this.connectedMacs.size === 0;

    for (const c of clients) {
      if (!c.connected) continue;
      const mac = String(c.mac_address);
      const apId = String(c.device_id);
      const tokens = this._clientTokens(c, apById);
      if (!this.connectedMacs.has(mac)) {
        this._trigClientConnected.trigger(tokens).catch(this.error);
      } else if (this.clientAp.has(mac) && this.clientAp.get(mac) !== apId) {
        this._trigClientRoamed.trigger(tokens).catch(this.error); // still up, different AP
      }
      this.clientAp.set(mac, apId);
      this.clientMeta.set(mac, tokens); // remembered so a disconnect still has name/ssid/ap
    }

    for (const mac of this.connectedMacs) {
      if (!now.has(mac)) {
        this._trigClientDisconnected.trigger(this.clientMeta.get(mac) || { name: mac, mac, ssid: '', ap: '' }).catch(this.error);
        this.clientAp.delete(mac);
        this.clientMeta.delete(mac);
      }
    }

    // first-in / last-out (skip the very first poll so a restart doesn't fire spuriously)
    if (!this._primed) {
      this._primed = true;
    } else if (wasEmpty && now.size > 0) {
      this._trigFirstClient.trigger().catch(this.error);
    } else if (!wasEmpty && now.size === 0) {
      this._trigLastClient.trigger().catch(this.error);
    }

    this.connectedMacs = now;
  }

  _diffAps(devices) {
    for (const d of devices) {
      const id = String(d.id);
      const was = this.apOnline.get(id);
      if (was !== undefined && was !== d.connected) {
        const card = d.connected ? this._trigApOnline : this._trigApOffline;
        card.trigger({ name: d.hostname || id }).catch(this.error);
      }
      this.apOnline.set(id, d.connected);
    }
  }

  _updateDevices(clients, devices, apById) {
    const clientByMac = new Map(clients.map((c) => [String(c.mac_address), c]));

    let wifiDriver;
    let apDriver;
    try {
      wifiDriver = this.homey.drivers.getDriver('wifi-client');
      apDriver = this.homey.drivers.getDriver('access-point');
    } catch (e) {
      // Drivers not initialized yet (early startup) — skip this cycle; flow triggers still fire.
      return;
    }

    for (const dev of wifiDriver.getDevices()) {
      const mac = String(dev.getData().id);
      const c = clientByMac.get(mac);
      const connected = !!(c && c.connected);
      const prev = dev.getCapabilityValue('connected');
      this._setCap(dev, 'connected', connected);
      if (typeof prev === 'boolean' && prev !== connected) {
        const card = connected ? this._trigWifiOnline : this._trigWifiOffline;
        card.trigger(dev).catch(this.error);
      }
      if (c) {
        const ap = apById.get(String(c.device_id));
        this._setCap(dev, 'ssid', c.ssid || '');
        this._setCap(dev, 'access_point', ap ? (ap.hostname || '') : '');
        this._setCap(dev, 'client_ip', c.ip_address || '');
      }
    }

    const countByAp = new Map();
    for (const c of clients) {
      if (!c.connected) continue;
      const k = String(c.device_id);
      countByAp.set(k, (countByAp.get(k) || 0) + 1);
    }
    for (const dev of apDriver.getDevices()) {
      const id = String(dev.getData().id);
      const ap = apById.get(id);
      if (!ap) continue;
      const count = countByAp.get(id) || ap.active_clients || 0;
      const prevCount = dev.getCapabilityValue('n_clients');
      this._setCap(dev, 'connected', !!ap.connected);
      this._setCap(dev, 'n_clients', count);
      this._setCap(dev, 'client_ip', ap.ip_address || '');
      if (typeof prevCount === 'number' && prevCount !== count) {
        this._trigApClientsChanged.trigger(dev, { count }).catch(this.error);
      }
    }
  }

  // Only write a capability when it actually changed — avoids an RPC to Homey core every poll.
  _setCap(dev, cap, value) {
    if (dev.getCapabilityValue(cap) !== value) dev.setCapabilityValue(cap, value).catch(() => {});
  }

  _clientTokens(c, apById) {
    const ap = apById && apById.get(String(c.device_id));
    return {
      name: c.hostname || String(c.mac_address),
      mac: String(c.mac_address),
      ssid: c.ssid || '',
      ap: ap ? (ap.hostname || '') : '',
    };
  }
}

module.exports = XiqApp;
