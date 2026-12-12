# التشغيل: النسخ الاحتياطي والاستعادة والترقية

## ما يبقى وماذا يضيع

| الحالة | المكان | تبقى بعد إعادة التشغيل | تبقى بعد إعادة البناء |
| --- | --- | --- | --- |
| شهادة Google المشفّرة | `state.db` | نعم | فقط إن احتفظت بالقاعدة |
| Runtimes والجلسات | `state.db` | نعم | فقط إن احتفظت بالقاعدة |
| التنفيذات ونتائجها | `state.db` | نعم | فقط إن احتفظت بالقاعدة |
| الملفات المنقولة | `TRANSFER_ROOT` | نعم | فقط إن احتفظت بالمجلد |
| رموز العملاء | البيئة | نعم | فقط إن احتفظت بالملف |
| مفتاح التشفير | البيئة | نعم | **يجب** أن يطابق القاعدة |

البوابة لا تنشئ ولا تحذف runtime أثناء الاستعادة؛ تقارن حالتها مع
`list_runtimes` وتعلّم المفقود `missing`.

## إعادة التشغيل

```bash
sudo systemctl restart colabridge
sudo systemctl status colabridge --no-pager
sudo journalctl -u colabridge -n 50 -o cat
```

عند الإقلاع: تفتح SQLite، تنظّف leases المنتهية، تسجّل التنفيذات القابلة
للاستئناف، تستورد `GOOGLE_REFRESH_TOKEN` إن لزم، ثم تبدأ الاستماع.

إعادة التشغيل **لا تعيد تنفيذ** الكود. التنفيذ `running` يبقى كذلك؛ تابع بـ
`colab_reattach_execution`.

## النواة عاشت والبوابة ماتت

```json
{"tool":"colab_reattach_execution","arguments":{"execution_id":"…"}}
```

البوابة تعيد استخدام الجلسة ومعرّف التنفيذ المخزنين. إن كانت النتيجة قد
جُمعت، تعود من SQLite بلا نداء خارجي.

## فقدان تصريح Google

الأعراض: `GOOGLE_REAUTH_REQUIRED`، والجاهزية تقول
`google account is not authorized`، والسجل يذكر `invalid_grant`.

```bash
cd /opt/colabridge
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run google:authorize
# أو على جهاز بلا رابط عام:
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
```

إن كان السبب وضع Testing، انشر التطبيق أولًا وإلا سيتكرر كل 7 أيام.

## فقدان مفتاح التشفير

لا توجد استعادة تصميميًا:

```bash
sudo systemctl stop colabridge
sqlite3 /var/lib/colabridge/state.db "DELETE FROM oauth_tokens;"
sudo systemctl start colabridge
```

ثم صادق Google من جديد. إن كان لديك المفتاح الصحيح، أعده قبل أي شيء آخر.

## نسخ احتياطي

```bash
sudo install -d -m 0700 /var/backups/colabridge
sudo -u colabridge sqlite3 /var/lib/colabridge/state.db \
  "VACUUM INTO '/var/backups/colabridge/state-$(date -u +%Y%m%dT%H%M%SZ).db'"
```

احتفظ معًا بـ:

- `state.db` (يحوي الشهادة المشفّرة)،
- `/etc/colabridge/colabridge.env` (يحوي المفتاح والرموز)،
- `TRANSFER_ROOT` عند الحاجة.

قاعدة مسروقة بلا مفتاح لا قيمة لها؛ ملف بيئة مسروق ليس كذلك.

## استعادة

```bash
sudo systemctl stop colabridge
sudo cp /var/backups/colabridge/state-YYYY....db /var/lib/colabridge/state.db
sudo chown colabridge:colabridge /var/lib/colabridge/state.db
sudo chmod 0640 /var/lib/colabridge/state.db
sudo rm -f /var/lib/colabridge/state.db-wal /var/lib/colabridge/state.db-shm
sudo systemctl start colabridge
```

أعد ملف البيئة المطابق أولًا وإلا لن يطابق المفتاح.

## القرص ممتلئ

```bash
df -h /var/lib/colabridge
du -sh /var/lib/colabridge/transfers/*
sudo find /var/lib/colabridge/transfers -name '*.part' -mtime +1 -delete
```

`MAX_TRANSFER_BYTES` يحدّ ملفًا واحدًا لا الحجم الكلي؛ نظّف النقل بنفسك.

## ترقية آمنة

```bash
cd /opt/colabridge
sudo -u colabridge sqlite3 /var/lib/colabridge/state.db \
  "VACUUM INTO '/var/backups/colabridge/pre-upgrade.db'"
sudo cp /etc/colabridge/colabridge.env /var/backups/colabridge/env
sudo git fetch --tags && sudo git checkout v1.x.y
sudo npm ci --omit=dev --ignore-scripts
sudo systemctl restart colabridge
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run healthcheck
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run smoke
```

للتراجع: أوقف الخدمة، أعد قاعدة ما قبل الترقية، احذف `-wal` و`-shm`، ثم
ارجع إلى الوسم السابق. مخطط أحدث قد لا يفتح في إصدار أقدم، لذا استعادة القاعدة
هي التراجع الموثوق.

## Docker

```bash
git pull
docker compose up -d --build
docker compose logs --tail 50
```

## متى تتوقف عن الترقية

- إذا تغيّر معنى `CREDENTIAL_ENCRYPTION_KEY` دون خطة.
- إذا كان الإصدار الجديد يغيّر أسماء الأدوات (كسر للعميل).
- إذا كنت بلا نسخة احتياطية من القاعدة ومفتاحها.
