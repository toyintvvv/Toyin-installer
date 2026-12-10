require('dotenv').config();
const { Telegraf, Markup } = require('telegraf');
const store=require('./store');
const {provision,exec,panelRequest}=require('./installer');
const fs=require('node:fs');
const path=require('node:path');
const token=process.env.BOT_TOKEN;
if(!token||token==='PASTE_NEW_BOT_TOKEN_HERE') throw new Error('Set a NEW BOT_TOKEN in .env. Revoke any token previously shared in chat with @BotFather.');
const bot=new Telegraf(token);
const owner=String(process.env.OWNER_ID);
const sessions=new Map();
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
 const caption=`${process.env.BOT_NAME||'TOYIN PANEL INSTALLER'}\n\nInstall Pterodactyl or Pelican on a supported Ubuntu/Debian VPS.`;
 if(process.env.BOT_VIDEO) await ctx.replyWithVideo(process.env.BOT_VIDEO,{caption}); else await say(ctx,caption);
 if(await gate(ctx)) await say(ctx,'Choose an action:',Markup.keyboard([['🚀 Install Panel'],['📚 Help']]).resize());
});
bot.hears('📚 Help',async ctx=>{if(await gate(ctx))await say(ctx,'Requirements: supported Ubuntu 22.04/24.04 or Debian 11–13, root SSH access, 2 GB RAM minimum (4 GB recommended), 12 GB free disk, public DNS A records for panel and node domains, and Docker-capable virtualization. Ports 80/443/8080/2022 and your game allocation range must be reachable.');});
bot.hears('🚀 Install Panel',async ctx=>{if(!await gate(ctx))return;sessions.set(ctx.from.id,{step:'panelType',data:{}});await say(ctx,prompts.panelType,Markup.inlineKeyboard([[Markup.button.callback('Pterodactyl','panel_ptero'),Markup.button.callback('Pelican','panel_pelican')]]));});
bot.action(/^panel_(ptero|pelican)$/,async ctx=>{await ctx.answerCbQuery();const s=sessions.get(ctx.from.id);if(!s||s.step!=='panelType')return;s.data.panelType=ctx.match[1];s.step='host';await say(ctx,prompts.host);});
const prompts={panelType:'Choose your Panel:',host:'Enter VPS public IP address or hostname:',port:'Enter SSH port (usually 22):',username:'Enter SSH username (must be root):',password:'Enter SSH password:',panelDomain:'Enter panel domain (example: panel.example.com):',nodeDomain:'Enter node subdomain (example: node1.example.com):',adminEmail:'Enter admin email (example: name@example.com):',adminUsername:'Enter Panel admin username:',adminPassword:'Enter Panel admin password:',confirmPassword:'Confirm the Panel admin password:'};
const fields=['host','port','username','password','panelDomain','nodeDomain','adminEmail','adminUsername','adminPassword','confirmPassword'];

