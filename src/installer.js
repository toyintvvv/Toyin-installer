const { Client } = require('ssh2');
const dns = require('node:dns').promises;
const net = require('node:net');
const https = require('node:https');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const sshLifecycle = new WeakMap();

async function connectSSH(c, log=()=>{}) {
  const host=String(c.host||'').trim().replace(/^ssh:\/\//i,'').replace(/\/$/,'');
  const port=Number(c.port || 22);
  const username=String(c.username || 'root').trim();
  if(!host) throw new Error('SSH host is empty.');
  if(!Number.isInteger(port)||port<1||port>65535) throw new Error('Invalid SSH port.');
  if(!username) throw new Error('SSH username is empty.');
  if(!c.password && !c.privateKey) throw new Error('SSH password or private key is required.');

  const deadline=Date.now()+60000;
  let attempt=0, lastError='No SSH attempt completed';
  const emit=message=>{
    const line=String(message);
    console.log(`[SSH ${new Date().toISOString()}] ${line}`);
    try { log(line); } catch {}
  };
  const fingerprint=key=>'SHA256:'+crypto.createHash('sha256').update(key).digest('base64').replace(/=+$/,'');
  emit(`Starting direct SSH connection to ${username}@${host}:${port} (60-second limit)…`);

  while(Date.now()<deadline) {
    attempt++;
    let client;
    try {
      const remaining=deadline-Date.now();
      const readyTimeout=Math.max(1000,Math.min(15000,remaining));
      const conn=await new Promise((resolve,reject)=>{
        client=new Client();
        let settled=false;
        let sawBanner=false;
        const timer=setTimeout(()=>{
          if(settled)return;
          settled=true;
          client.end();
          reject(new Error(sawBanner
            ? 'SSH authentication/handshake timed out after receiving the server banner'
            : 'SSH timed out before receiving the server identification banner'));
        },readyTimeout+1000);
        const fail=err=>{
          if(settled)return;
          settled=true;
          clearTimeout(timer);
          reject(err instanceof Error?err:new Error(String(err)));
        };
        client.once('banner',banner=>{sawBanner=true;emit(`Attempt ${attempt}: SSH server banner received: ${String(banner||'').trim().slice(0,180)}`);});
        client.once('handshake',negotiated=>{
          const safe={kex:negotiated?.kex,serverHostKey:negotiated?.serverHostKey,cs:negotiated?.cs, sc:negotiated?.sc};
          emit(`Attempt ${attempt}: SSH key exchange completed (${JSON.stringify(safe)})`);
        });
        client.once('ready',()=>emit(`Attempt ${attempt}: SSH authentication completed; client is ready.`));
        client.on('keyboard-interactive',(name,instructions,instructionsLang,prompts,finish)=>{
          const answers=[];
          for(const prompt of prompts) {
            if(/password|passphrase/i.test(String(prompt.prompt||''))) {
              answers.push(c.password || c.passphrase || '');
            } else {
              fail(new Error(`Unsupported SSH interactive challenge: ${String(prompt.prompt||'').slice(0,120)}`));
              return;
            }
          }
          finish(answers);
        });
        client.once('ready',()=>{
          if(settled)return;
          settled=true;
          clearTimeout(timer);
          resolve(client);
        });
        client.once('error',err=>{emit(`Attempt ${attempt}: SSH client error: ${String(err?.message||err)}`);fail(err);});
        client.once('close',()=>{emit(`Attempt ${attempt}: SSH connection closed (server banner ${sawBanner?'received':'not received'}).`);fail(new Error(sawBanner
          ? 'SSH connection closed before authentication completed'
          : 'SSH connection closed before the SSH banner was received'));});

        const options={
          host, port, username,
          readyTimeout,
          tryKeyboard:true,
          keepaliveInterval:10000,
          keepaliveCountMax:3,
          agentForward:false,
          hostVerifier:key=>{
            const fp=fingerprint(key);
            if(c.hostKeySha256 && c.hostKeySha256!==fp) {
              lastError='SSH host key changed; refusing possible man-in-the-middle connection.';
              return false;
            }
            c.hostKeySha256=fp;
            return true;
          }
        };
        if(c.privateKey) {
          options.privateKey=Buffer.isBuffer(c.privateKey)?c.privateKey:Buffer.from(String(c.privateKey).replace(/\\n/g,'\n'));
          if(c.passphrase) options.passphrase=c.passphrase;
        } else {
          options.password=c.password;
        }
        // Match the reference installer's authorization model: let ssh2 create,
        // negotiate and authenticate the SSH connection itself. No preliminary
        // net.connect probe or second socket is used.
        client.connect(options);
      });
      const lifecycle = { closed: false, reason: '', pending: new Set(), authenticatedAt: Date.now() };
      sshLifecycle.set(conn, lifecycle);
      conn.on('close', () => {
        lifecycle.closed = true;
        lifecycle.reason = 'The authenticated SSH connection closed unexpectedly while the installation was running.';
        emit(`Authenticated SSH connection closed; ${lifecycle.pending.size} active command(s) will be failed. No reconnect will be attempted.`);
        for (const rejectPending of [...lifecycle.pending]) rejectPending(new Error(lifecycle.reason));
        lifecycle.pending.clear();
      });
      conn.on('error', err => {
        lifecycle.closed = true;
        lifecycle.reason = `Authenticated SSH connection error: ${String(err?.message || err)}`;
        emit(lifecycle.reason);
        for (const rejectPending of [...lifecycle.pending]) rejectPending(new Error(lifecycle.reason));
        lifecycle.pending.clear();
      });
      emit('SSH authentication successful; one authenticated SSH client is now assigned to this installation session.');
      return conn;
    } catch(e) {
      if(client) { try { client.end(); } catch {} }
      lastError=String(e?.message||e);
      if(/authentication|all configured authentication methods failed|permission denied|unable to authenticate|unsupported ssh interactive challenge/i.test(lastError)) {
        throw new Error(`SSH authentication failed for ${username}@${host}:${port}. Verify the root password or private key and confirm that this account permits SSH login. (${lastError})`);
      }
      if(/host key changed/i.test(lastError)) throw new Error(lastError);
      if(Date.now()>=deadline) break;
      emit(`Direct SSH attempt ${attempt} failed: ${lastError}. Retrying…`);
      await new Promise(r=>setTimeout(r,Math.min(1200,Math.max(0,deadline-Date.now()))));
    }
  }
  throw new Error(`SSH connection to ${host}:${port} did not become ready within 60 seconds. Last error: ${lastError}. The bot used ssh2 direct connection/authentication, without a separate TCP probe.`);
}
function exec(conn, command, onLine=()=>{}) {
  const lifecycle = sshLifecycle.get(conn);
  if (!conn || typeof conn.exec !== 'function') {
    return Promise.reject(new Error('Missing authenticated SSH connection. Refusing to create another connection.'));
  }
  if (lifecycle?.closed || conn._sock?.destroyed || conn._sock?.writable === false) {
    return Promise.reject(new Error(lifecycle?.reason || 'The original authenticated SSH connection is no longer available. Refusing to reconnect.'));
  }
  return new Promise((resolve,reject)=>{
    let settled=false, out='', error='', streamRef=null;
    const finish=(err,value)=>{
      if(settled)return;
      settled=true;
      if(lifecycle) lifecycle.pending.delete(failFromConnection);
      if(err) reject(err); else resolve(value);
    };
    const failFromConnection=err=>{
      try { streamRef?.close?.(); } catch {}
      finish(err instanceof Error?err:new Error(String(err)));
    };
    if(lifecycle) lifecycle.pending.add(failFromConnection);
    try {
      conn.exec(command,{pty:false},(err,stream)=>{
        if(settled)return;
        if(err)return finish(err);
        if(lifecycle?.closed || conn._sock?.destroyed || conn._sock?.writable===false) {
          return finish(new Error(lifecycle?.reason || 'SSH disconnected before the remote command could start.'));
        }
        streamRef=stream;
        stream.on('data',d=>{out+=d.toString();d.toString().split(/\r?\n/).filter(Boolean).forEach(onLine)});
        stream.stderr.on('data',d=>{error+=d.toString();d.toString().split(/\r?\n/).filter(Boolean).forEach(x=>onLine(`⚠️ ${x}`))});
        stream.once('error',e=>finish(new Error(`SSH command stream error: ${e?.message||e}`)));
        stream.once('close',code=>code===0?finish(null,out):finish(new Error(`Remote command failed (${code}): ${error.slice(-1200)||out.slice(-1200)}`)));
      });
    } catch(e) { finish(e); }
  });
}

function getAllocationRanges(flyProfile=false, remoteFlyPorts='', requestedFlyPorts='') {
  if(flyProfile){
    // Bot-hosting allocations: create the requested range automatically.
    // Public inbound reachability is a separate Fly networking configuration.
    return [{start:3000,end:3900,text:'3000-3900'}];
  }
  const legacyStart=process.env.DEFAULT_ALLOCATION_START, legacyEnd=process.env.DEFAULT_ALLOCATION_END;
  const raw=(legacyStart||legacyEnd)?`${legacyStart||3000}-${legacyEnd||legacyStart||3900}`:(process.env.DEFAULT_ALLOCATION_RANGES||'3000-3900,19132-19133,2456-2458,25565,27015-27030,28015-28016,7777-7780');
  const ranges=raw.split(',').map(x=>x.trim()).filter(Boolean).map(x=>{const m=x.match(/^(\d+)(?:-(\d+))?$/);if(!m)throw new Error(`Invalid allocation range: ${x}`);const start=Number(m[1]),end=Number(m[2]||m[1]);if(!Number.isInteger(start)||!Number.isInteger(end)||start<1025||end>65535||end<start||end-start>999)throw new Error(`Invalid allocation range: ${x}`);return {start,end,text:start===end?String(start):`${start}-${end}`};});
  if(!ranges.length) throw new Error('At least one allocation range is required.');
  const sorted=[...ranges].sort((a,b)=>a.start-b.start);
  for(let i=1;i<sorted.length;i++) if(sorted[i].start<=sorted[i-1].end) throw new Error('Allocation ranges must not overlap.');
  return ranges;
}

const q = s => `'${String(s).replace(/'/g,"'\\''")}'`;
async function runPanelPhp(ssh, phpSource) {
  // Execute a real PHP file rather than nested php -r/eval. Base64 transports
  // namespace separators and quotes without shell/JavaScript escaping damage.
  const payload = Buffer.from(`<?php\n${phpSource}\n`).toString('base64');
  const remote = `set -Eeuo pipefail
cd /var/www/pterodactyl
tmp=$(mktemp /tmp/toyin-panel-php.XXXXXX.php)
trap 'rm -f "$tmp"' EXIT
printf %s ${q(payload)} | base64 -d > "$tmp"
chmod 600 "$tmp"
php "$tmp"
`;
  return (await exec(ssh, `bash -lc ${q(remote)}`, () => {})).trim();
}

async function checkDns(domain, host, log=()=>{}) {
  if(net.isIP(domain)) return [domain];
  const records=await dns.resolve4(domain).catch(()=>[]);
  if(!records.length) { log(`⚠️ DNS for ${domain} is not resolving yet. Continuing with the supplied hostname; public HTTPS/Panel-to-Wings connectivity will work after its A record points to ${host}.`); return []; }
  return records;
}
function endpointScheme(value){return net.isIP(String(value||'')) ? 'http' : 'https';}
function endpointUrl(value, scheme=endpointScheme(value)){return `${scheme}://${value}`;}
function validEndpoint(value){return net.isIP(value)!==0 || /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/i.test(String(value||''));}

async function getInboundIPv4(host) {
  if(net.isIP(host)===4) return host;
  const records=await dns.resolve4(host).catch(()=>[]);
  if(records.length) return records[0];
  throw new Error('Cannot safely determine the VPS inbound IPv4 address. Enter the actual public IPv4 address in the SSH Host field; an outbound ipify address may be different.');
}
async function panelRequest(base, token, method, route, body) {
  const api=typeof base==='string'?{url:base}:base;
  const url=new URL(`/api/application${route}`,api.url);
  return new Promise((resolve,reject)=>{
    const transport=url.protocol==='http:'?http:https;
    const headers={Authorization:`Bearer ${token}`,'Content-Type':'application/json','Accept':'Application/vnd.pterodactyl.v1+json, application/json','Host':api.hostHeader||url.host};
    const options={method,headers};
    if(url.protocol==='https:' && url.hostname==='127.0.0.1'){options.rejectUnauthorized=false;if(api.servername)options.servername=api.servername;}
    const req=transport.request(url,options,res=>{
      let raw='';res.on('data',d=>raw+=d);res.on('end',()=>{
        let parsed={};try{parsed=raw?JSON.parse(raw):{}}catch{}
        if(res.statusCode<200||res.statusCode>=300) return reject(new Error(`Panel API ${method} ${route}: HTTP ${res.statusCode} ${raw.slice(0,700)}`));
        resolve(parsed);
      });
    }); req.on('error',reject); if(body)req.write(JSON.stringify(body));req.end();
  });
}
async function panelGetAll(base, token, route) {
  const rows=[]; let page=1, pages=1;
  do {
    const sep=route.includes('?')?'&':'?';
    const result=await panelRequest(base,token,'GET',`${route}${sep}per_page=100&page=${page}`,null);
    rows.push(...(result.data||[]));
    pages=Math.max(1,Number(result.meta?.pagination?.total_pages||1));
    page++;
  } while(page<=pages && page<=100);
  return rows;
}
function missingAllocationSpecs(ranges, existingPorts) {
  const missing=[];
  for(const range of ranges){
    const absent=[];
    for(let port=range.start;port<=range.end;port++) if(!existingPorts.has(String(port))) absent.push(port);
    if(!absent.length) continue;
    if(absent.length===range.end-range.start+1) missing.push(range.text);
    else missing.push(...absent.map(String));
  }
  return missing;
}
async function provisionFlyPanel(c, ssh, pre, log) {
  if (net.isIP(c.nodeDomain) || c.nodeDomain === c.panelDomain) throw new Error('Fly Wings requires its own separate DNS hostname (for example node.example.com), different from the Panel hostname, so HTTPS can be routed to the Wings reverse proxy.');
  if(!pre.includes('DATA_MOUNT=yes')) throw new Error('Persistent /data volume is not mounted. Refusing to install the Panel or Docker data on ephemeral storage. Attach a persistent Fly volume at /data and retry.');
  await checkDns(c.nodeDomain,c.host,log);
  log('Detected a Fly Machine. Preparing the Ubuntu 22.04/24.04 runtime without relying on systemd…');
  const bootstrap = `set -Eeuo pipefail
export DEBIAN_FRONTEND=noninteractive
mkdir -p /data/mysql /data/redis /data/docker /data/wings/volumes /data/wings/logs /data/wings/archives /data/wings/backups /data/wings/tmp /run/mysqld
# Prevent package post-install scripts from trying to start systemd services in this non-systemd image.
POLICY_CREATED=0
if [ ! -e /usr/sbin/policy-rc.d ]; then printf '#!/bin/sh\nexit 101\n' >/usr/sbin/policy-rc.d; chmod 755 /usr/sbin/policy-rc.d; POLICY_CREATED=1; fi
apt-get update
# Ubuntu 22.04 does not provide PHP 8.3 in its default archive; add Ondrej PHP only when needed.
if ! apt-cache policy php8.3-fpm 2>/dev/null | grep -Eq 'Candidate: [^ (]'; then add-apt-repository -y ppa:ondrej/php; apt-get update; fi
apt-get install -y --no-install-recommends ca-certificates curl gnupg lsb-release software-properties-common supervisor nginx mariadb-server redis-server cron docker.io containerd runc php8.3-fpm php8.3-cli php8.3-common php8.3-mysql php8.3-gd php8.3-mbstring php8.3-bcmath php8.3-xml php8.3-curl php8.3-zip php8.3-intl php8.3-sqlite3 composer certbot python3-certbot-nginx python3-yaml
if [ "$POLICY_CREATED" = 1 ]; then rm -f /usr/sbin/policy-rc.d; fi
# Keep MariaDB data on the attached persistent volume.
if [ -d /var/lib/mysql ] && [ ! -L /var/lib/mysql ] && [ -n "$(ls -A /var/lib/mysql 2>/dev/null || true)" ] && [ ! -d /data/mysql/mysql ]; then cp -a /var/lib/mysql/. /data/mysql/; fi
if [ -e /var/lib/mysql ] && [ ! -L /var/lib/mysql ]; then rm -rf /var/lib/mysql; fi
ln -sfn /data/mysql /var/lib/mysql
chown -R mysql:mysql /data/mysql
if [ ! -d /data/mysql/mysql ]; then mariadb-install-db --user=mysql --datadir=/data/mysql --skip-test-db >/tmp/toyin-mariadb-init.log 2>&1; fi
# Redis persistence is also placed on /data.
mkdir -p /data/redis; chown -R redis:redis /data/redis
# Configure Supervisor-managed daemons; systemd is deliberately not used inside Fly Machines.
mkdir -p /etc/supervisor/conf.d
# Add only missing Supervisor programs; preserve existing image-managed processes such as redis and sshd.
if ! supervisorctl status mariadb 2>/dev/null | grep -q '^mariadb[[:space:]]'; then cat >/etc/supervisor/conf.d/toyin-mariadb.conf <<'SUP'
[program:mariadb]
command=/usr/sbin/mariadbd --user=mysql --datadir=/data/mysql --console
autostart=true
autorestart=true
startsecs=8
startretries=10
stopasgroup=true
killasgroup=true
stdout_logfile=/data/logs/pteroq.log
stdout_logfile_maxbytes=10MB
stdout_logfile_backups=2
stderr_logfile=/data/logs/pteroq-error.log
stderr_logfile_maxbytes=10MB
stderr_logfile_backups=2
SUP
fi
if ! supervisorctl status redis 2>/dev/null | grep -q '^redis[[:space:]]'; then cat >/etc/supervisor/conf.d/toyin-redis.conf <<'SUP'
[program:redis]
command=/usr/bin/redis-server /etc/redis/redis.conf --daemonize no --dir /data/redis --appendonly yes
autostart=true
autorestart=true
startsecs=3
stdout_logfile=/data/logs/pteroq.log
stdout_logfile_maxbytes=10MB
stdout_logfile_backups=2
stderr_logfile=/data/logs/pteroq-error.log
stderr_logfile_maxbytes=10MB
stderr_logfile_backups=2
SUP
fi
if ! supervisorctl status nginx 2>/dev/null | grep -q '^nginx[[:space:]]'; then cat >/etc/supervisor/conf.d/toyin-nginx.conf <<'SUP'
[program:nginx]
command=/usr/sbin/nginx -g 'daemon off;'
autostart=true
autorestart=true
startsecs=2
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
fi
if ! supervisorctl status php-fpm 2>/dev/null | grep -q '^php-fpm[[:space:]]'; then cat >/etc/supervisor/conf.d/toyin-php-fpm.conf <<'SUP'
[program:php-fpm]
command=/usr/sbin/php-fpm8.3 --nodaemonize
autostart=true
autorestart=true
startsecs=2
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
fi
if ! supervisorctl status dockerd 2>/dev/null | grep -q '^dockerd[[:space:]]'; then cat >/etc/supervisor/conf.d/toyin-dockerd.conf <<'SUP'
[program:dockerd]
command=/usr/bin/dockerd --host=unix:///var/run/docker.sock --data-root=/data/docker --exec-root=/run/docker --pidfile=/run/docker.pid
autostart=true
autorestart=true
startsecs=10
startretries=3
stopasgroup=true
killasgroup=true
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
fi
# Fly nested Docker needs explicit outbound NAT. Standard VPS Docker networking is not altered.
cat >/usr/local/sbin/toyin-docker-network.sh <<'NET'
#!/bin/bash
set -Eeuo pipefail
if ! { [ -n "\${FLY_APP_NAME:-}" ] || grep -qa '/fly/init' /proc/1/cmdline 2>/dev/null; }; then exit 0; fi
command -v docker >/dev/null 2>&1 || exit 0
command -v iptables >/dev/null 2>&1 || { echo 'iptables is required for Fly Docker NAT'; exit 1; }
UPLINK=$(ip -4 route show default 2>/dev/null | awk 'NR==1 {for(i=1;i<=NF;i++) if($i=="dev"){print $(i+1); exit}}')
[ -n "$UPLINK" ] || { echo 'No IPv4 default-route interface found'; exit 1; }
sysctl -w net.ipv4.ip_forward=1 >/dev/null
FOUND=0
for attempt in $(seq 1 15); do
  IDS=$(docker network ls -q 2>/dev/null || true)
  if [ -n "$IDS" ]; then
    while IFS= read -r ID; do
      [ -n "$ID" ] || continue
      SUBNETS=$(docker network inspect -f '{{range .IPAM.Config}}{{.Subnet}} {{end}}' "$ID" 2>/dev/null || true)
      for SUBNET in $SUBNETS; do
        case "$SUBNET" in *.*/*)
          iptables -t nat -C POSTROUTING -s "$SUBNET" -o "$UPLINK" -j MASQUERADE 2>/dev/null || iptables -t nat -A POSTROUTING -s "$SUBNET" -o "$UPLINK" -j MASQUERADE
          iptables -C FORWARD -s "$SUBNET" -o "$UPLINK" -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -s "$SUBNET" -o "$UPLINK" -j ACCEPT
          iptables -C FORWARD -d "$SUBNET" -i "$UPLINK" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT 2>/dev/null || iptables -I FORWARD 1 -d "$SUBNET" -i "$UPLINK" -m conntrack --ctstate RELATED,ESTABLISHED -j ACCEPT
          FOUND=$((FOUND+1))
        esac
      done
    done <<EOF
$IDS
EOF
  fi
  [ "$FOUND" -gt 0 ] && break
  sleep 2
done
[ "$FOUND" -gt 0 ] || { echo 'No Docker IPv4 bridge subnet found'; exit 1; }
echo "Toyin Fly Docker NAT configured: $FOUND subnet(s) via $UPLINK."
NET
chmod 755 /usr/local/sbin/toyin-docker-network.sh
cat >/etc/supervisor/conf.d/toyin-docker-network.conf <<'SUP'
[program:toyin-docker-network]
command=/usr/local/sbin/toyin-docker-network.sh
autostart=true
autorestart=false
startsecs=0
startretries=3
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
mkdir -p /run/mysqld /run/redis /run/docker
chown mysql:mysql /run/mysqld
# A Fly image may not start supervisord as PID 1. Start it explicitly and wait for its control socket.
if ! supervisorctl pid >/dev/null 2>&1; then
  nohup /usr/bin/supervisord -c /etc/supervisor/supervisord.conf >/var/log/supervisord.log 2>&1 &
  for i in $(seq 1 30); do supervisorctl pid >/dev/null 2>&1 && break; sleep 1; done
fi
supervisorctl pid >/dev/null
supervisorctl reread
supervisorctl update
# A failed Docker daemon must not prevent the Panel from being installed; Wings is gated by live tests later.
supervisorctl status mariadb redis nginx php-fpm || true
supervisorctl status dockerd || true
`;
  await exec(ssh, `bash -lc ${q(bootstrap)}`, log);
  log('Checking the newly prepared PHP, Composer, MariaDB, Redis, Nginx and PHP-FPM runtime…');
  const check = await exec(ssh, `bash -lc ${q(`set -Eeuo pipefail
php -r 'exit(version_compare(PHP_VERSION,"8.3.0",">=")?0:1);'
composer --version
supervisorctl status mariadb redis nginx php-fpm
mysqladmin ping --silent
php -m | grep -E '^(bcmath|curl|gd|intl|mbstring|mysqli|pdo_mysql|xml|zip)$' | sort
`)}`, log);
  if (!/mariadb.*RUNNING/.test(check) || !/redis.*RUNNING/.test(check) || !/nginx.*RUNNING/.test(check) || !/php-fpm.*RUNNING/.test(check)) {
    throw new Error('Fly runtime bootstrap completed, but one or more Panel services are not RUNNING. Review the preceding Supervisor output; no Panel/Wings success is claimed.');
  }
  log('Preparing persistent Panel files under /data…');
  const prep = `set -Eeuo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends certbot python3-certbot-nginx
mkdir -p /data/pterodactyl /data/pterodactyl-storage /data/letsencrypt /data/wings/volumes /data/wings/logs /data/wings/archives /data/wings/backups /data/wings/tmp
if [ ! -L /etc/letsencrypt ]; then mkdir -p /data/letsencrypt; if [ -d /etc/letsencrypt ]; then cp -a /etc/letsencrypt/. /data/letsencrypt/ 2>/dev/null || true; rm -rf /etc/letsencrypt; fi; ln -s /data/letsencrypt /etc/letsencrypt; fi
if [ -L /var/www/pterodactyl ]; then rm -f /var/www/pterodactyl; elif [ -d /var/www/pterodactyl ] && [ ! -e /data/pterodactyl/.env ]; then cp -a /var/www/pterodactyl/. /data/pterodactyl/; rm -rf /var/www/pterodactyl; fi
ln -sfn /data/pterodactyl /var/www/pterodactyl
# Create standard Wings runtime paths before assigning ownership; fresh Fly images do not have them yet.
install -d -o www-data -g www-data /var/lib/pterodactyl/volumes /var/log/pterodactyl /var/log/pterodactyl/wings
chown -R www-data:www-data /data/pterodactyl /data/pterodactyl-storage /var/lib/pterodactyl /var/log/pterodactyl
`;
  await exec(ssh, `bash -lc ${q(prep)}`, log);
  log('Downloading the official Pterodactyl Panel release…');
  const panel = `set -Eeuo pipefail
cd /var/www/pterodactyl
# Preserve an existing Panel installation and its persistent files on installer retries.
if [ ! -f artisan ]; then
  curl -fL https://github.com/pterodactyl/panel/releases/download/v1.15.3/panel.tar.gz -o /tmp/panel.tar.gz
  tar -xzf /tmp/panel.tar.gz
fi
chmod -R 755 storage bootstrap/cache
cp -n .env.example .env
COMPOSER_ALLOW_SUPERUSER=1 composer install --no-dev --optimize-autoloader --no-interaction
if ! grep -q '^APP_KEY=base64:' .env; then php artisan key:generate --force; fi
`;
  await exec(ssh, `bash -lc ${q(panel)}`, log);
  log('Configuring persistent MariaDB database and Panel administrator…');
  const setup = `set -Eeuo pipefail
cd /var/www/pterodactyl
DBPASS_FILE=/data/pterodactyl-db-password
if [ ! -s "$DBPASS_FILE" ]; then openssl rand -hex 24 > "$DBPASS_FILE"; chmod 600 "$DBPASS_FILE"; fi
DBPASS=$(cat "$DBPASS_FILE")
mysql -e "CREATE DATABASE IF NOT EXISTS pterodactyl; CREATE USER IF NOT EXISTS 'pterodactyl'@'127.0.0.1' IDENTIFIED BY '$DBPASS'; GRANT ALL PRIVILEGES ON pterodactyl.* TO 'pterodactyl'@'127.0.0.1'; FLUSH PRIVILEGES;"
if grep -q '^APP_URL=' .env; then sed -i 's#^APP_URL=.*#APP_URL=${c.panelUrl}#' .env; else echo 'APP_URL=${c.panelUrl}' >> .env; fi
if ! grep -q '^APP_ENVIRONMENT_ONLY=' .env; then echo 'APP_ENVIRONMENT_ONLY=false' >> .env; else sed -i 's/^APP_ENVIRONMENT_ONLY=.*/APP_ENVIRONMENT_ONLY=false/' .env; fi
php artisan p:environment:setup --author=${q(c.adminEmail)} --url=${q(c.panelUrl)} --timezone=Africa/Lagos --cache=redis --session=redis --queue=redis --redis-host=127.0.0.1 --redis-pass= --redis-port=6379 --settings-ui=true --telemetry=false --no-interaction
php artisan p:environment:database --host=127.0.0.1 --port=3306 --database=pterodactyl --username=pterodactyl --password="$DBPASS" --no-interaction
php artisan migrate --seed --force --no-interaction
if [ -e public/storage ] && [ ! -L public/storage ]; then rm -rf public/storage; fi
php artisan storage:link --force
test -L public/storage
if grep -q '^APP_ENVIRONMENT_ONLY=' .env; then sed -i 's/^APP_ENVIRONMENT_ONLY=.*/APP_ENVIRONMENT_ONLY=false/' .env; else echo 'APP_ENVIRONMENT_ONLY=false' >> .env; fi
php artisan config:clear
php artisan config:cache
USER_EXISTS=$(mysql -Nse "SELECT COUNT(*) FROM pterodactyl.users WHERE email='${c.adminEmail.replace(/'/g, "''")}' OR username='${c.adminUsername.replace(/'/g, "''")}'" -u pterodactyl -p"$DBPASS" -h 127.0.0.1 2>/dev/null || echo 0)
if [ "$USER_EXISTS" = 0 ]; then
  ADMINPASS=${q(c.adminPassword)}
  php artisan p:user:make --email=${q(c.adminEmail)} --username=${q(c.adminUsername)} --name-first=Admin --name-last=User --password="$ADMINPASS" --admin=1 --no-interaction
fi
mysql -e "UPDATE pterodactyl.users SET root_admin=1 WHERE email='${c.adminEmail.replace(/'/g, "''")}' OR username='${c.adminUsername.replace(/'/g, "''")}'" -u pterodactyl -p"$DBPASS" -h 127.0.0.1
chown -R www-data:www-data /data/pterodactyl
`;
  await exec(ssh, `bash -lc ${q(setup)}`, log);
  if(c.panelScheme==='http'){
    log('IP-only mode selected. Configuring the Panel over HTTP; Fly Wings cannot be safely exposed by IP-only addressing without a separately mapped public daemon endpoint.');
    const ipWeb=`set -Eeuo pipefail
cat >/data/nginx/pterodactyl-ip.conf <<'NGINX'
server { listen 80 default_server; server_name _; root /var/www/pterodactyl/public; index index.php; client_max_body_size 100m; location / { try_files $uri $uri/ /index.php?$query_string; } location ~ \\.php$ { fastcgi_pass unix:/run/php/php8.3-fpm.sock; include fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; } location ~ /\. { deny all; } }
NGINX
ln -sfn /data/nginx/pterodactyl-ip.conf /etc/nginx/sites-enabled/pterodactyl.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
supervisorctl restart nginx php-fpm
mkdir -p /data/cron /data/supervisor
printf '%s\n' '* * * * * www-data cd /var/www/pterodactyl && /usr/bin/php artisan schedule:run >> /dev/null 2>&1' >/data/cron/toyin-pterodactyl-schedule
ln -sfn /data/cron/toyin-pterodactyl-schedule /etc/cron.d/toyin-pterodactyl-schedule
chmod 644 /data/cron/toyin-pterodactyl-schedule
mkdir -p /data/logs
cat >/data/supervisor/pteroq.conf <<'SUP'
[program:pteroq]
command=/usr/bin/php /var/www/pterodactyl/artisan queue:work --queue=high,standard,low --sleep=3 --tries=3
directory=/var/www/pterodactyl
user=www-data
autostart=true
autorestart=true
startsecs=5
stopasgroup=true
killasgroup=true
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
cat >/data/supervisor/toyin-cron.conf <<'SUP'
[program:cron]
command=/usr/sbin/cron -f
autostart=true
autorestart=true
startsecs=2
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
ln -sfn /data/supervisor/pteroq.conf /etc/supervisor/conf.d/pteroq.conf
ln -sfn /data/supervisor/toyin-cron.conf /etc/supervisor/conf.d/toyin-cron.conf
supervisorctl reread
supervisorctl update
# The queue worker is useful but is not a prerequisite for Panel deployment.
# SMTP and queue delivery can be configured by the owner after installation.
PTEROQ_READY=0
for i in $(seq 1 12); do
  if supervisorctl status pteroq 2>/dev/null | grep -q '^pteroq[[:space:]]\+RUNNING'; then PTEROQ_READY=1; break; fi
  sleep 1
done
if [ "$PTEROQ_READY" = 1 ]; then
  echo 'TOYIN_QUEUE_STATUS=RUNNING'
else
  echo 'WARNING: pteroq queue worker is not running; continuing with Panel deployment.'
  supervisorctl status pteroq || true
  tail -40 /data/logs/pteroq-error.log 2>/dev/null || true
  echo 'TOYIN_QUEUE_STATUS=OPTIONAL_NOT_RUNNING'
fi
`;
    await exec(ssh,`bash -lc ${q(ipWeb)}`,log);
    return {preflight:pre,panelUrl:c.panelUrl,nodeDomain:c.nodeDomain,nodeId:null,ssh,panelOnly:true,panelOnlyReason:'Panel installed over HTTP using the VPS IP. Wings was not enabled because this Fly profile does not guarantee a public direct 8080 mapping for an IP-only node. Use a DNS hostname for Wings or expose and verify the daemon port.',wingsCandidate:false};
  }
  log('Issuing HTTPS certificates for the Panel and Wings hostnames…');
  const certDomains=[...new Set([c.panelDomain,c.nodeDomain])].filter(d=>net.isIP(d)===0);
  const certArgs=certDomains.map(d=>`-d ${q(d)}`).join(' ');
  const certBootstrap=`set -Eeuo pipefail
mkdir -p /data/nginx /data/cron /data/supervisor
cat >/data/nginx/pterodactyl-acme.conf <<'ACME'
server { listen 80 default_server; server_name ${c.panelDomain} ${c.nodeDomain}; root /var/www/pterodactyl/public; location ^~ /.well-known/acme-challenge/ { try_files $uri =404; } location / { return 301 https://$host$request_uri; } }
ACME
ln -sfn /data/nginx/pterodactyl-acme.conf /etc/nginx/sites-enabled/pterodactyl.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
supervisorctl restart nginx php-fpm
if [ -n ${q(certArgs)} ]; then
  certbot certonly --webroot -w /var/www/pterodactyl/public --non-interactive --agree-tos --email ${q(c.adminEmail)} --cert-name ${q(c.panelDomain)} -d ${q(c.panelDomain)}
  if [ '${c.nodeDomain}' != '${c.panelDomain}' ]; then
    certbot certonly --webroot -w /var/www/pterodactyl/public --non-interactive --agree-tos --email ${q(c.adminEmail)} --cert-name ${q(c.nodeDomain)} -d ${q(c.nodeDomain)}
  fi
else
  echo 'A public DNS hostname is required for trusted Wings HTTPS.'; exit 31
fi
test -s /etc/letsencrypt/live/${c.panelDomain}/fullchain.pem
test -s /etc/letsencrypt/live/${c.nodeDomain}/fullchain.pem
echo TOYIN_TLS_STATUS=LETSENCRYPT_SEPARATE_CERTIFICATES
`;
  const tlsResult=await exec(ssh,`bash -lc ${q(certBootstrap)}`,log);
  if(tlsResult.includes('TOYIN_TLS_STATUS=SELF_SIGNED')) log('TLS status: SELF-SIGNED fallback only; HTTPS is encrypted but not publicly trusted. Fix DNS and inbound port 80, then rerun certbot.');
  else log('TLS status: Let’s Encrypt certificate issued.');
  log('Configuring guest Nginx TLS and the Wings reverse proxy…');
  const web = `set -Eeuo pipefail
cat >/data/nginx/pterodactyl.conf <<'NGINX'
server { listen 80; server_name ${c.panelDomain} ${c.nodeDomain}; location ^~ /.well-known/acme-challenge/ { root /var/www/pterodactyl/public; try_files $uri =404; } location / { return 301 https://$host$request_uri; } }
server {
 listen 443 ssl; server_name ${c.panelDomain};
 ssl_certificate /etc/letsencrypt/live/${c.panelDomain}/fullchain.pem;
 ssl_certificate_key /etc/letsencrypt/live/${c.panelDomain}/privkey.pem;
 ssl_protocols TLSv1.2 TLSv1.3;
 root /var/www/pterodactyl/public; index index.php; client_max_body_size 100m;
 location / { try_files $uri $uri/ /index.php?$query_string; }
 location ~ \\.php$ { fastcgi_pass unix:/run/php/php8.3-fpm.sock; fastcgi_index index.php; include fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; }
 location ~ /\\. { deny all; }
}
server {
 listen 443 ssl; server_name ${c.nodeDomain};
 ssl_certificate /etc/letsencrypt/live/${c.nodeDomain}/fullchain.pem;
 ssl_certificate_key /etc/letsencrypt/live/${c.nodeDomain}/privkey.pem;
 ssl_protocols TLSv1.2 TLSv1.3; client_max_body_size 100m;
 location / { proxy_pass http://127.0.0.1:8080; proxy_http_version 1.1; proxy_set_header Host $host; proxy_set_header X-Real-IP $remote_addr; proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for; proxy_set_header X-Forwarded-Proto https; proxy_set_header Upgrade $http_upgrade; proxy_set_header Connection "upgrade"; proxy_buffering off; proxy_request_buffering off; proxy_read_timeout 3600s; }
}
NGINX
ln -sfn /data/nginx/pterodactyl.conf /etc/nginx/sites-enabled/pterodactyl.conf
rm -f /etc/nginx/sites-enabled/pterodactyl-acme.conf
nginx -t
supervisorctl restart nginx php-fpm
echo '17 3 * * * root certbot renew --quiet --deploy-hook "supervisorctl restart nginx"' >/data/cron/toyin-certbot-renew
echo '* * * * * www-data cd /var/www/pterodactyl && /usr/bin/php artisan schedule:run >> /dev/null 2>&1' >/data/cron/toyin-pterodactyl-schedule
ln -sfn /data/cron/toyin-certbot-renew /etc/cron.d/toyin-certbot-renew
ln -sfn /data/cron/toyin-pterodactyl-schedule /etc/cron.d/toyin-pterodactyl-schedule
chmod 644 /data/cron/toyin-certbot-renew /data/cron/toyin-pterodactyl-schedule
mkdir -p /data/logs
cat >/data/supervisor/pteroq.conf <<'SUP'
[program:pteroq]
command=/usr/bin/php /var/www/pterodactyl/artisan queue:work --queue=high,standard,low --sleep=3 --tries=3
directory=/var/www/pterodactyl
user=www-data
autostart=true
autorestart=true
startsecs=5
stopasgroup=true
killasgroup=true
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
ln -sfn /data/supervisor/pteroq.conf /etc/supervisor/conf.d/pteroq.conf
cat >/data/supervisor/cron.conf <<'SUP'
[program:cron]
command=/usr/sbin/cron -f
autostart=true
autorestart=true
startsecs=2
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
ln -sfn /data/supervisor/cron.conf /etc/supervisor/conf.d/toyin-cron.conf
supervisorctl reread
supervisorctl update
# The queue worker is useful but is not a prerequisite for Panel deployment.
# SMTP and queue delivery can be configured by the owner after installation.
PTEROQ_READY=0
for i in $(seq 1 12); do
  if supervisorctl status pteroq 2>/dev/null | grep -q '^pteroq[[:space:]]\+RUNNING'; then PTEROQ_READY=1; break; fi
  sleep 1
done
if [ "$PTEROQ_READY" = 1 ]; then
  echo 'TOYIN_QUEUE_STATUS=RUNNING'
else
  echo 'WARNING: pteroq queue worker is not running; continuing with Panel deployment.'
  supervisorctl status pteroq || true
  tail -40 /data/logs/pteroq-error.log 2>/dev/null || true
  echo 'TOYIN_QUEUE_STATUS=OPTIONAL_NOT_RUNNING'
fi
`;
  await exec(ssh, `bash -lc ${q(web)}`, log);
  log('Verifying the Panel HTTPS response and runtime services…');
  const verify = await exec(ssh, `bash -lc ${q(`set -Eeuo pipefail
curl -kfsS -H 'Host: ${c.panelDomain}' https://127.0.0.1/ -o /tmp/toyin-panel-check.html
supervisorctl status mariadb redis nginx php-fpm
supervisorctl status pteroq || true
cd /var/www/pterodactyl
test -f artisan
php artisan --version
`)}`, log);
  if (!verify.includes('Pterodactyl')) log('Panel artisan command completed; HTTP response was received.');
  log('Panel runtime is installed. Testing the Supervisor-managed Docker Engine and Wings prerequisites…');
  const capability = await exec(ssh, `bash -lc ${q(`set +e
echo DOCKER_SOCKET=$([ -S /var/run/docker.sock ] && echo yes || echo no)
supervisorctl status dockerd 2>/dev/null || true
if command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  echo DOCKER_DAEMON=yes
  docker info --format 'DOCKER_CGROUP_DRIVER={{.CgroupDriver}} DOCKER_CGROUP_VERSION={{.CgroupVersion}} DOCKER_SECURITY={{json .SecurityOptions}}' 2>/dev/null
  docker run --rm hello-world >/tmp/toyin-docker-smoke.log 2>&1 && echo DOCKER_RUN=yes || echo DOCKER_RUN=no
  docker pull ghcr.io/pterodactyl/yolks:debian >/tmp/toyin-yolk-smoke.log 2>&1 && echo PTERO_YOLKS=yes || echo PTERO_YOLKS=no
  PROBE_NET=toyin-wings-probe-$$
  docker network create "$PROBE_NET" >/dev/null 2>&1 && echo DOCKER_NETWORK=yes || echo DOCKER_NETWORK=no
  if [ -x /usr/local/sbin/toyin-docker-network.sh ]; then /usr/local/sbin/toyin-docker-network.sh >/tmp/toyin-docker-nat.log 2>&1 && echo DOCKER_NAT=yes || { echo DOCKER_NAT=no; cat /tmp/toyin-docker-nat.log; }; fi
  docker run --rm --network "$PROBE_NET" alpine:latest sh -c 'awk "NR>1 && \\$2==\"00000000\" {ok=1} END {exit !ok}" /proc/net/route' >/dev/null 2>&1 && echo DOCKER_BRIDGE=yes || echo DOCKER_BRIDGE=no
  docker run --rm --network "$PROBE_NET" alpine:latest sh -c 'wget -q -T 15 -O /dev/null https://registry.npmjs.org/ && echo EGRESS_OK' >/tmp/toyin-egress.log 2>&1 && echo DOCKER_EGRESS=yes || { echo DOCKER_EGRESS=no; cat /tmp/toyin-egress.log; }
  docker network rm "$PROBE_NET" >/dev/null 2>&1
  docker run --rm --privileged alpine:latest sh -c 'echo privileged-ok' >/tmp/toyin-privileged.log 2>&1 && echo DOCKER_PRIVILEGED=yes || echo DOCKER_PRIVILEGED=no
else
  echo DOCKER_DAEMON=no
  echo DOCKER_RUN=no
  echo PTERO_YOLKS=no
  echo DOCKER_NETWORK=no
  echo DOCKER_BRIDGE=no
  echo DOCKER_PRIVILEGED=no
  echo DOCKER_DAEMON_TAIL_BEGIN
  supervisorctl tail -100 dockerd stderr 2>/dev/null || true
  echo DOCKER_DAEMON_TAIL_END
fi
echo TOYIN_VPS_MEMORY_MB=\${TOYIN_VPS_MEMORY_MB:-0}
echo TOYIN_VPS_DISK_GB=\${TOYIN_VPS_DISK_GB:-0}
echo TOYIN_VPS_CPU_COUNT=\${TOYIN_VPS_CPU_COUNT:-0}
awk '/MemTotal/{print "GUEST_RAM_MB=" int($2/1024)}' /proc/meminfo 2>/dev/null || echo GUEST_RAM_MB=0
if [ -r /sys/fs/cgroup/memory.max ]; then ML=$(cat /sys/fs/cgroup/memory.max); if [ "$ML" != max ]; then echo MEMORY_LIMIT_MB=$((ML/1048576)); else echo MEMORY_LIMIT_MB=0; fi; elif [ -r /sys/fs/cgroup/memory/memory.limit_in_bytes ]; then ML=$(cat /sys/fs/cgroup/memory/memory.limit_in_bytes); if [ "$ML" -lt 9223372036854771712 ]; then echo MEMORY_LIMIT_MB=$((ML/1048576)); else echo MEMORY_LIMIT_MB=0; fi; else echo MEMORY_LIMIT_MB=0; fi
if [ -r /sys/fs/cgroup/cpu.max ]; then read CQ CP < /sys/fs/cgroup/cpu.max; if [ "$CQ" != max ] && [ "\${CP:-0}" -gt 0 ]; then echo CPU_QUOTA_COUNT=$(((CQ+CP-1)/CP)); else echo CPU_QUOTA_COUNT=0; fi; elif [ -r /sys/fs/cgroup/cpu/cpu.cfs_quota_us ] && [ -r /sys/fs/cgroup/cpu/cpu.cfs_period_us ]; then CQ=$(cat /sys/fs/cgroup/cpu/cpu.cfs_quota_us); CP=$(cat /sys/fs/cgroup/cpu/cpu.cfs_period_us); if [ "$CQ" -gt 0 ] && [ "$CP" -gt 0 ]; then echo CPU_QUOTA_COUNT=$(((CQ+CP-1)/CP)); else echo CPU_QUOTA_COUNT=0; fi; else echo CPU_QUOTA_COUNT=0; fi
echo GUEST_CPU_COUNT=$(nproc 2>/dev/null || getconf _NPROCESSORS_ONLN 2>/dev/null || echo 1)
echo SYSTEMD=$([ -d /run/systemd/system ] && echo yes || echo no)
echo KVM=$([ -e /dev/kvm ] && echo yes || echo no)
CGROUP_CONTROLLERS=$(cat /sys/fs/cgroup/cgroup.controllers 2>/dev/null)
echo CGROUP_MOUNTS=$(grep -c ' - cgroup' /proc/self/mountinfo 2>/dev/null)
echo CGROUP_V2=$([ -f /sys/fs/cgroup/cgroup.controllers ] && echo yes || echo no)
for controller in cpu memory pids; do if printf '%s\n' "$CGROUP_CONTROLLERS" | grep -qw "$controller" || grep -Eq " - cgroup .*\${controller}" /proc/self/mountinfo; then echo CGROUP_\${controller^^}=yes; else echo CGROUP_\${controller^^}=no; fi; done
`)}`, log);
  const dockerAvailable=capability.includes('DOCKER_DAEMON=yes');
  const dockerRun=capability.includes('DOCKER_RUN=yes');
  const pteroYolks=capability.includes('PTERO_YOLKS=yes');
  const dockerNetwork=capability.includes('DOCKER_NETWORK=yes');
  const dockerBridge=capability.includes('DOCKER_BRIDGE=yes');
  const dockerPrivileged=capability.includes('DOCKER_PRIVILEGED=yes');
  const cgroupCpu=capability.includes('CGROUP_CPU=yes');
  const cgroupMemory=capability.includes('CGROUP_MEMORY=yes');
  const cgroupPids=capability.includes('CGROUP_PIDS=yes');
  const cgroupAvailable=cgroupCpu&&cgroupMemory&&cgroupPids;
  const dockerEgress=capability.includes('DOCKER_EGRESS=yes');
  const wingsCandidate=dockerAvailable && dockerRun && pteroYolks && dockerNetwork && dockerBridge && dockerEgress && dockerPrivileged && cgroupAvailable;
  if(!wingsCandidate) {
    log('Docker/Wings capability checks did not all pass. The Panel is installed, but no node or game allocations will be created.');
    return { preflight:pre, panelUrl:c.panelUrl, nodeDomain:c.nodeDomain, nodeId:null, ssh, panelOnly:true, panelOnlyReason:'Fly Docker Engine did not pass one or more live tests: daemon startup, test container, Pterodactyl image pull, bridge networking, outbound DNS/HTTPS, privileged container or CPU/memory/pids cgroups. Check dockerd Supervisor logs and Fly machine capabilities.', dockerAvailable, dockerRun, pteroYolks, dockerNetwork, dockerBridge, dockerPrivileged, cgroupAvailable, cgroupCpu, cgroupMemory, cgroupPids, wingsCandidate:false, capability };
  }
  const dataDiskRaw=await exec(ssh,"df -Pm /data | awk 'NR==2{print $2, $3, $4}'",()=>{});
  const [dataDiskTotalMb=0,dataDiskUsedMb=0,dataDiskFreeMb=0]=dataDiskRaw.trim().split(/\s+/).map(Number);
  const configuredRamMb=Number((pre.match(/TOYIN_VPS_MEMORY_MB=(\d+)/)||[])[1]||0);
  const cgroupRamMb=Number((pre.match(/MEMORY_LIMIT_MB=(\d+)/)||[])[1]||0);
  const guestRamMb=Number((pre.match(/GUEST_RAM_MB=(\d+)/)||[])[1]||0);
  const allocatedRamMb=configuredRamMb||cgroupRamMb||guestRamMb;
  const ramSource=configuredRamMb?'TOYIN Cloud machine allocation':cgroupRamMb?'Linux cgroup limit':'guest-visible MemTotal fallback';
  const ramMb=Math.max(0,allocatedRamMb-512);
  const configuredDiskGb=Number((pre.match(/TOYIN_VPS_DISK_GB=(\d+)/)||[])[1]||0);
  const dataDiskCapacityMb=configuredDiskGb>0?configuredDiskGb*1024:dataDiskTotalMb;
  const diskMb=Math.max(0,dataDiskCapacityMb-1024);
  const configuredCpu=Number((pre.match(/TOYIN_VPS_CPU_COUNT=(\d+)/)||[])[1]||0);
  const quotaCpu=Number((pre.match(/CPU_QUOTA_COUNT=(\d+)/)||[])[1]||0);
  const guestCpu=Number((pre.match(/GUEST_CPU_COUNT=(\d+)/)||[])[1]||1);
  const cpuCount=configuredCpu||quotaCpu||guestCpu;
  log(`TOYIN CLOUD resource probe: CPU ${cpuCount}; RAM ${allocatedRamMb} MB (${ramSource}); /data capacity ${dataDiskCapacityMb} MB, used ${dataDiskUsedMb} MB, free ${dataDiskFreeMb} MB.`);
  if(!allocatedRamMb){
    log('Docker passed, but no guest-visible or configured RAM value could be read. Wings cannot be safely sized.');
    return {preflight:pre,panelUrl:c.panelUrl,nodeDomain:c.nodeDomain,nodeId:null,ssh,panelOnly:true,panelOnlyReason:'RAM capacity could not be detected from Cloud settings, cgroups, or /proc/meminfo.',wingsCandidate:true,dockerAvailable,dockerRun,dockerNetwork,dockerBridge,dockerPrivileged,cgroupAvailable,capability};
  }
  if(dataDiskCapacityMb<=0){
    log('Docker passed, but /data capacity could not be read. Refusing to substitute free space or the ephemeral root filesystem as the persistent node disk.');
    return {preflight:pre,panelUrl:c.panelUrl,nodeDomain:c.nodeDomain,nodeId:null,ssh,panelOnly:true,panelOnlyReason:'Persistent /data filesystem capacity could not be detected.',wingsCandidate:true,dockerAvailable,dockerRun,dockerNetwork,dockerBridge,dockerPrivileged,cgroupAvailable,capability};
  }
  if(ramMb<256||diskMb<1024){
    log(`Docker passed, but total resources are too low for a safe Wings node (RAM ${ramMb} MB after reserve; /data capacity ${diskMb} MB after reserve; /data used ${dataDiskUsedMb} MB, free ${dataDiskFreeMb} MB).`);
    return {preflight:pre,panelUrl:c.panelUrl,nodeDomain:c.nodeDomain,nodeId:null,ssh,panelOnly:true,panelOnlyReason:`Insufficient resources for Wings: ${ramMb} MB usable RAM and ${diskMb} MB usable persistent /data capacity.`,wingsCandidate:true,dockerAvailable,dockerRun,dockerNetwork,dockerBridge,dockerPrivileged,cgroupAvailable,capability};
  }

  log('Docker checks passed. Creating a persistent Wings node and importing supported eggs…');
  const tokenPhp = String.raw`require 'vendor/autoload.php'; $app=require 'bootstrap/app.php'; $kernel=$app->make(\Illuminate\Contracts\Console\Kernel::class); $kernel->bootstrap(); $user=\Pterodactyl\Models\User::where('email', ${JSON.stringify(c.adminEmail)})->orWhere('username', ${JSON.stringify(c.adminUsername)})->firstOrFail(); $identifier=\Pterodactyl\Models\ApiKey::generateTokenIdentifier(\Pterodactyl\Models\ApiKey::TYPE_APPLICATION); $secret=\Illuminate\Support\Str::random(32); \Pterodactyl\Models\ApiKey::forceCreate(['user_id'=>$user->id,'key_type'=>\Pterodactyl\Models\ApiKey::TYPE_APPLICATION,'identifier'=>$identifier,'token'=>\Illuminate\Support\Facades\Crypt::encrypt($secret),'memo'=>'Toyin automated node provisioning','r_servers'=>0,'r_nodes'=>3,'r_allocations'=>3,'r_users'=>0,'r_locations'=>3,'r_nests'=>0,'r_eggs'=>0,'r_database_hosts'=>0,'r_server_databases'=>0]); echo $identifier.$secret;`;
  const apiToken=await runPanelPhp(ssh, tokenPhp);
  if(!/^ptla_[A-Za-z0-9]+$/.test(apiToken)) throw new Error('Could not create a restricted Pterodactyl Application API key for node setup.');
  const apiBase={url:`${c.panelScheme}://${c.panelDomain}`}
  const locationList=await panelGetAll(apiBase,apiToken,'/locations');
  // On a fresh Panel database, the first location must be ID 1. Reuse ID 1 if
  // already present; otherwise create the first location before creating Node-1.
  let location=locationList.map(x=>x.attributes||{}).find(x=>Number(x.id)===1)
    || locationList.map(x=>x.attributes||{}).find(x=>x.short==='toyin');
  if(!location && locationList.length===0){
    const created=await panelRequest(apiBase,apiToken,'POST','/locations',{short:'toyin',long:'Toyin Cloud'});
    location=created?.attributes||{};
  }
  if(!location) throw new Error('Could not establish the required first Panel location (ID 1). Existing locations were found but none is ID 1; refusing to silently attach Node-1 to the wrong location.');
  const locationId=Number(location.id);
  if(locationId!==1) throw new Error(`Expected the first Panel location ID 1, but found ${locationId}.`);
  log(`Verified Panel location ID ${locationId} (${location.short||'existing'}).`);
  const nodeName='Node-1';
  const nodeList=await panelGetAll(apiBase,apiToken,'/nodes');
  let nodeAttributes=nodeList.map(x=>x.attributes||{}).find(x=>x.fqdn===c.nodeDomain) || nodeList.map(x=>x.attributes||{}).find(x=>x.name===nodeName);
  const nodePayload={
    name:nodeName,description:'Automatically provisioned by M•Toyin Installer Bot for Fly Machines',location_id:locationId,
    fqdn:c.nodeDomain,scheme:c.nodeScheme,behind_proxy:c.nodeScheme==='https',maintenance_mode:false,
    memory:ramMb,memory_overallocate:0,disk:diskMb,disk_overallocate:0,upload_size:100,
    daemon_listen:443,daemon_sftp:2022,daemon_base:'/data/wings/volumes'
  };
  if(!nodeAttributes){const created=await panelRequest(apiBase,apiToken,'POST','/nodes',nodePayload);nodeAttributes=created?.attributes||{};}
  else {
    try {
      const changed=await panelRequest(apiBase,apiToken,'PATCH',`/nodes/${nodeAttributes.id}`,nodePayload);
      nodeAttributes=changed?.attributes||nodeAttributes;
    } catch (patchError) {
      // Pterodactyl persists the node row before trying to write config.yml
      // through its daemon-config updater. On Fly/NAT machines that remote
      // write commonly fails because the daemon is not yet running/reachable.
      // The HTTP 400 therefore does not mean the DB update rolled back.
      const message=String(patchError?.message||patchError);
      if (!message.includes('ConfigurationNotPersistedException')) throw patchError;
      log('Panel saved the node settings but could not push config.yml automatically. Continuing with the supported SSH-based manual Wings config generation and persistence.');
      const refreshed=await panelRequest(apiBase,apiToken,'GET',`/nodes/${nodeAttributes.id}`,null);
      if(Number(refreshed?.attributes?.id)!==Number(nodeAttributes.id)) throw new Error('Panel did not retain the Node-1 update after ConfigurationNotPersistedException.');
      nodeAttributes=refreshed.attributes;
    }
  }
  const nodeId=nodeAttributes.id;
  if(!nodeId) throw new Error('Panel API did not return a Wings node ID.');
  const allocationRanges=getAllocationRanges(true);
  let allocationCount=0;
  try {
    const publicIp=await getInboundIPv4(c.host);
    const currentAllocations=await panelGetAll(apiBase,apiToken,`/nodes/${nodeId}/allocations`);
    const existingPorts=new Set(currentAllocations
      .filter(x=>(x.attributes||{}).ip===publicIp)
      .map(x=>String((x.attributes||{}).port)));
    const missingPorts=missingAllocationSpecs(allocationRanges,existingPorts);

    for(let i=0;i<missingPorts.length;i+=100) {
      try {
        await panelRequest(apiBase,apiToken,'POST',`/nodes/${nodeId}/allocations`,{
          ip:publicIp,
          ports:missingPorts.slice(i,i+100)
        });
      } catch(batchError) {
        log(`Allocation batch ${Math.floor(i/100)+1} could not be created: ${String(batchError.message||batchError).slice(0,250)}. Continuing.`);
      }
    }

    const verifiedAllocations=await panelGetAll(apiBase,apiToken,`/nodes/${nodeId}/allocations`);
    allocationCount=verifiedAllocations
      .map(x=>x.attributes||{})
      .filter(x=>x.ip===publicIp && Number(x.id)>0 && !x.assigned &&
        Number(x.port)>=3000 && Number(x.port)<=3900).length;

    log(`Allocation setup: ${allocationCount}/901 free allocations verified for ports 3000-3900 on ${publicIp}.`);
  } catch(allocationError) {
    log(`Optional allocation setup could not complete: ${String(allocationError.message||allocationError).slice(0,400)}. Wings installation will continue; allocations can be added later.`);
  }

  const wingsInstall=`set -Eeuo pipefail
mkdir -p /data/wings/volumes /data/wings/logs /data/wings/archives /data/wings/backups /data/wings/tmp
# Keep the standard Wings config directory backed by the persistent /data volume.
if [ -L /etc/pterodactyl ]; then
  current_target=$(readlink -f /etc/pterodactyl || true)
  if [ "$current_target" != "/data/wings" ]; then rm -f /etc/pterodactyl; ln -s /data/wings /etc/pterodactyl; fi
elif [ -d /etc/pterodactyl ]; then
  cp -a -n /etc/pterodactyl/. /data/wings/ 2>/dev/null || true
  backup="/data/wings/etc-pterodactyl-migration-$(date +%s)"
  mv /etc/pterodactyl "$backup"
  ln -s /data/wings /etc/pterodactyl
elif [ -e /etc/pterodactyl ]; then
  echo "/etc/pterodactyl exists but is not a directory or symlink"; exit 1
else
  ln -s /data/wings /etc/pterodactyl
fi
test "$(readlink -f /etc/pterodactyl)" = "/data/wings"

ARCH=$(uname -m); case "$ARCH" in x86_64) WARCH=amd64;; aarch64|arm64) WARCH=arm64;; *) echo "Unsupported architecture: $ARCH"; exit 2;; esac
mkdir -p /data/bin /data/supervisor /data/nginx /data/cron /data/hosts.d
curl -fL "https://github.com/pterodactyl/wings/releases/download/v1.13.6/wings_linux_$WARCH" -o /data/bin/wings
chmod 755 /data/bin/wings
install -m 755 /data/bin/wings /usr/local/bin/wings
`;
  await exec(ssh,`bash -lc ${q(wingsInstall)}`,log);
  log('Generating the node-specific Wings configuration from the Panel…');
  const config=await exec(ssh,`cd /var/www/pterodactyl && php artisan p:node:configuration ${Number(nodeId)} --no-interaction`,()=>{});
  if(!config.includes('token')||!config.includes('remote')) throw new Error('Panel did not generate a valid Wings configuration.');
  const configB64=Buffer.from(config).toString('base64');
  const writeConfig=`set -Eeuo pipefail
mkdir -p /data/pterodactyl
printf %s ${q(configB64)} | base64 -d > /data/wings/config.yml
chmod 600 /data/wings/config.yml
test -L /etc/pterodactyl && test "$(readlink -f /etc/pterodactyl)" = "/data/wings"
python3 - <<'PYCFG'
import yaml
p='/etc/pterodactyl/config.yml'
with open(p) as f: d=yaml.safe_load(f)
d['remote']='${c.panelUrl}'
d.setdefault('api',{}).setdefault('ssl',{})['enabled']=False
d['api']['host']='0.0.0.0'
d['api']['port']=8080  # Nginx accepts public HTTPS on 443 and proxies internally to Wings 8080
syscfg=d.setdefault('system',{})
syscfg['root_directory']='/data/wings'
syscfg['log_directory']='/data/wings/logs'
syscfg['data']='/data/wings/volumes'
syscfg['archive_directory']='/data/wings/archives'
syscfg['backup_directory']='/data/wings/backups'
syscfg['tmp_directory']='/data/wings/tmp'
d.setdefault('system',{}).setdefault('sftp',{})['bind_port']=2022
with open(p,'w') as f: yaml.safe_dump(d,f,sort_keys=False)
PYCFG
`;
  await exec(ssh,`bash -lc ${q(writeConfig)}`,log);
  log('Configuring the Wings HTTPS reverse proxy and supervised daemon…');
  const service=`set -Eeuo pipefail
test -L /etc/pterodactyl && test "$(readlink -f /etc/pterodactyl)" = "/data/wings"
test -f /etc/pterodactyl/config.yml
mkdir -p /data/supervisor
cat >/data/supervisor/wings.conf <<'SUP'
[program:wings]
command=/usr/local/bin/wings
directory=/etc/pterodactyl
user=root
autostart=true
autorestart=true
startsecs=8
startretries=10
stopasgroup=true
killasgroup=true
stdout_logfile=/dev/fd/1
stdout_logfile_maxbytes=0
stderr_logfile=/dev/fd/2
stderr_logfile_maxbytes=0
SUP
ln -sfn /data/supervisor/wings.conf /etc/supervisor/conf.d/wings.conf
supervisorctl reread
supervisorctl update
supervisorctl restart nginx
WINGS_READY=0
for i in $(seq 1 45); do
  if supervisorctl status wings 2>/dev/null | grep -q 'RUNNING' && ss -ltn 2>/dev/null | grep -q ':8080'; then
    WINGS_READY=1
    echo "WINGS_READY=RUNNING_PORT_8080"
    break
  fi
  sleep 1
done
if [ "$WINGS_READY" != 1 ]; then
  supervisorctl status wings || true
  ss -ltnp | grep ':8080' || true
  echo "Wings is not running on port 8080"
  exit 1
fi

echo '127.0.0.1 ${c.nodeDomain}' >/data/hosts.d/toyin-node
awk -v h1='${c.nodeDomain}' -v h2='${c.panelDomain}' '{keep=1; for(i=2;i<=NF;i++) if($i==h1 || $i==h2) keep=0; if(keep) print}' /etc/hosts >/tmp/toyin-hosts && cat /tmp/toyin-hosts >/etc/hosts
printf '127.0.0.1 ${c.nodeDomain} ${c.panelDomain}\n' >>/etc/hosts
WINGS_HTTP=$(curl -k -sS -o /tmp/toyin-wings-probe -w '%{http_code}' -H 'Host: ${c.nodeDomain}' ${c.nodeUrl}/api/system || true)
case "$WINGS_HTTP" in 200|401|403|404) echo "WINGS_HTTPS_PROXY=$WINGS_HTTP";; *) echo "Wings HTTPS reverse proxy failed: HTTP $WINGS_HTTP"; exit 1;; esac
# Confirm the public node hostname resolves and the local proxy answers through the same TLS vhost.
WINGS_LOCAL=$(curl -k -sS --connect-timeout 8 --max-time 15 -o /tmp/toyin-wings-local -w '%{http_code}' https://127.0.0.1/api/system -H 'Host: ${c.nodeDomain}' || true)
case "$WINGS_LOCAL" in 200|401|403|404) echo "WINGS_LOCAL_API=$WINGS_LOCAL";; *) echo "Wings local API probe failed: HTTP $WINGS_LOCAL"; exit 1;; esac
`;
  await exec(ssh,`bash -lc ${q(service)}`,log);
  await exec(ssh,`bash -lc ${q("if [ -x /usr/local/sbin/toyin-docker-network.sh ]; then /usr/local/sbin/toyin-docker-network.sh; fi")}`,log);

  let imported=0;
  try {
    log('Cloning the official Pterodactyl game, generic and application egg repositories…');
    const downloaderB64=fs.readFileSync(path.join(__dirname,'download-eggs.py')).toString('base64');
    const downloadCmd=`printf %s ${q(downloaderB64)} | base64 -d > /tmp/toyin-download-eggs.py && python3 /tmp/toyin-download-eggs.py /tmp/toyin-eggs`;
    const downloadResult=await exec(ssh,`bash -lc ${q(downloadCmd)}`,log);
    const catalogTotal=Number((downloadResult.match(/EGG_FILES=(\d+)/)||[])[1]||0);
    const eggScript=fs.readFileSync(path.join(__dirname,'egg-import.php'));
    const eggScriptB64=eggScript.toString('base64');
    const eggCmd=`printf %s ${q(eggScriptB64)} | base64 -d > /tmp/toyin-import-eggs.php && cd /var/www/pterodactyl && php /tmp/toyin-import-eggs.php /tmp/toyin-eggs`;
    const eggResult=await exec(ssh,`bash -lc ${q(eggCmd)}`,log);
    imported=Number((eggResult.match(/IMPORTED=(\d+)/)||[])[1]||0);
    const skipped=Number((eggResult.match(/SKIPPED=(\d+)/)||[])[1]||0);
    const failed=Number((eggResult.match(/FAILED=(\d+)/)||[])[1]||0);
    const imageCount=Number((eggResult.match(/IMAGES=(\d+)/)||[])[1]||0);
    const botsEggCount=Number((eggResult.match(/BOTS_EGGS=(\d+)/)||[])[1]||0);
    if(botsEggCount!==2) throw new Error(`Bots nest verification failed: expected Python Engine and NODE JS, found ${botsEggCount}.`);
    if(imported===0 && skipped===0) throw new Error(`No official eggs were imported (skipped ${skipped}, failed ${failed}).`);
    log(`Official catalog: ${catalogTotal} valid JSON files; ${imported} new eggs imported; ${imageCount} Docker image references registered; ${skipped} already-present/unsupported; ${failed} failed. Bots nest verified: Python Engine + NODE JS.`);
    log('Pre-pulling the default Bots runtime images (Python 3.13 and Node.js 24)…');
    await exec(ssh,`docker pull ghcr.io/pterodactyl/yolks:python_3.13 && docker pull ghcr.io/pterodactyl/yolks:nodejs_24`,log);
    log('Python 3.13 and Node.js 24 runtime images are available in Docker.');
  } catch (eggError) { throw new Error(`Official egg import failed: ${String(eggError.message||eggError).slice(0,500)}`); }
  const apiCheck=await panelRequest(apiBase,apiToken,'GET',`/nodes/${nodeId}`,null);
  if(Number(apiCheck?.attributes?.id)!==Number(nodeId)) throw new Error('Panel API could not verify the created Wings node.');
  const wingsCheck=await exec(ssh,"supervisorctl status wings && ss -ltn | grep ':8080 ' && docker info --format 'Docker={{.ServerVersion}} Cgroup={{.CgroupVersion}}'",()=>{});
  if(!wingsCheck.includes('RUNNING')||!wingsCheck.includes('Docker=')) throw new Error('Wings service or Docker daemon did not remain active after provisioning.');
  const apiProbe=await exec(ssh,`curl -k -sS --connect-timeout 8 --max-time 15 -o /tmp/toyin-wings-final -w '%{http_code}' -H 'Host: ${c.nodeDomain}' https://127.0.0.1/api/system`,()=>{});
  if(!/^(200|401|403|404)$/.test(apiProbe.trim())) throw new Error(`Wings API did not answer through the node HTTPS proxy (HTTP ${apiProbe.trim()||'000'}). No Panel-to-Wings success is claimed.`);
  const finalAllocations=await panelGetAll(apiBase,apiToken,`/nodes/${nodeId}/allocations`);
  const usableAllocations=finalAllocations.map(x=>x.attributes||{}).filter(x=>Number(x.id)>0 && !x.assigned);
  const keyIdentifier=apiToken.slice(0,16);
  const deleteKeyPhp = String.raw`require 'vendor/autoload.php'; $app=require 'bootstrap/app.php'; $kernel=$app->make(\Illuminate\Contracts\Console\Kernel::class); $kernel->bootstrap(); \Pterodactyl\Models\ApiKey::where('identifier', ${JSON.stringify(keyIdentifier)})->delete();`;
  await runPanelPhp(ssh, deleteKeyPhp);
  log(`Verified Panel location ID 1, Node-1 (ID ${nodeId}), ${usableAllocations.length} unassigned allocations, Wings Supervisor service, Docker daemon and ${imported} imported catalog eggs. The node is configured for server creation; external SFTP/game-port reachability still requires live Fly ingress testing.`);
  return {preflight:pre,panelUrl:c.panelUrl,nodeDomain:c.nodeDomain,locationId:1,nodeId,nodeName,wingsServiceManager:'Supervisor',ssh,panelOnly:false,dockerAvailable,dockerRun,dockerNetwork,dockerBridge,dockerPrivileged,cgroupAvailable,cgroupCpu,cgroupMemory,cgroupPids,wingsCandidate:true,eggsImported:imported,allocationCount:usableAllocations.length,allocationRanges:allocationRanges.map(r=>r.text),capability};
}


function requireAuthenticatedSSH(ssh) {
  if (!ssh || typeof ssh.exec !== 'function') {
    throw new Error('The original authenticated SSH connection is missing. Refusing to open another SSH connection.');
  }
  const lifecycle=sshLifecycle.get(ssh);
  if (lifecycle?.closed || ssh._sock?.destroyed || ssh._sock?.writable === false) {
    throw new Error(lifecycle?.reason || 'The original authenticated SSH connection has disconnected. Refusing to reconnect.');
  }
  return ssh;
}

async function provisionPelican(c, log, existingSsh) {
  log('Selected Pelican Panel. Checking supported Ubuntu/Debian host and Docker virtualization…');
  await checkDns(c.panelDomain, c.host);
  const ssh = requireAuthenticatedSSH(existingSsh);
  try {
    const pre = await exec(ssh, "set -Eeuo pipefail; . /etc/os-release; echo OS=$ID VERSION=$VERSION_ID; echo UID=$(id -u); echo ARCH=$(uname -m); echo VIRT=$(systemd-detect-virt || true); echo SYSTEMD=$([ -d /run/systemd/system ] && echo yes || echo no); command -v docker >/dev/null && docker info >/dev/null 2>&1 && echo DOCKER=yes || echo DOCKER=no; df -Pm / | awk 'NR==2{print \"DISK_MB=\"$4}'", log);
    if (!pre.includes('UID=0')) throw new Error('SSH user must be root.');
    if (!/(OS=ubuntu VERSION=(22\\.04|24\\.04|26\\.04)|OS=debian VERSION=(12|13))/.test(pre)) throw new Error('Pelican requires a supported Ubuntu 22.04/24.04/26.04 or Debian 12/13 host.');
    if (pre.includes('SYSTEMD=no')) throw new Error('Pelican installation requires a systemd VPS, not a container-only Fly Machine.');
    if (/VIRT=(openvz|lxc)/i.test(pre)) throw new Error('This virtualization may block Docker. Use KVM or ask the provider to confirm Docker support.');
    await checkDns(c.nodeDomain, c.host);
    log('Running the official Pelican installer in production profile (Traefik + Panel + MariaDB + Redis)…');
    const cmd = `set -Eeuo pipefail
if ss -ltn 2>/dev/null | grep -Eq ':(80|443)\\s'; then echo 'Ports 80/443 are already occupied; stop the existing web server before installing Pelican.'; exit 20; fi
curl -fsSL https://pelican.dev/install.sh -o /tmp/pelican-install.sh
bash /tmp/pelican-install.sh --domain ${q(c.panelDomain)} --email ${q(c.adminEmail)} --profile production --dir /opt/pelican
`;
    await exec(ssh, `bash -lc ${q(cmd)}`, log);
    log('Verifying the Pelican stack and HTTPS endpoint…');
    const verify = await exec(ssh, `bash -lc ${q(`set -Eeuo pipefail
docker service ls --format '{{.Name}} {{.Replicas}}'
curl -fsSI ${c.panelUrl} | head -n 1
 test -s /opt/pelican/pelican.env
`)}`, log);
    if (!verify.includes('pelican')) throw new Error('Pelican stack verification did not find the expected services.');
    log('Pelican Panel stack is running. Wings is intentionally not marked complete: create the Pelican admin account, then configure a node and Wings using the Panel-generated node configuration.');
    return { panelUrl: c.panelUrl, panelOnly: true, panelType: 'pelican', preflight: pre, ssh };
  } catch (e) { throw e; }
}

async function provision(c, log, existingSsh) {
  c.panelDomain=String(c.panelDomain||c.host).trim().replace(/^https?:\/\//i,'').replace(/\/$/,'').toLowerCase();
  c.nodeDomain=String(c.nodeDomain||c.host).trim().replace(/^https?:\/\//i,'').replace(/\/$/,'').toLowerCase();
  if(net.isIP(c.host)===0 && !/^[a-z0-9.-]+$/i.test(c.host)) throw new Error('Invalid VPS host/IP');
  if(!validEndpoint(c.panelDomain)||!validEndpoint(c.nodeDomain)) throw new Error('Panel and Wings addresses must each be a valid domain or public IPv4 address.');
  // Panel and Wings are independent endpoints: either may be a DNS hostname or the VPS public IPv4.
  c.panelScheme=endpointScheme(c.panelDomain); c.nodeScheme=endpointScheme(c.nodeDomain);
  c.panelUrl=endpointUrl(c.panelDomain,c.panelScheme); c.nodeUrl=endpointUrl(c.nodeDomain,c.nodeScheme);
  if (c.panelType === 'pelican') { if(c.panelScheme==='http') throw new Error('Pelican production installer requires a DNS hostname with HTTPS; IP-only HTTP fallback is supported by the Pterodactyl installer.'); return provisionPelican(c, log, existingSsh); }
  await checkDns(c.panelDomain,c.host,log);
  const ssh=requireAuthenticatedSSH(existingSsh);
  try {
    const pre=await exec(ssh,"set -e; . /etc/os-release; echo OS=$ID VERSION=$VERSION_ID; echo UID=$(id -u); echo PID1=$(cat /proc/1/comm 2>/dev/null || echo unknown); echo DATA_MOUNT=$(mountpoint -q /data && echo yes || echo no); if [ -d /run/systemd/system ]; then echo SYSTEMD_BOOTED=yes; else echo SYSTEMD_BOOTED=no; fi; if [ -n \"$FLY_APP_NAME\" ] || grep -qa '/fly/init' /proc/1/cmdline 2>/dev/null; then echo FLY_MACHINE=yes; else echo FLY_MACHINE=no; fi; command -v curl >/dev/null || true; df -Pm / | awk 'NR==2{print \"DISK_TOTAL_MB=\"$2, \"DISK_USED_MB=\"$3, \"DISK_FREE_MB=\"$4}'; df -Pm /data 2>/dev/null | awk 'NR==2{print \"DATA_DISK_TOTAL_MB=\"$2, \"DATA_DISK_USED_MB=\"$3, \"DATA_DISK_FREE_MB=\"$4}' || true; awk '/MemTotal/{print \"RAM_KB=\"$2; print \"GUEST_RAM_MB=\"int($2/1024)}' /proc/meminfo; echo TOYIN_VPS_MEMORY_MB=\"$TOYIN_VPS_MEMORY_MB\"; echo TOYIN_VPS_DISK_GB=\"$TOYIN_VPS_DISK_GB\"; echo TOYIN_VPS_CPU_COUNT=\"$TOYIN_VPS_CPU_COUNT\"; echo TOYIN_VPS_GAME_PORTS=\"$TOYIN_VPS_GAME_PORTS\"; systemd-detect-virt || true; uname -m",log);
    if(!/(OS=ubuntu VERSION=(22\.04|24\.04|26\.04)|OS=debian VERSION=(12|13))/.test(pre)) throw new Error('Supported OS required: Ubuntu 22.04/24.04/26.04 or Debian 12/13.');
    if(!pre.includes('UID=0')) throw new Error('SSH user must have root privileges.');
    if(pre.includes('FLY_MACHINE=yes') || pre.includes('SYSTEMD_BOOTED=no')) {
      if (!pre.includes('FLY_MACHINE=yes')) throw new Error('This container is not a supported Fly Machine.');
      return await provisionFlyPanel(c, ssh, pre, log);
    }
    await checkDns(c.nodeDomain,c.host,log);
    const diskTotal=Number((pre.match(/DISK_TOTAL_MB=(\d+)/)||[])[1]||0), diskUsed=Number((pre.match(/DISK_USED_MB=(\d+)/)||[])[1]||0), diskFree=Number((pre.match(/DISK_FREE_MB=(\d+)/)||[])[1]||0), ram=Number((pre.match(/RAM_KB=(\d+)/)||[])[1]||0);
    // Do not reject a VPS solely because of RAM or free-disk size. Attempt installation
    // and let individual package/service steps report genuine capacity failures.
    if (diskTotal < 12000) log(`⚠️ Small root filesystem capacity (${diskTotal} MB total; ${diskUsed} MB used; ${diskFree} MB free). Installation will still be attempted; it may fail if the filesystem fills up.`);
    if (ram < 1800000) log(`⚠️ Low RAM detected (${Math.floor(ram / 1024)} MB). Installation will still be attempted; performance may be limited.`);
    log('Resource minimum checks disabled. Installing system packages and preparing MariaDB, Redis, PHP, Nginx, Composer and Docker…');
    const install=`set -Eeuo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y ca-certificates curl gnupg unzip tar git cron lsb-release software-properties-common
. /etc/os-release
if [ "$ID" = ubuntu ]; then add-apt-repository -y ppa:ondrej/php; apt-get update; else install -d /etc/apt/keyrings; curl -fsSL https://packages.sury.org/php/apt.gpg | gpg --dearmor -o /etc/apt/keyrings/sury-php.gpg; echo "deb [signed-by=/etc/apt/keyrings/sury-php.gpg] https://packages.sury.org/php/ $VERSION_CODENAME main" >/etc/apt/sources.list.d/sury-php.list; apt-get update; fi
apt-get install -y ca-certificates curl gnupg unzip tar git cron nginx mariadb-server redis-server php8.3-fpm php8.3-cli php8.3-mysql php8.3-gd php8.3-mbstring php8.3-bcmath php8.3-xml php8.3-curl php8.3-zip php8.3-intl php8.3-sqlite3 composer certbot python3-certbot-nginx
curl -fsSL https://get.docker.com | CHANNEL=stable sh
update-alternatives --set php /usr/bin/php8.3 || true
php -r 'exit(version_compare(PHP_VERSION, "8.3.36", ">=") ? 0 : 1);' || { echo 'Pterodactyl v1.15.3 requires PHP 8.3.36 or newer in the 8.3 series.'; exit 1; }
printf '\nsession.upload_progress.enabled = Off\n' >/etc/php/8.3/fpm/conf.d/99-toyin-security.ini
printf '\nsession.upload_progress.enabled = Off\n' >/etc/php/8.3/cli/conf.d/99-toyin-security.ini
systemctl enable --now mariadb redis-server nginx docker cron php8.3-fpm
install -d -o www-data -g www-data /var/www/pterodactyl /var/lib/pterodactyl/volumes /var/log/pterodactyl
`;
    await exec(ssh,`bash -lc ${q(install)}`,log);
    log('Downloading security-patched Pterodactyl Panel v1.15.3 (1.x API compatibility)…');
    const panel=`set -Eeuo pipefail
cd /var/www/pterodactyl
# Preserve an existing Panel installation and its persistent files on installer retries.
if [ ! -f artisan ]; then curl -fL https://github.com/pterodactyl/panel/releases/download/v1.15.3/panel.tar.gz -o /tmp/panel.tar.gz; tar -xzf /tmp/panel.tar.gz; fi
chmod -R 755 storage bootstrap/cache
cp -n .env.example .env
COMPOSER_ALLOW_SUPERUSER=1 composer install --no-dev --optimize-autoloader --no-interaction
if ! grep -q '^APP_KEY=base64:' .env; then php artisan key:generate --force; fi
`;
    await exec(ssh,`bash -lc ${q(panel)}`,log);
    // Setup wizard needs site/db credentials and is completed by the guided shell script below.
    const setup=`set -Eeuo pipefail
cd /var/www/pterodactyl
DBPASS_FILE=/root/.toyin-panel-db-password
if [ ! -s "$DBPASS_FILE" ]; then openssl rand -hex 24 > "$DBPASS_FILE"; chmod 600 "$DBPASS_FILE"; fi
DBPASS=$(cat "$DBPASS_FILE")
ADMINPASS=${q(c.adminPassword)}
DBNAME=pterodactyl
mysql -e "CREATE DATABASE IF NOT EXISTS pterodactyl; CREATE USER IF NOT EXISTS 'pterodactyl'@'127.0.0.1' IDENTIFIED BY '$DBPASS'; GRANT ALL PRIVILEGES ON pterodactyl.* TO 'pterodactyl'@'127.0.0.1'; FLUSH PRIVILEGES;"
if grep -q '^APP_URL=' .env; then sed -i 's#^APP_URL=.*#APP_URL=${c.panelUrl}#' .env; else echo 'APP_URL=${c.panelUrl}' >> .env; fi
if ! grep -q '^APP_ENVIRONMENT_ONLY=' .env; then echo 'APP_ENVIRONMENT_ONLY=false' >> .env; else sed -i 's/^APP_ENVIRONMENT_ONLY=.*/APP_ENVIRONMENT_ONLY=false/' .env; fi
php artisan p:environment:setup --author=${q(c.adminEmail)} --url=${q(c.panelUrl)} --timezone=UTC --cache=redis --session=redis --queue=redis --redis-host=127.0.0.1 --redis-pass= --redis-port=6379 --settings-ui=true --telemetry=false --no-interaction
php artisan p:environment:database --host=127.0.0.1 --port=3306 --database=$DBNAME --username=pterodactyl --password="$DBPASS" --no-interaction
php artisan migrate --seed --force --no-interaction
if [ -e public/storage ] && [ ! -L public/storage ]; then rm -rf public/storage; fi
php artisan storage:link --force
test -L public/storage
if grep -q '^APP_ENVIRONMENT_ONLY=' .env; then sed -i 's/^APP_ENVIRONMENT_ONLY=.*/APP_ENVIRONMENT_ONLY=false/' .env; else echo 'APP_ENVIRONMENT_ONLY=false' >> .env; fi
php artisan config:clear
php artisan config:cache
USER_EXISTS=$(mysql -Nse "SELECT COUNT(*) FROM pterodactyl.users WHERE email='${c.adminEmail.replace(/'/g, "''")}' OR username='${c.adminUsername.replace(/'/g, "''")}'" -u pterodactyl -p"$DBPASS" -h 127.0.0.1 2>/dev/null || echo 0)
if [ "$USER_EXISTS" = 0 ]; then php artisan p:user:make --email=${q(c.adminEmail)} --username=${q(c.adminUsername)} --name-first=Admin --name-last=User --password="$ADMINPASS" --admin=1 --no-interaction; fi
mysql -e "UPDATE pterodactyl.users SET root_admin=1 WHERE email='${c.adminEmail.replace(/'/g, "''")}' OR username='${c.adminUsername.replace(/'/g, "''")}'" -u pterodactyl -p"$DBPASS" -h 127.0.0.1
chown -R www-data:www-data /var/www/pterodactyl
`;
    await exec(ssh,`bash -lc ${q(setup)}`,log);
    if(c.panelScheme==='http'){
      log('IP-only mode selected. Configuring Panel over HTTP and Wings over direct HTTP port 8080; ensure TCP 8080 is reachable.');
      const ipWeb=`set -Eeuo pipefail
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q 'Status: active'; then ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 8080/tcp; ufw allow 2022/tcp; fi
cat >/etc/nginx/sites-available/pterodactyl.conf <<'NGINX'
server { listen 80 default_server; server_name _; root /var/www/pterodactyl/public; index index.php; client_max_body_size 100m; location / { try_files $uri $uri/ /index.php?$query_string; } location ~ \\.php$ { fastcgi_pass unix:/run/php/php8.3-fpm.sock; fastcgi_index index.php; include fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; } location ~ /\. { deny all; } }
NGINX
ln -sfn /etc/nginx/sites-available/pterodactyl.conf /etc/nginx/sites-enabled/pterodactyl.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx
`;
      await exec(ssh,`bash -lc ${q(ipWeb)}`,log);
    } else {
      log('Configuring HTTPS and Panel web services…');
      const web=`set -Eeuo pipefail
if command -v ufw >/dev/null 2>&1 && ufw status | grep -q 'Status: active'; then ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; fi
PHPV=8.3
cat >/etc/nginx/sites-available/pterodactyl-acme.conf <<'ACME'
server { listen 80 default_server; server_name ${c.panelDomain} ${c.nodeDomain}; root /var/www/pterodactyl/public; location ^~ /.well-known/acme-challenge/ { try_files $uri =404; } location / { try_files $uri $uri/ /index.php?$query_string; } location ~ \.php$ { fastcgi_pass unix:/run/php/php${'${PHPV}'}-fpm.sock; include fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; } }
ACME
ln -sfn /etc/nginx/sites-available/pterodactyl-acme.conf /etc/nginx/sites-enabled/pterodactyl.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx
if ! certbot certonly --webroot -w /var/www/pterodactyl/public --non-interactive --agree-tos --email ${q(c.adminEmail)} --cert-name ${q(c.panelDomain)} -d ${q(c.panelDomain)} -d ${q(c.nodeDomain)}; then
  mkdir -p /etc/letsencrypt/live/${c.panelDomain}
  openssl req -x509 -nodes -newkey rsa:2048 -days 30 -keyout /etc/letsencrypt/live/${c.panelDomain}/privkey.pem -out /etc/letsencrypt/live/${c.panelDomain}/fullchain.pem -subj '/CN=${c.panelDomain}' -addext 'subjectAltName=DNS:${c.panelDomain},DNS:${c.nodeDomain}'
  chmod 600 /etc/letsencrypt/live/${c.panelDomain}/privkey.pem
  echo 'TLS_STATUS=SELF_SIGNED'
fi
mkdir -p /etc/letsencrypt/live
ln -sfn /etc/letsencrypt/live/${c.panelDomain} /etc/letsencrypt/live/${c.nodeDomain}
cat >/etc/nginx/sites-available/pterodactyl.conf <<'NGINX'
server { listen 80; server_name ${c.panelDomain} ${c.nodeDomain}; location ^~ /.well-known/acme-challenge/ { root /var/www/pterodactyl/public; try_files $uri =404; } location / { return 301 https://$host$request_uri; } }
server {
 listen 443 ssl; server_name ${c.panelDomain} ${c.nodeDomain};
 ssl_certificate /etc/letsencrypt/live/${c.panelDomain}/fullchain.pem;
 ssl_certificate_key /etc/letsencrypt/live/${c.panelDomain}/privkey.pem;
 ssl_protocols TLSv1.2 TLSv1.3;
 root /var/www/pterodactyl/public; index index.php; client_max_body_size 100m;
 location / { try_files $uri $uri/ /index.php?$query_string; }
 location ~ \.php$ { fastcgi_pass unix:/run/php/php${'${PHPV}'}-fpm.sock; fastcgi_index index.php; include fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; }
 location ~ /\. { deny all; }
}
NGINX
ln -sfn /etc/nginx/sites-available/pterodactyl.conf /etc/nginx/sites-enabled/pterodactyl.conf
rm -f /etc/nginx/sites-enabled/pterodactyl-acme.conf
nginx -t
systemctl reload nginx
`;
    await exec(ssh,`bash -lc ${q(web)}`,log);
    }
    log('Installing Panel cron and queue worker…');
    const queue=`set -Eeuo pipefail
(crontab -u www-data -l 2>/dev/null | grep -v 'schedule:run' || true; echo '* * * * * php /var/www/pterodactyl/artisan schedule:run >> /dev/null 2>&1') | crontab -u www-data -
cat >/etc/systemd/system/pteroq.service <<'UNIT'
[Unit]
Description=Pterodactyl Queue Worker
After=redis-server.service
[Service]
User=www-data
Group=www-data
Restart=always
ExecStart=/usr/bin/php /var/www/pterodactyl/artisan queue:work --queue=high,standard,low --sleep=3 --tries=3
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable --now pteroq
`;
    await exec(ssh,`bash -lc ${q(queue)}`,log);
    log('Checking Docker daemon, container runtime, bridge networking, privileged mode and cgroups before enabling Wings…');
    const nativeCapability=await exec(ssh,`bash -lc ${q(`set +e
[ -S /var/run/docker.sock ] && echo DOCKER_SOCKET=yes || echo DOCKER_SOCKET=no
if docker info >/dev/null 2>&1; then
 echo DOCKER_DAEMON=yes
 docker run --rm hello-world >/dev/null 2>&1 && echo DOCKER_RUN=yes || echo DOCKER_RUN=no
 docker pull ghcr.io/pterodactyl/yolks:debian >/dev/null 2>&1 && echo PTERO_YOLKS=yes || echo PTERO_YOLKS=no
 PROBE_NET=toyin-wings-probe-$$
 docker network create "$PROBE_NET" >/dev/null 2>&1 && echo DOCKER_NETWORK=yes || echo DOCKER_NETWORK=no
 docker run --rm --network "$PROBE_NET" alpine:latest sh -c 'awk "NR>1 && \\$2==\"00000000\" {ok=1} END {exit !ok}" /proc/net/route' >/dev/null 2>&1 && echo DOCKER_BRIDGE=yes || echo DOCKER_BRIDGE=no
 docker run --rm --network "$PROBE_NET" alpine:latest sh -c 'wget -q -T 15 -O /dev/null https://registry.npmjs.org/' >/dev/null 2>&1 && echo DOCKER_EGRESS=yes || echo DOCKER_EGRESS=no
 docker network rm "$PROBE_NET" >/dev/null 2>&1
 docker run --rm --privileged alpine:latest sh -c 'true' >/dev/null 2>&1 && echo DOCKER_PRIVILEGED=yes || echo DOCKER_PRIVILEGED=no
 docker info --format 'DOCKER_CGROUP_DRIVER={{.CgroupDriver}} DOCKER_CGROUP_VERSION={{.CgroupVersion}}'
else
 echo DOCKER_DAEMON=no; echo DOCKER_RUN=no; echo PTERO_YOLKS=no; echo DOCKER_NETWORK=no; echo DOCKER_BRIDGE=no; echo DOCKER_PRIVILEGED=no
fi
CGROUP_CONTROLLERS=$(cat /sys/fs/cgroup/cgroup.controllers 2>/dev/null)
echo CGROUP_V2=$([ -f /sys/fs/cgroup/cgroup.controllers ] && echo yes || echo no)
echo CGROUP_MOUNTS=$(grep -c ' - cgroup' /proc/self/mountinfo 2>/dev/null)
for controller in cpu memory pids; do if printf '%s\n' "$CGROUP_CONTROLLERS" | grep -qw "$controller" || grep -Eq " - cgroup .*\${controller}" /proc/self/mountinfo; then echo CGROUP_\${controller^^}=yes; else echo CGROUP_\${controller^^}=no; fi; done
`)}`,log);
    const nativeCgroup=['CGROUP_CPU=yes','CGROUP_MEMORY=yes','CGROUP_PIDS=yes'].every(x=>nativeCapability.includes(x));
    const nativeWingsOk=['DOCKER_DAEMON=yes','DOCKER_RUN=yes','PTERO_YOLKS=yes','DOCKER_NETWORK=yes','DOCKER_BRIDGE=yes','DOCKER_EGRESS=yes','DOCKER_PRIVILEGED=yes'].every(x=>nativeCapability.includes(x))&&nativeCgroup;
    if(!nativeWingsOk){
      log('Docker/cgroup checks did not all pass. The Panel is installed, but no Wings node or allocations were created.');
      return {preflight:pre,panelUrl:c.panelUrl,nodeDomain:c.nodeDomain,nodeId:null,ssh,panelOnly:true,panelOnlyReason:'Docker, Pterodactyl image-registry, bridge-network outbound DNS/HTTPS, privileged-container or cgroup checks failed.',wingsCandidate:false,capability:nativeCapability};
    }
    const nativeCgroupRamMb=Number((pre.match(/MEMORY_LIMIT_MB=(\d+)/)||[])[1]||0);
    const nativeTotalRamMb=nativeCgroupRamMb||Math.floor(Number((pre.match(/RAM_KB=(\d+)/)||[])[1]||0)/1024);
    const nativeRamMb=Math.max(0,nativeTotalRamMb-512);
    const nativeDiskTotalMb=Number((pre.match(/DISK_TOTAL_MB=(\d+)/)||[])[1]||0);
    const nativeDiskMb=Math.max(0,nativeDiskTotalMb-2048);
    if(nativeRamMb<256||nativeDiskMb<1024){log(`Docker passed, but resources are too low for a Wings node (RAM ${nativeRamMb} MB; total disk ${nativeDiskTotalMb} MB, usable ${nativeDiskMb} MB after reserve).`);return {preflight:pre,panelUrl:c.panelUrl,nodeDomain:c.nodeDomain,nodeId:null,ssh,panelOnly:true,panelOnlyReason:`Insufficient resources for Wings: ${nativeRamMb} MB usable RAM and ${nativeDiskMb} MB usable disk.`,wingsCandidate:true,capability:nativeCapability};}
    log('Docker and cgroup checks passed. Installing Wings…');
    const wings=`set -Eeuo pipefail
mkdir -p /etc/pterodactyl
ARCH=$(uname -m); case "$ARCH" in x86_64) WARCH=amd64;; aarch64|arm64) WARCH=arm64;; *) echo "Unsupported architecture: $ARCH"; exit 2;; esac
curl -fL "https://github.com/pterodactyl/wings/releases/download/v1.13.6/wings_linux_$WARCH" -o /usr/local/bin/wings
chmod 755 /usr/local/bin/wings
cat >/etc/systemd/system/wings.service <<'UNIT'
[Unit]
Description=Pterodactyl Wings
After=docker.service
Requires=docker.service
[Service]
User=root
WorkingDirectory=/etc/pterodactyl
LimitNOFILE=4096
PIDFile=/var/run/wings/daemon.pid
ExecStart=/usr/local/bin/wings
Restart=on-failure
StartLimitInterval=180
StartLimitBurst=30
RestartSec=5s
[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
`;
    await exec(ssh,`bash -lc ${q(wings)}`,log);
    log('Generating an internal administrator API credential on this newly installed Panel…');
    const tokenPhp = String.raw`require 'vendor/autoload.php'; $app=require 'bootstrap/app.php'; $kernel=$app->make(\Illuminate\Contracts\Console\Kernel::class); $kernel->bootstrap(); $user=\Pterodactyl\Models\User::where('email', ${JSON.stringify(c.adminEmail)})->orWhere('username', ${JSON.stringify(c.adminUsername)})->firstOrFail(); $identifier=\Pterodactyl\Models\ApiKey::generateTokenIdentifier(\Pterodactyl\Models\ApiKey::TYPE_APPLICATION); $secret=\Illuminate\Support\Str::random(32); \Pterodactyl\Models\ApiKey::forceCreate(['user_id'=>$user->id,'key_type'=>\Pterodactyl\Models\ApiKey::TYPE_APPLICATION,'identifier'=>$identifier,'token'=>\Illuminate\Support\Facades\Crypt::encrypt($secret),'memo'=>'Toyin installer automation','r_servers'=>0,'r_nodes'=>3,'r_allocations'=>3,'r_users'=>0,'r_locations'=>3,'r_nests'=>0,'r_eggs'=>0,'r_database_hosts'=>0,'r_server_databases'=>0]); echo $identifier.$secret;`;
    const apiToken = await runPanelPhp(ssh, tokenPhp);
    if (!/^ptla_[A-Za-z0-9]+$/.test(apiToken)) throw new Error('Could not create a valid Pterodactyl Application API key.');
    const apiBase = {url:`${c.panelScheme}://127.0.0.1`,hostHeader:c.panelDomain,servername:c.panelScheme==='https'?c.panelDomain:undefined};
    let eggsImported=0;
    try {
      log('Cloning the official Pterodactyl game, generic and application egg repositories…');
      const catalogDownloader=fs.readFileSync(path.join(__dirname,'download-eggs.py')).toString('base64');
      const catalogDownloadCmd=`printf %s ${q(catalogDownloader)} | base64 -d > /tmp/toyin-download-eggs.py && python3 /tmp/toyin-download-eggs.py /tmp/toyin-eggs`;
      const catalogDownloadResult=await exec(ssh,`bash -lc ${q(catalogDownloadCmd)}`,log);
      const catalogTotal=Number((catalogDownloadResult.match(/EGG_FILES=(\d+)/)||[])[1]||0);
      const genericEggScript=fs.readFileSync(path.join(__dirname,'egg-import.php')).toString('base64');
      const genericEggCmd=`printf %s ${q(genericEggScript)} | base64 -d > /tmp/toyin-import-eggs.php && cd /var/www/pterodactyl && php /tmp/toyin-import-eggs.php /tmp/toyin-eggs`;
      const genericEggResult=await exec(ssh,`bash -lc ${q(genericEggCmd)}`,log);
      eggsImported=Number((genericEggResult.match(/IMPORTED=(\d+)/)||[])[1]||0);
      const skipped=Number((genericEggResult.match(/SKIPPED=(\d+)/)||[])[1]||0);
      const failed=Number((genericEggResult.match(/FAILED=(\d+)/)||[])[1]||0);
      const imageCount=Number((genericEggResult.match(/IMAGES=(\d+)/)||[])[1]||0);
      const botsEggCount=Number((genericEggResult.match(/BOTS_EGGS=(\d+)/)||[])[1]||0);
      if(botsEggCount!==2) throw new Error(`Bots nest verification failed: expected Python Engine and NODE JS, found ${botsEggCount}.`);
      if(eggsImported===0 && skipped===0) throw new Error(`No official eggs were imported (skipped ${skipped}, failed ${failed}).`);
      log(`Official catalog: ${catalogTotal} valid JSON files; ${eggsImported} new eggs imported; ${imageCount} Docker image references registered; ${skipped} already-present/unsupported; ${failed} failed. Bots nest verified: Python Engine + NODE JS.`);
      log('Pre-pulling the default Bots runtime images (Python 3.13 and Node.js 24)…');
      await exec(ssh,`docker pull ghcr.io/pterodactyl/yolks:python_3.13 && docker pull ghcr.io/pterodactyl/yolks:nodejs_24`,log);
    } catch (eggError) { throw new Error(`Official egg import failed: ${String(eggError.message||eggError).slice(0,500)}`); }
    log('Creating the default location and Node-1 through the Panel API…');
    const locationList=await panelGetAll(apiBase,apiToken,'/locations');
    let location=locationList.map(x=>x.attributes||{}).find(x=>x.short==='toyin') || locationList.map(x=>x.attributes||{})[0];
    if(!location){const created=await panelRequest(apiBase,apiToken,'POST','/locations',{short:'toyin',long:'Toyin VPS'});location=created?.attributes||{};}
    const locationId=location.id;
    if(!locationId) throw new Error('Panel did not return a location ID.');
    // Advertise only resources actually detected, keeping a small reserve for the OS.
    // Zero means no node capacity is reserved/advertised when no usable capacity remains.
    const ramMb = nativeRamMb;
    const diskMb = nativeDiskMb;
    const nodeName=process.env.DEFAULT_NODE_NAME||'Node-1';
    const nodeList=await panelGetAll(apiBase,apiToken,'/nodes');
    let nodeAttributes=nodeList.map(x=>x.attributes||{}).find(x=>x.fqdn===c.nodeDomain) || nodeList.map(x=>x.attributes||{}).find(x=>x.name===nodeName);
    const nodePayload={
      name:nodeName,description:'Automatically provisioned by Toyin VPS installer',location_id:locationId,
      fqdn:c.nodeDomain,scheme:c.nodeScheme,behind_proxy:false,memory:ramMb,memory_overallocate:0,
      disk:diskMb,disk_overallocate:0,upload_size:100,daemon_listen:8080,daemon_sftp:2022,
      daemon_base:'/var/lib/pterodactyl/volumes'
    };
    if(!nodeAttributes){const created=await panelRequest(apiBase,apiToken,'POST','/nodes',nodePayload); nodeAttributes=created?.attributes||{};}
    else {
      // Keep a previously-created Node-1 aligned with the selected public IP/domain and direct Wings endpoint.
      await panelRequest(apiBase,apiToken,'PATCH',`/nodes/${nodeAttributes.id}`,nodePayload);
      const refreshed=await panelRequest(apiBase,apiToken,'GET',`/nodes/${nodeAttributes.id}`,null);
      nodeAttributes=refreshed?.attributes||nodeAttributes;
    }
    const nodeId=nodeAttributes.id;
    if(!nodeId) throw new Error('Panel did not return a Node ID.');
    const allocationRanges=getAllocationRanges();
    log(`Adding game allocations ${allocationRanges.map(r=>r.text).join(', ')}…`);
    const publicIp=await getInboundIPv4(c.host);
    const currentAllocations=await panelGetAll(apiBase,apiToken,`/nodes/${nodeId}/allocations`);
    const existingPorts=new Set(currentAllocations.filter(x=>(x.attributes||{}).ip===publicIp).map(x=>String((x.attributes||{}).port)));
    const missingPorts=missingAllocationSpecs(allocationRanges,existingPorts);
    for(let i=0;i<missingPorts.length;i+=100) await panelRequest(apiBase,apiToken,'POST',`/nodes/${nodeId}/allocations`,{ip:publicIp,ports:missingPorts.slice(i,i+100)});
    const verifiedAllocations=await panelGetAll(apiBase,apiToken,`/nodes/${nodeId}/allocations`);
    const usableAllocations=verifiedAllocations.map(x=>x.attributes||{}).filter(x=>x.ip===publicIp && Number.isInteger(Number(x.port)) && Number(x.id)>0 && !x.assigned);
    const usablePorts=new Set(usableAllocations.map(x=>Number(x.port)));
    const requiredPorts=allocationRanges.flatMap(r=>Array.from({length:r.end-r.start+1},(_,i)=>r.start+i));
    const missingUsable=requiredPorts.filter(port=>!usablePorts.has(port));
    if(missingUsable.length) throw new Error(`Node allocations are incomplete on ${publicIp}. Missing, assigned or invalid allocation IDs for ports: ${missingUsable.join(', ')}.`);
    log(`Verified ${usableAllocations.length} free allocations on ${publicIp}: ${allocationRanges.map(r=>r.text).join(', ')}.`);
    if(c.nodeScheme==='https'){
      log('Issuing a TLS certificate for the Wings hostname…');
      const cert = `set -Eeuo pipefail
if ! certbot certonly --webroot -w /var/www/pterodactyl/public --non-interactive --agree-tos --email ${q(c.adminEmail)} -d ${q(c.nodeDomain)}; then echo '⚠️ Wings hostname certificate issuance failed. The Panel certificate fallback remains in place; check DNS and rerun certbot after propagation.'; fi
`;
      await exec(ssh, `bash -lc ${q(cert)}`, log);
    } else log('IP node selected: skipping DNS certificate issuance; Wings is configured for direct public HTTP on port 8080. The provider firewall/security-group must allow TCP 8080 and SFTP 2022.');
    log('Generating the node-specific Wings configuration from Panel…');
    const config = await exec(ssh, `cd /var/www/pterodactyl && php artisan p:node:configuration ${Number(nodeId)}`, ()=>{});
    if (!config.includes('token') || !config.includes('remote')) throw new Error('Panel did not return a recognizable Wings configuration.');
    const configB64 = Buffer.from(config).toString('base64');
    const writeConfig = `set -Eeuo pipefail
install -d -m 700 /etc/pterodactyl
printf %s ${q(configB64)} | base64 -d > /etc/pterodactyl/config.yml
python3 - <<'PYCFG'
import yaml
p='/etc/pterodactyl/config.yml'
with open(p) as f: d=yaml.safe_load(f) or {}
api=d.setdefault('api',{})
api['host']='0.0.0.0'
api['port']=8080
# Keep Panel-generated TLS settings for DNS nodes; IP nodes use direct HTTP on 8080.
if '${c.nodeScheme}' == 'http':
    api.setdefault('ssl',{})['enabled']=False
with open(p,'w') as f: yaml.safe_dump(d,f,sort_keys=False)
PYCFG
chmod 600 /etc/pterodactyl/config.yml
`;
    await exec(ssh, `bash -lc ${q(writeConfig)}`, log);
    const ufwRules=allocationRanges.flatMap(r=>{const portSpec=r.start===r.end?String(r.start):`${r.start}:${r.end}`;return [`ufw allow ${portSpec}/tcp`,`ufw allow ${portSpec}/udp`];});
    const ufwSetup=`if command -v ufw >/dev/null 2>&1 && ufw status | grep -q 'Status: active'; then ufw allow 22/tcp; ufw allow 80/tcp; ufw allow 443/tcp; ufw allow 8080/tcp; ufw allow 2022/tcp; ${ufwRules.join('; ')}; fi`;
    await exec(ssh,`bash -lc ${q(ufwSetup)}`,log);
    log('Starting Wings and checking the systemd service…');
    await exec(ssh,`bash -lc ${q(`set -Eeuo pipefail
systemctl enable --now wings
sleep 5
systemctl is-active --quiet wings
/usr/local/bin/wings --version
awk -v h1='${c.nodeDomain}' -v h2='${c.panelDomain}' '{keep=1; for(i=2;i<=NF;i++) if($i==h1 || $i==h2) keep=0; if(keep) print}' /etc/hosts >/tmp/toyin-hosts && cat /tmp/toyin-hosts >/etc/hosts
printf '127.0.0.1 ${c.nodeDomain} ${c.panelDomain}\n' >>/etc/hosts
ss -ltn | grep -q ':8080 '
ss -ltn | awk '$4 ~ /(^|\])0\.0\.0\.0:8080$/ || $4 ~ /\*:8080$/ || $4 ~ /\[::\]:8080$/ {ok=1} END {exit !ok}' || { echo 'Wings is not listening on a public interface (0.0.0.0:8080 or [::]:8080).'; ss -ltnp | grep ':8080' || true; exit 1; }
WINGS_HTTP=$(curl -sS --connect-timeout 5 --max-time 15 -o /tmp/toyin-wings-probe -w '%{http_code}' http://127.0.0.1:8080/api/system || true)
case "$WINGS_HTTP" in 200|401|403|404) echo "WINGS_LOCAL_HTTP_API=$WINGS_HTTP";; *) echo "Wings local HTTP API on 127.0.0.1:8080 failed: HTTP $WINGS_HTTP"; exit 1;; esac
`)}`,log);
    const apiCheck = await panelRequest(apiBase, apiToken, 'GET', `/nodes/${nodeId}`, null);
    if (Number(apiCheck?.attributes?.id) !== Number(nodeId)) throw new Error('Node verification failed.');
    const keyIdentifier=apiToken.slice(0,16);
    const deleteKeyPhp = String.raw`require 'vendor/autoload.php'; $app=require 'bootstrap/app.php'; $kernel=$app->make(\Illuminate\Contracts\Console\Kernel::class); $kernel->bootstrap(); \Pterodactyl\Models\ApiKey::where('identifier', ${JSON.stringify(keyIdentifier)})->delete();`;
    await runPanelPhp(ssh, deleteKeyPhp);
    log('Panel API, location, node, allocations, generated Wings config and Wings service verified. Wings is bound to 0.0.0.0:8080; provider-level inbound access must still be enabled.');
    return {preflight:pre, panelUrl:c.panelUrl, nodeDomain:c.nodeDomain, nodeId, nodeName, wingsServiceManager:'systemd', ssh, eggsImported, allocationRanges:allocationRanges.map(r=>r.text)};
  } catch(e) { throw e; }
}
module.exports={provision,provisionPelican,exec,connectSSH,panelRequest};
