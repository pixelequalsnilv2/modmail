require('dotenv').config();
const crypto = require('crypto');
const fs = require('fs');
const { spawn } = require('child_process');
const { bin: cloudflaredBin, install: installCloudflared } = require('cloudflared');
const {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  ActivityType,
  EmbedBuilder,
  SlashCommandBuilder,
  MessageFlags,
  REST,
  Routes,
} = require('discord.js');
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');
const { createModmailInstance, statusCommandJSON } = require('./modmail');
const { startDashboardApi } = require('./dashboard-api');
const metrics = require('./metrics');
const { createOutageMonitor } = require('./outage-monitor');

const serviceAccount = require('./serviceaccountkey.json');
initializeApp({ credential: cert(serviceAccount) });
const db = getFirestore();

const OWNER_IDS = new Set((process.env.OWNER_IDS || '').split(',').map((s) => s.trim()).filter(Boolean));
const CONTROL_TOKEN = process.env.CONTROL_BOT_TOKEN;
const SUPPORT_GUILD_ID = (process.env.SUPPORT_GUILD_ID || '').trim();
const CONTROL_STATUS = process.env.CONTROL_STATUS || 'dm to purchase';
const RENEW_MESSAGE = process.env.RENEW_MESSAGE || 'please contact the bot owner to renew.';
const EXPIRED_MESSAGE = process.env.EXPIRED_MESSAGE || 'please contact the bot owner to renew.';
const RENEWAL_WINDOW = 7 * 24 * 60 * 60;
const TICK_MS = 60 * 1000;
const RETRY_START_MS = 5 * 60 * 1000;

if (!CONTROL_TOKEN) throw new Error('CONTROL_BOT_TOKEN is not set');
if (OWNER_IDS.size === 0) throw new Error('OWNER_IDS is not set (comma separated discord user ids)');

const KEY = Buffer.from(process.env.ENCRYPTION_KEY || '', 'hex');
if (KEY.length !== 32) {
  throw new Error('ENCRYPTION_KEY must be 64 hex chars (32 bytes).');
}

