require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const store=require('./store');
const {provision,exec,panelRequest,connectSSH}=require('./installer');
const fs=require('node:fs');
const path=require('node:path');
const token=process.env.BOT_TOKEN;
if(!token||token==='PASTE_NEW_BOT_TOKEN_HERE') throw new Error('Set a NEW BOT_TOKEN in .env. Revoke any token previously shared in chat with @BotFather.');
const bot=new Telegraf(token);
const owner=String(process.env.OWNER_ID);
const sessions=new Map();
async function closeSession(id){const old=sessions.get(id);if(old?.ssh){try{old.ssh.end();}catch{}}sessions.delete(id);}
const isOwner=id=>String(id)===owner;
const say=(ctx,s,extra={})=>ctx.reply(s,{...extra,disable_web_page_preview:true});
const forceChannels=()=>String(process.env.FORCE_JOIN_CHANNEL||'').split(',').map(x=>x.trim()).filter(Boolean);
const displayNames=()=>String(process.env.DISPLAY_NAME||'').split(',').map(x=>x.trim()).filter(Boolean);
async function joined(ctx){
 if(isOwner(ctx.from.id))return true;
 const exempt=store.all().exempt.map(x=>x.channel);
 for(const ch of forceChannels()){
  if(exempt.includes(ch))continue;
  try{const m=await ctx.telegram.getChatMember(ch,ctx.from.id);if(!['member','administrator','creator'].includes(m.status))return false;}
  catch{return false;}
 }
 return true;
}
async function gate(ctx){
 if(!await joined(ctx)){
  const channels=forceChannels().filter(c=>!store.all().exempt.some(x=>x.channel===c));
  const names=displayNames();
  const buttons=channels.map((c,i)=>[Markup.button.url(names[i]||'Join Channel',c.startsWith('@')?`https://t.me/${c.slice(1)}`:c)]);
  buttons.push([Markup.button.callback('I have joined','verify_join')]);
  await say(ctx,'Please join the required channel(s) to continue.',Markup.inlineKeyboard(buttons));return false;
 }
 if(String(process.env.ACCESS_REQUIRED).toLowerCase()==='true'&&!store.allowed(ctx.from.id)){
  await say(ctx,'⛔ Access not approved. Contact the bot owner.');return false;
 }
 return true;
}
bot.action('verify_join',async ctx=>{await ctx.answerCbQuery();if(await joined(ctx))await say(ctx,'✅ Membership verified. Send /start.');else await say(ctx,'You have not joined all required channels yet.');});
bot.start(async ctx=>{
 const caption=`${process.env.BOT_NAME||'TOYIN PANEL INSTALLER'}\n\nInstall Pterodactyl or Pelican on a supported Ubuntu/Debian VPS. Fly Machines use the Supervisor-based Wings profile and require a separate Wings hostname plus explicit externally mapped allocation ports.`;
 if(process.env.BOT_VIDEO) await ctx.replyWithVideo(process.env.BOT_VIDEO,{caption}); else await say(ctx,caption);
 if(await gate(ctx)) await say(ctx,'Choose an action:',Markup.keyboard([['🚀 Install Panel'],['📚 Help']]).resize());
});
bot.hears('🔐 Authorize VPS',async ctx=>{if(!await gate(ctx))return;await closeSession(ctx.from.id);sessions.set(ctx.from.id,{step:'authHost',data:{}});await say(ctx,'Enter VPS HOST IP (public IPv4 address only):');});
bot.hears('📚 Help',async ctx=>{if(await gate(ctx))await say(ctx,'Press Install Panel, enter VPS SSH details, and the bot will reuse that one authenticated connection for the complete installation. SSH authorization retries for up to 60 seconds.\n\nRequirements: supported Ubuntu/Debian, root SSH access, and Docker-capable virtualization. Enter separate Panel and Wings domains, or use /skip at both prompts to use the VPS public IP over HTTP. Ports 80/443/2022 and selected game allocations must be reachable; conventional VPS nodes also need 8080/tcp reachable, while the Fly profile proxies public 443 to internal Wings 8080. Fly Machines have only three explicitly mapped game ports in this profile; use a conventional VPS for broad egg/game port coverage.');});
bot.hears('🚀 Install Panel',async ctx=>{if(!await gate(ctx))return;await closeSession(ctx.from.id);sessions.set(ctx.from.id,{step:'authHost',data:{}});await say(ctx,'🔐 VPS connection\nEnter your VPS public IPv4 address:');});
bot.action(/^panel_(ptero|pelican)$/,async ctx=>{await ctx.answerCbQuery();const s=sessions.get(ctx.from.id);if(!s||s.step!=='panelType')return;s.data.panelType=ctx.match[1];s.step='panelDomain';await say(ctx,prompts.panelDomain);});
const prompts={panelType:'Choose what to install on your authorized VPS:',panelDomain:'STEP 1/2 — Enter the PANEL domain (or VPS public IP). This is the website address users open. Send /skip to use the VPS IP: ',nodeDomain:'STEP 2/2 — Enter the WINGS domain/subdomain (for example node.example.com). It must be a separate DNS hostname for HTTPS and will be used for the Wings API. Send /skip only for a conventional VPS using its public IP: ',gamePorts:'FLY ALLOCATION SETUP — Enter the comma-separated game ports already exposed/mapped for this Fly machine in M•TOYIN CLOUD (example: 25565,19132). These become Node-1 allocations. Do not enter ports that Cloud has not mapped. Send /skip only if the machine supplies TOYIN_VPS_GAME_PORTS automatically: ',adminEmail:'Enter the Panel administrator email address (example: owoolaseun9@gmail.com):',adminUsername:'Enter Panel admin username:',adminPassword:'Enter Panel admin password:',confirmPassword:'Confirm the Panel admin password:'};
function isValidAdminEmail(input){const email=String(input||'').trim().toLowerCase();if(email.length>254||/\s/.test(email))return false;const parts=email.split('@');if(parts.length!==2)return false;const [local,domain]=parts;if(!local||local.length>64||!domain||domain.length>253||local.startsWith('.')||local.endsWith('.')||local.includes('..'))return false;if(!/^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+$/i.test(local))return false;const labels=domain.split('.');return labels.length>=2&&labels.every(label=>label.length>=1&&label.length<=63&&/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label))&&/^[a-z]{2,63}$/i.test(labels.at(-1));}
const fields=['panelDomain','nodeDomain','gamePorts','adminEmail','adminUsername','adminPassword','confirmPassword'];

