import { describe, expect, it, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import App from '../App';
import { AuthProvider } from '../auth/AuthProvider';
import { UiProvider } from '../state/ui';

type Reply = { status?: number; body: unknown } | undefined;
type Handler = (url: URL, init?: RequestInit) => Reply;
let handlers: Handler[] = [];
const reqs: { method: string; path: string; body?: any; url?: string }[] = []; // eslint-disable-line @typescript-eslint/no-explicit-any
const mockFetch = () =>
  vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = new URL(String(input), 'http://localhost');
    reqs.push({ method: init?.method ?? 'GET', path: url.pathname, url: url.pathname + url.search, ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    for (const h of handlers) {
      const r = h(url, init);
      if (r) return new Response(JSON.stringify(r.body), { status: r.status ?? 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response(JSON.stringify({ items: [], total: 0 }), { status: 200 });
  });
const mk = (perms: Record<string, string[]>): unknown => ({ user: { id: 'u1', email: 'o@ams.vn', name: 'Vận hành', role: 'super_admin' }, permissions: { overview: ['view'], ...perms } });
const me = (m: unknown): Handler => (u) => (u.pathname === '/api/auth/me' ? { body: m } : undefined);
const mount = (path: string) => {
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(<QueryClientProvider client={qc}><UiProvider><MemoryRouter initialEntries={[path]}><AuthProvider><App /></AuthProvider></MemoryRouter></UiProvider></QueryClientProvider>);
};
// jsdom chua co HTMLDialogElement.close/showModal
const dlg = HTMLDialogElement.prototype as unknown as { close?: () => void; showModal?: () => void };
dlg.close ??= function (this: HTMLElement) { this.removeAttribute('open'); };
dlg.showModal ??= function (this: HTMLElement) { this.setAttribute('open', ''); };
beforeEach(() => { handlers = []; reqs.length = 0; localStorage.clear(); });
afterEach(() => vi.unstubAllGlobals());


const fetchedUrls = (): string[] => reqs.map((r) => r.url ?? r.path);
const R1 = 'a'.repeat(43);
const R2 = 'b'.repeat(43);
const room = (o: Record<string, unknown> = {}) => ({ room_id: R1, short_id: 'aaaaaaaa', name: 'Sảnh Vincom', tv_online: true, last_seen_at: '2026-11-30T03:00:00.000Z', plan_active: true, plan_until: '2026-12-31T16:59:59.000Z', plan_status: 'active', revoked: false, reset_gen: 0, created_at: '2026-11-01T03:00:00.000Z', ...o });
const rooms = [room(), room({ room_id: R2, short_id: 'bbbbbbbb', name: '', tv_online: false, plan_active: false, plan_until: null, plan_status: 'off', last_seen_at: null })];
const roomsH: Handler = (u, init) => (u.pathname === '/api/admin/v1/control/rooms' && (init?.method ?? 'GET') === 'GET' ? { body: { items: rooms, total: 2, summary: { online: 1, plan_active: 1, revoked: 0 } } } : undefined);
const auditH: Handler = (u) => (u.pathname === '/api/admin/v1/control/audit' ? { body: { items: [
  { id: 'e1', at: '2026-11-30T03:00:00.000Z', actor: 'Vận hành', action: 'control.plan_set', room_id: R1, short_id: 'aaaaaaaa', diff: { to: { plan_active: true, plan_until: '2026-12-31T16:59:59.000Z' } } },
  { id: 'e2', at: '2026-11-29T03:00:00.000Z', actor: 'Hệ thống', action: 'control.room_created', room_id: R1, short_id: 'aaaaaaaa', diff: { room: 'aaaaaaaa' } },
], total: 2 } } : undefined);
const all = { devices: ['view', 'write'] };

describe('Điều khiển', () => {
  it('menu "Điều khiển" là liên kết riêng, trang liệt kê phòng với trạng thái TV và gói', async () => {
    handlers.push(me(mk(all)), roomsH);
    vi.stubGlobal('fetch', mockFetch());
    mount('/control');
    expect(await screen.findByRole('heading', { name: 'Điều khiển' })).toBeInTheDocument();
    expect(screen.getAllByRole('link', { name: 'Điều khiển' })[0]).toHaveAttribute('aria-current', 'page');
    const rows = await screen.findAllByRole('row');
    const a = rows.find((r) => within(r).queryByText('Sảnh Vincom'))!;
    expect(within(a).getByText('Trực tuyến')).toBeInTheDocument();
    expect(within(a).getByText(/Đang bật đến/)).toBeInTheDocument();
    const b = rows.find((r) => within(r).queryByText('TV chưa đặt tên (bbbbbbbb)'))!;
    expect(within(b).getByText('Ngoại tuyến')).toBeInTheDocument();
    expect(within(b).getByText('Chưa bật')).toBeInTheDocument();
    expect(screen.queryByText(R1)).toBeNull(); // mã đầy đủ không hiển thị
  });

  it('bật gói: gửi plan_active + hạn (ISO) tới PATCH', async () => {
    handlers.push(me(mk(all)), roomsH, (u, init) => (u.pathname === `/api/admin/v1/control/rooms/${R2}` && init?.method === 'PATCH' ? { body: room({ room_id: R2 }) } : undefined));
    vi.stubGlobal('fetch', mockFetch());
    mount('/control');
    await userEvent.click(await screen.findByRole('button', { name: 'Gói của TV chưa đặt tên (bbbbbbbb)' }));
    const dlgEl = await screen.findByRole('dialog', { hidden: true, name: 'Gói điều khiển từ xa' });
    await userEvent.click(within(dlgEl).getByRole('button', { name: '+30 ngày' }));
    expect(within(dlgEl).getByRole('checkbox')).toBeChecked();
    await userEvent.click(within(dlgEl).getByRole('button', { name: 'Lưu' }));
    await waitFor(() => expect(reqs.some((r) => r.method === 'PATCH')).toBe(true));
    const p = reqs.find((r) => r.method === 'PATCH')!;
    expect(p.body.plan_active).toBe(true);
    expect(p.body.plan_until).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('thu hồi và đặt lại có hộp thoại xác nhận rồi gọi đúng API', async () => {
    handlers.push(me(mk(all)), roomsH, (_u, init) => (init?.method === 'POST' ? { body: room() } : undefined));
    vi.stubGlobal('fetch', mockFetch());
    mount('/control');
    await userEvent.click(await screen.findByRole('button', { name: 'Thu hồi Sảnh Vincom' }));
    const d1 = await screen.findByRole('dialog', { hidden: true, name: 'Thu hồi phòng' });
    expect(within(d1).getByText(/chặn cả TV lẫn điện thoại/)).toBeInTheDocument();
    await userEvent.click(within(d1).getByRole('button', { name: 'Thu hồi' }));
    await waitFor(() => expect(reqs.some((r) => r.path === `/api/admin/v1/control/rooms/${R1}/revoke`)).toBe(true));
    expect(reqs.find((r) => r.path.endsWith('/revoke'))!.body).toEqual({ revoked: true });
    await userEvent.click(await screen.findByRole('button', { name: 'Đặt lại Sảnh Vincom' }));
    const d2 = await screen.findByRole('dialog', { hidden: true, name: 'Đặt lại phòng' });
    await userEvent.click(within(d2).getByRole('button', { name: 'Đặt lại' }));
    await waitFor(() => expect(reqs.some((r) => r.path === `/api/admin/v1/control/rooms/${R1}/reset`)).toBe(true));
  });

  it('nhật ký của phòng: gọi audit?room_id và hiển thị sự kiện tiếng Việt, không có nội dung lệnh', async () => {
    handlers.push(me(mk(all)), roomsH, auditH);
    vi.stubGlobal('fetch', mockFetch());
    mount('/control');
    await userEvent.click(await screen.findByRole('button', { name: 'Nhật ký của Sảnh Vincom' }));
    expect(await screen.findByText('Cập nhật gói')).toBeInTheDocument();
    expect(screen.getByText('TV ghép phòng lần đầu')).toBeInTheDocument();
    expect(screen.getByText('Hệ thống')).toBeInTheDocument();
    expect(fetchedUrls().some((u) => u.includes('/control/audit') && u.includes(`room_id=${R1}`))).toBe(true);
  });

  it('chỉ có quyền xem: không thấy nút ghi; không có quyền devices: không vào được', async () => {
    handlers.push(me(mk({ devices: ['view'] })), roomsH);
    vi.stubGlobal('fetch', mockFetch());
    mount('/control');
    await screen.findByText('Sảnh Vincom');
    expect(screen.queryByRole('button', { name: /Đặt lại/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Thu hồi/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Nhật ký của Sảnh Vincom' })).toBeInTheDocument();
  });
  it('thiếu quyền devices: báo không có quyền truy cập', async () => {
    handlers.push(me(mk({ media: ['view'] })), roomsH);
    vi.stubGlobal('fetch', mockFetch());
    mount('/control');
    expect(await screen.findByText('Không có quyền truy cập')).toBeInTheDocument();
  });
});
