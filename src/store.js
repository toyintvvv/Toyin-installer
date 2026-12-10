const fs = require('node:fs');
const path = require('node:path');
const file = path.resolve(process.env.DATABASE_PATH || './database.json');
let data = { users: {}, bans: {}, exempt: [], jobs: {} };
try { if (fs.existsSync(file)) data = { ...data, ...JSON.parse(fs.readFileSync(file, 'utf8')) }; } catch (e) { console.error('Database read failed:', e.message); }
function save() {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}
module.exports = {
  all: () => data,
  save,
  allowed(id) { if (String(id) === String(process.env.OWNER_ID)) return true; const u=data.users[String(id)]; return !!u && u.until > Date.now() && !data.bans[String(id)]; },
  addUser(id, until) { data.users[String(id)]={until, added:Date.now()}; delete data.bans[String(id)]; save(); },
  removeUser(id) { delete data.users[String(id)]; save(); },
  ban(id, reason='Owner action') { data.bans[String(id)]={reason, at:Date.now()}; save(); },
  unban(id) { delete data.bans[String(id)]; save(); },
  addExempt(channel,name) { if(!data.exempt.some(x=>x.channel===channel)) data.exempt.push({channel,name}); save(); },
  removeExempt(channel) { data.exempt=data.exempt.filter(x=>x.channel!==channel); save(); }
};
