# أشكال النشر

التطبيق واحد في كل الحالات؛ يتغيّر العنوان وTLS وقائمة Host فقط. اختر شكلًا
واحدًا واتبع قسمه.

| الشكل | الرابط النهائي | ملاحظة |
| --- | --- | --- |
| نطاق + HTTPS | `https://colab.example.com/mcp` | الأفضل للإنتاج |
| IP عام بدون نطاق | `https://203.0.113.10/mcp` | يحتاج شهادة للـ IP |
| IP خاص / LAN / VPN | `http://192.168.1.20:8787/mcp` | `REQUIRE_HTTPS=false` |
| محلي فقط | `http://127.0.0.1:8787/mcp` | للعميل على نفس الجهاز |
| Docker | حسب المنفذ المنشور | الصورة تُبنى في CI |
| Cloudflare Tunnel | `https://colab.example.com/mcp` | بدون فتح منافذ |

---

## 1. نطاق عام (nginx أو Caddy)

### التثبيت

```bash
sudo useradd --system --home /opt/colabridge --shell /usr/sbin/nologin colabridge
sudo mkdir -p /opt/colabridge /etc/colabridge /var/lib/colabridge
sudo git clone https://github.com/motaz-darawsha/colabridge.git /opt/colabridge
cd /opt/colabridge
sudo npm ci --omit=dev --ignore-scripts
sudo npm run init -- --url https://colab.example.com
sudo install -m 640 -o root -g colabridge .env /etc/colabridge/colabridge.env
rm .env
```

أضف مسارات الحالة:

```bash
sudo tee -a /etc/colabridge/colabridge.env >/dev/null <<'EOF'
DB_PATH=/var/lib/colabridge/state.db
TRANSFER_ROOT=/var/lib/colabridge/transfers
EOF
```

ثم ضع `GOOGLE_CLIENT_ID` و`GOOGLE_CLIENT_SECRET` و
`GOOGLE_REDIRECT_URI=https://colab.example.com/oauth/google/callback`.

### الخدمة

```bash
sudo cp deploy/systemd/colabridge.service /etc/systemd/system/
sudo chown -R colabridge:colabridge /var/lib/colabridge
sudo systemctl daemon-reload
sudo systemctl enable --now colabridge
```

### nginx

```bash
sudo cp deploy/nginx/colabridge.conf /etc/nginx/sites-available/colabridge
sudo sed -i 's/__DOMAIN__/colab.example.com/g' /etc/nginx/sites-available/colabridge
sudo ln -sf /etc/nginx/sites-available/colabridge /etc/nginx/sites-enabled/colabridge
sudo nginx -t && sudo certbot --nginx -d colab.example.com
sudo systemctl reload nginx
```

القالب يعيد التوجيه إلى HTTPS، ويعطّل التخزين المؤقت لـ `/mcp`، ويجعل مهلة
القراءة 660 ثانية، ويعيد **404** لـ `/admin`.

### Caddy (بديل)

```bash
sudo cp deploy/caddy/Caddyfile /etc/caddy/Caddyfile
sudo sed -i 's/{\$COLABRIDGE_DOMAIN:localhost}/colab.example.com/' /etc/caddy/Caddyfile
sudo systemctl reload caddy
```

لا تشغّل nginx وCaddy على المنفذين نفسهما.

### المصادقة والفحص

```bash
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run google:authorize
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run healthcheck
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run smoke -- --url https://colab.example.com/mcp
```

---

## 2. IP عام بدون نطاق

الرابط: `https://203.0.113.10/mcp`.

اختر شهادة:

| الخيار | يقبلها العميل؟ |
| --- | --- |
| شهادة Let's Encrypt لعنوان IP | نعم، إن كان certbot يدعم `--ip-address` |
| شهادة موقّعة ذاتيًا | فقط بعد تثبيت الـ CA في العميل |
| HTTP مع `REQUIRE_HTTPS=false` | نعم، لكن بدون تشفير |

