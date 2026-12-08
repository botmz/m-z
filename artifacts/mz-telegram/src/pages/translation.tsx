import { useState } from 'react';
import { ArrowLeftRight, Check, Languages, ShieldAlert, Sparkles } from 'lucide-react';
import { useTestArabicTranslation } from '@workspace/api-client-react';
import { Button } from '@/components/ui/button';
import { ErrorBox, PageHeader, Panel, RowsSkeleton } from '@/components/mz-ui';
import { errMsg } from '@/lib/mz';
import { useSettingsSave } from '@/lib/use-settings-save';

const SAMPLE_TEXT = 'Gold prices rose after the latest market update.';

export default function TranslationPage() {
  const { query, save, saving } = useSettingsSave();
  const translationTest = useTestArabicTranslation();
  const [text, setText] = useState('');

  const enabled = query.data?.translationEnabled ?? false;
  const runPreview = () => {
    const trimmed = text.trim();
    if (!trimmed || translationTest.isPending) return;
    translationTest.mutate({ data: { text: trimmed } });
  };

  return (
    <>
      <PageHeader
        title="الترجمة العربية"
        desc="ترجمة الرسائل الإنجليزية إلى العربية محلياً قبل توجيهها."
      />

      <div className="space-y-5">
        <Panel title="ترجمة الرسائل الجديدة">
          {query.isLoading ? (
            <RowsSkeleton n={3} />
          ) : query.isError ? (
            <ErrorBox error={query.error} onRetry={() => query.refetch()} />
          ) : query.data ? (
            <div className="space-y-5">
              <div className="flex flex-col justify-between gap-5 rounded-lg border border-border bg-background/45 p-4 sm:flex-row sm:items-center">
                <div className="flex items-start gap-3">
                  <span className="grid size-10 shrink-0 place-items-center rounded-md border border-primary/30 bg-primary/10 text-primary">
                    <Languages className="size-5" />
                  </span>
                  <div>
                    <div className="font-bold">ترجمة تلقائية قبل الإرسال</div>
                    <p className="mt-1 max-w-2xl text-sm leading-6 text-muted-foreground">
                      النص العربي يبقى كما هو، والنص الإنجليزي يُترجم محلياً إلى العربية قبل إرساله للوجهات المرتبطة.
                    </p>
                  </div>
                </div>
                <Button
                  type="button"
                  role="switch"
                  aria-checked={enabled}
                  aria-label="تفعيل الترجمة العربية"
                  data-testid="switch-translation"
                  disabled={saving}
                  variant={enabled ? 'default' : 'outline'}
                  className="min-w-32 gap-2"
                  onClick={() => save({ translationEnabled: !enabled })}
                >
                  {saving ? 'جارٍ الحفظ...' : enabled ? <><Check className="size-4" /> مفعّلة</> : 'غير مفعّلة'}
                </Button>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div className="rounded-md border border-border/80 bg-card/60 p-3">
                  <div className="text-xs font-semibold text-muted-foreground">النطاق</div>
                  <div className="mt-1 text-sm font-semibold">الرسائل الموجّهة فقط</div>
                </div>
                <div className="rounded-md border border-border/80 bg-card/60 p-3">
                  <div className="text-xs font-semibold text-muted-foreground">وقت التطبيق</div>
                  <div className="mt-1 text-sm font-semibold">الرسائل الجديدة فقط</div>
                </div>
                <div className="rounded-md border border-border/80 bg-card/60 p-3">
                  <div className="text-xs font-semibold text-muted-foreground">الحالة الحالية</div>
                  <div className="mt-1 flex items-center gap-2 text-sm font-semibold" data-testid="status-translation">
                    <span className={`size-2 rounded-full ${enabled ? 'bg-success' : 'bg-muted-foreground/50'}`} />
                    {enabled ? 'الترجمة قيد التشغيل' : 'الترجمة متوقفة'}
                  </div>
                </div>
              </div>

              <div className="flex items-start gap-3 rounded-md border border-primary/25 bg-primary/5 p-4">
                <ShieldAlert className="mt-0.5 size-5 shrink-0 text-primary" />
                <div className="space-y-1 text-sm leading-6">
                  <p className="font-bold">الخصوصية ومحرك الترجمة المحلي</p>
                  <p className="text-muted-foreground">
                    يستخدم الخادم نموذج Argos المجاني للترجمة من الإنجليزية إلى العربية على CPU. لا يُرسل نص الرسائل إلى
                    خدمة ترجمة خارجية؛ يُنزّل ملف النموذج مرة واحدة عند التشغيل الأول ويحفظه على مساحة البيانات الدائمة.
                  </p>
                  <p className="font-semibold text-destructive">
                    إذا تعذرت الترجمة، تبقى الرسالة في الطابور لإعادة المحاولة ولا يُرسل النص الإنجليزي كما هو. اللغات
                    الأخرى غير المدعومة لا تُرسل تلقائياً.
                  </p>
                  <p className="text-muted-foreground">
                    يُحفظ الإعداد للرسائل التي تصل بعد تفعيله فقط؛ ولا يعيد معالجة الرسائل السابقة.
                  </p>
                  <p className="text-muted-foreground">
                    قد تختلف دقة الترجمة بحسب النص؛ استخدم المعاينة لمراجعة النتيجة قبل تفعيل الإرسال التلقائي. قد
                    يستغرق أول تشغيل وقتاً لتنزيل النموذج.
                  </p>
                </div>
              </div>
            </div>
          ) : null}
        </Panel>

        <Panel title="معاينة ترجمة">
          <div className="space-y-4">
            <p className="text-sm leading-6 text-muted-foreground">
              جرّب نصاً إنجليزياً قبل التفعيل. تتم المعاينة محلياً على الخادم؛ الاتصال الخارجي مطلوب لتنزيل النموذج
              عند أول تشغيل فقط.
            </p>
            <label htmlFor="translation-sample" className="block text-sm font-semibold">النص المراد معاينته</label>
            <textarea
              id="translation-sample"
              dir="auto"
              maxLength={4096}
              rows={4}
              value={text}
              onChange={(event) => {
                setText(event.target.value);
                if (translationTest.data || translationTest.error) translationTest.reset();
              }}
              placeholder={SAMPLE_TEXT}
              data-testid="input-translation-sample"
              className="w-full resize-y rounded-md border border-input bg-background px-3 py-2.5 text-sm leading-6 outline-none transition-colors placeholder:text-muted-foreground/60 focus-visible:ring-2 focus-visible:ring-ring"
            />
            <div className="flex flex-col-reverse items-start justify-between gap-3 sm:flex-row sm:items-center">
              <span className="text-xs text-muted-foreground" data-testid="text-translation-char-count">{text.length} / 4096 حرفاً</span>
              <Button
                type="button"
                onClick={runPreview}
                disabled={!text.trim() || text.trim().length > 4096 || translationTest.isPending}
                data-testid="button-preview-translation"
                className="gap-2"
              >
                {translationTest.isPending ? 'جارٍ طلب المعاينة...' : <><Sparkles className="size-4" /> معاينة الترجمة</>}
              </Button>
            </div>

            {translationTest.isError && (
              <div className="rounded-md border border-destructive/35 bg-destructive/5 p-4" role="alert" data-testid="error-translation-preview">
                <div className="flex items-start gap-3">
                  <ShieldAlert className="mt-0.5 size-5 shrink-0 text-destructive" />
                  <div className="min-w-0 flex-1">
                    <p className="font-bold text-destructive">تعذرت معاينة الترجمة</p>
                    <p className="mt-1 text-sm leading-6 text-muted-foreground">
                      {errMsg(translationTest.error)}
                    </p>
                    <Button type="button" variant="outline" size="sm" className="mt-3" onClick={runPreview} disabled={translationTest.isPending}>
                      إعادة المحاولة
                    </Button>
                  </div>
                </div>
              </div>
            )}

            {translationTest.data && (
              <section className="overflow-hidden rounded-md border border-border" aria-live="polite" data-testid="result-translation-preview">
                <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border bg-muted/45 px-4 py-3">
                  <div className="flex items-center gap-2 font-bold">
                    <ArrowLeftRight className="size-4 text-primary" />
                    نتيجة المعاينة
                  </div>
                  <span className="rounded-full border border-border bg-card px-2.5 py-1 text-xs text-muted-foreground" data-testid="text-translation-source-language">
                    لغة المصدر: <b className="text-foreground">{translationTest.data.sourceLanguage}</b>
                  </span>
                </div>
                <div className="grid divide-y divide-border sm:grid-cols-2 sm:divide-x sm:divide-y-0 sm:divide-x-reverse">
                  <div className="p-4">
                    <div className="mb-2 text-xs font-bold text-muted-foreground">النص الأصلي</div>
                    <p dir="auto" className="whitespace-pre-wrap break-words text-sm leading-7">{text.trim()}</p>
                  </div>
                  <div className="p-4">
                    <div className="mb-2 flex items-center gap-2 text-xs font-bold text-muted-foreground">
                      النص بالعربية
                      <span className="rounded-full bg-primary/10 px-2 py-0.5 text-primary">
                        {translationTest.data.translated ? 'مترجم' : 'لم يحتج إلى ترجمة'}
                      </span>
                    </div>
                    <p dir="auto" className="whitespace-pre-wrap break-words text-sm leading-7" data-testid="text-translation-result">
                      {translationTest.data.translatedText}
                    </p>
                  </div>
                </div>
              </section>
            )}
          </div>
        </Panel>
      </div>
    </>
  );
}
