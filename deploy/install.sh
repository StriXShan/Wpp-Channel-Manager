#!/usr/bin/env bash
# Instala o actualiza WCM en un VPS Ubuntu 24.04 limpio.
#
# Uso (como root, con WCM.zip en la misma carpeta):
#   bash install.sh wcmanager.lat
#
# Hace todo: Node.js, la app como servicio que arranca sola, Nginx, HTTPS con
# Let's Encrypt, firewall y copia de seguridad diaria. Se puede volver a correr
# con un zip nuevo para actualizar: los datos (base, sesiones de WhatsApp e
# imágenes) no se tocan.
set -euo pipefail

DOMAIN="${1:-}"
ZIP="${2:-WCM.zip}"
APP=/opt/wcm
DATA=/var/lib/wcm
ENV_FILE=/etc/wcm.env

say() { printf '\n\033[1;32m==> %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31mError: %s\033[0m\n' "$*" >&2; exit 1; }

[ "$(id -u)" = 0 ] || die "Corré el script como root."
[ -n "$DOMAIN" ] || die "Falta el dominio. Ejemplo: bash install.sh wcmanager.lat"
[ -f "$ZIP" ] || die "No encuentro $ZIP en esta carpeta. Subilo con scp primero."

say "Actualizando el sistema e instalando programas"
export DEBIAN_FRONTEND=noninteractive
apt-get update -q
apt-get upgrade -yq
apt-get install -yq curl unzip rsync nginx certbot python3-certbot-nginx ufw unattended-upgrades

# Las publicaciones salen según el reloj del servidor: se lo mantiene en hora
# por internet (NTP) para que no se atrase ni se adelante.
timedatectl set-ntp true || true

# Con 2 GB de RAM, npm install y sharp pueden quedarse sin memoria: se suma
# un archivo de intercambio (swap) de 2 GB si el servidor casi no tiene.
SWAP_MB=$(free -m | awk '/^Swap:/ {print $2}')
if [ "${SWAP_MB:-0}" -lt 1024 ] && [ ! -f /swapfile ]; then
  say "Creando 2 GB de swap"
  fallocate -l 2G /swapfile 2>/dev/null || dd if=/dev/zero of=/swapfile bs=1M count=2048 status=none
  chmod 600 /swapfile
  mkswap /swapfile >/dev/null
  swapon /swapfile
  grep -q '^/swapfile ' /etc/fstab || echo '/swapfile none swap sw 0 0' >> /etc/fstab
  echo 'vm.swappiness=10' > /etc/sysctl.d/99-wcm-swap.conf
  sysctl -q -p /etc/sysctl.d/99-wcm-swap.conf
fi

if ! command -v node >/dev/null || [ "$(node -p 'process.versions.node.split(".")[0]')" -lt 22 ]; then
  say "Instalando Node.js 22"
  curl -fsSL https://deb.nodesource.com/setup_22.x | bash -
  apt-get install -yq nodejs
fi

say "Copiando la app"
id wcm >/dev/null 2>&1 || useradd --system --home "$DATA" --shell /usr/sbin/nologin wcm
TMP=$(mktemp -d)
unzip -q "$ZIP" -d "$TMP"
SRC="$TMP/WCM"; [ -d "$SRC" ] || SRC="$TMP"
[ -f "$SRC/package.json" ] || die "El zip no parece de WCM."
mkdir -p "$APP" "$DATA"
rsync -a --delete --exclude node_modules --exclude data "$SRC"/ "$APP"/
rm -rf "$TMP"
cd "$APP"
npm ci --omit=dev --no-audit --no-fund
chown -R root:root "$APP"
# rsync -a copia los permisos de la carpeta temporal (mktemp -d = 700) y el servicio, que corre
# como wcm, no puede entrar a la app. Se deja legible para todos y escribible solo por root.
chmod -R u=rwX,go=rX "$APP"
chown -R wcm:wcm "$DATA"
chmod 700 "$DATA"

if [ ! -f "$ENV_FILE" ]; then
  cat > "$ENV_FILE" <<CONF
PORT=3000
HOST=127.0.0.1
DATA_DIR=$DATA
TZ=America/Argentina/Buenos_Aires
SECURE_COOKIES=true
TRUST_PROXY=loopback
SETUP_TOKEN=$(head -c 12 /dev/urandom | base64 | tr -d '+/=')
CONF
  chmod 600 "$ENV_FILE"
fi

say "Creando el servicio"
cat > /etc/systemd/system/wcm.service <<UNIT
[Unit]
Description=WCM - Wpp Channel Manager
After=network-online.target
Wants=network-online.target