function encrypt(plain) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', KEY, iv);
  const enc = Buffer.concat([cipher.update(plain, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return [iv, tag, enc].map((b) => b.toString('base64')).join(':');
}

function decrypt(payload) {
  const [iv, tag, enc] = payload.split(':').map((p) => Buffer.from(p, 'base64'));
  const decipher = crypto.createDecipheriv('aes-256-gcm', KEY, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(enc), decipher.final()]).toString('utf8');
}

const unixNow = () => Math.floor(Date.now() / 1000);

const licenses = new Map();
const blacklist = new Map();
const running = new Map();
const busy = new Set();
const lastStartAttempt = new Map();

let supportInstance = null;

/* ---------------- cloudflare tunnel (permanent api link) ---------------- */
// runs `cloudflared tunnel run` as a child process using TUNNEL_TOKEN, so the dashboard api
// is reachable at the public hostname set in the cloudflare dashboard (e.g. https://api.iluvkay.space).
// the token is passed through the environment so it never shows up in the console.

let tunnelProc = null;
let tunnelStopping = false;
let tunnelRestartTimer = null;

async function startTunnel() {
  const token = (process.env.TUNNEL_TOKEN || '').trim();
  if (!token) return console.warn('[tunnel] TUNNEL_TOKEN is not set, skipping');
  if (tunnelStopping || tunnelProc) return;

  try {
    if (!fs.existsSync(cloudflaredBin)) {
      console.log('[tunnel] downloading cloudflared...');
      await installCloudflared(cloudflaredBin);
    }
  } catch (err) {
    return console.error('[tunnel] could not get cloudflared:', err.message);
  }

  tunnelProc = spawn(cloudflaredBin, ['tunnel', '--no-autoupdate', 'run'], {
    env: { ...process.env, TUNNEL_TOKEN: token },
    stdio: 'inherit',
  });

  tunnelProc.on('error', (err) => {
    console.error('[tunnel] failed to launch:', err.message);
  });

  tunnelProc.on('exit', (code) => {
    tunnelProc = null;
    if (tunnelStopping) return;
    console.warn(`[tunnel] exited (${code}), restarting in 5s`);
    tunnelRestartTimer = setTimeout(() => {
      tunnelRestartTimer = null;
      startTunnel();
    }, 5000);
  });
}

function stopTunnel() {
  tunnelStopping = true;
  if (tunnelRestartTimer) clearTimeout(tunnelRestartTimer);
  if (tunnelProc) {
    try {
      tunnelProc.kill();
    } catch {}
  }
}

/* ---------------- control bot ---------------- */

const control = new Client({
  intents: [
    GatewayIntentBits.Guilds,
    GatewayIntentBits.GuildMessages,
    GatewayIntentBits.DirectMessages,
    GatewayIntentBits.MessageContent,
    GatewayIntentBits.GuildMembers,
  ],
  // GuildMember: the support server's leave alerts need it, discord.js drops leave events for uncached members otherwise
  partials: [Partials.Channel, Partials.Message, Partials.GuildMember],
});

const isBlacklisted = (lic) => blacklist.has(lic.guildid) || blacklist.has(lic.ownerid);

function normalizeLicense(id, data) {
  const rawOwner = data.ownerid ?? data.ownerId ?? data.owner_id ?? data.owner ?? '';
  const rawGuild = data.guildid ?? data.guildId ?? data.guild_id ?? id;
  return {
    ...data,
    guildid: String(rawGuild).replace(/\D/g, ''),
    ownerid: String(rawOwner).replace(/\D/g, ''),
  };
}

async function ownerLabel(id) {
  try {
    const u = await control.users.fetch(id);
    return `**${u.username}** (\`${id}\`)`;
  } catch (err) {
    console.warn(`[owner] could not fetch user "${id}": ${err.message}`);
    return `unknown user (\`${id || 'empty'}\`)`;
  }
}

async function updateLicense(guildId, patch) {
  const lic = licenses.get(guildId);
  if (lic) Object.assign(lic, patch);
  await db.collection('whitelist').doc(guildId).set({ ...patch, updatedat: new Date() }, { merge: true });
}

async function claimNotice(guildId, field, expiresat) {
  const ref = db.collection('whitelist').doc(guildId);
  return db.runTransaction(async (tx) => {
    const snap = await tx.get(ref);
    if (!snap.exists) return false;
    if (snap.data()[field] === expiresat) return false;
    tx.update(ref, { [field]: expiresat, updatedat: new Date() });
    return true;
  });
}

async function notifyOwner(lic, embed, field) {
  const claimed = await claimNotice(lic.guildid, field, lic.expiresat);
  if (!claimed) return false;
  lic[field] = lic.expiresat;

  const tenantClient = running.get(lic.guildid)?.instance.client;
  for (const c of [tenantClient, control]) {
    if (!c || !c.isReady()) continue;
    try {
      const user = await c.users.fetch(lic.ownerid);
      await user.send({ embeds: [embed] });
      return true;
    } catch (err) {
      console.warn(
        `[license] dm to ${lic.ownerid} via ${c === control ? 'control' : 'tenant'} bot failed: ${err.message}`
      );
    }
  }
  console.warn(`[license] could not DM owner ${lic.ownerid} for guild ${lic.guildid}`);
  await updateLicense(lic.guildid, { [`${field}failed`]: true }).catch(() => {});
  return false;
}

function renewalEmbed(lic) {
  return new EmbedBuilder()
    .setColor(0xbac0e6)
    .setTitle('modmail renewal reminder')
    .setDescription(
      `your modmail subscription for server \`${lic.guildid}\` expires <t:${lic.expiresat}:R> (<t:${lic.expiresat}:F>).\n\n` +
        `once it expires modmail will stop working. ${RENEW_MESSAGE}`
    )
    .setTimestamp();
}

function expiredEmbed(lic) {
  return new EmbedBuilder()
    .setColor(0xbac0e6)
    .setTitle('modmail subscription expired')
    .setDescription(
      `your modmail subscription for server \`${lic.guildid}\` expired <t:${lic.expiresat}:R>, so modmail has been turned off.\n\n${EXPIRED_MESSAGE}`
    )
    .setTimestamp();
}

async function stopTenant(guildId) {
  const run = running.get(guildId);
  if (!run) return;
  running.delete(guildId);
  await run.instance.stop();
  console.log(`[license] stopped modmail for guild ${guildId}`);
}

async function startTenant(lic) {
  let token;
  try {
    token = decrypt(lic.tokenenc);
  } catch (err) {
    await updateLicense(lic.guildid, { status: 'error', lasterror: 'token could not be decrypted (wrong ENCRYPTION_KEY?)' });
    return;
  }

  const instance = createModmailInstance({ db, guildId: lic.guildid });
  try {
    await instance.start(token);
    running.set(lic.guildid, { instance, tokenenc: lic.tokenenc });
    lastStartAttempt.delete(lic.guildid); // the wait between tries is only for bots that fail to start
    if (lic.status !== 'active' || lic.lasterror) {
      await updateLicense(lic.guildid, { status: 'active', lasterror: null });
    }
  } catch (err) {
    await instance.stop().catch(() => {});
    console.error(`[license] failed to start guild ${lic.guildid}:`, err.message);
    await updateLicense(lic.guildid, { status: 'error', lasterror: String(err.message).slice(0, 200) });
  }
}

async function reconcile(guildId) {
  if (busy.has(guildId)) return;
  busy.add(guildId);
  try {
    const lic = licenses.get(guildId);
    const run = running.get(guildId);
    const now = unixNow();

    if (!lic) {
      lastStartAttempt.delete(guildId);
      if (run) await stopTenant(guildId);
      return;
    }

    if (isBlacklisted(lic)) {
      if (run) await stopTenant(guildId);
      if (lic.status !== 'blacklisted') await updateLicense(guildId, { status: 'blacklisted' });
      return;
    }

    // a payment dispute was opened. the dashboard tells the customer, and only an admin can lift it.
    if (lic.disputed) {
      if (run) await stopTenant(guildId);
      return;
    }

    if (lic.expiresat <= now) {
      if (lic.expirynoticefor !== lic.expiresat) {
        await notifyOwner(lic, expiredEmbed(lic), 'expirynoticefor');
      }
      if (run) await stopTenant(guildId);
      if (lic.status !== 'expired') await updateLicense(guildId, { status: 'expired' });
      return;
    }

    if (run && run.tokenenc !== lic.tokenenc) await stopTenant(guildId);

    if (!running.has(guildId)) {
      const last = lastStartAttempt.get(guildId);
      if (!last || last.tokenenc !== lic.tokenenc || Date.now() - last.at >= RETRY_START_MS) {
        lastStartAttempt.set(guildId, { at: Date.now(), tokenenc: lic.tokenenc });
        await startTenant(lic);
      }
    }

    if (lic.expiresat - now <= RENEWAL_WINDOW && lic.renewalnoticefor !== lic.expiresat) {
      await notifyOwner(lic, renewalEmbed(lic), 'renewalnoticefor');
    }
  } catch (err) {
    console.error(`[license] reconcile error for ${guildId}:`, err);
  } finally {
    busy.delete(guildId);
  }
}

// every bot that should be running right now, for the outage monitor
function botHealth() {
  const now = unixNow();
  return [...licenses.values()]
    .filter((lic) => !isBlacklisted(lic) && !lic.disputed && lic.expiresat > now)
    .map((lic) => {
      const client = running.get(lic.guildid)?.instance.client;
      return {
        id: lic.guildid,
        name: client?.guilds?.cache?.get(lic.guildid)?.name ?? 'unknown server',
        up: Boolean(client?.isReady()),
        error: lic.lasterror,
      };
    });
}

// outage alerts are sent by the main bot. this only throws if nobody got the alert, so it is tried again.
async function alertOwners(embed) {
  let sent = 0;
  for (const id of OWNER_IDS) {
    try {
      const owner = await control.users.fetch(id);
      await owner.send({ embeds: [embed] });
      sent += 1;
    } catch (err) {
      console.warn(`[outage] could not dm owner ${id}: ${err.message}`);
    }
  }
  if (sent === 0) throw new Error('no owner could be alerted');
}

async function reconcileAll() {
  const ids = new Set([...licenses.keys(), ...running.keys()]);
  await Promise.all([...ids].map((id) => reconcile(id)));
}

// onLater runs after every snapshot but the first, once the in-memory map is already up to date
function listen(collectionName, onChange, onLater = null) {
  return new Promise((resolve) => {
    let first = true;
    db.collection(collectionName).onSnapshot(
      (snap) => {
        const changes = snap.docChanges();
        changes.forEach((change) => onChange(change));
        if (first) {
          first = false;
          resolve();
        } else if (onLater) {
          onLater(changes);
        }
      },
      (err) => console.error(`[firestore] ${collectionName} listener error:`, err)
    );
  });
}

const commandDefs = [
  new SlashCommandBuilder()
    .setName('whitelist')
    .setDescription('whitelist a server (use in dms with this bot, the token is sensitive)')
    .addStringOption((o) => o.setName('guild_id').setDescription('server id').setRequired(true))
    .addStringOption((o) => o.setName('owner_id').setDescription('user id of the server owner / customer').setRequired(true))
    .addIntegerOption((o) => o.setName('expires').setDescription('unix timestamp (seconds) when access expires').setRequired(true).setMinValue(1))
    .addStringOption((o) => o.setName('token').setDescription('the customer bot token').setRequired(true)),
  new SlashCommandBuilder()
    .setName('extend')
    .setDescription('change the expiry of a whitelisted server')
    .addStringOption((o) => o.setName('guild_id').setDescription('server id').setRequired(true))
    .addIntegerOption((o) => o.setName('expires').setDescription('new unix timestamp (seconds)').setRequired(true).setMinValue(1)),
  new SlashCommandBuilder()
    .setName('unwhitelist')
    .setDescription('remove a server from the whitelist and stop its bot')
    .addStringOption((o) => o.setName('guild_id').setDescription('server id').setRequired(true)),
  new SlashCommandBuilder()
    .setName('blacklist')
    .setDescription('blacklist a server or a user (stops their bot, blocks whitelisting)')
    .addStringOption((o) => o.setName('id').setDescription('server id or user id').setRequired(true))
    .addStringOption((o) =>
      o.setName('type').setDescription('what the id is').setRequired(true).addChoices({ name: 'server', value: 'guild' }, { name: 'user', value: 'user' })
    )
    .addStringOption((o) => o.setName('reason').setDescription('reason')),
  new SlashCommandBuilder()
    .setName('unblacklist')
    .setDescription('remove a server or user from the blacklist')
    .addStringOption((o) => o.setName('id').setDescription('server id or user id').setRequired(true)),
  new SlashCommandBuilder().setName('licenses').setDescription('list whitelisted servers'),
].map((c) => c.toJSON());

if (SUPPORT_GUILD_ID) commandDefs.push(statusCommandJSON);

control.on(Events.InteractionCreate, async (i) => {
  if (!i.isChatInputCommand()) return;
  if (i.commandName === 'status') return;
  if (!OWNER_IDS.has(i.user.id)) {
    return i.reply({ content: 'you are not authorised to use this command,', flags: MessageFlags.Ephemeral }).catch(() => null);
  }

  try {
    if (i.commandName === 'whitelist') {
      if (i.inGuild()) {
        return i.reply({
          content: 'you need to run this command in **dms** with modmail to avoid leaking sensitive information.',
          flags: MessageFlags.Ephemeral,
        });
      }
      await i.deferReply({ flags: MessageFlags.Ephemeral });

      const guildId = i.options.getString('guild_id', true).trim();
      const ownerId = i.options.getString('owner_id', true).trim();
      const expires = i.options.getInteger('expires', true);
      const token = i.options.getString('token', true).trim();

      if (!/^\d{17,20}$/.test(guildId) || !/^\d{17,20}$/.test(ownerId)) {
        return i.editReply('guild_id and owner_id must be valid discord ids.');
      }
      if (guildId === SUPPORT_GUILD_ID) {
        return i.editReply('that is your support server, it already runs on the control bot and does not need whitelisting.');
      }
      if (expires > 1e11) return i.editReply('`expires` looks like milliseconds, use unix **seconds**.');
      if (expires <= unixNow()) return i.editReply('`expires` is in the past');
      if (blacklist.has(guildId) || blacklist.has(ownerId)) return i.editReply('that server or owner is blacklisted.');

      let ownerUser;
      try {
        ownerUser = await control.users.fetch(ownerId);
      } catch {
        return i.editReply('that owner_id is not a real user. make sure you copied the **user** id.');
      }

      const rest = new REST({ version: '10' }).setToken(token);
      let me;
      try {
        me = await rest.get(Routes.user());
      } catch {
        return i.editReply('that bot token is invalid.');
      }

      let warn = '';
      try {
        await rest.get(Routes.guild(guildId));
      } catch {
        warn = '\nthat bot is not in the server yet, they must invite it to the server before whitelisting it.';
      }

      const ref = db.collection('whitelist').doc(guildId);
      const existing = await ref.get();
      await ref.set({
        guildid: guildId,
        ownerid: ownerId,
        tokenenc: encrypt(token),
        botid: me.id,
        expiresat: expires,
        status: 'active',
        renewalnoticefor: null,
        expirynoticefor: null,
        lasterror: null,
        addedby: i.user.id,
        createdat: existing.exists ? existing.data().createdat : new Date(),
        updatedat: new Date(),
      });

      lastStartAttempt.delete(guildId);
      return i.editReply(
        `whitelisted server \`${guildId}\` with bot **${me.username}** (\`${me.id}\`).\n` +
          `owner: **${ownerUser.username}** (\`${ownerId}\`) • expires <t:${expires}:F> (<t:${expires}:R>)${warn}`
      );
    }

    if (i.commandName === 'extend') {
      const guildId = i.options.getString('guild_id', true).trim();
      const expires = i.options.getInteger('expires', true);
      if (expires > 1e11) return i.reply({ content: 'use unix **seconds**, not milliseconds', flags: MessageFlags.Ephemeral });
      if (expires <= unixNow()) return i.reply({ content: '`expires` is in the past', flags: MessageFlags.Ephemeral });
      if (!licenses.has(guildId)) return i.reply({ content: 'that server is not whitelisted', flags: MessageFlags.Ephemeral });

      lastStartAttempt.delete(guildId);
      await updateLicense(guildId, { expiresat: expires, status: 'active', renewalnoticefor: null, expirynoticefor: null, renewalnoticeforfailed: null, expirynoticeforfailed: null });
      reconcile(guildId);
      return i.reply({ content: `server \`${guildId}\` now expires <t:${expires}:F> (<t:${expires}:R>).`, flags: MessageFlags.Ephemeral });
    }

    if (i.commandName === 'unwhitelist') {
      const guildId = i.options.getString('guild_id', true).trim();
      if (!licenses.has(guildId)) return i.reply({ content: 'that server is not whitelisted', flags: MessageFlags.Ephemeral });
      await db.collection('whitelist').doc(guildId).delete();
      return i.reply({ content: `server \`${guildId}\` removed from the whitelist`, flags: MessageFlags.Ephemeral });
    }

    if (i.commandName === 'blacklist') {
      const id = i.options.getString('id', true).trim();
      const type = i.options.getString('type', true);
      const reason = i.options.getString('reason') || 'no reason given';
      await db.collection('blacklist').doc(id).set({ type, reason, addedby: i.user.id, addedat: new Date() });
      return i.reply({ content: `blacklisted ${type} \`${id}\`: ${reason}`, flags: MessageFlags.Ephemeral });
    }

    if (i.commandName === 'unblacklist') {
      const id = i.options.getString('id', true).trim();
      if (!blacklist.has(id)) return i.reply({ content: 'that id is not blacklisted.', flags: MessageFlags.Ephemeral });
      await db.collection('blacklist').doc(id).delete();
      return i.reply({ content: `removed \`${id}\` from the blacklist.`, flags: MessageFlags.Ephemeral });
    }

    if (i.commandName === 'licenses') {
      if (licenses.size === 0) return i.reply({ content: 'no whitelisted servers.', flags: MessageFlags.Ephemeral });
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const sorted = [...licenses.values()].sort((a, b) => a.expiresat - b.expiresat);
      const lines = await Promise.all(
        sorted.map(
          async (l) =>
            `\`${l.guildid}\` • owner ${await ownerLabel(l.ownerid)} • **${l.status}** • ${running.has(l.guildid) ? 'online' : 'offline'} • expires <t:${l.expiresat}:R>` +
            (l.lasterror ? `\n  ↳ error: ${l.lasterror}` : '')
        )
      );
      return i.editReply(lines.join('\n').slice(0, 1990));
    }
  } catch (err) {
    console.error('[control] command error:', err);
    const payload = { content: 'something went wrong. check the console.', flags: MessageFlags.Ephemeral };
    if (i.deferred || i.replied) i.editReply(payload.content).catch(() => null);
    else i.reply(payload).catch(() => null);
  }
});

(async () => {
  await new Promise((resolve, reject) => {
    control.once(Events.ClientReady, resolve);
    control.login(CONTROL_TOKEN).catch(reject);
  });

  await control.application.commands.set(commandDefs);

  control.user.setPresence({
    status: 'dnd',
    activities: [{ name: 'custom', type: ActivityType.Custom, state: CONTROL_STATUS }],
  });
  console.log(`control bot online as ${control.user.tag.toLowerCase()}`);

  if (SUPPORT_GUILD_ID) {
    supportInstance = createModmailInstance({ db, guildId: SUPPORT_GUILD_ID, client: control });
    await supportInstance.start();
  } else {
    console.warn('SUPPORT_GUILD_ID is not set.');
  }

  // one listener per collection: it updates the map first, then reconciles, so reconcile never sees stale data
  await listen(
    'blacklist',
    ({ type, doc }) => {
      if (type === 'removed') blacklist.delete(doc.id);
      else blacklist.set(doc.id, doc.data());
    },
    () => reconcileAll()
  );

  await listen(
    'whitelist',
    ({ type, doc }) => {
      if (type === 'removed') licenses.delete(doc.id);
      else licenses.set(doc.id, normalizeLicense(doc.id, doc.data()));
    },
    (changes) => changes.forEach((c) => reconcile(c.doc.id))
  );

  await reconcileAll();
  // the support server runs on the control bot (not in `running`), so the dashboard gets a handle to it
  startDashboardApi({
    db,
    running,
    support: SUPPORT_GUILD_ID
      ? {
          guildId: SUPPORT_GUILD_ID,
          client: control,
          get instance() {
            return supportInstance;
          },
          set instance(value) {
            supportInstance = value;
          },
        }
      : null,
  });

  // expose the dashboard api on the permanent cloudflare tunnel hostname
  startTunnel().catch((err) => console.error('[tunnel] startup error:', err));


  const outages = createOutageMonitor({ send: alertOwners });
  setInterval(() => {
    reconcileAll()
      .then(() => outages.check(botHealth()))
      .catch((e) => console.error('[tick] error:', e));
  }, TICK_MS);
})().catch((err) => {
  console.error('fatal startup error:', err);
  process.exit(1);
});

async function shutdown() {
  console.log('shutting down...');
  stopTunnel();
  await Promise.all([...running.keys()].map((id) => stopTenant(id)));
  if (supportInstance) await supportInstance.stop();
  await metrics.flush();
  await control.destroy();
  process.exit(0);
}
// every customer's bot lives in this process, so one missed error must not take them all down
process.on('unhandledRejection', (err) => console.error('[process] unhandled rejection:', err));
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);