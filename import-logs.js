// copies every transcript from the github log repo (logs/{ticketId}.mdx) into firestore (transcripts/{ticketId}).
// safe to run again: logs already in firestore are skipped. github is only read, never changed.
// run: node import-logs.js
require('dotenv').config();
const zlib = require('zlib');
const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

initializeApp({
  credential: cert({
    projectId: process.env.FIREBASE_PROJECT_ID,
    clientEmail: process.env.FIREBASE_CLIENT_EMAIL,
    privateKey: (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n'),
  }),
});
const db = getFirestore();

const { GITHUB_TOKEN, GITHUB_OWNER, GITHUB_REPO } = process.env;
const branch = process.env.GITHUB_BRANCH || 'main';
const headers = { Authorization: `Bearer ${GITHUB_TOKEN}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'modmail-import' };
const repo = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}`;

async function github(path, accept = 'application/vnd.github+json') {
  const res = await fetch(`${repo}${path}`, { headers: { ...headers, Accept: accept } });
  if (!res.ok) throw new Error(`github ${res.status} for ${path}`);
  return accept.includes('raw') ? res.text() : res.json();
}

async function main() {
  if (!GITHUB_TOKEN || !GITHUB_OWNER || !GITHUB_REPO) throw new Error('GITHUB_TOKEN, GITHUB_OWNER and GITHUB_REPO must be set in .env');

  // the tree lists every file in one call, with no 1000 file cap like the contents listing
  const tree = await github(`/git/trees/${encodeURIComponent(branch)}?recursive=1`);
  if (tree.truncated) throw new Error('the repo tree is too big to list in one call');
  const ids = tree.tree.map((f) => f.path.match(/^logs\/(\d{17,20})\.mdx$/)?.[1]).filter(Boolean);
  console.log(`${ids.length} logs in github`);

  const counts = { copied: 0, skipped: 0, failed: 0 };
  // a few at a time, so github's rate limit is never close
  for (let i = 0; i < ids.length; i += 5) {
    await Promise.all(
      ids.slice(i, i + 5).map(async (id) => {
        try {
          const ref = db.collection('transcripts').doc(id);
          if ((await ref.get()).exists) return counts.skipped++;
          const [content, ticket] = await Promise.all([github(`/contents/logs/${id}.mdx?ref=${encodeURIComponent(branch)}`, 'application/vnd.github.raw+json'), db.collection('tickets').doc(id).get()]);
          await ref.set({ guildid: ticket.exists ? String(ticket.data().guildid || '') : '', gz: zlib.gzipSync(content), savedat: new Date(), importedfrom: 'github' });

          // read it back, so a log only counts as copied once firestore returns exactly what github had
          const back = zlib.gunzipSync((await ref.get()).data().gz).toString('utf8');
          if (back !== content) throw new Error('read back did not match');
          counts.copied++;
        } catch (err) {
          counts.failed++;
          console.error(`failed ${id}: ${err.message}`);
        }
      })
    );
  }

  console.log(`copied ${counts.copied}, already there ${counts.skipped}, failed ${counts.failed}`);
  if (counts.failed) process.exitCode = 1;
}

main().catch((err) => {
  console.error(err.message);
  process.exitCode = 1;
});
