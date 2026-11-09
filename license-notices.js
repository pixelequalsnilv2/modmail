// license-notices.js
// the dms license owners get when their time is running out or has run out.

const { EmbedBuilder, escapeMarkdown } = require('discord.js');

const HOW_TO_RENEW =
  'you can view your time and renew your subscription by going to the [dashboard](https://modmail.online?redeem) or creating a ticket in our [discord](https://discord.gg/bqPjsPQpJn).';

const serverLabel = (name) => (name ? `**${escapeMarkdown(name)}**` : 'your server');

function notice(client, text) {
  return new EmbedBuilder()
    .setColor(0xbac0e6)
    .setAuthor({ name: 'modmail', iconURL: client.user.displayAvatarURL() })
    .setDescription(text)
    .setTimestamp();
}

// client is the bot sending the dm, so the embed shows that bot's own picture
const renewalNotice = (client, serverName) =>
  notice(client, `hi! your modmail subscription for ${serverLabel(serverName)} is expiring soon. ${HOW_TO_RENEW}`);

const expiredNotice = (client, serverName) =>
  notice(client, `hi! your modmail subscription for ${serverLabel(serverName)} has expired, so modmail has been turned off. ${HOW_TO_RENEW}`);

module.exports = { renewalNotice, expiredNotice };
