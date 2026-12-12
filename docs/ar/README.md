# كولابريدج — التوثيق بالعربية

بوابة MCP ذاتية الاستضافة لـ Google Colab: نقطة نهاية واحدة، GPU حقيقي، نواة
Python دائمة، وOAuth من Google مُدار بالكامل. تعمل مع Mistral وClaude
وCursor وأي عميل MCP يدعم HTTP.

> [!NOTE]
> التوثيق الإنجليزي هو المصدر الرسمي. إذا اختلفت الصفحتان، فالصفحة الإنجليزية
> هي المعتمدة.

## من أين أبدأ

| الحالة | الصفحة |
| --- | --- |
| أول تشغيل من الصفر حتى أول تنفيذ على GPU | [البرنامج التعليمي](tutorial-zero-to-gpu.md) |
| كل أشكال النشر: نطاق، IP عام، IP خاص، محلي، Docker، نفق | [أشكال النشر](deployments.md) |
| إعداد Google Cloud وOAuth | [إعداد Google](google-cloud-setup.md) |

## المراجع

| الصفحة | المحتوى |
| --- | --- |
| [الإعدادات](configuration.md) | كل متغير بيئة ومعناه |
| [ربط العميل](clients.md) | Mistral وClaude وCursor وVS Code |
| [استكشاف الأعطال](troubleshooting.md) | العَرَض ← السبب ← الحل |
| [التشغيل والاستعادة والترقية](operations.md) | النسخ الاحتياطي، المفتاح المفقود، الترقية |
| [الأدوات (إنجليزي)](../tools.md) | أدوات MCP الخمسة عشر |
| [واجهة HTTP (إنجليزي)](../http-api.md) | نقاط النهاية والرموز |
| [سطر الأوامر (إنجليزي)](../cli.md) | `init` و`smoke` و`healthcheck` |
| [البنية (إنجليزي)](../architecture.md) | التدفق وقاعدة البيانات |

## البداية السريعة

```bash
git clone https://github.com/motaz-darawsha/colabridge.git
cd colabridge
npm ci
npm run init -- --url https://colab.example.com
```

ضع بيانات عميل OAuth في `.env` ثم:

```bash
npm start                  # الطرفية الأولى
npm run google:authorize   # الطرفية الثانية
npm run healthcheck
npm run smoke
```

إذا لم يكن لديك رابط HTTPS عام — عنوان IP خاص أو شبكة منزلية أو NAT — استخدم
عميل OAuth من نوع **Desktop** وولّد رمز التحديث من جهاز فيه متصفح:

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
# انسخ GOOGLE_REFRESH_TOKEN إلى ملف البيئة ثم أعد التشغيل
```

## المفاهيم الأساسية

- **الرمز الوارد (inbound)**: رمز Bearer ثابت يرسله عميل MCP إلى البوابة.
- **الرمز الصادر (outbound)**: OAuth من Google إلى خوادم Colab، يُحدَّث تلقائيًا
  ويُخزَّن مشفَّرًا بـ AES-256-GCM.
- **الاستئجار (reuse)**: البوابة تعيد استخدام runtime مؤهل قبل إنشاء واحد جديد،
  ولا تنزل إلى CPU بصمت.
- **الاستئناف (resumable)**: تنفيذ طويل يعيد `status=running` مع
  `execution_id`؛ تابع بـ `colab_reattach_execution` ولا تعِد تشغيل الكود.
- **نقل الملفات**: عبر وكيل runtime الرسمي، بمقاطع، واستئناف Range، والتحقق من
  SHA-256.

## المتطلبات

- Node.js 24 أو أحدث (يستخدم `node:sqlite` المدمج).
- حساب Google لديه إمكانية استخدام Colab.
- مشروع Google Cloud لتفعيل Colab API (مجاني).
- للنشر العام: نطاق وشهادة TLS.

## الأمان باختصار

- قارن الرموز بزمن ثابت، وأعد `401` مع `WWW-Authenticate` صحيح.
- `/admin` غير قابل للوصول إلا من loopback ويتطلب رمزًا منفصلًا.
- قوائم Host/Origin ترفض افتراضيًا، والجسم والمعدل محدودان.
- الملفات محصورة داخل `TRANSFER_ROOT` والبادئة `content/`.
- السجلات JSON منظمة وتُخفي الرموز والأسرار.

التفاصيل في [SECURITY.md](../../SECURITY.md).
