// dashboard-api.js
// small http api for the website. it runs inside the same process as index.js so it can
// read the whitelist with firebase-admin and see which tenant bots are actually online.
//
// the website never talks to firestore directly, so you can lock firestore rules down
// completely (allow read, write: if false;). that matters because whitelist docs hold
// tokenenc (the encrypted customer bot token) and owner ids.

const crypto = require('crypto');
const zlib = require('zlib');
const express = require('express');
const cors = require('cors');
const { FieldValue } = require('firebase-admin/firestore');
const { buildStats, buildStaff, RANGES: STATS_RANGES, STAFF_RANGES } = require('./ticket-stats');
const { createModmailInstance, NOTE_MAX_LENGTH, DURATION_LIMITS } = require('./modmail');
const ai = require('./ai');
const metrics = require('./metrics');
const stripe = require('./stripe');
const { renewalNotice } = require('./license-notices');

const DISCORD_API = 'https://discord.com/api/v10';
// the discord app the website logs in with. this id is public, it is part of the login link.
const DISCORD_CLIENT_ID = (process.env.DISCORD_CLIENT_ID || '1538597283887718450').trim();
const ADMINISTRATOR = 0x8n;
const MANAGE_GUILD = 0x20n;

// any expiresat on/after 2100-01-01 (or lifetime: true on the doc) counts as a lifetime license.
// note: /whitelist and /extend reject values above 1e11, so use 4102444800 for lifetime.
const LIFETIME_THRESHOLD = 4102444800;

// the bot is off and the dashboard is read only
const LOCKED_STATUSES = new Set(['expired', 'blacklisted', 'disputed']);
const DISPUTE_ERROR = 'this license was cancelled because of a payment dispute. contact the developer immediately';

const DISCORD_CACHE_MS = 60 * 1000;
// mirrors defaultsettings in modmail.js so the form shows what the bot really uses
const DEFAULTS = {
  prefix: '?',
  presence: 'dm for help',
  status: 'dnd',
  openmessage: 'your ticket has been created. a staff member will respond shortly.',
  closemessage: 'your ticket has been closed. if you need further assistance, feel free to send another message.',
  blockmessage: 'you are currently blocked from using modmail.',
  subscribemessage: 'you have **subscribed to** notifications for this ticket.',
  unsubscribemessage: 'you have **unsubscribed from** notifications for this ticket.',
  scheduledclosemessage: 'this thread is scheduled to close',
  closeschedulingmessage: 'scheduled close is cancelled',
  ratings: 'off',
  ratingmessage: 'how did we do? rate your ticket from 1 to 5.',
  leavealert: 'on',
  typing: 'off',
  anonymous: 'off',
  anonymousname: 'staff team',
  messagecooldown: 0,
  minaccountage: 0,
  minservertime: 0,
  requiredroles: [],
  confirmticket: 'off',
  confirmmessage: 'you are about to open a ticket with the staff team. do you want to continue?',
  autoclose: 0,
  topics: 'off',
  topicprompt: 'what is your ticket about?',
  topiclist: [],
  paused: 'off',
  pausemessage: 'we are not taking new tickets right now. please try again later.',
  awayhours: '',
  timezone: 'UTC',
  awaymessage: 'our staff are away right now. we will reply when we are back.',
  reminder: 0,
  remindermessage: 'this ticket is still waiting for a staff reply.',
  channelname: 'username',
  maxtickets: 0,
  confirmemoji: '\u2705',
  notsentemoji: '\u274c',
  modcategoryid: '',
  modroleid: '',
  modmaillogchannelid: '',
  imagelogchannelid: '',
  staffroles: [],
  colors: { mod: 0xba68c8, user: 0x64b5f6, alert: 0xbac0e6 },
};

// type: text (required text) | emoji (text, may be empty) | enum | id (snowflake, may be empty) | idlist
//       | seconds (whole number of seconds, 0 = off, otherwise within DURATION_LIMITS from modmail.js)
const SETTINGS_FIELDS = {
  prefix: { type: 'text', max: 5, allowSpaces: false },
  presence: { type: 'text', max: 128, allowSpaces: true },
  status: { type: 'enum', values: ['online', 'idle', 'dnd'] },
  openmessage: { type: 'text', max: 2000, allowSpaces: true },
  closemessage: { type: 'text', max: 2000, allowSpaces: true },
  blockmessage: { type: 'text', max: 2000, allowSpaces: true },
  subscribemessage: { type: 'text', max: 2000, allowSpaces: true },
  unsubscribemessage: { type: 'text', max: 2000, allowSpaces: true },
  scheduledclosemessage: { type: 'text', max: 2000, allowSpaces: true },
  closeschedulingmessage: { type: 'text', max: 2000, allowSpaces: true },
  ratings: { type: 'enum', values: ['on', 'off'] },
  ratingmessage: { type: 'text', max: 2000, allowSpaces: true },
  leavealert: { type: 'enum', values: ['on', 'off'] },
  typing: { type: 'enum', values: ['on', 'off'] },
  anonymous: { type: 'enum', values: ['on', 'off'] }, // auto-anonymous ?r and saved messages
  anonymousname: { type: 'text', max: 80, allowSpaces: true },
  // security: checked when a dm would open a new ticket (the cooldown applies to every dm)
  messagecooldown: { type: 'seconds' },
  minaccountage: { type: 'seconds' },
  minservertime: { type: 'seconds' },
  requiredroles: { type: 'idlist', max: 25 },
  confirmticket: { type: 'enum', values: ['on', 'off'] },
  confirmmessage: { type: 'text', max: 2000, allowSpaces: true },
  autoclose: { type: 'seconds' },
  topics: { type: 'enum', values: ['on', 'off'] },
  topicprompt: { type: 'text', max: 2000, allowSpaces: true },
  topiclist: { type: 'topics', max: 10 }, // [{ id, name, description, emoji, categoryid, message }]
  paused: { type: 'enum', values: ['on', 'off'] },
  pausemessage: { type: 'text', max: 2000, allowSpaces: true },
  awayhours: { type: 'hours' }, // "HH:MM-HH:MM", empty is off
  timezone: { type: 'timezone' }, // IANA name like Europe/London
  awaymessage: { type: 'text', max: 2000, allowSpaces: true },
  reminder: { type: 'seconds' },
  remindermessage: { type: 'text', max: 2000, allowSpaces: true },
  channelname: { type: 'enum', values: ['username', 'userid', 'number'] },
  maxtickets: { type: 'count', max: 500 }, // 0 is no limit
  confirmemoji: { type: 'emoji', max: 64 },
  notsentemoji: { type: 'emoji', max: 64 },
  modcategoryid: { type: 'id' },
  modroleid: { type: 'id' },
  modmaillogchannelid: { type: 'id' },
  imagelogchannelid: { type: 'id' },
  staffroles: { type: 'idlist', max: 25 },
};
const COLOR_KEYS = ['mod', 'user', 'alert'];

// what can be given out on the permissions page. bot is restart and kick.
const PERMISSIONS = ['stats', 'settings', 'messages', 'titles', 'notes', 'blocklist', 'logs', 'status', 'bot', 'permissions'];

const colorToHex = (n) => `#${(Number(n) >>> 0).toString(16).padStart(6, '0').slice(-6)}`;
const hexToColor = (h) => parseInt(String(h).replace('#', ''), 16);
const isHex = (v) => typeof v === 'string' && /^#?[0-9a-f]{6}$/i.test(v.trim());

// discord user ids allowed to use the whitelist / blacklist panel (checked server-side on every request).
// override with DASHBOARD_ADMIN_IDS=id1,id2 in .env
const ADMIN_IDS = new Set(
  (process.env.DASHBOARD_ADMIN_IDS || '1112485774345113671')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
);

// same format as encrypt() in index.js (aes-256-gcm, iv:tag:data in base64) so the bot can decrypt it
function encryptToken(plain) {
  const key = Buffer.from(process.env.ENCRYPTION_KEY || '', 'hex');
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY must be 64 hex chars (32 bytes).');
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, enc].map((b) => b.toString('base64')).join(':');
}

