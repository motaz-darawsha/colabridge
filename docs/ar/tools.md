# مرجع أدوات MCP

قائمة الأدوات ثابتة: `tools/list` يعيد 15 أداة دائمًا. هذا مقصود لأن بعض
العملاء يخزّنون القائمة ولا يدعمون الاكتشاف الديناميكي.

**اصطلاح الأخطاء.** فشل الأداة يعيد `isError: true` مع JSON يحوي `error`
و`code` (نفس القيمة)، و`message`، وأحيانًا `details`. اعتمد على `code` لا على
نص الرسالة. أخطاء النقل (رمز خاطئ، Host غير مسموح، حد معدل) تستخدم رموز HTTP.

---

## الأدوات عالية المستوى

### `colab_status`

يعيد حالة OAuth، وخطة الاشتراك، وruntimes، و`gpu_runtimes`، والمواصفات
المؤهلة، والسياسة، وحالة gateway المخزنة.

| المدخل | النوع | ملاحظات |
| --- | --- | --- |
| `refresh` | boolean | استدعِ Colab الآن بدل الحالة المحلية فقط |

### `colab_ensure_runtime`

يعيد استخدام runtime مؤهل، ويفضّل GPU، ولا ينشئ إلا عند الحاجة. لا يحذف أبدًا.

| المدخل | النوع | ملاحظات |
| --- | --- | --- |
| `require_gpu` | boolean | تجاوز `COLAB_REQUIRE_GPU` لهذا النداء |
| `accelerator` | string | مثل `T4` أو `A100` |
| `variant` | enum | `VARIANT_CPU` أو `VARIANT_GPU` أو `VARIANT_TPU` |
| `shape` | enum | `SHAPE_STANDARD` أو `SHAPE_HIGHMEM` |
| `allow_create` | boolean | `false` يعني إعادة استخدام فقط |
| `force_new` | boolean | تجاهل الاستخدام وأنشئ آخر (يستهلك الحصة) |
| `wait_seconds` | 1–590 | ميزانية انتظار الإنشاء |

يعيد `status: ready` أو `creating`. حالة `creating` تحوي `request_id`؛ أعد
النداء بنفس الوسائط لاستئناف الطلب نفسه.

### `colab_execute` (الموصى به)

يضمن runtime، ويعيد استخدام أو ينشئ جلسة، وينفّذ Python بحالة نواة دائمة.

| المدخل | النوع | ملاحظات |
| --- | --- | --- |
| `code` | string | مصدر Python، حتى 1 MB |
| `session` | string | جلسة محددة `runtimes/{r}/sessions/{s}` |
| `purpose` | string ≤ 40 | نفس التسمية تعيد نفس النواة |
| `execution_id` | UUID v4 | مفتاح استئناف/تكرار |
| `wait_seconds` | 1–590 | مدة الانتظار |
| `retry_on_runtime_loss` | boolean | إعادة التنفيذ بعد `NOT_FOUND` للكود الآمن التكرار فقط |

شكل النتيجة عند الانتهاء:

```json
{
  "status": "completed",
  "execution_id": "…",
  "runtime": "runtimes/…",
  "session": "runtimes/…/sessions/…",
  "output": { "stdout": "…", "stderr": "" },
  "is_error": false,
  "attempts": 1
}
```

وعند الاستمرار:

```json
{
  "status": "running",
  "execution_id": "…",
  "reattach_with": "colab_reattach_execution",
  "message": "Python is still running…"
}
```

### `colab_reattach_execution`

ينتظر تنفيذًا سابقًا مرة أخرى. آمن بعد إعادة تشغيل البوابة أو انتهاء مهلة
العميل لأن صف التنفيذ في SQLite.

| المدخل | النوع |
| --- | --- |
| `execution_id` | UUID v4 |
| `wait_seconds` | 1–590 |

إن كانت النتيجة محفوظة تعود من SQLite مع `"cached": true` دون نداء Colab.

### `colab_upload_file`

من `TRANSFER_ROOT` إلى runtime عبر وكيل runtime الرسمي.

| المدخل | النوع | ملاحظات |
| --- | --- | --- |
| `local_path` | string | نسبي داخل `TRANSFER_ROOT` |
| `remote_path` | string | بلا `/` أولية، ويبدأ بـ `content/` افتراضيًا |
| `runtime` | string | اختياري |

### `colab_download_file`

من runtime إلى `TRANSFER_ROOT` مع استئناف Range وSHA-256.

