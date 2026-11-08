// numbers for a server's overview page, worked out from its ticket documents.
// times are unix seconds. tz is the viewer's offset from utc in minutes (east is positive), so days and
// hours line up with their own clock.

const DAY = 86400;
const RANGES = [7, 30, 90];

const toUnix = (v) => {
  if (!v) return null;
  if (typeof v === 'number') return v > 1e12 ? Math.floor(v / 1000) : v;
  if (typeof v.toDate === 'function') return Math.floor(v.toDate().getTime() / 1000);
  if (v instanceof Date) return Math.floor(v.getTime() / 1000);
  if (typeof v._seconds === 'number') return v._seconds;
  return null;
};

function median(list) {
  if (!list.length) return null;
  const s = [...list].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return Math.round(s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2);
}

const average = (list) => (list.length ? list.reduce((a, b) => a + b, 0) / list.length : null);
const round1 = (n) => (n === null ? null : Math.round(n * 10) / 10);

// one firestore ticket in, the fields the stats use out
function normalizeTicket(id, x) {
  const replies = {};
  for (const [staff, n] of Object.entries(x.staffreplies || {})) {
    if (/^\d{17,20}$/.test(staff) && Number.isFinite(n) && n > 0) replies[staff] = n;
  }
  const rating = Number(x.rating);
  return {
    id,
    userid: String(x.userid || ''),
    status: x.status === 'open' ? 'open' : 'closed',
    createdat: toUnix(x.createdat),
    closedat: toUnix(x.closedat),
    firstresponseat: toUnix(x.firstresponseat),
    firstresponderid: x.firstresponderid ? String(x.firstresponderid) : null,
    closedby: x.closedby ? String(x.closedby) : null,
    rating: Number.isInteger(rating) && rating >= 1 && rating <= 5 ? rating : null,
    usermessages: Number.isFinite(x.usermessages) ? x.usermessages : 0,
    replies,
  };
}

const firstResponse = (t) =>
  t.firstresponseat && t.createdat && t.firstresponseat >= t.createdat ? t.firstresponseat - t.createdat : null;
const resolution = (t) => (t.closedat && t.createdat && t.closedat >= t.createdat ? t.closedat - t.createdat : null);

function summarize(tickets, from, to) {
  const inRange = (at) => at !== null && at >= from && at < to;
  const opened = tickets.filter((t) => inRange(t.createdat));
  const closed = tickets.filter((t) => t.status === 'closed' && inRange(t.closedat));
  const rated = closed.filter((t) => t.rating !== null);

  const users = new Set(opened.map((t) => t.userid));
  const earlier = new Set(tickets.filter((t) => t.createdat !== null && t.createdat < from).map((t) => t.userid));
  const responses = opened.map(firstResponse).filter((n) => n !== null);
  const resolutions = closed.map(resolution).filter((n) => n !== null);
  const distribution = [1, 2, 3, 4, 5].map((n) => rated.filter((t) => t.rating === n).length);

  return {
    opened: opened.length,
    closed: closed.length,
    users: users.size,
    returning: [...users].filter((u) => earlier.has(u)).length,
    firstresponse: { median: median(responses), count: responses.length },
    resolution: { median: median(resolutions), count: resolutions.length },
    rating: { average: round1(average(rated.map((t) => t.rating))), count: rated.length, distribution },
    messages: {
      user: opened.reduce((n, t) => n + t.usermessages, 0),
      staff: opened.reduce((n, t) => n + Object.values(t.replies).reduce((a, b) => a + b, 0), 0),
    },
  };
}

