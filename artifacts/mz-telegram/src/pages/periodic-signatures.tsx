import { useEffect, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getGetPeriodicSignatureSettingsQueryKey,
  useCreateScheduledMediaUpload,
  useGetPeriodicSignatureSettings,
  useUpdatePeriodicSignatureSettings,
  type PeriodicSignatureSetting,
  type PeriodicSignatureSettingInput,
} from '@workspace/api-client-react';
import { AlertCircle, Check, ChevronDown, ImagePlus, Info, Link2, LoaderCircle, MessageSquareText, Trash2, Upload } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Switch } from '@/components/ui/switch';
import { Textarea } from '@/components/ui/textarea';
import { ErrorBox, Field, PageHeader, Panel, RowsSkeleton } from '@/components/mz-ui';

const MAX_IMAGE_SIZE = 10_000_000;
const IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'] as const;
type ImageType = typeof IMAGE_TYPES[number];

function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'حدث خطأ غير متوقع. حاول مرة أخرى.';
}

function imageMetadataComplete(row: PeriodicSignatureSetting) {
  const values = [row.photoObjectPath, row.photoMimeType, row.photoFilename, row.photoSize];
  return values.every((value) => value === null) || values.every((value) => value !== null);
}

function validate(rows: PeriodicSignatureSetting[]) {
  for (const row of rows) {
    const destination = row.destinationName || row.destinationUsername;
    if (!Number.isInteger(row.countEvery) || row.countEvery < 1 || row.countEvery > 10000) {
      return `عدد الرسائل في «${destination}» يجب أن يكون عدداً صحيحاً من 1 إلى 10000.`;
    }
    if (!imageMetadataComplete(row)) {
      return `بيانات الصورة في «${destination}» غير مكتملة. أعد رفع الصورة أو أزلها.`;
    }
    if (row.photoMimeType && !IMAGE_TYPES.includes(row.photoMimeType as ImageType)) {
      return `صيغة الصورة في «${destination}» غير مدعومة.`;
    }
    if (row.photoSize !== null && (row.photoSize < 1 || row.photoSize > MAX_IMAGE_SIZE)) {
      return `حجم الصورة في «${destination}» غير صالح.`;
    }
    if (row.photoMimeType && row.text.length > 1024) {
      return `نص الصورة في «${destination}» يتجاوز حد 1024 حرفاً.`;
    }
    const link = row.linkUrl?.trim() ?? '';
    if (link) {
      try {
        if (new URL(link).protocol !== 'https:') throw new Error();
      } catch {
        return `رابط «${destination}» يجب أن يبدأ بـ HTTPS.`;
      }
    }
    if (row.enabled && !row.text.trim() && !row.photoObjectPath && !link) {
      return `أضف نصاً أو صورة أو رابطاً إلى «${destination}» قبل تفعيل الإرسال الدوري.`;
    }
  }
  return '';
}