function createLiveLog(ctx, chatId, messageId) {
 const lines=[]; let timer=null; let pending=Promise.resolve(); let finished=false;
 const clock=()=>new Intl.DateTimeFormat('en-GB',{timeZone:'Africa/Lagos',hour:'2-digit',minute:'2-digit',second:'2-digit',hour12:false}).format(new Date());
 const render=()=>`🛠 TOYIN VPS PTERO INSTALLER\n━━━━━━━━━━━━━━━━━━\n${lines.slice(-32).join('\n')}\n━━━━━━━━━━━━━━━━━━\n⏱ Live installation logs • WAT`;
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
   await ctx.telegram.editMessageText(chatId,messageId,undefined,`${message}\n\n📋 Installation log (last steps):\n${lines.slice(-12).join('\n')}`.slice(0,3900),{disable_web_page_preview:true}).catch(e=>console.error('Final status edit failed:',e?.description||e?.message||e));
  }
 };
}
bot.on('text',async ctx=>{
 const id=ctx.from.id, s=sessions.get(id);if(!s)return;
 if(!await gate(ctx))return;
 const step=s.step, value=ctx.message.text.trim();
 if(value==='/install'){sessions.set(id,{step:'host',data:{}});await say(ctx,prompts.host);return;}
 if(value==='/cancel'){sessions.delete(id);await say(ctx,'Installation cancelled. Send /install to start again.');return;}
 if(value.startsWith('/'))return;
 if(step==='host'&&!/^[a-z0-9.-]+$/i.test(value)){await say(ctx,'Invalid host/IP. Try again.');return;}
 if(step==='port'&&(!/^\d{1,5}$/.test(value)||+value<1||+value>65535)){await say(ctx,'Enter a valid TCP port.');return;}
 if(step==='username'&&value!=='root'){await say(ctx,'Root SSH is required for system provisioning. Enter root.');return;}
 if(step==='password')s.data.password=value;
 else if(step==='confirmPassword'){
  if(value!==s.data.adminPassword){await say(ctx,'Passwords do not match. Enter the Panel admin password again:');s.step='adminPassword';return;}
 }
 else s.data[step]=value;
 const i=fields.indexOf(step);
 if(i<fields.length-1){s.step=fields[i+1];await say(ctx,prompts[s.step]);return;}
 if(step==='confirmPassword'){
  const d=s.data;
  d.adminEmail=String(d.adminEmail??'').trim();
  const emailMatch=d.adminEmail.match(/^([^\s@]+)@([^\s@]+)$/);
  const validEmail=!!emailMatch && emailMatch[1].length<=64 && emailMatch[2].length<=253 && emailMatch[2].includes('.') && emailMatch[2].split('.').every(label=>/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/i.test(label)) && !emailMatch[1].startsWith('.') && !emailMatch[1].endsWith('.') && !emailMatch[1].includes('..');
  if(!validEmail){s.step='adminEmail';await say(ctx,'That email address is not valid. Please enter your full email, for example owoolaseun9@gmail.com.');return;}
  if(!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(d.panelDomain)||!/^[a-z0-9.-]+\.[a-z]{2,}$/i.test(d.nodeDomain)){await say(ctx,'Use valid fully-qualified domains. Restart with /install.');sessions.delete(id);return;}
  const status=await say(ctx,'⏳ Preparing installation…');
  const liveLog=createLiveLog(ctx,id,status.message_id);
  try{
   liveLog.push('Installation request accepted.');
   const result=await provision(d,line=>liveLog.push(line));
   await liveLog.flush();
   if(result.panelOnly && result.panelType==='pelican'){
    await liveLog.finish(`✅ PELICAN PANEL DEPLOYED\n🌐 ${result.panelUrl}\n\n⚠️ Wings/node is not configured yet. Create the admin account at the installer page, then create a node and apply its generated Wings configuration. This run does not claim game-server hosting is ready.`);
   } else if(result.panelOnly){
    await liveLog.finish(`✅ PTERODACTYL PANEL INSTALLED\n🌐 ${result.panelUrl}\n👤 Username: ${d.adminUsername}\n🔐 Password: (the password you entered)\n💾 Panel files and database: persistent /data\n🧩 PHP, Composer, MariaDB, Redis, Nginx and queue worker verified\n\n⚠️ WINGS NOT INSTALLED\nThis Fly.io Machine does not expose a host Docker daemon or the kernel privileges Wings needs. The Panel is installed, but Node-1, allocations and eggs have not been provisioned. No full Panel + Wings success is being claimed.`);
   } else {
    await liveLog.finish(`✅ PANEL AND NODE PROVISIONED\n🌐 ${result.panelUrl}\nNode: Node-1 (ID ${result.nodeId})\nNode domain: ${result.nodeDomain}\nAllocations: 901 (3000–3900)\nWings service: active\n\n⚠️ Python Engine and NODE JS egg import and end-to-end Wings heartbeat verification are not yet implemented in this build.`);
   }
   result.ssh.end();
  }catch(e){
   await liveLog.flush();
   const reason=String(e?.message||e||'Unknown error');
   await liveLog.finish(`❌ INSTALLATION FAILED\n${reason.slice(0,2200)}\n\nNo success status was issued.`);
  }
  finally{sessions.delete(id);}
 }
});
bot.command('install',async ctx=>{if(await gate(ctx)){sessions.set(ctx.from.id,{step:'panelType',data:{}});await say(ctx,prompts.panelType,Markup.inlineKeyboard([[Markup.button.callback('Pterodactyl','panel_ptero'),Markup.button.callback('Pelican','panel_pelican')]]));}});
bot.command('ownermenu',async ctx=>{
 if(!isOwner(ctx.from.id))return;
 await say(ctx,'OWNER MENU\n/adduser <telegram_id> <hours|days|months|years> <amount>\n/deluser <telegram_id>\n/ban <telegram_id>\n/unban <telegram_id>\n/users\n/exemptadd @channel | Display Name\n/exemptdel @channel\n/exempts\n/stats\n/broadcast (reply to a message)');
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
