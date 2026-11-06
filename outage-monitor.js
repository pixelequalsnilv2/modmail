// watches the bots that should be running and tells the owners when one goes down or comes back.
// a bot only counts as an outage once it has been down for graceMs, so restarts and short reconnects stay quiet.

const MAX_LISTED = 20;

function summarise(lines) {
  const shown = lines.slice(0, MAX_LISTED).join('\n');
  return lines.length > MAX_LISTED ? `${shown}\n...and ${lines.length - MAX_LISTED} more` : shown;
}

function createOutageMonitor({ send, graceMs = 3 * 60 * 1000, now = Date.now }) {
  const down = new Map(); // bot id -> { since, alerted }

  // bots: [{ id, name, up, error }] for every bot that should be running right now
  async function check(bots) {
    const seen = new Set();
    const newlyDown = [];
    const recovered = [];

    for (const bot of bots) {
      seen.add(bot.id);
      const entry = down.get(bot.id);

      if (bot.up) {
        if (entry?.alerted) recovered.push(bot);
        down.delete(bot.id);
      } else if (!entry) {
        down.set(bot.id, { since: now(), alerted: false });
      } else if (!entry.alerted && now() - entry.since >= graceMs) {
        newlyDown.push(bot);
      }
    }

    // a license that expired or was removed is no longer an outage
    for (const id of down.keys()) {
      if (!seen.has(id)) down.delete(id);
    }

    if (newlyDown.length > 0) {
      const lines = newlyDown.map((b) => `**${b.name}** (\`${b.id}\`)${b.error ? `\n↳ ${String(b.error).slice(0, 150)}` : ''}`);
      await send({ title: `modmail outage: ${newlyDown.length} bot${newlyDown.length === 1 ? '' : 's'} down`, description: summarise(lines), color: 0xda373c });
      // only marked after the send worked, so a failed alert is tried again on the next check
      newlyDown.forEach((b) => {
        down.get(b.id).alerted = true;
      });
    }

    if (recovered.length > 0) {
      const lines = recovered.map((b) => `**${b.name}** (\`${b.id}\`)`);
      await send({ title: `modmail recovered: ${recovered.length} bot${recovered.length === 1 ? '' : 's'} back online`, description: summarise(lines), color: 0x23a55a });
    }
  }

  return { check };
}

module.exports = { createOutageMonitor };