function DestinationCard({
  row,
  previewUrl: localPreviewUrl,
  onChange,
  onUpload,
  onRemovePhoto,
  uploading,
  saving,
}: {
  row: PeriodicSignatureSetting;
  previewUrl?: string;
  onChange: (id: number, patch: Partial<PeriodicSignatureSetting>) => void;
  onUpload: (id: number, file: File) => void;
  onRemovePhoto: (id: number) => void;
  uploading: boolean;
  saving: boolean;
}) {
  const fileRef = useRef<HTMLInputElement>(null);
  const hasPhoto = Boolean(row.photoObjectPath);
  const previewUrl = localPreviewUrl || (hasPhoto ? `/api/mz/periodic-signatures/${row.destinationId}/media` : '');
  return (
    <article
      dir="rtl"
      className="overflow-hidden rounded-xl border border-border bg-card shadow-sm"
      data-testid={`card-periodic-signature-${row.destinationId}`}
    >
      <div className="flex flex-wrap items-start justify-between gap-4 border-b border-border bg-muted/35 px-5 py-4">
        <div className="flex min-w-0 items-center gap-3">
          <div className="grid size-10 shrink-0 place-items-center rounded-lg border border-primary/20 bg-primary/10 text-primary">
            <MessageSquareText className="size-5" />
          </div>
          <div className="min-w-0">
            <h2 className="truncate text-lg font-bold" data-testid={`text-destination-name-${row.destinationId}`}>{row.destinationName}</h2>
            <p className="truncate text-sm text-muted-foreground" dir="ltr" data-testid={`text-destination-username-${row.destinationId}`}>{row.destinationUsername}</p>
          </div>
        </div>
        <span
          className="rounded-full border border-border bg-background px-3 py-1 text-xs font-semibold text-muted-foreground"
          data-testid={`status-periodic-enabled-${row.destinationId}`}
        >
          {row.enabled ? 'الإرسال الدوري مفعّل' : 'الإرسال الدوري متوقف'}
        </span>
      </div>

      <div className="grid gap-6 p-5 lg:grid-cols-[minmax(0,1fr)_minmax(260px,0.8fr)]">
        <div className="space-y-5">
          <Field
            label="الإرسال بعد كل"
            hint="عدد الرسائل التي تم تسليمها بنجاح بين كل توقيع وآخر."
          >
            <div className="flex max-w-sm items-center gap-3">
              <Input
                type="number"
                min={1}
                max={10000}
                step={1}
                value={Number.isFinite(row.countEvery) ? row.countEvery : ''}
                onChange={(event) => onChange(row.destinationId, { countEvery: event.target.value === '' ? Number.NaN : Number(event.target.value) })}
                disabled={saving}
                data-testid={`input-count-every-${row.destinationId}`}
              />
              <span className="shrink-0 text-sm text-muted-foreground">رسائل ناجحة</span>
            </div>
          </Field>

          <Field label="نص التوقيع" hint={hasPhoto ? 'التعليق مع الصورة حتى 1024 حرفاً.' : 'سيُرسل كنص مستقل بعد اكتمال العدد.'}>
            <Textarea
              value={row.text}
              maxLength={1024}
              rows={4}
              placeholder="اكتب الرسالة الدورية لهذه الوجهة"
              onChange={(event) => onChange(row.destinationId, { text: event.target.value })}
              disabled={saving}
              data-testid={`textarea-periodic-text-${row.destinationId}`}
            />
            <div className="mt-1 text-end text-xs text-muted-foreground" data-testid={`text-caption-count-${row.destinationId}`}>
              {row.text.length} / 1024
            </div>
          </Field>

          <Field label="رابط الزر (اختياري)" hint="يظهر كزر قابل للنقر أسفل الرسالة. استخدم رابط HTTPS.">
            <div className="relative">
              <Link2 className="pointer-events-none absolute right-3 top-3 size-4 text-muted-foreground" />
              <Input
                dir="ltr"
                className="pe-10"
                type="url"
                value={row.linkUrl ?? ''}
                placeholder="https://example.com"
                maxLength={2048}
                onChange={(event) => onChange(row.destinationId, { linkUrl: event.target.value || null })}
                disabled={saving}
                data-testid={`input-periodic-link-${row.destinationId}`}
              />
            </div>
          </Field>
        </div>

        <div className="space-y-3">
          <div className="flex items-center justify-between gap-3">
            <div>
              <h3 className="font-bold">صورة مرفقة</h3>
              <p className="text-xs text-muted-foreground">JPEG أو PNG أو WebP · حتى 10 ميغابايت</p>
            </div>
            {hasPhoto && (
              <Button
                type="button"
                variant="ghost"
                size="sm"
                className="text-destructive hover:text-destructive"
                onClick={() => onRemovePhoto(row.destinationId)}
                disabled={saving}
                data-testid={`button-remove-periodic-photo-${row.destinationId}`}
              >
                <Trash2 className="ms-1 size-4" /> إزالة
              </Button>
            )}
          </div>
          {hasPhoto ? (
            <div className="relative overflow-hidden rounded-lg border border-border bg-muted/40">
              <img
                src={previewUrl}
                alt={`صورة التوقيع الدوري لـ ${row.destinationName}`}
                className="max-h-64 w-full object-contain"
                data-testid={`img-periodic-photo-${row.destinationId}`}
              />
              <div className="truncate border-t border-border bg-background/80 px-3 py-2 text-xs text-muted-foreground" data-testid={`text-periodic-photo-name-${row.destinationId}`}>
                {row.photoFilename} · {row.photoSize ? `${(row.photoSize / 1_000_000).toFixed(1)} MB` : ''}
              </div>
            </div>
          ) : (
            <div className="grid min-h-40 place-items-center rounded-lg border border-dashed border-border bg-muted/25 px-4 text-center">
              <div>
                <ImagePlus className="mx-auto mb-2 size-7 text-muted-foreground" />
                <p className="text-sm font-semibold">لا توجد صورة مرفقة</p>
                <p className="mt-1 text-xs text-muted-foreground">أضف صورة لتُرسل كتوقيع مستقل</p>
              </div>
            </div>
          )}
          <input
            ref={fileRef}
            type="file"
            accept={IMAGE_TYPES.join(',')}
            className="sr-only"
            disabled={saving || uploading}
            onChange={(event) => {
              const file = event.target.files?.[0];
              if (file) onUpload(row.destinationId, file);
              event.currentTarget.value = '';
            }}
            data-testid={`input-periodic-photo-${row.destinationId}`}
          />
          <Button
            type="button"
            variant="outline"
            className="w-full"
            disabled={saving || uploading}
            onClick={() => fileRef.current?.click()}
            data-testid={`button-upload-periodic-photo-${row.destinationId}`}
          >
            {uploading ? <LoaderCircle className="ms-2 size-4 animate-spin" /> : <Upload className="ms-2 size-4" />}
            {uploading ? 'جارٍ رفع الصورة...' : hasPhoto ? 'استبدال الصورة' : 'اختيار صورة'}
          </Button>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-between gap-3 border-t border-border bg-muted/25 px-5 py-3">
        <div className="flex items-center gap-2 text-sm text-muted-foreground">
          <span className="size-2 rounded-full bg-primary" />
          <span>منذ آخر توقيع</span>
          <strong className="font-mono text-foreground" data-testid={`text-messages-since-signature-${row.destinationId}`}>{row.messagesSinceLastSignature}</strong>
          <span>رسالة ناجحة</span>
        </div>
        <span className="text-xs text-muted-foreground" data-testid={`status-periodic-enabled-${row.destinationId}`}>
          {row.enabled ? 'سيُرسل بعد بلوغ العدد المحدد' : 'لن تُرسل رسائل دورية'}
        </span>
      </div>
    </article>
  );
}

