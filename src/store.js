const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const secret = process.env.CREDENTIALS_SECRET || process.env.BOT_TOKEN || 'CHANGE-ME-BEFORE-PRODUCTION';
const key = crypto.createHash('sha256').update(secret).digest();
function seal(value) { const iv=crypto.randomBytes(12); const c=crypto.createCipheriv('aes-256-gcm',key,iv); const body=Buffer.concat([c.update(JSON.stringify(value),'utf8'),c.final()]); return {iv:iv.toString('base64'),tag:c.getAuthTag().toString('base64'),body:body.toString('base64')}; }
function unseal(value) { try { const d=crypto.createDecipheriv('aes-256-gcm',key,Buffer.from(value.iv,'base64')); d.setAuthTag(Buffer.from(value.tag,'base64')); return JSON.parse(Buffer.concat([d.update(Buffer.from(value.body,'base64')),d.final()]).toString('utf8')); } catch { return null; } }
const file = path.resolve(process.env.DATABASE_PATH || './database.json');
let data = { users: {}, bans: {}, exempt: [], jobs: {}, vps: {} };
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
  saveVps(id, profile) { data.vps[String(id)] = seal(profile); save(); },
  getVps(id) { const item=data.vps[String(id)]; return item ? unseal(item) : null; },
  removeVps(id) { delete data.vps[String(id)]; save(); },
  addExempt(channel,name) { if(!data.exempt.some(x=>x.channel===channel)) data.exempt.push({channel,name}); save(); },
  removeExempt(channel) { data.exempt=data.exempt.filter(x=>x.channel!==channel); save(); }
};
