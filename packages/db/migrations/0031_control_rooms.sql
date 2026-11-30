-- 0031: "Dieu khien" (relay dieu khien TV tu dien thoai qua Internet, app Mindo). Xem docs/CONTROL-RELAY.md.
--  * Moi phong = mot TV da ghep (room_id = 32 byte ngau nhien base64url do TV tu sinh; chi la dia chi phong, KHONG du de xac thuc: can chu ky ECDSA cua TV/dien thoai).
--  * plan_active/plan_until: goi tra phi. Chi dien thoai bi chan khi khong co goi (PLAN_REQUIRED); TV luon ket noi duoc de bao online.
--  * revoked: 1 = chan ca TV lan dien thoai. reset_gen: admin tang len de ep TV ghep lai (DO thay doi o nhip ping 30 giay, xoa khoa TV da nho).
--  * tv_online/last_seen_at: DO ghi (han che tan suat) de trang Dieu khien hien trang thai. KHONG luu noi dung khung dieu khien.
--  * Nhat ky: dung audit_log chung (action 'control.*', object_type 'control_room', object_id = room_id).
CREATE TABLE IF NOT EXISTS control_rooms (
  room_id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL DEFAULT '',
  plan_active INTEGER NOT NULL DEFAULT 0,
  plan_until TEXT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT,
  revoked INTEGER NOT NULL DEFAULT 0,
  reset_gen INTEGER NOT NULL DEFAULT 0,
  tv_online INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_control_rooms_seen ON control_rooms(last_seen_at);
