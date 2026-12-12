# ربط عميل MCP

البوابة تتحدث **Streamable HTTP** MCP على `POST /mcp` وتتطلب رمز Bearer ثابت.

```
الرابط:  https://colab.example.com/mcp
الترويسة: Authorization: Bearer <AUTH_BEARER_TOKENS>
```

القيمة موجودة في ملف البيئة، أو طبعها `npm run init` عند الإنشاء.

---

## Mistral

1. افتح Mistral ← **Connectors**.
2. **Add a custom MCP connector**.
3. املأ:

   | الحقل | القيمة |
   | --- | --- |
   | Name | Google Colab |
   | Server URL | `https://colab.example.com/mcp` |
   | Transport | HTTP / Streamable HTTP |
   | Authentication | Bearer token |

4. إن طلب الواجهة ترويسة خامًا:
   `Authorization: Bearer <token>`.
5. احفظ وفعّل الموصل.
6. اطلب من المساعد استدعاء `colab_status`.

لا تستخدم رابط OAuth كرابط MCP، ولا تضف `/` في النهاية.

Mistral يخزّن قائمة الأدوات مؤقتًا؛ بعد تغييرها احذف الموصل وأعد إضافته.

## Claude

Settings ← **Connectors** ← **Add custom connector**، ثم الصق الرابط والرمز.
ملف `claude_desktop_config.json` مخصص لخوادم stdio وليس لهذه النقطة.

## Cursor

`~/.cursor/mcp.json`:

```json
{
  "mcpServers": {
    "colabridge": {
      "url": "https://colab.example.com/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## VS Code (GitHub Copilot)

`.vscode/mcp.json`:

```json
{
  "servers": {
    "colabridge": {
      "type": "http",
      "url": "https://colab.example.com/mcp",
      "headers": { "Authorization": "Bearer <token>" }
    }
  }
}
```

## عميل HTTP عام

```bash
curl -s https://colab.example.com/mcp \
  -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' \
  -H 'accept: application/json, text/event-stream' \
  -d '{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"curl","version":"0"}}}'
```

قد يكون الرد JSON أو SSE؛ في الحالة الثانية اقرأ أسطر `data:`.
`scripts/smoke-mcp.js` مثال عامل.

## ما يجب أن يعرفه العميل

- **قائمة الأدوات ثابتة.** `tools/list` يعيد 15 أداة دائمًا.
- **النتائج قد تكون قابلة للاستئناف.** `status=running` يعني تابع بـ
  `colab_reattach_execution` بنفس `execution_id`، لا تعِد تشغيل الكود.
- **الأخطاء منظمة.** `isError: true` مع `code` ثابت مثل `GPU_UNAVAILABLE`
  أو `SESSION_BUSY` أو `GOOGLE_REAUTH_REQUIRED`. اعتمد على `code`.
- **لا توجد موارد أو Prompts.** الأدوات فقط.
- **الرمز سر.** لا تضعه في رابط ولا في مستودع.

## أمثلة أوامر للمساعد

> نادِ `colab_status` مع `refresh=true` وأخبرني بخطة Colab وهل GPU متاح
> وأي runtimes تعمل.

> أمّن runtime بـ GPU ثم نفّذ
> `import torch; print(torch.cuda.is_available())`.

> نفّذ سكربت التدريب. إذا عاد `status=running` فتابع بـ
> `colab_reattach_execution` بنفس `execution_id` حتى ينتهي.

> ارفع `data.csv` من جذر النقل واطبع SHA-256 بعد الرفع.
