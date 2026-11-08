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
} = require('discord.js');
const { Octokit } = require('@octokit/rest');
const { FieldValue } = require('firebase-admin/firestore');

const octokit = process.env.GITHUB_TOKEN ? new Octokit({ auth: process.env.GITHUB_TOKEN }) : null;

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
      name: (authorUser.tag || authorUser.username).toLowerCase(),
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

async function extractmessagecontent(message, stripCommand = false) {
  let content = message.content || '';
  if (stripCommand) content = content.replace(/^\S+\s*/, '');

  let imageUrl = message.attachments.first() ? message.attachments.first().url : null;

  if (message.reference && message.reference.messageId) {
    try {
      const ref = await message.channel.messages.fetch(message.reference.messageId).catch(() => null);
      if (ref) {
        const refContent = ref.content || '';
        const refImage = ref.attachments.first() ? ref.attachments.first().url : null;
        if (refContent || refImage) {
          const forwardSection = `\n\n> **forwarded message:**\n> ${refContent.split('\n').join('\n> ')}`;
          content = content ? `${content}${forwardSection}` : forwardSection.trim();
          if (!imageUrl && refImage) imageUrl = refImage;
        }
      }
    } catch {}
  }
  return { content, imageUrl };
}

// stats/public_metrics is one doc shared by every server, so it holds totals across all of them.
// count() reads one index entry per 1000 matches instead of downloading every doc.
async function updatePublicStats(db) {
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
    ],
    partials: [Partials.Channel, Partials.Message, Partials.Reaction, Partials.User],
  });

  const activetickets = new Map();
  const scheduledCloses = new Map();
  const transcriptfailures = new Set(); // channels whose last close stopped because the transcript was not saved
  const ticketlocks = new Map(); // userId -> the ticket lookup or creation in progress
  const answered = new Set(); // tickets that already have their first staff reply saved
  const closing = new Set(); // tickets in their last 5 seconds, so a second close does not run again
  let stopped = false;

  let settingsCache = null;
  let settingsCacheAt = 0;

  // shortcut name -> target. every staff message in a ticket checks its first word against this,
  // so it is one query per 30 seconds instead of one read per message. dashboard edits show up within 30s.
  let titlesCache = null;
  let titlesCacheAt = 0;

  async function gettitles() {
    if (titlesCache && Date.now() - titlesCacheAt < 30000) return titlesCache;
    const snap = await db.collection('titles').where('guildid', '==', guildId).get();
    titlesCache = new Map(snap.docs.map((d) => [d.id.slice(guildId.length + 1), d.data().target]));
    titlesCacheAt = Date.now();
    return titlesCache;
  }

  async function getsettings() {
    if (settingsCache && Date.now() - settingsCacheAt < 30000) return settingsCache;
    const ref = db.collection('settings').doc(guildId);
    const doc = await ref.get();
    let result;
    if (doc.exists) {
      const data = doc.data();
      result = {
        ...defaultsettings,
        ...data,
        staffroles: data.staffroles || [],
        colors: { ...defaultsettings.colors, ...(data.colors || {}) },
      };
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

  async function createTicketForUser(guild, user, settings) {
    if (!settings.modcategoryid) return null;

    const pastAgg = await db
      .collection('tickets')
      .where('userid', '==', user.id)
      .where('guildid', '==', guildId)
      .count()
      .get();
    const ticketCount = pastAgg.data().count;

    const member = await guild.members.fetch(user.id).catch(() => null);
    const discordJoinedUnix = Math.floor(user.createdTimestamp / 1000);
    const serverJoinedUnix = member ? Math.floor(member.joinedTimestamp / 1000) : null;
    const userRoles = member
      ? member.roles.cache.filter((r) => r.id !== guild.id).map((r) => `<@&${r.id}>`).join(', ') || 'none'
      : 'none';

    const modchannel = await guild.channels.create({
      name: `${user.username.toLowerCase()}`,
      type: ChannelType.GuildText,
      parent: settings.modcategoryid,
      topic: `modmail ticket | user: ${user.tag.toLowerCase()} (${user.id})`,
    });

    activetickets.set(user.id, modchannel.id);

    await db.collection('tickets').doc(modchannel.id).set({
      userid: user.id,
      guildid: guildId,
      createdat: new Date(),
      status: 'open',
      subscribers: [],
    });

    updatePublicStats(db);

    const creationSentence =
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
    await modchannel.send({ content: staffPing.length > 0 ? staffPing : undefined, embeds: [creationEmbed] });

    const openEmbed = buildstandardembed(client.user, settings.openmessage, settings.colors.alert);
    await user.send({ embeds: [openEmbed] }).catch(() => null);

    return modchannel;
  }

  async function recordMessageMapping(ticketMessageId, dmMessageId, userId, channelId) {
    await db.collection('messagerecord').doc(ticketMessageId).set({
      dmmessageid: dmMessageId,
      ticketmessageid: ticketMessageId,
      userid: userId,
      channelid: channelId,
      guildid: guildId,
      timestamp: new Date(),
    });
  }

  // for the dashboard stats: the first staff reply and how many replies each staff member sent.
  // a failed write only loses a number, so it never stops the reply itself.
  async function recordstaffreply(channelId, staffId) {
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
    return finish(`thank you! you rated this ticket **${score}/5**.`);
  }

  async function sendreplytouser(targetuser, moderator, text, attachmentUrl, colorHex, footerText) {
    const embed = buildstandardembed(moderator, text, colorHex, footerText, attachmentUrl);
    return await targetuser.send({ embeds: [embed] }).catch(() => null);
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

  async function handleDM(message) {
    const settings = await getsettings();

    const blockDoc = await db.collection('blocks').doc(`${guildId}_${message.author.id}`).get();
    if (blockDoc.exists) {
      const blockEmbed = buildstandardembed(client.user, settings.blockmessage, settings.colors.alert);
      return message.channel.send({ embeds: [blockEmbed] });
    }

    const guild = client.guilds.cache.get(guildId) || (await client.guilds.fetch(guildId).catch(() => null));
    if (!guild) return message.channel.send('modmail is currently unavailable.');

    const opened = await withticketlock(message.author.id, async () => {
      const existing = await findOpenTicketChannel(guild, message.author.id);
      if (existing) return { channel: existing };
      const member = await guild.members.fetch(message.author.id).catch(() => null);
      if (!member) return { notMember: true };
      return { channel: await createTicketForUser(guild, message.author, settings) };
    });
    if (opened.notMember) return message.channel.send('you must be a member of the server to open a ticket.');
    const modchannel = opened.channel;

    if (!modchannel) {
      if (settings.notsentemoji) await message.react(settings.notsentemoji).catch(() => null);
      return message.channel.send('modmail is currently unavailable or misconfigured for that server.');
    }

    if (cancelscheduledclose(modchannel)) {
      await modchannel.send({
        embeds: [buildconfigembed('scheduled close', settings.closeschedulingmessage, settings.colors.alert)],
      });
    }

    // start the subscriber lookup now so it runs while the message content is read. a failed read just means no pings.
    const ticketDocRead = db.collection('tickets').doc(modchannel.id).get().catch(() => null);
    const { content: finalContent, imageUrl: finalImageUrl } = await extractmessagecontent(message);

    if (!finalContent && !finalImageUrl) {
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

      const ticketMsg = await modchannel.send({
        content: pingContent.length > 0 ? pingContent : undefined,
        embeds: [userEmbed],
      });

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
      if (!targetUserId) {
        await usage('block error', `usage: \`${p}block <user_id>\``);
        return true;
      }
      await db.collection('blocks').doc(`${guildId}_${targetUserId}`).set({
        guildid: guildId,
        userid: targetUserId,
        blockedby: message.author.id,
        blockedat: new Date(),
      });
      await usage('user blocked', `user <@${targetUserId}> has been blocked from modmail in this server.`);
      return true;
    }

    if (command === 'unblock') {
      const targetUserId = args[0]?.replace(/[<@!>]/g, '');
      if (!targetUserId) {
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
      const snap = await db.collection('messages').where('guildid', '==', guildId).get();
      if (snap.empty) {
        await usage('messages', 'no custom messages currently saved.');
        return true;
      }

      const allMessages = snap.docs.map((d) => `• **${d.id.replace(`${guildId}_`, '')}**`);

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

      const msgDoc = await db.collection('messages').doc(`${guildId}_${name}`).get();
      if (!msgDoc.exists) return usage('viewmessage error', `message **${name}** does not exist.`);

      let template = msgDoc.data().instruction;

      template = template.replace(/-role\s+\d{17,19}/gi, '');
      template = template.replace(/-removerole\s+\d{17,19}/gi, '');
      template = template.replace(/-category(?:\s+\d{17,19})?/gi, '');
      template = template.replace(/-scheduleclose\s+\d+m?/gi, '');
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
      const updatedEmbed = buildstandardembed(message.author, newText, settings.colors.mod, gethighestpermissionrole(member));

      const targetDM = await targetuser.createDM().catch(() => null);
      if (targetDM) {
        const dmMsg = await targetDM.messages.fetch(data.dmmessageid).catch(() => null);
        if (dmMsg) await dmMsg.edit({ embeds: [updatedEmbed] }).catch(() => null);
      }
      const ticketMsg = await message.channel.messages.fetch(data.ticketmessageid).catch(() => null);
      if (ticketMsg) await ticketMsg.edit({ embeds: [updatedEmbed] }).catch(() => null);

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

    if (command === 'r' || command === 'reply') {
      if (cancelscheduledclose(message.channel)) {
        await message.channel.send({
          embeds: [buildconfigembed('scheduled close', settings.closeschedulingmessage, settings.colors.alert)],
        });
      }

      const { content: replytext, imageUrl: attachmentUrl } = await extractmessagecontent(message, true);
      if (!replytext && !attachmentUrl) {
        return message.reply({
          embeds: [buildstandardembed(message.author, 'please provide a message or attachment to send.', settings.colors.alert)],
        });
      }

      const roleName = gethighestpermissionrole(member);
      const dmSent = await sendreplytouser(targetuser, message.author, replytext, attachmentUrl, settings.colors.mod, roleName);
      if (!dmSent) {
        return message.reply({
          embeds: [buildstandardembed(message.author, 'warning: message could not be delivered to the user (dms may be closed).', settings.colors.alert)],
        });
      }

      const mirrored = buildstandardembed(message.author, replytext, settings.colors.mod, roleName, attachmentUrl);
      const [, ticketMsg] = await Promise.all([
        message.delete().catch(() => null),
        message.channel.send({ embeds: [mirrored] }),
      ]);
      await Promise.all([
        recordMessageMapping(ticketMsg.id, dmSent.id, targetuser.id, message.channel.id),
        recordstaffreply(message.channel.id, message.author.id),
      ]);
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
      const msgDoc = await db.collection('messages').doc(`${guildId}_${candidate.toLowerCase()}`).get();
      if (msgDoc.exists) {
        if (!executedAny) await message.delete().catch(() => null);
        executedAny = true;
        await handlemessageexecution(message, targetuser, msgDoc.data().instruction, settings, member);
      }
    }
    return executedAny;
  }

  // a saved message can only give or take a role whose permissions the person running it already has
  async function canuserole(member, roleId) {
    const role = await member.guild.roles.fetch(roleId).catch(() => null);
    return Boolean(role) && member.permissions.has(role.permissions);
  }

  async function handlemessageexecution(message, targetuser, template, settings, member) {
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

    if (textContent.includes('-close')) {
      shouldclose = true;
      textContent = textContent.replace('-close', '');
    }

    textContent = textContent.trim();
    const attachmentUrl = message.attachments.first() ? message.attachments.first().url : null;
    const roleName = gethighestpermissionrole(member);

    if (textContent.length > 0 || attachmentUrl) {
      const dmSent = await sendreplytouser(targetuser, message.author, textContent, attachmentUrl, settings.colors.mod, roleName);
      if (!dmSent) {
        if (settings.notsentemoji) await message.react(settings.notsentemoji).catch(() => null);
        await message.channel.send({
          embeds: [buildstandardembed(message.author, 'warning: message could not be delivered to user.', settings.colors.alert)],
        });
      } else {
        const mirrored = buildstandardembed(message.author, textContent, settings.colors.mod, roleName, attachmentUrl);
        const ticketMsg = await message.channel.send({ embeds: [mirrored] });
        await recordMessageMapping(ticketMsg.id, dmSent.id, targetuser.id, message.channel.id);
        await recordstaffreply(message.channel.id, message.author.id);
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
        closeticket(message.channel, targetuser, settings, message.author).catch((e) => console.error(e));
      }, delayms);
      scheduledCloses.set(message.channel.id, timeout);
      return;
    }

    if (shouldclose) {
      cancelscheduledclose(message.channel);
      await closeticket(message.channel, targetuser, settings, message.author);
    }
  }

  async function generatetranscript(channel, targetUser, messages, settings) {
    const defaultAvatar = 'https://cdn.discordapp.com/embed/avatars/0.png';
    const messageHistory = [];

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
        timestamp: msg.createdAt,
        content: combinedContent.trim(),
        attachments,
      });
    }

    // awaited so the caller knows the transcript is safe before the channel is deleted
    await generateAndUploadMDX(channel.id, targetUser, messageHistory);
    return channel.id;
  }

  async function generateAndUploadMDX(ticketId, user, messageHistory) {
    if (!octokit) {
      console.warn(`[${guildId}] [transcript] GITHUB_TOKEN not set, skipping upload`);
      return;
    }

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

    const cleanDiscordText = (str) => {
      if (!str) return '';
      return escapeTranscript(
        str
          .replace(/<@&?\d+>/g, '[mention]')
          .replace(/<t:(\d+):?[A-Za-z]?>/g, (_, p1) => new Date(p1 * 1000).toLocaleString())
      );
    };

    for (const msg of messageHistory) {
      const authorName = cleanDiscordText(msg.authorTag || 'user').toLowerCase();
      const avatar = escapeTranscript(msg.avatarURL || 'https://cdn.discordapp.com/embed/avatars/0.png');
      const timestamp = msg.timestamp ? new Date(msg.timestamp).toLocaleString() : 'unknown';

      mdxContent += `<DiscordMessage author="${authorName}" avatar="${avatar}" bot={${Boolean(msg.isBot)}} internal={${Boolean(msg.isInternal)}} timestamp="${timestamp}">\n`;
      if (msg.content) mdxContent += `  ${cleanDiscordText(msg.content).toLowerCase()}\n`;
      for (const att of msg.attachments || []) {
        mdxContent += `  <div className="mt-2"><img src="${escapeTranscript(att)}" alt="attachment" className="max-w-[200px] max-h-[200px] rounded-lg object-contain bg-[#111214]" /></div>\n`;
      }
      mdxContent += `</DiscordMessage>\n\n`;
    }

    // every server commits to the same repo, so tickets closing together can conflict: retry before giving up
    const filePath = `logs/${ticketId}.mdx`;
    const maxAttempts = 3;
    for (let attempt = 1; ; attempt++) {
      try {
        let fileSha;
        try {
          const existing = await octokit.rest.repos.getContent({
            owner: process.env.GITHUB_OWNER,
            repo: process.env.GITHUB_REPO,
            path: filePath,
          });
          fileSha = existing.data.sha;
        } catch {}

        await octokit.rest.repos.createOrUpdateFileContents({
          owner: process.env.GITHUB_OWNER,
          repo: process.env.GITHUB_REPO,
          path: filePath,
          message: `docs: upload transcript for ticket #${ticketId}`,
          content: Buffer.from(mdxContent).toString('base64'),
          sha: fileSha,
        });
        console.log(`[${guildId}] [transcript] committed ${filePath}`);
        return;
      } catch (error) {
        console.error(`[${guildId}] [transcript] github upload failed (attempt ${attempt}/${maxAttempts}):`, error.message);
        if (attempt >= maxAttempts) throw error;
        await new Promise((resolve) => setTimeout(resolve, attempt * 2000));
      }
    }
  }

  async function closeticket(channel, targetUser, settings, moderator) {
    cancelscheduledclose(channel);

    let messages = [];
    try {
      messages = await fetchallmessages(channel);
      await generatetranscript(channel, targetUser, messages, settings);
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

    let firstMessageContent = 'no initial message found';
    const userMsg = messages.find((m) => m.author.id === targetUser.id || (m.embeds.length > 0 && !m.author.bot));
    if (userMsg) {
      firstMessageContent = userMsg.content || userMsg.embeds[0]?.description || 'attachment/embed content';
    }
    if (firstMessageContent.length > 60) firstMessageContent = firstMessageContent.substring(0, 57) + '...';

    let logMessageUrl = null;
    if (settings.modmaillogchannelid) {
      const logChannel = await channel.guild.channels.fetch(settings.modmaillogchannelid).catch(() => null);
      if (logChannel) {
        const idText = process.env.WEBAPP_URL
          ? `[\`${channel.id}\`](${process.env.WEBAPP_URL}/?log=${channel.id})`
          : `\`${channel.id}\``;
        const desc =
          `**${targetUser.tag.toLowerCase()}** (\`${targetUser.id}\`)\n` +
          `${idText}: ${firstMessageContent}\n` +
          `thread closed by ${moderator.tag.toLowerCase()} (${moderator.id}) • ${new Date().toUTCString()}`;
        const sent = await logChannel
          .send({ embeds: [buildconfigembed('', desc, settings.colors.alert)] })
          .catch(() => null);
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

    const userCloseEmbed = buildstandardembed(client.user, settings.closemessage, settings.colors.alert);
    await targetUser.send({ embeds: [userCloseEmbed] }).catch(() => {});
    answered.delete(channel.id);
    await askforrating(channel.id, targetUser, settings);

    await channel
      .send({ embeds: [buildconfigembed('closing ticket', 'this ticket will **close** in 5 seconds...', settings.colors.alert)] })
      .catch(() => {});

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
      await handleimagelogging(message, settings);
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

  client.on(Events.MessageCreate, onMessageCreate);
  client.on(Events.InteractionCreate, onInteractionCreate);
  client.on(Events.MessageReactionAdd, onReactionAdd);
  client.on(Events.MessageReactionRemove, onReactionRemove);
  client.on('error', onClientError);

  function start(token) {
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
    client.off('error', onClientError);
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

module.exports = { createModmailInstance, statusCommandJSON, NOTE_MAX_LENGTH };