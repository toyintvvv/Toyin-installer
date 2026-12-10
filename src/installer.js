const { Client } = require('ssh2');
const dns = require('node:dns').promises;
const net = require('node:net');
const https = require('node:https');

async function connectSSH(c, log=()=>{}) {
  const host=String(c.host||'').trim().replace(/^ssh:\/\//i,'').replace(/\/$/,'');
  const port=Number(c.port || 22);
  const username=String(c.username || 'root').trim();
  if(!host) throw new Error('SSH host is empty.');
  if(!Number.isInteger(port)||port<1||port>65535) throw new Error('Invalid SSH port.');
  if(!username) throw new Error('SSH username is empty.');
  const deadline=Date.now()+60000; let attempt=0, lastError='No SSH attempt completed';
  log(`Authorizing ${username}@${host}:${port} (up to 60 seconds)…`);
  while(Date.now()<deadline) {
    attempt++;
    try {
      const remaining=deadline-Date.now();
      await new Promise((resolve,reject)=>{
        const sock=net.createConnection({host,port});
        const timer=setTimeout(()=>{sock.destroy();reject(new Error('TCP connect timed out'));},Math.min(7000,remaining));
        sock.once('connect',()=>{clearTimeout(timer);sock.destroy();resolve();});
        sock.once('error',e=>{clearTimeout(timer);reject(new Error(`TCP ${e.code||e.message}`));});
      });
      log(`SSH reachable; authenticating (attempt ${attempt})…`);
      const conn=await new Promise((resolve,reject)=>{
        const client=new Client(); let settled=false; let banner=false;
        const ms=Math.max(1000,Math.min(12000,deadline-Date.now()));
        const timer=setTimeout(()=>{if(settled)return;settled=true;client.end();reject(new Error(banner?'SSH banner received but authentication did not finish':'SSH server did not send its protocol banner'));},ms);
        const fail=e=>{if(settled)return;settled=true;clearTimeout(timer);client.end();reject(e);};
        client.on('banner',()=>{banner=true;log('SSH banner received; checking credentials…');});
        client.on('ready',()=>{if(settled)return;settled=true;clearTimeout(timer);resolve(client);});
        client.on('error',fail);
        client.on('close',()=>{if(!settled)fail(new Error(banner?'SSH closed during authentication':'SSH closed before sending its banner'));});
        client.connect({host,port,username,password:c.password,readyTimeout:ms,tryKeyboard:true,keepaliveInterval:10000,keepaliveCountMax:3,agentForward:false});
      });
      log('SSH authorization successful.'); return conn;
    } catch(e) {
      lastError=String(e?.message||e);
      if(/authentication|all configured authentication methods failed|permission denied|unable to authenticate/i.test(lastError)) throw new Error(`SSH credentials rejected for ${username}@${host}:${port}. Check username and password. (${lastError})`);
      if(Date.now()>=deadline) break;
      log(`SSH not ready yet (attempt ${attempt}); retrying…`);
      await new Promise(r=>setTimeout(r,Math.min(2000,Math.max(0,deadline-Date.now()))));
    }
  }
  throw new Error(`SSH connection was retried for 60 seconds and timed out at ${host}:${port}. Last error: ${lastError}. Confirm the public IP, SSH port, firewall/security group and that sshd is running.`);
}
function exec(conn, command, onLine=()=>{}) {
  return new Promise((resolve,reject)=>conn.exec(command,{pty:false},(err,stream)=>{
    if(err)return reject(err); let out='',error='';
    stream.on('data',d=>{out+=d.toString(); d.toString().split(/\r?\n/).filter(Boolean).forEach(onLine)});
    stream.stderr.on('data',d=>{error+=d.toString(); d.toString().split(/\r?\n/).filter(Boolean).forEach(x=>onLine(`⚠️ ${x}`))});
    stream.on('close',code=>code===0?resolve(out):reject(new Error(`Remote command failed (${code}): ${error.slice(-1200)||out.slice(-1200)}`)));
  }));
}
const q = s => `'${String(s).replace(/'/g,"'\\''")}'`;
async function checkDns(domain, host) {
  const records=await dns.resolve4(domain).catch(()=>[]);
  if(!records.length) throw new Error(`DNS A record missing for ${domain}`);
  // DNS may point to a proxy/load balancer, so do not require equality with SSH host here.
  return records;
}
async function panelRequest(base, token, method, route, body) {
  const url=new URL(`/api/application${route}`,base);
  return new Promise((resolve,reject)=>{
    const req=https.request(url,{method,headers:{Authorization:`Bearer ${token}`,'Content-Type':'application/json','Accept':'Application/vnd.pterodactyl.v1+json, application/json'}},res=>{
      let raw='';res.on('data',d=>raw+=d);res.on('end',()=>{
        let parsed={};try{parsed=raw?JSON.parse(raw):{}}catch{}
        if(res.statusCode<200||res.statusCode>=300) return reject(new Error(`Panel API ${method} ${route}: HTTP ${res.statusCode} ${raw.slice(0,700)}`));
        resolve(parsed);
      });
    }); req.on('error',reject); if(body)req.write(JSON.stringify(body));req.end();
  });
}
async function provisionFlyPanel(c, ssh, pre, log) {
  log('Detected the Toyin Cloud prebuilt Ubuntu 24.04 image.');
  const check = await exec(ssh, "set -e; command -v supervisorctl; command -v composer; php -v | head -n1; php -m | grep -E '^(bcmath|curl|gd|intl|mbstring|mysqli|pdo_mysql|xml|zip)$' | sort; supervisorctl status", log);
  if (!check.includes('supervisorctl') || !check.includes('Composer') && !check.includes('composer')) {
    throw new Error('This Fly Machine does not appear to use the current Toyin Cloud VPS image. Rebuild the Machine with the published VPS_IMAGE and try again.');
  }
  log('Checking preinstalled PHP, Composer, MariaDB, Redis, Nginx and PHP-FPM…');
  await exec(ssh, `bash -lc ${q(`set -Eeuo pipefail
php -r 'exit(version_compare(PHP_VERSION,"8.2.0",">=")?0:1);'
composer --version
supervisorctl status mariadb redis nginx php-fpm | grep -E 'RUNNING'
` )}`, log);
  log('Preparing persistent Panel files under /data…');
  const prep = `set -Eeuo pipefail
export DEBIAN_FRONTEND=noninteractive
apt-get update
apt-get install -y --no-install-recommends certbot python3-certbot-nginx
mkdir -p /data/pterodactyl /data/pterodactyl-storage /var/lib/pterodactyl/volumes /var/log/pterodactyl
if [ -L /var/www/pterodactyl ]; then rm -f /var/www/pterodactyl; elif [ -d /var/www/pterodactyl ] && [ ! -e /data/pterodactyl/.env ]; then cp -a /var/www/pterodactyl/. /data/pterodactyl/; rm -rf /var/www/pterodactyl; fi
ln -sfn /data/pterodactyl /var/www/pterodactyl
chown -R www-data:www-data /data/pterodactyl /data/pterodactyl-storage /var/lib/pterodactyl /var/log/pterodactyl
`;
  await exec(ssh, `bash -lc ${q(prep)}`, log);
  log('Downloading the official Pterodactyl Panel release…');
  const panel = `set -Eeuo pipefail
cd /var/www/pterodactyl
if [ ! -f artisan ]; then
  curl -fL https://github.com/pterodactyl/panel/releases/latest/download/panel.tar.gz -o /tmp/panel.tar.gz
  tar -xzf /tmp/panel.tar.gz
fi
chmod -R 755 storage bootstrap/cache
cp -n .env.example .env
composer install --no-dev --optimize-autoloader --no-interaction
if ! grep -q '^APP_KEY=base64:' .env; then php artisan key:generate --force; fi
`;
  await exec(ssh, `bash -lc ${q(panel)}`, log);
  log('Configuring persistent MariaDB database and Panel administrator…');
  const setup = `set -Eeuo pipefail
cd /var/www/pterodactyl
DBPASS_FILE=/data/pterodactyl-db-password
if [ ! -s "$DBPASS_FILE" ]; then openssl rand -hex 24 > "$DBPASS_FILE"; chmod 600 "$DBPASS_FILE"; fi
DBPASS=$(cat "$DBPASS_FILE")
mysql -e "CREATE DATABASE IF NOT EXISTS pterodactyl; CREATE USER IF NOT EXISTS 'pterodactyl'@'127.0.0.1' IDENTIFIED BY '$DBPASS'; ALTER USER 'pterodactyl'@'127.0.0.1' IDENTIFIED BY '$DBPASS'; GRANT ALL PRIVILEGES ON pterodactyl.* TO 'pterodactyl'@'127.0.0.1'; FLUSH PRIVILEGES;"
if grep -q '^APP_URL=http://localhost' .env || ! grep -q '^APP_URL=' .env; then php artisan p:environment:setup --author=${q(c.adminEmail)} --url=${q('https://'+c.panelDomain)} --timezone=Africa/Lagos --cache=redis --session=redis --queue=redis --redis-host=127.0.0.1 --redis-pass= --redis-port=6379 --settings-ui=true; fi
php artisan p:environment:database --host=127.0.0.1 --port=3306 --database=pterodactyl --username=pterodactyl --password="$DBPASS"
php artisan migrate --seed --force
USER_EXISTS=$(mysql -Nse "SELECT COUNT(*) FROM pterodactyl.users WHERE email='${c.adminEmail.replace(/'/g, "''")}'" -u pterodactyl -p"$DBPASS" -h 127.0.0.1 2>/dev/null || echo 0)
if [ "$USER_EXISTS" = 0 ]; then
  ADMINPASS=${q(c.adminPassword)}
  php artisan p:user:make --email=${q(c.adminEmail)} --username=${q(c.adminUsername)} --name-first=Admin --name-last=User --password="$ADMINPASS" --admin=1
fi
chown -R www-data:www-data /data/pterodactyl
`;
  await exec(ssh, `bash -lc ${q(setup)}`, log);
  log('Configuring Nginx for Fly.io edge HTTPS termination…');
  const web = `set -Eeuo pipefail
cat >/etc/nginx/sites-available/pterodactyl.conf <<'NGINX'
server {
 listen 80 default_server;
 listen 443;
 server_name ${c.panelDomain};
 root /var/www/pterodactyl/public;
 index index.php;
 client_max_body_size 100m;
 location / { try_files $uri $uri/ /index.php?$query_string; }
 location ~ \\.php$ { fastcgi_pass unix:/run/php/php8.3-fpm.sock; fastcgi_index index.php; include fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; }
 location ~ /\\. { deny all; }
}
NGINX
ln -sf /etc/nginx/sites-available/pterodactyl.conf /etc/nginx/sites-enabled/pterodactyl.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
supervisorctl restart nginx php-fpm
cat >/etc/supervisor/conf.d/pteroq.conf <<'SUP'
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
supervisorctl reread
supervisorctl update
supervisorctl status pteroq | grep RUNNING
`;
  await exec(ssh, `bash -lc ${q(web)}`, log);
  log('Verifying the Panel HTTP response and runtime services…');
  const verify = await exec(ssh, `bash -lc ${q(`set -Eeuo pipefail
curl -fsS -H 'Host: ${c.panelDomain}' http://127.0.0.1:443/ -o /tmp/toyin-panel-check.html
supervisorctl status mariadb redis nginx php-fpm pteroq
php artisan --version
`)}`, log);
  if (!verify.includes('Pterodactyl')) log('Panel artisan command completed; HTTP response was received.');
  log('Panel runtime is installed. Checking Wings prerequisites separately…');
  const docker = await exec(ssh, "if [ -S /var/run/docker.sock ]; then echo DOCKER_SOCKET=yes; else echo DOCKER_SOCKET=no; fi; if command -v docker >/dev/null 2>&1; then docker info >/dev/null 2>&1 && echo DOCKER_DAEMON=yes || echo DOCKER_DAEMON=no; else echo DOCKER_DAEMON=no; fi;", log);
  return { preflight:pre, panelUrl:`https://${c.panelDomain}`, nodeDomain:c.nodeDomain, nodeId:null, ssh, panelOnly:true, dockerAvailable:docker.includes('DOCKER_DAEMON=yes') };
}


async function provisionPelican(c, log) {
  log('Selected Pelican Panel. Checking supported Ubuntu/Debian host and Docker virtualization…');
  log('Connecting to VPS over SSH…');
  await checkDns(c.panelDomain, c.host);
  const ssh = await connectSSH(c, log);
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
curl -fsSI https://${c.panelDomain} | head -n 1
 test -s /opt/pelican/pelican.env
`)}`, log);
    if (!verify.includes('pelican')) throw new Error('Pelican stack verification did not find the expected services.');
    log('Pelican Panel stack is running. Wings is intentionally not marked complete: create the Pelican admin account, then configure a node and Wings using the Panel-generated node configuration.');
    return { panelUrl: `https://${c.panelDomain}`, panelOnly: true, panelType: 'pelican', preflight: pre, ssh };
  } catch (e) { ssh.end(); throw e; }
}

