# WCM · Wpp Channel Manager

<img src="public/logo.svg" alt="" width="72">

Panel web para programar publicaciones en canales de WhatsApp. Se vinculan uno o más números escaneando un QR (como WhatsApp Web), se cargan publicaciones de texto, imagen o encuesta con día y hora, y el sistema las publica solo.

> **Importante:** WhatsApp no tiene una vía oficial para publicar en canales. Este sistema usa [Baileys](https://github.com/WhiskeySockets/Baileys), una librería no oficial que se conecta como un dispositivo vinculado. Va contra los términos de WhatsApp y un número puede ser bloqueado. Usá números dedicados, no personales, y publicá a un ritmo normal.

## Qué hace

- **Números:** vincular varios WhatsApp, cada uno con su QR. La sesión queda guardada y se reconecta sola al reiniciar.
- **Canales:** se agregan pegando el link del canal (`https://whatsapp.com/channel/…`). El número tiene que ser administrador.
- **Publicaciones:** texto (con formato de WhatsApp), imagen con texto al pie, o encuesta (2 a 12 opciones, una o varias respuestas). La encuesta puede llevar una imagen arriba, con texto al pie opcional (se publican seguidas), y puede ser un **cuestionario** con respuesta correcta. Vista previa mientras se escribe.
- **Programación:** a la hora elegida se publica sola. Botón "Publicar ahora" para probar.
- **Biblioteca:** las imágenes del equipo guardadas en el panel (en vez de Drive), con nombre y buscador. Se suben de a varias, se eligen al armar una publicación y todo lo que se sube en una publicación queda guardado ahí.
- **Próximas e Historial:** agenda por día y lo publicado, cancelado o fallido con el motivo, las dos con buscador. Cualquier publicación se puede duplicar para reusarla.
- **Guía de uso:** sección *Ayuda* dentro del panel, paso a paso y según el rol (contenidos, administrador, superadmin), con accesos directos desde las pantallas principales.
- **Usuarios:** rol *Contenidos* (carga y ve sus publicaciones) y rol *Administrador* (ve las de todos, maneja números, canales y usuarios). Nadie puede registrarse solo: el primer administrador se crea con el código de instalación y las demás cuentas, y sus roles, las crea y cambia un administrador.
- **Fallas:** si un número está desconectado a la hora de publicar, se reintenta durante 15 minutos y después queda como "Falló" con el motivo, para reprogramarla.

## Probarlo en una computadora

Necesita Node.js 22.13 o más nuevo.

```bash
npm install
npm start
```

Abrí http://localhost:3000 y creá el usuario administrador. Te va a pedir el **código de instalación**, que aparece en la consola al arrancar (`Primer uso: el código de instalación…`). Después y en **Números y canales** agregá un número de prueba y escaneá el QR desde el celular (WhatsApp → Dispositivos vinculados → Vincular un dispositivo).

## Instalarlo en un VPS

### Con el script (Ubuntu 24.04, sin Docker)

`deploy/install.sh` deja todo andando en un VPS limpio: 2 GB de swap si el VPS casi no tiene, Node.js 22, la app como servicio (`wcm`) que arranca sola y solo escucha en `127.0.0.1`, Nginx con HTTPS de Let's Encrypt, firewall (solo SSH y web) y una copia diaria de los datos en `/root/backups` (base, `/etc/wcm.env` y sesiones de WhatsApp; las imágenes no, para que pese poco: si falta una, el panel lo avisa en Próximas para volver a subirla). Antes, el dominio tiene que apuntar a la IP del VPS (registro A).

```bash
# desde tu compu, con WCM.zip (git archive --prefix=WCM/) e install.sh en la misma carpeta
scp WCM.zip install.sh root@IP_DEL_VPS:/root/
ssh root@IP_DEL_VPS
bash install.sh tudominio.com
```

Al final muestra el código de instalación. Para actualizar, subí un zip nuevo y volvé a correr el mismo comando: los datos en `/var/lib/wcm` no se tocan. La configuración queda en `/etc/wcm.env`.

### Con Docker

Con Docker (lo más simple):

```bash
git clone https://github.com/StriXShan/Wpp-Channel-Manager.git
cd Wpp-Channel-Manager
docker compose up -d --build
```

El panel queda en el puerto 3000. Para crear el primer administrador necesitás el código de instalación que muestra `docker compose logs panel`. Así nadie que entre antes al servidor recién instalado puede quedarse con la cuenta de administrador. Los datos (base, sesiones de WhatsApp e imágenes) se guardan en la carpeta `data/`: **hacé copia de seguridad de esa carpeta**.

Para usarlo desde afuera conviene ponerle un dominio con HTTPS (por ejemplo con Caddy o Nginx delante) y configurar `SECURE_COOKIES=true`.

## Clientes

Para vender el panel a otras personas, cada cliente es una **cuenta** separada:

- Quien instala el sistema (el que crea el primer usuario) es el **superadministrador**. En *Clientes* crea cada cliente con su administrador y lo **activa o desactiva** con un botón. Opcionalmente, una fecha en la que se desactiva sola. El precio y el cobro se arreglan por fuera del panel.
- El administrador de cada cliente crea las cuentas de su equipo en *Usuarios*, hasta la cantidad que le diste (2 por defecto, sin contarlo a él). "+1 usuario" le suma uno.
- **Números por usuario:** el único sin límite es el superadministrador. Todos los demás (clientes y también el resto de los usuarios de la cuenta principal) tienen tope. Cada persona vincula hasta 2 números a su nombre (se cambia por cliente) y ve solo los suyos. El administrador ve los de todo su equipo y puede cargar números "para toda la cuenta", que usa todo el equipo; esos cuentan en el límite del administrador, sumados a los que tenga a su nombre (con límite 2, entre los suyos y los de toda la cuenta tiene hasta 2).
- Cada cliente ve solo lo suyo (números, canales, publicaciones, biblioteca, imágenes) y lo de los que dependen de él; nunca lo de otros clientes.
- Cliente desactivado: nadie de la cuenta entra, sus publicaciones programadas no salen (quedan como fallidas con el motivo) y sus números quedan **en pausa**: se desconectan de WhatsApp pero siguen vinculados. Al activarlo se reconectan solos, sin escanear el QR.
- **Espacio para imágenes:** cada cliente tiene 200 MB (se cambia en *Editar datos*). Al llenarse, no se puede subir más y el panel pide borrar imágenes que no se usen en la *Biblioteca*; la barra de uso aparece ahí y en *Mi plan*. Tu cuenta principal no tiene cupo.
- En *Mi plan* el admin del cliente ve su estado, sus límites y el contacto que cargás en *Clientes*.
- Al actualizar una instalación con datos, todo lo existente pasa a la *Cuenta principal*, que nunca se desactiva ni tiene límite de usuarios (los números sí: solo el superadministrador no tiene tope), y el primer administrador queda como superadministrador.

## Si te roban el usuario

Para no perder el control del servicio aunque alguien consiga tu contraseña:

1. **Dos pasos sí o sí.** En *Mi cuenta*, activá la verificación en dos pasos. Al activarla aparecen 10 códigos de respaldo: guardalos fuera de la compu (en papel o en un gestor de contraseñas). Cada uno sirve una vez para entrar si perdés el celular. El panel le avisa al superadmin mientras no los tenga activados.
2. **Un superadmin de respaldo.** En *Usuarios*, a otro administrador de la cuenta principal le das "Hacer superadmin de respaldo" (pide tu contraseña). Desde el panel, un superadmin no puede borrar ni tocar a otro, así que un intruso tampoco puede sacar al de respaldo.
3. **Mirá quién entró.** En *Mi cuenta* están los últimos ingresos con la IP y el botón "Cerrar sesión en todos los otros dispositivos". En *Clientes → Registro de actividad* quedan los ingresos, los intentos fallidos y cada cambio en clientes, planes y usuarios.
4. **Recuperación desde el servidor (la llave maestra).** El que tiene acceso SSH al VPS siempre recupera el control, aunque el intruso haya cambiado la contraseña y los dos pasos:

   ```bash
   cd /opt/wcm
   sudo -u wcm DATA_DIR=/var/lib/wcm node --disable-warning=ExperimentalWarning scripts/recover.js            # lista los superadmins
   sudo -u wcm DATA_DIR=/var/lib/wcm node --disable-warning=ExperimentalWarning scripts/recover.js jefe --solo
   ```

   Esto le pone una contraseña nueva a `jefe` (la muestra en pantalla), le saca los dos pasos, lo deja como superadmin, cierra todas las sesiones de la cuenta principal y, con `--solo`, le saca el superadmin a cualquier otro. Si el usuario no existe, lo crea. Los clientes no se enteran: sus sesiones siguen abiertas. Después entrá, cambiá la contraseña, activá los dos pasos y revisá el registro de actividad. Si el login dice "demasiados intentos", reiniciá con `systemctl restart wcm`. En una compu (sin VPS) es lo mismo desde la carpeta del panel: `npm run recover -- jefe`.

   Por eso el acceso SSH al VPS tiene que estar bien cuidado: con llave y no con contraseña, y con la llave solo en tus equipos.

Los intentos de login ya tenían límite: 5 fallidos por usuario e IP bloquean 15 minutos.

## Seguridad

La carpeta `data/whatsapp` contiene las sesiones de los números: quien la tenga puede publicar como ellos. Tratala como una contraseña.

Lo que ya trae el panel:

- Contraseñas cifradas (bcrypt) y cookies de sesión `HttpOnly`.
- **Verificación en dos pasos** opcional por usuario (en "Mi cuenta"), con cualquier app de códigos. Un administrador puede quitarla si alguien pierde el celular.
- Bloqueo de 15 minutos después de 5 intentos de login fallidos.
- Rechazo de formularios enviados desde otros sitios y encabezados de seguridad.
- **Fotos sin datos ocultos:** al subir una imagen se borran la ubicación GPS, el modelo del celular, la fecha y demás datos EXIF antes de guardarla. WhatsApp publica las imágenes de canales tal cual, así que sin esto esos datos llegarían a los seguidores.
- El panel pide a los buscadores que no lo indexen y no guarda registros de IP de quienes entran.

Lo que conviene hacer al instalarlo:

1. **Panel solo accesible por VPN privada (recomendado).** Instalá [Tailscale](https://tailscale.com) en el VPS y en las computadoras y celulares del equipo, y no abras el puerto 3000 a internet. En `docker-compose.yml` cambiá `"3000:3000"` por `"127.0.0.1:3000:3000"` y entrá con `tailscale serve 3000` o con la IP de Tailscale del VPS.
2. **Si el panel tiene que estar abierto a internet:** ponele un dominio con HTTPS (por ejemplo [Caddy](https://caddyserver.com): `reverse_proxy localhost:3000`), configurá `SECURE_COOKIES=true` y usá contraseñas largas.
3. **Firewall:** con `ufw`, dejá abierto solo SSH (y 443 si usás HTTPS público). Entrá por SSH con llave, no con contraseña.
4. **Copias de seguridad:** copia diaria y cifrada de la carpeta `data/` fuera del VPS.
5. **Actualizaciones:** mantené al día el sistema del VPS y, cada tanto, Baileys (`npm update baileys`), porque WhatsApp cambia seguido.

### Privacidad del equipo

Lo que ven los seguidores de un canal es el nombre, la foto y las publicaciones del canal. WhatsApp no les muestra los números de los administradores. Para reducir lo que se puede vincular con el equipo:

- **Números:** registrados a nombre de la empresa, con un nombre y una foto de perfil neutros, y en Privacidad: "Última vez", "Foto de perfil", "Info" y "Grupos" en *Nadie* o *Mis contactos*.
- **Contenido:** revisá que las imágenes no muestren datos en pantalla (capturas con nombres, notificaciones, direcciones). El panel borra los datos ocultos, pero no lo que se ve en la imagen.
- **Servidor:** cifrado de disco si el proveedor lo ofrece, y acceso solo por SSH con llave. Si usan dominio propio, activá la privacidad del WHOIS. Con Tailscale ni siquiera hace falta dominio.

Límites: WhatsApp sabe qué números administran cada canal y el proveedor del VPS sabe quién lo paga. Esto no se puede ocultar.

**IP frente a WhatsApp:** la conexión sale con la IP del VPS. Pasarla por un proxy residencial puede bajar algo las sospechas, pero no evita bloqueos: WhatsApp mira sobre todo el comportamiento. Por ahora no está incluido; se puede sumar como opción si algún número tiene problemas.

## Configuración

| Variable | Por defecto | Para qué |
| --- | --- | --- |
| `PORT` | `3000` | Puerto del panel |
| `HOST` | todas | Dirección donde escucha (`127.0.0.1` si hay un proxy delante) |
| `DATA_DIR` | `./data` | Dónde se guardan base, sesiones e imágenes |
| `TZ` | `America/Argentina/Buenos_Aires` | Zona horaria de los horarios cargados |
| `MAX_DELAY_MINUTES` | `15` | Cuánto se reintenta una publicación si el número está desconectado |
| `SECURE_COOKIES` | `false` | `true` si el panel está detrás de HTTPS |
| `SETUP_TOKEN` | se genera al arrancar | Código para crear el primer administrador |
| `TRUST_PROXY` | `loopback` | Desde dónde se acepta la IP real que manda el proxy (Caddy/Nginx). Con Docker y el proxy en el mismo VPS usá `loopback, uniquelocal`; si no, todos los ingresos parecen venir de la misma IP y el bloqueo por intentos fallidos los afecta a todos |

## Tests

```bash
npm test
```

## Pendiente

- Texto, imágenes, encuestas con imagen y cuestionarios ya se probaron con un canal real (27/11/2026). Las imágenes y encuestas se envían con un formato propio para canales (`src/newsletter.js`), porque el de Baileys rc14 WhatsApp lo rechaza.

- Preguntas de canal (respuestas abiertas de los seguidores): el formato del mensaje no es público todavía; queda como mejora a futuro.
- Funcionalidades aprobadas para la siguiente etapa: aprobación antes de publicar, plantillas, carga masiva, misma publicación en varios canales, resultados de encuestas, avisos por WhatsApp o mail y sugerencia de horarios.