export default function PeriodicSignaturesPage() {
  const queryClient = useQueryClient();
  const query = useGetPeriodicSignatureSettings();
  const saveMutation = useUpdatePeriodicSignatureSettings();
  const uploadMutation = useCreateScheduledMediaUpload();
  const [rows, setRows] = useState<PeriodicSignatureSetting[]>([]);
  const [initialized, setInitialized] = useState(false);
  const [selectedDestinationId, setSelectedDestinationId] = useState<number | null>(null);
  const [dirtyDestinationIds, setDirtyDestinationIds] = useState<Set<number>>(() => new Set());
  const [uploadingId, setUploadingId] = useState<number | null>(null);
  const [pageError, setPageError] = useState('');
  const [saveMessage, setSaveMessage] = useState('');
  const [uploadMessage, setUploadMessage] = useState('');
  const editVersionRef = useRef(0);
  const hydrateVersionRef = useRef(0);
  const previewUrlsRef = useRef<Record<number, string>>({});
  const [previewUrls, setPreviewUrls] = useState<Record<number, string>>({});
  const rowsRef = useRef(rows);
  rowsRef.current = rows;

  useEffect(() => {
    if (query.data && editVersionRef.current === hydrateVersionRef.current) {
      const freshRows = query.data.map((row) => ({ ...row }));
      setRows(freshRows);
      setSelectedDestinationId((current) =>
        current !== null && freshRows.some((row) => row.destinationId === current)
          ? current
          : freshRows[0]?.destinationId ?? null,
      );
      setDirtyDestinationIds(new Set());
      setInitialized(true);
    }
  }, [query.data, query.dataUpdatedAt]);

  useEffect(() => () => {
    Object.values(previewUrlsRef.current).forEach((url) => URL.revokeObjectURL(url));
    previewUrlsRef.current = {};
  }, []);

  const updateRow = (id: number, patch: Partial<PeriodicSignatureSetting>) => {
    if (patch.enabled === true) {
      const row = rowsRef.current.find((candidate) => candidate.destinationId === id);
      const hasContent = Boolean(
        row?.text.trim() ||
        row?.photoObjectPath ||
        row?.linkUrl?.trim(),
      );
      if (!hasContent) {
        setSelectedDestinationId(id);
        setSaveMessage('');
        setPageError(
          `أضف نصاً أو صورة أو رابطاً إلى «${row?.destinationName ?? row?.destinationUsername ?? "الوجهة"}» ثم احفظ قبل تفعيل التوقيع الدوري.`,
        );
        return;
      }
    }
    editVersionRef.current += 1;
    setRows((current) => current.map((row) => row.destinationId === id ? { ...row, ...patch } : row));
    setDirtyDestinationIds((current) => new Set(current).add(id));
    setSaveMessage('');
    setPageError('');
  };

  const replacePreviewUrl = (id: number, file: File | null) => {
    const previous = previewUrlsRef.current[id];
    if (previous) URL.revokeObjectURL(previous);
    if (file) {
      const nextUrl = URL.createObjectURL(file);
      previewUrlsRef.current = { ...previewUrlsRef.current, [id]: nextUrl };
      setPreviewUrls((current) => ({ ...current, [id]: nextUrl }));
    } else {
      const next = { ...previewUrlsRef.current };
      delete next[id];
      previewUrlsRef.current = next;
      setPreviewUrls((current) => {
        const updated = { ...current };
        delete updated[id];
        return updated;
      });
    }
  };

  const handleUpload = async (id: number, file: File) => {
    setPageError('');
    setUploadMessage('');
    if (!IMAGE_TYPES.includes(file.type as ImageType)) {
      setPageError('الصورة المسموحة بصيغة JPEG أو PNG أو WebP فقط.');
      return;
    }
    if (file.size < 1 || file.size > MAX_IMAGE_SIZE) {
      setPageError('يجب أن يكون حجم الصورة أكبر من صفر وألا يتجاوز 10 ميغابايت.');
      return;
    }
    setUploadingId(id);
    try {
      const signed = await uploadMutation.mutateAsync({
        data: { name: file.name, size: file.size, contentType: file.type as ImageType },
      });
      if (file.size > signed.maxSize) {
        throw new Error(`الحد الأقصى لهذا الرفع هو ${Math.floor(signed.maxSize / 1_000_000)} ميغابايت.`);
      }
      const response = await fetch(signed.uploadUrl, {
        method: 'PUT',
        headers: { 'Content-Type': file.type },
        body: file,
      });
      if (!response.ok) throw new Error('تعذر رفع الصورة إلى التخزين. أعد المحاولة.');
      const selected = rows.find((row) => row.destinationId === id);
      if (!selected) return;
      replacePreviewUrl(id, file);
      updateRow(id, {
        photoObjectPath: signed.objectPath,
        photoMimeType: file.type,
        photoFilename: file.name,
        photoSize: file.size,
      });
      setUploadMessage(`تم رفع صورة «${selected.destinationName}». احفظ التغييرات لتطبيقها.`);
    } catch (error) {
      setPageError(errorMessage(error));
    } finally {
      setUploadingId(null);
    }
  };

  const save = async () => {
    setPageError('');
    setSaveMessage('');
    const changedRows = rows.filter((row) => dirtyDestinationIds.has(row.destinationId));
    if (changedRows.length === 0) {
      setSaveMessage('لا توجد تغييرات لحفظها.');
      return;
    }
    const invalid = validate(changedRows);
    if (invalid) {
      setPageError(invalid);
      return;
    }
    const settings: PeriodicSignatureSettingInput[] = changedRows.map((row) => ({
      destinationId: row.destinationId,
      enabled: row.enabled,
      countEvery: row.countEvery,
      text: row.text,
      photoObjectPath: row.photoObjectPath,
      photoMimeType: row.photoMimeType,
      photoFilename: row.photoFilename,
      photoSize: row.photoSize,
      linkUrl: row.linkUrl?.trim() || null,
    }));
    const submittedVersion = editVersionRef.current;
    const submittedDestinationIds = new Set(dirtyDestinationIds);
    try {
      await saveMutation.mutateAsync({ data: { settings } });
      hydrateVersionRef.current = submittedVersion;
      setDirtyDestinationIds((current) => {
        const next = new Set(current);
        submittedDestinationIds.forEach((id) => next.delete(id));
        return next;
      });
      rowsRef.current.forEach((row) => {
        const submitted = settings.find((setting) => setting.destinationId === row.destinationId);
        if (submitted?.photoObjectPath === row.photoObjectPath && submitted?.photoObjectPath) {
          replacePreviewUrl(row.destinationId, null);
        }
      });
      await queryClient.invalidateQueries({ queryKey: getGetPeriodicSignatureSettingsQueryKey() });
      setSaveMessage('حُفظت التغييرات على الوجهات المحددة.');
    } catch (error) {
      setPageError(errorMessage(error));
    }
  };

  const pending = saveMutation.isPending || uploadingId !== null;
  const selectedRow = rows.find((row) => row.destinationId === selectedDestinationId);
  return (
    <div dir="rtl">
      <PageHeader
        title="التوقيع الدوري"
        desc="اختر عدة وجهات لاستقبال التوقيع، واضبط محتوى كل وجهة بشكل مستقل."
      />

      <div className="mb-6 flex gap-3 rounded-xl border border-primary/20 bg-primary/5 p-4 text-sm" data-testid="notice-periodic-signature-counter">
        <Info className="mt-0.5 size-5 shrink-0 text-primary" />
        <p className="leading-6 text-muted-foreground">
          يبدأ العد من الرسائل التي تم تسليمها بنجاح فقط، ويُصفّر بعد إرسال التوقيع الدوري بنجاح. هذا الإعداد مستقل عن التوقيع الثابت الملحق برسائل المصدر، ولن يغيّره.
        </p>
      </div>

      {pageError && (
        <div role="alert" className="mb-5 flex items-start gap-3 rounded-lg border border-destructive/25 bg-destructive/5 p-4 text-sm text-destructive" data-testid="alert-periodic-signature-error">
          <AlertCircle className="mt-0.5 size-4 shrink-0" />
          <span>{pageError}</span>
        </div>
      )}
      {saveMessage && (
        <div role="status" className="mb-5 flex items-center gap-2 rounded-lg border border-emerald-700/20 bg-emerald-700/5 p-3 text-sm text-emerald-800 dark:text-emerald-300" data-testid="status-periodic-signature-saved">
          <Check className="size-4" /> {saveMessage}
        </div>
      )}
      {uploadMessage && (
        <div role="status" className="mb-5 flex items-center gap-2 rounded-lg border border-border bg-card p-3 text-sm text-muted-foreground" data-testid="status-periodic-signature-uploaded">
          <Check className="size-4 text-primary" /> {uploadMessage}
        </div>
      )}

      {query.isLoading ? (
        <Panel title="إعدادات الوجهات"><RowsSkeleton n={4} /></Panel>
      ) : query.isError ? (
        <Panel title="تعذر تحميل الإعدادات">
          <ErrorBox error={query.error} onRetry={() => query.refetch()} />
        </Panel>
      ) : initialized && rows.length === 0 ? (
        <div className="rounded-xl border border-dashed border-border bg-card px-6 py-14 text-center" data-testid="empty-periodic-signatures">
          <MessageSquareText className="mx-auto mb-3 size-8 text-muted-foreground" />
          <h2 className="text-lg font-bold">لا توجد وجهات محفوظة بعد</h2>
          <p className="mt-1 text-sm text-muted-foreground">أضف وجهة من قسم الوجهات لتظهر إعدادات توقيعها الدوري هنا.</p>
        </div>
      ) : (
        <>
          <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
            <p className="text-sm text-muted-foreground" data-testid="text-periodic-destination-count">
              {rows.length} وجهة محفوظة · إعداد كل وجهة مستقل
            </p>
            <Button
              type="button"
              onClick={save}
              disabled={pending || saveMutation.isPending || dirtyDestinationIds.size === 0}
              data-testid="button-save-periodic-signatures"
            >
              {saveMutation.isPending ? <LoaderCircle className="ms-2 size-4 animate-spin" /> : <Check className="ms-2 size-4" />}
              {saveMutation.isPending ? 'جارٍ الحفظ...' : 'حفظ التغييرات'}
            </Button>
          </div>
          <section className="mb-5 rounded-xl border border-border bg-card p-4" aria-labelledby="periodic-recipients-title">
            <div className="mb-3 flex flex-wrap items-baseline justify-between gap-2">
              <div>
                <h2 id="periodic-recipients-title" className="font-bold">وجهات استقبال التوقيع الدوري</h2>
                <p className="mt-1 text-xs text-muted-foreground">
                  فعّل أكثر من وجهة. تبقى الرسالة والعدد والصورة والرابط مستقلّة لكل قناة.
                </p>
              </div>
              <span className="text-xs text-muted-foreground" data-testid="text-periodic-enabled-count">
                مفعّل على {rows.filter((row) => row.enabled).length} من {rows.length} وجهات
              </span>
            </div>
            <div className="grid gap-2 sm:grid-cols-2 xl:grid-cols-3">
              {rows.map((row) => (
                <label
                  key={row.destinationId}
                  className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-background px-3 py-2.5"
                  data-testid={`recipient-periodic-signature-${row.destinationId}`}
                >
                  <span className="min-w-0">
                    <span className="block truncate text-sm font-semibold">{row.destinationName}</span>
                    <span className="block truncate text-xs text-muted-foreground" dir="ltr">{row.destinationUsername}</span>
                  </span>
                  <Switch
                    checked={row.enabled}
                    onCheckedChange={(enabled) => updateRow(row.destinationId, { enabled })}
                    disabled={pending || saveMutation.isPending}
                    aria-label={`${row.enabled ? 'إيقاف' : 'تفعيل'} التوقيع الدوري لـ ${row.destinationName}`}
                    data-testid={`switch-periodic-recipient-${row.destinationId}`}
                  />
                </label>
              ))}
            </div>
          </section>
          <div className="mb-5 rounded-xl border border-border bg-card p-4">
            <label className="block max-w-xl space-y-2">
              <span className="text-sm font-semibold">اختر وجهة لتعديل إعداداتها</span>
              <div className="relative">
                <select
                  value={selectedDestinationId === null ? '' : String(selectedDestinationId)}
                  onChange={(event) => {
                    setSelectedDestinationId(Number(event.target.value));
                    setPageError('');
                    setSaveMessage('');
                    setUploadMessage('');
                  }}
                  disabled={pending}
                  aria-label="اختيار وجهة التوقيع الدوري"
                  data-testid="select-periodic-destination"
                  className="h-9 w-full appearance-none rounded-md border border-input bg-background px-3 py-2 pe-9 text-sm shadow-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {rows.map((row) => (
                    <option key={row.destinationId} value={String(row.destinationId)}>
                      {row.destinationName} · {row.destinationUsername}
                      {dirtyDestinationIds.has(row.destinationId) ? ' · تعديل غير محفوظ' : ''}
                    </option>
                  ))}
                </select>
                <ChevronDown className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
              </div>
            </label>
            <p className="mt-2 text-xs text-muted-foreground">
              اختر القناة هنا لتعديل محتواها؛ التفعيل أو الإيقاف يتم من قائمة الوجهات أعلاه.
            </p>
          </div>
          {selectedRow && (
            <div className="space-y-5">
              <DestinationCard
                key={selectedRow.destinationId}
                row={selectedRow}
                previewUrl={previewUrls[selectedRow.destinationId]}
                onChange={updateRow}
                onUpload={handleUpload}
                onRemovePhoto={(id) => {
                  updateRow(id, { photoObjectPath: null, photoMimeType: null, photoFilename: null, photoSize: null });
                  replacePreviewUrl(id, null);
                  setUploadMessage('');
                }}
                uploading={uploadingId === selectedRow.destinationId}
                saving={saveMutation.isPending}
              />
            </div>
          )}
          <div className="mt-6 flex justify-end">
            <Button
              type="button"
              size="lg"
              onClick={save}
              disabled={pending || saveMutation.isPending || dirtyDestinationIds.size === 0}
              data-testid="button-save-periodic-signatures-bottom"
            >
              {saveMutation.isPending ? 'جارٍ الحفظ...' : 'حفظ التغييرات'}
            </Button>
          </div>
        </>
      )}
    </div>
  );
}
