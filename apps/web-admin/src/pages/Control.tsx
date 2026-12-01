// Điều khiển: quản lý các phòng điều khiển TV từ điện thoại (app Mindo) qua Internet. Dữ liệu từ /admin/v1/control (bảng control_rooms).
// Quản trị viên chỉ thấy trạng thái phòng (tên, TV trực tuyến, lần cuối, gói); KHÔNG có nội dung lệnh vì relay không đọc được (mã hóa đầu-cuối).
// Quyền: module "devices" (xem = xem; ghi = đổi tên, bật/tắt gói, thu hồi, đặt lại). Trạng thái tab và phòng đang lọc nhật ký nằm trên URL.
import { useEffect, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import { z } from 'zod';
import { api, errMsg } from '../api/client';
import { useAct } from '../api/hooks';
import { useAuth } from '../auth/AuthProvider';
import { OpsDialog } from '../components/OpsDialog';
import { Btn, EmptyBlock, ErrorBlock, Field, Kpi, LoadingBlock, Note, PageHead, Tabs, Tag } from '../components/ui';
import { fmtDate, fmtDateTime, num } from '../lib/format';

const roomSchema = z.object({
  room_id: z.string(),
  short_id: z.string(),
  name: z.string(),
  tv_online: z.boolean(),
  last_seen_at: z.string().nullable(),
  plan_active: z.boolean(),
  plan_until: z.string().nullable(),
  plan_status: z.enum(['off', 'active', 'expired']),
  revoked: z.boolean(),
  reset_gen: z.number(),
  created_at: z.string(),
});
type Room = z.infer<typeof roomSchema>;
const roomsSchema = z.object({
  items: z.array(roomSchema),
  total: z.number(),
  summary: z.object({ online: z.number(), plan_active: z.number(), revoked: z.number() }),
});
const auditSchema = z.object({
  items: z.array(z.object({ id: z.string(), at: z.string(), actor: z.string(), action: z.string(), room_id: z.string().nullable(), short_id: z.string().nullable(), diff: z.unknown().nullable() })),
  total: z.number(),
});

const ACTION_LABEL: Record<string, string> = {
  'control.room_created': 'TV ghép phòng lần đầu',
  'control.room_rename': 'Đổi tên phòng',
  'control.plan_set': 'Cập nhật gói',
  'control.revoke': 'Thu hồi phòng',
  'control.unrevoke': 'Bỏ thu hồi',
  'control.reset': 'Yêu cầu đặt lại',
  'control.reset_applied': 'Đặt lại đã áp dụng',
  'control.lockout': 'Khóa tạm thời do xác thực sai nhiều lần',
};
const label = (r: Room) => r.name || `TV chưa đặt tên (${r.short_id})`;
function statusTag(r: Room) {
  if (r.revoked) return <Tag tone="bad">Đã thu hồi</Tag>;
  return r.tv_online ? <Tag tone="ok">Trực tuyến</Tag> : <Tag tone="mut">Ngoại tuyến</Tag>;
}
function CodeCell({ r }: { r: Room }) {
  const [done, setDone] = useState(false);
  const copy = async () => { try { await navigator.clipboard.writeText(r.room_id); setDone(true); setTimeout(() => setDone(false), 1500); } catch { /* clipboard unavailable */ } };
  return (
    <div style={{ display: 'flex', gap: 6, alignItems: 'center', flexWrap: 'wrap' }}>
      <span className="mono" style={{ color: 'var(--mut)' }} title={`Mã phòng đầy đủ: ${r.room_id}`}>Mã: {r.short_id}…</span>
      <button type="button" className="btn sm" onClick={() => void copy()} aria-label={`Sao chép mã đầy đủ của ${label(r)}`}>{done ? 'Đã chép' : 'Sao chép mã'}</button>
    </div>
  );
}
type Tab = 'rooms' | 'audit';
type Dlg = { kind: 'plan' | 'rename' | 'revoke' | 'reset'; room: Room } | null;

function auditSummary(action: string, diff: unknown): string {
  const d = (diff ?? {}) as { from?: Record<string, unknown>; to?: Record<string, unknown>; revoked?: boolean; minutes?: number; reset_gen?: number };
  if (action === 'control.plan_set' && d.to) return `Gói: ${d.to['plan_active'] ? 'bật' : 'tắt'}${d.to['plan_until'] ? `, hết hạn ${fmtDate(String(d.to['plan_until']))}` : d.to['plan_active'] ? ', không giới hạn' : ''}`;
  if (action === 'control.room_rename' && d.to) return `Tên mới: ${String(d.to['name'] || '(để trống)')}`;
  if (action === 'control.lockout') return `Khóa ${d.minutes ?? 5} phút`;
  if (action === 'control.reset') return `Đời đặt lại thứ ${d.reset_gen ?? '?'}`;
  return '';
}

function RoomDialog({ dlg, onClose }: { dlg: Dlg; onClose: () => void }) {
  const act = useAct();
  const [name, setName] = useState('');
  const [active, setActive] = useState(false);
  const [until, setUntil] = useState('');
  const [err, setErr] = useState('');
  useEffect(() => {
    if (!dlg) return;
    setErr('');
    setName(dlg.room.name);
    setActive(dlg.room.plan_active);
    setUntil(dlg.room.plan_until ? dlg.room.plan_until.slice(0, 10) : '');
  }, [dlg]);
  const preset = (days: number) => { const d = new Date(Date.now() + days * 86_400_000); setUntil(`${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`); setActive(true); };
  const submit = async () => {
    if (!dlg) return;
    setErr('');
    const base = `/admin/v1/control/rooms/${dlg.room.room_id}`;
    try {
      if (dlg.kind === 'rename') await api.patch(base, { body: { name: name.trim() } });
      else if (dlg.kind === 'plan') await api.patch(base, { body: { plan_active: active, plan_until: active && until ? new Date(`${until}T23:59:59`).toISOString() : null } });
      else if (dlg.kind === 'revoke') await api.post(`${base}/revoke`, { body: { revoked: !dlg.room.revoked } });
      else await api.post(`${base}/reset`, { body: {} });
      await act(async () => undefined, dlg.kind === 'rename' ? 'Đã lưu tên phòng.' : dlg.kind === 'plan' ? 'Đã cập nhật gói.' : dlg.kind === 'revoke' ? (dlg.room.revoked ? 'Đã bỏ thu hồi phòng.' : 'Đã thu hồi phòng. TV và điện thoại sẽ bị ngắt trong vòng 1 phút.') : 'Đã yêu cầu đặt lại. TV sẽ phải ghép lại trong vòng 1 phút.');
      onClose();
    } catch (e) { setErr(errMsg(e)); }
  };
  const title = !dlg ? '' : dlg.kind === 'rename' ? 'Đổi tên phòng' : dlg.kind === 'plan' ? 'Gói điều khiển từ xa' : dlg.kind === 'revoke' ? (dlg.room.revoked ? 'Bỏ thu hồi phòng' : 'Thu hồi phòng') : 'Đặt lại phòng';
  return (
    <OpsDialog open={!!dlg} onClose={onClose} label={title} width="min(480px,96vw)">
      <form onSubmit={(e) => { e.preventDefault(); void submit(); }}>
        <h2 style={{ margin: '0 0 8px', fontSize: 18 }}>{title}{dlg ? `: ${label(dlg.room)}` : ''}</h2>
        {dlg?.kind === 'rename' ? <Field label="Tên phòng (ví dụ: Sảnh Vincom Bà Triệu)"><input value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} /></Field> : null}
        {dlg?.kind === 'plan' ? (
          <>
            <label style={{ display: 'flex', gap: 8, alignItems: 'center', margin: '4px 0 10px' }}>
              <input type="checkbox" checked={active} onChange={(e) => setActive(e.target.checked)} /> Bật gói (cho phép điện thoại điều khiển qua Internet)
            </label>
            <Field label="Hết hạn (để trống = không giới hạn thời gian)"><input type="date" value={until} disabled={!active} onChange={(e) => setUntil(e.target.value)} /></Field>
            <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
              {[30, 90, 365].map((d) => <button key={d} type="button" className="btn sm" onClick={() => preset(d)}>+{d} ngày</button>)}
            </div>
          </>
        ) : null}
        {dlg?.kind === 'revoke' ? (dlg.room.revoked
          ? <Note>Phòng sẽ được dùng lại. TV tự kết nối lại ở lần thử kế tiếp.</Note>
          : <Note warn>Thu hồi chặn cả TV lẫn điện thoại của phòng này. Phiên đang nối bị ngắt trong vòng 1 phút. Có thể bỏ thu hồi bất cứ lúc nào.</Note>) : null}
        {dlg?.kind === 'reset' ? <Note warn>Đặt lại xóa khóa TV đã nhớ và danh sách điện thoại đã ghép. TV phải ghép lại và mọi điện thoại phải ghép lại với TV. Dùng khi TV bị đổi hoặc nghi lộ mã phòng.</Note> : null}
        {err ? <p role="alert" style={{ color: 'var(--bad)', margin: '8px 0 0' }}>{err}</p> : null}
        <div className="da" style={{ marginTop: 14 }}>
          <button type="button" className="btn" onClick={onClose}>Hủy</button>
          <button type="submit" className={`btn ${dlg?.kind === 'revoke' && !dlg.room.revoked ? 'd' : dlg?.kind === 'reset' ? 'd' : 'p'}`}>{dlg?.kind === 'reset' ? 'Đặt lại' : dlg?.kind === 'revoke' ? (dlg.room.revoked ? 'Bỏ thu hồi' : 'Thu hồi') : 'Lưu'}</button>
        </div>
      </form>
    </OpsDialog>
  );
}

