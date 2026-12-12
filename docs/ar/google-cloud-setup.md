# إعداد Google Cloud وOAuth

البوابة تصادق Google مرة واحدة بحساب واحد — الحساب الذي يملك اشتراك Colab —
ثم تخزّن رمز تحديث مشفّرًا وتجدّد رموز الوصول بنفسها.

## 1. أنشئ مشروعًا

1. افتح <https://console.cloud.google.com/>.
2. أنشئ مشروعًا مثل `colabridge` أو اختر مشروعًا موجودًا.
3. تأكد أنك مسجّل بالحساب الذي يملك Colab.

## 2. فعّل Colab API

من الواجهة: **APIs & Services ← Library ← Colab API ← Enable**.

أو:

```bash
gcloud config set project YOUR_PROJECT_ID
gcloud services enable colab.googleapis.com
```

## 3. شاشة الموافقة

1. **APIs & Services ← OAuth consent screen**.
2. النوع: **External** (أو Internal داخل Workspace).
3. املأ الاسم وبريد الدعم.
4. **Data access ← Scopes**، أضف:
   `https://www.googleapis.com/auth/colaboratory`
5. **Audience ← Test users**: أضف الحساب المالك لـ Colab.
6. **Publish** التطبيق عند الجاهزية.

> [!IMPORTANT]
> في وضع **Testing** تنتهي رموز التحديث بعد **7 أيام**، فتعود البوابة
> بـ `GOOGLE_REAUTH_REQUIRED` أسبوعيًا. النشر (أو تطبيق Internal) يزيل هذا
> الانتهاء. التطبيق غير الموثّق يعرض تحذيرًا يمكن تجاوزه عبر
> *Advanced ← Go to (unsafe)*؛ هذا متوقع لتطبيق شخصي.

## 4. أنشئ عميل OAuth

### Web application (رابط HTTPS عام)

1. **Credentials ← Create credentials ← OAuth client ID**.
2. النوع: **Web application**.
3. أضف رابط إرجاع واحدًا بالضبط:

   ```
   https://colab.example.com/oauth/google/callback
   http://127.0.0.1:8787/oauth/google/callback     # محلي فقط
   ```

   بلا `/` أخيرة أو استعلام. يجب أن يطابق `GOOGLE_REDIRECT_URI` حرفيًا.

4. انسخ Client ID وSecret إلى ملف البيئة.

### Desktop (بلا رابط عام)

أنشئ عميل **Desktop** ولا تسجّل أي redirect. ثم على جهاز فيه متصفح:

```bash
GOOGLE_CLIENT_ID=... GOOGLE_CLIENT_SECRET=... npm run google:token
```

يستمع المساعد على `http://127.0.0.1:8765/oauth/callback`، ويطبع
`GOOGLE_REFRESH_TOKEN` بعد الموافقة. ضعه في بيئة الخادم؛ تُستورد الشهادة عند
أول إقلاع وتُشفّر في SQLite.

## 5. أول تصديق

**مع خادم يعمل ورابط عام:**

```bash
npm run google:authorize
```

يستدعي نقطة الإدارة المحلية، يطبع رابطًا، وينتظر. افتحه بالحساب المالك
ووافق، وستصل إلى `/oauth/google/done`.

**بدون رابط عام:** استخدم `npm run google:token`.

## 6. التحقق

```bash
npm run healthcheck
npm run smoke -- --call colab_status --args '{"refresh":true}'
```

يجب أن يعود `"authorized": true` مع خطة الاشتراك.

## ما يُخزَّن

| القيمة | المكان | الحماية |
| --- | --- | --- |
| رمز الوصول | `oauth_tokens` | AES-256-GCM مع AAD |
| رمز التحديث | `oauth_tokens` | نفسه |
| النطاق والانتهاء | `oauth_tokens` | نفسه |
| PKCE verifier | `oauth_states` | مشفّر، state مجزّأ، 10 دقائق |
| Client secret | ملف البيئة | صلاحيات الملف |

مفتاح التشفير `CREDENTIAL_ENCRYPTION_KEY` في البيئة. نسخة `state.db` وحدها لا
تكفي لاستخدام Colab.

## الإلغاء

```bash
curl -s -X POST http://127.0.0.1:8787/admin/google/revoke \
  -H "authorization: Bearer $ADMIN_TOKEN" | jq
```

أو من <https://myaccount.google.com/permissions>. النداء التالي يعيد
`GOOGLE_REAUTH_REQUIRED`.

## أخطاء شائعة

| العَرَض | السبب | الحل |
| --- | --- | --- |
| `redirect_uri_mismatch` | الرابط مختلف | طابق scheme/host/port/path حرفيًا |
| `access_denied` | الحساب ليس Test user | أضفه أو انشر التطبيق |
| `invalid_client` | ID/Secret خاطئ أو نوع عميل مختلف | أعد النسخ |
| لا يعود refresh token | إذن قديم موجود | ألغِ الإذن ثم أعد المحاولة |
| `GOOGLE_REAUTH_REQUIRED` كل 7 أيام | وضع Testing | انشر التطبيق |
| `PERMISSION_DENIED` من Colab | الحساب لا يستطيع استخدام المسرّع | راجع `colab_status` واختر مؤهلًا فقط |
