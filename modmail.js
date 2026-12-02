const {
  Client,
  Events,
  GatewayIntentBits,
  Partials,
  EmbedBuilder,
  ChannelType,
  PermissionsBitField,
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  ComponentType,
  MessageFlags,
  ActivityType,
  SlashCommandBuilder,
  StringSelectMenuBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} = require('discord.js');
const zlib = require('zlib');
const { FieldValue } = require('firebase-admin/firestore');
const metrics = require('./metrics');

// durations are stored in seconds; 0 means the check is off. [min, max] when turned on.
// the dashboard api checks against the same table.
const DURATION_LIMITS = {
  messagecooldown: [1, 3600],
  minaccountage: [60, 365 * 86400],
  minservertime: [60, 365 * 86400],
  autoclose: [600, 30 * 86400],
  reminder: [300, 7 * 86400],
};

// fills {user}, {userid}, {staff}, {server}, {ticket} and {membercount} in a message.
// each is optional: one with nothing to fill it reads as a plain word, like "staff"
const VARIABLES = ['user', 'userid', 'staff', 'server', 'ticket', 'membercount'];
function fillvars(text, { user, staff, guild, channel } = {}) {
  const values = {
    user: user?.username,
    userid: user?.id,
    staff: staff?.username,
    server: guild?.name,
    ticket: channel?.name,
    membercount: guild?.memberCount?.toLocaleString('en'),
  };
  return String(text ?? '').replace(/\{(\w+)\}/g, (whole, name) => (VARIABLES.includes(name) ? values[name] ?? name : whole));
}

