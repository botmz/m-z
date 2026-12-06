import { useEffect, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { ScrollText, Search, Trash2 } from 'lucide-react';
import {
  getGetDashboardQueryKey, getGetLogsQueryKey, useClearLogs, useGetLogs, type GetLogsParams,
} from '@workspace/api-client-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Empty, ErrorBox, PageHeader, Panel, RowsSkeleton, Sel, StatusBadge } from '@/components/mz-ui';
import {
  AlertDialog, AlertDialogAction, AlertDialogCancel, AlertDialogContent, AlertDialogDescription,
  AlertDialogFooter, AlertDialogHeader, AlertDialogTitle,
} from '@/components/ui/alert-dialog';
import { reportError, reportResult } from '@/lib/mz';
import { useFmt } from '@/lib/use-fmt';

const LEVELS: [string, string][] = [['', 'كل المستويات'], ['info', 'معلومة'], ['warn', 'تحذير'], ['error', 'خطأ']];

export default function LogsPage() {
  const qc = useQueryClient();
  const fmt = useFmt();
  const [search, setSearch] = useState('');
  const [deb, setDeb] = useState('');
  const [level, setLevel] = useState('');
  const [clearDialogOpen, setClearDialogOpen] = useState(false);
  useEffect(() => { const t = setTimeout(() => setDeb(search.trim()), 350); return () => clearTimeout(t); }, [search]);
  const params: GetLogsParams = {};
  if (deb) params.search = deb;
  if (level) params.level = level;
  const q = useGetLogs(params, { query: { queryKey: getGetLogsQueryKey(params), refetchInterval: 15000 } });
  const clear = useClearLogs();
  const filtered = !!(deb || level);
  const clearLogs = () => {
    if (clear.isPending) return;
    clear.mutate(undefined, {
      onSuccess: (result) => {
        if (reportResult(result)) {
          setClearDialogOpen(false);
          qc.invalidateQueries({ queryKey: ['/api/mz/logs'] });
          qc.invalidateQueries({ queryKey: getGetDashboardQueryKey() });
        }
      },
      onError: (error) => reportError(error, 'تعذر تفريغ السجل'),
    });
  };

  return (
    <>
      <PageHeader
        title="السجلات"
        desc="آخر 200 حدث مطابق كما سجله الخادم. التفريغ يحذف أحداث السجل المخزنة فقط، ولا يحذف الرسائل أو الصور أو الإعدادات."
        actions={
          <Button variant="destructive" onClick={() => setClearDialogOpen(true)} disabled={clear.isPending} data-testid="button-clear-logs">
            <Trash2 /> تفريغ السجل
          </Button>
        }
      />
      <div className="mb-4 grid gap-2 md:grid-cols-[1fr_14rem]">
        <div className="relative">
          <Search className="pointer-events-none absolute start-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="ابحث في السجلات" className="ps-9" aria-label="بحث" data-testid="input-search" />
        </div>
        <Sel value={level} onChange={(e) => setLevel(e.target.value)} options={LEVELS} aria-label="المستوى" data-testid="select-level" />
      </div>
      <Panel flush>
        {q.isLoading ? <RowsSkeleton n={6} /> : q.isError ? (
          <div className="p-4"><ErrorBox error={q.error} onRetry={() => q.refetch()} /></div>
        ) : (q.data ?? []).length === 0 ? (
          <Empty icon={ScrollText} title={filtered ? 'لا نتائج مطابقة' : 'لا توجد سجلات'} desc={filtered ? 'غيّر البحث أو المستوى.' : 'لم يسجل النظام أي حدث بعد.'} />
        ) : (
          <ul className="divide-y divide-border">
            {q.data!.map((l) => (
              <li key={l.id} className="flex flex-wrap items-start gap-3 px-4 py-3" data-testid={`row-log-${l.id}`}>
                <StatusBadge status={l.level} />
                <div className="min-w-0 flex-1 basis-60">
                  <p className="break-words text-sm">{l.message}</p>
                  <div className="text-[11px] text-muted-foreground">{l.category}</div>
                </div>
                <span className="text-xs text-muted-foreground">{fmt(l.createdAt)}</span>
              </li>
            ))}
          </ul>
        )}
      </Panel>
      <AlertDialog open={clearDialogOpen} onOpenChange={(open) => !clear.isPending && setClearDialogOpen(open)}>
        <AlertDialogContent dir="rtl">
          <AlertDialogHeader>
            <AlertDialogTitle>تفريغ سجل الأحداث؟</AlertDialogTitle>
            <AlertDialogDescription>
              سيُحذف سجل الأحداث المحفوظ في قاعدة البيانات. لن تُحذف الرسائل أو الصور أو إعدادات القنوات، وسيبقى حدث واحد لتوثيق التفريغ. لا يمكن التراجع عن حذف السجلات القديمة.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter className="gap-2">
            <AlertDialogCancel disabled={clear.isPending}>إلغاء</AlertDialogCancel>
            <AlertDialogAction
              onClick={(event) => { event.preventDefault(); clearLogs(); }}
              disabled={clear.isPending}
              data-testid="button-confirm-clear-logs"
            >
              {clear.isPending ? 'جارٍ التفريغ...' : 'نعم، فرّغ السجل'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </>
  );
}
