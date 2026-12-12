# استكشاف الأعطال

ابدأ من الداخل إلى الخارج: العملية ← الجاهزية ← MCP المحلي ← MCP العام ←
العميل.

## الأوامر الخمسة

```bash
sudo systemctl status colabridge --no-pager
sudo journalctl -u colabridge -n 100 --no-pager -o cat
curl -s http://127.0.0.1:8787/health/ready | jq
sudo ENV_FILE=/etc/colabridge/colabridge.env npm run smoke
curl -sI https://colab.example.com/health/live
```

## الخدمة لا تعمل

| رسالة السجل | السبب |
| --- | --- |
| `Missing required environment variable: ADMIN_TOKEN` | ملف البيئة غير محمّل أو ناقص |
| `CREDENTIAL_ENCRYPTION_KEY must decode to exactly 32 bytes` | المفتاح ليس Base64 لـ 32 بايت |
| `EADDRINUSE` | منفذ مشغول |
| `EACCES` على `state.db` | ملكية خاطئة أو مسار غير مسموح لـ systemd |

```bash
sudo -u colabridge test -r /etc/colabridge/colabridge.env && echo readable
sudo -u colabridge test -w /var/lib/colabridge && echo writable
sudo ss -ltnp | grep 8787
```

الوحدة تقرأ `/etc/colabridge/colabridge.env` فقط؛ ملف `.env` داخل
`/opt/colabridge` لا يُستخدم مع systemd.

## 401

- الترويسة يجب أن تكون `Authorization: Bearer <token>` بالضبط.
- طابق القيمة مع `AUTH_BEARER_TOKENS`؛ المسافات تُحسب.
- يجب أن يحوي الرد `WWW-Authenticate: Bearer realm="colabridge"`؛ إن غاب
  فأنت تصل إلى nginx أو Cloudflare لا إلى البوابة.
- بعد تدوير الرموز أعد تشغيل الخدمة.

## 403 origin_not_allowed

عميل متصفح أرسل Origin غير موجود في `ALLOWED_ORIGINS`. أضف الأصل الدقيق أو
اترك القائمة فارغة لعملاء الخادم الذين لا يرسلون Origin.

## 404

- المسار هو `POST /mcp` وليس `/` أو `/sse`.
- `ALLOWED_HOSTS` يرفض المضيفين غير المعروفين؛ حدّثه أو اتركه فارغًا.
- `/admin/*` من خارج loopback مرفوض عمدًا.

## 502 / 504 / 526

- `502`: الأصل متوقف. `systemctl status colabridge`.
- `504`: مهلة الوكيل. `/mcp` يحتاج `proxy_read_timeout 660s`.
- `526`: Cloudflare لا يستطيع التحقق من شهادة الأصل.

## الجاهزية not_ready

| السبب | الحل |
| --- | --- |
| `google oauth client is not configured` | ضع Client ID/Secret وأعد التشغيل |
| `not_authorized` | `npm run google:authorize` أو `GOOGLE_REFRESH_TOKEN` |
| `reauth_required` | ألغِ الشهادة ثم صادق من جديد |
| `database: …` | صلاحيات أو قرص أو تلف؛ راجع الاستعادة |

## مشاكل Google OAuth

| العَرَض | الحل |
| --- | --- |
| `redirect_uri_mismatch` | طابق الرابط حرفيًا: scheme وhost وport وpath بلا `/` أخيرة |
| `access_denied` | أضف الحساب كـ Test user أو انشر التطبيق |
| `invalid_client` | سر خاطئ أو نوع عميل مختلف |
| `NO_REFRESH_TOKEN` | ألغِ إذن التطبيق من myaccount.google.com/permissions ثم أعد المحاولة |
| `GOOGLE_REAUTH_REQUIRED` كل 7 أيام | وضع Testing؛ انشر التطبيق |
| `404` من authorize | لست على loopback أو nginx يمرر `/admin` (يجب ألا يفعل) |

## مشاكل GPU

### `GPU_UNAVAILABLE`

لا يوجد GPU مؤهل الآن، والرجوع إلى CPU معطّل (وهذا هو الافتراضي). أعد المحاولة
لاحقًا، أو اطلب مسرّعًا آخر (`T4`، `L4`، `A100`)، أو اقبل CPU صراحةً عبر
`COLAB_ALLOW_CPU_FALLBACK=true`.

### `PERMISSION_DENIED` أو "The caller does not have permission"

المواصفة المطلوبة **غير مؤهلة** لهذا الحساب. شغّل `list_runtime_specs` واختر
من `eligible: true` فقط. لاحظ أن Google **يحذف** حقل `eligible` للمواصفات غير
المتاحة؛ غيابه يعني غير مؤهل وليس مؤهلًا. هناك اختبار انحدار يغطي هذه الحالة.

### runtime على CPU مع طلب GPU

راجع مواصفة runtime في `colab_status`. مع `COLAB_REQUIRE_GPU=true` وعدم تفعيل
الرجوع، يجب أن يفشل الإنشاء بدل أن ينزل إلى CPU.

## مشاكل التنفيذ

### `SESSION_BUSY`

تنفيذ واحد لكل نواة. تابع:

```json
{"execution_id":"<المعرّف من الخطأ أو الرد السابق>"}
```

لا ترسل كودًا مختلفًا إلى جلسة مشغولة.

### `status: running` يتكرر

الكود أطول من `COLAB_EXECUTE_WAIT_SECONDS` (50 افتراضيًا). استمر في
`colab_reattach_execution`؛ الكود يعمل مرة واحدة فقط.

### `RUNTIME_LOST`

اختفى runtime (استعادته Colab أو حد حسابي). النتائج تضيع. أعد التشغيل فقط إن
كان الكود آمن التكرار، أو استخدم `retry_on_runtime_loss=true` صراحةً.

### `EXECUTION_ID_REUSED`

نفس UUID استُخدم لكود مختلف. ولّد UUID جديدًا.

## نقل الملفات

| الخطأ | السبب | الحل |
| --- | --- | --- |
| `FILE_EXISTS` | الهدف موجود | `overwrite: true` |
| `FILE_TOO_LARGE` | أكبر من `MAX_TRANSFER_BYTES` | قسّم الملف |
| `FILE_TRANSFER_FAILED` | رفض الوكيل | تأكد أن runtime جاهز ثم أعد المحاولة |
| `NO_CONNECTION_INFO` | لا يوجد رابط/رمز وكيل | `get_runtime` ثم أعد المحاولة |
| رفض المسار | مطلق أو فيه `..` أو بادئة غير مسموحة | مسار نسبي تحت `content/` |

وجود ملف `.part` يعني تنزيلًا غير مكتمل؛ إعادة المحاولة تستأنف من حجمه.

## حدود المعدل

`429` مع `Retry-After`. الحدود لكل رمز: `RATE_LIMIT_PER_MINUTE` (120) و
`EXECUTE_RATE_LIMIT_PER_MINUTE` (20). ارفعهما أو أبطئ الحلقة.

## ما زال عالقًا

اجمع مع إخفاء الأسرار:

```bash
journalctl -u colabridge --since '30 min ago' -o cat
curl -s http://127.0.0.1:8787/health/ready | jq
sudo nginx -t
```

كل سطر سجل يحمل correlation ID، ويطابقه ترويسة `X-Request-Id`. لا تلصق رموزًا
أو أسرارًا أو ملف بيئة كاملًا في بلاغ.