// true while the server's away hours ("22:00-08:00", in its time zone) are running
function isaway(settings, now = new Date()) {
  const m = /^(\d\d):(\d\d)-(\d\d):(\d\d)$/.exec(settings.awayhours || '');
  if (!m) return false;
  let clock;
  try {
    clock = new Intl.DateTimeFormat('en-GB', { timeZone: settings.timezone || 'UTC', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
  } catch {
    clock = now.toISOString().slice(11, 16);
  }
  const [h, min] = clock.split(':').map(Number);
  const t = h * 60 + min;
  const start = +m[1] * 60 + +m[2];
  const end = +m[3] * 60 + +m[4];
  return start <= end ? t >= start && t < end : t >= start || t < end;
}

// "30s", "10m", "12h", "7d", "2w" -> seconds. "off" / "0" -> 0. anything else -> null
function parseduration(input) {
  const s = String(input ?? '').trim().toLowerCase();
  if (['off', 'none', '0', 'disable', 'disabled'].includes(s)) return 0;
  const m = s.match(/^(\d+(?:\.\d+)?)\s*(s|secs?|seconds?|m|mins?|minutes?|h|hrs?|hours?|d|days?|w|weeks?)$/);
  if (!m) return null;
  const mult = { s: 1, m: 60, h: 3600, d: 86400, w: 604800 }[m[2][0]];
  return Math.round(parseFloat(m[1]) * mult);
}

function formatduration(seconds) {
  const units = [
    [604800, 'week'],
    [86400, 'day'],
    [3600, 'hour'],
    [60, 'minute'],
    [1, 'second'],
  ];
  const [size, name] = units.find(([u]) => seconds >= u && seconds % u === 0) || [1, 'second'];
  const n = seconds / size;
  return `${n} ${name}${n === 1 ? '' : 's'}`;
}

const defaultsettings = {
  prefix: '?',
  modcategoryid: '',
  modroleid: '',
  imagelogchannelid: '',
  modmaillogchannelid: '',
  presence: 'dm for help',
  status: 'dnd',
  openmessage: 'your ticket has been created. a staff member will respond shortly.',
  closemessage: 'your ticket has been closed. if you need further assistance, feel free to send another message.',
  ratings: 'off',
  ratingmessage: 'how did we do? rate your ticket from 1 to 5.',
  leavealert: 'on',
  typing: 'off',
  leavemessage: '**{user}** left the server. replies may not reach them anymore.',
  anonymous: 'off', // on: ?r and saved messages are anonymous unless staff use them some other way
  anonymousname: 'staff team',
  // security: checked when a dm would open a new ticket (cooldown applies to every dm)
  messagecooldown: 0,
  minaccountage: 0,
  minservertime: 0,
  requiredroles: [],
  joinping: [], // channel ids where new members are pinged, then the ping is deleted
  confirmticket: 'off',
  confirmmessage: 'you are about to open a ticket with the staff team. do you want to continue?',
  autoclose: 0, // seconds with no user message or staff reply before a ticket closes itself
  topics: 'off', // on: users pick a topic from a menu before a ticket opens
  topicprompt: 'what is your ticket about?',
  topiclist: [], // [{ id, name, description, emoji, categoryid, message }]. an empty categoryid uses the main category
  paused: 'off', // on: no new tickets open, open ones keep working
  pausemessage: 'we are not taking new tickets right now. please try again later.',
  awayhours: '', // "22:00-08:00" in timezone, empty is off
  timezone: 'UTC',
  awaymessage: 'our staff are away right now. we will reply when we are back.',
  reminder: 0, // seconds a user message can wait for a staff reply before staff are pinged
  remindermessage: 'this ticket is still waiting for a staff reply.',
  channelname: 'username', // username | userid | number
  maxtickets: 0, // open tickets allowed at once, 0 is no limit
  blockmessage: 'you are currently blocked from using modmail.',
  subscribemessage: 'you have **subscribed to** notifications for this ticket.',
  unsubscribemessage: 'you have **unsubscribed from** notifications for this ticket.',
  scheduledclosemessage: 'this thread is scheduled to close',
  closeschedulingmessage: 'scheduled close is cancelled',
  confirmemoji: '✅',
  notsentemoji: '❌',
  staffroles: [],
  colors: { mod: 0xba68c8, user: 0x64b5f6, alert: 0xbac0e6 },
};

const STATUS_CHOICES = ['online', 'idle', 'dnd'];
const MAX_STATUS_LENGTH = 128;

const statusCommandJSON = new SlashCommandBuilder()
  .setName('status')
  .setDescription('change the bot status and custom status text (administrators only)')
  .addStringOption((o) =>
    o
      .setName('status')
      .setDescription('online, idle or dnd')
      .setRequired(true)
      .addChoices(
        { name: 'online', value: 'online' },
        { name: 'idle', value: 'idle' },
        { name: 'dnd', value: 'dnd' }
      )
  )
  .addStringOption((o) =>
    o.setName('text').setDescription('custom status text').setRequired(true).setMaxLength(MAX_STATUS_LENGTH)
  )
  .setDefaultMemberPermissions(PermissionsBitField.Flags.Administrator)
  .setDMPermission(false)
  .toJSON();

function validatestatusinput(rawStatus, rawText) {
  const status = String(rawStatus || '').toLowerCase();
  const text = String(rawText || '').trim();
  if (!STATUS_CHOICES.includes(status)) return { error: `status must be one of: ${STATUS_CHOICES.join(', ')}` };
  if (!text) return { error: 'custom status text cannot be empty.' };
  if (text.length > MAX_STATUS_LENGTH) return { error: `custom status text must be ${MAX_STATUS_LENGTH} characters or less.` };
  return { status, text };
}

function parsecolor(input) {
  if (!input) return null;
  const str = String(input).trim().replace('#', '');
  if (/^[0-9A-Fa-f]{6}$/.test(str)) return parseInt(str, 16);
  const n = parseInt(str, 10);
  if (!isNaN(n) && n >= 0 && n <= 0xffffff) return n;
  return null;
}

function gethighestpermissionrole(member) {
  if (!member || !member.roles) return 'support';
  const staffPermissions = [
    PermissionsBitField.Flags.Administrator,
    PermissionsBitField.Flags.ManageGuild,
    PermissionsBitField.Flags.BanMembers,
    PermissionsBitField.Flags.KickMembers,
    PermissionsBitField.Flags.ManageMessages,
  ];
  const permitted = member.roles.cache.filter(
    (role) => staffPermissions.some((p) => role.permissions.has(p)) && /[a-zA-Z]/.test(role.name)
  );
  if (permitted.size === 0) return 'support';
  return permitted.sort((a, b) => b.position - a.position).first().name;
}

function buildstandardembed(authorUser, messageContent, colorHex, footerText = null, imageUrl = null) {
  const embed = new EmbedBuilder()
    .setColor(colorHex)
    .setAuthor({
      // bots show their plain name; the control bot still has an old #number tag
      name: ((authorUser.bot ? authorUser.username : authorUser.tag) || authorUser.username).toLowerCase(),
      iconURL: authorUser.displayAvatarURL(),
    })
    .setDescription(messageContent && messageContent.length > 0 ? messageContent : '\u200B')
    .setTimestamp();
  if (footerText) embed.setFooter({ text: footerText.toLowerCase() });
  if (imageUrl) embed.setImage(imageUrl);
  return embed;
}

function buildconfigembed(titleText, descriptionText, colorHex, footerText = null) {
  const embed = new EmbedBuilder()
    .setColor(colorHex)
    .setDescription(descriptionText ? descriptionText : '\u200B')
    .setTimestamp();

  if (titleText) {
    embed.setTitle(titleText.toLowerCase());
  }

  if (footerText) {
    embed.setFooter({ text: footerText.toLowerCase() });
  }

  return embed;
}

const isimage = (a) => a.contentType?.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(a.name || a.url.split('?')[0]);

// an embed can only show one image and cannot play video, so everything else travels as files beside it
function splitattachments(message) {
  const all = [...message.attachments.values()];
  const image = all.find(isimage) ?? null;
  return {
    imageUrl: image?.url ?? null,
    files: all.filter((a) => a !== image).map((a) => ({ url: a.url, name: a.name, size: a.size })),
  };
}

// the most a bot may upload here, in bytes. boost level 2 and 3 servers allow more than dms and other servers.
function uploadlimit(target) {
  const tier = target.guild?.premiumTier ?? 0;
  return (tier === 3 ? 100 : tier === 2 ? 50 : 10) * 1024 * 1024;
}

// re-uploads files so they play inline. what cannot be uploaded goes as a link instead, so nothing is lost.
async function sendwithfiles(target, payload, files = []) {
  const limit = uploadlimit(target);
  const upload = files.filter((f) => f.size <= limit);
  const withlinks = (list) => {
    const content = [payload.content, ...list.map((f) => f.url)].filter(Boolean).join('\n').slice(0, 2000);
    return { ...payload, content: content || undefined };
  };
  if (!upload.length) return target.send(withlinks(files));
  try {
    return await target.send({
      ...withlinks(files.filter((f) => f.size > limit)),
      files: upload.map((f) => ({ attachment: f.url, name: f.name })),
    });
  } catch {
    return target.send(withlinks(files));
  }
}

async function extractmessagecontent(message, stripCommand = false) {
  let content = message.content || '';
  if (stripCommand) content = content.replace(/^\S+\s*/, '');

  const parts = splitattachments(message);
  let imageUrl = parts.imageUrl;

  if (message.reference && message.reference.messageId) {
    try {
      const ref = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
      if (ref) {
        const refContent = ref.content || '';
        const refImage = splitattachments(ref).imageUrl;
        if (refContent || refImage) {
          const forwardSection = `\n\n> **forwarded message:**\n> ${refContent.split('\n').join('\n> ')}`;
          content = content ? `${content}${forwardSection}` : forwardSection.trim();
          if (!imageUrl && refImage) imageUrl = refImage;
        }
      }
    } catch {}
  }
  return { content, imageUrl, files: parts.files };
}

// stats/public_metrics is one doc shared by every server, so it holds totals across all of them.
// count() reads one index entry per 1000 matches instead of downloading every doc.
// calls are coalesced: a burst of tickets opening and closing is counted once, a few seconds later.
let statstimer = null;
let statsdb = null;
function updatePublicStats(db) {
  statsdb = db;
  if (statstimer) return;
  statstimer = setTimeout(() => {
    statstimer = null;
    writepublicstats(statsdb);
  }, 3000);
  statstimer.unref?.();
}

async function writepublicstats(db) {
  try {
    const [ticketAgg, whitelistAgg] = await Promise.all([
      db.collection('tickets').where('status', '==', 'open').count().get(),
      db.collection('whitelist').count().get(),
    ]);

    const openTicketsCount = ticketAgg.data().count;
    const activeServersCount = whitelistAgg.data().count || 1;

    await db.collection('stats').doc('public_metrics').set({
      openTickets: openTicketsCount,
      activeServers: activeServersCount,
      updatedAt: new Date()
    }, { merge: true });

  } catch (err) {
    console.error("Failed to update public stats:", err);
  }
}

// discord returns at most 100 messages per request, so walk back through the channel page by page.
// cache: false keeps a long ticket from filling the message cache. returns messages oldest first.
async function fetchallmessages(channel) {
  const all = [];
  let before;

  while (true) {
    const options = { limit: 100, cache: false };
    if (before) options.before = before;
    const page = await channel.messages.fetch(options);
    if (page.size === 0) break;
    all.push(...page.values());
    before = page.last().id;
    if (page.size < 100) break;
  }

  return all.reverse();
}

// the first thing the user wrote in a ticket. the bot reposts every user message as an embed with a
// "message id: ..." footer, and nothing else in a ticket channel has one.
function firstusertext(messages, botId) {
  const relayed = messages.find((m) => m.author.id === botId && m.embeds[0]?.footer?.text?.startsWith('message id:'));
  if (!relayed) return 'no initial message found';
  return (relayed.embeds[0].description || '').replace(/\u200B/g, '').trim() || 'attachment/embed content';
}

// staff notes live at tickets/{ticketId}/notes/{auto id}: { text, authorid, authorname, at }.
// they stay in firestore after the ticket closes, so the dashboard can still read them.
const NOTE_MAX_LENGTH = 1000;
const NOTES_PAGE_LENGTH = 3500; // embed descriptions stop at 4096

// ?note and ?notes commands and the bot's replies to them, which are kept out of transcripts.
// relayed ticket messages are embeds with no title, so a message from the user can never match.
function isnotemessage(msg, prefix, botId) {
  if (msg.author.id === botId) {
    return msg.embeds.some((e) => /^(note saved|note error|notes|ticket notes \(\d+\))$/.test(e.title || ''));
  }
  const text = msg.content || '';
  return [prefix, ';'].some((p) => p && text.startsWith(p) && /^\s*notes?(\s|$)/i.test(text.slice(p.length)));
}

function createModmailInstance({ db, guildId, client: externalClient = null }) {
  const client = externalClient || new Client({
    intents: [
      GatewayIntentBits.Guilds,
      GatewayIntentBits.GuildMessages,
      GatewayIntentBits.DirectMessages,
      GatewayIntentBits.MessageContent,
      GatewayIntentBits.GuildMembers,
      GatewayIntentBits.GuildMessageReactions,
      GatewayIntentBits.DirectMessageReactions,
      GatewayIntentBits.DirectMessageTyping,
    ],
    // GuildMember: discord.js drops member-leave events for uncached members without it (everyone after a restart)
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User, Partials.GuildMember],
  });

  const activetickets = new Map();
  const scheduledCloses = new Map();
  const transcriptfailures = new Set(); // channels whose last close stopped because the transcript was not saved
  const ticketlocks = new Map(); // userId -> the ticket lookup or creation in progress
  const answered = new Set(); // tickets that already have their first staff reply saved
  const closing = new Set(); // tickets in their last 5 seconds, so a second close does not run again
  const lastdm = new Map(); // userId -> { at, warned } for the message cooldown
  const pendingtickets = new Map(); // userId -> { messages, at, prompted } waiting for "open ticket?"
  const PENDING_MS = 5 * 60 * 1000;
  let autoclosetimer = null;
  let stopped = false;

  // settings, blocks, shortcut titles and saved messages are kept in memory and updated by firestore listeners,
  // so the busy paths never wait on a read and dashboard edits apply at once. until a listener has delivered
  // its first snapshot, or if it fails, the old read-with-a-short-cache path is used instead.
  const live = { settings: false, blocks: false, titles: false, messages: false };
  const unsubscribes = [];
  let settingsCache = null;
  let settingsCacheAt = 0;
  const blockedusers = new Map(); // user id -> block doc, for users blocked from modmail in this server
  let titlesCache = null; // shortcut name -> target
  let titlesCacheAt = 0;
  let messagesCache = null; // saved message name -> its doc

  const shapesettings = (data) => ({
    ...defaultsettings,
    ...data,
    staffroles: data.staffroles || [],
    colors: { ...defaultsettings.colors, ...(data.colors || {}) },
  });

  function watch(name, query, onsnapshot) {
    unsubscribes.push(
      query.onSnapshot(
        (snap) => {
          onsnapshot(snap);
          live[name] = true;
        },
        (err) => {
          live[name] = false;
          console.warn(`[${guildId}] ${name} listener failed, falling back to reads: ${err.message}`);
        }
      )
    );
  }

  function watchdata() {
    const settingsRef = db.collection('settings').doc(guildId);
    watch('settings', settingsRef, (doc) => {
      if (doc.exists) {
        settingsCache = shapesettings(doc.data());
        settingsCacheAt = Date.now();
      } else {
        settingsRef.set(defaultsettings).catch(() => null); // the next snapshot carries the defaults
      }
    });
    watch('blocks', db.collection('blocks').where('guildid', '==', guildId), (snap) => {
      blockedusers.clear();
      snap.forEach((d) => blockedusers.set(String(d.data().userid || d.id.slice(guildId.length + 1)), d.data()));
    });
    watch('titles', db.collection('titles').where('guildid', '==', guildId), (snap) => {
      titlesCache = new Map(snap.docs.map((d) => [d.id.slice(guildId.length + 1), d.data().target]));
      titlesCacheAt = Date.now();
    });
    watch('messages', db.collection('messages').where('guildid', '==', guildId), (snap) => {
      messagesCache = new Map(snap.docs.map((d) => [d.id.slice(guildId.length + 1), d.data()]));
    });
  }

  // tickets open from before a restart, so the first dm after one needs no lookup
  async function warmtickets() {
    try {
      const snap = await db.collection('tickets').where('guildid', '==', guildId).where('status', '==', 'open').get();
      snap.forEach((d) => {
        const userId = String(d.data().userid || '');
        if (userId && !activetickets.has(userId)) activetickets.set(userId, d.id);
      });
    } catch (err) {
      console.warn(`[${guildId}] could not preload open tickets: ${err.message}`);
    }
  }

  async function gettitles() {
    if (titlesCache && (live.titles || Date.now() - titlesCacheAt < 30000)) return titlesCache;
    const snap = await db.collection('titles').where('guildid', '==', guildId).get();
    titlesCache = new Map(snap.docs.map((d) => [d.id.slice(guildId.length + 1), d.data().target]));
    titlesCacheAt = Date.now();
    return titlesCache;
  }

  async function getsettings() {
    if (settingsCache && (live.settings || Date.now() - settingsCacheAt < 30000)) return settingsCache;
    const ref = db.collection('settings').doc(guildId);
    const doc = await ref.get();
    let result;
    if (doc.exists) {
      result = shapesettings(doc.data());
    } else {
      await ref.set(defaultsettings);
      result = defaultsettings;
    }
    settingsCache = result;
    settingsCacheAt = Date.now();
    return result;
  }

  async function savesettings(patch) {
    await db.collection('settings').doc(guildId).set(patch, { merge: true });
    settingsCache = null;
  }

  // when a block ends, in ms, or null for forever. firestore gives a Timestamp, a fresh write a Date
  const blockends = (block) => block.until?.toMillis?.() ?? (block.until instanceof Date ? block.until.getTime() : null);

  // the user's block, or null. a block whose time has run out counts as gone and is removed
  async function isblocked(userId) {
    const ref = db.collection('blocks').doc(`${guildId}_${userId}`);
    const block = live.blocks ? blockedusers.get(String(userId)) : (await ref.get()).data();
    if (!block) return null;
    const until = blockends(block);
    if (until && until <= Date.now()) {
      await ref.delete().catch(() => null);
      return null;
    }
    return block;
  }

  // blocks a user from opening tickets. seconds 0 is forever, reason may be empty
  async function blockuser(userId, by, { seconds = 0, reason = '' } = {}) {
    await db
      .collection('blocks')
      .doc(`${guildId}_${userId}`)
      .set({
        guildid: guildId,
        userid: userId,
        blockedby: by,
        blockedat: new Date(),
        reason: reason.slice(0, 200),
        until: seconds ? new Date(Date.now() + seconds * 1000) : null,
      });
  }

  // "for 7 days: spamming" style text for a block, used in replies to staff and in the message to the user
  const blockdetails = (seconds, reason) =>
    `${seconds ? ` for **${formatduration(seconds)}**` : ''}${reason ? `. reason: ${reason}` : ''}`;

  async function getsavedmessage(name) {
    if (live.messages && messagesCache) return messagesCache.get(name) ?? null;
    const doc = await db.collection('messages').doc(`${guildId}_${name}`).get();
    return doc.exists ? doc.data() : null;
  }

  async function savedmessagenames() {
    if (live.messages && messagesCache) return [...messagesCache.keys()].sort();
    const snap = await db.collection('messages').where('guildid', '==', guildId).get();
    return snap.docs.map((d) => d.id.slice(guildId.length + 1)).sort();
  }

  const info = (message, settings, title, desc) =>
    message.reply({ embeds: [buildconfigembed(title, desc, settings.colors.alert)] });

  function applypresence(s) {
    if (!client.user) return;
    client.user.setPresence({
      status: STATUS_CHOICES.includes(s.status) ? s.status : 'dnd',
      activities: [{ name: 'custom', type: ActivityType.Custom, state: s.presence || defaultsettings.presence }],
    });
  }

  async function setbotstatus(status, text) {
    const safeStatus = STATUS_CHOICES.includes(status) ? status : 'dnd';
    await savesettings({ status: safeStatus, presence: text, presenceset: true });
    applypresence(await getsettings());
  }

  async function registercommands() {
    try {
      await client.application.commands.create(statusCommandJSON);
    } catch (err) {
      console.warn(`[${guildId}] could not register /status: ${err.message}`);
    }
  }

  function cancelscheduledclose(channel) {
    if (!channel || !scheduledCloses.has(channel.id)) return false;
    clearTimeout(scheduledCloses.get(channel.id));
    scheduledCloses.delete(channel.id);
    return true;
  }

  function isstaff(member, settings) {
    if (!member) return false;
    if (member.permissions.has(PermissionsBitField.Flags.Administrator)) return true;
    if (settings.modroleid) return member.roles.cache.has(settings.modroleid);
    return member.permissions.has(PermissionsBitField.Flags.ManageMessages);
  }

  // one at a time per user, so messages sent together cannot each open their own ticket
  async function withticketlock(userId, work) {
    const run = (ticketlocks.get(userId) ?? Promise.resolve()).catch(() => null).then(work);
    ticketlocks.set(userId, run);
    try {
      return await run;
    } finally {
      if (ticketlocks.get(userId) === run) ticketlocks.delete(userId);
    }
  }

  async function findOpenTicketChannel(guild, userId) {
    const cached = activetickets.get(userId);
    if (cached) {
      const ch = await guild.channels.fetch(cached).catch(() => null);
      if (ch) return ch;
      activetickets.delete(userId);
    }

    const snap = await db
      .collection('tickets')
      .where('userid', '==', userId)
      .where('guildid', '==', guildId)
      .where('status', '==', 'open')
      .get();

    for (const doc of snap.docs) {
      const ch = await guild.channels.fetch(doc.id).catch(() => null);
      if (ch) {
        activetickets.set(userId, ch.id);
        return ch;
      }
      await doc.ref.update({ status: 'closed', closedat: new Date() }).catch(() => null);
    }
    return null;
  }

  // topic: the one the user picked from the topics menu, or null
  async function createTicketForUser(guild, user, settings, knownMember = null, topic = null) {
    if (!settings.modcategoryid) return null;
    // a topic's category is used only while it still exists, so a deleted one cannot stop tickets opening
    const parent = topic?.categoryid && guild.channels.cache.get(topic.categoryid)?.type === ChannelType.GuildCategory ? topic.categoryid : settings.modcategoryid;

    let channelName = user.username.toLowerCase();
    if (settings.channelname === 'userid') channelName = user.id;
    if (settings.channelname === 'number') {
      // shortcut: two tickets opened in the same moment can get the same number, move to a counter doc if that matters
      const total = await db.collection('tickets').where('guildid', '==', guildId).count().get().then((a) => a.data().count).catch(() => 0);
      channelName = `ticket-${String(total + 1).padStart(4, '0')}`;
    }

    // the past ticket count, the member and the new channel do not depend on each other, so they are fetched together
    const [ticketCount, member, modchannel] = await Promise.all([
      db
        .collection('tickets')
        .where('userid', '==', user.id)
        .where('guildid', '==', guildId)
        .count()
        .get()
        .then((agg) => agg.data().count)
        .catch(() => 0),
      knownMember ?? guild.members.fetch(user.id).catch(() => null),
      guild.channels.create({
        name: channelName,
        type: ChannelType.GuildText,
        parent,
        topic: `modmail ticket | user: ${user.tag.toLowerCase()} (${user.id})`,
      }),
    ]);
    const discordJoinedUnix = Math.floor(user.createdTimestamp / 1000);
    const serverJoinedUnix = member ? Math.floor(member.joinedTimestamp / 1000) : null;
    const userRoles = member
      ? member.roles.cache.filter((r) => r.id !== guild.id).map((r) => `<@&${r.id}>`).join(', ') || 'none'
      : 'none';

    activetickets.set(user.id, modchannel.id);

    const creationSentence =
      (topic ? `topic: **${topic.name}**\n\n` : '') +
      `<@${user.id}> joined discord <t:${discordJoinedUnix}:R>, ` +
      `joined the server ${serverJoinedUnix ? `<t:${serverJoinedUnix}:R>` : 'n/a'}, ` +
      `and has **${ticketCount}** past ticket${ticketCount === 1 ? '' : 's'} in this server.\n\n` +
      `roles: ${userRoles.toLowerCase()}`;

    const creationEmbed = new EmbedBuilder()
      .setColor(settings.colors.alert)
      .setAuthor({ name: user.tag.toLowerCase(), iconURL: user.displayAvatarURL() })
      .setDescription(creationSentence)
      .setFooter({ text: `user id: ${user.id}` })
      .setTimestamp();

    const staffPing = (settings.staffroles || []).map((id) => `<@&${id}>`).join(' ');
    // a topic with its own message sends that instead of the server's open message
    const vars = { user, guild, channel: modchannel };
    const openEmbed = buildstandardembed(client.user, fillvars(topic?.message || settings.openmessage, vars), settings.colors.alert);

    // the ticket record, the staff card and the user's confirmation go out together. the card is awaited here
    // so the user's own message, which is relayed next, lands below it.
    await Promise.all([
      db.collection('tickets').doc(modchannel.id).set({
        userid: user.id,
        guildid: guildId,
        createdat: new Date(),
        status: 'open',
        subscribers: [],
        ...(topic ? { topic: topic.name } : {}),
      }),
      modchannel.send({ content: staffPing.length > 0 ? staffPing : undefined, embeds: [creationEmbed] }),
      user
        .send({ embeds: [openEmbed] })
        .then(
          () => isaway(settings) && user.send({ embeds: [buildstandardembed(client.user, fillvars(settings.awaymessage, vars), settings.colors.alert)] })
        )
        .catch(() => null),
    ]);
    updatePublicStats(db);

    return modchannel;
  }

  // anonymous is saved so ?edit can rebuild the user's copy without revealing who sent it
  async function recordMessageMapping(ticketMessageId, dmMessageId, userId, channelId, anonymous = false) {
    await db.collection('messagerecord').doc(ticketMessageId).set({
      dmmessageid: dmMessageId,
      ticketmessageid: ticketMessageId,
      userid: userId,
      channelid: channelId,
      guildid: guildId,
      anonymous,
      timestamp: new Date(),
    });
  }

  // who the user sees on an anonymous reply: the server's name for its staff and the server icon
  function anonsender(settings, guild) {
    const name = settings.anonymousname || defaultsettings.anonymousname;
    return {
      tag: name,
      username: name,
      displayAvatarURL: () => guild?.iconURL({ extension: 'png' }) || client.user.displayAvatarURL(),
    };
  }

  // sends a staff message to the user and mirrors it in the ticket. the mirror always shows the real sender,
  // so staff can see who wrote an anonymous reply. returns the dm, or null when it could not be delivered.
  async function sendstaffmessage(message, targetuser, member, settings, text, attachmentUrl, { anonymous, deleteSource, files = [] }) {
    const roleName = gethighestpermissionrole(member);
    const sender = anonymous ? anonsender(settings, message.guild) : message.author;
    const mirrored = buildstandardembed(message.author, text, settings.colors.mod, anonymous ? 'anonymous' : roleName, attachmentUrl);
    if (settings.typing === 'on') {
      targetuser.createDM().then((dm) => dm.sendTyping()).catch(() => null);
      message.channel.sendTyping().catch(() => null);
    }

    // the dm and its mirror are sent at the same time. a mirror whose dm failed is taken down again, so staff
    // never see a reply the user did not get.
    const [dmSent, ticketMsg] = await Promise.all([
      sendreplytouser(targetuser, sender, text, attachmentUrl, settings.colors.mod, anonymous ? null : roleName, files),
      sendwithfiles(message.channel, { embeds: [mirrored] }, files),
    ]);
    if (!dmSent) {
      await ticketMsg.delete().catch(() => null);
      return null;
    }

    // the source is only deleted now, because its files were copied from it by the two sends above
    await Promise.all([
      deleteSource ? message.delete().catch(() => null) : null,
      recordMessageMapping(ticketMsg.id, dmSent.id, targetuser.id, message.channel.id, anonymous),
      recordstaffreply(message.channel.id, message.author.id),
    ]);
    return dmSent;
  }

  // for the dashboard stats: the first staff reply and how many replies each staff member sent.
  // a failed write only loses a number, so it never stops the reply itself.
  async function recordstaffreply(channelId, staffId) {
    metrics.addmessage();
    try {
      const ref = db.collection('tickets').doc(channelId);
      const patch = { [`staffreplies.${staffId}`]: FieldValue.increment(1), lastreplyat: new Date() };
      if (!answered.has(channelId)) {
        const doc = await ref.get();
        if (!doc.exists) return;
        if (!doc.data().firstresponseat) {
          patch.firstresponseat = new Date();
          patch.firstresponderid = staffId;
        }
        answered.add(channelId);
      }
      await ref.update(patch);
    } catch (err) {
      console.error(`[${guildId}] could not save reply stats:`, err.message);
    }
  }

  async function recordusermessage(channelId) {
    metrics.addmessage();
    await db
      .collection('tickets')
      .doc(channelId)
      .update({ usermessages: FieldValue.increment(1), lastusermessageat: new Date() })
      .catch((err) => console.error(`[${guildId}] could not save message stats:`, err.message));
  }

  // sent after a ticket closes. the buttons carry the ticket id, so a rating can only land on that ticket.
  async function askforrating(ticketId, targetUser, settings) {
    if (settings.ratings !== 'on') return;
    const row = new ActionRowBuilder().addComponents(
      [1, 2, 3, 4, 5].map((n) =>
        new ButtonBuilder().setCustomId(`rate:${ticketId}:${n}`).setLabel(`${n} ★`).setStyle(ButtonStyle.Secondary)
      )
    );
    const embed = buildstandardembed(client.user, settings.ratingmessage || defaultsettings.ratingmessage, settings.colors.alert);
    await targetUser.send({ embeds: [embed], components: [row] }).catch(() => null);
  }

  async function onrating(interaction) {
    const settings = await getsettings();
    const [, ticketId, raw] = interaction.customId.split(':');
    const score = Number(raw);
    const finish = (text) =>
      interaction.update({ embeds: [buildstandardembed(client.user, text, settings.colors.alert)], components: [] });

    if (!/^\d{17,20}$/.test(ticketId || '') || !Number.isInteger(score) || score < 1 || score > 5) {
      return interaction.reply({ content: 'that rating is not valid.', flags: MessageFlags.Ephemeral });
    }
    const ref = db.collection('tickets').doc(ticketId);
    const doc = await ref.get();
    const ticket = doc.exists ? doc.data() : null;
    if (!ticket || ticket.guildid !== guildId || ticket.userid !== interaction.user.id || ticket.status !== 'closed') {
      return interaction.reply({ content: 'this rating is no longer available.', flags: MessageFlags.Ephemeral });
    }
    if (ticket.rating) return finish(`you already rated this ticket **${ticket.rating}/5**. thank you!`);

    const closedAt = ticket.closedat?.toDate?.() ?? (ticket.closedat ? new Date(ticket.closedat) : null);
    if (closedAt && Date.now() - closedAt.getTime() > 7 * 86400 * 1000) return finish('this rating has expired.');

    await ref.update({ rating: score, ratedat: new Date() });
    const comment = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId(`ratecomment:${ticketId}`).setLabel('add a comment').setStyle(ButtonStyle.Secondary)
    );
    return interaction.update({
      embeds: [buildstandardembed(client.user, `thank you! you rated this ticket **${score}/5**.`, settings.colors.alert)],
      components: [comment],
    });
  }

  // the optional comment after a rating: the button opens a text box, and sending the box saves it once
  async function onratecomment(interaction) {
    const settings = await getsettings();
    const ticketId = interaction.customId.split(':')[1];
    const ref = /^\d{17,20}$/.test(ticketId || '') ? db.collection('tickets').doc(ticketId) : null;
    const ticket = ref ? (await ref.get()).data() : null;
    const done = (text) => {
      const payload = { embeds: [buildstandardembed(client.user, text, settings.colors.alert)], components: [] };
      return (interaction.isFromMessage?.() || interaction.isButton() ? interaction.update(payload) : interaction.reply(payload)).catch(() => null);
    };
    if (!ticket || ticket.guildid !== guildId || ticket.userid !== interaction.user.id || !ticket.rating) {
      return interaction.reply({ content: 'this comment box is no longer available.', flags: MessageFlags.Ephemeral }).catch(() => null);
    }
    if (ticket.ratingcomment) return done(`thank you! you rated this ticket **${ticket.rating}/5** and left a comment.`);

    if (interaction.isButton()) {
      const box = new TextInputBuilder()
        .setCustomId('comment')
        .setLabel('anything you want to tell us?')
        .setStyle(TextInputStyle.Paragraph)
        .setMaxLength(500)
        .setRequired(true);
      const modal = new ModalBuilder().setCustomId(`ratecomment:${ticketId}`).setTitle('your feedback').addComponents(new ActionRowBuilder().addComponents(box));
      return interaction.showModal(modal).catch(() => null);
    }

    const text = interaction.fields.getTextInputValue('comment').trim().slice(0, 500);
    if (!text) return done(`thank you! you rated this ticket **${ticket.rating}/5**.`);
    await ref.update({ ratingcomment: text, commentedat: new Date() });
    return done(`thank you! you rated this ticket **${ticket.rating}/5** and left a comment.`);
  }

  async function sendreplytouser(targetuser, moderator, text, attachmentUrl, colorHex, footerText, files = []) {
    const embed = buildstandardembed(moderator, text, colorHex, footerText, attachmentUrl);
    return await sendwithfiles(targetuser, { embeds: [embed] }, files).catch(() => null);
  }

  async function handleimagelogging(message, settings) {
    if (!settings.imagelogchannelid) return;
    if (String(message.channel.id) === String(settings.imagelogchannelid)) return;

    let imageUrl = null;
    const att = message.attachments.find((a) => {
      return a.contentType?.startsWith('image/') || /\.(png|jpe?g|gif|webp)$/i.test(a.name || a.url);
    });

    if (att) {
      imageUrl = att.url;
    } else if (message.content) {
      const matches = message.content.match(/(https?:\/\/[^\s]+)/gi);
      if (matches) {
        const found = matches.find(
          (url) => /\.(png|jpe?g|gif|webp)(\?.*)?$/i.test(url) || /(tenor\.com|giphy\.com|imgur\.com)/i.test(url)
        );
        if (found) imageUrl = found;
      }
    }
    if (!imageUrl) return;

    const logChannel = await message.guild.channels.fetch(settings.imagelogchannelid).catch(() => null);
    if (!logChannel) return;

    const logEmbed = new EmbedBuilder()
      .setColor(settings.colors?.alert || 0xbac0e6)
      .setAuthor({
        name: (message.author.tag || message.author.username).toLowerCase(),
        iconURL: message.author.displayAvatarURL(),
      })
      .setDescription(`[jump to message](${message.url})`)
      .setImage(imageUrl)
      .setFooter({ text: `author id: ${message.author.id}` })
      .setTimestamp();

    await logChannel.send({ embeds: [logEmbed] }).catch(() => null);
  }

  // seconds left before this user may send another dm, or 0 (which also starts their next cooldown)
  function cooldownleft(userId, settings) {
    const cooldown = Number(settings.messagecooldown) || 0;
    if (!cooldown) return 0;
    const now = Date.now();
    const entry = lastdm.get(userId);
    if (entry && now - entry.at < cooldown * 1000) return Math.ceil((cooldown * 1000 - (now - entry.at)) / 1000);
    if (lastdm.size > 5000) lastdm.clear();
    lastdm.set(userId, { at: now, warned: false });
    return 0;
  }

  // why this member may not open a new ticket, or null when they may
  function ticketgate(user, member, settings) {
    const accountAge = Number(settings.minaccountage) || 0;
    if (accountAge && Date.now() - user.createdTimestamp < accountAge * 1000) {
      return `your discord account must be at least **${formatduration(accountAge)}** old to open a ticket.`;
    }
    const serverTime = Number(settings.minservertime) || 0;
    if (serverTime && member.joinedTimestamp && Date.now() - member.joinedTimestamp < serverTime * 1000) {
      return `you must be in the server for at least **${formatduration(serverTime)}** before opening a ticket.`;
    }
    const roles = settings.requiredroles || [];
    if (roles.length && !roles.some((id) => member.roles.cache.has(id))) {
      return 'you do not have a role that is allowed to open tickets.';
    }
    return null;
  }

  // holds the user's messages and asks "open a ticket?". the buttons are handled by onticketconfirm
  // keeps a message until the user answers the open ticket question or picks a topic. true when they still need asking
  function holdpending(message) {
    const now = Date.now();
    let pending = pendingtickets.get(message.author.id);
    if (!pending || now - pending.at > PENDING_MS) pending = { messages: [], at: now, prompted: false };
    if (pending.messages.length < 10) pending.messages.push(message);
    if (pendingtickets.size > 5000) pendingtickets.clear();
    pendingtickets.set(message.author.id, pending);
    if (pending.prompted) return false;
    pending.prompted = true;
    return true;
  }

  async function askticketconfirm(message, settings) {
    if (!holdpending(message)) return;
    const row = new ActionRowBuilder().addComponents(
      new ButtonBuilder().setCustomId('openticket:yes').setLabel('open ticket').setStyle(ButtonStyle.Success),
      new ButtonBuilder().setCustomId('openticket:no').setLabel('cancel').setStyle(ButtonStyle.Secondary)
    );
    const text = fillvars(settings.confirmmessage || defaultsettings.confirmmessage, { user: message.author, guild: client.guilds.cache.get(guildId) });
    await message.channel.send({ embeds: [buildstandardembed(client.user, text, settings.colors.alert)], components: [row] }).catch(() => null);
  }

  const topicsenabled = (settings) => settings.topics === 'on' && Array.isArray(settings.topiclist) && settings.topiclist.length > 0;

  // the topics menu. picking one opens the ticket, so it also stands in for the open ticket question
  async function asktopic(message, settings) {
    if (!holdpending(message)) return;
    const menu = new StringSelectMenuBuilder()
      .setCustomId('tickettopic')
      .setPlaceholder('choose a topic')
      .addOptions(settings.topiclist.slice(0, 25).map((t) => ({ label: t.name.slice(0, 100), value: t.id, ...(t.description ? { description: t.description.slice(0, 100) } : {}), ...(t.emoji ? { emoji: t.emoji } : {}) })));
    const text = fillvars(settings.topicprompt || defaultsettings.topicprompt, { user: message.author, guild: client.guilds.cache.get(guildId) });
    const sent = await message.channel
      .send({ embeds: [buildstandardembed(client.user, text, settings.colors.alert).setAuthor(null).setFooter({ text: client.user.username.toLowerCase(), iconURL: client.user.displayAvatarURL() })], components: [new ActionRowBuilder().addComponents(menu)] })
      .catch(() => null);
    // a topic discord will not accept (a bad emoji, say) must not stop the ticket, so it opens without a topic
    if (!sent) {
      const pending = pendingtickets.get(message.author.id);
      pendingtickets.delete(message.author.id);
      for (const msg of pending?.messages ?? [message]) await handleDM(msg, { confirmed: true });
    }
  }

  async function onticketopic(interaction) {
    const settings = await getsettings();
    const pending = pendingtickets.get(interaction.user.id);
    const topic = (settings.topiclist || []).find((t) => t.id === interaction.values?.[0]);
    const answer = (text) =>
      interaction.update({ embeds: [buildstandardembed(client.user, text, settings.colors.alert)], components: [] }).catch(() => null);

    if (!pending || Date.now() - pending.at > PENDING_MS) {
      pendingtickets.delete(interaction.user.id);
      return answer('this request expired. send your message again to open a ticket.');
    }
    if (!topic) return answer('that topic is no longer available. send your message again to choose another.');
    pendingtickets.delete(interaction.user.id);
    await answer(`opening a **${topic.name}** ticket...`);
    for (const msg of pending.messages) await handleDM(msg, { confirmed: true, topic });
  }

  async function onticketconfirm(interaction) {
    const settings = await getsettings();
    const pending = pendingtickets.get(interaction.user.id);
    pendingtickets.delete(interaction.user.id);
    const answer = (text) =>
      interaction.update({ embeds: [buildstandardembed(client.user, text, settings.colors.alert)], components: [] }).catch(() => null);

    if (interaction.customId !== 'openticket:yes') return answer('no ticket was opened. send a message any time to try again.');
    if (!pending || Date.now() - pending.at > PENDING_MS) return answer('this request expired. send your message again to open a ticket.');

    await answer('opening your ticket...');
    for (const msg of pending.messages) await handleDM(msg, { confirmed: true });
  }

  async function handleDM(message, { confirmed = false, topic = null } = {}) {
    const settings = await getsettings();
    const vars = { user: message.author, guild: client.guilds.cache.get(guildId) };

    const block = await isblocked(message.author.id);
    if (block) {
      const until = blockends(block);
      const text =
        fillvars(settings.blockmessage, vars) +
        (block.reason ? `\n**reason:** ${block.reason}` : '') +
        (until ? `\n**ends:** <t:${Math.floor(until / 1000)}:R>` : '');
      return message.channel.send({ embeds: [buildstandardembed(client.user, text, settings.colors.alert)] });
    }

    // messages already accepted before the "open ticket?" question are not held back again
    if (!confirmed) {
      const wait = cooldownleft(message.author.id, settings);
      if (wait > 0) {
        if (settings.notsentemoji) await message.react(settings.notsentemoji).catch(() => null);
        const entry = lastdm.get(message.author.id);
        if (entry && !entry.warned) {
          entry.warned = true;
          const slow = buildstandardembed(client.user, `slow down. you can send another message in **${wait}s**.`, settings.colors.alert);
          await message.channel.send({ embeds: [slow] }).catch(() => null);
        }
        return;
      }
    }

    const guild = client.guilds.cache.get(guildId) || (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) return message.channel.send('modmail is currently unavailable.');

    const opened = await withticketlock(message.author.id, async () => {
      // the member is only needed for a new ticket, so it is fetched beside the lookup when no ticket is known
      const memberFetch = activetickets.has(message.author.id) ? null : guild.members.fetch(message.author.id).catch(() => null);
      const existing = await findOpenTicketChannel(guild, message.author.id);
      if (existing) return { channel: existing };
      const member = await (memberFetch ?? guild.members.fetch(message.author.id).catch(() => null));
      if (!member) return { notMember: true };
      const refused = ticketgate(message.author, member, settings);
      if (refused) return { refused };
      if (settings.paused === 'on') return { refused: fillvars(settings.pausemessage, vars) };
      const max = Number(settings.maxtickets) || 0;
      if (max) {
        const open = await db.collection('tickets').where('guildid', '==', guildId).where('status', '==', 'open').count().get().catch(() => null);
        if (open && open.data().count >= max) return { refused: 'too many tickets are open right now. please try again later.' };
      }
      if (!confirmed && topicsenabled(settings)) return { topic: true };
      if (settings.confirmticket === 'on' && !confirmed) return { confirm: true };
      return { channel: await createTicketForUser(guild, message.author, settings, member, topic), fresh: true };
    });
    if (opened.notMember) return message.channel.send('you must be a member of the server to open a ticket.');
    if (opened.refused) {
      if (settings.notsentemoji) await message.react(settings.notsentemoji).catch(() => null);
      return message.channel.send({ embeds: [buildstandardembed(client.user, opened.refused, settings.colors.alert)] });
    }
    if (opened.topic) return asktopic(message, settings);
    if (opened.confirm) return askticketconfirm(message, settings);
    const modchannel = opened.channel;
    if (modchannel && settings.typing === 'on') modchannel.sendTyping().catch(() => null);

    if (!modchannel) {
      if (settings.notsentemoji) await message.react(settings.notsentemoji).catch(() => null);
      return message.channel.send('modmail is currently unavailable or misconfigured for that server.');
    }

    if (cancelscheduledclose(modchannel)) {
      await modchannel.send({
        embeds: [buildconfigembed('scheduled close', settings.closeschedulingmessage, settings.colors.alert)],
      });
    }

    // start the subscriber lookup now so it runs while the message content is read. a failed read just means no pings,
    // and a ticket created a moment ago cannot have any yet.
    const ticketDocRead = opened.fresh ? null : db.collection('tickets').doc(modchannel.id).get().catch(() => null);
    const { content: finalContent, imageUrl: finalImageUrl, files: finalFiles } = await extractmessagecontent(message);

    if (!finalContent && !finalImageUrl && finalFiles.length === 0) {
      if (settings.notsentemoji) await message.react(settings.notsentemoji).catch(() => null);
      const warn = buildstandardembed(
        client.user,
        'your message could not be delivered because it contained no readable text or media.',
        settings.colors.alert
      );
      return message.channel.send({ embeds: [warn] });
    }

    const userEmbed = buildstandardembed(
      message.author,
      finalContent,
      settings.colors.user,
      `message id: ${message.id}`,
      finalImageUrl
    );

    try {
      const ticketDoc = await ticketDocRead;
      const subscribers = ticketDoc?.exists ? ticketDoc.data().subscribers || [] : [];
      const pingContent = subscribers.map((id) => `<@${id}>`).join(' ');

      const ticketMsg = await sendwithfiles(
        modchannel,
        { content: pingContent.length > 0 ? pingContent : undefined, embeds: [userEmbed] },
        finalFiles
      );

      // the message is delivered at this point, so these run together and a failed save is logged, not shown to the user
      await Promise.all([
        recordMessageMapping(ticketMsg.id, message.id, message.author.id, modchannel.id).catch((err) =>
          console.error(`[${guildId}] could not save message mapping:`, err.message)
        ),
        recordusermessage(modchannel.id),
        settings.confirmemoji ? message.react(settings.confirmemoji).catch(() => null) : null,
      ]);
    } catch {
      if (settings.notsentemoji) await message.react(settings.notsentemoji).catch(() => null);
      const fail = buildstandardembed(
        client.user,
        'warning: your message could not be sent to the moderation team.',
        settings.colors.alert
      );
      await message.channel.send({ embeds: [fail] });
    }
  }

  async function handleAdminCommand(message, command, args, settings) {
    const p = settings.prefix;
    const usage = (title, text) => info(message, settings, title, text);

    if (command === 'status') {
      const parsed = validatestatusinput(args[0], args.slice(1).join(' '));
      if (parsed.error) {
        await usage('status error', `${parsed.error}\nusage: \`${p}status <${STATUS_CHOICES.join('|')}> <custom status text>\``);
        return true;
      }
      await setbotstatus(parsed.status, parsed.text);
      await usage('status updated', `status set to **${parsed.status}** with custom status "${parsed.text}"`);
      return true;
    }

    if (command === 'config') {
      const sub = args[0]?.toLowerCase();

      if (sub === 'response') {
        const targetType = args[1]?.toLowerCase();
        const newMsg = args.slice(2).join(' ');
        const validTypes = {
          open: 'openmessage',
          close: 'closemessage',
          block: 'blockmessage',
          sub: 'subscribemessage',
          unsub: 'unsubscribemessage',
          scheduled: 'scheduledclosemessage',
          scheduling: 'closeschedulingmessage',
          rating: 'ratingmessage',
          confirm: 'confirmmessage',
          pause: 'pausemessage',
          away: 'awaymessage',
          reminder: 'remindermessage',
          topic: 'topicprompt',
        };
        if (!validTypes[targetType] || !newMsg) {
          await usage('config error', `usage: \`${p}config response <${Object.keys(validTypes).join('|')}> <new message>\``);
          return true;
        }
        await savesettings({ [validTypes[targetType]]: newMsg });
        await usage('configuration updated', `response for **${targetType}** updated to: "${newMsg.toLowerCase()}"`);
        return true;
      }

      if (sub === 'staff') {
        const roleInput = args[1];
        if (!roleInput) {
          await usage('config error', `usage: \`${p}config staff <&role|role_id>\``);
          return true;
        }
        const roleId = roleInput.replace(/[<@&>]/g, '');
        const staffRoles = [...(settings.staffroles || [])];
        const index = staffRoles.indexOf(roleId);
        let actionText;
        if (index > -1) {
          staffRoles.splice(index, 1);
          actionText = `removed <@&${roleId}> from staff opening pings.`;
        } else {
          staffRoles.push(roleId);
          actionText = `added <@&${roleId}> to staff opening pings.`;
        }
        await savesettings({ staffroles: staffRoles });
        await usage('configuration updated', actionText);
        return true;
      }

      if (sub === 'modrole') {
        const roleInput = args[1];
        if (!roleInput) {
          await usage('config error', `usage: \`${p}config modrole <&role|role_id|none>\``);
          return true;
        }
        if (roleInput.toLowerCase() === 'none') {
          await savesettings({ modroleid: '' });
          await usage('configuration updated', 'modmail role cleared. anyone with **manage messages** can use ticket commands.');
          return true;
        }
        const roleId = roleInput.replace(/[<@&>]/g, '');
        await savesettings({ modroleid: roleId });
        await usage('configuration updated', `members with <@&${roleId}> can now use ticket commands.`);
        return true;
      }

      if (sub === 'color') {
        const targetType = args[1]?.toLowerCase();
        const rawColor = args[2];
        if (!['mod', 'user', 'alert'].includes(targetType) || !rawColor) {
          await usage('config error', `usage: \`${p}config color <mod|user|alert> <hex_or_number>\``);
          return true;
        }
        const parsed = parsecolor(rawColor);
        if (parsed === null) {
          await usage('config error', 'invalid hex or integer color code.');
          return true;
        }
        await savesettings({ colors: { ...settings.colors, [targetType]: parsed } });
        await message.reply({
          embeds: [buildconfigembed('configuration updated', `color for **${targetType}** updated to \`#${parsed.toString(16).padStart(6, '0')}\``, parsed)],
        });
        return true;
      }

      if (sub === 'confirmemoji' || sub === 'notsentemoji') {
        const newEmoji = args[1];
        if (!newEmoji) {
          await usage('config error', `usage: \`${p}config ${sub} <emoji>\``);
          return true;
        }
        await savesettings({ [sub]: newEmoji });
        await usage('configuration updated', `${sub} updated to **${newEmoji}**`);
        return true;
      }

      // ticket ratings are off until a server turns them on
      if (sub === 'ratings') {
        const choice = { on: 'on', enable: 'on', off: 'off', disable: 'off' }[args[1]?.toLowerCase()];
        if (!choice) {
          await usage('config error', `ratings are **${settings.ratings === 'on' ? 'on' : 'off'}**.\nusage: \`${p}config ratings <on|off>\``);
          return true;
        }
        await savesettings({ ratings: choice });
        await usage('configuration updated', choice === 'on' ? 'ratings **on**. users rate tickets after they close.' : 'ratings **off**.');
        return true;
      }

      // durations: cooldown between dms, minimum account age, minimum time in the server, auto close
      const durationKeys = { cooldown: 'messagecooldown', accountage: 'minaccountage', servertime: 'minservertime', autoclose: 'autoclose', reminder: 'reminder' };
      if (durationKeys[sub]) {
        const key = durationKeys[sub];
        const [min, max] = DURATION_LIMITS[key];
        const current = Number(settings[key]) || 0;
        const describe = (s) => (s ? `**${formatduration(s)}**` : '**off**');
        if (!args[1]) {
          await usage('config error', `${sub} is ${describe(current)}.\nusage: \`${p}config ${sub} <time|off>\` (for example 30s, 10m, 12h, 7d)`);
          return true;
        }
        const seconds = parseduration(args.slice(1).join(''));
        if (seconds === null) {
          await usage('config error', `that is not a time. use something like 30s, 10m, 12h or 7d, or \`off\`.`);
          return true;
        }
        if (seconds !== 0 && (seconds < min || seconds > max)) {
          await usage('config error', `${sub} must be between **${formatduration(min)}** and **${formatduration(max)}**, or \`off\`.`);
          return true;
        }
        await savesettings({ [key]: seconds });
        const what = {
          cooldown: 'users must wait %s between messages.',
          accountage: 'accounts younger than %s cannot open tickets.',
          servertime: 'members must be in the server for %s before opening a ticket.',
          autoclose: 'tickets close after %s with no user message or staff reply.',
          reminder: 'staff are pinged when a user waits %s for a reply.',
        }[sub];
        await usage('configuration updated', seconds ? what.replace('%s', `**${formatduration(seconds)}**`) : `${sub} **off**.`);
        return true;
      }

      if (sub === 'requiredrole') {
        const input = args[1];
        const roles = [...(settings.requiredroles || [])];
        if (!input) {
          const list = roles.length ? roles.map((id) => `<@&${id}>`).join(', ') : 'none, anyone can open a ticket';
          await usage('config error', `required roles: ${list}.\nusage: \`${p}config requiredrole <&role|role_id|clear>\` (adds it, or removes it if it is already there)`);
          return true;
        }
        if (input.toLowerCase() === 'clear') {
          await savesettings({ requiredroles: [] });
          await usage('configuration updated', 'required roles cleared. anyone in the server can open a ticket.');
          return true;
        }
        const roleId = input.replace(/[<@&>]/g, '');
        const role = /^\d{17,20}$/.test(roleId) ? await message.guild.roles.fetch(roleId).catch(() => null) : null;
        if (!role) {
          await usage('config error', 'that role was not found in this server.');
          return true;
        }
        const index = roles.indexOf(roleId);
        if (index > -1) roles.splice(index, 1);
        else if (roles.length >= 25) {
          await usage('config error', 'you can have up to 25 required roles.');
          return true;
        } else roles.push(roleId);
        await savesettings({ requiredroles: roles });
        await usage(
          'configuration updated',
          index > -1
            ? `removed <@&${roleId}>. ${roles.length ? 'users need one of the remaining required roles.' : 'anyone in the server can open a ticket.'}`
            : `added <@&${roleId}>. users need one of the required roles to open a ticket.`
        );
        return true;
      }

      if (sub === 'joinping') {
        const input = args[1];
        const channels = [...(settings.joinping || [])];
        if (!input) {
          const list = channels.length ? channels.map((id) => `<#${id}>`).join(', ') : 'none';
          await usage('config error', `join ping channels: ${list}.\nusage: \`${p}config joinping <#channel|channel_id|clear>\` (adds it, or removes it if it is already there)`);
          return true;
        }
        if (input.toLowerCase() === 'clear') {
          await savesettings({ joinping: [] });
          await usage('configuration updated', 'join pings turned off.');
          return true;
        }
        const channelId = input.replace(/[<#>]/g, '');
        const channel = /^\d{17,20}$/.test(channelId) ? await message.guild.channels.fetch(channelId).catch(() => null) : null;
        if (!channel?.isTextBased?.()) {
          await usage('config error', 'that text channel was not found in this server.');
          return true;
        }
        const index = channels.indexOf(channelId);
        if (index > -1) channels.splice(index, 1);
        else if (channels.length >= 10) {
          await usage('config error', 'you can have up to 10 join ping channels.');
          return true;
        } else channels.push(channelId);
        await savesettings({ joinping: channels });
        await usage('configuration updated', index > -1 ? `new members are no longer pinged in <#${channelId}>.` : `new members are pinged in <#${channelId}>, then the ping is deleted.`);
        return true;
      }

      if (sub === 'confirm') {
        const choice = { on: 'on', enable: 'on', off: 'off', disable: 'off' }[args[1]?.toLowerCase()];
        if (!choice) {
          await usage('config error', `confirm is **${settings.confirmticket === 'on' ? 'on' : 'off'}**.\nusage: \`${p}config confirm <on|off>\``);
          return true;
        }
        await savesettings({ confirmticket: choice });
        await usage(
          'configuration updated',
          choice === 'on'
            ? `users are asked to confirm before a ticket opens. change the question with \`${p}config response confirm <message>\`.`
            : 'tickets open as soon as a user sends a message.'
        );
        return true;
      }

      // on/off switches: leave alerts are on until turned off, auto-anonymous replies are off until turned on
      const switches = { leavealert: 'leavealert', anonymous: 'anonymous', typing: 'typing', pause: 'paused', topics: 'topics' };
      if (switches[sub]) {
        const key = switches[sub];
        const choice = { on: 'on', enable: 'on', off: 'off', disable: 'off' }[args[1]?.toLowerCase()];
        const current = settings[key] === 'on' ? 'on' : 'off';
        if (!choice) {
          await usage('config error', `${sub} is **${current}**.\nusage: \`${p}config ${sub} <on|off>\``);
          return true;
        }
        await savesettings({ [key]: choice });
        const text = {
          leavealert: choice === 'on' ? 'leave alerts **on**. tickets show a message when their user leaves the server.' : 'leave alerts **off**.',
          anonymous:
            choice === 'on'
              ? `auto-anonymous **on**. \`${p}r\` and saved messages are sent as **${settings.anonymousname || defaultsettings.anonymousname}**.`
              : `auto-anonymous **off**. use \`${p}ar\` or \`${p}as <message>\` to send anonymously.`,
          typing: `typing indicator **${choice}**.`,
          pause:
            choice === 'on'
              ? `new tickets **paused**. open tickets keep working. change the reply with \`${p}config response pause <message>\`.`
              : 'new tickets **unpaused**.',
          topics:
            choice === 'on'
              ? `topics menu **on**${topicsenabled({ ...settings, topics: 'on' }) ? '' : '. add topics on the dashboard so the menu has something to show'}.`
              : 'topics menu **off**.',
        }[sub];
        await usage('configuration updated', text);
        return true;
      }

      if (sub === 'away') {
        const input = (args[1] || '').toLowerCase();
        const valid = /^([01]\d|2[0-3]):[0-5]\d-([01]\d|2[0-3]):[0-5]\d$/.test(input) && input.slice(0, 5) !== input.slice(6);
        if (input !== 'off' && !valid) {
          await usage(
            'config error',
            `away hours are **${settings.awayhours || 'off'}** (${settings.timezone || 'UTC'}).\nusage: \`${p}config away <22:00-08:00|off>\``
          );
          return true;
        }
        await savesettings({ awayhours: input === 'off' ? '' : input });
        await usage(
          'configuration updated',
          input === 'off' ? 'away hours **off**.' : `away hours set to **${input}** (${settings.timezone || 'UTC'}). new tickets in that time get the away message.`
        );
        return true;
      }

      if (sub === 'timezone') {
        const zone = args[1] || '';
        let ok = Boolean(zone);
        try {
          new Intl.DateTimeFormat('en-GB', { timeZone: zone });
        } catch {
          ok = false;
        }
        if (!ok) {
          await usage('config error', `the time zone is **${settings.timezone || 'UTC'}**.\nusage: \`${p}config timezone <Europe/London>\``);
          return true;
        }
        await savesettings({ timezone: zone });
        await usage('configuration updated', `time zone set to **${zone}**.`);
        return true;
      }

      if (sub === 'channelname') {
        const choice = (args[1] || '').toLowerCase();
        if (!['username', 'userid', 'number'].includes(choice)) {
          await usage('config error', `ticket channels are named by **${settings.channelname || 'username'}**.\nusage: \`${p}config channelname <username|userid|number>\``);
          return true;
        }
        await savesettings({ channelname: choice });
        await usage('configuration updated', `new ticket channels are named by **${choice}**.`);
        return true;
      }

      if (sub === 'maxtickets') {
        const input = (args[1] || '').toLowerCase();
        const n = input === 'off' ? 0 : /^\d+$/.test(input) ? Number(input) : NaN;
        if (!Number.isInteger(n) || n < 0 || n > 500) {
          await usage('config error', `the ticket limit is **${Number(settings.maxtickets) || 'off'}**.\nusage: \`${p}config maxtickets <1-500|off>\``);
          return true;
        }
        await savesettings({ maxtickets: n });
        await usage('configuration updated', n ? `up to **${n}** tickets can be open at once.` : 'ticket limit **off**.');
        return true;
      }

      if (sub === 'anonname') {
        const name = args.slice(1).join(' ').trim();
        if (!name) {
          await usage('config error', `anonymous replies are sent as **${settings.anonymousname || defaultsettings.anonymousname}**.\nusage: \`${p}config anonname <name>\``);
          return true;
        }
        if (name.length > 80) {
          await usage('config error', 'the anonymous name can be up to 80 characters.');
          return true;
        }
        await savesettings({ anonymousname: name });
        await usage('configuration updated', `anonymous replies are now sent as **${name.toLowerCase()}**.`);
        return true;
      }

      if (sub === 'presence') {
        const text = args.slice(1).join(' ').trim();
        if (!text) {
          await usage('config error', `usage: \`${p}config presence <text>\``);
          return true;
        }
        if (text.length > MAX_STATUS_LENGTH) {
          await usage('config error', `custom status text must be ${MAX_STATUS_LENGTH} characters or less.`);
          return true;
        }
        await setbotstatus(settings.status, text);
        await usage('configuration updated', `presence updated to **${text.toLowerCase()}**`);
        return true;
      }

      if (sub === 'imagelog' || sub === 'modmaillog') {
        const channelInput = args[1];
        if (!channelInput) {
          await usage('config error', `usage: \`${p}config ${sub} <#channel|channel_id>\``);
          return true;
        }
        const channelId = channelInput.replace(/[<#@&>]/g, '');
        const target = await message.guild.channels.fetch(channelId).catch(() => null);
        if (!target) {
          await usage('config error', 'invalid channel provided.');
          return true;
        }
        const key = sub === 'imagelog' ? 'imagelogchannelid' : 'modmaillogchannelid';
        await savesettings({ [key]: target.id });
        await usage('configuration updated', `${sub === 'imagelog' ? 'image' : 'modmail'} logging channel updated to <#${target.id}>`);
        return true;
      }

      await usage(
        'config command options',
        'available options:\n' +
          `• \`${p}config response <type> <message>\`\n` +
          `• \`${p}config staff <&role|role_id>\`\n` +
          `• \`${p}config modrole <&role|role_id|none>\`\n` +
          `• \`${p}config color <mod|user|alert> <hex>\`\n` +
          `• \`${p}config confirmemoji <emoji>\`\n` +
          `• \`${p}config notsentemoji <emoji>\`\n` +
          `• \`${p}config presence <text>\`\n` +
          `• \`${p}config ratings <on|off>\`\n` +
          `• \`${p}config leavealert <on|off>\`\n` +
          `• \`${p}config typing <on|off>\` (typing indicator)\n` +
          `• \`${p}config topics <on|off>\` (topics menu. topics are added on the dashboard)\n` +
          `• \`${p}config pause <on|off>\` (stop new tickets)\n` +
          `• \`${p}config away <22:00-08:00|off>\` (away hours)\n` +
          `• \`${p}config timezone <Europe/London>\`\n` +
          `• \`${p}config reminder <time|off>\` (ping staff when a user waits)\n` +
          `• \`${p}config channelname <username|userid|number>\`\n` +
          `• \`${p}config maxtickets <1-500|off>\`\n` +
          `• \`${p}config anonymous <on|off>\` (auto-anonymous replies)\n` +
          `• \`${p}config anonname <name>\`\n` +
          `• \`${p}config cooldown <time|off>\` (time between a user's messages)\n` +
          `• \`${p}config accountage <time|off>\` (minimum account age to open a ticket)\n` +
          `• \`${p}config servertime <time|off>\` (minimum time in the server to open a ticket)\n` +
          `• \`${p}config requiredrole <&role|role_id|clear>\`\n` +
          `• \`${p}config joinping <#channel|channel_id|clear>\` (ping new members, then delete it)\n` +
          `• \`${p}config confirm <on|off>\` (ask before a ticket opens)\n` +
          `• \`${p}config autoclose <time|off>\`\n` +
          `• \`${p}config imagelog <#channel>\`\n` +
          `• \`${p}config modmaillog <#channel>\`\n` +
          `• \`${p}status <online|idle|dnd> <text>\` (or \`/status\`)`
      );
      return true;
    }

    if (command === 'title') {
      const titleName = args[0]?.toLowerCase();
      const target = args.slice(1).join(' ');
      if (!titleName || !target) {
        await usage('title error', `usage: \`${p}title <shortcut_name> <command_or_message_name>\``);
        return true;
      }
      await db.collection('titles').doc(`${guildId}_${titleName}`).set({
        guildid: guildId,
        target,
        createdby: message.author.id,
        updatedat: new Date(),
      });
      titlesCache?.set(titleName, target);
      await usage('title created', `shortcut **${titleName}** created for **${target}**`);
      return true;
    }

    if (command === 'log' || command === 'logs') {
      const targetUserId = args[0]?.replace(/[<@!>]/g, '');
      if (!targetUserId) {
        await usage('log error', `usage: \`${p}log <user_id>\``);
        return true;
      }
      const targetUser = await client.users.fetch(targetUserId).catch(() => null);
      const displayName = targetUser ? (targetUser.tag || targetUser.username).toLowerCase() : targetUserId;

      const snap = await db
        .collection('tickets')
        .where('userid', '==', targetUserId)
        .where('guildid', '==', guildId)
        .get();

      // logs moved here by a license transfer belong to another server
      const ownLogs = snap.docs.filter((doc) => !doc.data().transferredfrom);
      if (ownLogs.length === 0) {
        await usage('modmail logs', `no past ticket logs found for user **${displayName}**.`);
        return true;
      }

      const allLogs = ownLogs.map((doc) => {
        const data = doc.data();
        const dateObj = data.createdat?.toDate ? data.createdat.toDate() : new Date();
        const idDisplay = data.transcripturl ? `[${doc.id}](${data.transcripturl})` : `${doc.id}`;
        return `• **ticket id:** ${idDisplay} | **status:** ${data.status} | **created:** ${dateObj.toUTCString()}`;
      });

      const pageSize = 5;
      const totalPages = Math.ceil(allLogs.length / pageSize);
      let currentPage = 0;

      const getPagePayload = (page, disableAll = false) => {
        const start = page * pageSize;
        const pageLogs = allLogs.slice(start, start + pageSize).join('\n');
        const embed = buildconfigembed(
          `modmail logs for ${displayName}`,
          `${pageLogs}\n\n*page ${page + 1} of ${totalPages}*`,
          settings.colors.alert
        );
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('prev_page').setLabel('←').setStyle(ButtonStyle.Primary).setDisabled(disableAll || page === 0),
          new ButtonBuilder().setCustomId('next_page').setLabel('→').setStyle(ButtonStyle.Primary).setDisabled(disableAll || page === totalPages - 1)
        );
        return { embeds: [embed], components: totalPages > 1 ? [row] : [] };
      };

      const response = await message.reply(getPagePayload(currentPage)).catch(() => null);
      if (!response || totalPages <= 1) return true;

      const collector = response.createMessageComponentCollector({ componentType: ComponentType.Button, time: 120000 });
      collector.on('collect', async (i) => {
        if (i.user.id !== message.author.id) {
          return i.reply({ content: 'you cannot use these controls.', flags: MessageFlags.Ephemeral }).catch(() => null);
        }
        if (i.customId === 'prev_page' && currentPage > 0) currentPage--;
        else if (i.customId === 'next_page' && currentPage < totalPages - 1) currentPage++;
        await i.update(getPagePayload(currentPage)).catch(() => null);
      });
      collector.on('end', async () => {
        await response.edit(getPagePayload(currentPage, true)).catch(() => null);
      });
      return true;
    }

    if (command === 'setcategory') {
      const id = args[0];
      if (!id) {
        await usage('configuration error', `usage: \`${p}setcategory <category_id>\``);
        return true;
      }
      await savesettings({ modcategoryid: id });
      await usage('configuration updated', `modmail category updated to **${id}**`);
      return true;
    }

    if (command === 'setprefix') {
      const newprefix = args[0];
      if (!newprefix) {
        await usage('configuration error', `usage: \`${p}setprefix <new_prefix>\``);
        return true;
      }
      await savesettings({ prefix: newprefix });
      await usage('configuration updated', `prefix updated to **${newprefix}**`);
      return true;
    }

    if (command === 'contact') {
      const targetUserId = args[0]?.replace(/[<@!>]/g, '');
      if (!targetUserId) {
        await usage('contact error', `usage: \`${p}contact <user_id>\``);
        return true;
      }
      const targetUser = await client.users.fetch(targetUserId).catch(() => null);
      if (!targetUser) {
        await usage('contact error', 'user not found.');
        return true;
      }
      const opened = await withticketlock(targetUser.id, async () => {
        if (await findOpenTicketChannel(message.guild, targetUser.id)) return { active: true };
        return { channel: await createTicketForUser(message.guild, targetUser, settings) };
      });
      if (opened.active) {
        await usage('contact error', 'this user already has an active ticket in this server.');
        return true;
      }
      const modchannel = opened.channel;
      if (!modchannel) {
        await usage('contact error', 'modmail category is not configured.');
        return true;
      }
      await usage('contact initiated', `ticket opened for **${targetUser.tag.toLowerCase()}** in <#${modchannel.id}>`);
      return true;
    }

    if (command === 'block') {
      const targetUserId = args[0]?.replace(/[<@!>]/g, '');
      if (!/^\d{17,20}$/.test(targetUserId || '')) {
        await usage('block error', `usage: \`${p}block <user_id> [time] [reason]\` (for example \`${p}block 123 7d spamming\`. no time blocks forever)`);
        return true;
      }
      // the word after the user is a time when it reads as one, otherwise it is the start of the reason
      const seconds = args[1] ? parseduration(args[1]) : null;
      const reason = args.slice(seconds ? 2 : 1).join(' ').trim();
      await blockuser(targetUserId, message.author.id, { seconds: seconds || 0, reason });
      await usage('user blocked', `user <@${targetUserId}> has been blocked from modmail in this server${blockdetails(seconds, reason)}.`);
      return true;
    }

    if (command === 'unblock') {
      const targetUserId = args[0]?.replace(/[<@!>]/g, '');
      if (!/^\d{17,20}$/.test(targetUserId || '')) {
        await usage('unblock error', `usage: \`${p}unblock <user_id>\``);
        return true;
      }
      await db.collection('blocks').doc(`${guildId}_${targetUserId}`).delete();
      await usage('user unblocked', `user <@${targetUserId}> has been unblocked.`);
      return true;
    }

    if (command === 'message') {
      const name = args[0]?.toLowerCase();
      const instruction = args.slice(1).join(' ');
      if (!name || !instruction) {
        await usage('message error', `usage: \`${p}message <name> <content/instructions>\``);
        return true;
      }
      await db.collection('messages').doc(`${guildId}_${name}`).set({
        guildid: guildId,
        instruction,
        createdby: message.author.id,
        updatedat: new Date(),
      });
      await usage('message saved', `custom message **${name}** saved successfully.`);
      return true;
    }

    if (command === 'removemessage' || command === 'deletemessage') {
      const name = args[0]?.toLowerCase();
      if (!name) {
        await usage('message error', `usage: \`${p}removemessage <name>\``);
        return true;
      }
      const ref = db.collection('messages').doc(`${guildId}_${name}`);
      const doc = await ref.get();
      if (!doc.exists) {
        await usage('message error', `message **${name}** does not exist.`);
        return true;
      }
      await ref.delete();
      await usage('message removed', `message **${name}** removed successfully.`);
      return true;
    }

    if (command === 'messages' || command === 'listmessages') {
      const names = await savedmessagenames();
      if (names.length === 0) {
        await usage('messages', 'no custom messages currently saved.');
        return true;
      }

      const allMessages = names.map((name) => `• **${name}**`);

      const pageSize = 15;
      const totalPages = Math.ceil(allMessages.length / pageSize);
      let currentPage = 0;

      const getPagePayload = (page, disableAll = false) => {
        const start = page * pageSize;
        const pageItems = allMessages.slice(start, start + pageSize).join('\n');
        const embed = buildconfigembed(
          'saved messages',
          `${pageItems}\n\n*page ${page + 1} of ${totalPages}*`,
          settings.colors.alert
        );
        const row = new ActionRowBuilder().addComponents(
          new ButtonBuilder().setCustomId('prev_page').setLabel('←').setStyle(ButtonStyle.Primary).setDisabled(disableAll || page === 0),
          new ButtonBuilder().setCustomId('next_page').setLabel('→').setStyle(ButtonStyle.Primary).setDisabled(disableAll || page === totalPages - 1)
        );
        return { embeds: [embed], components: totalPages > 1 ? [row] : [] };
      };

      const response = await message.reply(getPagePayload(currentPage)).catch(() => null);
      if (!response || totalPages <= 1) return true;

      const collector = response.createMessageComponentCollector({ componentType: ComponentType.Button, time: 120000 });
      collector.on('collect', async (i) => {
        if (i.user.id !== message.author.id) {
          return i.reply({ content: 'you cannot use these controls.', flags: MessageFlags.Ephemeral }).catch(() => null);
        }
        if (i.customId === 'prev_page' && currentPage > 0) currentPage--;
        else if (i.customId === 'next_page' && currentPage < totalPages - 1) currentPage++;
        await i.update(getPagePayload(currentPage)).catch(() => null);
      });
      collector.on('end', async () => {
        await response.edit(getPagePayload(currentPage, true)).catch(() => null);
      });
      return true;
    }

    return false;
  }

  async function sendpages(message, settings, title, pages) {
    let currentPage = 0;

    const getPagePayload = (page, disableAll = false) => {
      const footer = pages.length > 1 ? `\n\n*page ${page + 1} of ${pages.length}*` : '';
      const row = new ActionRowBuilder().addComponents(
        new ButtonBuilder().setCustomId('prev_page').setLabel('←').setStyle(ButtonStyle.Primary).setDisabled(disableAll || page === 0),
        new ButtonBuilder().setCustomId('next_page').setLabel('→').setStyle(ButtonStyle.Primary).setDisabled(disableAll || page === pages.length - 1)
      );
      return {
        embeds: [buildconfigembed(title, `${pages[page]}${footer}`, settings.colors.alert)],
        components: pages.length > 1 ? [row] : [],
      };
    };

    const response = await message.reply(getPagePayload(currentPage)).catch(() => null);
    if (!response || pages.length <= 1) return;

    const collector = response.createMessageComponentCollector({ componentType: ComponentType.Button, time: 120000 });
    collector.on('collect', async (i) => {
      if (i.user.id !== message.author.id) {
        return i.reply({ content: 'you cannot use these controls.', flags: MessageFlags.Ephemeral }).catch(() => null);
      }
      if (i.customId === 'prev_page' && currentPage > 0) currentPage--;
      else if (i.customId === 'next_page' && currentPage < pages.length - 1) currentPage++;
      await i.update(getPagePayload(currentPage)).catch(() => null);
    });
    collector.on('end', async () => {
      await response.edit(getPagePayload(currentPage, true)).catch(() => null);
    });
  }

  // closes tickets that have had no user message or staff reply for the server's autoclose time,
  // and pings staff once when a user message has waited longer than the reminder time
  async function autoclosesweep() {
    if (stopped) return;
    const settings = await getsettings();
    const limit = Number(settings.autoclose) || 0;
    const remind = Number(settings.reminder) || 0;
    if (!limit && !remind) return;
    const guild = client.guilds.cache.get(guildId);
    if (!guild) return;

    const snap = await db.collection('tickets').where('guildid', '==', guildId).where('status', '==', 'open').get();
    const ms = (t) => (t && typeof t.toMillis === 'function' ? t.toMillis() : 0);
    for (const doc of snap.docs) {
      if (stopped) return;
      const t = doc.data();
      const last = Math.max(ms(t.lastusermessageat), ms(t.lastreplyat), ms(t.createdat));
      const waiting = ms(t.lastusermessageat) > ms(t.lastreplyat) && ms(t.remindedat) < ms(t.lastusermessageat);
      if (remind && waiting && Date.now() - ms(t.lastusermessageat) >= remind * 1000 && !closing.has(doc.id)) {
        const channel = await guild.channels.fetch(doc.id).catch(() => null);
        if (channel) {
          const ping = (settings.staffroles || []).map((id) => `<@&${id}>`).join(' ');
          await channel
            .send({ content: ping || undefined, embeds: [buildconfigembed('reminder', settings.remindermessage, settings.colors.alert)] })
            .catch(() => null);
          await doc.ref.update({ remindedat: new Date() }).catch(() => null);
        }
      }
      if (!limit || !last || Date.now() - last < limit * 1000) continue;
      if (scheduledCloses.has(doc.id) || closing.has(doc.id)) continue;

      const channel = await guild.channels.fetch(doc.id).catch(() => null);
      const user = channel ? await client.users.fetch(String(t.userid)).catch(() => null) : null;
      if (!channel || !user) continue;
      await channel
        .send({ embeds: [buildconfigembed('auto close', `closing: no messages for **${formatduration(limit)}**.`, settings.colors.alert)] })
        .catch(() => null);
      await closeticket(channel, user, settings, client.user).catch((err) => console.error(`[${guildId}] auto close failed:`, err));
    }
  }

  function startautoclose() {
    if (autoclosetimer) return;
    autoclosetimer = setInterval(() => {
      autoclosesweep().catch((err) => console.error(`[${guildId}] auto close sweep failed:`, err.message));
    }, 5 * 60 * 1000);
    autoclosetimer.unref?.();
  }

  async function handleTicketCommand(message, command, args, settings, targetuser, member, activePrefix) {
    const p = settings.prefix;
    const usage = (title, text) => info(message, settings, title, text);

    if (command === 'note') {
      const text = args.join(' ').trim();
      if (!text) return usage('note error', `usage: \`${p}note <text>\``);
      if (text.length > NOTE_MAX_LENGTH) {
        return usage('note error', `notes can be up to ${NOTE_MAX_LENGTH} characters. yours is ${text.length}.`);
      }

      await db.collection('tickets').doc(message.channel.id).collection('notes').add({
        text,
        authorid: message.author.id,
        authorname: message.author.username,
        at: new Date(),
      });
      return usage('note saved', `run \`${p}notes\` to see the notes on this ticket.`);
    }

    if (command === 'notes') {
      const snap = await db.collection('tickets').doc(message.channel.id).collection('notes').orderBy('at', 'asc').get();
      if (snap.empty) return usage('notes', `no notes on this ticket yet. add one with \`${p}note <text>\`.`);

      const pages = [];
      let page = '';
      snap.docs.forEach((d, index) => {
        const note = d.data();
        const entry = `**${index + 1}.** <@${note.authorid}> • <t:${Math.floor(note.at.toMillis() / 1000)}:R>\n${note.text}`;
        if (page && page.length + entry.length + 2 > NOTES_PAGE_LENGTH) {
          pages.push(page);
          page = '';
        }
        page += page ? `\n\n${entry}` : entry;
      });
      pages.push(page);

      return sendpages(message, settings, `ticket notes (${snap.size})`, pages);
    }

    if (command === 'delete') {
      const targetMsgId = args[0];
      if (!targetMsgId) return usage('delete error', `usage: \`${p}delete <message_id>\``);

      const recordDoc = await db.collection('messagerecord').doc(targetMsgId).get();
      if (!recordDoc.exists || recordDoc.data().guildid !== guildId) return usage('delete error', 'message record not found or already deleted.');

      const data = recordDoc.data();
      const targetDM = await targetuser.createDM().catch(() => null);
      if (targetDM) {
        const dmMsg = await targetDM.messages.fetch(data.dmmessageid).catch(() => null);
        if (dmMsg) await dmMsg.delete().catch(() => null);
      }
      const ticketMsg = await message.channel.messages.fetch(data.ticketmessageid).catch(() => null);
      if (ticketMsg) await ticketMsg.delete().catch(() => null);

      await db.collection('messagerecord').doc(targetMsgId).delete();
      await message.delete().catch(() => null);
      return true;
    }

    if (command === 'viewmessage' || command === 'preview') {
      const name = args[0]?.toLowerCase();
      if (!name) return usage('viewmessage error', `usage: \`${p}viewmessage <message_name>\``);

      const saved = await getsavedmessage(name);
      if (!saved) return usage('viewmessage error', `message **${name}** does not exist.`);

      let template = saved.instruction;

      template = template.replace(/-role\s+\d{17,19}/gi, '');
      template = template.replace(/-removerole\s+\d{17,19}/gi, '');
      template = template.replace(/-category(?:\s+\d{17,19})?/gi, '');
      template = template.replace(/-scheduleclose\s+\d+m?/gi, '');
      template = template.replace(/-rename\s+\S+/gi, '');
      template = template.replace(/-ping\s+\d{17,19}/gi, '');
      template = template.replace(/-block(?:\s+\d+[smhdw]\b)?/gi, '');
      template = template.replace(/-silent\b/gi, '');
      template = template.replace(/-close/gi, '');

      template = template.trim();

      const previewEmbed = buildconfigembed(
        ``, 
        template || '*there is no readable content in this message*', 
        settings.colors.alert,
        `preview: ${name}`
      );

      return message.channel.send({ embeds: [previewEmbed] });
    }

    if (command === 'edit') {
      const targetMsgId = args[0];
      const newText = args.slice(1).join(' ');
      if (!targetMsgId || !newText) return usage('edit error', `usage: \`${p}edit <message_id> <new_text>\``);

      const recordDoc = await db.collection('messagerecord').doc(targetMsgId).get();
      if (!recordDoc.exists || recordDoc.data().guildid !== guildId) return usage('edit error', 'message record not found.');

      const data = recordDoc.data();
      const roleName = gethighestpermissionrole(member);
      // an anonymous reply stays anonymous for the user; only the ticket copy shows who edited it
      const dmEmbed = data.anonymous
        ? buildstandardembed(anonsender(settings, message.guild), newText, settings.colors.mod)
        : buildstandardembed(message.author, newText, settings.colors.mod, roleName);
      const ticketEmbed = buildstandardembed(message.author, newText, settings.colors.mod, data.anonymous ? 'anonymous' : roleName);

      const targetDM = await targetuser.createDM().catch(() => null);
      if (targetDM) {
        const dmMsg = await targetDM.messages.fetch(data.dmmessageid).catch(() => null);
        if (dmMsg) await dmMsg.edit({ embeds: [dmEmbed] }).catch(() => null);
      }
      const ticketMsg = await message.channel.messages.fetch(data.ticketmessageid).catch(() => null);
      if (ticketMsg) await ticketMsg.edit({ embeds: [ticketEmbed] }).catch(() => null);

      await message.delete().catch(() => null);
      return true;
    }

    if (command === 'sub' || command === 'subscribe') {
      const ticketRef = db.collection('tickets').doc(message.channel.id);
      const ticketDoc = await ticketRef.get();
      const subscribers = ticketDoc.exists ? ticketDoc.data().subscribers || [] : [];
      const index = subscribers.indexOf(message.author.id);
      let responseMsg;
      if (index > -1) {
        subscribers.splice(index, 1);
        responseMsg = settings.unsubscribemessage;
      } else {
        subscribers.push(message.author.id);
        responseMsg = settings.subscribemessage;
      }
      await ticketRef.set({ subscribers }, { merge: true });
      return usage('subscriptions updated', responseMsg);
    }

    if (command === 'rename') {
      const newName = args.join(' ');
      if (!newName) return usage('rename error', `usage: \`${p}rename <new_channel_name>\``);
      try {
        const formatted = newName.toLowerCase().replace(/\s+/g, '-');
        await message.channel.setName(formatted);
        return usage('ticket renamed', `ticket channel renamed to **${formatted}**`);
      } catch {
        return usage('rename error', 'failed to rename the channel. please check if the bot has the **manage channels** permission.');
      }
    }

    // lets someone else see and talk in this ticket channel, or takes that away again
    if (command === 'add' || command === 'remove') {
      const id = (args[0] || '').replace(/[<@!>]/g, '');
      const target = /^\d{17,20}$/.test(id) ? await message.guild.members.fetch(id).catch(() => null) : null;
      if (!target) return usage(`${command} error`, `usage: \`${p}${command} <@user|user_id>\` (they must be in the server)`);
      try {
        if (command === 'add') {
          await message.channel.permissionOverwrites.edit(target.id, { ViewChannel: true, SendMessages: true, ReadMessageHistory: true, AttachFiles: true });
          return usage('user added', `added <@${target.id}> to the ticket.`);
        }
        await message.channel.permissionOverwrites.delete(target.id);
        return usage('user removed', `removed <@${target.id}> from the ticket.`);
      } catch {
        return usage(`${command} error`, 'could not change the channel. please check if the bot has the **manage roles** permission.');
      }
    }

    // ?ar is always anonymous; ?r follows the server's auto-anonymous setting
    const anonreply = command === 'ar' || command === 'areply';
    if (command === 'r' || command === 'reply' || anonreply) {
      if (cancelscheduledclose(message.channel)) {
        await message.channel.send({
          embeds: [buildconfigembed('scheduled close', settings.closeschedulingmessage, settings.colors.alert)],
        });
      }

      const { content: replytext, imageUrl: attachmentUrl, files } = await extractmessagecontent(message, true);
      if (!replytext && !attachmentUrl && files.length === 0) {
        return message.reply({
          embeds: [buildstandardembed(message.author, 'please provide a message or attachment to send.', settings.colors.alert)],
        });
      }

      const anonymous = anonreply || settings.anonymous === 'on';
      const dmSent = await sendstaffmessage(message, targetuser, member, settings, replytext, attachmentUrl, { anonymous, deleteSource: true, files });
      if (!dmSent) {
        return message.reply({
          embeds: [buildstandardembed(message.author, 'warning: message could not be delivered to the user (dms may be closed).', settings.colors.alert)],
        });
      }
      return true;
    }

    // ?as <message_name> sends a saved message anonymously
    if (command === 'as' || command === 'a' || command === 'anon') {
      const name = args[0]?.toLowerCase();
      if (!name) return usage('anonymous error', `usage: \`${p}as <message_name>\``);
      const saved = await getsavedmessage(name);
      if (!saved) return usage('anonymous error', `message **${name}** does not exist.`);
      await message.delete().catch(() => null);
      await handlemessageexecution(message, targetuser, saved.instruction, settings, member, true);
      return true;
    }

    if (command === 'close' || command === 'closeticket') {
      cancelscheduledclose(message.channel);
      await closeticket(message.channel, targetuser, settings, message.author);
      return true;
    }

    if (command === 'category' || command === 'transfer') {
      const newcategoryid = args[0];
      if (!newcategoryid) return usage('category error', `usage: \`${p}category <category_id>\``);
      try {
        await message.channel.setParent(newcategoryid);
        await db.collection('tickets').doc(message.channel.id).update({ categoryid: newcategoryid });
      } catch {
        return usage('category error', 'failed to move the ticket. check the category id and my permissions.');
      }
      return usage('ticket transferred', `ticket category updated to **${newcategoryid}**`);
    }

    let executedAny = false;
    for (const candidate of [command, ...args]) {
      const saved = await getsavedmessage(candidate.toLowerCase());
      if (saved) {
        if (!executedAny) await message.delete().catch(() => null);
        executedAny = true;
        await handlemessageexecution(message, targetuser, saved.instruction, settings, member);
      }
    }
    return executedAny;
  }

  // a saved message can only give or take a role whose permissions the person running it already has
  async function canuserole(member, roleId) {
    const role = await member.guild.roles.fetch(roleId).catch(() => null);
    return Boolean(role) && member.permissions.has(role.permissions);
  }

  async function handlemessageexecution(message, targetuser, template, settings, member, forceanonymous = false) {
    let textContent = template;
    const rolesToAdd = [];
    const rolesToRemove = [];
    let newcategoryid = null;
    let shouldclose = false;
    let scheduleminutes = null;

    for (const m of textContent.matchAll(/-role\s+(\d{17,19})/gi)) {
      rolesToAdd.push(m[1]);
      textContent = textContent.replace(m[0], '');
    }
    for (const m of textContent.matchAll(/-removerole\s+(\d{17,19})/gi)) {
      rolesToRemove.push(m[1]);
      textContent = textContent.replace(m[0], '');
    }

    const categorymatch = textContent.match(/-category(?:\s+(\d{17,19}))?/i);
    if (categorymatch) {
      newcategoryid = categorymatch[1] || settings.modcategoryid;
      textContent = textContent.replace(categorymatch[0], '');
    }

    const schedulematch = textContent.match(/-scheduleclose\s+(\d+)m?/i);
    if (schedulematch) {
      scheduleminutes = parseInt(schedulematch[1], 10);
      textContent = textContent.replace(schedulematch[0], '');
    }

    // -rename <name>, -ping <role id> (any number), -block [time] and -silent
    const renamematch = textContent.match(/-rename\s+(\S+)/i);
    const renameTo = renamematch ? renamematch[1].toLowerCase().slice(0, 100) : null;
    if (renamematch) textContent = textContent.replace(renamematch[0], '');
    const pings = [];
    for (const m of textContent.matchAll(/-ping\s+(\d{17,19})/gi)) {
      pings.push(m[1]);
      textContent = textContent.replace(m[0], '');
    }
    const blockmatch = textContent.match(/-block(?:\s+(\d+[smhdw])\b)?/i);
    if (blockmatch) textContent = textContent.replace(blockmatch[0], '');
    const silent = /-silent\b/i.test(textContent);
    textContent = textContent.replace(/-silent\b/gi, '');

    if (textContent.includes('-close')) {
      shouldclose = true;
      textContent = textContent.replace('-close', '');
    }

    textContent = fillvars(textContent.trim(), { user: targetuser, staff: message.author, guild: message.guild, channel: message.channel });
    const { imageUrl: attachmentUrl, files } = splitattachments(message);

    if (textContent.length > 0 || attachmentUrl || files.length > 0) {
      const anonymous = forceanonymous || settings.anonymous === 'on';
      const dmSent = await sendstaffmessage(message, targetuser, member, settings, textContent, attachmentUrl, { anonymous, deleteSource: false, files });
      if (!dmSent) {
        if (settings.notsentemoji) await message.react(settings.notsentemoji).catch(() => null);
        await message.channel.send({
          embeds: [buildstandardembed(message.author, 'warning: message could not be delivered to user.', settings.colors.alert)],
        });
      }
    }

    if (rolesToAdd.length > 0 || rolesToRemove.length > 0) {
      const targetMember = await message.guild.members.fetch(targetuser.id).catch(() => null);
      if (targetMember) {
        const refuse = (roleId) =>
          message.channel.send({
            embeds: [buildconfigembed('role not changed', `you need every permission <@&${roleId}> has to use it in a saved message.`, settings.colors.alert)],
          });
        for (const roleId of rolesToAdd) {
          if (!(await canuserole(member, roleId))) {
            await refuse(roleId);
            continue;
          }
          await targetMember.roles.add(roleId).catch((e) => console.error(`[${guildId}] failed to add role: ${e}`));
          await message.channel.send({
            embeds: [buildconfigembed('role added', `role <@&${roleId}> added to **${targetuser.tag.toLowerCase()}**`, settings.colors.alert)],
          });
        }
        for (const roleId of rolesToRemove) {
          if (!(await canuserole(member, roleId))) {
            await refuse(roleId);
            continue;
          }
          await targetMember.roles.remove(roleId).catch((e) => console.error(`[${guildId}] failed to remove role: ${e}`));
          await message.channel.send({
            embeds: [buildconfigembed('role removed', `role <@&${roleId}> removed from **${targetuser.tag.toLowerCase()}**`, settings.colors.alert)],
          });
        }
      }
    }

    const note = (title, text) => message.channel.send({ embeds: [buildconfigembed(title, text, settings.colors.alert)] }).catch(() => null);

    if (renameTo) {
      const renamed = await message.channel.setName(renameTo).then(() => true).catch(() => false);
      await note(renamed ? 'ticket renamed' : 'rename error', renamed ? `ticket channel renamed to **${renameTo}**` : 'could not rename the channel. the bot needs the **manage channels** permission.');
    }

    // a role is only pinged when it allows mentions, or the person has permission to mention any role. never @everyone.
    for (const roleId of pings) {
      const role = roleId === message.guild.id ? null : await message.guild.roles.fetch(roleId).catch(() => null);
      if (!role || !(role.mentionable || member.permissions.has(PermissionsBitField.Flags.MentionEveryone))) {
        await note('ping not sent', `you cannot ping that role from a saved message.`);
        continue;
      }
      await message.channel.send({ content: `<@&${roleId}>`, allowedMentions: { roles: [roleId] } }).catch(() => null);
    }

    // blocking follows the same rule as ?block: administrators only
    if (blockmatch) {
      if (!member.permissions.has(PermissionsBitField.Flags.Administrator)) {
        await note('user not blocked', 'only administrators can block users, so -block was skipped.');
      } else {
        const seconds = blockmatch[1] ? parseduration(blockmatch[1]) : 0;
        const reason = 'blocked from a ticket with a saved message';
        await blockuser(targetuser.id, message.author.id, { seconds, reason });
        await note('user blocked', `blocked <@${targetuser.id}> from modmail${blockdetails(seconds, '')}.`);
      }
    }

    if (newcategoryid) {
      await message.channel.setParent(newcategoryid).catch(() => null);
      await db.collection('tickets').doc(message.channel.id).update({ categoryid: newcategoryid }).catch(() => null);
    }

    if (scheduleminutes) {
      cancelscheduledclose(message.channel);
      const delayms = scheduleminutes * 60 * 1000;
      const targetUnix = Math.floor((Date.now() + delayms) / 1000);
      await message.channel.send({
        embeds: [buildconfigembed('scheduled close', `${settings.scheduledclosemessage} <t:${targetUnix}:R>`, settings.colors.alert)],
      });
      const timeout = setTimeout(() => {
        scheduledCloses.delete(message.channel.id);
        closeticket(message.channel, targetuser, settings, message.author, { silent }).catch((e) => console.error(e));
      }, delayms);
      scheduledCloses.set(message.channel.id, timeout);
      return;
    }

    if (shouldclose) {
      cancelscheduledclose(message.channel);
      await closeticket(message.channel, targetuser, settings, message.author, { silent });
    }
  }

  // extra.delivered and extra.ticketinfo are promises the caller may have started early; either is fetched here when missing
  async function generatetranscript(channel, targetUser, messages, settings, extra = {}) {
    const defaultAvatar = 'https://cdn.discordapp.com/embed/avatars/0.png';
    const messageHistory = [];
    // a record is only saved once a message has crossed between the user and staff. if this cannot be read, no labels are saved.
    const delivered = await (extra.delivered ??
      db
        .collection('messagerecord')
        .where('channelid', '==', channel.id)
        .get()
        .then((snap) => new Set(snap.docs.map((d) => d.id)))
        .catch(() => null));

    for (const msg of messages) {
      if (isnotemessage(msg, settings.prefix, client.user.id)) continue;

      const isSystemCard = msg.embeds.some(
        (e) =>
          e.description?.includes('joined discord') ||
          e.description?.includes('past tickets') ||
          e.title?.toLowerCase().includes('ticket created')
      );
      if (isSystemCard) continue;

      let authorTag = '';
      let avatarURL = '';
      let isBot = false;
      let combinedContent = (msg.content || '').replace(/^(?:\?|;)(?:r|reply)\s+/i, '');
      let isStaffEmbedReply = false;

      if (msg.embeds.length > 0) {
        const embed = msg.embeds[0];
        if (embed.author?.name) {
          authorTag = embed.author.name;
          avatarURL = embed.author.iconURL || defaultAvatar;
          isStaffEmbedReply = true;
        }
        const embedTexts = msg.embeds.map((e) => [e.title, e.description].filter(Boolean).join('\n')).filter(Boolean);
        if (embedTexts.length > 0) {
          const cleaned = embedTexts.join('\n');
          combinedContent = combinedContent ? `${combinedContent}\n${cleaned}` : cleaned;
        }
      }

      const attachments = [];
      if (msg.attachments && msg.attachments.size > 0) {
        attachments.push(...Array.from(msg.attachments.values()).map((a) => a.url));
      }
      for (const embed of msg.embeds || []) {
        if (embed.image?.url) attachments.push(embed.image.url);
        else if (embed.thumbnail?.url) attachments.push(embed.thumbnail.url);
      }

      if (!authorTag) {
        if (msg.author.id === targetUser.id) {
          authorTag = targetUser.tag || targetUser.username;
          avatarURL = targetUser.displayAvatarURL({ forceStatic: true, extension: 'png' }) || defaultAvatar;
        } else {
          authorTag = msg.author.tag || msg.author.username;
          avatarURL = msg.author.displayAvatarURL({ forceStatic: true, extension: 'png' }) || defaultAvatar;
          isBot = msg.author.bot;
        }
      }

      const isInternal = msg.author.id !== targetUser.id || isStaffEmbedReply;
      if (!combinedContent.trim() && attachments.length === 0) continue;

      messageHistory.push({
        authorTag,
        avatarURL,
        isBot,
        isInternal,
        route: delivered ? (delivered.has(msg.id) ? 'external' : 'internal') : null,
        timestamp: msg.createdAt,
        content: combinedContent.trim(),
        attachments,
        // [emoji, count]. a custom emoji is kept as <:name:id> so the website can show its picture
        reactions: [...(msg.reactions?.cache?.values() ?? [])].map((r) => [
          r.emoji.id ? `<${r.emoji.animated ? 'a' : ''}:${r.emoji.name}:${r.emoji.id}>` : r.emoji.name,
          r.count,
        ]),
      });
    }

    // awaited so the caller knows the transcript is safe before the channel is deleted
    await generateAndUploadMDX(channel.id, targetUser, messageHistory, extra.ticketinfo);
    return channel.id;
  }

  // the past ticket count and creation date shown at the top of a transcript. a failed read just leaves the defaults.
  async function ticketinfofor(ticketId, user) {
    let ticketCount = 0;
    let creationDate = new Date().toUTCString();
    try {
      const [pastAgg, tDoc] = await Promise.all([
        db.collection('tickets').where('userid', '==', user.id).where('guildid', '==', guildId).count().get(),
        db.collection('tickets').doc(ticketId).get(),
      ]);
      ticketCount = pastAgg.data().count;
      if (tDoc.exists && tDoc.data().createdat?.toDate) creationDate = tDoc.data().createdat.toDate().toUTCString();
    } catch (err) {
      console.error(`[${guildId}] [transcript] error fetching ticket info:`, err.message);
    }
    return { ticketCount, creationDate };
  }

  async function generateAndUploadMDX(ticketId, user, messageHistory, ticketinfo = null) {

    const { ticketCount, creationDate } = await (ticketinfo ?? ticketinfofor(ticketId, user));

    let mdxContent = `<div className="text-xs text-[#949ba4] mb-4 space-y-1">
  <div><strong>user id:</strong> <code className="bg-[#1e1f22] px-1.5 py-0.5 rounded text-[#e0e1e5]">${user.id}</code></div>
  <div><strong>created At:</strong> ${creationDate}</div>
  <div><strong>past tickets:</strong> ${ticketCount}</div>
</div>

`;

    // message text comes from ticket users, so nothing in it may read as markup in the saved file.
    // the website decodes these same characters in transcript.js.
    const escapeTranscript = (str) =>
      String(str).replace(/[&<>"{}`]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', '{': '&#123;', '}': '&#125;', '`': '&#96;' })[c]);

    // mentions are saved as <@name> so the log shows who was meant. a user that cannot be found reads as unknown-user
    const guild = client.guilds.cache.get(guildId);
    const userNames = new Map();
    const mentioned = new Set(messageHistory.flatMap((m) => [...(m.content || '').matchAll(/<@!?(\d{17,20})>/g)].map((x) => x[1])));
    await Promise.all(
      [...mentioned].map(async (id) => {
        const found = guild?.members.cache.get(id)?.user ?? (await client.users.fetch(id).catch(() => null));
        if (found) userNames.set(id, found.username);
      })
    );
    const safeName = (name) => String(name).replace(/[<>\n]/g, '');

    const cleanDiscordText = (str) => {
      if (!str) return '';
      return escapeTranscript(
        str
          .replace(/<@&(\d+)>/g, (_, id) => `<@${safeName(guild?.roles.cache.get(id)?.name ?? 'unknown-role')}>`)
          .replace(/<@!?(\d+)>/g, (_, id) => `<@${safeName(userNames.get(id) ?? 'unknown-user')}>`)
          .replace(/<t:(\d+):?[A-Za-z]?>/g, (_, p1) => new Date(p1 * 1000).toLocaleString())
      );
    };

    for (const msg of messageHistory) {
      const authorName = cleanDiscordText(msg.authorTag || 'user').toLowerCase();
      const avatar = escapeTranscript(msg.avatarURL || 'https://cdn.discordapp.com/embed/avatars/0.png');
      const timestamp = msg.timestamp ? new Date(msg.timestamp).toLocaleString() : 'unknown';

      mdxContent += `<DiscordMessage author="${authorName}" avatar="${avatar}" bot={${Boolean(msg.isBot)}} internal={${Boolean(msg.isInternal)}}${msg.route ? ` route="${msg.route}"` : ''}${msg.reactions?.length ? ` reactions="${escapeTranscript(JSON.stringify(msg.reactions))}"` : ''} timestamp="${timestamp}">\n`;
      if (msg.content) mdxContent += `  ${cleanDiscordText(msg.content).toLowerCase()}\n`;
      for (const att of msg.attachments || []) {
        mdxContent += `  <div className="mt-2"><img src="${escapeTranscript(att)}" alt="attachment" className="max-w-[200px] max-h-[200px] rounded-lg object-contain bg-[#111214]" /></div>\n`;
      }
      mdxContent += `</DiscordMessage>\n\n`;
    }

    // gzipped, so even a very long ticket stays far under firestore's 1 MiB document limit
    await db
      .collection('transcripts')
      .doc(ticketId)
      .set({ guildid: guildId, gz: zlib.gzipSync(mdxContent), savedat: new Date() });
    console.log(`[${guildId}] [transcript] saved ${ticketId}`);
  }

  async function closeticket(channel, targetUser, settings, moderator, { silent = false } = {}) {
    cancelscheduledclose(channel);

    let messages = [];
    try {
      // the delivery records and the ticket's details do not need the channel history, so they load while it is fetched
      const extra = {
        delivered: db
          .collection('messagerecord')
          .where('channelid', '==', channel.id)
          .get()
          .then((snap) => new Set(snap.docs.map((d) => d.id)))
          .catch(() => null),
        ticketinfo: ticketinfofor(channel.id, targetUser),
      };
      messages = await fetchallmessages(channel);
      await generatetranscript(channel, targetUser, messages, settings, extra);
      transcriptfailures.delete(channel.id);
    } catch (err) {
      console.error(`[${guildId}] transcript error:`, err);
      // deleting the channel would lose the messages for good, so the first failure keeps the ticket open.
      // a second close goes through anyway, so a github outage can't trap tickets. 10003 = channel already gone.
      if (err.code !== 10003 && !transcriptfailures.has(channel.id)) {
        transcriptfailures.add(channel.id);
        await channel
          .send({
            embeds: [
              buildconfigembed(
                'transcript not saved',
                'the transcript could not be saved, so this ticket is **staying open**. close it again to retry. if that fails too, it will close without a transcript.',
                settings.colors.alert
              ),
            ],
          })
          .catch(() => {});
        return;
      }
      transcriptfailures.delete(channel.id);
    }

    if (closing.has(channel.id)) return;
    closing.add(channel.id);
    activetickets.delete(targetUser.id);

    let firstMessageContent = firstusertext(messages, client.user.id);
    if (firstMessageContent.length > 60) firstMessageContent = firstMessageContent.substring(0, 57) + '...';

    answered.delete(channel.id);

    const logflow = async () => {
      let logMessageUrl = null;
      if (settings.modmaillogchannelid) {
        const logChannel = await channel.guild.channels.fetch(settings.modmaillogchannelid).catch(() => null);
        if (logChannel) {
          const idText = process.env.WEBAPP_URL
            ? `[\`${channel.id}\`](${process.env.WEBAPP_URL}/?log=${channel.id})`
            : `\`${channel.id}\``;
          const desc =
            `**${targetUser.tag.toLowerCase()}** (\`${targetUser.id}\`)\n` +
            `${idText}: ${firstMessageContent}`;
          const closeEmbed = buildconfigembed('', desc, settings.colors.alert).setFooter({
            text: `thread closed by ${moderator.tag.toLowerCase()} (${moderator.id})`,
            iconURL: moderator.displayAvatarURL(),
          });
          const sent = await logChannel.send({ embeds: [closeEmbed] }).catch(() => null);
          if (sent) logMessageUrl = sent.url;
        }
      }

      await db
        .collection('tickets')
        .doc(channel.id)
        .update({ status: 'closed', closedat: new Date(), closedby: moderator.id, transcripturl: logMessageUrl })
        .catch((err) => console.error(`[${guildId}] failed to update ticket status:`, err));
      // after the status change, so the ticket being closed is no longer counted
      updatePublicStats(db);
    };

    const userflow = async () => {
      if (silent) return; // -silent closes without telling the user or asking for a rating
      const closeText = fillvars(settings.closemessage, { user: targetUser, staff: moderator, guild: channel.guild, channel });
      const userCloseEmbed = buildstandardembed(client.user, closeText, settings.colors.alert);
      await targetUser.send({ embeds: [userCloseEmbed] }).catch(() => {});
      await askforrating(channel.id, targetUser, settings);
    };

    // the closing notice, the log post and the user's dms do not depend on each other, so they go out together
    await Promise.all([
      channel
        .send({ embeds: [buildconfigembed('closing ticket', 'this ticket will **close** in 5 seconds...', settings.colors.alert)] })
        .catch(() => {}),
      logflow(),
      userflow(),
    ]);

    setTimeout(() => {
      closing.delete(channel.id);
      channel.delete().catch(() => {});
    }, 5000);
  }

  async function onMessage(message) {
    if (stopped || message.author.bot) return;

    if (message.channel.type === ChannelType.DM) return handleDM(message);

    if (!message.guild || message.guild.id !== guildId) return;

    const settings = await getsettings();

    if (message.attachments.size > 0 || /https?:\/\//i.test(message.content || '')) {
      handleimagelogging(message, settings).catch((err) => console.error(`[${guildId}] image log failed:`, err.message));
    }

    let text = message.content || '';
    let isCommand = text.startsWith(settings.prefix) || text.startsWith(';');

    const topic = message.channel.topic || '';
    const topicMatch = topic.startsWith('modmail ticket') ? topic.match(/\((\d{17,19})\)/) : null;
    const inTicket = Boolean(topicMatch);

    if (!isCommand && inTicket) {
      const firstWord = text.trim().split(/ +/)[0].toLowerCase();
      if (firstWord) {
        const target = (await gettitles()).get(firstWord);
        if (target) {
          isCommand = true;
          text = target.startsWith(settings.prefix) ? target : `${settings.prefix}${target}`;
        }
      }
    }
    if (!isCommand) return;

    const activePrefix = text.startsWith(settings.prefix) ? settings.prefix : ';';
    const args = text.slice(activePrefix.length).trim().split(/ +/);
    const command = (args.shift() || '').toLowerCase();
    if (!command) return;

    const member = message.member || (await message.guild.members.fetch(message.author.id).catch(() => null));
    if (!member) return;

    if (command === 'status' && !member.permissions.has(PermissionsBitField.Flags.Administrator)) {
      return info(message, settings, 'permission error', 'only administrators can change the bot status.');
    }

    if (member.permissions.has(PermissionsBitField.Flags.Administrator)) {
      if (await handleAdminCommand(message, command, args, settings)) return;
    }

    if (!inTicket) return;

    if (!isstaff(member, settings)) {
      const need = settings.modroleid ? `the <@&${settings.modroleid}> role` : 'the **manage messages** permission';
      return info(message, settings, 'permission error', `you need ${need} to use modmail commands.`);
    }

    const targetuser = await client.users.fetch(topicMatch[1]).catch(() => null);
    if (!targetuser) return;

    await handleTicketCommand(message, command, args, settings, targetuser, member, activePrefix);
  }

  async function onInteraction(interaction) {
    if (stopped) return;
    if (interaction.isButton() && interaction.customId.startsWith('rate:')) return onrating(interaction);
    if (interaction.isButton() && interaction.customId.startsWith('openticket:')) return onticketconfirm(interaction);
    if (interaction.isStringSelectMenu() && interaction.customId === 'tickettopic') return onticketopic(interaction);
    if ((interaction.isButton() || interaction.isModalSubmit()) && interaction.customId.startsWith('ratecomment:')) return onratecomment(interaction);
    if (!interaction.isChatInputCommand() || interaction.commandName !== 'status') return;
    if (interaction.guildId !== guildId) return;

    if (!interaction.memberPermissions?.has(PermissionsBitField.Flags.Administrator)) {
      return interaction.reply({ content: 'only administrators can change the bot status.', flags: MessageFlags.Ephemeral });
    }

    const parsed = validatestatusinput(
      interaction.options.getString('status', true),
      interaction.options.getString('text', true)
    );
    if (parsed.error) {
      return interaction.reply({ content: parsed.error, flags: MessageFlags.Ephemeral });
    }

    await setbotstatus(parsed.status, parsed.text);
    const settings = await getsettings();
    return interaction.reply({
      embeds: [
        buildconfigembed('status updated', `status set to **${parsed.status}** with custom status "${parsed.text}"`, settings.colors.alert),
      ],
      flags: MessageFlags.Ephemeral,
    });
  }

  // every bot shares one process, so an error in here must never go unhandled
  const guarded = (handler) => async (...args) => {
    try {
      await handler(...args);
    } catch (err) {
      console.error(`[${guildId}] reaction error:`, err);
    }
  };

  const onReactionAdd = guarded(async (reaction, user) => {
    if (stopped || user.bot) return;

    if (reaction.partial) {
      try { await reaction.fetch(); } catch { return; }
    }
    if (reaction.message.partial) {
      try { await reaction.message.fetch(); } catch { return; }
    }

    const messageId = reaction.message.id;
    const emoji = reaction.emoji;

    if (reaction.message.guild && reaction.message.guild.id === guildId) {
      const recordDoc = await db.collection('messagerecord').doc(messageId).get();
      if (!recordDoc.exists) return;

      const data = recordDoc.data();
      const targetUser = await client.users.fetch(data.userid).catch(() => null);
      if (!targetUser) return;

      const dmChannel = await targetUser.createDM().catch(() => null);
      if (!dmChannel) return;

      const dmMsg = await dmChannel.messages.fetch(data.dmmessageid).catch(() => null);
      if (dmMsg) {
        await dmMsg.react(emoji).catch(() => null);
      }
    } 
    else if (!reaction.message.guild) {
      const recordSnap = await db.collection('messagerecord')
        .where('userid', '==', user.id)
        .where('dmmessageid', '==', messageId)
        .get();

      if (recordSnap.empty) return;

      for (const doc of recordSnap.docs) {
        const data = doc.data();
        const guild = client.guilds.cache.get(guildId) || await client.guilds.fetch(guildId).catch(() => null);
        if (!guild) continue;

        const ticketChannel = await guild.channels.fetch(data.channelid).catch(() => null);
        if (!ticketChannel) continue;

        const ticketMsg = await ticketChannel.messages.fetch(data.ticketmessageid).catch(() => null);
        if (ticketMsg) {
          await ticketMsg.react(emoji).catch(() => null);
        }
      }
    }
  });

  const onReactionRemove = guarded(async (reaction, user) => {
    if (stopped || user.bot) return;
    if (reaction.partial) { try { await reaction.fetch(); } catch { return; } }
    if (reaction.message.partial) { try { await reaction.message.fetch(); } catch { return; } }

    const messageId = reaction.message.id;
    const emoji = reaction.emoji;

    if (reaction.message.guild && reaction.message.guild.id === guildId) {
      const recordDoc = await db.collection('messagerecord').doc(messageId).get();
      if (!recordDoc.exists) return;
      const data = recordDoc.data();
      const targetUser = await client.users.fetch(data.userid).catch(() => null);
      const dmChannel = await targetUser?.createDM().catch(() => null);
      const dmMsg = await dmChannel?.messages.fetch(data.dmmessageid).catch(() => null);

      const botReaction = dmMsg?.reactions.cache.find(r => r.emoji.name === emoji.name || r.emoji.id === emoji.id);
      const existingUserReaction = botReaction?.users.cache.get(client.user.id);
      if (existingUserReaction) await botReaction.users.remove(client.user.id).catch(() => null);
    }
  });

  const onMessageCreate = async (message) => {
    try {
      await onMessage(message);
    } catch (err) {
      console.error(`[${guildId}] messageCreate error:`, err);
    }
  };

  const onInteractionCreate = async (interaction) => {
    try {
      await onInteraction(interaction);
    } catch (err) {
      console.error(`[${guildId}] interaction error:`, err);
      if (interaction.isRepliable() && !interaction.replied && !interaction.deferred) {
        interaction.reply({ content: 'something went wrong.', flags: MessageFlags.Ephemeral }).catch(() => null);
      }
    }
  };

  const onClientError = (err) => console.error(`[${guildId}] client error:`, err);

  // pings a new member in each join ping channel and deletes it a second later, so they get a notification there
  const onMemberAdd = async (member) => {
    try {
      if (stopped || member.guild?.id !== guildId || member.user?.bot) return;
      const settings = await getsettings();
      for (const channelId of (settings.joinping || []).slice(0, 10)) {
        const channel = member.guild.channels.cache.get(channelId) || (await member.guild.channels.fetch(channelId).catch(() => null));
        if (!channel?.isTextBased?.()) continue;
        const ping = await channel.send({ content: `<@${member.id}>`, allowedMentions: { users: [member.id] } }).catch(() => null);
        if (ping) setTimeout(() => ping.delete().catch(() => null), 1000);
      }
    } catch (err) {
      console.error(`[${guildId}] member join error:`, err);
    }
  };

  // a user typing in dms shows the bot typing in their ticket. discord sends this about every 10s while they type,
  // and the bot's typing ends 10s after the last one, so it stops shortly after they stop.
  // only the open ticket cache is checked, so typing from users without a ticket never touches the database
  const onTypingStart = async (typing) => {
    try {
      if (stopped || typing.inGuild() || typing.user?.bot) return;
      const channelId = activetickets.get(typing.user.id);
      if (!channelId) return;
      const settings = await getsettings();
      if (settings.typing !== 'on') return;
      const channel = client.guilds.cache.get(guildId)?.channels.cache.get(channelId);
      if (channel) await channel.sendTyping().catch(() => null);
    } catch (err) {
      console.error(`[${guildId}] typing error:`, err);
    }
  };

  // tells staff in the ticket when its user leaves the server (the support bot sees every server, so check the id)
  const onMemberRemove = async (member) => {
    try {
      if (stopped || member.guild?.id !== guildId) return;
      const settings = await getsettings();
      if (settings.leavealert === 'off') return;

      const channel = await findOpenTicketChannel(member.guild, member.id);
      if (!channel) return;

      const name = (member.user?.tag || member.user?.username || member.id).toLowerCase();
      const text = defaultsettings.leavemessage.replaceAll('{user}', name).replaceAll('{id}', member.id);
      await channel.send({ embeds: [buildconfigembed('user left the server', text, settings.colors.alert)] });
    } catch (err) {
      console.error(`[${guildId}] member leave error:`, err);
    }
  };

  client.on(Events.MessageCreate, onMessageCreate);
  client.on(Events.InteractionCreate, onInteractionCreate);
  client.on(Events.MessageReactionAdd, onReactionAdd);
  client.on(Events.MessageReactionRemove, onReactionRemove);
  client.on(Events.GuildMemberAdd, onMemberAdd);
  client.on(Events.TypingStart, onTypingStart);
  client.on(Events.GuildMemberRemove, onMemberRemove);
  client.on('error', onClientError);

  function start(token) {
    startautoclose();
    watchdata();
    warmtickets();
    if (externalClient) {
      getsettings()
        .then((s) => {
          if (s.presenceset) applypresence(s);
        })
        .catch(() => {});
      console.log(`[${guildId}] modmail attached to ${client.user.tag.toLowerCase()}`);
      return Promise.resolve(client.user);
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('login timed out')), 30000);

      client.once(Events.ClientReady, async () => {
        clearTimeout(timer);
        try {
          applypresence(await getsettings());
        } catch {}
        registercommands();
        console.log(`[${guildId}] modmail online as ${client.user.tag.toLowerCase()}`);
        resolve(client.user);
      });

      client.login(token).catch((err) => {
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  async function stop() {
    stopped = true;
    client.off(Events.MessageCreate, onMessageCreate);
    client.off(Events.InteractionCreate, onInteractionCreate);
    client.off(Events.MessageReactionAdd, onReactionAdd);
    client.off(Events.MessageReactionRemove, onReactionRemove);
    client.off(Events.GuildMemberAdd, onMemberAdd);
    client.off(Events.TypingStart, onTypingStart);
    client.off(Events.GuildMemberRemove, onMemberRemove);
    client.off('error', onClientError);
    clearInterval(autoclosetimer);
    autoclosetimer = null;
    for (const unsubscribe of unsubscribes) unsubscribe();
    unsubscribes.length = 0;
    for (const t of scheduledCloses.values()) clearTimeout(t);
    scheduledCloses.clear();
    activetickets.clear();
    if (!externalClient) {
      try {
        await client.destroy();
      } catch {}
    }
  }

  return { client, guildId, start, stop };
}

module.exports = { createModmailInstance, statusCommandJSON, NOTE_MAX_LENGTH, DURATION_LIMITS, isaway, fillvars, VARIABLES };