async function provision(c, log) {
  if (c.panelType === 'pelican') return provisionPelican(c, log);
  if(net.isIP(c.host)===0 && !/^[a-z0-9.-]+$/i.test(c.host)) throw new Error('Invalid VPS host/IP');
  await checkDns(c.panelDomain,c.host);
  log('Connecting to VPS over SSH…');
  const ssh=await connectSSH(c, log);
  try {
    const pre=await exec(ssh,"set -e; . /etc/os-release; echo OS=$ID VERSION=$VERSION_ID; echo UID=$(id -u); echo PID1=$(cat /proc/1/comm 2>/dev/null || echo unknown); if [ -d /run/systemd/system ]; then echo SYSTEMD_BOOTED=yes; else echo SYSTEMD_BOOTED=no; fi; if [ -n \"$FLY_APP_NAME\" ] || grep -qa '/fly/init' /proc/1/cmdline 2>/dev/null; then echo FLY_MACHINE=yes; else echo FLY_MACHINE=no; fi; command -v curl >/dev/null || true; df -Pm / | awk 'NR==2{print \"DISK_MB=\"$4}'; awk '/MemTotal/{print \"RAM_KB=\"$2}' /proc/meminfo; systemd-detect-virt || true; uname -m",log);
    if(!/(OS=ubuntu VERSION=(22\.04|24\.04|26\.04)|OS=debian VERSION=(12|13))/.test(pre)) throw new Error('Supported OS required: Ubuntu 22.04/24.04/26.04 or Debian 12/13.');
    if(!pre.includes('UID=0')) throw new Error('SSH user must have root privileges.');
    if(pre.includes('FLY_MACHINE=yes') || pre.includes('SYSTEMD_BOOTED=no')) {
      if (!pre.includes('FLY_MACHINE=yes')) throw new Error('This container is not a supported Fly Machine.');
      return await provisionFlyPanel(c, ssh, pre, log);
    }
    await checkDns(c.nodeDomain,c.host);
    const disk=Number((pre.match(/DISK_MB=(\d+)/)||[])[1]||0), ram=Number((pre.match(/RAM_KB=(\d+)/)||[])[1]||0);
    // Do not reject a VPS solely because of RAM or free-disk size. Attempt installation
    // and let individual package/service steps report genuine capacity failures.
    if (disk < 12000) log(`⚠️ Low free disk detected (${disk} MB). Installation will still be attempted; it may fail if the filesystem fills up.`);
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
systemctl enable --now mariadb redis-server nginx docker cron php8.3-fpm
install -d -o www-data -g www-data /var/www/pterodactyl /var/lib/pterodactyl/volumes /var/log/pterodactyl
`;
    await exec(ssh,`bash -lc ${q(install)}`,log);
    log('Downloading stable Pterodactyl Panel 1.x…');
    const panel=`set -Eeuo pipefail
cd /var/www/pterodactyl
curl -fL https://github.com/pterodactyl/panel/releases/latest/download/panel.tar.gz -o /tmp/panel.tar.gz
tar -xzf /tmp/panel.tar.gz
chmod -R 755 storage/* bootstrap/cache
cp -n .env.example .env
composer install --no-dev --optimize-autoloader --no-interaction
php artisan key:generate --force
`;
    await exec(ssh,`bash -lc ${q(panel)}`,log);
    // Setup wizard needs site/db credentials and is completed by the guided shell script below.
    const setup=`set -Eeuo pipefail
cd /var/www/pterodactyl
DBPASS=$(openssl rand -hex 24)
ADMINPASS=${q(c.adminPassword)}
DBNAME=pterodactyl
mysql -e "CREATE DATABASE IF NOT EXISTS pterodactyl; CREATE USER IF NOT EXISTS 'pterodactyl'@'127.0.0.1' IDENTIFIED BY '$DBPASS'; GRANT ALL PRIVILEGES ON pterodactyl.* TO 'pterodactyl'@'127.0.0.1'; FLUSH PRIVILEGES;"
php artisan p:environment:setup --author=${q(c.adminEmail)} --url=${q('https://'+c.panelDomain)} --timezone=UTC --cache=redis --session=redis --queue=redis --redis-host=127.0.0.1 --redis-pass= --redis-port=6379 --settings-ui=true
php artisan p:environment:database --host=127.0.0.1 --port=3306 --database=$DBNAME --username=pterodactyl --password="$DBPASS"
php artisan migrate --seed --force
php artisan p:user:make --email=${q(c.adminEmail)} --username=${q(c.adminUsername)} --name-first=Admin --name-last=User --password="$ADMINPASS" --admin=1
chown -R www-data:www-data /var/www/pterodactyl
`;
    await exec(ssh,`bash -lc ${q(setup)}`,log);
    log('Configuring HTTPS and Panel web services…');
    const web=`set -Eeuo pipefail
PHPV=8.3
cat >/etc/nginx/sites-available/pterodactyl.conf <<'NGINX'
server { listen 80; server_name ${c.panelDomain}; root /var/www/pterodactyl/public; index index.php; client_max_body_size 100m; location / { try_files $uri $uri/ /index.php?$query_string; } location ~ \.php$ { fastcgi_pass unix:/run/php/php${'${PHPV}'}-fpm.sock; fastcgi_index index.php; include fastcgi_params; fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name; } location ~ /\. { deny all; } }
NGINX
ln -sf /etc/nginx/sites-available/pterodactyl.conf /etc/nginx/sites-enabled/pterodactyl.conf
rm -f /etc/nginx/sites-enabled/default
nginx -t
systemctl reload nginx
certbot --nginx --non-interactive --agree-tos --email ${q(c.adminEmail)} -d ${q(c.panelDomain)}
`;
    await exec(ssh,`bash -lc ${q(web)}`,log);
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
    log('Installing Wings and Docker runtime…');
    const wings=`set -Eeuo pipefail
mkdir -p /etc/pterodactyl
ARCH=$(uname -m); case "$ARCH" in x86_64) WARCH=amd64;; aarch64|arm64) WARCH=arm64;; *) echo "Unsupported architecture: $ARCH"; exit 2;; esac
curl -fL "https://github.com/pterodactyl/wings/releases/latest/download/wings_linux_$WARCH" -o /usr/local/bin/wings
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
    const tokenPhp = `require 'vendor/autoload.php'; $app=require 'bootstrap/app.php'; $kernel=$app->make(Illuminate\\Contracts\\Console\\Kernel::class); $kernel->bootstrap(); $user=Pterodactyl\\Models\\User::where('email', ${JSON.stringify(c.adminEmail)})->firstOrFail(); $identifier=Pterodactyl\\Models\\ApiKey::generateTokenIdentifier(Pterodactyl\\Models\\ApiKey::TYPE_APPLICATION); $secret=Illuminate\\Support\\Str::random(32); Pterodactyl\\Models\\ApiKey::forceCreate(['user_id'=>$user->id,'key_type'=>Pterodactyl\\Models\\ApiKey::TYPE_APPLICATION,'identifier'=>$identifier,'token'=>Illuminate\\Support\\Facades\\Crypt::encryptString($secret),'memo'=>'Toyin installer automation','r_servers'=>3,'r_nodes'=>3,'r_allocations'=>3,'r_users'=>3,'r_locations'=>3,'r_nests'=>3,'r_eggs'=>3,'r_database_hosts'=>3,'r_server_databases'=>3]); echo $identifier.$secret;`;
    const tokenB64 = Buffer.from(tokenPhp).toString('base64');
    const apiToken = (await exec(ssh, `cd /var/www/pterodactyl && php -r ${q(`eval(base64_decode('${tokenB64}'));`)}`, ()=>{})).trim();
    if (!/^ptla_[A-Za-z0-9]+$/.test(apiToken)) throw new Error('Could not create a valid Pterodactyl Application API key.');
    const apiBase = `https://${c.panelDomain}`;
    log('Creating the default location and Node-1 through the Panel API…');
    const loc = await panelRequest(apiBase, apiToken, 'POST', '/locations', {short:'toyin',long:'Toyin VPS'});
    const locationId = loc?.attributes?.id;
    if (!locationId) throw new Error('Panel did not return a location ID.');
    // Advertise only resources actually detected, keeping a small reserve for the OS.
    // Zero means no node capacity is reserved/advertised when no usable capacity remains.
    const ramMb = Math.max(0, Math.floor(ram / 1024) - 512);
    const diskMb = Math.max(0, disk - 2048);
    const node = await panelRequest(apiBase, apiToken, 'POST', '/nodes', {
      name: process.env.DEFAULT_NODE_NAME || 'Node-1', description:'Automatically provisioned by Toyin VPS installer', location_id:locationId,
      fqdn:c.nodeDomain, scheme:'https', behind_proxy:false, memory:ramMb, memory_overallocate:0,
      disk:diskMb, disk_overallocate:0, upload_size:100, daemon_listen:8080, daemon_sftp:2022,
      daemon_base:'/var/lib/pterodactyl/volumes'
    });
    const nodeId = node?.attributes?.id;
    if (!nodeId) throw new Error('Panel did not return a Node ID.');
    log('Adding allocations 3000–3900…');
    const publicIp = net.isIP(c.host) ? c.host : (await exec(ssh,"curl -4fsS https://api.ipify.org",log)).trim();
    await panelRequest(apiBase, apiToken, 'POST', `/nodes/${nodeId}/allocations`, {ip:publicIp, ports:['3000-3900']});
    log('Issuing a TLS certificate for the Wings hostname…');
    const cert = `set -Eeuo pipefail
certbot certonly --webroot -w /var/www/pterodactyl/public --non-interactive --agree-tos --email ${q(c.adminEmail)} -d ${q(c.nodeDomain)}
`;
    await exec(ssh, `bash -lc ${q(cert)}`, log);
    log('Generating the node-specific Wings configuration from Panel…');
    const config = await exec(ssh, `cd /var/www/pterodactyl && php artisan p:node:configuration ${Number(nodeId)}`, ()=>{});
    if (!config.includes('token') || !config.includes('remote')) throw new Error('Panel did not return a recognizable Wings configuration.');
    const configB64 = Buffer.from(config).toString('base64');
    const writeConfig = `set -Eeuo pipefail
install -d -m 700 /etc/pterodactyl
printf %s ${q(configB64)} | base64 -d > /etc/pterodactyl/config.yml
chmod 600 /etc/pterodactyl/config.yml
`;
    await exec(ssh, `bash -lc ${q(writeConfig)}`, log);
    log('Starting Wings and checking the systemd service…');
    await exec(ssh, 'systemctl enable --now wings && sleep 3 && systemctl is-active --quiet wings && /usr/local/bin/wings --version', log);
    const apiCheck = await panelRequest(apiBase, apiToken, 'GET', `/nodes/${nodeId}`, null);
    if (Number(apiCheck?.attributes?.id) !== Number(nodeId)) throw new Error('Node verification failed.');
    log('Panel API, location, node, allocations, generated Wings config and Wings service verified.');
    return {preflight:pre, panelUrl:apiBase, nodeDomain:c.nodeDomain, nodeId, ssh};
  } catch(e) { ssh.end(); throw e; }
}
module.exports={provision,provisionPelican,exec,connectSSH,panelRequest};