```bash
certbot --help all | grep -i ip-address
sudo certbot certonly --standalone --ip-address 203.0.113.10
```

إن لم يدعمها إصدارك، إما ترقية certbot أو استخدام Cloudflare Tunnel. عملاء
Mistral وClaude لا يثقون بشهادة ذاتية التوقيع عادةً.

استخدم vhost مثل قالب nginx لكن:

```nginx
server_name 203.0.113.10;
ssl_certificate     /etc/letsencrypt/live/203.0.113.10/fullchain.pem;
ssl_certificate_key /etc/letsencrypt/live/203.0.113.10/privkey.pem;
```

### OAuth لعنوان IP

Google غالبًا يرفض عنوان IP في redirect URI لعميل Web. استخدم عميل
**Desktop** على جهاز فيه متصفح:

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
```

انسخ `GOOGLE_REFRESH_TOKEN` إلى `/etc/colabridge/colabridge.env` مع
`GOOGLE_CLIENT_ID` و`GOOGLE_CLIENT_SECRET`، وأعد تشغيل الخدمة. تُستورد
الشهادة إلى SQLite مشفّرة عند أول إقلاع.

---

## 3. IP خاص (شبكة محلية أو VPN)

الرابط: `http://192.168.1.20:8787/mcp`.

```bash
sudo npm run init -- --url http://192.168.1.20:8787
```

عدّل ملف البيئة:

```dotenv
HOST=0.0.0.0
PUBLIC_BASE_URL=http://192.168.1.20:8787
REQUIRE_HTTPS=false
ALLOWED_HOSTS=192.168.1.20,localhost,127.0.0.1,[::1]
DB_PATH=/var/lib/colabridge/state.db
TRANSFER_ROOT=/var/lib/colabridge/transfers
```

احصل على رمز التحديث من جهاز فيه متصفح:

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
```

ثم:

```bash
sudo systemctl enable --now colabridge
sudo ufw allow from 192.168.1.0/24 to any port 8787 proto tcp
```

> [!WARNING]
> لا تفتح المنفذ 8787 من الراوتر إلى الإنترنت. للوصول الخارجي استخدم VPN أو
> Cloudflare Tunnel.

---

## 4. محلي فقط

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init
npm start
```

الإعدادات الافتراضية مناسبة: `HOST=127.0.0.1`،
`PUBLIC_BASE_URL=http://127.0.0.1:8787`، `REQUIRE_HTTPS=false`.

للتصديق:

```bash
npm run google:authorize
# أو عميل Desktop:
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
```

---

## 5. Docker

```bash
npm run init -- --url https://colab.example.com
docker compose up -d --build
docker compose logs -f
```

> [!WARNING]
> ملف Compose لم يُختبر على خادم المشرف (لا يوجد Docker عليه). بناء الصورة
> وتشغيل الحاوية يُنفَّذان في CI، لكن اعتبره قالبًا مراجَعًا لا أثرًا مثبتًا.

الحاوية تعمل كمستخدم `node`، وجذرها للقراءة فقط، والبيانات في الحجم `/data`،
والمنفذ منشور على `127.0.0.1:8787` فقط.

---

## 6. Cloudflare Tunnel

بدون فتح أي منفذ. ثبّت `cloudflared` ثم:

```bash
cloudflared tunnel login
cloudflared tunnel create colabridge
cloudflared tunnel route dns colabridge colab.example.com
sudo cp deploy/cloudflared/config.yml.example /etc/cloudflared/config.yml
sudo sed -i 's/REPLACE_WITH_TUNNEL_UUID/<uuid>/g' /etc/cloudflared/config.yml
sudo cloudflared service install
sudo systemctl enable --now cloudflared
```

اضبط `PUBLIC_BASE_URL=https://colab.example.com` و
`GOOGLE_REDIRECT_URI=https://colab.example.com/oauth/google/callback`.

`/admin` يبقى محليًا لأن الخدمة تشترط loopback؛ نفّذ أوامر الإدارة على الخادم
نفسه.
