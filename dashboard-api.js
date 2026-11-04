// dashboard-api.js
// small http api for the website. it runs inside the same process as index.js so it can
// read the whitelist with firebase-admin and see which tenant bots are actually online.
//
// the website never talks to firestore directly, so you can lock firestore rules down
// completely (allow read, write: if false;). that matters because whitelist docs hold
// tokenenc (the encrypted customer bot token) and owner ids.

const crypto = require('crypto');
const express = require('express');
const cors = require('cors');

const DISCORD_API = 'https://discord.com/api/v10';
const ADMINISTRATOR = 0x8n;
const MANAGE_GUILD = 0x20n;

// any expiresat on/after 2100-01-01 (or lifetime: true on the doc) counts as a lifetime license.
// note: /whitelist and /extend reject values above 1e11, so use 4102444800 for lifetime.
const LIFETIME_THRESHOLD = 4102444800;

const DISCORD_CACHE_MS = 60 * 1000;
const SETTINGS_FIELDS = {
  prefix: { max: 5, allowSpaces: false },
  openmessage: { max: 2000, allowSpaces: true },
  closemessage: { max: 2000, allowSpaces: true },
};

const unixNow = () => Math.floor(Date.now() / 1000);
const isSnowflake = (v) => /^\d{17,20}$/.test(String(v));