function buildStats(raw, { days = 30, tz = 0, now = Math.floor(Date.now() / 1000) } = {}) {
  const tickets = raw.map(({ id, data }) => normalizeTicket(id, data));
  const offset = tz * 60;

  // the range ends at the close of the viewer's current day, so the last bar is today
  const todayStart = Math.floor((now + offset) / DAY) * DAY - offset;
  const to = todayStart + DAY;
  const from = to - days * DAY;
  const local = (at) => new Date((at + offset) * 1000);
  const dayIndex = (at) => Math.floor((at - from) / DAY);

  const series = Array.from({ length: days }, (_, i) => ({
    date: local(from + i * DAY).toISOString().slice(0, 10),
    opened: 0,
    closed: 0,
  }));
  // 7 rows, monday first, by 24 hours
  const heat = Array.from({ length: 7 }, () => Array(24).fill(0));

  for (const t of tickets) {
    if (t.createdat !== null && t.createdat >= from && t.createdat < to) {
      series[dayIndex(t.createdat)].opened += 1;
      const d = local(t.createdat);
      heat[(d.getUTCDay() + 6) % 7][d.getUTCHours()] += 1;
    }
    if (t.status === 'closed' && t.closedat !== null && t.closedat >= from && t.closedat < to) {
      series[dayIndex(t.closedat)].closed += 1;
    }
  }

  // staff: replies and tickets they answered in the range, plus what they closed and how those were rated
  const staff = new Map();
  const member = (id) => {
    if (!staff.has(id)) staff.set(id, { id, replies: 0, tickets: 0, firstresponses: [], closed: 0, ratings: [] });
    return staff.get(id);
  };
  for (const t of tickets) {
    if (t.createdat !== null && t.createdat >= from && t.createdat < to) {
      for (const [id, n] of Object.entries(t.replies)) {
        const m = member(id);
        m.replies += n;
        m.tickets += 1;
      }
      const first = firstResponse(t);
      if (t.firstresponderid && first !== null) member(t.firstresponderid).firstresponses.push(first);
    }
    if (t.closedby && t.status === 'closed' && t.closedat !== null && t.closedat >= from && t.closedat < to) {
      const m = member(t.closedby);
      m.closed += 1;
      if (t.rating !== null) m.ratings.push(t.rating);
    }
  }

  const open = tickets.filter((t) => t.status === 'open' && t.createdat !== null);
  const tracked = tickets.map((t) => t.firstresponseat).filter((n) => n !== null);

  return {
    days,
    tz,
    from,
    to,
    trackingsince: tracked.length ? Math.min(...tracked) : null,
    open: {
      now: open.length,
      unanswered: open.filter((t) => !t.firstresponseat).length,
      oldest: open.length ? now - Math.min(...open.map((t) => t.createdat)) : null,
    },
    current: summarize(tickets, from, to),
    previous: summarize(tickets, from - days * DAY, from),
    series,
    heat,
    staff: [...staff.values()]
      .map((m) => ({
        id: m.id,
        replies: m.replies,
        tickets: m.tickets,
        firstresponses: m.firstresponses.length,
        firstresponse: median(m.firstresponses),
        closed: m.closed,
        rating: { average: round1(average(m.ratings)), count: m.ratings.length },
      }))
      .sort((a, b) => b.replies - a.replies || b.closed - a.closed)
      .slice(0, 25),
  };
}

// everyone who has replied to or closed a ticket, all time, with their numbers for the range.
// days = 0 means all time. a ticket counts as handled if they replied to it (opened in the range)
// or closed it (closed in the range).
const STAFF_RANGES = [7, 30, 90, 0];

function buildStaff(raw, { days = 30, tz = 0, now = Math.floor(Date.now() / 1000) } = {}) {
  const tickets = raw.map(({ id, data }) => normalizeTicket(id, data));
  const offset = tz * 60;
  const to = Math.floor((now + offset) / DAY) * DAY - offset + DAY;
  const from = days ? to - days * DAY : -Infinity;
  const inRange = (at) => at !== null && at >= from && at < to;

  const people = new Map();
  const person = (id) => {
    if (!people.has(id)) {
      people.set(id, {
        id, handled: new Set(), replies: 0, replied: 0, firstresponses: [], closed: 0, resolutions: [], ratings: [],
        alltime: { handled: new Set(), replies: 0, closed: 0 }, firstseen: null, lastactive: null,
      });
    }
    return people.get(id);
  };
  const seen = (m, at) => {
    if (at === null) return;
    m.firstseen = m.firstseen === null ? at : Math.min(m.firstseen, at);
    m.lastactive = m.lastactive === null ? at : Math.max(m.lastactive, at);
  };

  for (const t of tickets) {
    for (const [id, n] of Object.entries(t.replies)) {
      const m = person(id);
      m.alltime.replies += n;
      m.alltime.handled.add(t.id);
      seen(m, t.createdat);
      if (inRange(t.createdat)) {
        m.replies += n;
        m.replied += 1;
        m.handled.add(t.id);
      }
    }
    const first = firstResponse(t);
    if (t.firstresponderid && /^\d{17,20}$/.test(t.firstresponderid)) {
      const m = person(t.firstresponderid);
      seen(m, t.firstresponseat);
      if (first !== null && inRange(t.createdat)) m.firstresponses.push(first);
    }
    if (t.closedby && /^\d{17,20}$/.test(t.closedby) && t.status === 'closed') {
      const m = person(t.closedby);
      m.alltime.closed += 1;
      m.alltime.handled.add(t.id);
      seen(m, t.closedat);
      if (inRange(t.closedat)) {
        m.closed += 1;
        m.handled.add(t.id);
        const r = resolution(t);
        if (r !== null) m.resolutions.push(r);
        if (t.rating !== null) m.ratings.push(t.rating);
      }
    }
  }

  return {
    days,
    from: Number.isFinite(from) ? from : null,
    to,
    staff: [...people.values()].map((m) => ({
      id: m.id,
      handled: m.handled.size,
      replies: m.replies,
      replied: m.replied,
      firstresponses: m.firstresponses.length,
      firstresponse: median(m.firstresponses),
      closed: m.closed,
      resolution: median(m.resolutions),
      rating: {
        average: round1(average(m.ratings)),
        count: m.ratings.length,
        distribution: [1, 2, 3, 4, 5].map((n) => m.ratings.filter((r) => r === n).length),
      },
      alltime: { handled: m.alltime.handled.size, replies: m.alltime.replies, closed: m.alltime.closed },
      firstseen: m.firstseen,
      lastactive: m.lastactive,
    })),
  };
}

module.exports = { buildStats, buildStaff, normalizeTicket, RANGES, STAFF_RANGES };
