import { useEffect, useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import {
  getGetChannelsQueryKey, getGetScheduledMessageMediaQueryKey, getGetScheduledMessagesQueryKey,
  useCreateScheduledMediaUpload, useCreateScheduledMessage, useDeleteScheduledMessage,
  useGetChannels, useGetScheduledMessageMedia, useGetScheduledMessages, useRetryScheduledDelivery,
  useSendScheduledMessageNow, useUpdateScheduledMessage, useUpdateScheduledMessageStatus,
  type Channel, type ScheduledMessage, type ScheduledMessageInput,
} from '@workspace/api-client-react';
import {
  CalendarClock, Check, ChevronDown, Clock3, FileVideo2, Image, Link2, LoaderCircle, Pencil,
  Play, Plus, RotateCw, Send, Trash2, UploadCloud, X,
} from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription, AlertDialogFooter, AlertDialogHeader, AlertDialogTitle } from '@/components/ui/alert-dialog';
import { Empty, ErrorBox, Field, PageHeader, Panel, RowsSkeleton, StatusBadge } from '@/components/mz-ui';

const DAYS = [
  { label: 'السبت', value: 6 }, { label: 'الأحد', value: 0 }, { label: 'الاثنين', value: 1 },
  { label: 'الثلاثاء', value: 2 }, { label: 'الأربعاء', value: 3 }, { label: 'الخميس', value: 4 },
  { label: 'الجمعة', value: 5 },
];
const WORKDAYS = [1, 2, 3, 4, 5];
const ALL_DAYS = [0, 1, 2, 3, 4, 5, 6];
const MAX_MEDIA_SIZE = 45_000_000;
const ACCEPTED_MEDIA = ['image/jpeg', 'image/png', 'image/webp', 'video/mp4'];
const statusText: Record<string, string> = {
  scheduled: 'مجدولة', paused: 'متوقفة مؤقتاً', completed: 'مكتملة', failed: 'فاشلة',
  sending: 'جارٍ الإرسال', cancelled: 'ملغاة', pending: 'بانتظار الإرسال', retrying: 'إعادة المحاولة',
  sent: 'تم الإرسال', unknown: 'نتيجة غير مؤكدة',
};
const contentText: Record<string, string> = { text: 'نص', photo: 'صورة', video: 'فيديو', link: 'رابط' };
const scheduleText: Record<string, string> = { once: 'مرة واحدة', daily: 'يومياً', weekly: 'أسبوعياً' };
const repeatDaysText = (days: number[]) =>
  DAYS.filter((day) => days.includes(day.value)).map((day) => day.label).join('، ') || 'لم تُحدد أيام';
const dateInTimezone = (timezone: string) => {
  try {
    const parts = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit',
    }).formatToParts(new Date());
    const values = Object.fromEntries(parts.map((part) => [part.type, part.value]));
    return `${values.year}-${values.month}-${values.day}`;
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
};
const dateTime = (value: string | null, timezone?: string) => {
  if (!value) return '—';
  try {
    return new Intl.DateTimeFormat('ar', {
      dateStyle: 'medium', timeStyle: 'short', ...(timezone ? { timeZone: timezone } : {}),
    }).format(new Date(value));
  } catch {
    return new Intl.DateTimeFormat('ar', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(value));
  }
};
const errorText = (error: unknown) => {
  if (error && typeof error === 'object' && 'message' in error && typeof error.message === 'string') return error.message;
  return 'تعذر تنفيذ العملية. تحقق من صلاحية البوت في الوجهة وصحة الوجهات المحددة ثم أعد المحاولة.';
};

type Draft = Omit<ScheduledMessageInput, 'mediaObjectPath' | 'mediaMimeType' | 'mediaFilename' | 'mediaSize'> & {
  mediaObjectPath: string | null; mediaMimeType: string | null; mediaFilename: string | null; mediaSize: number | null;
};
const emptyDraft = (): Draft => {
  const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'Asia/Hebron';
  return {
    title: '', contentKind: 'text', text: '', linkUrl: null,
    mediaObjectPath: null, mediaMimeType: null, mediaFilename: null, mediaSize: null,
    destinationIds: [], scheduleType: 'once', timezone,
    startDate: dateInTimezone(timezone), localTime: '09:00', repeatDays: [], endsOn: null,
  };
};