function createLiveLog(ctx, chatId, messageId) {
 const lines=[]; let timer=null; let pending=Promise.resolve(); let finished=false;
 const clock=()=>new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Lagos',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(new Date());
 const render=()=>lines.slice(-3).join('\n');
 const edit=()=>{
  if(finished)return pending;
  const body=render().slice(0,3900);
  pending=pending.then(()=>ctx.telegram.editMessageText(chatId,messageId,undefined,body,{disable_web_page_preview:true}).catch(e=>{
   if(!/message is not modified/i.test(String(e?.description||e?.message||e))) console.error('Live log edit failed:',e?.description||e?.message||e);
  }));
  return pending;
 };
 const schedule=()=>{if(timer||finished)return;timer=setTimeout(()=>{timer=null;edit();},900);};
 return {
  push(line){
   const clean=String(line??'').replace(/[\x00-\x08\x0B\x0C\x0E-\x1F]/g,'').trim();
   if(!clean)return;
   lines.push(`[${clock()}] ${clean}`); if(lines.length>80)lines.splice(0,lines.length-80); schedule();
  },
  async flush(){if(timer){clearTimeout(timer);timer=null;} await edit();},
  async finish(message){
   if(timer){clearTimeout(timer);timer=null;} await edit(); finished=true;
   await pending;
   await ctx.telegram.editMessageText(chatId,messageId,undefined,`${message}\n\n📋 Installation log (last steps):\n${lines.slice(-3).join('\n')}`.slice(0,3900),{disable_web_page_preview:true}).catch(e=>console.error('Final status edit failed:',e?.description||e?.message||e));
  }
 };
}
bot.command('authorize',async ctx=>{if(!await gate(ctx))return;await closeSession(ctx.from.id);sessions.set(ctx.from.id,{step:'authHost',data:{}});await say(ctx,'Enter VPS HOST IP (public IPv4 address only):');});
bot.command('vps',async ctx=>{if(!await gate(ctx))return;const v=store.getVps(ctx.from.id);await say(ctx,v?`✅ Authorized VPS\nHost: ${v.host}\nSSH user: ${v.username}\nSSH port: ${v.port}\nUse /install to choose Pterodactyl or Pelican.\nUse /authorize to replace it or /revokevps to remove it.`:'No VPS authorized. Send /authorize.');});
bot.command('revokevps',async ctx=>{store.removeVps(ctx.from.id);sessions.delete(ctx.from.id);await say(ctx,'Saved VPS authorization removed.');});
bot.on('text',async ctx=>{
 const id=ctx.from.id, s=sessions.get(id);if(!s)return;
 if(!await gate(ctx))return;
 const step=s.step, value=ctx.message.text.trim();
 if(value==='/cancel'){await closeSession(id);await say(ctx,'Installation cancelled. Press 🚀 Install Panel to start again.');return;}
 if(value.startsWith('/') && value!=='/skip')return;
 if(step==='authHost'&&!/^\d{1,3}(?:\.\d{1,3}){3}$/.test(value)){await say(ctx,'Invalid HOST IP. Enter the VPS public IPv4 address, for example 203.0.113.10:');return;}
 if(step==='authHost'){const octets=value.split('.').map(Number);if(octets.some(n=>n>255)){await say(ctx,'Invalid IPv4 address. Enter the VPS HOST IP again:');return;}s.data.host=value;s.step='authPort';await say(ctx,'Enter SSH PORT. For your Fly machine use 2222 (sshd); for a standard VPS use 22. You can send /skip to use 2222:');return;}
 if(step==='authPort'){const n=value==='/skip'?2222:Number(value);if(!Number.isInteger(n)||n<1||n>65535){await say(ctx,'Enter a valid SSH port: 2222 for your Fly machine or 22 for a standard VPS.');return;}s.data.port=n;s.step='authUsername';await say(ctx,'Enter SSH USERNAME (root):');return;}
 if(step==='authUsername'){s.data.username=value;s.step='authPassword';await say(ctx,'Enter SSH PASSWORD for this VPS. It is used only for this live connection and is not saved.');return;}
 if(step==='authPassword'){s.data.password=value;const status=await say(ctx,'🔐 Connecting to VPS…');try{s.ssh=await connectSSH(s.data,line=>{console.log(`[VPS-AUTH ${new Date().toISOString()}] ${line}`);return ctx.telegram.editMessageText(ctx.chat.id,status.message_id,undefined,`🔐 VPS authorization\n${line}`).catch(e=>console.error('[VPS-AUTH] Telegram status update failed:',e?.message||e));});delete s.data.password;s.step='panelType';await ctx.telegram.editMessageText(ctx.chat.id,status.message_id,undefined,'✅ VPS SSH authentication successful.\n\nThis SAME connection will be used for the entire installation. Choose:',Markup.inlineKeyboard([[Markup.button.callback('Pterodactyl','panel_ptero'),Markup.button.callback('Pelican','panel_pelican')]]));}catch(e){await closeSession(id);await ctx.telegram.editMessageText(ctx.chat.id,status.message_id,undefined,`❌ VPS authorization failed\n${String(e.message||e).slice(0,1200)}\n\nPress 🚀 Install Panel to try again.`).catch(()=>{});}return;}
 if(step==='gamePorts'){
  if(value==='/skip') s.data.gamePorts='';
  else {
   const ports=value.split(',').map(x=>Number(x.trim()));
   if(!ports.length||ports.length>100||ports.some(p=>!Number.isInteger(p)||p<1025||p>65535)||new Set(ports).size!==ports.length){await say(ctx,'Invalid port list. Enter 1–100 unique ports between 1025 and 65535, separated by commas, or /skip if Cloud injects TOYIN_VPS_GAME_PORTS.');return;}
   s.data.gamePorts=ports.join(',');
  }
  s.step='adminEmail'; await say(ctx,prompts.adminEmail); return;
 }
 if(step==='adminEmail'){const email=value.trim().toLowerCase();if(!isValidAdminEmail(email)){await say(ctx,'That email does not look valid. Enter the complete address, for example owoolaseun9@gmail.com.');return;}s.data.adminEmail=email;s.step='adminUsername';await say(ctx,prompts.adminUsername);return;}
 if(step==='password')s.data.password=value;
 else if(step==='confirmPassword'){
  if(value!==s.data.adminPassword){await say(ctx,'Passwords do not match. Enter the Panel admin password again:');s.step='adminPassword';return;}
 }
 else s.data[step]=value;
 const i=fields.indexOf(step);
 if(i<fields.length-1){s.step=fields[i+1];await say(ctx,prompts[s.step]);return;}
 if(step==='confirmPassword'){
  const d=s.data;
  d.adminEmail=String(d.adminEmail??'').trim().toLowerCase();
  const validEndpoint=v=>/^\d{1,3}(?:\.\d{1,3}){3}$/.test(v)||/^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(v);
  for(const key of ['panelDomain','nodeDomain']){d[key]=String(d[key]||'').trim().replace(/^https?:\/\//i,'').replace(/\/$/,'').toLowerCase();if(!d[key]||d[key]==='/skip')d[key]=d.host;if(!validEndpoint(d[key])){await say(ctx,`Invalid ${key==='panelDomain'?'Panel':'Wings'} domain/IP. Enter a valid domain or public IPv4 address; use /skip for VPS IP.`);s.step=key;return;}if(/^\d{1,3}(?:\.\d{1,3}){3}$/.test(d[key])&&d[key].split('.').some(o=>Number(o)>255)){await say(ctx,'Invalid IPv4 address. Enter a valid domain or public IPv4.');s.step=key;return;}}
  const status=await say(ctx,'⏳ Preparing installation…');
  const liveLog=createLiveLog(ctx,id,status.message_id);
  try{
   liveLog.push('Installation request accepted.');
   const result=await provision(d,line=>liveLog.push(line),s.ssh);
   await liveLog.flush();
   if(result.panelOnly && result.panelType==='pelican'){
    await liveLog.finish(`✅ PELICAN PANEL DEPLOYED\n🌐 ${result.panelUrl}\n\n⚠️ Wings/node is not configured yet. Create the admin account at the installer page, then create a node and apply its generated Wings configuration. This run does not claim game-server hosting is ready.`);
   } else if(result.panelOnly){
    const wingsStatus=result.panelOnlyReason
      ? `⚠️ WINGS NOT ENABLED\n${result.panelOnlyReason}`
      : '⚠️ WINGS NOT ENABLED\nThe live Docker/Wings capability checks did not all pass. The Panel is installed, but no node, allocations or game-server hosting readiness is claimed.';
    await liveLog.finish(`✅ PTERODACTYL PANEL INSTALLED\n🌐 ${result.panelUrl}\n👤 Username: ${d.adminUsername}\n🔐 Password: (the password you entered)\n💾 Panel files and database: persistent /data\n🧩 PHP, Composer, MariaDB, Redis, Nginx and queue worker verified\n\n${wingsStatus}`);
   } else {
    const flyNote=result.wingsServiceManager==='Supervisor'?'\n\n⚠️ Fly limitation: only the ports explicitly mapped in M•TOYIN CLOUD are reachable. Confirm each required TCP/UDP mapping in Cloud; SFTP 2022 also needs its own external mapping.':'';
    await liveLog.finish(`✅ PANEL AND NODE PROVISIONED\n🌐 ${result.panelUrl}\nNode: ${result.nodeName||'Node-1'} (ID ${result.nodeId})\nNode domain: ${result.nodeDomain}\nAllocations: TCP/UDP ${result.allocationRanges?.join(', ')||'not configured'}\nWings service: active (${result.wingsServiceManager||'systemd'})\nOfficial repository eggs imported: ${result.eggsImported||0}
Bots nest: Python Engine + NODE JS imported automatically\n\n⚠️ A real game-server deployment and external Panel-to-Wings heartbeat/control test are still required before production hosting.${flyNote}`);
   }
   // SSH lifecycle is owned by the session; close once in finally.
  }catch(e){
   await liveLog.flush();
   const reason=String(e?.message||e||'Unknown error');
   await liveLog.finish(`❌ INSTALLATION FAILED\n${reason.slice(0,2200)}\n\nNo success status was issued.`);
  }
  finally{await closeSession(id);}
 }
});
bot.command('install',async ctx=>{if(!await gate(ctx))return;await closeSession(ctx.from.id);sessions.set(ctx.from.id,{step:'authHost',data:{}});await say(ctx,'🔐 VPS connection\nEnter your VPS public IPv4 address:');});
bot.command('ownermenu',async ctx=>{
 if(!isOwner(ctx.from.id))return;
 await say(ctx,'OWNER MENU\n/adduser <telegram_id> <hours|days|months|years> <amount>\n/deluser <telegram_id>\n/ban <telegram_id>\n/unban <telegram_id>\n/users\n/exemptadd @channel | Display Name\n/exemptdel @channel\n/exempts\n/stats\n/broadcast (reply to a message)\n/authorize — start a one-session SSH installation flow');
});
bot.command('adduser',async ctx=>{if(!isOwner(ctx.from.id))return;const [id,unit,n]=ctx.message.text.split(/\s+/).slice(1);const mult={hours:36e5,days:864e5,months:30*864e5,years:365*864e5}[unit];if(!id||!mult||!/^\d+$/.test(n||''))return say(ctx,'Usage: /adduser ID hours|days|months|years amount');store.addUser(id,Date.now()+mult*Number(n));say(ctx,'✅ User access added.');});
bot.command('deluser',ctx=>{if(!isOwner(ctx.from.id))return;store.removeUser(ctx.message.text.split(/\s+/)[1]);say(ctx,'User access removed.');});
bot.command('ban',ctx=>{if(!isOwner(ctx.from.id))return;store.ban(ctx.message.text.split(/\s+/)[1]);say(ctx,'User banned.');});
bot.command('unban',ctx=>{if(!isOwner(ctx.from.id))return;store.unban(ctx.message.text.split(/\s+/)[1]);say(ctx,'User unbanned.');});
bot.command('users',ctx=>{if(!isOwner(ctx.from.id))return;const u=store.all().users;say(ctx,Object.entries(u).map(([id,x])=>`${id} — ${new Date(x.until).toISOString()}`).join('\n')||'No approved users.');});
bot.command('exemptadd',async ctx=>{if(!isOwner(ctx.from.id))return;const raw=ctx.message.text.replace(/^\/exemptadd\s*/,'');const [channel,name]=raw.split('|').map(x=>x.trim());if(!channel||!name)return say(ctx,'Usage: /exemptadd @channel | Display Name');try{const m=await ctx.telegram.getChatMember(channel,ctx.botInfo.id);if(!['administrator','creator'].includes(m.status))return say(ctx,'Bot must be admin in that channel.');store.addExempt(channel,name);say(ctx,'Exempt channel added.');}catch{say(ctx,'Cannot verify channel. Check username and bot admin permissions.');}});
bot.command('exemptdel',ctx=>{if(!isOwner(ctx.from.id))return;store.removeExempt(ctx.message.text.split(/\s+/)[1]);say(ctx,'Exempt channel removed.');});
bot.command('exempts',ctx=>{if(!isOwner(ctx.from.id))return;say(ctx,store.all().exempt.map(x=>`${x.channel} | ${x.name}`).join('\n')||'No exempt channels.');});
bot.command('stats',ctx=>{if(!isOwner(ctx.from.id))return;const d=store.all();say(ctx,`Users: ${Object.keys(d.users).length}\nBans: ${Object.keys(d.bans).length}\nExempt channels: ${d.exempt.length}`);});
bot.command('broadcast',async ctx=>{if(!isOwner(ctx.from.id))return;const msg=ctx.message.reply_to_message;if(!msg)return say(ctx,'Reply to a message with /broadcast.');let sent=0,failed=0;for(const id of Object.keys(store.all().users)){try{await ctx.telegram.copyMessage(id,ctx.chat.id,msg.message_id);sent++;}catch{failed++;}}say(ctx,`Broadcast finished. Sent: ${sent}; failed: ${failed}.`);});
bot.catch(e=>console.error('Bot error:',e));
bot.launch().then(()=>console.log(`${process.env.BOT_NAME} running`));
process.once('SIGINT',()=>bot.stop('SIGINT'));process.once('SIGTERM',()=>bot.stop('SIGTERM'));