function startDashboardApi({ db, running, port }) {
  const listenPort = port || Number(process.env.DASHBOARD_PORT) || 3001;
  const origins = (process.env.DASHBOARD_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);

  const app = express();
  app.use(cors({ origin: origins }));
  app.use(express.json({ limit: '16kb' }));

  /* ---------------- discord helpers ---------------- */

  const discordCache = new Map(); // sha256(token) -> { at, value }

  async function discordGet(path, token) {
    const res = await fetch(`${DISCORD_API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
    if (!res.ok) {
      const err = new Error(`discord ${res.status}`);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  async function getDiscordSession(token) {
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const hit = discordCache.get(key);
    if (hit && Date.now() - hit.at < DISCORD_CACHE_MS) return hit.value;

    const [user, guilds] = await Promise.all([discordGet('/users/@me', token), discordGet('/users/@me/guilds', token)]);
    const value = { user, guilds };

    if (discordCache.size > 1000) discordCache.delete(discordCache.keys().next().value);
    discordCache.set(key, { at: Date.now(), value });
    return value;
  }

  function avatarUrl(user) {
    if (user.avatar) return `https://cdn.discordapp.com/avatars/${user.id}/${user.avatar}.png?size=128`;
    const index = Number((BigInt(user.id) >> 22n) % 6n);
    return `https://cdn.discordapp.com/embed/avatars/${index}.png`;
  }

  const canManage = (guild) =>
    guild.owner === true || (BigInt(guild.permissions || '0') & (ADMINISTRATOR | MANAGE_GUILD)) !== 0n;

  /* ---------------- auth middleware ---------------- */

  async function auth(req, res, next) {
    const header = req.headers.authorization || '';
    const token = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
    if (!token) return res.status(401).json({ error: 'not logged in' });

    try {
      req.discord = await getDiscordSession(token);
      next();
    } catch (err) {
      if (err.status === 401) return res.status(401).json({ error: 'session expired, log in again' });
      if (err.status === 429) return res.status(429).json({ error: 'discord is rate limiting us, try again shortly' });
      console.error('[dashboard] discord error:', err.message);
      res.status(502).json({ error: 'could not reach discord' });
    }
  }

  /* ---------------- license logic (mirrors index.js reconcile) ---------------- */

  async function loadBlacklistedIds(licenses) {
    const ids = new Set();
    licenses.forEach((lic, guildId) => {
      ids.add(guildId);
      if (lic.ownerid) ids.add(lic.ownerid);
    });
    if (ids.size === 0) return new Set();
    const snaps = await db.getAll(...[...ids].map((id) => db.collection('blacklist').doc(id)));
    return new Set(snaps.filter((s) => s.exists).map((s) => s.id));
  }

  function normalize(id, data) {
    const rawOwner = data.ownerid ?? data.ownerId ?? data.owner_id ?? data.owner ?? '';
    return { ...data, guildid: id, ownerid: String(rawOwner).replace(/\D/g, '') };
  }

  // same order of checks as reconcile() in index.js: blacklisted > expired > running
  function licenseView(id, lic, blacklist, now) {
    const lifetime = lic.lifetime === true || Number(lic.expiresat) >= LIFETIME_THRESHOLD;
    const expiresat = Number(lic.expiresat) || 0;

    let status = 'active';
    if (blacklist.has(id) || (lic.ownerid && blacklist.has(lic.ownerid)) || lic.status === 'blacklisted') {
      status = 'blacklisted';
    } else if (!lifetime && expiresat <= now) {
      status = 'expired';
    } else if (lic.status === 'error') {
      status = 'error';
    }

    return { status, lifetime, expiresat, online: running.has(id) };
  }

  // finds every whitelisted server this discord user may see:
  // servers they own / administrate / manage, plus any license where they are the ownerid
  async function accessibleLicenses(session) {
    const { user, guilds } = session;
    const guildById = new Map(guilds.map((g) => [g.id, g]));
    const manageable = guilds.filter(canManage).map((g) => g.id);

    const licenses = new Map();

    if (manageable.length > 0) {
      const snaps = await db.getAll(...manageable.map((id) => db.collection('whitelist').doc(id)));
      snaps.forEach((s) => s.exists && licenses.set(s.id, normalize(s.id, s.data())));
    }

    const owned = await db.collection('whitelist').where('ownerid', '==', user.id).get();
    owned.forEach((s) => licenses.set(s.id, normalize(s.id, s.data())));

    return { licenses, guildById };
  }

  /* ---------------- routes ---------------- */

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  app.get('/api/me', auth, async (req, res) => {
    try {
      const { user } = req.discord;
      const { licenses, guildById } = await accessibleLicenses(req.discord);
      const blacklist = await loadBlacklistedIds(licenses);
      const now = unixNow();

      const servers = await Promise.all(
        [...licenses.entries()].map(async ([id, lic]) => {
          const view = licenseView(id, lic, blacklist, now);
          const guild = guildById.get(id);

          let openTickets = null;
          if (view.status === 'active' || view.status === 'error') {
            try {
              const agg = await db
                .collection('tickets')
                .where('guildid', '==', id)
                .where('status', '==', 'open')
                .count()
                .get();
              openTickets = agg.data().count;
            } catch (err) {
              console.warn(`[dashboard] ticket count failed for ${id}: ${err.message}`);
            }
          }

          return {
            id,
            name: guild?.name || `server ${id.slice(0, 6)}`,
            icon: guild?.icon ? `https://cdn.discordapp.com/icons/${id}/${guild.icon}.png?size=128` : null,
            role: lic.ownerid === user.id ? 'license owner' : 'server manager',
            openTickets,
            ...view,
          };
        })
      );

      servers.sort((a, b) => a.name.localeCompare(b.name));

      res.json({
        user: {
          id: user.id,
          username: user.username,
          displayName: user.global_name || user.username,
          avatarUrl: avatarUrl(user),
        },
        servers,
        serverTime: now,
      });
    } catch (err) {
      console.error('[dashboard] /api/me failed:', err);
      res.status(500).json({ error: 'could not load your servers' });
    }
  });

  // loads one license and makes sure this user may manage it
  async function serverAccess(req, res, next) {
    const id = req.params.id;
    if (!isSnowflake(id)) return res.status(400).json({ error: 'invalid server id' });

    try {
      const snap = await db.collection('whitelist').doc(id).get();
      if (!snap.exists) return res.status(404).json({ error: 'that server is not whitelisted' });

      const lic = normalize(id, snap.data());
      const guild = req.discord.guilds.find((g) => g.id === id);
      const allowed = lic.ownerid === req.discord.user.id || (guild && canManage(guild));
      if (!allowed) return res.status(403).json({ error: 'you do not manage this server' });

      const blacklist = await loadBlacklistedIds(new Map([[id, lic]]));
      req.license = { id, lic, view: licenseView(id, lic, blacklist, unixNow()) };
      next();
    } catch (err) {
      console.error('[dashboard] access check failed:', err);
      res.status(500).json({ error: 'could not check access' });
    }
  }

  app.get('/api/servers/:id/settings', auth, serverAccess, async (req, res) => {
    try {
      const snap = await db.collection('settings').doc(req.license.id).get();
      const data = snap.exists ? snap.data() : {};
      const out = {};
      Object.keys(SETTINGS_FIELDS).forEach((k) => {
        out[k] = typeof data[k] === 'string' ? data[k] : '';
      });
      res.json(out);
    } catch (err) {
      console.error('[dashboard] settings read failed:', err);
      res.status(500).json({ error: 'could not load settings' });
    }
  });

  app.put('/api/servers/:id/settings', auth, serverAccess, async (req, res) => {
    const { status } = req.license.view;
    if (status === 'expired' || status === 'blacklisted') {
      return res.status(403).json({ error: `settings are locked while the license is ${status}` });
    }

    const patch = {};
    for (const [key, rule] of Object.entries(SETTINGS_FIELDS)) {
      if (req.body?.[key] === undefined) continue;
      const value = req.body[key];
      if (typeof value !== 'string') return res.status(400).json({ error: `${key} must be text` });
      const trimmed = value.trim();
      if (!trimmed) return res.status(400).json({ error: `${key} cannot be empty` });
      if (trimmed.length > rule.max) return res.status(400).json({ error: `${key} is too long (max ${rule.max})` });
      if (!rule.allowSpaces && /\s/.test(trimmed)) return res.status(400).json({ error: `${key} cannot contain spaces` });
      patch[key] = trimmed;
    }

    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'nothing to save' });

    try {
      await db.collection('settings').doc(req.license.id).set({ ...patch, updatedat: new Date() }, { merge: true });
      res.json({ ok: true, saved: patch });
    } catch (err) {
      console.error('[dashboard] settings write failed:', err);
      res.status(500).json({ error: 'could not save settings' });
    }
  });

  const server = app.listen(listenPort, () => console.log(`[dashboard] api listening on :${listenPort}`));
  return server;
}

module.exports = { startDashboardApi, LIFETIME_THRESHOLD };