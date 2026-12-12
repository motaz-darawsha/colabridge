# مرجع الإعدادات

كل الإعدادات متغيرات بيئة، تُتحقَّق عند الإقلاع. ترتيب البحث عن ملف البيئة:

1. `ENV_FILE` إن وُجد،
2. `./.env`،
3. `/etc/colabridge/colabridge.env`،
4. `/etc/colab-mcp/colab-mcp.env` (المسار القديم).

`npm run init` يكتب ملفًا كاملًا بأسرار عشوائية.

---

## الخادم

| المتغير | الافتراضي | ملاحظات |
| --- | --- | --- |
| `HOST` | `127.0.0.1` | `0.0.0.0` فقط لـ Docker أو شبكة خاصة موثوقة |
| `PORT` | `8787` | 1–65535 |
| `MCP_PATH` | `/mcp` | يجب أن يبدأ بـ `/` |
| `PUBLIC_BASE_URL` | `http://127.0.0.1:PORT` | الرابط الذي سيستخدمه العملاء، بدون `/` أخيرة |
| `TRUST_PROXY` | `true` | احترام `X-Forwarded-*` |
| `REQUIRE_HTTPS` | `true` | رفض HTTP غير المحلي |
| `ALLOWED_HOSTS` | مشتق | فارغ = مضيف `PUBLIC_BASE_URL` + localhost |
| `ALLOWED_ORIGINS` | فارغ | أصول المتصفح المسموح لها؛ عملاء الخادم لا يرسلون Origin |
| `MAX_REQUEST_BODY` | `4mb` | لطلبات MCP فقط |
| `LOG_LEVEL` | `info` | `trace`…`silent` |

## المصادقة الواردة

| المتغير | مطلوب | ملاحظات |
| --- | --- | --- |
| `AUTH_BEARER_TOKENS` | نعم | قائمة مفصولة بفواصل، كل رمز ≥ 32 حرفًا؛ الرمز الأقصر يمنع الإقلاع |
| `MISTRAL_BEARER_TOKENS` | قديم | يُقبل إن كان الأول فارغًا |
| `ADMIN_TOKEN` | نعم | ≥ 32 حرفًا، منفصل عن رموز العملاء |

للتوليد:

```bash
node -e "console.log(require('crypto').randomBytes(48).toString('base64url'))"
```

## Google OAuth

| المتغير | الافتراضي | ملاحظات |
| --- | --- | --- |
| `GOOGLE_CLIENT_ID` | — | من Google Cloud |
| `GOOGLE_CLIENT_SECRET` | — | من Google Cloud |
| `GOOGLE_REDIRECT_URI` | `${PUBLIC_BASE_URL}/oauth/google/callback` | يجب أن يطابق السجل حرفيًا |
| `GOOGLE_SCOPES` | `.../auth/colaboratory` | نطاق Colab مطلوب |
| `GOOGLE_REFRESH_TOKEN` | — | استيراد اختياري للأجهزة بلا رابط عام |

`GOOGLE_REFRESH_TOKEN` يُقرأ فقط إذا كانت قاعدة البيانات بلا شهادة. بعد
الاستيراد يمكن حذفه من البيئة.

## التخزين

| المتغير | الافتراضي | ملاحظات |
| --- | --- | --- |
| `DB_PATH` | `./var/state.db` | SQLite (WAL) |
| `CREDENTIAL_ENCRYPTION_KEY` | مطلوب | Base64 لـ 32 بايت بالضبط |
| `TRANSFER_ROOT` | `./var/transfers` | جذر النقل المحلي |
| `COLAB_ALLOWED_REMOTE_PREFIXES` | `content` | بادئات المسارات البعيدة |
| `MAX_TRANSFER_BYTES` | 2 GB | لكل ملف |
| `UPLOAD_CHUNK_BYTES` | 32 MB | حتى 49 MB |

```bash
node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"
```

> [!WARNING]
> تغيير `CREDENTIAL_ENCRYPTION_KEY` يجعل الشهادة المخزنة غير قابلة للقراءة.
> لا يوجد مسار استعادة؛ ستصادق Google من جديد.

## Upstream

| المتغير | الافتراضي | ملاحظات |
| --- | --- | --- |
| `COLAB_MCP_URL` | `https://colaboratory.googleapis.com/mcp` | لا تغيّره إلا للاختبار |
| `UPSTREAM_TIMEOUT_MS` | `30000` | لكل طلب |
| `UPSTREAM_MAX_CONCURRENCY` | `8` | 1–64 |
| `UPSTREAM_RETRY_ATTEMPTS` | `3` | 1–8 |
| `COLAB_EXECUTE_WAIT_SECONDS` | `50` | 0–590، صفر يعني 600 |
| `COLAB_CREATE_WAIT_SECONDS` | `120` | 5–590 |

## سياسة التشغيل

| المتغير | الافتراضي | ملاحظات |
| --- | --- | --- |
| `COLAB_REQUIRE_GPU` | `true` | ارفض العمل بدون مسرّع |
| `COLAB_ALLOW_CPU_FALLBACK` | `false` | فعّله فقط إن قبلت CPU |
| `COLAB_GPU_PREFERENCE` | `T4,L4,A100,G4,P100,V100` | بالترتيب |
| `COLAB_VARIANT` | فارغ | تجاوز اختياري؛ الفارغ يشتق النوع من `COLAB_REQUIRE_GPU` |
| `COLAB_SHAPE` | `SHAPE_STANDARD` | الشكل المفضّل افتراضيًا |
| `EXPOSE_DELETE_RUNTIME` | `false` | يضيف أداة الحذف |

## الحدود

| المتغير | الافتراضي | ملاحظات |
| --- | --- | --- |
| `RATE_LIMIT_PER_MINUTE` | `120` | لكل رمز |
| `EXECUTE_RATE_LIMIT_PER_MINUTE` | `20` | أدوات التنفيذ والإنشاء |
| `MAX_CODE_BYTES` | `1048576` | 1 MB |
| `AUDIT_RETENTION_DAYS` | `30` | تنظيف سجل التدقيق |

## اختبار فقط

| المتغير | الافتراضي | ملاحظات |
| --- | --- | --- |
| `ALLOW_INSECURE_LOCAL_PROXY` | `false` | يسمح لوكيل الملفات بـ HTTP على loopback للـ mock فقط |

## الحد الأدنى المحلي

```dotenv
PUBLIC_BASE_URL=http://127.0.0.1:8787
HOST=127.0.0.1
REQUIRE_HTTPS=false
AUTH_BEARER_TOKENS=<48 bytes>
ADMIN_TOKEN=<48 bytes>
CREDENTIAL_ENCRYPTION_KEY=<32 bytes base64>
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
```

## الحد الأدنى للإنتاج

```dotenv
PUBLIC_BASE_URL=https://colab.example.com
HOST=127.0.0.1
TRUST_PROXY=true
REQUIRE_HTTPS=true
AUTH_BEARER_TOKENS=<48 bytes>
ADMIN_TOKEN=<48 bytes>
CREDENTIAL_ENCRYPTION_KEY=<32 bytes base64>
DB_PATH=/var/lib/colabridge/state.db
TRANSFER_ROOT=/var/lib/colabridge/transfers
GOOGLE_CLIENT_ID=...
GOOGLE_CLIENT_SECRET=...
GOOGLE_REDIRECT_URI=https://colab.example.com/oauth/google/callback
```