function planTag(r: Room) {
  if (r.plan_status === 'active') return <Tag tone="ok">{r.plan_until ? `Đang bật đến ${fmtDate(r.plan_until)}` : 'Đang bật'}</Tag>;
  if (r.plan_status === 'expired') return <Tag tone="warn">Hết hạn {fmtDate(r.plan_until)}</Tag>;
  return <Tag tone="mut">Chưa bật</Tag>;
}

export default function Control() {
  const { can } = useAuth();
  const canWrite = can('devices', 'write');
  const [sp, setSp] = useSearchParams();
  const tab: Tab = sp.get('tab') === 'audit' ? 'audit' : 'rooms';
  const roomFilter = sp.get('room') ?? '';
  const status = sp.get('status') ?? 'all';
  const q = sp.get('q') ?? '';
  const [dlg, setDlg] = useState<Dlg>(null);
  const setParam = (k: string, v: string | null) => { const n = new URLSearchParams(sp); if (!v || v === 'all') n.delete(k); else n.set(k, v); setSp(n, { replace: true }); };

  const rooms = useQuery({
    queryKey: ['/admin/v1/control', 'rooms', status, q],
    queryFn: () => api.get('/admin/v1/control/rooms', { query: { ...(status !== 'all' ? { status } : {}), ...(q ? { q } : {}) }, schema: roomsSchema }),
    refetchInterval: 30_000,
  });
  const audit = useQuery({
    enabled: tab === 'audit',
    queryKey: ['/admin/v1/control', 'audit', roomFilter],
    queryFn: () => api.get('/admin/v1/control/audit', { query: roomFilter ? { room_id: roomFilter } : {}, schema: auditSchema }),
  });
  const items = rooms.data?.items ?? [];
  const filtered = items.find((r) => r.room_id === roomFilter);

  return (
    <>
      <PageHead title="Điều khiển" sub="Các TV đã ghép để điều khiển từ điện thoại qua Internet (app Mindo). Gói trả phí được bật theo từng phòng." />
      <div className="kpis" style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(180px, 1fr))', gap: 12, marginBottom: 12 }}>
        <Kpi label="Phòng" icon="tv" value={num(rooms.data?.total ?? 0)} foot="Theo bộ lọc hiện tại" />
        <Kpi label="TV trực tuyến" icon="link" value={num(rooms.data?.summary.online ?? 0)} foot="Có nhịp kết nối trong 2 phút" />
        <Kpi label="Gói đang bật" icon="coin" value={num(rooms.data?.summary.plan_active ?? 0)} foot="Điện thoại được điều khiển" />
        <Kpi label="Đã thu hồi" icon="users" value={num(rooms.data?.summary.revoked ?? 0)} foot="Bị chặn cả TV và điện thoại" />
      </div>
      <Note>Nội dung lệnh điều khiển được mã hóa đầu-cuối giữa điện thoại và TV: hệ thống và quản trị viên không xem được, nhật ký chỉ ghi thao tác quản trị và sự kiện hệ thống.</Note>
      <div style={{ margin: '12px 0' }}>
        <Tabs<Tab> label="Điều khiển" value={tab} items={[{ id: 'rooms', label: 'Phòng điều khiển' }, { id: 'audit', label: 'Nhật ký' }]} onChange={(v) => setParam('tab', v === 'rooms' ? null : v)} />
      </div>

      {tab === 'rooms' ? (
        <div className="card" style={{ overflow: 'hidden' }}>
          <div className="cp" style={{ display: 'flex', gap: 10, flexWrap: 'wrap', alignItems: 'center' }}>
            <input type="search" aria-label="Tìm phòng" placeholder="Tìm theo tên hoặc mã phòng..." defaultValue={q} onChange={(e) => setParam('q', e.target.value.trim())} style={{ minWidth: 240 }} />
            <select aria-label="Lọc trạng thái TV" value={status} onChange={(e) => setParam('status', e.target.value)}>
              <option value="all">Tất cả TV</option>
              <option value="online">Trực tuyến</option>
              <option value="offline">Ngoại tuyến</option>
            </select>
          </div>
          {rooms.isLoading ? <LoadingBlock /> : rooms.error ? <ErrorBlock error={rooms.error} onRetry={() => void rooms.refetch()} /> : !items.length ? (
            <EmptyBlock>Chưa có phòng nào. Phòng được tạo tự động khi một TV bật “Điều khiển qua Internet” và kết nối lần đầu.</EmptyBlock>
          ) : (
            <div className="tw">
              <table className="tbl">
                <thead><tr><th>Thiết bị (TV)</th><th>Trạng thái</th><th>Lần cuối</th><th>Gói</th><th>Thao tác</th></tr></thead>
                <tbody>
                  {items.map((r) => (
                    <tr key={r.room_id}>
                      <td>
                        <b style={{ fontSize: 15 }}>{label(r)}</b>
                        <CodeCell r={r} />
                        <div style={{ color: 'var(--mut)', fontSize: 12 }}>Ghép từ {fmtDate(r.created_at)}</div>
                      </td>
                      <td>{statusTag(r)}</td>
                      <td>{r.last_seen_at ? fmtDateTime(r.last_seen_at) : 'Chưa có nhịp kết nối'}</td>
                      <td>{planTag(r)}</td>
                      <td>
                        <div style={{ display: 'flex', gap: 6, flexWrap: 'wrap' }}>
                          {canWrite ? (
                            <>
                              <Btn onClick={() => setDlg({ kind: 'plan', room: r })} aria-label={`Gói của ${label(r)}`}>Gói</Btn>
                              <Btn onClick={() => setDlg({ kind: 'rename', room: r })} aria-label={`Đổi tên ${label(r)}`}>Đổi tên</Btn>
                              <Btn onClick={() => setDlg({ kind: 'revoke', room: r })} aria-label={`${r.revoked ? 'Bỏ thu hồi' : 'Thu hồi'} ${label(r)}`}>{r.revoked ? 'Bỏ thu hồi' : 'Thu hồi'}</Btn>
                              <Btn tone="d" onClick={() => setDlg({ kind: 'reset', room: r })} aria-label={`Đặt lại ${label(r)}`}>Đặt lại</Btn>
                            </>
                          ) : null}
                          <Btn onClick={() => { const n = new URLSearchParams(sp); n.set('tab', 'audit'); n.set('room', r.room_id); setSp(n, { replace: true }); }} aria-label={`Nhật ký của ${label(r)}`}>Nhật ký</Btn>
                        </div>
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      ) : (
        <div className="card" style={{ overflow: 'hidden' }}>
          <div className="cp" style={{ display: 'flex', gap: 10, alignItems: 'center', flexWrap: 'wrap' }}>
            <span>{filtered ? `Phòng: ${label(filtered)}` : roomFilter ? `Phòng ${roomFilter.slice(0, 8)}…` : 'Tất cả phòng'}</span>
            {roomFilter ? <Btn onClick={() => setParam('room', null)}>Xem tất cả phòng</Btn> : null}
          </div>
          {audit.isLoading ? <LoadingBlock /> : audit.error ? <ErrorBlock error={audit.error} onRetry={() => void audit.refetch()} /> : !(audit.data?.items.length) ? <EmptyBlock>Chưa có sự kiện nào.</EmptyBlock> : (
            <div className="tw">
              <table className="tbl">
                <thead><tr><th>Thời điểm</th><th>Người thực hiện</th><th>Sự kiện</th><th>Phòng</th><th>Chi tiết</th></tr></thead>
                <tbody>
                  {audit.data.items.map((a) => (
                    <tr key={a.id}>
                      <td>{fmtDateTime(a.at)}</td>
                      <td>{a.actor}</td>
                      <td>{ACTION_LABEL[a.action] ?? a.action}</td>
                      <td className="mono">{a.short_id ? `${items.find((r) => r.room_id === a.room_id)?.name || ''} ${a.short_id}…`.trim() : '—'}</td>
                      <td>{auditSummary(a.action, a.diff)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}
      <RoomDialog dlg={dlg} onClose={() => setDlg(null)} />
    </>
  );
}