// reverse of encryptToken, used to restart a customer bot from the dashboard
function decryptToken(payload) {
  const key = Buffer.from(process.env.ENCRYPTION_KEY || '', 'hex');
  if (key.length !== 32) throw new Error('ENCRYPTION_KEY must be 64 hex chars (32 bytes).');
  const [iv, tag, enc] = payload.split(':').map((p) => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

// names the bot already uses as commands. a saved message with one of these names would never run.
const RESERVED_NAMES = new Set([
  'reply', 'r', 'close', 'edit', 'delete', 'rename', 'category', 'transfer', 'sub', 'subscribe',
  'viewmessage', 'preview', 'contact', 'log', 'logs', 'block', 'unblock', 'setcategory', 'setprefix',
  'status', 'config', 'message', 'messages', 'listmessages', 'removemessage', 'deletemessage', 'title',
]);
const NAME_OK = /^[^\s/\\]{1,64}$/;

const unixNow = () => Math.floor(Date.now() / 1000);
const isSnowflake = (v) => /^\d{17,20}$/.test(String(v));

function startDashboardApi({ db, running, support = null, port }) {
  metrics.start(db);

  // the main (support) server runs on the control bot and has no whitelist doc, so it is treated as a lifetime license
  const SUPPORT_ID = String(support?.guildId || process.env.SUPPORT_GUILD_ID || '').trim();
  const isSupport = (id) => Boolean(SUPPORT_ID) && id === SUPPORT_ID;
  const supportLicense = () => ({ guildid: SUPPORT_ID, ownerid: '', lifetime: true, expiresat: LIFETIME_THRESHOLD, status: 'active' });
  const instanceFor = (id) => (isSupport(id) ? support?.instance ?? null : running.get(id)?.instance ?? null);
  const clientFor = (id) => instanceFor(id)?.client ?? null;

  // sets the bot's discord status and custom text right now (discord.js ActivityType.Custom is 4)
  function applyPresence(id, s) {
    const client = clientFor(id);
    if (!client?.user || client.ws?.status !== 0) return false;
    try {
      client.user.setPresence({
        status: ['online', 'idle', 'dnd'].includes(s.status) ? s.status : 'dnd',
        activities: [{ name: 'custom', type: 4, state: s.presence || 'dm for help' }],
      });
      return true;
    } catch (err) {
      console.warn(`[dashboard] could not set presence for ${id}: ${err.message}`);
      return false;
    }
  }

  const listenPort = port || Number(process.env.DASHBOARD_PORT) || 3001;
  // sites allowed to call this api (set DASHBOARD_ORIGIN in .env, comma separated, e.g. https://modmail.online)
  const origins = (process.env.DASHBOARD_ORIGIN || 'http://localhost:5173')
    .split(',')
    .map((s) => s.trim().replace(/\/+$/, ''))
    .filter(Boolean);
  console.log(`[dashboard] allowed origins: ${origins.join(', ')}`);

  const app = express();
  app.disable('x-powered-by');
  app.use(
    cors({
      origin: (origin, callback) => {
        if (!origin || origins.includes(origin)) return callback(null, true);
        console.warn(`[dashboard] blocked request from ${origin}. add it to DASHBOARD_ORIGIN.`);
        callback(null, false);
      },
    })
  );

  // the api only listens on this machine, so every visitor arrives through the cloudflare tunnel
  function clientIp(req) {
    const socketIp = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
    const local = socketIp === '127.0.0.1' || socketIp === '::1';
    return (local && req.headers['cf-connecting-ip']) || socketIp;
  }

  const ipLimited = makeLimiter(240, 60 * 1000);
  // logins discord has to check. a real visitor needs about one a minute, and every bot shares this ip,
  // so a flood of fake tokens must never reach discord.
  const loginLookupLimited = makeLimiter(30, 60 * 1000);

  app.use((req, res, next) => {
    if (!ipLimited(clientIp(req))) return next();
    res.set('Retry-After', '60');
    res.status(429).json({ error: 'too many requests, wait a minute and try again' });
  });

  app.use((req, _res, next) => {
    if (req.path.startsWith('/api/')) metrics.addrequest();
    next();
  });

  // stripe signs the exact bytes it sends, so this one route has to run before the body is parsed
  app.post('/api/stripe/webhook', express.raw({ type: () => true, limit: '256kb' }), (req, res) => handleStripeEvent(req, res));

  // the bot profile route carries an avatar and a banner as base64, everything else stays small
  const smallJson = express.json({ limit: '16kb' });
  const imageJson = express.json({ limit: '24mb' });
  app.use((req, res, next) => (/^\/api\/servers\/\d+\/profile$/.test(req.path) ? imageJson : smallJson)(req, res, next));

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

  async function getDiscordSession(token, ip) {
    const key = crypto.createHash('sha256').update(token).digest('hex');
    const hit = discordCache.get(key);
    if (hit && Date.now() - hit.at < DISCORD_CACHE_MS) return hit.value;
    if (loginLookupLimited(ip)) throw Object.assign(new Error('too many logins'), { status: 429 });

    // discord answers these routes for a token from any app, so a login made for another site must be refused here
    const grant = await discordGet('/oauth2/@me', token);
    if (grant.application?.id !== DISCORD_CLIENT_ID) throw Object.assign(new Error('token from another app'), { status: 401 });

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
      req.discord = await getDiscordSession(token, clientIp(req));
      next();
    } catch (err) {
      if (err.status === 401) return res.status(401).json({ error: 'session expired, log in again' });
      if (err.status === 429) return res.status(429).json({ error: 'too many requests, wait a minute and try again' });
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
    } else if (lic.disputed) {
      status = 'disputed';
    } else if (!lifetime && expiresat <= now) {
      status = 'expired';
    } else if (lic.status === 'error') {
      status = 'error';
    }

    return { status, lifetime, expiresat, online: isSupport(id) ? Boolean(support?.instance) : running.has(id) };
  }

  // finds every whitelisted server this discord user may see:
  // servers they own / administrate / manage, plus any license where they are the ownerid
  async function accessibleLicenses(session) {
    const { user, guilds } = session;
    const guildById = new Map(guilds.map((g) => [g.id, g]));
    const manageable = guilds.filter(canManage).map((g) => g.id);

    const licenses = new Map();

    // the servers they manage and the licenses they own are looked up together
    const [managed, owned] = await Promise.all([
      manageable.length > 0 ? db.getAll(...manageable.map((id) => db.collection('whitelist').doc(id))) : [],
      db.collection('whitelist').where('ownerid', '==', user.id).get(),
    ]);
    managed.forEach((s) => s.exists && licenses.set(s.id, normalize(s.id, s.data())));
    owned.forEach((s) => licenses.set(s.id, normalize(s.id, s.data())));

    // the main server behaves like a whitelisted one for the people who manage it (and panel admins)
    if (SUPPORT_ID && !licenses.has(SUPPORT_ID)) {
      const guild = guildById.get(SUPPORT_ID);
      if ((guild && canManage(guild)) || (await isPanelAdmin(user.id))) licenses.set(SUPPORT_ID, supportLicense());
    }

    // servers this person has no discord permissions on, but may have been given access to.
    // only servers with a running bot can look up a member's roles.
    const shared = guilds.filter((g) => !licenses.has(g.id) && (running.has(g.id) || isSupport(g.id))).map((g) => g.id);
    const perms = new Map();
    await Promise.all(
      [...licenses.entries()].map(async ([id, lic]) => perms.set(id, await permsFor(id, lic, session)))
    );
    if (shared.length > 0) {
      const snaps = await db.getAll(...shared.map((id) => db.collection('whitelist').doc(id)));
      await Promise.all(
        snaps.map(async (s) => {
          if (!s.exists && !isSupport(s.id)) return;
          const lic = s.exists ? normalize(s.id, s.data()) : supportLicense();
          const given = await permsFor(s.id, lic, session);
          if (given.size === 0) return;
          licenses.set(s.id, lic);
          perms.set(s.id, given);
        })
      );
    }

    return { licenses, guildById, perms };
  }

  // serverperms/{guildId}: { users: { id: [permission] }, roles: { id: [permission] } }
  const grantsCache = new Map(); // guildId -> { at, value }

  async function loadGrants(id, fresh = false) {
    const hit = grantsCache.get(id);
    if (!fresh && hit && Date.now() - hit.at < 30 * 1000) return hit.value;
    const data = (await db.collection('serverperms').doc(id).get()).data() || {};
    const value = { users: data.users || {}, roles: data.roles || {} };
    if (grantsCache.size > 2000) grantsCache.clear();
    grantsCache.set(id, { at: Date.now(), value });
    return value;
  }

  // everything this person may do on one server's dashboard. an empty set means no access at all.
  async function permsFor(id, lic, { user, guilds }) {
    const guild = guilds.find((g) => g.id === id);
    if (lic?.ownerid === user.id || guild?.owner === true) return new Set(PERMISSIONS);
    // the bot's owners get everything on any server they are in
    if ((guild || isSupport(id)) && (await isPanelAdmin(user.id))) return new Set(PERMISSIONS);

    // anyone given access has to still be in the server
    if (!guild) return new Set();
    const perms = new Set(canManage(guild) ? PERMISSIONS.filter((p) => p !== 'permissions') : []);

    const { users, roles } = await loadGrants(id);
    (users[user.id] || []).forEach((p) => perms.add(p));

    const roleIds = Object.keys(roles);
    if (roleIds.length > 0) {
      const member = await clientFor(id)?.guilds?.cache?.get(id)?.members?.fetch(user.id).catch(() => null);
      roleIds.filter((r) => member?.roles?.cache?.has(r)).forEach((r) => roles[r].forEach((p) => perms.add(p)));
    }
    return perms;
  }

  function needs(...names) {
    return (req, res, next) => {
      if (names.some((p) => req.perms.has(p))) return next();
      res.status(403).json({ error: 'you do not have permission to do that' });
    };
  }

  /* ---------------- routes ---------------- */

  app.get('/api/health', (_req, res) => res.json({ ok: true }));

  // the numbers on the login page, so no login is needed. the totals are read at most once a minute.
  const PUBLIC_STATS_MS = 60 * 1000;
  let publicTotals = null; // { at, messages, apiRequests }

  app.get('/api/public/stats', async (_req, res) => {
    try {
      if (!publicTotals || Date.now() - publicTotals.at > PUBLIC_STATS_MS) {
        const data = (await db.collection('stats').doc('public_metrics').get()).data() || {};
        publicTotals = { at: Date.now(), messages: Number(data.messagesLogged) || 0, apiRequests: Number(data.apiRequests) || 0 };
      }
      res.json({
        servers: running.size + (support?.instance ? 1 : 0),
        messages: publicTotals.messages,
        apiRequests: publicTotals.apiRequests,
      });
    } catch (err) {
      console.error('[dashboard] public stats failed:', err.message);
      res.status(500).json({ error: 'could not load stats' });
    }
  });

  app.get('/api/me', auth, async (req, res) => {
    try {
      const { user } = req.discord;
      const { licenses, guildById, perms } = await accessibleLicenses(req.discord);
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

          // the bot knows the banner even when this person is not in the server
          const banner = guild?.banner ?? clientFor(id)?.guilds?.cache?.get(id)?.banner;

          return {
            id,
            name: guild?.name || `server ${id.slice(0, 6)}`,
            icon: guild?.icon ? `https://cdn.discordapp.com/icons/${id}/${guild.icon}.png?size=128` : null,
            banner: banner ? `https://cdn.discordapp.com/banners/${id}/${banner}.png?size=1024` : null,
            role: isSupport(id) ? 'main' : lic.ownerid === user.id ? 'owner' : guild && canManage(guild) ? 'manager' : 'granted',
            perms: [...perms.get(id)],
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
          isAdmin: await isPanelAdmin(user.id),
          isPrimary: ADMIN_IDS.has(user.id),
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
      if (!snap.exists && !isSupport(id)) return res.status(404).json({ error: 'that server is not whitelisted' });

      const lic = snap.exists ? normalize(id, snap.data()) : supportLicense();
      req.perms = await permsFor(id, lic, req.discord);
      if (req.perms.size === 0) return res.status(403).json({ error: 'you do not manage this server' });

      const blacklist = await loadBlacklistedIds(new Map([[id, lic]]));
      req.license = { id, lic, view: licenseView(id, lic, blacklist, unixNow()) };
      next();
    } catch (err) {
      console.error('[dashboard] access check failed:', err);
      res.status(500).json({ error: 'could not check access' });
    }
  }

  // these roles decide who is staff in the bot, so manage server alone must not be able to change them
  async function canChangeStaff(req) {
    const { user, guilds } = req.discord;
    const { id, lic } = req.license;
    const guild = guilds.find((g) => g.id === id);
    if (lic.ownerid === user.id || guild?.owner === true) return true;
    if ((BigInt(guild?.permissions || '0') & ADMINISTRATOR) !== 0n) return true;
    return (Boolean(guild) || isSupport(id)) && isPanelAdmin(user.id);
  }

  const sameIds = (a, b) => [...(a || [])].sort().join() === [...(b || [])].sort().join();

  app.get('/api/servers/:id/settings', auth, serverAccess, needs('settings'), async (req, res) => {
    try {
      const snap = await db.collection('settings').doc(req.license.id).get();
      const data = snap.exists ? snap.data() : {};
      const out = {};
      for (const [key, rule] of Object.entries(SETTINGS_FIELDS)) {
        if (rule.type === 'idlist') {
          out[key] = Array.isArray(data[key]) ? data[key].map(String) : [];
        } else if (rule.type === 'seconds' || rule.type === 'count') {
          out[key] = Number.isInteger(data[key]) ? data[key] : DEFAULTS[key];
        } else if (rule.type === 'topics') {
          out[key] = Array.isArray(data[key]) ? data[key] : [];
        } else {
          out[key] = typeof data[key] === 'string' ? data[key] : DEFAULTS[key];
        }
      }
      out.colors = {};
      COLOR_KEYS.forEach((k) => {
        const n = data.colors?.[k];
        out.colors[k] = colorToHex(typeof n === 'number' ? n : DEFAULTS.colors[k]);
      });
      // read only: the allowed range for each duration, in seconds
      out.durationlimits = DURATION_LIMITS;
      res.json(out);
    } catch (err) {
      console.error('[dashboard] settings read failed:', err);
      res.status(500).json({ error: 'could not load settings' });
    }
  });

  app.put('/api/servers/:id/settings', auth, serverAccess, needs('settings'), async (req, res) => {
    const { status } = req.license.view;
    if (LOCKED_STATUSES.has(status)) {
      return res.status(403).json({ error: `settings are locked while the license is ${status}` });
    }

    const body = req.body || {};
    const patch = {};
    const bad = (msg) => res.status(400).json({ error: msg });

    for (const [key, rule] of Object.entries(SETTINGS_FIELDS)) {
      if (body[key] === undefined) continue;
      const value = body[key];

      if (rule.type === 'idlist') {
        if (!Array.isArray(value)) return bad(`${key} must be a list`);
        const ids = [...new Set(value.map((v) => String(v).trim()).filter(Boolean))];
        if (ids.length > rule.max) return bad(`${key} has too many entries (max ${rule.max})`);
        if (!ids.every(isSnowflake)) return bad(`${key} must only contain discord ids`);
        patch[key] = ids;
        continue;
      }

      if (rule.type === 'seconds') {
        const [min, max] = DURATION_LIMITS[key];
        if (!Number.isInteger(value) || value < 0) return bad(`${key} must be a whole number of seconds`);
        if (value !== 0 && (value < min || value > max)) return bad(`${key} must be 0 (off) or between ${min} and ${max} seconds`);
        patch[key] = value;
        continue;
      }

      if (rule.type === 'count') {
        if (!Number.isInteger(value) || value < 0 || value > rule.max) return bad(`${key} must be a whole number from 0 to ${rule.max}`);
        patch[key] = value;
        continue;
      }

      // each topic is shown in a discord menu, so its name and emoji must be ones discord accepts
      if (rule.type === 'topics') {
        if (!Array.isArray(value)) return bad('topics must be a list');
        if (value.length > rule.max) return bad(`you can have up to ${rule.max} topics`);
        const topics = [];
        for (const t of value) {
          const name = typeof t?.name === 'string' ? t.name.trim() : '';
          const emoji = typeof t?.emoji === 'string' ? t.emoji.trim() : '';
          const categoryid = typeof t?.categoryid === 'string' ? t.categoryid.trim() : '';
          const message = typeof t?.message === 'string' ? t.message.trim() : '';
          const description = typeof t?.description === 'string' ? t.description.trim() : '';
          if (description.length > 100) return bad(`the description for ${name} is too long (max 100)`);
          if (!name || name.length > 50) return bad('every topic needs a name of up to 50 characters');
          if (emoji && !/^<a?:\w{2,32}:\d{17,21}>$/.test(emoji) && (emoji.length > 16 || /[\s\w]/.test(emoji))) return bad(`the emoji for ${name} is not a single emoji`);
          if (categoryid && !isSnowflake(categoryid)) return bad(`the category for ${name} must be a discord id`);
          if (message.length > 2000) return bad(`the message for ${name} is too long (max 2000)`);
          const id = typeof t?.id === 'string' && /^[a-z0-9]{1,20}$/.test(t.id) ? t.id : crypto.randomBytes(4).toString('hex');
          topics.push({ id, name, description, emoji, categoryid, message });
        }
        if (new Set(topics.map((t) => t.id)).size !== topics.length) return bad('two topics have the same id');
        patch[key] = topics;
        continue;
      }

      if (typeof value !== 'string') return bad(`${key} must be text`);
      const trimmed = value.trim();

      if (rule.type === 'hours') {
        const ok = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(trimmed) && trimmed.slice(0, 5) !== trimmed.slice(6);
        if (trimmed && !ok) return bad('away hours must look like 22:00-08:00');
        patch[key] = trimmed;
        continue;
      }
      if (rule.type === 'timezone') {
        try {
          new Intl.DateTimeFormat('en-GB', { timeZone: trimmed || 'UTC' });
        } catch {
          return bad('unknown time zone, use a name like Europe/London');
        }
        patch[key] = trimmed || 'UTC';
        continue;
      }

      if (rule.type === 'id') {
        if (trimmed && !isSnowflake(trimmed)) return bad(`${key} must be a discord id`);
        patch[key] = trimmed;
      } else if (rule.type === 'enum') {
        if (!rule.values.includes(trimmed)) return bad(`${key} must be one of: ${rule.values.join(', ')}`);
        patch[key] = trimmed;
      } else if (rule.type === 'emoji') {
        if (trimmed.length > rule.max) return bad(`${key} is too long`);
        if (/\s/.test(trimmed)) return bad(`${key} cannot contain spaces`);
        patch[key] = trimmed; // empty is allowed and turns the reaction off
      } else {
        if (!trimmed) return bad(`${key} cannot be empty`);
        if (trimmed.length > rule.max) return bad(`${key} is too long (max ${rule.max})`);
        if (!rule.allowSpaces && /\s/.test(trimmed)) return bad(`${key} cannot contain spaces`);
        patch[key] = trimmed;
      }
    }

    if (body.colors !== undefined) {
      if (typeof body.colors !== 'object' || body.colors === null) return bad('colors must be an object');
      const colors = {};
      for (const k of COLOR_KEYS) {
        if (body.colors[k] === undefined) continue;
        if (!isHex(body.colors[k])) return bad(`${k} color must be a hex code like #ba68c8`);
        colors[k] = hexToColor(body.colors[k]);
      }
      if (Object.keys(colors).length) patch.colors = colors; // merge:true keeps untouched colors
    }

    if (Object.keys(patch).length === 0) return bad('nothing to save');
    if (patch.status !== undefined || patch.presence !== undefined) patch.presenceset = true;

    try {
      const before = (await db.collection('settings').doc(req.license.id).get()).data() || {};

      // the form sends every field on each save, so only a real change counts
      const staffChanged =
        (patch.modroleid !== undefined && patch.modroleid !== (before.modroleid ?? DEFAULTS.modroleid)) ||
        (patch.staffroles !== undefined && !sameIds(patch.staffroles, before.staffroles));
      if (staffChanged && !(await canChangeStaff(req))) {
        return res.status(403).json({ error: 'only administrators can change the staff roles' });
      }

      await db.collection('settings').doc(req.license.id).set({ ...patch, updatedat: new Date() }, { merge: true });
      // topics are objects, so list items are compared as json; the log only shows the first 80 characters
      const full = (v) => (Array.isArray(v) ? v.map((x) => (x && typeof x === 'object' ? x.name ?? JSON.stringify(x) : x)).join(', ') : String(v ?? ''));
      const same = (a, b) => JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
      const changes = [];
      for (const [key, value] of Object.entries(patch)) {
        if (key === 'colors' || key === 'presenceset') continue;
        const old =
          typeof before[key] === 'string' || typeof before[key] === 'number' || Array.isArray(before[key]) ? before[key] : DEFAULTS[key];
        if (!same(old, value)) changes.push({ field: key, from: full(old).slice(0, 80), to: full(value).slice(0, 80) });
      }
      if (patch.colors) {
        for (const [k, n] of Object.entries(patch.colors)) {
          const old = typeof before.colors?.[k] === 'number' ? before.colors[k] : DEFAULTS.colors[k];
          if (old !== n) changes.push({ field: `colors.${k}`, from: colorToHex(old), to: colorToHex(n) });
        }
      }
      if (patch.status !== undefined || patch.presence !== undefined) {
        const merged = { ...before, ...patch };
        applyPresence(req.license.id, { status: merged.status ?? DEFAULTS.status, presence: merged.presence ?? DEFAULTS.presence });
      }
      if (changes.length) logAction(req.license.id, req, 'settings', `${changes.length} setting${changes.length === 1 ? '' : 's'} changed`, changes);
      res.json({ ok: true, saved: patch });
    } catch (err) {
      console.error('[dashboard] settings write failed:', err);
      res.status(500).json({ error: 'could not save settings' });
    }
  });

  /* ---------------- admin panel: whitelist / blacklist ---------------- */

  async function adminOnly(req, res, next) {
    try {
      if (!(await isPanelAdmin(req.discord.user.id))) return res.status(403).json({ error: 'not authorised' });
      next();
    } catch (err) {
      console.error('[dashboard] admin check failed:', err.message);
      res.status(500).json({ error: 'could not check access' });
    }
  }

  // only the admins from .env (DASHBOARD_ADMIN_IDS) can add or remove other panel users
  function primaryOnly(req, res, next) {
    if (!ADMIN_IDS.has(req.discord.user.id)) return res.status(403).json({ error: 'only primary admins can do that' });
    next();
  }

  // calls discord as a bot (used to validate a customer's token, never stored or logged)
  async function discordAsBot(path, token) {
    const r = await fetch(`${DISCORD_API}${path}`, { headers: { Authorization: `Bot ${token}` } });
    if (!r.ok) {
      const err = new Error(`discord ${r.status}`);
      err.status = r.status;
      throw err;
    }
    return r.json();
  }

  // firestore returns a Timestamp; a plain Date is accepted too
  const toUnix = (ts) =>
    ts && typeof ts.toMillis === 'function' ? Math.floor(ts.toMillis() / 1000) : ts instanceof Date ? Math.floor(ts.getTime() / 1000) : null;

  function checkExpires(value) {
    const expires = Number(value);
    if (!Number.isInteger(expires) || expires <= 0) return 'expires must be a unix timestamp in seconds';
    if (expires > 1e11) return 'expires looks like milliseconds, use unix seconds';
    if (expires <= unixNow()) return 'expires is in the past';
    return null;
  }

  // never returns tokenenc
  app.get('/api/admin/overview', auth, adminOnly, async (_req, res) => {
    try {
      const [wl, bl] = await Promise.all([db.collection('whitelist').get(), db.collection('blacklist').get()]);
      const blacklistIds = new Set(bl.docs.map((d) => d.id));
      const now = unixNow();

      const whitelist = wl.docs
        .map((d) => {
          const lic = normalize(d.id, d.data());
          return {
            guildid: d.id,
            name: clientFor(d.id)?.guilds?.cache?.get(d.id)?.name ?? null,
            ownerid: lic.ownerid,
            botid: lic.botid || null,
            transfers: Number(lic.transfers) || 0,
            lastreminder: toUnix(lic.lastreminderat),
            lasterror: lic.lasterror || null,
            ...licenseView(d.id, lic, blacklistIds, now),
          };
        })
        .sort((a, b) => a.expiresat - b.expiresat);

      const blacklist = bl.docs.map((d) => {
        const x = d.data();
        return { id: d.id, type: x.type || 'guild', reason: x.reason || '', addedby: x.addedby || null, addedat: toUnix(x.addedat) };
      });

      res.json({ whitelist, blacklist, serverTime: now });
    } catch (err) {
      console.error('[dashboard] admin overview failed:', err);
      res.status(500).json({ error: 'could not load the panel' });
    }
  });

  app.post('/api/admin/whitelist', auth, adminOnly, async (req, res) => {
    const bad = (msg) => res.status(400).json({ error: msg });
    const guildId = String(req.body?.guildId ?? '').trim();
    const ownerId = String(req.body?.ownerId ?? '').trim();
    const token = String(req.body?.token ?? '').trim();

    if (!isSnowflake(guildId) || !isSnowflake(ownerId)) return bad('guild id and user id must be valid discord ids');
    if (!token) return bad('bot token is required');
    const expiresError = checkExpires(req.body?.expires);
    if (expiresError) return bad(expiresError);
    const expires = Number(req.body.expires);

    const support = (process.env.SUPPORT_GUILD_ID || '').trim();
    if (support && guildId === support) return bad('that is your support server, it already runs on the control bot');

    try {
      const [g, o] = await db.getAll(db.collection('blacklist').doc(guildId), db.collection('blacklist').doc(ownerId));
      if (g.exists || o.exists) return bad('that server or owner is blacklisted');

      let me;
      try {
        me = await discordAsBot('/users/@me', token);
      } catch {
        return bad('that bot token is invalid');
      }

      let ownerUser;
      try {
        ownerUser = await discordAsBot(`/users/${ownerId}`, token);
      } catch {
        return bad('that user id is not a real user. make sure you copied the user id');
      }

      let warning = null;
      try {
        await discordAsBot(`/guilds/${guildId}`, token);
      } catch {
        warning = 'that bot is not in the server yet. it must be invited before it can run.';
      }

      const ref = db.collection('whitelist').doc(guildId);
      const existing = await ref.get();
      await ref.set({
        guildid: guildId,
        ownerid: ownerId,
        tokenenc: encryptToken(token),
        botid: me.id,
        expiresat: expires,
        status: 'active',
        renewalnoticefor: null,
        expirynoticefor: null,
        lasterror: null,
        addedby: req.discord.user.id,
        createdat: existing.exists ? existing.data().createdat ?? new Date() : new Date(),
        updatedat: new Date(),
      });

      audit(req, 'whitelist', `added ${guildId} (owner ${ownerId}, expires ${expires})`);
      res.json({ ok: true, botName: me.username, botId: me.id, ownerName: ownerUser.username, warning });
    } catch (err) {
      console.error('[dashboard] whitelist failed:', err.message);
      res.status(500).json({ error: 'could not whitelist that server' });
    }
  });

  app.put('/api/admin/whitelist/:id/expires', auth, adminOnly, async (req, res) => {
    const id = req.params.id;
    if (!isSnowflake(id)) return res.status(400).json({ error: 'invalid server id' });
    const expiresError = checkExpires(req.body?.expires);
    if (expiresError) return res.status(400).json({ error: expiresError });

    try {
      const ref = db.collection('whitelist').doc(id);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that server is not whitelisted' });
      await ref.set(
        {
          expiresat: Number(req.body.expires),
          status: 'active',
          renewalnoticefor: null,
          expirynoticefor: null,
          renewalnoticeforfailed: null,
          expirynoticeforfailed: null,
          updatedat: new Date(),
        },
        { merge: true }
      );
      audit(req, 'extend', `${id} now expires ${req.body.expires}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] extend failed:', err.message);
      res.status(500).json({ error: 'could not update the expiry' });
    }
  });

  app.delete('/api/admin/whitelist/:id', auth, adminOnly, async (req, res) => {
    const id = req.params.id;
    if (!isSnowflake(id)) return res.status(400).json({ error: 'invalid server id' });
    try {
      const ref = db.collection('whitelist').doc(id);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that server is not whitelisted' });
      await ref.delete();
      audit(req, 'unwhitelist', `removed ${id}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] unwhitelist failed:', err.message);
      res.status(500).json({ error: 'could not remove that server' });
    }
  });

  app.post('/api/admin/blacklist', auth, adminOnly, async (req, res) => {
    const id = String(req.body?.id ?? '').trim();
    const type = req.body?.type;
    const reason = String(req.body?.reason ?? '').trim().slice(0, 300) || 'no reason given';
    if (!isSnowflake(id)) return res.status(400).json({ error: 'id must be a valid discord id' });
    if (type !== 'guild' && type !== 'user') return res.status(400).json({ error: 'type must be server or user' });
    if (await isPanelAdmin(id)) return res.status(400).json({ error: 'you cannot blacklist a panel admin' });

    try {
      await db.collection('blacklist').doc(id).set({ type, reason, addedby: req.discord.user.id, addedat: new Date() });
      audit(req, 'blacklist', `${type} ${id}: ${reason}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] blacklist failed:', err.message);
      res.status(500).json({ error: 'could not blacklist that id' });
    }
  });

  app.delete('/api/admin/blacklist/:id', auth, adminOnly, async (req, res) => {
    const id = req.params.id;
    if (!isSnowflake(id)) return res.status(400).json({ error: 'invalid id' });
    try {
      const ref = db.collection('blacklist').doc(id);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that id is not blacklisted' });
      await ref.delete();
      audit(req, 'unblacklist', `removed ${id}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] unblacklist failed:', err.message);
      res.status(500).json({ error: 'could not remove that id' });
    }
  });

  /* ---------------- ticket logs (private, read through the api) ---------------- */
  // transcripts are gzipped firestore docs (transcripts/{ticketId}). the browser never reads them directly:
  // it asks this api, which checks the user manages the ticket's server first.

  // makes sure this user may see a ticket. licenseStatus is null when the server has no license doc.
  async function ticketAccess(req, ticketId, allowed = ['logs']) {
    const ticketSnap = await db.collection('tickets').doc(ticketId).get();
    if (!ticketSnap.exists) return { status: 404, error: 'ticket not found' };

    const ticket = ticketSnap.data();
    const guildId = String(ticket.guildid || '');
    const isAdmin = await isPanelAdmin(req.discord.user.id);
    const licSnap = await db.collection('whitelist').doc(guildId).get();
    const lic = licSnap.exists ? normalize(guildId, licSnap.data()) : null;

    if (!isAdmin) {
      const isLicenseOwner = lic?.ownerid === req.discord.user.id;
      const perms = await permsFor(guildId, lic, req.discord);
      // a log moved here by a license transfer belongs to another server, so this server's staff may not read it
      const isStaff = !ticket.transferredfrom && allowed.some((p) => perms.has(p));
      if (!isLicenseOwner && !isStaff) return { status: 403, error: 'you do not manage this server' };
    }

    let licenseStatus = null;
    if (lic) {
      const blacklist = await loadBlacklistedIds(new Map([[guildId, lic]]));
      licenseStatus = licenseView(guildId, lic, blacklist, unixNow()).status;
      if (!isAdmin && licenseStatus === 'blacklisted') return { status: 403, error: 'this server is blacklisted' };
    }

    return { status: 200, guildId, licenseStatus };
  }

  // loads one ticket's log after making sure this user may see it
  async function readLogFor(req, ticketId) {
    const access = await ticketAccess(req, ticketId);
    if (access.status !== 200) return access;
    const { guildId } = access;

    const saved = await db.collection('transcripts').doc(ticketId).get();
    if (saved.exists) return { status: 200, content: zlib.gunzipSync(saved.data().gz).toString('utf8'), guildId };

    // shortcut: logs from before the move to firestore are read from github until import-logs.js has copied them all,
    // then this fallback and GITHUB_TOKEN can go
    const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO } = process.env;
    if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) return { status: 404, error: 'no transcript was saved for this ticket' };

    const branch = process.env.GITHUB_BRANCH || 'main';
    const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/logs/${ticketId}.mdx?ref=${encodeURIComponent(branch)}`;
    const gh = await fetch(url, {
      headers: {
        Accept: 'application/vnd.github.raw+json',
        Authorization: `Bearer ${GITHUB_TOKEN}`,
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'modmail-dashboard',
      },
    });
    if (gh.status === 404) return { status: 404, error: 'no transcript was saved for this ticket' };
    if (!gh.ok) {
      console.error(`[dashboard] github log read failed: ${gh.status}`);
      return { status: 502, error: 'could not load the transcript' };
    }
    return { status: 200, content: await gh.text(), guildId };
  }

  // resolves discord ids to name + avatar with the control bot token (cached so repeat loads are instant)
  const userCache = new Map(); // id -> { at, value | null }
  const USER_HIT_MS = 6 * 60 * 60 * 1000;
  const USER_MISS_MS = 10 * 60 * 1000;

  async function resolveUsers(ids) {
    const out = new Map();
    const todo = [];
    for (const id of ids) {
      const hit = userCache.get(id);
      if (hit && Date.now() - hit.at < (hit.value ? USER_HIT_MS : USER_MISS_MS)) {
        if (hit.value) out.set(id, hit.value);
      } else {
        todo.push(id);
      }
    }

    const token = (process.env.CONTROL_BOT_TOKEN || '').trim();
    if (token && todo.length) {
      let rateLimited = false;
      const queue = [...todo];
      await Promise.all(
        Array.from({ length: 5 }, async () => {
          while (queue.length && !rateLimited) {
            const id = queue.shift();
            try {
              const u = await discordAsBot(`/users/${id}`, token);
              const value = { username: u.username, displayName: u.global_name || u.username, avatarUrl: avatarUrl(u) };
              userCache.set(id, { at: Date.now(), value });
              out.set(id, value);
            } catch (err) {
              if (err.status === 429) rateLimited = true; // leave the rest unresolved, they fall back to their id
              else if (err.status === 404) userCache.set(id, { at: Date.now(), value: null });
            }
          }
        })
      );
    }

    if (userCache.size > 5000) userCache.clear();
    return out;
  }

  // closed tickets of one server, grouped by user (newest activity first), tickets newest first
  app.get('/api/servers/:id/logs', auth, serverAccess, needs('logs'), async (req, res) => {
    try {
      const snap = await db
        .collection('tickets')
        .where('guildid', '==', req.license.id)
        .where('status', '==', 'closed')
        .get();

      const seesTransferred = req.license.lic.ownerid === req.discord.user.id || (await isPanelAdmin(req.discord.user.id));

      const tickets = snap.docs
        .filter((d) => seesTransferred || !d.data().transferredfrom)
        .map((d) => {
          const x = d.data();
          const createdat = toUnix(x.createdat);
          const closedat = toUnix(x.closedat);
          return {
            id: d.id,
            userid: String(x.userid || ''),
            createdat,
            closedat,
            at: closedat || createdat || 0,
            rating: Number.isInteger(x.rating) ? x.rating : null,
            ratingcomment: typeof x.ratingcomment === 'string' ? x.ratingcomment : null,
            topic: typeof x.topic === 'string' ? x.topic : null,
          };
        })
        .sort((a, b) => b.at - a.at)
        .slice(0, 500);

      const byUser = new Map();
      for (const { userid, at, ...ticket } of tickets) {
        if (!byUser.has(userid)) byUser.set(userid, []);
        byUser.get(userid).push(ticket);
      }

      const profiles = await resolveUsers([...byUser.keys()].filter(isSnowflake));

      // tickets are already newest first, so a user's first ticket is their newest and Map order is newest first
      const users = [...byUser.entries()].map(([id, list]) => {
        const p = profiles.get(id);
        return {
          id,
          username: p?.username ?? null,
          displayName: p?.displayName ?? null,
          avatarUrl: p?.avatarUrl ?? (isSnowflake(id) ? avatarUrl({ id }) : null),
          tickets: list,
        };
      });

      res.json({ users, total: tickets.length });
    } catch (err) {
      console.error('[dashboard] log list failed:', err.message);
      res.status(500).json({ error: 'could not load ticket logs' });
    }
  });

  // finds closed tickets whose transcript contains the words, a user or staff name, or a date as it reads in the log.
  // returns { matches: [{ id, snippet }] } with a short piece of text around the first hit.
  // shortcut: every transcript of the server is unzipped per search. fine for a few thousand tickets,
  // add a search index if a server's logs grow far past that
  app.get('/api/servers/:id/logs/search', auth, serverAccess, needs('logs'), async (req, res) => {
    const id = req.license.id;
    const q = String(req.query.q ?? '').trim().toLowerCase();
    if (q.length < 2 || q.length > 100) return res.status(400).json({ error: 'search for 2 to 100 characters' });
    try {
      const seesTransferred = req.license.lic.ownerid === req.discord.user.id || (await isPanelAdmin(req.discord.user.id));
      const [tickets, transcripts] = await Promise.all([
        db.collection('tickets').where('guildid', '==', id).where('status', '==', 'closed').get(),
        db.collection('transcripts').where('guildid', '==', id).get(),
      ]);
      const allowed = new Set(tickets.docs.filter((d) => seesTransferred || !d.data().transferredfrom).map((d) => d.id));
      const matches = [];
      for (const d of transcripts.docs) {
        if (!allowed.has(d.id)) continue;
        // the readable text only. markup is dropped before decoding, so typed text like <@brad> survives,
        // and each message keeps its time and author so dates and staff names can be found
        const text = decodeLog(
          zlib
            .gunzipSync(d.data().gz)
            .toString('utf8')
            .replace(/<DiscordMessage\b([^\n]*)>/gi, (_, attrs) => {
              const attr = (name) => attrs.match(new RegExp(`\\b${name}="([^"]*)"`))?.[1] ?? '';
              return ` ${attr('timestamp')} ${attr('author')}: `;
            })
            .replace(/<[^>\n]*>/g, ' ')
        ).replace(/\s+/g, ' ');
        const at = text.toLowerCase().indexOf(q);
        if (at < 0) continue;
        const start = Math.max(0, at - 40);
        matches.push({ id: d.id, snippet: `${start > 0 ? '…' : ''}${text.slice(start, at + q.length + 60).trim()}…` });
        if (matches.length >= 100) break;
      }
      res.json({ matches });
    } catch (err) {
      console.error('[dashboard] log search failed:', err.message);
      res.status(500).json({ error: 'could not search the logs' });
    }
  });

  // the overview page: ticket volume, response and close times, ratings and staff activity
  const statsCache = new Map(); // key -> { at, value }

  app.get('/api/servers/:id/stats', auth, serverAccess, needs('stats'), async (req, res) => {
    const days = Number(req.query.days ?? 30);
    const tz = Number(req.query.tz ?? 0);
    if (!STATS_RANGES.includes(days)) return res.status(400).json({ error: `days must be one of ${STATS_RANGES.join(', ')}` });
    if (!Number.isInteger(tz) || tz < -840 || tz > 840) return res.status(400).json({ error: 'tz must be minutes from utc' });

    try {
      const id = req.license.id;
      const seesTransferred = req.license.lic.ownerid === req.discord.user.id || (await isPanelAdmin(req.discord.user.id));
      const key = `${id}:${days}:${tz}:${seesTransferred}`;
      const hit = statsCache.get(key);
      if (hit && Date.now() - hit.at < 60 * 1000) return res.json(hit.value);

      const snap = await db.collection('tickets').where('guildid', '==', id).get();
      const tickets = snap.docs
        .filter((d) => seesTransferred || !d.data().transferredfrom)
        .map((d) => ({ id: d.id, data: d.data() }));
      const stats = buildStats(tickets, { days, tz });

      const profiles = await resolveUsers(stats.staff.map((m) => m.id));
      stats.staff = stats.staff.map((m) => {
        const p = profiles.get(m.id);
        return { ...m, username: p?.username ?? null, displayName: p?.displayName ?? null, avatarUrl: p?.avatarUrl ?? avatarUrl({ id: m.id }) };
      });

      if (statsCache.size > 500) statsCache.clear();
      statsCache.set(key, { at: Date.now(), value: stats });
      res.json(stats);
    } catch (err) {
      console.error('[dashboard] server stats failed:', err.message);
      res.status(500).json({ error: 'could not load stats' });
    }
  });

  // the staff page: everyone who has handled tickets, their roles, permissions and numbers
  const staffCache = new Map(); // key -> { at, value }

  app.get('/api/servers/:id/staff', auth, serverAccess, needs('stats'), async (req, res) => {
    const days = Number(req.query.days ?? 30);
    const tz = Number(req.query.tz ?? 0);
    if (!STAFF_RANGES.includes(days)) return res.status(400).json({ error: 'days must be 7, 30, 90 or 0 for all time' });
    if (!Number.isInteger(tz) || tz < -840 || tz > 840) return res.status(400).json({ error: 'tz must be minutes from utc' });

    try {
      const id = req.license.id;
      const seesTransferred = req.license.lic.ownerid === req.discord.user.id || (await isPanelAdmin(req.discord.user.id));
      const key = `${id}:${days}:${tz}:${seesTransferred}`;
      const hit = staffCache.get(key);
      if (hit && Date.now() - hit.at < 60 * 1000) return res.json(hit.value);

      const snap = await db.collection('tickets').where('guildid', '==', id).get();
      const tickets = snap.docs
        .filter((d) => seesTransferred || !d.data().transferredfrom)
        .map((d) => ({ id: d.id, data: d.data() }));
      const result = buildStaff(tickets, { days, tz });
      // the most recently active first, and never more than 150 people
      result.staff.sort((a, b) => (b.lastactive ?? 0) - (a.lastactive ?? 0));
      result.staff = result.staff.slice(0, 150);

      const guild = clientFor(id)?.guilds?.cache?.get(id);
      const { users, roles: roleGrants } = await loadGrants(id);
      const [profiles, members] = await Promise.all([
        resolveUsers(result.staff.map((m) => m.id)),
        Promise.all(result.staff.map((m) => (guild ? guild.members.fetch(m.id).catch(() => null) : null))),
      ]);

      result.staff = result.staff.map((m, i) => {
        const member = members[i];
        const p = profiles.get(m.id);
        const roles = member
          ? [...member.roles.cache.values()]
              .filter((r) => r.id !== id)
              .sort((a, b) => b.position - a.position)
              .map((r) => ({ id: r.id, name: r.name, color: r.color ? colorToHex(r.color) : null }))
          : [];
        const perms = new Set(users[m.id] || []);
        roles.forEach((r) => (roleGrants[r.id] || []).forEach((x) => perms.add(x)));
        return {
          ...m,
          username: p?.username ?? null,
          displayName: p?.displayName ?? null,
          avatarUrl: p?.avatarUrl ?? avatarUrl({ id: m.id }),
          inServer: guild ? Boolean(member) : null,
          roles,
          perms: PERMISSIONS.filter((x) => perms.has(x)),
        };
      });

      if (staffCache.size > 500) staffCache.clear();
      staffCache.set(key, { at: Date.now(), value: result });
      res.json(result);
    } catch (err) {
      console.error('[dashboard] staff list failed:', err.message);
      res.status(500).json({ error: 'could not load staff' });
    }
  });

  app.get('/api/logs/:ticketId', auth, async (req, res) => {
    const ticketId = req.params.ticketId;
    if (!isSnowflake(ticketId)) return res.status(400).json({ error: 'invalid ticket id' });
    try {
      const out = await readLogFor(req, ticketId);
      if (out.status !== 200) return res.status(out.status).json({ error: out.error });
      res.json({ id: ticketId, guildid: out.guildId, content: out.content });
    } catch (err) {
      console.error('[dashboard] log read failed:', err.message);
      res.status(500).json({ error: 'could not load the transcript' });
    }
  });

  /* ---------------- log summaries (only made from the summarize button on a log) ---------------- */

  const SUMMARY_MAX_LINES = 400;
  const LOG_ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', '#123': '{', '#125': '}', '#96': '`' };
  const decodeLog = (text) => text.replace(/&(amp|lt|gt|quot|#123|#125|#96);/g, (_, name) => LOG_ENTITIES[name]);

  // turns a saved transcript into "who: text" lines. the newest lines are kept when a ticket is very long.
  function summaryLines(raw) {
    const source = String(raw).replace(/\r\n/g, '\n');
    const ids = new Map(); // lowercase username -> user id
    const headers = [...source.matchAll(/<DiscordMessage\b([^\n]*)>[ \t]*\n?/gi)];
    const lines = headers.map((header, i) => {
      const end = headers[i + 1]?.index ?? source.length;
      const body = source.slice(header.index + header[0].length, end).replace(/<\/DiscordMessage>\s*$/i, '');
      const text = decodeLog(body.replace(/[ \t]*<div className="mt-2"><img [^\n]*\n?/g, ''))
        .replace(/<a?:\w+:\d+>/g, '')
        .trim();
      const who = decodeLog(header[1].match(/\bauthor="(.*?)"(?=\s+\w+=)/)?.[1] || 'user');
      // a custom avatar's link holds its owner's id. default avatars do not, and bots are not worth naming.
      const id = /\bbot=\{true\}/.test(header[1]) ? null : header[1].match(/\bavatar="([^"]*)"/)?.[1].match(/\/(?:users|avatars)\/(\d{17,20})\//)?.[1];
      if (id && !ids.has(who.toLowerCase())) ids.set(who.toLowerCase(), id);
      const attachment = body.includes('<img ') ? ' [attachment]' : '';
      return text || attachment ? `${who}: ${text}${attachment}` : null;
    });
    return { lines: lines.filter(Boolean).slice(-SUMMARY_MAX_LINES), ids };
  }

  // the ai marks usernames as [[name]] and the ids are added here, so a long number can never come back garbled
  // and no user ids are sent to the ai provider
  function addUserIds(summary, ids) {
    return summary
      .replace(/\[\[([^\]]+)\]\]/g, (_, name) => {
        const key = name.trim().toLowerCase();
        return ids.has(key) ? `${key} (${ids.get(key)})` : name.trim();
      })
      .replace(/\[\[|\]\]/g, '');
  }

  app.post('/api/tickets/:ticketId/summary', auth, async (req, res) => {
    const ticketId = req.params.ticketId;
    if (!isSnowflake(ticketId)) return res.status(400).json({ error: 'invalid ticket id' });
    try {
      const access = await ticketAccess(req, ticketId);
      if (access.status !== 200) return res.status(access.status).json({ error: access.error });
      if (LOCKED_STATUSES.has(access.licenseStatus)) {
        return res.status(403).json({ error: `locked while the license is ${access.licenseStatus}` });
      }

      // a closed log never changes, so one summary is enough and later clicks cost nothing. logsummary was the old format without ids.
      const ref = db.collection('tickets').doc(ticketId);
      const ticket = (await ref.get()).data() || {};
      if (ticket.logsummary2) return res.json({ summary: ticket.logsummary2 });

      const log = await readLogFor(req, ticketId);
      if (log.status !== 200) return res.status(log.status).json({ error: log.error });
      const { lines, ids } = summaryLines(log.content);
      if (lines.length === 0) return res.status(400).json({ error: 'there is nothing to summarize in this log' });

      // the person who opened the ticket is known even when their avatar link has no id
      if (ticket.userid) {
        const opener = (await resolveUsers([String(ticket.userid)])).get(String(ticket.userid));
        if (opener?.username) ids.set(opener.username.toLowerCase(), String(ticket.userid));
      }

      const summary = addUserIds(await ai.summarize(access.guildId, lines.join('\n')), ids);
      await ref.update({ logsummary2: summary });
      res.json({ summary });
    } catch (err) {
      if (err instanceof ai.SummaryError) {
        if (err.log) console.error('[dashboard] summary failed:', err.message);
        return res.status(503).json({ error: err.message });
      }
      console.error('[dashboard] summary failed:', err.message);
      res.status(500).json({ error: 'could not make the summary' });
    }
  });

  /* ---------------- ticket notes (the same docs ?note creates) ---------------- */
  // tickets/{ticketId}/notes/{auto id}: { text, authorid, authorname, at }

  const noteTime = (value) => (value instanceof Date ? Math.floor(value.getTime() / 1000) : toUnix(value));
  const noteView = (id, x) => ({
    id,
    text: x.text,
    authorid: x.authorid,
    authorname: x.authorname,
    at: noteTime(x.at),
    editedat: noteTime(x.editedat),
  });

  // oldest first, same order as ?notes
  app.get('/api/tickets/:ticketId/notes', auth, async (req, res) => {
    const ticketId = req.params.ticketId;
    if (!isSnowflake(ticketId)) return res.status(400).json({ error: 'invalid ticket id' });
    try {
      const access = await ticketAccess(req, ticketId, ['logs', 'notes']);
      if (access.status !== 200) return res.status(access.status).json({ error: access.error });

      const snap = await db.collection('tickets').doc(ticketId).collection('notes').orderBy('at', 'asc').get();
      res.json({ notes: snap.docs.map((d) => noteView(d.id, d.data())) });
    } catch (err) {
      console.error('[dashboard] note list failed:', err.message);
      res.status(500).json({ error: 'could not load notes' });
    }
  });

  app.post('/api/tickets/:ticketId/notes', auth, async (req, res) => {
    const ticketId = req.params.ticketId;
    if (!isSnowflake(ticketId)) return res.status(400).json({ error: 'invalid ticket id' });

    const text = String(req.body?.text ?? '').trim();
    if (!text) return res.status(400).json({ error: 'note text is required' });
    if (text.length > NOTE_MAX_LENGTH) return res.status(400).json({ error: `notes can be up to ${NOTE_MAX_LENGTH} characters` });

    try {
      const access = await ticketAccess(req, ticketId, ['notes']);
      if (access.status !== 200) return res.status(access.status).json({ error: access.error });
      if (LOCKED_STATUSES.has(access.licenseStatus)) {
        return res.status(403).json({ error: `locked while the license is ${access.licenseStatus}` });
      }

      const note = { text, authorid: req.discord.user.id, authorname: req.discord.user.username, at: new Date() };
      const ref = await db.collection('tickets').doc(ticketId).collection('notes').add(note);
      await logAction(access.guildId, req, 'ticket note added', `ticket ${ticketId}`);
      res.status(201).json({ note: noteView(ref.id, note) });
    } catch (err) {
      console.error('[dashboard] note save failed:', err.message);
      res.status(500).json({ error: 'could not save the note' });
    }
  });

  // finds a note this user may change. when they may not, it sends the error itself and returns null.
  async function changeableNote(req, res) {
    const { ticketId, noteId } = req.params;
    if (!isSnowflake(ticketId) || !/^[A-Za-z0-9]{1,40}$/.test(noteId)) {
      res.status(400).json({ error: 'invalid note' });
      return null;
    }

    const access = await ticketAccess(req, ticketId, ['notes']);
    if (access.status !== 200) {
      res.status(access.status).json({ error: access.error });
      return null;
    }
    if (LOCKED_STATUSES.has(access.licenseStatus)) {
      res.status(403).json({ error: `locked while the license is ${access.licenseStatus}` });
      return null;
    }

    const ref = db.collection('tickets').doc(ticketId).collection('notes').doc(noteId);
    const snap = await ref.get();
    if (!snap.exists) {
      res.status(404).json({ error: 'that note does not exist' });
      return null;
    }
    return { guildId: access.guildId, ticketId, ref, note: snap.data() };
  }

  app.put('/api/tickets/:ticketId/notes/:noteId', auth, async (req, res) => {
    const text = String(req.body?.text ?? '').trim();
    if (!text) return res.status(400).json({ error: 'note text is required' });
    if (text.length > NOTE_MAX_LENGTH) return res.status(400).json({ error: `notes can be up to ${NOTE_MAX_LENGTH} characters` });

    try {
      const found = await changeableNote(req, res);
      if (!found) return;
      const { guildId, ticketId, ref, note } = found;
      if (note.text === text) return res.json({ note: noteView(ref.id, note) });

      const editedat = new Date();
      await ref.update({ text, editedat, editedby: req.discord.user.id });
      await logAction(guildId, req, 'ticket note edited', `ticket ${ticketId}`, [
        { field: 'text', from: String(note.text || '').slice(0, 100), to: text.slice(0, 100) },
      ]);
      res.json({ note: noteView(ref.id, { ...note, text, editedat }) });
    } catch (err) {
      console.error('[dashboard] note edit failed:', err.message);
      res.status(500).json({ error: 'could not save the note' });
    }
  });

  app.delete('/api/tickets/:ticketId/notes/:noteId', auth, async (req, res) => {
    try {
      const found = await changeableNote(req, res);
      if (!found) return;
      const { guildId, ticketId, ref, note } = found;

      await ref.delete();
      await logAction(guildId, req, 'ticket note deleted', `ticket ${ticketId}`, [
        { field: 'text', from: String(note.text || '').slice(0, 100), to: '' },
      ]);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] note delete failed:', err.message);
      res.status(500).json({ error: 'could not delete the note' });
    }
  });

  // open tickets of one server for the notes page, newest first
  app.get('/api/servers/:id/open-tickets', auth, serverAccess, needs('notes'), async (req, res) => {
    try {
      const snap = await db
        .collection('tickets')
        .where('guildid', '==', req.license.id)
        .where('status', '==', 'open')
        .get();

      const rows = snap.docs
        .map((d) => ({ id: d.id, userid: String(d.data().userid || ''), createdat: toUnix(d.data().createdat) }))
        .sort((a, b) => (b.createdat || 0) - (a.createdat || 0))
        .slice(0, 200);

      const [profiles, counts] = await Promise.all([
        resolveUsers([...new Set(rows.map((r) => r.userid))].filter(isSnowflake)),
        Promise.all(rows.map((r) => db.collection('tickets').doc(r.id).collection('notes').count().get())),
      ]);

      res.json({
        tickets: rows.map((r, i) => ({
          id: r.id,
          createdat: r.createdat,
          notes: counts[i].data().count,
          user: profileOf(profiles, r.userid),
        })),
      });
    } catch (err) {
      console.error('[dashboard] open ticket list failed:', err.message);
      res.status(500).json({ error: 'could not load open tickets' });
    }
  });

  /* ---------------- per-server pages: messages, blocklist, restart ---------------- */

  // blocks writes while a license is expired or blacklisted, same as settings
  function writable(req, res, next) {
    const { status } = req.license.view;
    if (LOCKED_STATUSES.has(status)) {
      return res.status(403).json({ error: `locked while the license is ${status}` });
    }
    next();
  }

  // channel names for showing <#id> mentions, and the server's emojis for the emoji button in editors.
  // both are empty while the bot is offline, so the site shows a plain #channel and no emoji list
  app.get('/api/servers/:id/channels', auth, serverAccess, (req, res) => {
    const guild = clientFor(req.license.id)?.guilds?.cache?.get(req.license.id);
    res.json({
      channels: guild ? Object.fromEntries(guild.channels.cache.map((c) => [c.id, c.name])) : {},
      emojis: guild ? guild.emojis.cache.filter((e) => e.available !== false).map((e) => ({ id: e.id, name: e.name, animated: Boolean(e.animated) })) : [],
    });
  });

  // saved messages (the same docs ?message creates: messages/{guildId}_{name})
  app.get('/api/servers/:id/messages', auth, serverAccess, needs('messages'), async (req, res) => {
    const id = req.license.id;
    try {
      const [snap, settingsSnap] = await Promise.all([
        db.collection('messages').where('guildid', '==', id).get(),
        db.collection('settings').doc(id).get(),
      ]);
      const messages = snap.docs
        .map((d) => {
          const x = d.data();
          return {
            name: d.id.slice(id.length + 1),
            instruction: typeof x.instruction === 'string' ? x.instruction : '',
            createdby: x.createdby || null,
            updatedat: toUnix(x.updatedat),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      const prefix = settingsSnap.exists && typeof settingsSnap.data().prefix === 'string' ? settingsSnap.data().prefix : DEFAULTS.prefix;
      res.json({ messages, prefix });
    } catch (err) {
      console.error('[dashboard] messages read failed:', err.message);
      res.status(500).json({ error: 'could not load messages' });
    }
  });

  app.put('/api/servers/:id/messages/:name', auth, serverAccess, needs('messages'), writable, async (req, res) => {
    const id = req.license.id;
    const name = String(req.params.name || '').toLowerCase();
    if (!NAME_OK.test(name)) return res.status(400).json({ error: 'name must be 1-64 characters with no spaces or slashes' });
    const instruction = typeof req.body?.instruction === 'string' ? req.body.instruction.trim() : '';
    if (!instruction) return res.status(400).json({ error: 'message cannot be empty' });
    if (instruction.length > 2000) return res.status(400).json({ error: 'message is too long (max 2000)' });

    try {
      const ref = db.collection('messages').doc(`${id}_${name}`);
      const snap = await ref.get();
      if (!snap.exists && RESERVED_NAMES.has(name)) {
        return res.status(400).json({ error: `"${name}" is a built-in command, pick another name` });
      }
      const data = { guildid: id, instruction, updatedat: new Date() };
      if (!snap.exists) data.createdby = req.discord.user.id;
      await ref.set(data, { merge: true });
      const prev = snap.exists ? String(snap.data().instruction || '') : '';
      logAction(
        id,
        req,
        snap.exists ? 'message edited' : 'message created',
        name,
        snap.exists && prev !== instruction ? [{ field: 'text', from: prev.slice(0, 100), to: instruction.slice(0, 100) }] : []
      );
      res.json({ ok: true, created: !snap.exists });
    } catch (err) {
      console.error('[dashboard] message save failed:', err.message);
      res.status(500).json({ error: 'could not save that message' });
    }
  });

  app.delete('/api/servers/:id/messages/:name', auth, serverAccess, needs('messages'), writable, async (req, res) => {
    const name = String(req.params.name || '').toLowerCase();
    if (!NAME_OK.test(name)) return res.status(400).json({ error: 'invalid name' });
    try {
      const ref = db.collection('messages').doc(`${req.license.id}_${name}`);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that message does not exist' });
      await ref.delete();
      logAction(req.license.id, req, 'message deleted', name);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] message delete failed:', err.message);
      res.status(500).json({ error: 'could not delete that message' });
    }
  });

  // titles (the same docs ?title creates: titles/{guildId}_{name}).
  // typing a title as the first word in a ticket runs its target, with no prefix needed.
  app.get('/api/servers/:id/titles', auth, serverAccess, needs('titles'), async (req, res) => {
    const id = req.license.id;
    try {
      const [snap, msgSnap, settingsSnap] = await Promise.all([
        db.collection('titles').where('guildid', '==', id).get(),
        db.collection('messages').where('guildid', '==', id).get(),
        db.collection('settings').doc(id).get(),
      ]);
      const titles = snap.docs
        .map((d) => {
          const x = d.data();
          return {
            name: d.id.slice(id.length + 1),
            target: typeof x.target === 'string' ? x.target : '',
            createdby: x.createdby || null,
            updatedat: toUnix(x.updatedat),
          };
        })
        .sort((a, b) => a.name.localeCompare(b.name));
      const messages = msgSnap.docs.map((d) => d.id.slice(id.length + 1)).sort();
      const prefix = settingsSnap.exists && typeof settingsSnap.data().prefix === 'string' ? settingsSnap.data().prefix : DEFAULTS.prefix;
      res.json({ titles, messages, prefix });
    } catch (err) {
      console.error('[dashboard] titles read failed:', err.message);
      res.status(500).json({ error: 'could not load titles' });
    }
  });

  app.put('/api/servers/:id/titles/:name', auth, serverAccess, needs('titles'), writable, async (req, res) => {
    const id = req.license.id;
    const name = String(req.params.name || '').toLowerCase();
    if (!NAME_OK.test(name)) return res.status(400).json({ error: 'name must be 1-64 characters with no spaces or slashes' });

    try {
      const settingsSnap = await db.collection('settings').doc(id).get();
      const prefix = settingsSnap.exists && typeof settingsSnap.data().prefix === 'string' ? settingsSnap.data().prefix : DEFAULTS.prefix;

      // the bot adds the prefix itself, so a typed prefix would break the command
      let target = String(req.body?.target ?? '').replace(/\s+/g, ' ').trim();
      if (prefix && target.startsWith(prefix)) target = target.slice(prefix.length).trim();
      if (target.startsWith(';')) target = target.slice(1).trim();
      if (!target) return res.status(400).json({ error: 'target cannot be empty' });
      if (target.length > 200) return res.status(400).json({ error: 'target is too long (max 200)' });

      const ref = db.collection('titles').doc(`${id}_${name}`);
      const snap = await ref.get();
      const data = { guildid: id, target, updatedat: new Date() };
      if (!snap.exists) data.createdby = req.discord.user.id;
      await ref.set(data, { merge: true });
      const prevTarget = snap.exists ? String(snap.data().target || '') : '';
      logAction(
        id,
        req,
        snap.exists ? 'title edited' : 'title created',
        `${name} → ${target}`.slice(0, 200),
        snap.exists && prevTarget !== target ? [{ field: 'runs', from: prevTarget.slice(0, 100), to: target.slice(0, 100) }] : []
      );
      res.json({ ok: true, created: !snap.exists, target });
    } catch (err) {
      console.error('[dashboard] title save failed:', err.message);
      res.status(500).json({ error: 'could not save that title' });
    }
  });

  app.delete('/api/servers/:id/titles/:name', auth, serverAccess, needs('titles'), writable, async (req, res) => {
    const name = String(req.params.name || '').toLowerCase();
    if (!NAME_OK.test(name)) return res.status(400).json({ error: 'invalid name' });
    try {
      const ref = db.collection('titles').doc(`${req.license.id}_${name}`);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that title does not exist' });
      await ref.delete();
      logAction(req.license.id, req, 'title deleted', name);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] title delete failed:', err.message);
      res.status(500).json({ error: 'could not delete that title' });
    }
  });

  // blocklist (the same docs ?block creates: blocks/{guildId}_{userId})
  const profileOf = (profiles, id) => {
    const p = profiles.get(id);
    return {
      id,
      username: p?.username ?? null,
      displayName: p?.displayName ?? null,
      avatarUrl: p?.avatarUrl ?? (isSnowflake(id) ? avatarUrl({ id }) : null),
    };
  };

  app.get('/api/servers/:id/blocklist', auth, serverAccess, needs('blocklist'), async (req, res) => {
    const id = req.license.id;
    try {
      const snap = await db.collection('blocks').where('guildid', '==', id).get();
      // a block whose time has run out no longer stops anyone, so it is left off the list
      const rows = snap.docs
        .map((d) => {
          const x = d.data();
          return {
            userid: String(x.userid || d.id.slice(id.length + 1)),
            blockedby: x.blockedby ? String(x.blockedby) : null,
            blockedat: toUnix(x.blockedat),
            reason: typeof x.reason === 'string' ? x.reason : '',
            until: toUnix(x.until),
          };
        })
        .filter((r) => !r.until || r.until > unixNow());
      const profiles = await resolveUsers([...new Set(rows.flatMap((r) => [r.userid, r.blockedby]).filter((v) => v && isSnowflake(v)))]);
      const entries = rows
        .sort((a, b) => (b.blockedat || 0) - (a.blockedat || 0))
        .map((r) => ({
          user: profileOf(profiles, r.userid),
          blockedby: r.blockedby ? profileOf(profiles, r.blockedby) : null,
          blockedat: r.blockedat,
          reason: r.reason,
          until: r.until,
        }));
      res.json({ entries });
    } catch (err) {
      console.error('[dashboard] blocklist read failed:', err.message);
      res.status(500).json({ error: 'could not load the blocklist' });
    }
  });

  app.post('/api/servers/:id/blocklist', auth, serverAccess, needs('blocklist'), writable, async (req, res) => {
    const id = req.license.id;
    const userId = String(req.body?.userId ?? '').trim();
    if (!isSnowflake(userId)) return res.status(400).json({ error: 'that is not a valid discord user id' });
    if (userId === req.discord.user.id) return res.status(400).json({ error: 'you cannot block yourself' });
    // seconds 0 blocks forever. otherwise from a minute up to a year
    const seconds = req.body?.seconds ?? 0;
    if (!Number.isInteger(seconds) || (seconds !== 0 && (seconds < 60 || seconds > 365 * 86400))) {
      return res.status(400).json({ error: 'block time must be between a minute and a year, or forever' });
    }
    const reason = typeof req.body?.reason === 'string' ? req.body.reason.trim() : '';
    if (reason.length > 200) return res.status(400).json({ error: 'the reason can be up to 200 characters' });
    try {
      await db.collection('blocks').doc(`${id}_${userId}`).set({
        guildid: id,
        userid: userId,
        blockedby: req.discord.user.id,
        blockedat: new Date(),
        reason,
        until: seconds ? new Date(Date.now() + seconds * 1000) : null,
      });
      const profiles = await resolveUsers([userId]);
      logAction(id, req, 'user blocked', profiles.get(userId)?.displayName ? `${profiles.get(userId).displayName} (${userId})` : userId);
      res.json({ ok: true, user: profileOf(profiles, userId) });
    } catch (err) {
      console.error('[dashboard] block failed:', err.message);
      res.status(500).json({ error: 'could not block that user' });
    }
  });

  app.delete('/api/servers/:id/blocklist/:userId', auth, serverAccess, needs('blocklist'), writable, async (req, res) => {
    const userId = req.params.userId;
    if (!isSnowflake(userId)) return res.status(400).json({ error: 'invalid user id' });
    try {
      const ref = db.collection('blocks').doc(`${req.license.id}_${userId}`);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that user is not blocked' });
      await ref.delete();
      logAction(req.license.id, req, 'user unblocked', userId);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] unblock failed:', err.message);
      res.status(500).json({ error: 'could not unblock that user' });
    }
  });

  /* ---------------- permissions page ---------------- */

  app.get('/api/servers/:id/permissions', auth, serverAccess, needs('permissions'), async (req, res) => {
    const id = req.license.id;
    try {
      const { users, roles } = await loadGrants(id, true);
      const guild = clientFor(id)?.guilds?.cache?.get(id);
      const userIds = Object.keys(users);
      const profiles = await resolveUsers(userIds.filter(isSnowflake));
      res.json({
        permissions: PERMISSIONS,
        mine: [...req.perms],
        users: userIds.map((userId) => ({ user: profileOf(profiles, userId), perms: users[userId] })),
        roles: Object.entries(roles).map(([roleId, perms]) => ({ id: roleId, name: guild?.roles?.cache?.get(roleId)?.name ?? 'unknown role', perms })),
        serverRoles: [...(guild?.roles?.cache?.values() ?? [])]
          .filter((r) => r.id !== id && !r.managed)
          .sort((a, b) => b.position - a.position)
          .map((r) => ({ id: r.id, name: r.name })),
      });
    } catch (err) {
      console.error('[dashboard] permissions read failed:', err.message);
      res.status(500).json({ error: 'could not load permissions' });
    }
  });

  // sets one user's or role's permissions. an empty list removes them.
  app.put('/api/servers/:id/permissions/:type/:subject', auth, serverAccess, needs('permissions'), writable, async (req, res) => {
    const id = req.license.id;
    const { type, subject } = req.params;
    const bad = (msg) => res.status(400).json({ error: msg });
    if (type !== 'users' && type !== 'roles') return bad('invalid type');
    if (!isSnowflake(subject)) return bad(type === 'users' ? 'that is not a valid user id' : 'invalid role');
    if (subject === id) return bad('that role is everyone in the server');
    if (!Array.isArray(req.body?.perms) || !req.body.perms.every((p) => PERMISSIONS.includes(p))) return bad('invalid permissions');
    const perms = [...new Set(req.body.perms)];

    const guild = clientFor(id)?.guilds?.cache?.get(id);
    if (type === 'roles' && perms.length > 0 && guild && !guild.roles.cache.has(subject)) return bad('that role does not exist');

    try {
      const ref = db.collection('serverperms').doc(id);
      const before = await db.runTransaction(async (tx) => {
        const data = (await tx.get(ref)).data() || {};
        const next = { users: { ...data.users }, roles: { ...data.roles } };
        const current = next[type][subject] || [];

        // nobody can give, or take away, a permission they do not hold themselves
        const changed = [...perms.filter((p) => !current.includes(p)), ...current.filter((p) => !perms.includes(p))];
        if (changed.some((p) => !req.perms.has(p))) throw httpError(403, 'you can only change permissions you have');
        if (current.length === 0 && Object.keys(next[type]).length >= 100) throw httpError(400, 'that is the limit (100)');

        if (perms.length > 0) next[type][subject] = perms;
        else delete next[type][subject];
        tx.set(ref, { ...next, updatedat: new Date() });
        return current;
      });
      grantsCache.delete(id);
      logAction(id, req, 'permissions changed', `${type === 'users' ? 'user' : 'role'} ${subject}`, [{ field: 'permissions', from: before.join(', '), to: perms.join(', ') }]);
      res.json({ ok: true });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error('[dashboard] permissions save failed:', err.message);
      res.status(500).json({ error: 'could not save permissions' });
    }
  });

  // restart a customer bot. claims the slot in `running` before starting so the license tick
  // in index.js never launches a second copy while this one is logging in.
  const restarting = new Set();
  const lastRestart = new Map();
  const RESTART_COOLDOWN_MS = 30 * 1000;

  // stops and restarts one bot. returns { ok: true } or { ok: false, status, error }
  async function restartBot(id, lic, byId) {
    // the main server shares the control bot's connection, so only its modmail handlers are restarted
    if (isSupport(id)) {
      if (!support) return { ok: false, status: 503, error: 'restarting the main server needs the updated index.js' };
      try {
        if (support.instance) await support.instance.stop().catch(() => {});
        support.instance = createModmailInstance({ db, guildId: id, client: support.client });
        await support.instance.start();
        const saved = (await db.collection('settings').doc(id).get()).data() || {};
        if (saved.presenceset) applyPresence(id, { status: saved.status ?? DEFAULTS.status, presence: saved.presence ?? DEFAULTS.presence });
        recordEvent(id, 'restart', byId);
        return { ok: true };
      } catch (err) {
        const msg = String(err.message).slice(0, 200);
        console.error(`[dashboard] main server restart failed: ${msg}`);
        recordEvent(id, 'restart_failed', byId, msg);
        return { ok: false, status: 502, error: `the bot failed to start: ${msg}` };
      }
    }

    let token;
    try {
      token = decryptToken(lic.tokenenc);
    } catch {
      return { ok: false, status: 500, error: 'the saved bot token could not be read, contact the bot owner' };
    }

    const old = running.get(id);
    if (old) await old.instance.stop().catch((e) => console.warn(`[dashboard] stop failed for ${id}: ${e.message}`));

    const instance = createModmailInstance({ db, guildId: id });
    running.set(id, { instance, tokenenc: lic.tokenenc });
    try {
      await instance.start(token);
      const saved = (await db.collection('settings').doc(id).get()).data() || {};
      applyPresence(id, { status: saved.status ?? DEFAULTS.status, presence: saved.presence ?? DEFAULTS.presence });
      await db.collection('whitelist').doc(id).set({ status: 'active', lasterror: null, updatedat: new Date() }, { merge: true });
      console.log(`[dashboard] restarted modmail for guild ${id}`);
      recordEvent(id, 'restart', byId);
      return { ok: true };
    } catch (err) {
      running.delete(id);
      await instance.stop().catch(() => {});
      const msg = String(err.message).slice(0, 200);
      console.error(`[dashboard] restart failed for ${id}: ${msg}`);
      await db.collection('whitelist').doc(id).set({ status: 'error', lasterror: msg, updatedat: new Date() }, { merge: true });
      recordEvent(id, 'restart_failed', byId, msg);
      return { ok: false, status: 502, error: `the bot failed to start: ${msg}` };
    }
  }

  app.post('/api/servers/:id/restart', auth, serverAccess, needs('bot'), writable, async (req, res) => {
    const id = req.license.id;
    if (restarting.has(id)) return res.status(409).json({ error: 'this bot is already restarting' });

    const wait = RESTART_COOLDOWN_MS - (Date.now() - (lastRestart.get(id) || 0));
    if (wait > 0) return res.status(429).json({ error: `wait ${Math.ceil(wait / 1000)}s before restarting again` });

    restarting.add(id);
    lastRestart.set(id, Date.now());
    try {
      const r = await restartBot(id, req.license.lic, req.discord.user.id);
      logAction(id, req, r.ok ? 'bot restarted' : 'restart failed', r.ok ? '' : r.error);
      if (r.ok) return res.json({ ok: true });
      res.status(r.status).json({ error: r.error });
    } catch (err) {
      console.error('[dashboard] restart error:', err);
      res.status(500).json({ error: 'could not restart the bot' });
    } finally {
      restarting.delete(id);
    }
  });

  /* ---------------- bot profile (dashboard only) ---------------- */

  const IMAGE_URI = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/]+=*$/;
  const MAX_IMAGE_BYTES = 8 * 1024 * 1024;

  function profileToken(req) {
    if (isSupport(req.license.id)) return (process.env.CONTROL_BOT_TOKEN || '').trim();
    return decryptToken(req.license.lic.tokenenc);
  }

  async function botCall(token, method, path, body) {
    const r = await fetch(`${DISCORD_API}${path}`, {
      method,
      headers: { Authorization: `Bot ${token}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await r.json().catch(() => ({}));
    if (r.ok) return data;
    if (r.status === 401) throw httpError(502, 'the saved bot token no longer works');
    if (r.status === 429) throw httpError(429, `discord is limiting changes, try again in ${Math.ceil(data.retry_after || 60)}s`);
    // discord says which field it refused, e.g. a taken name or a bad image
    const field = Object.values(data.errors || {})[0]?._errors?.[0]?.message;
    throw httpError(400, (field || data.message || `discord refused the change (${r.status})`).toLowerCase());
  }

  const cdnImage = (kind, id, hash) =>
    hash ? `https://cdn.discordapp.com/${kind}/${id}/${hash}.${hash.startsWith('a_') ? 'gif' : 'png'}?size=512` : null;

  async function readProfile(token) {
    const [me, appInfo] = await Promise.all([botCall(token, 'GET', '/users/@me'), botCall(token, 'GET', '/applications/@me')]);
    return {
      name: me.username,
      avatarUrl: cdnImage('avatars', me.id, me.avatar),
      bannerUrl: cdnImage('banners', me.id, me.banner),
      about: appInfo.description || '',
    };
  }

  app.get('/api/servers/:id/profile', auth, serverAccess, needs('bot'), async (req, res) => {
    try {
      res.json(await readProfile(profileToken(req)));
    } catch (err) {
      res.status(err.status || 500).json({ error: err.status ? err.message : 'could not load the bot profile' });
    }
  });

  // name, avatar, banner and about me. images come as data uris; null removes one
  app.post('/api/servers/:id/profile', auth, serverAccess, needs('bot'), writable, async (req, res) => {
    const { name, avatar, banner, about } = req.body || {};
    const user = {};
    if (name !== undefined) {
      const n = typeof name === 'string' ? name.trim() : '';
      if (n.length < 2 || n.length > 32) return res.status(400).json({ error: 'the name must be 2 to 32 characters' });
      user.username = n;
    }
    for (const [key, value] of [['avatar', avatar], ['banner', banner]]) {
      if (value === undefined) continue;
      if (value === null) { user[key] = null; continue; }
      if (typeof value !== 'string' || !IMAGE_URI.test(value)) return res.status(400).json({ error: `the ${key} must be a png, jpg, gif or webp image` });
      if ((value.length - value.indexOf(',') - 1) * 0.75 > MAX_IMAGE_BYTES) return res.status(400).json({ error: `the ${key} must be under 8mb` });
      user[key] = value;
    }
    if (about !== undefined && (typeof about !== 'string' || about.length > 400)) return res.status(400).json({ error: 'the about me must be up to 400 characters' });
    if (!Object.keys(user).length && about === undefined) return res.status(400).json({ error: 'nothing to change' });

    try {
      const token = profileToken(req);
      if (Object.keys(user).length) await botCall(token, 'PATCH', '/users/@me', user);
      if (about !== undefined) await botCall(token, 'PATCH', '/applications/@me', { description: about.trim() });
      const changed = [...Object.keys(user).map((k) => (k === 'username' ? 'name' : k)), ...(about !== undefined ? ['about me'] : [])];
      logAction(req.license.id, req, 'bot profile changed', changed.join(', '));
      res.json(await readProfile(token));
    } catch (err) {
      if (!err.status) console.error('[dashboard] profile error:', err.message);
      res.status(err.status || 500).json({ error: err.status ? err.message : 'could not change the bot profile' });
    }
  });

  // makes a customer's bot leave its server. the license and the bot process are left alone,
  // so inviting the bot back is all it takes to undo this.
  app.post('/api/servers/:id/kick', auth, serverAccess, needs('bot'), writable, async (req, res) => {
    const id = req.license.id;
    // the main server runs on the control bot, which every license depends on
    if (isSupport(id)) return res.status(400).json({ error: 'the main server bot cannot be kicked' });
    if (restarting.has(id)) return res.status(409).json({ error: 'this bot is restarting, try again in a moment' });

    let token;
    try {
      token = decryptToken(req.license.lic.tokenenc);
    } catch {
      return res.status(500).json({ error: 'the saved bot token could not be read, contact the bot owner' });
    }

    try {
      const r = await fetch(`${DISCORD_API}/users/@me/guilds/${id}`, {
        method: 'DELETE',
        headers: { Authorization: `Bot ${token}` },
      });
      if (r.status === 404) return res.status(404).json({ error: 'the bot is not in this server' });
      if (r.status === 401) return res.status(502).json({ error: 'the saved bot token no longer works' });
      if (!r.ok) {
        console.error(`[dashboard] kick failed for ${id}: discord ${r.status}`);
        return res.status(502).json({ error: 'discord would not remove the bot, try again shortly' });
      }
      console.log(`[dashboard] bot kicked from guild ${id} by ${req.discord.user.id}`);
      recordEvent(id, 'kick', req.discord.user.id);
      logAction(id, req, 'bot kicked', 'bot removed from the server');
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] kick error:', err.message);
      res.status(500).json({ error: 'could not remove the bot' });
    }
  });

  /* ---------------- status page ---------------- */

  // restart history, kept in firestore so it survives api restarts (statusevents/{auto id})
  async function recordEvent(guildId, type, by, detail = null) {
    try {
      await db.collection('statusevents').add({ guildid: guildId, type, by: by || null, detail, at: new Date() });
    } catch (err) {
      console.warn(`[dashboard] could not record ${type} for ${guildId}: ${err.message}`);
    }
  }

  const svc = (id, name, status, latencyMs, detail) => ({ id, name, status, latencyMs, detail });
  const SLOW_MS = 1500;

  async function timedFetch(url, options = {}) {
    const t = Date.now();
    const res = await fetch(url, { ...options, signal: AbortSignal.timeout(5000) });
    return { res, ms: Date.now() - t };
  }

  async function checkDiscordApi() {
    try {
      const { res, ms } = await timedFetch(`${DISCORD_API}/gateway`);
      if (!res.ok) return svc('discord-api', 'discord api', res.status >= 500 ? 'down' : 'degraded', ms, `responded with http ${res.status}`);
      return svc('discord-api', 'discord api', ms > SLOW_MS ? 'degraded' : 'operational', ms, ms > SLOW_MS ? 'slow responses' : 'responding normally');
    } catch {
      return svc('discord-api', 'discord api', 'down', null, 'could not reach discord');
    }
  }

  async function checkDatabase() {
    const t = Date.now();
    try {
      await Promise.race([
        db.collection('whitelist').limit(1).get(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
      ]);
      const ms = Date.now() - t;
      return svc('database', 'database', ms > SLOW_MS ? 'degraded' : 'operational', ms, ms > SLOW_MS ? 'slow responses' : 'responding normally');
    } catch (err) {
      return svc('database', 'database', 'down', null, err.message === 'timeout' ? 'timed out' : 'could not read from firestore');
    }
  }

  // transcripts are firestore docs now, so this reads one the same way the logs page does
  async function checkLogStorage() {
    const t = Date.now();
    try {
      await Promise.race([
        db.collection('transcripts').limit(1).get(),
        new Promise((_, reject) => setTimeout(() => reject(new Error('timeout')), 5000)),
      ]);
      const ms = Date.now() - t;
      return svc('logs', 'log storage', ms > SLOW_MS ? 'degraded' : 'operational', ms, ms > SLOW_MS ? 'slow responses' : 'transcripts available');
    } catch (err) {
      return svc('logs', 'log storage', 'down', null, err.message === 'timeout' ? 'timed out' : 'could not read transcripts');
    }
  }

  // aggregate only, so one customer cannot see how many other bots are running
  function checkGateway() {
    const clients = [...running.values()].map((r) => r.instance?.client).filter(Boolean);
    if (support?.instance?.client) clients.push(support.instance.client);
    if (clients.length === 0) return svc('gateway', 'discord gateway', 'operational', null, 'no bots running');
    const ready = clients.filter((c) => c.ws?.status === 0);
    const pings = ready.map((c) => c.ws.ping).filter((n) => n >= 0);
    const avg = pings.length ? Math.round(pings.reduce((a, b) => a + b, 0) / pings.length) : null;
    if (ready.length === 0) return svc('gateway', 'discord gateway', 'down', null, 'no bots are connected');
    if (ready.length < clients.length) return svc('gateway', 'discord gateway', 'degraded', avg, 'some bots are reconnecting');
    return svc('gateway', 'discord gateway', avg !== null && avg > 800 ? 'degraded' : 'operational', avg, 'all bots connected');
  }

  // collapses several checks into one brief row (worst status wins)
  function combine(id, name, list) {
    const live = list.filter((x) => x.status !== 'unconfigured' && x.status !== 'unknown');
    const order = { operational: 0, degraded: 1, down: 2 };
    const worst = live.reduce((w, x) => (order[x.status] > order[w] ? x.status : w), 'operational');
    const latency = live.find((x) => x.latencyMs != null)?.latencyMs ?? null;
    return svc(id, name, worst, latency, '');
  }

  // shared by every viewer and cached briefly so the status page cannot hammer discord / github
  const serviceCache = { at: 0, value: null, pending: null };
  async function checkServices() {
    if (serviceCache.value && Date.now() - serviceCache.at < 15 * 1000) return serviceCache.value;
    if (serviceCache.pending) return serviceCache.pending;
    serviceCache.pending = Promise.all([checkDiscordApi(), checkDatabase(), checkLogStorage()])
      .then(([api, database, logs]) => {
        const value = [
          combine('discord', 'discord', [api, checkGateway()]),
          combine('storage', 'storage', [database, logs]),
        ];
        serviceCache.value = value;
        serviceCache.at = Date.now();
        return value;
      })
      .finally(() => {
        serviceCache.pending = null;
      });
    return serviceCache.pending;
  }

  app.get('/api/status', auth, async (req, res) => {
    try {
      const [services, { licenses, guildById, perms }] = await Promise.all([checkServices(), accessibleLicenses(req.discord)]);
      const blacklist = await loadBlacklistedIds(licenses);
      const now = unixNow();
      const entries = [...licenses.entries()].filter(([id]) => perms.get(id).has('status'));

      const eventSnaps = await Promise.all(
        entries.map(([id]) => db.collection('statusevents').where('guildid', '==', id).get().catch(() => null))
      );
      const eventsByGuild = entries.map(([, ], i) =>
        (eventSnaps[i]?.docs ?? [])
          .map((d) => {
            const x = d.data();
            return { type: x.type, by: x.by ? String(x.by) : null, detail: x.detail || null, at: toUnix(x.at) };
          })
          .sort((a, b) => (b.at || 0) - (a.at || 0))
          .slice(0, 8)
      );

      const byIds = new Set(eventsByGuild.flat().map((e) => e.by).filter((v) => v && isSnowflake(v)));
      const profiles = byIds.size ? await resolveUsers([...byIds]) : new Map();

      const bots = entries.map(([id, lic], i) => {
        const view = licenseView(id, lic, blacklist, now);
        const guild = guildById.get(id);
        const run = instanceFor(id);
        const client = run?.client;
        const connected = Boolean(client && client.ws?.status === 0);
        const ping = connected && client.ws.ping >= 0 ? Math.round(client.ws.ping) : null;

        let state;
        if (restarting.has(id)) state = 'restarting';
        else if (LOCKED_STATUSES.has(view.status)) state = 'stopped';
        else if (!run) state = 'down';
        else if (!connected || (ping !== null && ping > 800)) state = 'degraded';
        else state = 'operational';

        return {
          id,
          name: guild?.name || `server ${id.slice(0, 6)}`,
          icon: guild?.icon ? `https://cdn.discordapp.com/icons/${id}/${guild.icon}.png?size=128` : null,
          license: view.status,
          main: isSupport(id),
          canRestart: perms.get(id).has('bot'),
          state,
          connected,
          ping,
          uptime: connected && client.uptime ? Math.floor(client.uptime / 1000) : null,
          startedat: client?.readyAt ? Math.floor(client.readyAt.getTime() / 1000) : null,
          botTag: client?.user?.tag ?? null,
          lasterror: lic.lasterror || null,
          notice: view.status === 'disputed' ? DISPUTE_ERROR : null,
          events: eventsByGuild[i].map((e) => ({
            type: e.type,
            at: e.at,
            detail: e.detail,
            byName: e.by === req.discord.user.id ? 'you' : profiles.get(e.by)?.displayName ?? null,
          })),
        };
      });
      bots.sort((a, b) => a.name.localeCompare(b.name));

      res.json({ services, bots, apiUptime: Math.floor(process.uptime()), serverTime: now });
    } catch (err) {
      console.error('[dashboard] /api/status failed:', err);
      res.status(500).json({ error: 'could not load status' });
    }
  });

  /* ---------------- license keys ---------------- */
  // keys/{CODE}: { code, duration (seconds), maxuses, uses, redeemedby: [{ userid, guildid, at }], note, createdby, createdat }

  const KEY_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // no 0 O 1 I, so keys are easy to read out
  const MAX_DURATION = 10 * 365 * 24 * 3600;
  const httpError = (status, message) => Object.assign(new Error(message), { status });

  function makeKey() {
    const part = () => Array.from({ length: 4 }, () => KEY_ALPHABET[crypto.randomInt(KEY_ALPHABET.length)]).join('');
    return `${part()}-${part()}-${part()}`;
  }

  // accepts "abcd efgh ijkl", "abcd-efgh-ijkl", "ABCDEFGHIJKL"... returns XXXX-XXXX-XXXX or null
  function normalizeKey(input) {
    const raw = String(input ?? '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    if (raw.length !== 12) return null;
    return `${raw.slice(0, 4)}-${raw.slice(4, 8)}-${raw.slice(8)}`;
  }

  app.post('/api/admin/keys', auth, adminOnly, async (req, res) => {
    const bad = (msg) => res.status(400).json({ error: msg });
    const count = Number(req.body?.count);
    const uses = Number(req.body?.uses);
    const duration = Number(req.body?.duration);
    const note = String(req.body?.note ?? '').trim().slice(0, 60);

    if (!Number.isInteger(count) || count < 1 || count > 100) return bad('amount must be between 1 and 100');
    if (!Number.isInteger(uses) || uses < 1 || uses > 1000) return bad('uses must be between 1 and 1000');
    if (!Number.isInteger(duration) || duration < 3600) return bad('time must be at least 1 hour');
    if (duration > MAX_DURATION) return bad('time cannot be more than 10 years');

    try {
      const created = [];
      for (let i = 0; i < count; i += 1) {
        for (let attempt = 0; attempt < 5; attempt += 1) {
          const code = makeKey();
          try {
            await db.collection('keys').doc(code).create({
              code,
              duration,
              maxuses: uses,
              uses: 0,
              redeemedby: [],
              note,
              createdby: req.discord.user.id,
              createdat: new Date(),
            });
            created.push(code);
            break;
          } catch (err) {
            if (err.code !== 6) throw err; // 6 = already exists, try a new code
          }
        }
      }
      audit(req, 'keys generated', `${created.length} key(s), ${duration}s each, ${uses} use(s)${note ? `, note: ${note}` : ''}`);
      res.json({ ok: true, keys: created, duration, uses });
    } catch (err) {
      console.error('[dashboard] key generation failed:', err.message);
      res.status(500).json({ error: 'could not generate keys' });
    }
  });

  app.get('/api/admin/keys', auth, adminOnly, async (_req, res) => {
    try {
      const snap = await db.collection('keys').get();
      const keys = snap.docs
        .map((d) => {
          const x = d.data();
          return {
            code: d.id,
            duration: x.duration || 0,
            maxuses: x.maxuses || 1,
            uses: x.uses || 0,
            note: x.note || '',
            createdat: toUnix(x.createdat),
            redemptions: (x.redeemedby || []).map((r) => ({
              userid: String(r.userid),
              guildid: String(r.guildid),
              at: toUnix(r.at),
            })),
          };
        })
        .sort((a, b) => (b.createdat || 0) - (a.createdat || 0))
        .slice(0, 1000);
      res.json({ keys });
    } catch (err) {
      console.error('[dashboard] key list failed:', err.message);
      res.status(500).json({ error: 'could not load keys' });
    }
  });

  app.delete('/api/admin/keys/:code', auth, adminOnly, async (req, res) => {
    const code = normalizeKey(req.params.code);
    if (!code) return res.status(400).json({ error: 'invalid key' });
    try {
      const ref = db.collection('keys').doc(code);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that key does not exist' });
      await ref.delete();
      audit(req, 'key revoked', `${code.slice(0, 4)}-****`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] key delete failed:', err.message);
      res.status(500).json({ error: 'could not delete that key' });
    }
  });

  // a user can only try 10 keys a minute, so keys cannot be brute forced
  const redeemAttempts = new Map(); // userId -> { count, resetAt }
  function redeemLimited(userId) {
    const now = Date.now();
    if (redeemAttempts.size > 5000) redeemAttempts.clear();
    const entry = redeemAttempts.get(userId);
    if (!entry || entry.resetAt < now) {
      redeemAttempts.set(userId, { count: 1, resetAt: now + 60 * 1000 });
      return false;
    }
    entry.count += 1;
    return entry.count > 10;
  }

  app.post('/api/keys/redeem', auth, async (req, res) => {
    const { user, guilds } = req.discord;
    if (redeemLimited(user.id)) return res.status(429).json({ error: 'too many attempts, wait a minute and try again' });

    const serverId = String(req.body?.serverId ?? '').trim();
    if (!isSnowflake(serverId)) return res.status(400).json({ error: 'choose a server first' });

    const code = normalizeKey(req.body?.key);
    if (!code) return res.status(400).json({ error: 'that is not a valid key' });

    try {
      const keyRef = db.collection('keys').doc(code);
      const licRef = db.collection('whitelist').doc(serverId);

      const result = await db.runTransaction(async (tx) => {
        const keySnap = await tx.get(keyRef);
        if (!keySnap.exists) throw httpError(404, 'that key is not valid');
        const key = keySnap.data();
        const redeemedby = Array.isArray(key.redeemedby) ? key.redeemedby : [];
        if ((key.uses || 0) >= (key.maxuses || 1)) throw httpError(410, 'that key has already been used up');
        if (redeemedby.some((r) => String(r.userid) === user.id)) throw httpError(409, 'you have already redeemed this key');

        const licSnap = await tx.get(licRef);
        if (!licSnap.exists) throw httpError(404, 'that server is not whitelisted');
        const lic = normalize(serverId, licSnap.data());
        const guild = guilds.find((g) => g.id === serverId);
        if (lic.ownerid !== user.id && !(guild && canManage(guild))) throw httpError(403, 'you do not manage this server');

        const [bg, bo] = await Promise.all([
          tx.get(db.collection('blacklist').doc(serverId)),
          tx.get(db.collection('blacklist').doc(lic.ownerid || '0')),
        ]);
        if (bg.exists || bo.exists || lic.status === 'blacklisted') throw httpError(403, 'this server is blacklisted');
        if (lic.disputed) throw httpError(403, DISPUTE_ERROR);

        const current = Number(lic.expiresat) || 0;
        if (lic.lifetime === true || current >= LIFETIME_THRESHOLD) {
          throw httpError(400, 'this server already has a lifetime license');
        }

        const now = unixNow();
        const expiresat = Math.max(current, now) + Number(key.duration);

        tx.update(keyRef, {
          uses: (key.uses || 0) + 1,
          redeemedby: [...redeemedby, { userid: user.id, guildid: serverId, at: new Date() }],
        });
        tx.set(
          licRef,
          {
            expiresat,
            status: 'active',
            renewalnoticefor: null,
            expirynoticefor: null,
            renewalnoticeforfailed: null,
            expirynoticeforfailed: null,
            updatedat: new Date(),
          },
          { merge: true }
        );
        return { added: Number(key.duration), expiresat };
      });

      console.log(`[dashboard] key ${code.slice(0, 4)}-**** redeemed by ${user.id} for guild ${serverId}`);
      logAction(serverId, req, 'key redeemed', `added ${Math.round(result.added / 86400)} day(s)`);
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error('[dashboard] redeem failed:', err.message);
      res.status(500).json({ error: 'could not redeem that key' });
    }
  });

  /* ---------------- owner panel: access, audit log, broadcast, restart all ---------------- */

  // panel users added from the website (panelaccess/{userId}); cached briefly so admin checks stay cheap
  const accessCache = { at: 0, ids: new Set() };
  async function dynamicAdminIds() {
    if (Date.now() - accessCache.at < 15 * 1000) return accessCache.ids;
    const snap = await db.collection('panelaccess').get();
    accessCache.ids = new Set(snap.docs.map((d) => d.id));
    accessCache.at = Date.now();
    return accessCache.ids;
  }
  async function isPanelAdmin(userId) {
    if (ADMIN_IDS.has(userId)) return true;
    try {
      return (await dynamicAdminIds()).has(userId);
    } catch (err) {
      console.warn('[dashboard] could not read panel access:', err.message);
      return false;
    }
  }

  // every owner panel action is written here (auditlog/{auto id}). never put tokens or full keys in `detail`.
  async function audit(req, action, detail = '') {
    try {
      await db.collection('auditlog').add({
        at: new Date(),
        actor: req.discord.user.id,
        action,
        detail: String(detail).slice(0, 300),
      });
    } catch (err) {
      console.warn(`[dashboard] could not write audit log (${action}): ${err.message}`);
    }
  }

  app.get('/api/admin/access', auth, adminOnly, async (req, res) => {
    try {
      const snap = await db.collection('panelaccess').get();
      const rows = snap.docs.map((d) => ({
        userid: d.id,
        addedby: d.data().addedby ? String(d.data().addedby) : null,
        addedat: toUnix(d.data().addedat),
      }));
      const ids = [...new Set([...ADMIN_IDS, ...rows.flatMap((r) => [r.userid, r.addedby])].filter((v) => v && isSnowflake(v)))];
      const profiles = await resolveUsers(ids);
      res.json({
        canManage: ADMIN_IDS.has(req.discord.user.id),
        primary: [...ADMIN_IDS].map((id) => profileOf(profiles, id)),
        users: rows
          .sort((a, b) => (b.addedat || 0) - (a.addedat || 0))
          .map((r) => ({ user: profileOf(profiles, r.userid), addedby: r.addedby ? profileOf(profiles, r.addedby) : null, addedat: r.addedat })),
      });
    } catch (err) {
      console.error('[dashboard] access list failed:', err.message);
      res.status(500).json({ error: 'could not load panel access' });
    }
  });

  app.post('/api/admin/access', auth, adminOnly, primaryOnly, async (req, res) => {
    const userId = String(req.body?.userId ?? '').trim();
    if (!isSnowflake(userId)) return res.status(400).json({ error: 'that is not a valid discord user id' });
    if (ADMIN_IDS.has(userId)) return res.status(400).json({ error: 'that user is already a primary admin' });
    try {
      await db.collection('panelaccess').doc(userId).set({ userid: userId, addedby: req.discord.user.id, addedat: new Date() });
      accessCache.at = 0;
      audit(req, 'access added', `gave ${userId} access to the owner panel`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] access add failed:', err.message);
      res.status(500).json({ error: 'could not add that user' });
    }
  });

  app.delete('/api/admin/access/:userId', auth, adminOnly, primaryOnly, async (req, res) => {
    const userId = req.params.userId;
    if (!isSnowflake(userId)) return res.status(400).json({ error: 'invalid user id' });
    if (ADMIN_IDS.has(userId)) return res.status(400).json({ error: 'primary admins cannot be removed' });
    try {
      const ref = db.collection('panelaccess').doc(userId);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that user does not have access' });
      await ref.delete();
      accessCache.at = 0;
      audit(req, 'access removed', `removed ${userId} from the owner panel`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] access remove failed:', err.message);
      res.status(500).json({ error: 'could not remove that user' });
    }
  });

  app.get('/api/admin/audit', auth, adminOnly, async (_req, res) => {
    try {
      const snap = await db.collection('auditlog').orderBy('at', 'desc').limit(200).get();
      const rows = snap.docs.map((d) => {
        const x = d.data();
        return { id: d.id, actor: String(x.actor || ''), action: x.action || '', detail: x.detail || '', at: toUnix(x.at) };
      });
      const profiles = await resolveUsers([...new Set(rows.map((r) => r.actor).filter(isSnowflake))]);
      res.json({ entries: rows.map((r) => ({ id: r.id, action: r.action, detail: r.detail, at: r.at, actor: profileOf(profiles, r.actor) })) });
    } catch (err) {
      console.error('[dashboard] audit read failed:', err.message);
      res.status(500).json({ error: 'could not load the log' });
    }
  });

  // long actions (restart all, messaging) run as jobs the page polls for progress
  const jobs = new Map();
  let restartAllJob = null;
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

  function newJob(type, total, by) {
    const job = { id: crypto.randomBytes(6).toString('hex'), type, total, done: 0, ok: 0, failed: 0, results: [], finished: false, by, startedat: unixNow() };
    jobs.set(job.id, job);
    if (jobs.size > 20) jobs.delete(jobs.keys().next().value);
    return job;
  }
  function record(job, label, ok, error = null) {
    job.done += 1;
    if (ok) job.ok += 1;
    else job.failed += 1;
    if (job.results.length < 500) job.results.push({ label, ok, error });
  }
  const guildLabel = (id) => clientFor(id)?.guilds?.cache?.get(id)?.name || id;

  app.get('/api/admin/jobs/:id', auth, adminOnly, (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job) return res.status(404).json({ error: 'that job no longer exists' });
    res.json(job);
  });

  app.post('/api/admin/restart-all', auth, adminOnly, async (req, res) => {
    if (restartAllJob && !restartAllJob.finished) return res.status(409).json({ error: 'a restart is already in progress' });
    try {
      const [wl, bl] = await Promise.all([db.collection('whitelist').get(), db.collection('blacklist').get()]);
      const blacklistIds = new Set(bl.docs.map((d) => d.id));
      const now = unixNow();
      const list = wl.docs
        .map((d) => [d.id, normalize(d.id, d.data())])
        .filter(([id, lic]) => ['active', 'error'].includes(licenseView(id, lic, blacklistIds, now).status));
      if (list.length === 0) return res.status(400).json({ error: 'there are no bots to restart' });

      const job = newJob('restart', list.length, req.discord.user.id);
      restartAllJob = job;
      audit(req, 'restart all', `${list.length} bot(s)`);
      res.json({ jobId: job.id, total: job.total });

      (async () => {
        for (const [id, lic] of list) {
          const label = guildLabel(id);
          if (restarting.has(id)) {
            record(job, label, false, 'already restarting');
          } else {
            restarting.add(id);
            lastRestart.set(id, Date.now());
            try {
              const r = await restartBot(id, lic, req.discord.user.id);
              record(job, label, r.ok, r.ok ? null : r.error);
            } catch (err) {
              record(job, label, false, String(err.message).slice(0, 120));
            } finally {
              restarting.delete(id);
            }
          }
          await sleep(1500);
        }
        job.finished = true;
      })();
    } catch (err) {
      console.error('[dashboard] restart all failed:', err.message);
      res.status(500).json({ error: 'could not start the restart' });
    }
  });

  // dm license owners through their own modmail bot. mode "global" = every owner, "specific" = owners of guildIds
  app.post('/api/admin/messages', auth, adminOnly, async (req, res) => {
    const bad = (msg) => res.status(400).json({ error: msg });
    const mode = req.body?.mode;
    const content = typeof req.body?.content === 'string' ? req.body.content.trim() : '';
    const title = typeof req.body?.title === 'string' ? req.body.title.trim().slice(0, 100) : '';
    if (mode !== 'global' && mode !== 'specific') return bad('mode must be global or specific');
    if (!content) return bad('write a message first');
    if (content.length > 2000) return bad('message is too long (max 2000)');

    let guildIds = [];
    if (mode === 'specific') {
      guildIds = Array.isArray(req.body?.guildIds) ? [...new Set(req.body.guildIds.map(String))] : [];
      if (guildIds.length === 0) return bad('choose at least one server');
      if (guildIds.length > 200 || !guildIds.every(isSnowflake)) return bad('invalid server list');
    }

    try {
      const wl = await db.collection('whitelist').get();
      let docs = wl.docs.map((d) => [d.id, normalize(d.id, d.data())]);
      if (mode === 'specific') docs = docs.filter(([id]) => guildIds.includes(id));
      if (docs.length === 0) return bad('no matching servers');

      // one message per owner, sent through the first of their bots that is connected
      const owners = new Map(); // ownerId -> { via: guildId | null, label }
      for (const [id, lic] of docs) {
        if (!lic.ownerid) continue;
        const connected = clientFor(id)?.ws?.status === 0;
        const entry = owners.get(lic.ownerid) ?? { via: null, label: guildLabel(id) };
        if (!entry.via && connected) entry.via = id;
        owners.set(lic.ownerid, entry);
      }
      if (owners.size === 0) return bad('no owners to message');

      const job = newJob('message', owners.size, req.discord.user.id);
      audit(req, 'message', `${mode}, ${owners.size} owner(s): ${content.slice(0, 80)}`);
      res.json({ jobId: job.id, total: job.total });

      (async () => {
        for (const [ownerId, { via, label }] of owners) {
          const name = `${label} (${ownerId})`;
          if (!via) {
            record(job, name, false, 'bot is offline');
          } else {
            try {
              const client = clientFor(via);
              const user = await client.users.fetch(ownerId);
              await user.send({ embeds: [{ title: title || 'message from the modmail team', description: content, color: 0x5865f2 }] });
              record(job, name, true);
            } catch (err) {
              record(job, name, false, err.code === 50007 ? 'dms are closed' : String(err.message).slice(0, 120));
            }
          }
          await sleep(400);
        }
        job.finished = true;
      })();
    } catch (err) {
      console.error('[dashboard] message owners failed:', err.message);
      res.status(500).json({ error: 'could not send the message' });
    }
  });

  /* ---------------- dashboard action log (per server, visible to everyone with access to it) ---------------- */
  // dashlog/{guildId}/entries/{auto id}: { at, actor, action, detail, changes: [{ field, from, to }] }
  async function logAction(guildId, req, action, detail = '', changes = []) {
    try {
      await db
        .collection('dashlog')
        .doc(guildId)
        .collection('entries')
        .add({ at: new Date(), actor: req.discord.user.id, action, detail: String(detail).slice(0, 300), changes: changes.slice(0, 25) });
    } catch (err) {
      console.warn(`[dashboard] could not write action log (${action}): ${err.message}`);
    }
  }

  app.get('/api/servers/:id/actions', auth, serverAccess, needs('logs'), async (req, res) => {
    try {
      const snap = await db.collection('dashlog').doc(req.license.id).collection('entries').orderBy('at', 'desc').limit(200).get();
      const rows = snap.docs.map((d) => {
        const x = d.data();
        return {
          id: d.id,
          actor: String(x.actor || ''),
          action: x.action || '',
          detail: x.detail || '',
          changes: Array.isArray(x.changes) ? x.changes : [],
          at: toUnix(x.at),
        };
      });
      const profiles = await resolveUsers([...new Set(rows.map((r) => r.actor).filter(isSnowflake))]);
      res.json({ entries: rows.map((r) => ({ ...r, actor: profileOf(profiles, r.actor) })) });
    } catch (err) {
      console.error('[dashboard] action log read failed:', err.message);
      res.status(500).json({ error: 'could not load the action log' });
    }
  });

  /* ---------------- owner tools: maintenance, transfers, compensation, reminders, stats, customers ---------------- */

  // writes in groups, because a firestore batch is limited to 500 operations
  async function writeInChunks(ops) {
    for (let i = 0; i < ops.length; i += 400) {
      const batch = db.batch();
      ops.slice(i, i + 400).forEach((op) => op(batch));
      await batch.commit();
    }
  }

  // maintenance banner. the read is public because the banner also shows on the login page.
  const maintenanceRef = db.collection('config').doc('maintenance');
  const maintenanceCache = { at: 0, value: { enabled: false, message: '' } };

  app.get('/api/maintenance', async (_req, res) => {
    try {
      if (Date.now() - maintenanceCache.at > 15 * 1000) {
        const x = (await maintenanceRef.get()).data() || {};
        maintenanceCache.value = { enabled: x.enabled === true, message: typeof x.message === 'string' ? x.message : '' };
        maintenanceCache.at = Date.now();
      }
      res.json(maintenanceCache.value);
    } catch (err) {
      console.warn('[dashboard] maintenance read failed:', err.message);
      res.json(maintenanceCache.value);
    }
  });

  app.put('/api/admin/maintenance', auth, adminOnly, async (req, res) => {
    const enabled = req.body?.enabled === true;
    const message = String(req.body?.message ?? '').trim();
    if (enabled && !message) return res.status(400).json({ error: 'write a message for the banner first' });
    if (message.length > 300) return res.status(400).json({ error: 'message is too long (max 300)' });
    try {
      await maintenanceRef.set({ enabled, message, updatedby: req.discord.user.id, updatedat: new Date() });
      maintenanceCache.value = { enabled, message };
      maintenanceCache.at = Date.now();
      audit(req, 'maintenance', enabled ? `turned on: ${message.slice(0, 120)}` : 'turned off');
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] maintenance save failed:', err.message);
      res.status(500).json({ error: 'could not save maintenance mode' });
    }
  });

  // the update log behind the icon in the site header (updates/{auto id}: { title, body, by, at })
  const updatesCache = { at: 0, value: null };

  app.get('/api/updates', auth, async (_req, res) => {
    try {
      if (!updatesCache.value || Date.now() - updatesCache.at > 30 * 1000) {
        const snap = await db.collection('updates').orderBy('at', 'desc').limit(50).get();
        updatesCache.value = snap.docs.map((d) => ({ id: d.id, title: d.data().title || '', body: d.data().body || '', at: toUnix(d.data().at) }));
        updatesCache.at = Date.now();
      }
      res.json({ updates: updatesCache.value });
    } catch (err) {
      console.error('[dashboard] update log read failed:', err.message);
      res.status(500).json({ error: 'could not load updates' });
    }
  });

  app.post('/api/admin/updates', auth, adminOnly, async (req, res) => {
    const title = String(req.body?.title ?? '').trim();
    const body = String(req.body?.body ?? '').trim();
    if (!title || !body) return res.status(400).json({ error: 'write a title and the update first' });
    if (title.length > 100) return res.status(400).json({ error: 'title is too long (max 100)' });
    if (body.length > 2000) return res.status(400).json({ error: 'update is too long (max 2000)' });
    try {
      await db.collection('updates').add({ title, body, by: req.discord.user.id, at: new Date() });
      updatesCache.value = null;
      audit(req, 'update posted', title);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] update post failed:', err.message);
      res.status(500).json({ error: 'could not post that update' });
    }
  });

  app.delete('/api/admin/updates/:id', auth, adminOnly, async (req, res) => {
    const id = req.params.id;
    if (!/^[A-Za-z0-9]{1,40}$/.test(id)) return res.status(400).json({ error: 'invalid update' });
    try {
      const ref = db.collection('updates').doc(id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'that update does not exist' });
      await ref.delete();
      updatesCache.value = null;
      audit(req, 'update deleted', String(snap.data().title || ''));
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] update delete failed:', err.message);
      res.status(500).json({ error: 'could not delete that update' });
    }
  });

  // one-time actions a customer has used up. licenselimits/{action}_{user|server}_{id}, never cleared.
  const limitRefs = (action, scopes) => scopes.map(([scope, id]) => db.collection('licenselimits').doc(`${action}_${scope}_${id}`));

  // moves a license to another server. the terms allow one transfer per plan, so a second needs override.
  // a customer moving their own license (customerId) also uses up that account's and both servers' transfer.
  async function moveLicense(from, to, { override = false, customerId = null } = {}) {
    if (!isSnowflake(from) || !isSnowflake(to)) throw httpError(400, 'enter a valid server id');
    if (from === to) throw httpError(400, 'that is the same server');
    if (isSupport(to)) throw httpError(400, 'that server cannot be used');

    const fromRef = db.collection('whitelist').doc(from);
    const toRef = db.collection('whitelist').doc(to);
    const claims = customerId ? limitRefs('transfer', [['user', customerId], ['server', from], ['server', to]]) : [];
    const [fromSnap, toSnap, ...claimed] = await db.getAll(fromRef, toRef, ...claims);
    if (!fromSnap.exists) throw httpError(404, 'that server is not whitelisted');
    if (toSnap.exists) throw httpError(409, 'the new server already has a license');
    if (claimed.some((s) => s.exists)) throw httpError(409, 'this account or server has already used its transfer');

    const lic = normalize(from, fromSnap.data());
    const used = Number(lic.transfers) || 0;
    if (used >= 1 && !override) throw httpError(409, 'this plan has already used its transfer');

    const listed = await db.getAll(...[from, to, lic.ownerid || '0'].map((id) => db.collection('blacklist').doc(id)));
    if (listed.some((s) => s.exists)) throw httpError(403, 'that server or owner is blacklisted');

    // the bot leaves the old server's channels behind, so open tickets would be stranded
    const open = await db.collection('tickets').where('guildid', '==', from).where('status', '==', 'open').count().get();
    if (open.data().count > 0) throw httpError(409, `close the ${open.data().count} open ticket(s) on the old server first`);

    let token;
    try {
      token = decryptToken(lic.tokenenc);
    } catch {
      throw httpError(500, 'the saved bot token could not be read');
    }
    let target;
    try {
      target = await discordAsBot(`/guilds/${to}`, token);
    } catch {
      throw httpError(400, 'invite the bot to the new server first');
    }

    // saved messages, titles and blocks move with the license. their ids start with the server id.
    const ops = [];
    const moved = [];
    for (const name of ['messages', 'titles', 'blocks']) {
      const snap = await db.collection(name).where('guildid', '==', from).get();
      for (const d of snap.docs) {
        const next = db.collection(name).doc(`${to}${d.id.slice(from.length)}`);
        ops.push((b) => b.set(next, { ...d.data(), guildid: to }));
        moved.push(d.ref);
      }
    }

    // channel and role ids belong to the old server, so everything except those carries over
    const settingsRef = db.collection('settings').doc(from);
    const settingsSnap = await settingsRef.get();
    if (settingsSnap.exists) {
      const { modcategoryid, modroleid, modmaillogchannelid, imagelogchannelid, staffroles, ...kept } = settingsSnap.data();
      ops.push((b) => b.set(db.collection('settings').doc(to), kept, { merge: true }));
      moved.push(settingsRef);
    }

    // who was given access belongs to the old server, so a transfer starts clean
    moved.push(db.collection('serverperms').doc(from));

    // closed tickets follow so the license owner keeps their logs, but they stay hidden from the new server's staff
    const closed = await db.collection('tickets').where('guildid', '==', from).where('status', '==', 'closed').get();
    closed.docs.forEach((d) => ops.push((b) => b.update(d.ref, { guildid: to, transferredfrom: d.data().transferredfrom || from })));

    await writeInChunks(ops);

    // license last and in one step, so the bot can never run on both servers from one license
    await db.runTransaction(async (tx) => {
      const [src, dst] = [await tx.get(fromRef), await tx.get(toRef)];
      if (!src.exists) throw httpError(404, 'that server is not whitelisted');
      if (dst.exists) throw httpError(409, 'the new server already has a license');
      if (claims.length && (await tx.getAll(...claims)).some((s) => s.exists)) throw httpError(409, 'this account or server has already used its transfer');
      tx.set(toRef, { ...src.data(), guildid: to, transfers: used + 1, transferredfrom: from, updatedat: new Date() });
      tx.delete(fromRef);
      claims.forEach((ref) => tx.set(ref, { action: 'transfer', by: customerId, from, to, at: new Date() }));
    });

    await writeInChunks(moved.map((ref) => (b) => b.delete(ref)));
    return { serverName: target.name, transfer: used + 1 };
  }

  app.post('/api/admin/whitelist/:id/transfer', auth, adminOnly, async (req, res) => {
    const from = req.params.id;
    const to = String(req.body?.guildId ?? '').trim();
    try {
      const { serverName, transfer } = await moveLicense(from, to, { override: req.body?.override === true });
      audit(req, 'license transfer', `${from} to ${to} (transfer ${transfer})`);
      logAction(to, req, 'license transferred', `moved from server ${from}`);
      res.json({ ok: true, serverName });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error('[dashboard] transfer failed:', err.message);
      res.status(500).json({ error: 'could not transfer that license' });
    }
  });

  // adds time to every running license, for downtime that was our fault
  app.post('/api/admin/compensate', auth, adminOnly, async (req, res) => {
    const hours = Number(req.body?.hours);
    const reason = String(req.body?.reason ?? '').trim().slice(0, 120);
    if (!Number.isInteger(hours) || hours < 1 || hours > 720) return res.status(400).json({ error: 'hours must be between 1 and 720' });
    if (!reason) return res.status(400).json({ error: 'give a reason' });

    try {
      const [wl, bl] = await Promise.all([db.collection('whitelist').get(), db.collection('blacklist').get()]);
      const blacklistIds = new Set(bl.docs.map((d) => d.id));
      const now = unixNow();
      const list = wl.docs.filter((d) => {
        const view = licenseView(d.id, normalize(d.id, d.data()), blacklistIds, now);
        return !view.lifetime && (view.status === 'active' || view.status === 'error');
      });
      if (list.length === 0) return res.status(400).json({ error: 'there are no licenses to compensate' });

      const seconds = hours * 3600;
      await writeInChunks(list.map((d) => (b) => b.update(d.ref, { expiresat: FieldValue.increment(seconds), updatedat: new Date() })));
      audit(req, 'compensation', `+${hours}h for ${list.length} license(s): ${reason}`);
      await Promise.all(list.map((d) => logAction(d.id, req, 'time compensated', `+${hours} hour(s): ${reason}`)));
      res.json({ ok: true, count: list.length });
    } catch (err) {
      console.error('[dashboard] compensate failed:', err.message);
      res.status(500).json({ error: 'could not add the time' });
    }
  });

  // dm one owner about their license, through their own bot or the main bot if that fails
  app.post('/api/admin/whitelist/:id/remind', auth, adminOnly, async (req, res) => {
    const id = req.params.id;
    if (!isSnowflake(id)) return res.status(400).json({ error: 'invalid server id' });
    try {
      const ref = db.collection('whitelist').doc(id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'that server is not whitelisted' });
      const lic = normalize(id, snap.data());
      if (!lic.ownerid) return res.status(400).json({ error: 'this license has no owner' });

      const last = toUnix(lic.lastreminderat);
      if (last && unixNow() - last < 3600) return res.status(429).json({ error: 'this owner was reminded in the last hour' });

      const serverName = clientFor(id)?.guilds?.cache?.get(id)?.name ?? support?.client?.guilds?.cache?.get(id)?.name;
      let sent = false;
      for (const client of [clientFor(id), support?.client]) {
        if (!client?.isReady?.()) continue;
        try {
          const owner = await client.users.fetch(lic.ownerid);
          await owner.send({ embeds: [renewalNotice(client, serverName)] });
          sent = true;
          break;
        } catch (err) {
          console.warn(`[dashboard] reminder dm for ${id} failed: ${err.message}`);
        }
      }
      if (!sent) return res.status(502).json({ error: 'could not dm that owner, their dms may be closed' });

      await ref.set({ lastreminderat: new Date() }, { merge: true });
      audit(req, 'reminder sent', `${id} owner ${lic.ownerid}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] reminder failed:', err.message);
      res.status(500).json({ error: 'could not send the reminder' });
    }
  });

  app.get('/api/admin/stats', auth, adminOnly, async (_req, res) => {
    try {
      const countTickets = (status) => db.collection('tickets').where('status', '==', status).count().get();
      const monthAgo = new Date(Date.now() - 30 * 86400 * 1000);
      // shortcut: the ticket and purchase lists are read in full to count people and money. fine at this size,
      // move to running totals like stats/public_metrics if either grows into the tens of thousands
      const [wl, bl, keySnap, open, closed, recent, ticketUsers, purchaseSnap, blocks, metricsSnap] = await Promise.all([
        db.collection('whitelist').get(),
        db.collection('blacklist').get(),
        db.collection('keys').get(),
        countTickets('open'),
        countTickets('closed'),
        db.collection('tickets').where('createdat', '>=', monthAgo).count().get(),
        db.collection('tickets').select('userid').get(),
        db.collection('purchases').get(),
        db.collection('blocks').count().get(),
        db.collection('stats').doc('public_metrics').get(),
      ]);

      const blacklistIds = new Set(bl.docs.map((d) => d.id));
      const now = unixNow();
      const licenses = { total: wl.size, active: 0, expired: 0, blacklisted: 0, error: 0, lifetime: 0, online: 0, expiring7: 0, expiring30: 0, new30: 0, selfservice: 0 };
      const owners = new Set();

      wl.docs.forEach((d) => {
        const lic = normalize(d.id, d.data());
        const view = licenseView(d.id, lic, blacklistIds, now);
        licenses[view.status] += 1;
        if (view.lifetime) licenses.lifetime += 1;
        if (view.online) licenses.online += 1;
        if (lic.ownerid) owners.add(lic.ownerid);
        if (lic.source === 'self-service') licenses.selfservice += 1;
        if ((toUnix(lic.createdat) || 0) >= now - 30 * 86400) licenses.new30 += 1;
        if (!view.lifetime && (view.status === 'active' || view.status === 'error')) {
          if (view.expiresat - now <= 7 * 86400) licenses.expiring7 += 1;
          if (view.expiresat - now <= 30 * 86400) licenses.expiring30 += 1;
        }
      });

      const keys = { total: keySnap.size, unused: 0, redemptions: 0 };
      keySnap.docs.forEach((d) => {
        const x = d.data();
        keys.redemptions += x.uses || 0;
        if ((x.uses || 0) < (x.maxuses || 1)) keys.unused += 1;
      });

      // money only counts live orders, so test checkouts never inflate the totals
      const sales = { orders: 0, revenue: 0, revenue30: 0, refunds: 0, refunded: 0, disputes: 0, discounted: 0, test: 0 };
      const spend = new Map(); // user id -> { spent, orders }
      purchaseSnap.docs.forEach((d) => {
        const p = d.data();
        if (orderMode(p) === 'test') {
          sales.test += 1;
          return;
        }
        if (p.disputeid) sales.disputes += 1;
        if (p.status === 'refunded') {
          sales.refunds += 1;
          sales.refunded += Number(p.amount) || 0;
        }
        if (p.status !== 'fulfilled') return;
        const amount = Number(p.amount) || 0;
        sales.orders += 1;
        sales.revenue += amount;
        if ((toUnix(p.paidat || p.createdat) || 0) >= now - 30 * 86400) sales.revenue30 += amount;
        if (p.discountcode) sales.discounted += 1;
        if (p.userid) {
          const s = spend.get(p.userid) || { spent: 0, orders: 0 };
          s.spent += amount;
          s.orders += 1;
          spend.set(p.userid, s);
        }
      });

      const serversOf = new Map();
      wl.docs.forEach((d) => {
        const owner = d.data().ownerid;
        if (owner) serversOf.set(owner, (serversOf.get(owner) || 0) + 1);
      });
      const topIds = [...new Set([...spend.keys(), ...serversOf.keys()])]
        .sort((a, b) => (spend.get(b)?.spent || 0) - (spend.get(a)?.spent || 0) || (serversOf.get(b) || 0) - (serversOf.get(a) || 0))
        .slice(0, 10);
      const profiles = await resolveUsers(topIds);
      const topCustomers = topIds.map((id) => ({
        id,
        username: profiles.get(id)?.username ?? null,
        avatarUrl: profiles.get(id)?.avatarUrl ?? avatarUrl({ id }),
        servers: serversOf.get(id) || 0,
        spent: spend.get(id)?.spent || 0,
        orders: spend.get(id)?.orders || 0,
      }));

      const metricsData = metricsSnap.data() || {};
      res.json({
        licenses,
        owners: owners.size,
        users: {
          customers: owners.size,
          paying: spend.size,
          ticketUsers: new Set(ticketUsers.docs.map((d) => d.data().userid).filter(Boolean)).size,
          blocked: blocks.data().count,
        },
        tickets: { open: open.data().count, closed: closed.data().count, last30: recent.data().count },
        activity: { messages: Number(metricsData.messagesLogged) || 0, apiRequests: Number(metricsData.apiRequests) || 0, botsRunning: running.size },
        sales,
        topCustomers,
        keys,
        blacklisted: bl.size,
      });
    } catch (err) {
      console.error('[dashboard] stats failed:', err.message);
      res.status(500).json({ error: 'could not load statistics' });
    }
  });

  // everything we hold about one discord user. never returns tokenenc.
  app.get('/api/admin/users/:id', auth, adminOnly, async (req, res) => {
    const id = req.params.id;
    if (!isSnowflake(id)) return res.status(400).json({ error: 'that is not a valid discord user id' });
    try {
      const [profiles, blSnap, accessSnap, wl, ticketSnap, blockSnap, keySnap, auditSnap] = await Promise.all([
        resolveUsers([id]),
        db.collection('blacklist').doc(id).get(),
        db.collection('panelaccess').doc(id).get(),
        db.collection('whitelist').where('ownerid', '==', id).get(),
        db.collection('tickets').where('userid', '==', id).get(),
        db.collection('blocks').where('userid', '==', id).get(),
        db.collection('keys').get(),
        db.collection('auditlog').where('actor', '==', id).limit(100).get(),
      ]);

      const owned = new Map(wl.docs.map((d) => [d.id, normalize(d.id, d.data())]));
      const blacklist = await loadBlacklistedIds(owned);
      const now = unixNow();

      const tickets = ticketSnap.docs
        .map((d) => {
          const x = d.data();
          const guildid = String(x.guildid || '');
          return { id: d.id, guildid, guild: guildLabel(guildid), status: x.status || 'unknown', createdat: toUnix(x.createdat), closedat: toUnix(x.closedat) };
        })
        .sort((a, b) => (b.createdat || 0) - (a.createdat || 0));
      const shown = tickets.slice(0, 200);
      const noteCounts = await Promise.all(shown.map((t) => db.collection('tickets').doc(t.id).collection('notes').count().get()));

      const redemptions = keySnap.docs.flatMap((d) =>
        (d.data().redeemedby || [])
          .filter((r) => String(r.userid) === id)
          .map((r) => ({ code: d.id, guildid: String(r.guildid), at: toUnix(r.at), duration: d.data().duration || 0 }))
      );

      res.json({
        user: profileOf(profiles, id),
        canDelete: ADMIN_IDS.has(req.discord.user.id),
        panelAccess: ADMIN_IDS.has(id) || accessSnap.exists,
        blacklisted: blSnap.exists ? { reason: blSnap.data().reason || '', addedat: toUnix(blSnap.data().addedat) } : null,
        licenses: [...owned.entries()].map(([guildid, lic]) => ({
          guildid,
          name: guildLabel(guildid),
          transfers: Number(lic.transfers) || 0,
          ...licenseView(guildid, lic, blacklist, now),
        })),
        ticketTotal: tickets.length,
        tickets: shown.map((t, i) => ({ ...t, notes: noteCounts[i].data().count })),
        blocks: blockSnap.docs.map((d) => ({ guildid: String(d.data().guildid || ''), guild: guildLabel(String(d.data().guildid || '')), blockedat: toUnix(d.data().blockedat) })),
        keys: redemptions,
        activity: auditSnap.docs
          .map((d) => ({ id: d.id, action: d.data().action || '', detail: d.data().detail || '', at: toUnix(d.data().at) }))
          .sort((a, b) => (b.at || 0) - (a.at || 0)),
      });
    } catch (err) {
      console.error('[dashboard] customer lookup failed:', err.message);
      res.status(500).json({ error: 'could not load that user' });
    }
  });

  // removes the transcript from firestore and the old copy in the github repo. one already gone counts as removed.
  async function deleteTranscript(ticketId) {
    await db.collection('transcripts').doc(ticketId).delete();
    const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO } = process.env;
    if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) return;

    const branch = process.env.GITHUB_BRANCH || 'main';
    const url = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/logs/${ticketId}.mdx`;
    const headers = {
      Accept: 'application/vnd.github+json',
      Authorization: `Bearer ${GITHUB_TOKEN}`,
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'modmail-dashboard',
    };

    // bots commit to the same repo while tickets close, so a conflict is worth retrying
    for (let attempt = 1; ; attempt += 1) {
      const info = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, { headers });
      if (info.status === 404) return;
      if (!info.ok) throw new Error(`github ${info.status}`);
      const { sha } = await info.json();

      const removed = await fetch(url, {
        method: 'DELETE',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ message: `docs: remove transcript for ticket #${ticketId}`, sha, branch }),
      });
      if (removed.ok || removed.status === 404) return;
      if (attempt >= 3 || (removed.status !== 409 && removed.status !== 422)) throw new Error(`github ${removed.status}`);
      await sleep(attempt * 1500);
    }
  }

  // erases a user's closed tickets: the transcript, the notes and the ticket itself. this cannot be undone.
  // open tickets are skipped because they still have a live channel. licenses, blocks, the blacklist and
  // key records are kept: they are needed to run the service and to stop keys being reused.
  const deletingUsers = new Set();
  app.delete('/api/admin/users/:id/data', auth, adminOnly, primaryOnly, async (req, res) => {
    const id = req.params.id;
    if (!isSnowflake(id)) return res.status(400).json({ error: 'that is not a valid discord user id' });
    if (req.body?.confirm !== id) return res.status(400).json({ error: 'type the user id to confirm' });
    if (deletingUsers.has(id)) return res.status(409).json({ error: 'this data is already being deleted' });

    try {
      const snap = await db.collection('tickets').where('userid', '==', id).get();
      const closed = snap.docs.filter((d) => d.data().status !== 'open');
      const skippedOpen = snap.size - closed.length;
      if (closed.length === 0) return res.json({ ok: true, jobId: null, total: 0, skippedOpen });

      deletingUsers.add(id);
      const job = newJob('delete', closed.length, req.discord.user.id);
      res.json({ ok: true, jobId: job.id, total: job.total, skippedOpen });

      (async () => {
        for (const ticket of closed) {
          try {
            // the transcript goes first, so a github failure leaves the ticket listed and the delete can be run again
            await deleteTranscript(ticket.id);
            const notes = await ticket.ref.collection('notes').get();
            await writeInChunks([...notes.docs.map((n) => (b) => b.delete(n.ref)), (b) => b.delete(ticket.ref)]);
            record(job, ticket.id, true);
          } catch (err) {
            record(job, ticket.id, false, String(err.message).slice(0, 120));
          }
          await sleep(300);
        }
        job.finished = true;
        deletingUsers.delete(id);
        audit(req, 'user data deleted', `${id}: ${job.ok} ticket(s) removed, ${job.failed} failed, ${skippedOpen} open skipped`);
      })();
    } catch (err) {
      deletingUsers.delete(id);
      console.error('[dashboard] user delete failed:', err.message);
      if (!res.headersSent) res.status(500).json({ error: 'could not delete that data' });
    }
  });

  /* ---------------- self service setup ---------------- */
  // a customer with a valid key sets up their own bot: key -> server -> bot token -> ticket category -> live bot

  function makeLimiter(limit, windowMs) {
    const hits = new Map(); // userId -> { count, resetAt }
    return (userId) => {
      const now = Date.now();
      if (hits.size > 5000) hits.clear();
      const entry = hits.get(userId);
      if (!entry || entry.resetAt < now) {
        hits.set(userId, { count: 1, resetAt: now + windowMs });
        return false;
      }
      entry.count += 1;
      return entry.count > limit;
    };
  }
  const setupLookupLimited = makeLimiter(60, 60 * 1000);
  const setupKeyLimited = makeLimiter(10, 60 * 1000);
  const setupCompleteLimited = makeLimiter(5, 60 * 1000);

  // application flag bits for the privileged intents the bot needs (full or limited access)
  const INTENT_MESSAGE_CONTENT = (1 << 18) | (1 << 19);
  const INTENT_GUILD_MEMBERS = (1 << 14) | (1 << 15);

  // works out what a key is worth without using it up. throws httpError when it cannot be used.
  async function resolveSetupKey(input, user) {
    const code = normalizeKey(input);
    if (!code) throw httpError(400, 'that is not a valid key');
    const keyRef = db.collection('keys').doc(code);
    const snap = await keyRef.get();
    if (!snap.exists) throw httpError(404, 'that key is not valid');
    const key = snap.data();
    if ((key.uses || 0) >= (key.maxuses || 1)) throw httpError(410, 'that key has already been used up');
    if ((key.redeemedby || []).some((r) => String(r.userid) === user.id)) throw httpError(409, 'you have already redeemed this key');
    return { code, keyRef, duration: Number(key.duration) };
  }

  // step 1: is the key good, and how much time does it give
  app.post('/api/setup/key', auth, async (req, res) => {
    if (setupKeyLimited(req.discord.user.id)) return res.status(429).json({ error: 'too many attempts, wait a minute and try again' });
    try {
      const key = await resolveSetupKey(req.body?.key, req.discord.user);
      res.json({ ok: true, duration: key.duration });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error('[dashboard] setup key check failed:', err.message);
      res.status(500).json({ error: 'could not check that key' });
    }
  });

  // live lookup while the server id is typed: shows the name if this person manages it
  app.get('/api/setup/server/:id', auth, async (req, res) => {
    const { user, guilds } = req.discord;
    if (setupLookupLimited(user.id)) return res.status(429).json({ error: 'slow down for a moment' });
    const id = req.params.id;
    if (!isSnowflake(id)) return res.status(400).json({ error: 'that is not a valid server id' });
    try {
      const guild = guilds.find((g) => g.id === id);
      const taken = isSupport(id) || (await db.collection('whitelist').doc(id).get()).exists;
      res.json({
        found: Boolean(guild),
        canManage: Boolean(guild && canManage(guild)),
        name: guild?.name ?? null,
        icon: guild?.icon ? `https://cdn.discordapp.com/icons/${id}/${guild.icon}.png?size=128` : null,
        alreadySetUp: taken,
      });
    } catch (err) {
      console.error('[dashboard] setup server lookup failed:', err.message);
      res.status(500).json({ error: 'could not look that server up' });
    }
  });

  // live lookup while the bot token is typed. the token is only used for these calls and is never logged.
  app.post('/api/setup/bot', auth, async (req, res) => {
    if (setupLookupLimited(req.discord.user.id)) return res.status(429).json({ error: 'slow down for a moment' });
    const token = String(req.body?.token ?? '').trim();
    const serverId = String(req.body?.serverId ?? '').trim();
    if (!token) return res.status(400).json({ error: 'enter your bot token' });

    let me;
    try {
      me = await discordAsBot('/users/@me', token);
    } catch {
      return res.json({ valid: false, error: 'that bot token is invalid' });
    }

    const out = {
      valid: true,
      bot: { id: me.id, username: me.username, avatarUrl: avatarUrl(me) },
      intents: { messageContent: false, guildMembers: false },
      inServer: false,
      serverName: null,
      categories: [],
      channels: [],
      roles: [],
    };

    try {
      const appInfo = await discordAsBot('/applications/@me', token);
      const flags = Number(appInfo?.flags || 0);
      out.intents.messageContent = Boolean(flags & INTENT_MESSAGE_CONTENT);
      out.intents.guildMembers = Boolean(flags & INTENT_GUILD_MEMBERS);
    } catch {
      /* leave both false, the page tells the user to check them */
    }

    if (isSnowflake(serverId)) {
      try {
        const guild = await discordAsBot(`/guilds/${serverId}`, token);
        const [channels, roles] = await Promise.all([
          discordAsBot(`/guilds/${serverId}/channels`, token),
          discordAsBot(`/guilds/${serverId}/roles`, token),
        ]);
        out.inServer = true;
        out.serverName = guild.name;
        out.categories = channels.filter((c) => c.type === 4).sort((a, b) => a.position - b.position).map((c) => ({ id: c.id, name: c.name }));
        out.channels = channels.filter((c) => c.type === 0 || c.type === 5).sort((a, b) => a.position - b.position).map((c) => ({ id: c.id, name: c.name }));
        out.roles = roles.filter((r) => r.name !== '@everyone' && !r.managed).sort((a, b) => b.position - a.position).map((r) => ({ id: r.id, name: r.name }));
      } catch {
        out.inServer = false;
      }
    }

    res.json(out);
  });

  // everything a new setup needs, checked the same way for keys and purchases. throws httpError when it cannot go ahead.
  async function checkSetup(body, { user, guilds }) {
    const serverId = String(body?.serverId ?? '').trim();
    const token = String(body?.token ?? '').trim();
    const categoryId = String(body?.categoryId ?? '').trim();
    const logChannelId = String(body?.logChannelId ?? '').trim();
    const staffRoleId = String(body?.staffRoleId ?? '').trim();

    if (!isSnowflake(serverId)) throw httpError(400, 'enter a valid server id');
    if (!token) throw httpError(400, 'enter your bot token');
    if (!isSnowflake(categoryId)) throw httpError(400, 'choose a ticket category');
    if (logChannelId && !isSnowflake(logChannelId)) throw httpError(400, 'invalid log channel');
    if (staffRoleId && !isSnowflake(staffRoleId)) throw httpError(400, 'invalid staff role');
    if (isSupport(serverId)) throw httpError(400, 'that server cannot be set up here');

    const guild = guilds.find((g) => g.id === serverId);
    if (!guild || !canManage(guild)) throw httpError(403, 'you need administrator or manage server in that server');

    const [licSnap, bg, bo] = await db.getAll(
      db.collection('whitelist').doc(serverId),
      db.collection('blacklist').doc(serverId),
      db.collection('blacklist').doc(user.id)
    );
    if (licSnap.exists) throw httpError(409, 'this server is already set up. use the purchase tab to add time');
    if (bg.exists || bo.exists) throw httpError(403, 'this server or account is blacklisted');

    let me;
    try {
      me = await discordAsBot('/users/@me', token);
    } catch {
      throw httpError(400, 'that bot token is invalid');
    }

    const appInfo = await discordAsBot('/applications/@me', token).catch(() => null);
    const flags = Number(appInfo?.flags || 0);
    if (!(flags & INTENT_MESSAGE_CONTENT) || !(flags & INTENT_GUILD_MEMBERS)) {
      throw httpError(400, 'turn on the message content and server members intents for your bot in the discord developer portal');
    }

    let channels;
    let roles;
    try {
      await discordAsBot(`/guilds/${serverId}`, token);
      [channels, roles] = await Promise.all([discordAsBot(`/guilds/${serverId}/channels`, token), discordAsBot(`/guilds/${serverId}/roles`, token)]);
    } catch {
      throw httpError(400, 'your bot is not in that server yet. invite it first');
    }
    if (!channels.some((c) => c.id === categoryId && c.type === 4)) throw httpError(400, 'that ticket category does not exist');
    if (logChannelId && !channels.some((c) => c.id === logChannelId && (c.type === 0 || c.type === 5))) throw httpError(400, 'that log channel does not exist');
    if (staffRoleId && !roles.some((r) => r.id === staffRoleId)) throw httpError(400, 'that staff role does not exist');

    const reuse = await db.collection('whitelist').where('botid', '==', me.id).limit(1).get();
    if (!reuse.empty) throw httpError(409, 'that bot is already running for another server');

    return { serverId, token, categoryId, logChannelId, staffRoleId, guild, me };
  }

  // the license and first settings for a new server, as part of a transaction
  function writeNewLicense(tx, { serverId, ownerId, tokenenc, botId, expiresat, lifetime, purchaseId, categoryId, logChannelId, staffRoleId }) {
    tx.set(db.collection('whitelist').doc(serverId), {
      guildid: serverId,
      ownerid: ownerId,
      tokenenc,
      botid: botId,
      expiresat,
      ...(lifetime ? { lifetime: true } : {}),
      ...(purchaseId ? { purchaseid: purchaseId } : {}),
      status: 'active',
      renewalnoticefor: null,
      expirynoticefor: null,
      lasterror: null,
      addedby: ownerId,
      source: purchaseId ? 'purchase' : 'self-service',
      createdat: new Date(),
      updatedat: new Date(),
    });
    tx.set(
      db.collection('settings').doc(serverId),
      {
        modcategoryid: categoryId,
        ...(logChannelId ? { modmaillogchannelid: logChannelId } : {}),
        ...(staffRoleId ? { staffroles: [staffRoleId] } : {}),
        updatedat: new Date(),
      },
      { merge: true }
    );
  }

  // final step: uses the key, creates the license and settings, and brings the bot online
  app.post('/api/setup/complete', auth, async (req, res) => {
    const { user } = req.discord;
    if (setupCompleteLimited(user.id)) return res.status(429).json({ error: 'too many attempts, wait a minute and try again' });

    try {
      const key = await resolveSetupKey(req.body?.key, user);
      const { serverId, token, categoryId, logChannelId, staffRoleId, guild, me } = await checkSetup(req.body, req.discord);

      const tokenenc = encryptToken(token);
      const licRef = db.collection('whitelist').doc(serverId);

      await db.runTransaction(async (tx) => {
        // the key is checked again inside the transaction so two people cannot use the same one
        const keySnap = await tx.get(key.keyRef);
        if (!keySnap.exists) throw httpError(404, 'that key is not valid');
        const keyData = keySnap.data();
        if ((keyData.uses || 0) >= (keyData.maxuses || 1)) throw httpError(410, 'that key has already been used up');
        if ((keyData.redeemedby || []).some((r) => String(r.userid) === user.id)) throw httpError(409, 'you have already redeemed this key');

        if ((await tx.get(licRef)).exists) throw httpError(409, 'this server is already set up. use the purchase tab to add time');
        const [bg, bo] = await Promise.all([tx.get(db.collection('blacklist').doc(serverId)), tx.get(db.collection('blacklist').doc(user.id))]);
        if (bg.exists || bo.exists) throw httpError(403, 'this server or account is blacklisted');

        const expiresat = unixNow() + key.duration;
        tx.update(key.keyRef, {
          uses: (keyData.uses || 0) + 1,
          redeemedby: [...(keyData.redeemedby || []), { userid: user.id, guildid: serverId, at: new Date() }],
        });

        writeNewLicense(tx, { serverId, ownerId: user.id, tokenenc, botId: me.id, expiresat, categoryId, logChannelId, staffRoleId });
      });

      console.log(`[dashboard] self service setup by ${user.id} for guild ${serverId}`);
      audit(req, 'self-service setup', `${serverId} set up by ${user.id}, ${Math.round(key.duration / 86400)} day(s)`);
      logAction(serverId, req, 'setup', `modmail set up for ${Math.round(key.duration / 86400)} day(s)`);

      // creating the license makes the license loop in index.js start the bot, so wait for it to connect
      const online = await waitOnline(serverId, 35);
      const saved = (await licRef.get()).data() || {};
      res.json({
        ok: true,
        online,
        lasterror: online ? null : saved.lasterror || null,
        botName: me.username,
        serverName: guild.name,
        expiresat: saved.expiresat,
      });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error('[dashboard] self service setup failed:', err.message);
      res.status(500).json({ error: 'could not finish the setup' });
    }
  });

  /* ---------------- license self service (misc tab) ---------------- */
  // transfers and token changes are for whoever runs the server. cancelling ends the license, so only its owner can.

  function licenseOwnerOnly(req, res, next) {
    if (isSupport(req.license.id)) return res.status(400).json({ error: 'not available for the main server' });
    if (req.license.lic.ownerid !== req.discord.user.id) return res.status(403).json({ error: 'only the license owner can do that' });
    next();
  }

  // not for staff who were only given bot access on the permissions page
  function licenseManagerOnly(req, res, next) {
    if (isSupport(req.license.id)) return res.status(400).json({ error: 'not available for the main server' });
    const { user, guilds } = req.discord;
    const guild = guilds.find((g) => g.id === req.license.id);
    if (req.license.lic.ownerid !== user.id && !(guild && canManage(guild))) return res.status(403).json({ error: 'you need manage server on this server to do that' });
    next();
  }

  const selfServiceLimited = makeLimiter(5, 60 * 1000);
  const selfServiceUsers = new Set();

  // one change at a time for each license and each person, so a double click cannot spend a limit twice
  async function withLicenseLock(req, res, failure, work) {
    const { id } = req.license;
    const userId = req.discord.user.id;
    if (selfServiceLimited(userId)) return res.status(429).json({ error: 'too many attempts, wait a minute and try again' });
    if (restarting.has(id) || selfServiceUsers.has(userId)) return res.status(409).json({ error: 'another change is still running, try again in a moment' });

    restarting.add(id);
    selfServiceUsers.add(userId);
    try {
      await work();
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error(`[dashboard] ${failure}:`, err.message);
      res.status(500).json({ error: failure });
    } finally {
      restarting.delete(id);
      selfServiceUsers.delete(userId);
    }
  }

  async function waitOnline(id, seconds = 20) {
    for (let i = 0; i < seconds; i += 1) {
      if (clientFor(id)?.ws?.status === 0) return true;
      await sleep(1000);
    }
    return false;
  }

  const limitScopes = (req) => [['user', req.discord.user.id], ['server', req.license.id]];

  app.get('/api/servers/:id/license', auth, serverAccess, licenseManagerOnly, async (req, res) => {
    try {
      const { lic } = req.license;
      const [transfers, tokens] = await Promise.all([
        db.getAll(...limitRefs('transfer', limitScopes(req))),
        db.getAll(...limitRefs('token', limitScopes(req))),
      ]);
      res.json({
        transferUsed: Number(lic.transfers) >= 1 || transfers.some((s) => s.exists),
        tokenUsed: Number(lic.tokenchanges) >= 1 || tokens.some((s) => s.exists),
      });
    } catch (err) {
      console.error('[dashboard] license limits failed:', err.message);
      res.status(500).json({ error: 'could not load your license' });
    }
  });

  app.post('/api/servers/:id/transfer', auth, serverAccess, licenseManagerOnly, writable, (req, res) =>
    withLicenseLock(req, res, 'could not transfer that license', async () => {
      const from = req.license.id;
      const to = String(req.body?.guildId ?? '').trim();
      if (!isSnowflake(to)) throw httpError(400, 'enter a valid server id');

      const target = req.discord.guilds.find((g) => g.id === to);
      if (!target || !canManage(target)) throw httpError(403, 'you need administrator or manage server in the new server');

      const { serverName, transfer } = await moveLicense(from, to, { customerId: req.discord.user.id });
      audit(req, 'self-service transfer', `${from} to ${to} (transfer ${transfer})`);
      logAction(to, req, 'license transferred', `moved from server ${from}`);

      // the license loop in index.js stops the old bot and starts the new one
      res.json({ ok: true, serverId: to, serverName, online: await waitOnline(to) });
    })
  );

  app.post('/api/servers/:id/token', auth, serverAccess, licenseManagerOnly, writable, (req, res) =>
    withLicenseLock(req, res, 'could not change the bot token', async () => {
      const { id, lic } = req.license;
      const userId = req.discord.user.id;
      const token = String(req.body?.token ?? '').trim();
      if (!token) throw httpError(400, 'enter your new bot token');

      const licRef = db.collection('whitelist').doc(id);
      const claims = limitRefs('token', limitScopes(req));
      const used = (s) => s.some((x) => x.exists);
      const count = Number(lic.tokenchanges) || 0;
      if (count >= 1 || used(await db.getAll(...claims))) throw httpError(409, 'your token change has already been used');

      let current = null;
      try {
        current = decryptToken(lic.tokenenc);
      } catch {
        /* an unreadable token is exactly what a new one fixes */
      }
      if (current === token) throw httpError(400, 'that is already your bot token');

      let me;
      try {
        me = await discordAsBot('/users/@me', token);
      } catch {
        throw httpError(400, 'that bot token is invalid');
      }

      const appInfo = await discordAsBot('/applications/@me', token).catch(() => null);
      const flags = Number(appInfo?.flags || 0);
      if (!(flags & INTENT_MESSAGE_CONTENT) || !(flags & INTENT_GUILD_MEMBERS)) {
        throw httpError(400, 'turn on the message content and server members intents for your bot in the discord developer portal');
      }

      try {
        await discordAsBot(`/guilds/${id}`, token);
      } catch {
        throw httpError(400, 'invite that bot to this server first');
      }

      const reuse = await db.collection('whitelist').where('botid', '==', me.id).limit(2).get();
      if (reuse.docs.some((d) => d.id !== id)) throw httpError(409, 'that bot is already running for another server');

      const tokenenc = encryptToken(token);

      // marking the running bot first keeps the license loop from starting a second copy while this restarts it
      const run = running.get(id);
      const previous = run?.tokenenc;
      if (run) run.tokenenc = tokenenc;
      try {
        await db.runTransaction(async (tx) => {
          const snap = await tx.get(licRef);
          if (!snap.exists) throw httpError(404, 'that server is not whitelisted');
          if ((Number(snap.data().tokenchanges) || 0) >= 1 || used(await tx.getAll(...claims))) throw httpError(409, 'your token change has already been used');
          tx.update(licRef, { tokenenc, botid: me.id, tokenchanges: count + 1, status: 'active', lasterror: null, updatedat: new Date() });
          claims.forEach((ref) => tx.set(ref, { action: 'token', by: userId, server: id, at: new Date() }));
        });
      } catch (err) {
        if (run) run.tokenenc = previous;
        throw err;
      }

      audit(req, 'self-service token change', `${id} now runs bot ${me.id}`);
      logAction(id, req, 'bot token changed');

      const online = run ? (await restartBot(id, { ...lic, tokenenc, botid: me.id }, userId)).ok : await waitOnline(id);
      res.json({ ok: true, online, botName: me.username });
    })
  );

  async function endLicense(id) {
    await db.collection('whitelist').doc(id).delete();
    const run = running.get(id);
    if (run) {
      running.delete(id);
      await run.instance.stop().catch((e) => console.warn(`[dashboard] stop failed for ${id}: ${e.message}`));
    }
  }

  // ends the license right away. settings and logs are left for the normal 30 day cleanup.
  app.post('/api/servers/:id/cancel', auth, serverAccess, licenseOwnerOnly, writable, (req, res) =>
    withLicenseLock(req, res, 'could not cancel that license', async () => {
      if (req.body?.confirm !== 'cancel') throw httpError(400, 'type cancel to confirm');
      const { id } = req.license;

      await endLicense(id);

      console.log(`[dashboard] license for guild ${id} cancelled by ${req.discord.user.id}`);
      audit(req, 'self-service cancel', `${id} cancelled by its owner`);
      logAction(id, req, 'license cancelled');
      res.json({ ok: true });
    })
  );

  /* ---------------- stripe purchases ---------------- */
  // purchases/{orderId} is written before the customer pays and holds what is needed to finish the order. the bot token
  // stays encrypted and is deleted as soon as the order is paid or abandoned.

  const purchases = () => db.collection('purchases');
  const SITE_URL = (process.env.SITE_URL || 'https://modmail.online').trim().replace(/\/+$/, '');
  const ORDER_ID = /^[0-9a-f-]{36}$/;
  const ABANDONED_AFTER_MS = 2 * 60 * 60 * 1000; // stripe closes an unpaid checkout after an hour
  const checkoutLimited = makeLimiter(5, 60 * 1000);
  // orders made with test keys cannot be refunded or read with live keys, and the other way round
  const keyMode = () => (/^(sk|rk)_live_/.test(String(process.env.STRIPE_SECRET_KEY || '').trim()) ? 'live' : 'test');
  const orderMode = (p) => {
    if (p.livemode === true || String(p.sessionid || '').startsWith('cs_live_')) return 'live';
    if (p.livemode === false || String(p.sessionid || '').startsWith('cs_test_')) return 'test';
    return null;
  };
  const otherMode = (p) => orderMode(p) !== null && orderMode(p) !== keyMode();
  const modeError = (p) => `this was a ${orderMode(p)} payment, so it can only be handled in stripe's ${orderMode(p)} mode`;
  const asUser = (id) => ({ discord: { user: { id } } });
  const toMs = (v) => (v?.toMillis ? v.toMillis() : v ? new Date(v).getTime() : null);

  function readChoice(body) {
    const plan = stripe.planFor(body?.plan);
    const currency = String(body?.currency ?? 'gbp');
    if (!plan) throw httpError(400, 'choose a plan');
    if (!stripe.CURRENCIES.includes(currency)) throw httpError(400, 'choose a currency');
    return { planId: String(body.plan), plan, currency };
  }

  /* discount codes: discounts/{CODE} { code, type: percent | amount, value (percent, or pence), maxuses (0 = no limit),
     uses, expiresat (unix seconds or null), plans ([] = every plan), onceperuser, active, createdby, createdat } */
  const DISCOUNT_CODE = /^[A-Z0-9]{3,24}$/;
  const MIN_CHARGE = 30; // stripe's smallest card payment in pence
  const discountRef = (code) => db.collection('discounts').doc(code);
  const normalizeCode = (v) => String(v ?? '').trim().toUpperCase();

  // the price for a plan with an optional code. every amount comes from this server, never the browser.
  async function priceWith(planId, plan, rawCode, userId = null) {
    const full = plan.gbp;
    const code = normalizeCode(rawCode);
    if (!code) return { amount: full, fullamount: full, discountcode: null, discountoff: 0 };
    const invalid = httpError(400, 'that discount code is not valid');
    if (!DISCOUNT_CODE.test(code)) throw invalid;
    const snap = await discountRef(code).get();
    const d = snap.data();
    if (!snap.exists || !d.active) throw invalid;
    if (d.expiresat && d.expiresat <= unixNow()) throw httpError(400, 'that discount code has expired');
    if (d.maxuses && (d.uses || 0) >= d.maxuses) throw httpError(400, 'that discount code has been used up');
    if (d.plans?.length && !d.plans.includes(planId)) throw httpError(400, `that discount code does not work on the ${plan.name} plan`);
    if (userId && d.onceperuser) {
      const mine = await purchases().where('userid', '==', userId).get();
      if (mine.docs.some((x) => x.data().discountcode === code && ['fulfilled', 'disputed'].includes(x.data().status))) {
        throw httpError(400, 'you have already used that discount code');
      }
    }
    const off = d.type === 'percent' ? Math.round((full * d.value) / 100) : d.value;
    const amount = Math.max(MIN_CHARGE, full - off);
    return { amount, fullamount: full, discountcode: code, discountoff: full - amount };
  }

  // saves the order, then opens a stripe checkout for it
  async function startCheckout(res, { planId, plan, currency }, price, user, order, description) {
    const orderId = crypto.randomUUID();
    const ref = purchases().doc(orderId);
    await ref.set({
      ...order,
      orderid: orderId,
      status: 'pending',
      plan: planId,
      planname: plan.name,
      amount: price.amount,
      fullamount: price.fullamount,
      discountcode: price.discountcode,
      discountoff: price.discountoff,
      currency,
      userid: user.id,
      username: user.username,
      createdat: new Date(),
    });
    try {
      const session = await stripe.createSession({
        orderId,
        plan,
        amount: price.amount,
        currency,
        description: price.discountcode ? `${description}, code ${price.discountcode}` : description,
        successUrl: `${SITE_URL}/?checkout=${orderId}`,
        cancelUrl: `${SITE_URL}/`,
        metadata: { guildid: order.guildid, userid: user.id, ...(price.discountcode ? { discountcode: price.discountcode } : {}) },
      });
      await ref.update({ sessionid: session.id });
      res.json({ url: session.url });
    } catch (err) {
      await ref.delete().catch(() => null);
      console.error('[dashboard] could not start a checkout:', err.message);
      res.status(502).json({ error: 'could not start the payment, try again in a moment' });
    }
  }

  function checkoutRoute(failure, work) {
    return async (req, res) => {
      if (!stripe.enabled()) return res.status(503).json({ error: 'purchases are not available right now' });
      if (checkoutLimited(req.discord.user.id)) return res.status(429).json({ error: 'too many attempts, wait a minute and try again' });
      try {
        await work(req, res);
      } catch (err) {
        if (err.status) return res.status(err.status).json({ error: err.message });
        console.error(`[dashboard] ${failure}:`, err.message);
        res.status(500).json({ error: failure });
      }
    };
  }

  app.get('/api/checkout/plans', (_req, res) => {
    res.json({
      enabled: stripe.enabled(),
      plans: Object.entries(stripe.PLANS).map(([id, p]) => ({ id, name: p.name, seconds: p.seconds, gbp: p.gbp })),
    });
  });

  // a preview for the plan screen, which can be used before logging in. checkout checks the code again.
  const discountLookupLimited = makeLimiter(20, 60 * 1000);
  app.get('/api/checkout/discount', async (req, res) => {
    if (discountLookupLimited(clientIp(req))) return res.status(429).json({ error: 'too many attempts, wait a minute and try again' });
    const plan = stripe.planFor(req.query.plan);
    if (!plan) return res.status(400).json({ error: 'choose a plan first' });
    if (!normalizeCode(req.query.code)) return res.status(400).json({ error: 'enter a discount code' });
    try {
      const price = await priceWith(String(req.query.plan), plan, req.query.code);
      res.json({ code: price.discountcode, amount: price.amount, fullamount: price.fullamount, off: price.discountoff });
    } catch (err) {
      if (err.status) return res.status(err.status).json({ error: err.message });
      console.error('[dashboard] discount check failed:', err.message);
      res.status(500).json({ error: 'could not check that code' });
    }
  });

  app.post(
    '/api/checkout/setup',
    auth,
    checkoutRoute('could not start the payment', async (req, res) => {
      const choice = readChoice(req.body);
      const { user } = req.discord;
      const price = await priceWith(choice.planId, choice.plan, req.body?.discountCode, user.id);
      const { serverId, token, categoryId, logChannelId, staffRoleId, guild, me } = await checkSetup(req.body, req.discord);
      await startCheckout(
        res,
        choice,
        price,
        user,
        {
          kind: 'setup',
          guildid: serverId,
          servername: guild.name,
          botid: me.id,
          botname: me.username,
          tokenenc: encryptToken(token),
          categoryid: categoryId,
          logchannelid: logChannelId,
          staffroleid: staffRoleId,
        },
        `new setup for ${guild.name}`
      );
    })
  );

  app.post(
    '/api/checkout/extend',
    auth,
    checkoutRoute('could not start the payment', async (req, res) => {
      const choice = readChoice(req.body);
      const { user, guilds } = req.discord;
      const serverId = String(req.body?.serverId ?? '').trim();
      if (!isSnowflake(serverId) || isSupport(serverId)) throw httpError(400, 'choose a server first');

      const licSnap = await db.collection('whitelist').doc(serverId).get();
      if (!licSnap.exists) throw httpError(404, 'that server is not whitelisted');
      const lic = normalize(serverId, licSnap.data());
      const guild = guilds.find((g) => g.id === serverId);
      if (lic.ownerid !== user.id && !(guild && canManage(guild))) throw httpError(403, 'you do not manage this server');
      if (lic.disputed) throw httpError(403, DISPUTE_ERROR);
      if (lic.lifetime === true || Number(lic.expiresat) >= LIFETIME_THRESHOLD) throw httpError(400, 'this server already has a lifetime license');
      const [bg, bo] = await db.getAll(db.collection('blacklist').doc(serverId), db.collection('blacklist').doc(lic.ownerid || '0'));
      if (bg.exists || bo.exists || lic.status === 'blacklisted') throw httpError(403, 'this server is blacklisted');

      const name = guild?.name ?? serverId;
      const price = await priceWith(choice.planId, choice.plan, req.body?.discountCode, user.id);
      await startCheckout(res, choice, price, user, { kind: 'extend', guildid: serverId, servername: name, botid: lic.botid || null, botname: null }, `more time for ${name}`);
    })
  );

  // applies a paid order inside the transaction. an httpError means it can no longer be delivered, so it gets refunded.
  async function applyPurchase(tx, orderId, p) {
    const plan = stripe.planFor(p.plan);
    if (!plan) throw httpError(400, 'that plan no longer exists');
    const licRef = db.collection('whitelist').doc(p.guildid);
    const lifetime = plan.seconds === null;

    if (p.kind === 'setup') {
      const [licSnap, reuse, bg, bo] = await Promise.all([
        tx.get(licRef),
        tx.get(db.collection('whitelist').where('botid', '==', p.botid).limit(1)),
        tx.get(db.collection('blacklist').doc(p.guildid)),
        tx.get(db.collection('blacklist').doc(p.userid)),
      ]);
      if (licSnap.exists) throw httpError(409, 'this server was set up by someone else while you were paying');
      if (!reuse.empty) throw httpError(409, 'that bot started running for another server while you were paying');
      if (bg.exists || bo.exists) throw httpError(403, 'this server or account is blacklisted');
      const expiresat = lifetime ? LIFETIME_THRESHOLD : unixNow() + plan.seconds;
      writeNewLicense(tx, {
        serverId: p.guildid,
        ownerId: p.userid,
        tokenenc: p.tokenenc,
        botId: p.botid,
        expiresat,
        lifetime,
        purchaseId: orderId,
        categoryId: p.categoryid,
        logChannelId: p.logchannelid,
        staffRoleId: p.staffroleid,
      });
      return { expiresat };
    }

    const licSnap = await tx.get(licRef);
    if (!licSnap.exists) throw httpError(409, 'this server no longer has a license');
    const lic = normalize(p.guildid, licSnap.data());
    if (lic.disputed) throw httpError(409, DISPUTE_ERROR);
    const current = Number(lic.expiresat) || 0;
    if (lic.lifetime === true || current >= LIFETIME_THRESHOLD) throw httpError(409, 'this server already has a lifetime license');
    const expiresat = lifetime ? LIFETIME_THRESHOLD : Math.max(current, unixNow()) + plan.seconds;
    tx.set(
      licRef,
      {
        expiresat,
        ...(lifetime ? { lifetime: true } : {}),
        status: 'active',
        renewalnoticefor: null,
        expirynoticefor: null,
        renewalnoticeforfailed: null,
        expirynoticeforfailed: null,
        updatedat: new Date(),
      },
      { merge: true }
    );
    return { expiresat, previousexpiresat: current };
  }

  // safe to run any number of times for one order: only the run that moves it out of pending does anything
  async function fulfilOrder(orderId) {
    const ref = purchases().doc(orderId);
    const first = await ref.get();
    if (!first.exists || first.data().status !== 'pending' || !first.data().sessionid) return;

    const session = await stripe.getSession(first.data().sessionid);
    if (session.payment_status !== 'paid') return;

    const charge = session.payment_intent?.latest_charge;
    const details = charge?.payment_method_details;
    const paid = {
      paidat: new Date(),
      amount: session.amount_total,
      currency: session.currency,
      paymentintent: session.payment_intent?.id ?? null,
      email: session.customer_details?.email ?? null,
      payername: session.customer_details?.name ?? null,
      country: session.customer_details?.address?.country ?? null,
      method: details?.type ?? null,
      card: details?.card ? `${details.card.brand} ${details.card.last4}` : null,
      receipturl: charge?.receipt_url ?? null,
      livemode: session.livemode ?? null,
      tokenenc: FieldValue.delete(),
    };

    // the price was fixed on this server when the order was made. anything else coming back from stripe is not delivered.
    const charged = session.currency_conversion?.amount_total ?? session.amount_total;
    const chargedCurrency = session.currency_conversion?.source_currency ?? session.currency;
    const correctAmount = charged === first.data().amount && chargedCurrency === first.data().currency;

    try {
      if (!correctAmount) throw httpError(409, 'the amount paid did not match this plan');
      const order = await db.runTransaction(async (tx) => {
        const snap = await tx.get(ref);
        if (snap.data()?.status !== 'pending') return null;
        const p = snap.data();
        const applied = await applyPurchase(tx, orderId, p);
        tx.update(ref, { ...paid, ...applied, status: 'fulfilled' });
        return p;
      });
      if (!order) return;
      if (order.discountcode) await discountRef(order.discountcode).update({ uses: FieldValue.increment(1) }).catch(() => null);
      const buyer = asUser(order.userid);
      console.log(`[dashboard] order ${orderId} paid: ${order.kind} for guild ${order.guildid}`);
      audit(buyer, 'purchase', `${order.kind} for ${order.guildid}, ${order.planname}`);
      logAction(order.guildid, buyer, 'purchase', `bought ${order.planname}`);
    } catch (err) {
      if (!err.status) throw err;
      console.warn(`[dashboard] order ${orderId} could not be delivered: ${err.message}`);
      try {
        await stripe.refund(paid.paymentintent, orderId);
        await ref.update({ ...paid, status: 'refunded', error: err.message, refundedat: new Date(), refundedby: 'automatic' });
      } catch (refundErr) {
        console.error(`[dashboard] automatic refund failed for ${orderId}: ${refundErr.message}`);
        await ref.update({ ...paid, status: 'failed', error: err.message });
      }
    }
  }

  async function expireOrder(orderId) {
    const ref = purchases().doc(orderId);
    await db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      if (snap.data()?.status === 'pending') tx.update(ref, { status: 'expired', tokenenc: FieldValue.delete() });
    });
  }

  // catches anything a missed webhook left behind, and makes sure an abandoned order does not keep its token
  async function sweepOrders() {
    const snap = await purchases().where('status', '==', 'pending').get();
    for (const d of snap.docs) {
      if (Date.now() - toMs(d.data().createdat) < ABANDONED_AFTER_MS) continue;
      try {
        // an order from the other mode cannot be looked up any more, so all that is left is wiping its token
        if (otherMode(d.data())) {
          await expireOrder(d.id);
          continue;
        }
        const session = d.data().sessionid ? await stripe.getSession(d.data().sessionid) : null;
        if (session?.status === 'complete' && session.payment_status === 'unpaid') continue; // a bank payment still clearing
        await fulfilOrder(d.id);
        await expireOrder(d.id);
      } catch (err) {
        if (err.code === 'resource_missing') await expireOrder(d.id);
        else console.warn(`[dashboard] order sweep skipped ${d.id}: ${err.message}`);
      }
    }
  }
  setInterval(() => {
    if (stripe.enabled()) sweepOrders().catch((err) => console.warn(`[dashboard] order sweep failed: ${err.message}`));
  }, 15 * 60 * 1000).unref();

  // marks an order refunded. only one caller wins, so what it bought is only taken back once.
  async function claimRefund(ref, by) {
    return db.runTransaction(async (tx) => {
      const snap = await tx.get(ref);
      const p = snap.data();
      if (!p || !['fulfilled', 'failed'].includes(p.status)) return null;
      tx.update(ref, { status: 'refunded', refundedat: new Date(), refundedby: by });
      return p;
    });
  }

  // a refunded setup ends its license wherever it has since moved. a refunded extension takes its time back.
  async function takeBack(orderId, p) {
    if (p.status !== 'fulfilled') return;
    if (p.kind === 'setup') {
      const found = await db.collection('whitelist').where('purchaseid', '==', orderId).limit(1).get();
      if (!found.empty) await endLicense(found.docs[0].id);
      return;
    }
    const licRef = db.collection('whitelist').doc(p.guildid);
    const licSnap = await licRef.get();
    if (!licSnap.exists) return;
    const plan = stripe.planFor(p.plan);
    const update =
      plan?.seconds === null
        ? { expiresat: Number(p.previousexpiresat) || unixNow(), lifetime: false }
        : { expiresat: Math.max(unixNow(), Number(licSnap.data().expiresat) - (plan?.seconds || 0)) };
    await licRef.update({ ...update, updatedat: new Date() });
  }

  // a dispute can arrive before the payment's own webhook, so the order may need finishing first
  async function orderForPayment(paymentIntent) {
    const found = await purchases().where('paymentintent', '==', paymentIntent).limit(1).get();
    if (!found.empty) return found.docs[0];
    const orderId = (await stripe.getPaymentIntent(paymentIntent)).metadata?.orderid;
    if (!orderId) return null;
    await fulfilOrder(orderId);
    const snap = await purchases().doc(orderId).get();
    return snap.exists ? snap : null;
  }

  async function disputedLicenseRef(orderId, p) {
    if (p.kind !== 'setup') {
      const ref = db.collection('whitelist').doc(p.guildid);
      return (await ref.get()).exists ? ref : null;
    }
    const found = await db.collection('whitelist').where('purchaseid', '==', orderId).limit(1).get();
    return found.empty ? null : found.docs[0].ref;
  }

  async function openDispute(dispute) {
    const order = await orderForPayment(dispute.payment_intent);
    if (!order) return;
    const p = await db.runTransaction(async (tx) => {
      const snap = await tx.get(order.ref);
      const data = snap.data();
      if (data.disputeid === dispute.id) return null;
      tx.update(order.ref, {
        ...(data.status === 'fulfilled' ? { status: 'disputed' } : {}),
        disputeid: dispute.id,
        disputereason: dispute.reason ?? null,
        disputestatus: dispute.status ?? null,
        disputeamount: dispute.amount ?? null,
        disputedat: new Date(),
      });
      return data;
    });
    if (!p || p.status !== 'fulfilled') return;

    // setting this makes the license loop in index.js stop the bot
    const licRef = await disputedLicenseRef(order.id, p);
    if (licRef) await licRef.set({ disputed: true, disputeorder: order.id, status: 'disputed', updatedat: new Date() }, { merge: true });
    console.warn(`[dashboard] payment dispute on order ${order.id}, guild ${p.guildid}`);
    audit(asUser(p.userid), 'payment dispute', `order ${order.id}, ${dispute.reason || 'no reason'}, license ${licRef ? 'cancelled' : 'not found'}`);
    if (licRef) logAction(licRef.id, asUser(p.userid), 'license cancelled', 'a payment dispute was opened');
  }

  // the outcome is only recorded. whether a customer comes back after a won dispute stays your call.
  async function closeDispute(dispute) {
    const found = await purchases().where('paymentintent', '==', dispute.payment_intent).limit(1).get();
    if (!found.empty) await found.docs[0].ref.update({ disputestatus: dispute.status ?? null });
  }

  async function handleStripeEvent(req, res) {
    if (!stripe.enabled()) return res.status(503).json({ error: 'purchases are switched off' });
    let event;
    try {
      event = stripe.verifyWebhook(req.body, req.headers['stripe-signature']);
    } catch (err) {
      console.warn(`[dashboard] rejected a stripe webhook: ${err.message}`);
      return res.status(400).json({ error: 'invalid signature' });
    }

    try {
      const object = event.data?.object ?? {};
      const orderId = object.metadata?.orderid;
      if (['checkout.session.completed', 'checkout.session.async_payment_succeeded'].includes(event.type) && orderId) await fulfilOrder(orderId);
      if (['checkout.session.expired', 'checkout.session.async_payment_failed'].includes(event.type) && orderId) await expireOrder(orderId);
      if (event.type === 'charge.dispute.created' && object.payment_intent) await openDispute(object);
      if (event.type === 'charge.dispute.closed' && object.payment_intent) await closeDispute(object);
      if (event.type === 'charge.refunded' && object.refunded === true && object.payment_intent) {
        // also covers a full refund made from the stripe dashboard
        const found = await purchases().where('paymentintent', '==', object.payment_intent).limit(1).get();
        if (!found.empty) {
          const p = await claimRefund(found.docs[0].ref, 'stripe');
          if (p) await takeBack(found.docs[0].id, p);
        }
      }
      res.json({ received: true });
    } catch (err) {
      // a non-200 makes stripe send it again later
      console.error(`[dashboard] stripe event ${event.type} failed: ${err.message}`);
      res.status(500).json({ error: 'could not process that event' });
    }
  }

  // the page polls this after stripe sends the customer back. checking stripe here means a slow webhook cannot hold up their bot.
  app.get('/api/checkout/:id', auth, async (req, res) => {
    const { id } = req.params;
    if (!ORDER_ID.test(id)) return res.status(404).json({ error: 'that order was not found' });
    try {
      const ref = purchases().doc(id);
      const first = await ref.get();
      if (!first.exists || first.data().userid !== req.discord.user.id) return res.status(404).json({ error: 'that order was not found' });
      if (first.data().status === 'pending') await fulfilOrder(id).catch((err) => console.warn(`[dashboard] order check failed: ${err.message}`));

      const p = (await ref.get()).data();
      const online = p.status === 'fulfilled' && clientFor(p.guildid)?.ws?.status === 0;
      const lic = p.status === 'fulfilled' && !online ? (await db.collection('whitelist').doc(p.guildid).get()).data() : null;
      res.json({
        status: p.status,
        kind: p.kind,
        online,
        lasterror: lic?.lasterror || null,
        botName: p.botname,
        serverName: p.servername,
        expiresat: p.expiresat ?? null,
        receiptUrl: p.receipturl ?? null,
        error: p.error ?? null,
      });
    } catch (err) {
      console.error('[dashboard] order status failed:', err.message);
      res.status(500).json({ error: 'could not check that order' });
    }
  });

  app.get('/api/admin/purchases', auth, adminOnly, async (_req, res) => {
    try {
      const snap = await purchases().orderBy('createdat', 'desc').limit(500).get();
      res.json({
        purchases: snap.docs.map((d) => {
          const { tokenenc, ...p } = d.data();
          return { ...p, test: orderMode(p) === 'test', createdat: toMs(p.createdat), paidat: toMs(p.paidat), refundedat: toMs(p.refundedat), disputedat: toMs(p.disputedat) };
        }),
      });
    } catch (err) {
      console.error('[dashboard] purchases failed:', err.message);
      res.status(500).json({ error: 'could not load purchases' });
    }
  });

  // money leaves the account here, so only the primary admins from .env can do it
  app.post('/api/admin/purchases/:id/refund', auth, primaryOnly, async (req, res) => {
    const { id } = req.params;
    if (!ORDER_ID.test(id)) return res.status(404).json({ error: 'that order was not found' });
    if (!stripe.enabled()) return res.status(503).json({ error: 'stripe is not configured' });
    try {
      const ref = purchases().doc(id);
      const snap = await ref.get();
      if (!snap.exists) return res.status(404).json({ error: 'that order was not found' });
      const current = snap.data();
      if (!['fulfilled', 'failed'].includes(current.status) || !current.paymentintent) return res.status(400).json({ error: 'that order cannot be refunded' });
      if (otherMode(current)) return res.status(400).json({ error: modeError(current) });

      try {
        await stripe.refund(current.paymentintent, id);
      } catch (err) {
        console.error(`[dashboard] refund failed for ${id}: ${err.message}`);
        return res.status(502).json({ error: 'stripe could not refund that payment' });
      }

      const p = await claimRefund(ref, req.discord.user.id);
      if (p) await takeBack(id, p);
      audit(req, 'purchase refunded', `order ${id}, ${current.kind} for ${current.guildid}`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] refund failed:', err.message);
      res.status(500).json({ error: 'the refund went through but the license could not be changed' });
    }
  });

  /* ---------------- discount codes (owner panel) ---------------- */

  const discountView = (d) => ({ ...d, uses: d.uses || 0, createdat: toMs(d.createdat) });

  app.get('/api/admin/discounts', auth, adminOnly, async (_req, res) => {
    try {
      const snap = await db.collection('discounts').get();
      res.json({ discounts: snap.docs.map((d) => discountView(d.data())).sort((a, b) => (b.createdat || 0) - (a.createdat || 0)) });
    } catch (err) {
      console.error('[dashboard] discounts failed:', err.message);
      res.status(500).json({ error: 'could not load discount codes' });
    }
  });

  // these change what customers pay, so only the primary admins from .env can make or change them
  app.post('/api/admin/discounts', auth, primaryOnly, async (req, res) => {
    const b = req.body || {};
    const bad = (msg) => res.status(400).json({ error: msg });
    const code = normalizeCode(b.code);
    const value = Number(b.value);
    const maxuses = Number(b.maxuses ?? 0);
    const expiresat = b.expiresat === null || b.expiresat === undefined || b.expiresat === '' ? null : Number(b.expiresat);
    const plans = Array.isArray(b.plans) ? [...new Set(b.plans.map(String))] : [];

    if (!DISCOUNT_CODE.test(code)) return bad('codes are 3 to 24 letters and numbers');
    if (!['percent', 'amount'].includes(b.type)) return bad('choose % off or £ off');
    if (b.type === 'percent' && !(Number.isInteger(value) && value >= 1 && value <= 100)) return bad('percent off must be a whole number from 1 to 100');
    if (b.type === 'amount' && !(Number.isInteger(value) && value >= 1 && value <= 100000)) return bad('enter an amount off in pence');
    if (!Number.isInteger(maxuses) || maxuses < 0 || maxuses > 1000000) return bad('max uses must be a whole number');
    if (expiresat !== null && !(Number.isInteger(expiresat) && expiresat > unixNow() && expiresat < 1e11)) return bad('the expiry must be in the future');
    if (plans.some((id) => !stripe.planFor(id))) return bad('unknown plan');

    try {
      const ref = discountRef(code);
      if ((await ref.get()).exists) return res.status(409).json({ error: 'that code already exists' });
      await ref.set({ code, type: b.type, value, maxuses, uses: 0, expiresat, plans, onceperuser: b.onceperuser === true, active: true, createdby: req.discord.user.id, createdat: new Date() });
      audit(req, 'discount created', `${code}, ${b.type === 'percent' ? `${value}%` : `${value}p`} off`);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] discount create failed:', err.message);
      res.status(500).json({ error: 'could not create that code' });
    }
  });

  app.post('/api/admin/discounts/:code/active', auth, primaryOnly, async (req, res) => {
    const code = normalizeCode(req.params.code);
    if (!DISCOUNT_CODE.test(code)) return res.status(404).json({ error: 'that code was not found' });
    try {
      const ref = discountRef(code);
      if (!(await ref.get()).exists) return res.status(404).json({ error: 'that code was not found' });
      await ref.update({ active: req.body?.active === true });
      audit(req, req.body?.active === true ? 'discount turned on' : 'discount turned off', code);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] discount change failed:', err.message);
      res.status(500).json({ error: 'could not change that code' });
    }
  });

  app.delete('/api/admin/discounts/:code', auth, primaryOnly, async (req, res) => {
    const code = normalizeCode(req.params.code);
    if (!DISCOUNT_CODE.test(code)) return res.status(404).json({ error: 'that code was not found' });
    try {
      await discountRef(code).delete();
      audit(req, 'discount deleted', code);
      res.json({ ok: true });
    } catch (err) {
      console.error('[dashboard] discount delete failed:', err.message);
      res.status(500).json({ error: 'could not delete that code' });
    }
  });

  /* ---------------- dispute document ---------------- */

  // secrets, links that open private pages, and fields that say nothing about the case
  const CASE_NOISE = new Set([
    'tokenenc', 'client_secret', 'receipturl', 'receipt_url', 'url', 'success_url', 'cancel_url', 'return_url', 'object', 'livemode',
    'categoryid', 'logchannelid', 'staffroleid', 'payment_method_options', 'payment_method_configuration_details', 'phone_number_collection',
    'custom_text', 'custom_fields', 'tax_id_collection', 'shipping_options', 'after_expiration', 'invoice_creation', 'automatic_payment_methods',
  ]);
  const CASE_TIMES = new Set(['created', 'due_by', 'expires_at', 'expiresat', 'previousexpiresat', 'available_on', 'canceled_at']);

  // readable, smaller json: dates spelled out, empty values and noise removed
  function tidyCase(value, key = '') {
    if (value === null || value === undefined || value === '') return undefined;
    if (value instanceof Date) return value.toISOString();
    if (typeof value.toDate === 'function') return value.toDate().toISOString();
    if (typeof value === 'number' && CASE_TIMES.has(key)) return value >= LIFETIME_THRESHOLD ? 'lifetime' : new Date(value * 1000).toISOString();
    if (Array.isArray(value)) return value.map((v) => tidyCase(v)).filter((v) => v !== undefined);
    if (typeof value !== 'object') return value;
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (CASE_NOISE.has(k)) continue;
      const cleaned = tidyCase(v, k);
      const empty = cleaned === undefined || (typeof cleaned === 'object' && Object.keys(cleaned).length === 0);
      if (!empty) out[k] = cleaned;
    }
    return out;
  }

  const docsOf = (snap) => snap?.docs ?? [];
  const dateOf = (v) => (v ? new Date(toMs(v)).toISOString() : null);
  const newestFirst = (a, b) => (toMs(b.data().createdat) || 0) - (toMs(a.data().createdat) || 0);

  // everything known about one disputed order. only the customer's own support tickets are read in full,
  // conversations between their server and its members are counted but never sent anywhere.
  async function gatherDisputeCase(req, orderId, p) {
    const dispute = await stripe.getDispute(p.disputeid);
    const chargeId = typeof dispute.charge === 'string' ? dispute.charge : dispute.charge?.id;
    const quiet = (promise) => Promise.resolve(promise).catch((err) => {
      console.warn(`[dashboard] dispute case: ${err.message}`);
      return null;
    });

    const licRef = await quiet(disputedLicenseRef(orderId, p));
    const guildId = licRef?.id ?? p.guildid;
    const col = (name) => db.collection(name);
    const [session, warnings, licSnap, settings, tickets, messages, events, actions, audits, sameUser, sameEmail, owned, ownTickets, bg, bo] = await Promise.all([
      p.sessionid ? quiet(stripe.getSession(p.sessionid)) : null,
      chargeId ? quiet(stripe.getEarlyFraudWarnings(chargeId)) : null,
      licRef ? quiet(licRef.get()) : null,
      quiet(col('settings').doc(guildId).get()),
      quiet(col('tickets').where('guildid', '==', guildId).get()),
      quiet(col('messagerecord').where('guildid', '==', guildId).limit(5000).get()),
      quiet(col('statusevents').where('guildid', '==', guildId).get()),
      quiet(col('dashlog').doc(guildId).collection('entries').orderBy('at', 'desc').limit(150).get()),
      quiet(col('auditlog').where('actor', '==', p.userid).limit(100).get()),
      quiet(purchases().where('userid', '==', p.userid).get()),
      p.email ? quiet(purchases().where('email', '==', p.email).get()) : null,
      quiet(col('whitelist').where('ownerid', '==', p.userid).get()),
      quiet(col('tickets').where('userid', '==', p.userid).limit(100).get()),
      quiet(col('blacklist').doc(p.userid).get()),
      quiet(col('blacklist').doc(guildId).get()),
    ]);

    const ticketRows = docsOf(tickets).map((d) => d.data());
    const opened = ticketRows.map((t) => toMs(t.createdat)).filter(Boolean).sort((a, b) => a - b);
    const paidAt = toMs(p.paidat) || 0;
    const disputedAt = toMs(p.disputedat) || Date.now();
    // only what happened between this payment and its dispute is evidence that this order was used
    const period = (v) => {
      const ms = toMs(v) || 0;
      if (ms < paidAt) return 'before this order';
      return ms <= disputedAt ? 'during this order' : 'after the dispute';
    };
    const duringOrder = (rows, field) => rows.filter((r) => period(r[field]) === 'during this order').length;
    const actionRows = docsOf(actions).map((d) => d.data());
    const eventRows = docsOf(events).map((d) => d.data());
    const messageRows = docsOf(messages).map((d) => d.data());
    const chargeObject = typeof dispute.charge === 'object' ? dispute.charge : null;
    const threeDS = chargeObject?.payment_method_details?.card?.three_d_secure;
    const YEAR_DAYS = 365;

    const earlier = new Map([...docsOf(sameUser), ...docsOf(sameEmail)].filter((d) => d.id !== orderId).map((d) => [d.id, d.data()]));

    // the customer's conversations with our own support team
    const support = docsOf(ownTickets).filter((d) => d.data().guildid === SUPPORT_ID).sort(newestFirst);
    const supportTickets = await Promise.all(
      support.slice(0, 5).map(async (d) => {
        const log = await quiet(readLogFor(req, d.id));
        return {
          opened: dateOf(d.data().createdat),
          closed: dateOf(d.data().closedat),
          status: d.data().status,
          conversation: log?.status === 200 ? summaryLines(log.content).lines.join('\n').replace(/[\w-]{20,}\.[\w-]{4,}\.[\w-]{20,}/g, '[bot token removed]').slice(-6000) : null,
        };
      })
    );

    const facts = tidyCase({
      documentdate: new Date(),
      order: { ...p, amounttext: `${(p.amount / 100).toFixed(2)} ${String(p.currency).toUpperCase()}` },
      stripe: {
        dispute,
        cardauthentication: { threedsecurecompleted: threeDS?.authenticated === true || threeDS?.result === 'authenticated', threedsecureresult: threeDS?.result ?? 'no 3d secure on this charge' },
        checkoutsession: session ? { ...session, payment_intent: undefined } : null,
        earlyfraudwarnings: warnings?.data,
      },
      customer: {
        discordid: p.userid,
        discordusername: p.username,
        discordaccountcreated: new Date(Number(BigInt(p.userid) >> 22n) + 1420070400000),
        blacklistedaccount: Boolean(bo?.exists),
        blacklistedserver: Boolean(bg?.exists),
        licensesowned: docsOf(owned).length,
        otherorders: [...earlier.values()].map((o) => ({
          kind: o.kind,
          plan: o.planname,
          amount: o.amount,
          currency: o.currency,
          status: o.status,
          ordered: o.createdat,
          paid: o.paidat,
          daysbeforethisorder: o.paidat ? Math.round((paidAt - toMs(o.paidat)) / 86400000) : null,
          server: o.servername,
          disputed: Boolean(o.disputeid),
          refunded: Boolean(o.refundedat),
          samediscordaccount: o.userid === p.userid,
          samecardlast4: Boolean(o.card && o.card === p.card),
        })),
        compellingevidenceorders: [...earlier.values()].filter((o) => {
          const days = o.paidat ? (paidAt - toMs(o.paidat)) / 86400000 : 0;
          return o.card && o.card === p.card && !o.disputeid && !o.refundedat && o.status === 'fulfilled' && days >= 120 && days <= YEAR_DAYS;
        }).length,
        supportticketstotal: support.length,
        supportticketsbeforedispute: support.filter((d) => toMs(d.data().createdat) < (toMs(p.disputedat) || Infinity)).length,
        supporttickets: supportTickets,
      },
      license: licSnap?.exists ? { serverid: guildId, ...licSnap.data() } : { note: 'no license record exists for this order any more' },
      serviceuse: {
        thisorder: {
          paid: p.paidat,
          disputeopened: p.disputedat,
          secondsbetweenpaymentanddispute: p.paidat && p.disputedat ? Math.round((disputedAt - paidAt) / 1000) : null,
          ticketsopened: duringOrder(ticketRows, 'createdat'),
          messagesrelayed: duringOrder(messageRows, 'timestamp'),
          botevents: duringOrder(eventRows, 'at'),
          dashboardactions: duringOrder(actionRows, 'at'),
          dashboardactionsbypurchaser: duringOrder(actionRows.filter((a) => a.actor === p.userid), 'at'),
        },
        wholeserverhistory: {
          note: 'includes earlier licenses on this server, so it is not evidence that this order was used',
          settingsfieldssaved: settings?.exists ? Object.keys(settings.data()).length : 0,
          ticketsopened: ticketRows.length,
          ticketsopen: ticketRows.filter((t) => t.status === 'open').length,
          ticketsclosed: ticketRows.filter((t) => t.status === 'closed').length,
          distinctticketusers: new Set(ticketRows.map((t) => t.userid)).size,
          firstticket: opened[0] ? new Date(opened[0]) : null,
          lastticket: opened.length ? new Date(opened[opened.length - 1]) : null,
          messagesrelayed: messageRows.length,
        },
        botevents: eventRows.slice(0, 100).map((e) => ({ type: e.type, at: e.at, period: period(e.at), bypurchaser: e.by === p.userid, detail: e.detail })),
        dashboardactionsonthisserver: actionRows.map((a) => ({ at: a.at, period: period(a.at), action: a.action, detail: a.detail, bypurchaser: a.actor === p.userid })),
        customeraccountactions: docsOf(audits)
          .map((d) => d.data())
          .filter((a) => /^(self-service|purchase|payment dispute)/.test(a.action || ''))
          .map((a) => ({ at: a.at, period: period(a.at), action: a.action, detail: a.detail })),
      },
    });
    const reference = [
      'EXACT REFERENCE DETAILS',
      'Copied directly from our records. If anything further down differs from these, these are correct.',
      '',
      'Seller: Caiden Dawson, owner of modmail.online',
      `Order id: ${orderId}`,
      `Stripe dispute id: ${p.disputeid}`,
      `Stripe payment id: ${p.paymentintent ?? 'not available'}`,
      `Stripe charge id: ${chargeId ?? 'not available'}`,
      `Dispute reason: ${dispute.reason ?? 'not available'}`,
      `Card network reason code: ${dispute.payment_method_details?.card?.network_reason_code ?? 'not available'}`,
      `Amount: ${(p.amount / 100).toFixed(2)} ${String(p.currency).toUpperCase()}`,
      `Evidence due by: ${dispute.evidence_details?.due_by ? new Date(dispute.evidence_details.due_by * 1000).toUTCString() : 'not available'}`,
      `Plan: ${p.planname}`,
      `Paid: ${p.paidat ? new Date(toMs(p.paidat)).toUTCString() : 'not available'}`,
      `Discord user: ${p.username} (${p.userid})`,
      `Discord server: ${p.servername} (${guildId})`,
      `Bot: ${p.botname ?? 'not available'} (${p.botid ?? 'not available'})`,
      `Customer email: ${p.email ?? 'not available'}`,
      `Customer name: ${p.payername ?? 'not available'}`,
    ].join('\r\n');
    return { caseData: JSON.stringify(facts).slice(0, 200000), reference };
  }

  const disputeDocumentLimited = makeLimiter(5, 60 * 1000);

  app.post('/api/admin/purchases/:id/dispute-document', auth, primaryOnly, async (req, res) => {
    const { id } = req.params;
    if (!ORDER_ID.test(id)) return res.status(404).json({ error: 'that order was not found' });
    if (disputeDocumentLimited(req.discord.user.id)) return res.status(429).json({ error: 'too many attempts, wait a minute and try again' });
    if (!ai.configured()) return res.status(503).json({ error: 'ai is not set up on this bot' });
    if (!stripe.enabled()) return res.status(503).json({ error: 'stripe is not configured' });
    try {
      const snap = await purchases().doc(id).get();
      if (!snap.exists || !snap.data().disputeid) return res.status(400).json({ error: 'that order has no dispute' });
      if (otherMode(snap.data())) return res.status(400).json({ error: modeError(snap.data()) });

      let gathered;
      try {
        gathered = await gatherDisputeCase(req, id, snap.data());
      } catch (err) {
        console.error(`[dashboard] could not read dispute ${snap.data().disputeid}: ${err.message}`);
        return res.status(502).json({ error: 'could not read that dispute from stripe' });
      }

      const written = await ai.writeDisputeDocument(gathered.caseData);
      audit(req, 'dispute document', `order ${id}`);
      res.json({ text: `${gathered.reference}\r\n\r\n\r\n${written}` });
    } catch (err) {
      if (err instanceof ai.SummaryError) return res.status(503).json({ error: err.message });
      console.error('[dashboard] dispute document failed:', err.message);
      res.status(500).json({ error: 'could not write the document' });
    }
  });

  app.post('/api/admin/purchases/:id/restore', auth, primaryOnly, async (req, res) => {
    const { id } = req.params;
    if (!ORDER_ID.test(id)) return res.status(404).json({ error: 'that order was not found' });
    try {
      const ref = purchases().doc(id);
      const snap = await ref.get();
      if (!snap.exists || snap.data().status !== 'disputed') return res.status(400).json({ error: 'that order is not disputed' });

      const found = await db.collection('whitelist').where('disputeorder', '==', id).limit(1).get();
      if (!found.empty) await found.docs[0].ref.set({ disputed: false, disputeorder: FieldValue.delete(), status: 'active', updatedat: new Date() }, { merge: true });
      await ref.update({ status: 'fulfilled', restoredat: new Date(), restoredby: req.discord.user.id });
      audit(req, 'dispute restored', `order ${id}, license ${found.empty ? 'not found' : found.docs[0].id}`);
      res.json({ ok: true, restored: !found.empty });
    } catch (err) {
      console.error('[dashboard] restore failed:', err.message);
      res.status(500).json({ error: 'could not restore that license' });
    }
  });

  // bad request bodies and anything unexpected end here, so no error details ever reach the visitor
  app.use((err, _req, res, next) => {
    if (res.headersSent) return next(err);
    const status = err.status >= 400 && err.status < 500 ? err.status : 500;
    if (status === 500) console.error('[dashboard] unhandled error:', err);
    res.status(status).json({ error: status === 500 ? 'something went wrong' : status === 413 ? 'that request is too large' : 'that request could not be read' });
  });

  // this machine only: cloudflared runs here too, so the tunnel is the one way in
  // cloudflared may dial localhost as ::1, so DASHBOARD_HOST=::1 covers machines where that happens
  const listenHost = (process.env.DASHBOARD_HOST || '127.0.0.1').trim();
  const server = app.listen(listenPort, listenHost, () => console.log(`[dashboard] api listening on ${listenHost}:${listenPort}`));
  return server;
}

module.exports = { startDashboardApi, LIFETIME_THRESHOLD };