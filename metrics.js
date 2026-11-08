// metrics.js
// running totals for the stats on the login page, kept in stats/public_metrics.
// counts build up in memory and are written once a minute, so traffic costs one firestore write
// a minute rather than one for every message or request.

const { FieldValue } = require('firebase-admin/firestore');

const FLUSH_MS = 60 * 1000;
const pending = { messages: 0, requests: 0 };
let db = null;
let timer = null;

const addmessage = () => {
  pending.messages += 1;
};

const addrequest = () => {
  pending.requests += 1;
};

const statsdoc = () => db.collection('stats').doc('public_metrics');

async function flush() {
  if (!db || (!pending.messages && !pending.requests)) return;
  const { messages, requests } = pending;
  pending.messages = 0;
  pending.requests = 0;
  try {
    await statsdoc().set({ messagesLogged: FieldValue.increment(messages), apiRequests: FieldValue.increment(requests) }, { merge: true });
  } catch (err) {
    // kept for the next write, so a firestore hiccup loses nothing
    pending.messages += messages;
    pending.requests += requests;
    console.error('[metrics] could not save the totals:', err.message);
  }
}

// runs once ever: adds up the messages on tickets saved before this counter existed
async function seedmessages() {
  if ((await statsdoc().get()).data()?.messagesSeeded) return;
  const tickets = await db.collection('tickets').select('usermessages', 'staffreplies').get();
  let total = 0;
  for (const doc of tickets.docs) {
    const ticket = doc.data();
    total += Number(ticket.usermessages) || 0;
    for (const count of Object.values(ticket.staffreplies || {})) total += Number(count) || 0;
  }
  await statsdoc().set({ messagesLogged: FieldValue.increment(total), messagesSeeded: true }, { merge: true });
}

function start(database) {
  if (timer) return;
  db = database;
  seedmessages().catch((err) => console.error('[metrics] could not add up past messages:', err.message));
  timer = setInterval(flush, FLUSH_MS);
  timer.unref?.();
}

module.exports = { addmessage, addrequest, start, flush };
