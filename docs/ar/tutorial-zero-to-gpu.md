# من الصفر إلى أول تنفيذ على GPU

هذا المسار يبدأ من خادم فارغ وينتهي بتنفيذ Python حقيقي على GPU حقيقي في
Colab عبر البوابة. المدة نحو 20 دقيقة، معظمها في إعداد Google Cloud.

## 1. ثبّت Node.js 24

```bash
node --version      # يجب أن يكون v24 أو أحدث
```

إن كان أقدم، ثبّته من [nodejs.org](https://nodejs.org/en/download) أو عبر
`nvm install 24`.

## 2. نزّل المشروع وولّد الأسرار

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init -- --url https://colab.example.com
```

ينشئ الأمر ملف `.env` بصلاحيات 600 ويطبع رمز Bearer الخاص بك. احتفظ به.

## 3. أنشئ عميل OAuth في Google

اتبع [إعداد Google](google-cloud-setup.md) (الأقسام 1–4). ستحتاج إلى:

- تفعيل Colab API في مشروع،
- إضافة النطاق `https://www.googleapis.com/auth/colaboratory`،
- عميل **Web application** يكون رابط الإرجاع فيه بالضبط:
  `https://colab.example.com/oauth/google/callback`.

ثم ضع في `.env`:

```dotenv
GOOGLE_CLIENT_ID=....apps.googleusercontent.com
GOOGLE_CLIENT_SECRET=...
```

> [!TIP]
> لا تملك رابط HTTPS عامًا؟ أنشئ عميل **Desktop** بدلًا من ذلك ونفّذ
> `npm run google:token`. سيَطبع لك `GOOGLE_REFRESH_TOKEN` تضعه في `.env`
> دون فتح أي منفذ.

## 4. ضع TLS أمام الخدمة

التطبيق يستمع على `127.0.0.1:8787`. استخدم قالب nginx:

```bash
sudo cp deploy/nginx/colabridge.conf /etc/nginx/sites-available/colabridge
sudo sed -i 's/__DOMAIN__/colab.example.com/g' /etc/nginx/sites-available/colabridge
sudo ln -s /etc/nginx/sites-available/colabridge /etc/nginx/sites-enabled/
sudo certbot --nginx -d colab.example.com
sudo nginx -t && sudo systemctl reload nginx
```

أو Caddy:
`COLABRIDGE_DOMAIN=colab.example.com caddy run --config deploy/caddy/Caddyfile`.

## 5. شغّل البوابة

```bash
npm start
```

وفي طرفية ثانية:

```bash
npm run healthcheck
```

سيتوقع أن ترى `not_ready` والسبب `google account is not authorized` لأنك لم
تصادق بعد. أي سبب آخر (قاعدة البيانات، المنفذ) يجب إصلاحه أولًا.

## 6. صادق Google مرة واحدة

```bash
npm run google:authorize
```

إن لم يكن `.env` في المجلد الحالي:
`ENV_FILE=/etc/colabridge/colabridge.env npm run google:authorize`.

افتح الرابط في متصفح مسجّل بالحساب الذي يملك اشتراك Colab، ووافق على النطاق
الوحيد. ستظهر صفحة **Google authorization stored**. أعد `healthcheck` ويجب أن
يعود `"status": "ready"`.

## 7. فحص شامل

```bash
npm run smoke
```

هذا عميل MCP مصغّر: يهيّئ الجلسة، يسرد الأدوات، وينادي `colab_status`. ثم:

```bash
npm run smoke -- --call colab_ensure_runtime --args '{"refresh":true}'
```

توقّع `status: "ready"` ومعالجًا مثل `T4`. ثم نفّذ كودًا:

```bash
npm run smoke -- --call colab_execute --args '{"code":"import torch; print(torch.cuda.get_device_name(0))"}'
```

إذا ظهر اسم GPU، فالمسار كامل ويعمل. النداء التالي يعيد استخدام نفس النواة:

```bash
npm run smoke -- --call colab_execute --args '{"code":"print(torch.cuda.is_available())"}'
```

## 8. اربط عميلك

```
https://colab.example.com/mcp
Authorization: Bearer <الرمز من الخطوة 2>
```

راجع [ربط العميل](clients.md) للحقول بالضبط.

## 9. اجعله ينجو من إعادة التشغيل

أوقف العملية الأمامية (`Ctrl+C`) وثبّت الخدمة:

```bash
sudo useradd --system --home /opt/colabridge --shell /usr/sbin/nologin colabridge
sudo mkdir -p /opt/colabridge /var/lib/colabridge /etc/colabridge
sudo cp -r . /opt/colabridge
sudo cp .env /etc/colabridge/colabridge.env
sudo chown root:colabridge /etc/colabridge/colabridge.env
sudo chmod 640 /etc/colabridge/colabridge.env
sudo chown -R colabridge:colabridge /var/lib/colabridge /opt/colabridge
sudo cp deploy/systemd/colabridge.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now colabridge
```

أضف إلى `/etc/colabridge/colabridge.env` قبل التشغيل:

```dotenv
DB_PATH=/var/lib/colabridge/state.db
TRANSFER_ROOT=/var/lib/colabridge/transfers
```

## انتهى

- الحالة: `curl -s http://127.0.0.1:8787/health/ready`
- السجلات: `journalctl -u colabridge -f`
- الأعطال: [استكشاف الأعطال](troubleshooting.md)