[Service]
User=wcm
Group=wcm
WorkingDirectory=$APP
EnvironmentFile=$ENV_FILE
ExecStart=/usr/bin/node --disable-warning=ExperimentalWarning src/server.js
Restart=always
RestartSec=5
NoNewPrivileges=true
ProtectSystem=strict
ProtectHome=true
PrivateTmp=true
ReadWritePaths=$DATA

[Install]
WantedBy=multi-user.target
UNIT
systemctl daemon-reload
systemctl enable wcm >/dev/null
START=$(date '+%Y-%m-%d %H:%M:%S')
systemctl restart wcm

say "Configurando Nginx"
cat > /etc/nginx/sites-available/wcm <<NGINX
server {
    listen 80;
    listen [::]:80;
    server_name $DOMAIN www.$DOMAIN;
    client_max_body_size 12m;
    server_tokens off;
    access_log off;

    location / {
        proxy_pass http://127.0.0.1:3000;
        proxy_set_header Host \$host;
        proxy_set_header X-Forwarded-For \$proxy_add_x_forwarded_for;
        proxy_set_header X-Forwarded-Proto \$scheme;
    }
}
NGINX
ln -sf /etc/nginx/sites-available/wcm /etc/nginx/sites-enabled/wcm
rm -f /etc/nginx/sites-enabled/default
# Nginx sin mostrar su versión y sin TLS viejos (1.0/1.1) en ningún sitio.
grep -qE '^\s*server_tokens' /etc/nginx/nginx.conf || echo 'server_tokens off;' > /etc/nginx/conf.d/wcm-hardening.conf
sed -i -E 's/^(\s*ssl_protocols)\s+[^;]*;/\1 TLSv1.2 TLSv1.3;/' /etc/nginx/nginx.conf
nginx -t -q
systemctl reload nginx

say "Firewall: solo SSH y web"
ufw allow OpenSSH >/dev/null
ufw allow 'Nginx Full' >/dev/null
ufw --force enable >/dev/null

say "Copia de seguridad diaria (se guardan las últimas 7 en /root/backups)"
cat > /etc/cron.daily/wcm-backup <<'CRON'
#!/bin/sh
# Copia diaria de WCM: base de datos (copia consistente), sesión de WhatsApp y /etc/wcm.env.
# Las imágenes (uploads) NO van: pesan mucho y casi no cambian. Si se pierde una, el panel avisa
# en Próximas y en la publicación que falla, para volver a subirla.
# Se guardan las últimas 7 en /root/backups. Restaurar: tar -xzf ... -C /var/lib wcm; wcm.env va a /etc.
set -e
umask 077
mkdir -p /root/backups && chmod 700 /root/backups
TMP=$(mktemp -d)
trap 'rm -rf "$TMP"' EXIT
mkdir "$TMP/wcm"
node --disable-warning=ExperimentalWarning -e 'const{DatabaseSync}=require("node:sqlite");new DatabaseSync(process.argv[1],{readOnly:true}).prepare("VACUUM INTO ?").run(process.argv[2])' /var/lib/wcm/app.db "$TMP/wcm/app.db"
tar -cf "$TMP/b.tar" --exclude='wcm/app.db*' --exclude='wcm/uploads' -C /var/lib wcm -C /etc wcm.env
tar -rf "$TMP/b.tar" -C "$TMP" wcm/app.db
OUT=/root/backups/wcm-$(date +%F).tar.gz
gzip -c "$TMP/b.tar" > "$OUT.tmp" && mv "$OUT.tmp" "$OUT"
ls -1t /root/backups/wcm-*.tar.gz | tail -n +8 | xargs -r rm -f
CRON
chmod 755 /etc/cron.daily/wcm-backup

say "Certificado HTTPS"
HTTPS=0
DOMAINS="-d $DOMAIN"
getent hosts "www.$DOMAIN" >/dev/null && DOMAINS="$DOMAINS -d www.$DOMAIN"
if certbot --nginx $DOMAINS --non-interactive --agree-tos --register-unsafely-without-email --redirect; then
  HTTPS=1
else
  echo "No se pudo sacar el certificado. Lo más común: el dominio todavía no apunta a este servidor."
  echo "Esperá unos minutos y volvé a correr: bash install.sh $DOMAIN"
fi

sleep 2
systemctl is-active --quiet wcm || { journalctl -u wcm -n 30 --no-pager; die "La app no arrancó (arriba está el motivo)."; }

say "Listo"
if [ "$HTTPS" = 1 ]; then echo "Panel: https://$DOMAIN"; else echo "Falta HTTPS: el panel todavía no se puede usar desde afuera."; fi
if journalctl -u wcm --since "$START" --no-pager 2>/dev/null | grep -q 'Primer uso'; then
  echo "Código de instalación para crear el administrador: $(grep ^SETUP_TOKEN= "$ENV_FILE" | cut -d= -f2)"
fi
echo "Ver registros: journalctl -u wcm -f    Reiniciar: systemctl restart wcm"