| المدخل | النوع | ملاحظات |
| --- | --- | --- |
| `remote_path` | string | يبدأ ببادئة مسموحة |
| `local_path` | string | نسبي داخل `TRANSFER_ROOT` |
| `overwrite` | boolean | يرفض الاستبدال افتراضيًا |
| `sha256` | string | تجزئة متوقعة (64 حرفًا)؛ عدم التطابق يحذف الملف ويفشل |
| `runtime` | string | اختياري |

الملف الجزئي يُكتب `<name>.part` ولا يُعاد تسميته إلا بعد حساب التجزئة والتحقق منها عند تمرير `sha256`.

---

## الأدوات منخفضة المستوى

| الأداة | المدخلات | ملاحظات |
| --- | --- | --- |
| `get_subscription` | — | الخطة فقط |
| `list_runtime_specs` | — | يحوي `eligible`؛ المؤهل فقط قابل للإنشاء |
| `list_runtimes` | — | يحوي انتهاء `connectionInfo` |
| `get_runtime` | `name` | runtime كامل مع معلومات الاتصال |
| `create_runtime` | `runtimeSpec`، اختياري `requestId`/`runtimeId`/`wait_seconds` | مواصفة دقيقة، تكرارية بـ `requestId` |
| `create_session` | `parent`، اختياري `sessionId`/`purpose` | معرّف ثابت يعني تكرارية |
| `list_sessions` | `parent` | يشمل جلسات فتحها غيرك |
| `execute_code` | `code`، واحد من `session`/`runtime`، اختياري `executionId` | دلالات upstream الخام |
| `delete_session` | `name` | يتخلص من النواة؛ الملفات تبقى |

`create_runtime` يقبل فقط مواصفة `eligible: true`. المواصفة غير المؤهلة تعيد
`PERMISSION_DENIED`. `delete_runtime` موجودة فقط عند
`EXPOSE_DELETE_RUNTIME=true`، وهي مدمّرة ولا تُستدعى تلقائيًا.

---

## رموز الأخطاء

| الرمز | المعنى | ماذا تفعل |
| --- | --- | --- |
| `UNAUTHORIZED` | رمز Bearer خاطئ أو غائب | صحّح ترويسة العميل |
| `GOOGLE_REAUTH_REQUIRED` | أُلغيت الشهادة أو انتهت | أعد تصديق Google |
| `GOOGLE_REFRESH_FAILED` | فشل التجديد | تحقق من الشبكة/الوقت ثم أعد التصديق |
| `OAUTH_NOT_CONFIGURED` | Client ID/Secret ناقص | أكمل إعداد Google |
| `GPU_UNAVAILABLE` | لا GPU مؤهل والرجوع معطّل | أعد المحاولة أو فعّل `COLAB_ALLOW_CPU_FALLBACK` |
| `NO_RUNTIME` | لا runtime والإنشاء ممنوع | نادِ `colab_ensure_runtime` |
| `RUNTIME_LOST` | اختفى runtime أثناء التنفيذ | أعد التشغيل فقط إن كان آمن التكرار |
| `SESSION_BUSY` | تنفيذ آخر يحتل النواة | تابع ذلك التنفيذ بـ reattach |
| `EXECUTION_ID_REUSED` | نفس المعرّف لكود مختلف | ولّد UUID جديدًا |
| `RESOURCE_EXHAUSTED` | حصة Colab | انتظر وأعد المحاولة |
| `DEADLINE_EXCEEDED` | مهلة upstream | أعد المحاولة أو تابع |
| `PERMISSION_DENIED` | الحساب لا يستطيع استخدام المورد | اختر مواصفة مؤهلة |
| `NOT_FOUND` | runtime/جلسة/ملف مفقود | حدّث الحالة |
| `FILE_TOO_LARGE` | أكبر من `MAX_TRANSFER_BYTES` | قسّم الملف |
| `FILE_EXISTS` | الهدف موجود | `overwrite: true` |
| `FILE_TRANSFER_FAILED` | خطأ الوكيل | تحقق من `connectionInfo` وأعد المحاولة |
| `CHECKSUM_MISMATCH` | البايتات لا تطابق `sha256` | أعد التنزيل؛ الملف حُذف |
| `INVALID_ARGUMENT` | مدخل خاطئ | صحّح النداء |

التخطيط الكامل في `src/errors.js`. النسخة الإنجليزية من هذه الصفحة:
[docs/tools.md](../tools.md).