function MediaPreview({ message }: { message: ScheduledMessage }) {
  const media = useGetScheduledMessageMedia(message.id, {
    query: { queryKey: getGetScheduledMessageMediaQueryKey(message.id), enabled: message.hasMedia },
  });
  const [src, setSrc] = useState('');
  useEffect(() => {
    if (!media.data) return;
    const url = URL.createObjectURL(media.data);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [media.data]);
  if (!message.hasMedia) return null;
  if (media.isLoading) return <div className="mt-2 h-24 animate-pulse rounded-md bg-muted" aria-busy="true" data-testid={`media-loading-${message.id}`} />;
  if (media.isError) return <p role="alert" className="mt-2 text-xs text-danger" data-testid={`media-error-${message.id}`}>تعذر استرجاع الوسيط المحمي.</p>;
  if (!src) return null;
  return message.mediaMimeType?.startsWith('video/')
    ? <video className="mt-2 max-h-56 rounded-md border border-border" controls src={src} aria-label={`معاينة ${message.mediaFilename ?? 'الفيديو'}`} data-testid={`media-preview-${message.id}`} />
    : <img className="mt-2 max-h-56 rounded-md border border-border object-contain" src={src} alt={message.mediaFilename ?? 'وسيط الرسالة'} data-testid={`media-preview-${message.id}`} />;
}

function MessageForm({
  editing, channels, onClose, onSaved,
}: {
  editing: ScheduledMessage | null; channels: Channel[];
  onClose: () => void; onSaved: () => void;
}) {
  const qc = useQueryClient();
  const create = useCreateScheduledMessage();
  const update = useUpdateScheduledMessage();
  const upload = useCreateScheduledMediaUpload();
  const [draft, setDraft] = useState<Draft>(() => {
    if (!editing) return emptyDraft();
    return {
      title: editing.title, contentKind: editing.contentKind, text: editing.text, linkUrl: editing.linkUrl,
      mediaObjectPath: null, mediaMimeType: null, mediaFilename: null, mediaSize: null,
      destinationIds: editing.targets.flatMap((t) => t.destinationId === null ? [] : [t.destinationId]),
      scheduleType: editing.scheduleType, timezone: editing.timezone, startDate: editing.startDate,
      localTime: editing.localTime, repeatDays: editing.repeatDays, endsOn: editing.endsOn,
    };
  });
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [formError, setFormError] = useState('');
  const [saveError, setSaveError] = useState('');
  const enabledDestinations = channels.filter((channel) => channel.kind === 'destination' && channel.enabled);
  const pending = create.isPending || update.isPending || uploading;
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((prev) => ({ ...prev, [key]: value }));
  const needsMedia = draft.contentKind === 'photo' || draft.contentKind === 'video';
  const chooseFile = (picked: File | undefined) => {
    setFormError('');
    if (!picked) return;
    const kindOkay = draft.contentKind === 'photo' ? picked.type.startsWith('image/') && ACCEPTED_MEDIA.includes(picked.type) : picked.type === 'video/mp4';
    if (!kindOkay) { setFormError(draft.contentKind === 'photo' ? 'الصورة المسموحة: JPEG أو PNG أو WebP.' : 'الفيديو المسموح بصيغة MP4 فقط.'); return; }
    const maxSize = draft.contentKind === 'photo' ? 10_000_000 : MAX_MEDIA_SIZE;
    if (picked.size < 1 || picked.size > maxSize) { setFormError(draft.contentKind === 'photo' ? 'حجم الصورة يجب ألا يتجاوز 10 ميغابايت.' : 'حجم الفيديو يجب ألا يتجاوز 45 ميغابايت.'); return; }
    setFile(picked);
  };
  const save = async () => {
    setFormError('');
    setSaveError('');
    if (!draft.title.trim()) return setFormError('أدخل عنواناً للرسالة.');
    if (!draft.destinationIds.length) return setFormError('اختر وجهة واحدة على الأقل. اختر وجهات مفعّلة فقط.');
    if (draft.scheduleType === 'weekly' && !draft.repeatDays.length) return setFormError('حدد يوماً واحداً على الأقل للجدول الأسبوعي.');
    if (needsMedia && !file && !editing?.hasMedia) return setFormError('اختر ملف الوسيط قبل الحفظ.');
    if (needsMedia && editing?.hasMedia && !file) return setFormError('لأسباب أمنية لا يعيد الخادم مسار الملف الأصلي؛ أرفق الوسيط مجدداً عند حفظ تعديل الرسالة.');
    if ((draft.contentKind === 'text' || draft.contentKind === 'photo' || draft.contentKind === 'video') && !draft.text.trim()) {
      if (draft.contentKind === 'text') return setFormError('أدخل نص الرسالة.');
    }
    if (draft.contentKind === 'link' && !draft.linkUrl?.trim()) return setFormError('أدخل رابطاً صالحاً.');

    let mediaObjectPath = draft.mediaObjectPath;
    let mediaMimeType = draft.mediaMimeType;
    let mediaFilename = draft.mediaFilename;
    let mediaSize = draft.mediaSize;
    try {
      if (file) {
        setUploading(true);
        const signed = await upload.mutateAsync({
          data: { name: file.name, size: file.size, contentType: file.type as 'image/jpeg' | 'image/png' | 'image/webp' | 'video/mp4' },
        });
        if (file.size > signed.maxSize) throw new Error(`الحد الأقصى لهذا الرفع هو ${Math.floor(signed.maxSize / 1_000_000)} ميغابايت.`);
        const result = await fetch(signed.uploadUrl, { method: 'PUT', headers: { 'Content-Type': file.type }, body: file });
        if (!result.ok) throw new Error('فشل رفع الملف إلى التخزين. أعد اختيار الملف وحاول مجدداً.');
        mediaObjectPath = signed.objectPath;
        mediaMimeType = file.type;
        mediaFilename = file.name;
        mediaSize = file.size;
      } else if (!needsMedia) {
        mediaObjectPath = null; mediaMimeType = null; mediaFilename = null; mediaSize = null;
      }
      const payload: ScheduledMessageInput = {
        ...draft, title: draft.title.trim(), text: draft.text,
        repeatDays: draft.scheduleType === 'weekly' ? draft.repeatDays : [],
        endsOn: draft.scheduleType === 'once' ? null : draft.endsOn,
        linkUrl: draft.contentKind === 'link' ? draft.linkUrl?.trim() ?? null : null,
        mediaObjectPath: needsMedia ? mediaObjectPath : null, mediaMimeType: needsMedia ? mediaMimeType : null,
        mediaFilename: needsMedia ? mediaFilename : null, mediaSize: needsMedia ? mediaSize : null,
      };
      if (editing) await update.mutateAsync({ id: editing.id, data: payload });
      else await create.mutateAsync({ data: payload });
      if (editing) await qc.invalidateQueries({ queryKey: getGetScheduledMessageMediaQueryKey(editing.id) });
      onSaved();
    } catch (error) {
      setSaveError(errorText(error));
    } finally {
      setUploading(false);
    }
  };
  return (
    <Dialog open onOpenChange={(open) => !open && onClose()}>
      <DialogContent className="max-h-[92dvh] overflow-y-auto sm:max-w-2xl" dir="rtl">
        <DialogHeader>
          <DialogTitle>{editing ? 'تعديل رسالة مجدولة' : 'رسالة مجدولة جديدة'}</DialogTitle>
          <DialogDescription>توقيت محلي واضح، ووجهات محددة، وسجل تسليم قابل للمراجعة.</DialogDescription>
        </DialogHeader>
        <div className="grid gap-4 sm:grid-cols-2">
          <Field label="عنوان داخلي"><Input value={draft.title} maxLength={120} onChange={(e) => set('title', e.target.value)} data-testid="input-scheduled-title" /></Field>
          <Field label="نوع المحتوى"><select aria-label="نوع المحتوى" className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" value={draft.contentKind} onChange={(e) => {
            const kind = e.target.value as Draft['contentKind']; set('contentKind', kind); setFile(null); set('mediaObjectPath', null);
          }} data-testid="select-content-kind">
            <option value="text">نص</option><option value="photo">صورة</option><option value="video">فيديو</option><option value="link">رابط</option>
          </select></Field>
          {draft.contentKind === 'link' && <Field label="الرابط" className="sm:col-span-2"><Input dir="ltr" type="url" value={draft.linkUrl ?? ''} onChange={(e) => set('linkUrl', e.target.value || null)} placeholder="https://" data-testid="input-link-url" /></Field>}
          <Field label={draft.contentKind === 'link' ? 'نص مرافق للرابط' : 'نص الرسالة'} className="sm:col-span-2">
            <Textarea rows={4} maxLength={4096} value={draft.text} onChange={(e) => set('text', e.target.value)} data-testid="input-message-text" />
            <span className="text-xs text-muted-foreground" data-testid="text-message-length">{draft.text.length} / 4096</span>
          </Field>
          {needsMedia && <div className="sm:col-span-2 space-y-2">
            <label className="flex cursor-pointer items-center gap-3 rounded-md border border-dashed border-gold/50 bg-gold/5 px-4 py-3 text-sm hover:bg-gold/10">
              {draft.contentKind === 'video' ? <FileVideo2 className="size-5 text-gold" /> : <Image className="size-5 text-gold" />}
               <span className="min-w-0 flex-1"><span className="block font-semibold">{file?.name ?? (editing?.hasMedia ? 'اختر وسيطاً جديداً أو أعد إرفاق الحالي' : 'اختر ملفاً من جهازك')}</span><span className="text-xs text-muted-foreground">JPEG / PNG / WebP للصورة حتى 10 ميغابايت، أو MP4 للفيديو حتى 45 ميغابايت.</span></span>
              <UploadCloud className="size-4" />
              <input className="sr-only" type="file" accept={draft.contentKind === 'photo' ? 'image/jpeg,image/png,image/webp' : 'video/mp4'} onChange={(e) => chooseFile(e.target.files?.[0])} aria-label="اختيار ملف الوسيط" data-testid="input-scheduled-media" />
            </label>
            {file && <button type="button" onClick={() => setFile(null)} className="text-xs text-muted-foreground underline" data-testid="button-remove-selected-file">إزالة الملف المحدد</button>}
          </div>}
          <div className="sm:col-span-2 space-y-2">
            <div className="text-sm font-semibold">وجهات النشر</div>
            {enabledDestinations.length === 0 ? <p className="rounded-md border border-warn/30 bg-warn/5 p-3 text-sm text-warn" data-testid="text-no-destinations">لا توجد وجهات مفعّلة. فعّل وجهة أولاً من صفحة الوجهات.</p> :
              <div className="grid max-h-44 gap-2 overflow-y-auto sm:grid-cols-2" role="group" aria-label="اختيار وجهات النشر" data-testid="group-destinations">
                {enabledDestinations.map((channel) => {
                  const selected = draft.destinationIds.includes(channel.id);
                  return <button key={channel.id} type="button" aria-pressed={selected} aria-label={`اختيار ${channel.name}`} onClick={() => set('destinationIds', selected ? draft.destinationIds.filter((id) => id !== channel.id) : [...draft.destinationIds, channel.id])} className={`flex items-center justify-between gap-2 rounded-md border px-3 py-2 text-right text-sm ${selected ? 'border-gold bg-gold/10 text-gold' : 'border-border hover:border-gold/50'}`} data-testid={`toggle-scheduled-destination-${channel.id}`}>
                    <span className="min-w-0"><span className="block truncate font-semibold">{channel.name}</span><span dir="ltr" className="block truncate text-xs text-muted-foreground">{channel.username}</span></span>
                    {selected && <Check className="size-4 shrink-0" />}
                  </button>;
                })}
              </div>}
            <p className="text-xs text-muted-foreground">الخادم يتحقق من صحة معرّف الوجهة ومن صلاحية البوت للنشر؛ لا تُحفظ الرسالة عند فشل التحقق.</p>
          </div>
          <Field label="التكرار"><select className="h-9 w-full rounded-md border border-input bg-background px-3 text-sm" value={draft.scheduleType} onChange={(e) => set('scheduleType', e.target.value as Draft['scheduleType'])} data-testid="select-schedule-type"><option value="once">مرة واحدة</option><option value="daily">يومياً</option><option value="weekly">أسبوعياً</option></select></Field>
          {draft.scheduleType === 'weekly' && <div className="sm:col-span-2 space-y-2" data-testid="group-repeat-days">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="text-sm font-semibold">أيام التكرار</div>
              <div className="flex flex-wrap gap-2">
                <Button type="button" size="sm" variant="outline" onClick={() => set('repeatDays', WORKDAYS)} data-testid="button-select-workdays">أيام العمل (الاثنين-الجمعة)</Button>
                <Button type="button" size="sm" variant="outline" onClick={() => set('repeatDays', ALL_DAYS)} data-testid="button-select-all-days">كل الأيام</Button>
              </div>
            </div>
            <div className="flex flex-wrap gap-2" role="group" aria-label="اختيار أيام الأسبوع">
              {DAYS.map(({ label, value }) => {
                const selected = draft.repeatDays.includes(value);
                return <button type="button" key={value} aria-pressed={selected} aria-label={`التكرار يوم ${label}`} onClick={() => set('repeatDays', selected ? draft.repeatDays.filter((day) => day !== value) : [...draft.repeatDays, value].sort((a, b) => a - b))} className={`rounded-md border px-3 py-1.5 text-sm ${selected ? 'border-gold bg-gold/10 text-gold' : 'border-border hover:border-gold/50'}`} data-testid={`toggle-repeat-day-${value}`}>{label}</button>;
              })}
            </div>
          </div>}
          <Field label="المنطقة الزمنية"><Input value={draft.timezone} maxLength={100} onChange={(e) => set('timezone', e.target.value)} dir="ltr" data-testid="input-timezone" /></Field>
          <Field label="تاريخ البدء"><Input type="date" value={draft.startDate} onChange={(e) => set('startDate', e.target.value)} data-testid="input-start-date" /></Field>
          <Field label="الوقت المحلي"><Input type="time" value={draft.localTime} onChange={(e) => set('localTime', e.target.value)} data-testid="input-local-time" /></Field>
          {draft.scheduleType !== 'once' && <Field label="ينتهي في (اختياري)"><Input type="date" min={draft.startDate} value={draft.endsOn ?? ''} onChange={(e) => set('endsOn', e.target.value || null)} data-testid="input-ends-on" /></Field>}
          <p className="sm:col-span-2 rounded-md border border-border bg-muted/40 px-3 py-2 text-xs text-muted-foreground">التاريخ والوقت يفسرهما الخادم وفق المنطقة الزمنية المحددة. راجع سجل التسليم بعد النشر لتتبع المحاولات والنتيجة.</p>
          {(formError || saveError) && <p role="alert" className="sm:col-span-2 rounded-md border border-danger/30 bg-danger/5 p-3 text-sm text-danger" data-testid="text-scheduled-form-error">{formError || saveError}</p>}
        </div>
        <DialogFooter className="gap-2">
          <Button variant="outline" onClick={onClose} data-testid="button-cancel-scheduled">إلغاء</Button>
          <Button onClick={() => void save()} disabled={pending || enabledDestinations.length === 0} data-testid="button-save-scheduled">{pending ? <><LoaderCircle className="animate-spin" /> جارٍ الحفظ</> : editing ? 'حفظ التعديلات' : 'إنشاء الجدولة'}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

export default function ScheduledPage() {
  const qc = useQueryClient();
  const messages = useGetScheduledMessages({ query: { queryKey: getGetScheduledMessagesQueryKey(), refetchInterval: 20000 } });
  const channels = useGetChannels({ query: { queryKey: getGetChannelsQueryKey() } });
  const del = useDeleteScheduledMessage();
  const status = useUpdateScheduledMessageStatus();
  const sendNow = useSendScheduledMessageNow();
  const retry = useRetryScheduledDelivery();
  const [form, setForm] = useState<ScheduledMessage | 'new' | null>(null);
  const [removeTarget, setRemoveTarget] = useState<ScheduledMessage | null>(null);
  const [retryTarget, setRetryTarget] = useState<{ deliveryId: number; scheduleId: number; title: string } | null>(null);
  const [expanded, setExpanded] = useState<number[]>([]);
  const [actionError, setActionError] = useState('');
  const [actionNotice, setActionNotice] = useState('');
  const [busyId, setBusyId] = useState<number | null>(null);
  const rows = useMemo(() => messages.data ?? [], [messages.data]);
  const invalidate = () => qc.invalidateQueries({ queryKey: getGetScheduledMessagesQueryKey() });
  const runStatus = (message: ScheduledMessage) => {
    setActionError(''); setActionNotice('');
    status.mutate({ id: message.id, data: { status: message.status === 'paused' ? 'scheduled' : 'paused' } }, {
      onSuccess: (result) => { setActionNotice(result.message); void invalidate(); }, onError: (e) => setActionError(errorText(e)),
    });
  };
  const runSend = (message: ScheduledMessage) => {
    setActionError(''); setActionNotice(''); setBusyId(message.id);
    sendNow.mutate({ id: message.id }, {
      onSuccess: (result) => { setActionNotice(`${result.message}. ستظهر نتيجة Telegram في سجل التسليم.`); setExpanded((current) => current.includes(message.id) ? current : [...current, message.id]); void invalidate(); },
      onError: (e) => setActionError(errorText(e)), onSettled: () => setBusyId(null),
    });
  };
  const remove = () => {
    if (!removeTarget) return;
    const removedId = removeTarget.id;
    del.mutate({ id: removedId }, { onSuccess: () => { setRemoveTarget(null); void invalidate(); void qc.removeQueries({ queryKey: getGetScheduledMessageMediaQueryKey(removedId) }); }, onError: (e) => { setActionError(errorText(e)); setRemoveTarget(null); } });
  };
  const runRetry = () => {
    if (!retryTarget) return;
    retry.mutate({ deliveryId: retryTarget.deliveryId, data: { confirmPossibleDuplicate: true } }, {
      onSuccess: (result) => { setActionNotice(result.message); setExpanded((current) => current.includes(retryTarget.scheduleId) ? current : [...current, retryTarget.scheduleId]); setRetryTarget(null); void invalidate(); },
      onError: (e) => { setActionError(errorText(e)); setRetryTarget(null); },
    });
  };
  return <>
    <PageHeader title="الرسائل المجدولة" desc="جدولة مباشرة لقنوات تيليجرام، مع حالة كل تسليم ومحاولاته. لا توجد بيانات تجريبية." actions={<Button onClick={() => setForm('new')} data-testid="button-add-scheduled"><Plus /> جدولة رسالة</Button>} />
    <div className="mb-4 grid gap-3 sm:grid-cols-3" data-testid="scheduled-summary">
      <div className="rounded-md border border-card-border bg-card px-4 py-3"><span className="text-xs text-muted-foreground">إجمالي السجلات</span><strong className="mt-1 block text-xl num" data-testid="text-scheduled-count">{rows.length}</strong></div>
      <div className="rounded-md border border-card-border bg-card px-4 py-3"><span className="text-xs text-muted-foreground">قيد الجدولة</span><strong className="mt-1 block text-xl num text-gold" data-testid="text-active-count">{rows.filter((m) => m.status === 'scheduled').length}</strong></div>
      <div className="rounded-md border border-card-border bg-card px-4 py-3"><span className="text-xs text-muted-foreground">تحتاج مراجعة</span><strong className="mt-1 block text-xl num text-danger" data-testid="text-review-count">{rows.filter((m) => m.status === 'failed' || m.deliveries.some((d) => d.status === 'failed' || d.status === 'unknown')).length}</strong></div>
    </div>
     {actionNotice && <div role="status" className="mb-4 rounded-md border border-gold/30 bg-gold/5 px-4 py-3 text-sm text-foreground" data-testid="text-scheduled-action-success">{actionNotice}<button type="button" className="ms-3 underline text-muted-foreground" onClick={() => setActionNotice('')} data-testid="button-dismiss-action-success">إغلاق</button></div>}
     {actionError && <div role="alert" className="mb-4 rounded-md border border-danger/30 bg-danger/5 px-4 py-3 text-sm text-danger" data-testid="text-scheduled-action-error">{actionError}<p className="mt-1 text-xs">تأكد من أن الوجهة موجودة ومفعّلة وأن البوت مشرف بصلاحية نشر الرسائل في القناة أو المجموعة.</p><button type="button" className="mt-1 underline" onClick={() => setActionError('')} data-testid="button-dismiss-action-error">إغلاق التنبيه</button></div>}
    <Panel title="قائمة الرسائل" flush>
      {messages.isLoading || channels.isLoading ? <RowsSkeleton n={4} /> : messages.isError ? <div className="p-4"><ErrorBox error={messages.error} onRetry={() => void messages.refetch()} /></div> : channels.isError ? <div className="p-4"><ErrorBox error={channels.error} onRetry={() => void channels.refetch()} /></div> : rows.length === 0 ? <Empty icon={CalendarClock} title="لا توجد رسائل مجدولة" desc="أنشئ أول رسالة وحدد وجهاتها وموعدها. ستظهر هنا السجلات الحقيقية التي يعيدها الخادم." action={<Button onClick={() => setForm('new')} data-testid="button-create-first-scheduled"><Plus /> إنشاء جدولة</Button>} /> : (
        <ul className="divide-y divide-border">
          {rows.map((message) => {
            const open = expanded.includes(message.id);
            const canPause = message.status === 'scheduled' || message.status === 'paused';
            const canSend = message.status === 'scheduled' || message.status === 'paused' || message.status === 'failed';
            return <li key={message.id} className="p-4" data-testid={`row-scheduled-${message.id}`}>
              <div className="flex flex-wrap items-start gap-3">
                <div className="grid size-10 shrink-0 place-items-center rounded-md border border-gold/30 bg-gold/5 text-gold">{message.contentKind === 'photo' ? <Image className="size-4" /> : message.contentKind === 'video' ? <FileVideo2 className="size-4" /> : message.contentKind === 'link' ? <Link2 className="size-4" /> : <Send className="size-4" />}</div>
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-2"><h2 className="font-bold" data-testid={`text-scheduled-title-${message.id}`}>{message.title}</h2><StatusBadge status={message.status} label={statusText[message.status] ?? message.status} /><span className="rounded-full border border-border px-2 py-0.5 text-xs text-muted-foreground">{contentText[message.contentKind]} · {scheduleText[message.scheduleType]}</span></div>
                  {message.scheduleType === 'weekly' && <p className="mt-1 text-xs text-gold" data-testid={`text-repeat-days-${message.id}`}>الأيام: {repeatDaysText(message.repeatDays)}</p>}
                  <p className="mt-1 line-clamp-2 whitespace-pre-wrap break-words text-sm text-muted-foreground" data-testid={`text-scheduled-content-${message.id}`}>{message.text || message.linkUrl || '—'}</p>
                  <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground">
                     <span data-testid={`text-next-run-${message.id}`}><Clock3 className="me-1 inline size-3" />التالي: {message.nextRunAt ? dateTime(message.nextRunAt, message.timezone) : 'لا يوجد موعد قادم'}</span>
                    <span data-testid={`text-targets-${message.id}`}>الوجهات: {message.targets.map((t) => t.destinationName).join('، ') || 'غير متاحة'}</span>
                    <span data-testid={`text-timezone-${message.id}`}>التوقيت: <bdi dir="ltr">{message.timezone} · {message.localTime}</bdi></span>
                  </div>
                  <MediaPreview message={message} />
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Button variant="ghost" size="icon" aria-label={`عرض سجل التسليم ${message.title}`} onClick={() => setExpanded((current) => open ? current.filter((id) => id !== message.id) : [...current, message.id])} data-testid={`button-history-${message.id}`}><ChevronDown className={`size-4 transition-transform ${open ? 'rotate-180' : ''}`} /></Button>
                  <Button variant="ghost" size="icon" aria-label={`تعديل ${message.title}`} onClick={() => setForm(message)} disabled={!canPause} data-testid={`button-edit-scheduled-${message.id}`}><Pencil className="size-4" /></Button>
                  {canPause && <Button variant="ghost" size="icon" aria-label={message.status === 'paused' ? `استئناف ${message.title}` : `إيقاف مؤقت ${message.title}`} onClick={() => runStatus(message)} disabled={status.isPending} data-testid={`button-toggle-scheduled-${message.id}`}>{message.status === 'paused' ? <Play className="size-4" /> : <X className="size-4" />}</Button>}
                  {canSend && <Button variant="ghost" size="icon" aria-label={`إرسال الآن ${message.title}`} onClick={() => runSend(message)} disabled={busyId === message.id || sendNow.isPending} data-testid={`button-send-now-${message.id}`}>{busyId === message.id ? <LoaderCircle className="size-4 animate-spin" /> : <Send className="size-4" />}</Button>}
                  <Button variant="ghost" size="icon" aria-label={`حذف ${message.title}`} onClick={() => setRemoveTarget(message)} data-testid={`button-delete-scheduled-${message.id}`}><Trash2 className="size-4 text-danger" /></Button>
                </div>
              </div>
              {open && <section className="mt-4 rounded-md border border-border bg-muted/20" aria-label={`سجل التسليم ${message.title}`} data-testid={`history-${message.id}`}>
                <header className="flex items-center justify-between border-b border-border px-3 py-2"><h3 className="text-sm font-bold">سجل التسليم والمحاولات</h3><span className="text-xs text-muted-foreground" data-testid={`text-delivery-count-${message.id}`}>{message.deliveries.length} سجل</span></header>
                {message.attemptHistory.some((attempt) => attempt.deliveryId === null) && <div className="border-b border-border px-3 py-3">
                  <h4 className="mb-2 text-xs font-bold">محاولات محفوظة سابقة</h4>
                  <ol className="space-y-1" data-testid={`legacy-attempt-history-${message.id}`}>
                    {message.attemptHistory.filter((attempt) => attempt.deliveryId === null).map((attempt) => <li key={attempt.id} className="text-xs text-muted-foreground" data-testid={`row-attempt-${attempt.id}`}>
                      <span className="font-semibold text-foreground">{statusText[attempt.status] ?? attempt.status}</span>
                      <span className="mx-2">{dateTime(attempt.createdAt)}</span>
                      <span>{attempt.detail}</span>
                      {attempt.ambiguous && <span className="ms-2 font-semibold text-warn">نتيجة غير مؤكدة؛ راجع القناة قبل الإعادة.</span>}
                    </li>)}
                  </ol>
                </div>}
                {message.deliveries.length === 0 ? <p className="px-3 py-4 text-sm text-muted-foreground" data-testid={`text-no-deliveries-${message.id}`}>لا توجد محاولات تسليم مسجلة بعد.</p> : <ul className="divide-y divide-border">
                  {message.deliveries.map((delivery) => <li key={delivery.id} className="space-y-2 px-3 py-3" data-testid={`row-delivery-${delivery.id}`}>
                     <div className="flex flex-wrap items-center gap-2 text-xs"><StatusBadge status={delivery.status} label={statusText[delivery.status] ?? delivery.status} /><span className="font-semibold">{delivery.destinationName}</span><span className="text-muted-foreground">الموعد: {dateTime(delivery.occurrenceAt, message.timezone)}</span><span className="text-muted-foreground">المحاولات: <bdi className="num">{delivery.attempts}</bdi></span><span className="ms-auto text-muted-foreground">آخر تحديث: {dateTime(delivery.updatedAt)}</span></div>
                    {delivery.telegramMessageId !== null && <p className="text-xs text-muted-foreground" data-testid={`text-telegram-message-${delivery.id}`}>معرّف رسالة تيليجرام: <bdi className="num">{delivery.telegramMessageId}</bdi></p>}
                    {delivery.error && <p role="alert" className="text-xs text-danger" data-testid={`text-delivery-error-${delivery.id}`}>{delivery.error}</p>}
                    {delivery.attemptHistory.length > 0 && <ol className="space-y-1 border-s-2 border-border ps-3" aria-label={`تفاصيل المحاولات ${delivery.destinationName}`} data-testid={`attempt-history-${delivery.id}`}>
                      {delivery.attemptHistory.map((attempt) => <li key={attempt.id} className="text-xs text-muted-foreground" data-testid={`row-attempt-${attempt.id}`}>
                        <span className="font-semibold text-foreground">{statusText[attempt.status] ?? attempt.status}</span>
                        <span className="mx-2">{dateTime(attempt.createdAt, message.timezone)}</span>
                        <span>{attempt.detail}</span>
                        {attempt.ambiguous && <span className="ms-2 font-semibold text-warn">نتيجة غير مؤكدة؛ راجع القناة قبل الإعادة.</span>}
                      </li>)}
                    </ol>}
                    {(delivery.status === 'failed' || delivery.status === 'unknown') && <Button size="sm" variant="outline" onClick={() => setRetryTarget({ deliveryId: delivery.id, scheduleId: message.id, title: message.title })} disabled={retry.isPending} data-testid={`button-retry-delivery-${delivery.id}`}><RotateCw className="size-3.5" /> إعادة المحاولة</Button>}
                  </li>)}
                </ul>}
              </section>}
            </li>;
          })}
        </ul>
      )}
    </Panel>
    {form && channels.data && <MessageForm key={form === 'new' ? 'new' : form.id} editing={form === 'new' ? null : form} channels={channels.data} onClose={() => setForm(null)} onSaved={() => { setForm(null); void invalidate(); }} />}
    <AlertDialog open={!!removeTarget} onOpenChange={(open) => !open && setRemoveTarget(null)}>
      <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>حذف «{removeTarget?.title}»؟</AlertDialogTitle><AlertDialogDescription>سيُحذف السجل من واجهة الجدولة عبر الحذف المنطقي في الخادم. تبقى هذه العملية خاضعة لسجل النظام.</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter className="gap-2"><AlertDialogCancel data-testid="button-cancel-delete-scheduled">إلغاء</AlertDialogCancel><AlertDialogAction onClick={remove} disabled={del.isPending} data-testid="button-confirm-delete-scheduled">{del.isPending ? 'جارٍ الحذف...' : 'حذف'}</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
    </AlertDialog>
    <AlertDialog open={!!retryTarget} onOpenChange={(open) => !open && setRetryTarget(null)}>
      <AlertDialogContent><AlertDialogHeader><AlertDialogTitle>إعادة محاولة التسليم؟</AlertDialogTitle><AlertDialogDescription>قد تكون تيليجرام قد استلم الرسالة رغم عدم تأكيد النتيجة. أعد المحاولة فقط بعد مراجعة القناة لتجنب التكرار. الرسالة: «{retryTarget?.title}».</AlertDialogDescription></AlertDialogHeader><AlertDialogFooter className="gap-2"><AlertDialogCancel data-testid="button-cancel-retry-delivery">إلغاء</AlertDialogCancel><AlertDialogAction onClick={runRetry} disabled={retry.isPending} data-testid="button-confirm-retry-delivery">{retry.isPending ? 'جارٍ الإرسال...' : 'أؤكد احتمال التكرار'}</AlertDialogAction></AlertDialogFooter></AlertDialogContent>
    </AlertDialog>
  </>;
}
