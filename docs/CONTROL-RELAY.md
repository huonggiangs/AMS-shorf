# Điều khiển TV từ xa (relay mù tích hợp trong AMS)

Cho phép app điện thoại Mindo điều khiển TV (app Mindo TV, đã cài trên màn hình) qua Internet khi không cùng mạng LAN. Relay **không đọc được nội dung**: giao thức LAN của Mindo (mã hóa đầu-cuối) đi nguyên xi qua relay. Đặc tả khung/mật mã: repo `chanvideotv`, `docs/PROTOCOL.md` và `docs/CLOUD-TRANSPORT.md`.

Relay nằm **trong Worker `ams-edge-gateway`** (không còn Worker riêng, không KV riêng, không `wrangler` tay). Triển khai bằng đúng quy trình AMS (`docs/DEPLOY-CLOUDFLARE.md`, workflow "Deploy Cloudflare").

## Thành phần

| Phần | Vị trí |
|---|---|
| Durable Object `ControlRoom` (mỗi phòng một DO, WebSocket Hibernation) | `services/edge-gateway/src/control/room.ts` |
| Logic phòng (xác thực ECDSA, chống phát lại, giới hạn, khóa dò, chuyển tiếp) | `services/edge-gateway/src/control/core.ts` (+ `protocol.ts`, `crypto.ts`) |
| Chính sách gói/thu hồi/hiện diện đọc từ D1 | `services/edge-gateway/src/control/policy.ts` |
| Đường vào WebSocket | `GET wss://gw-ams.anio.vn/v1/control/room/<roomId>?role=tv\|phone` (Worker chuyển thẳng tới DO, không qua Hono) |
| Binding + migration DO | `infra/cloudflare/edge-gateway/wrangler.toml`: `CONTROL_ROOM`/`ControlRoom`, migration `v2` (staging và production) |
| Bảng D1 | `control_rooms` (migration `0031_control_rooms.sql`, tự áp dụng khi deploy) |
| API quản trị | `services/api/src/routes/control.ts`, mount `/admin/v1/control` |
| Giao diện | menu **Điều khiển** trong web admin (`apps/web-admin/src/pages/Control.tsx`) |

`roomId` là 43 ký tự base64url (32 byte ngẫu nhiên do TV sinh). Nó chỉ là địa chỉ phòng: vào được phòng cần chữ ký ECDSA P-256 (TV: khóa nhớ lần đầu, TOFU; điện thoại: khóa nằm trong danh sách TV đẩy lên).

## Bảo mật (giữ nguyên thiết kế gốc)

- Chuỗi ký `tvnha-relay/v1|<role>|<roomId>|<deviceId>|<ts>|<nonce>`; lệch giờ tối đa ±120 giây; nonce dùng một lần trong 5 phút.
- Xác thực sai 10 lần/60 giây trong một phòng thì khóa phòng 5 phút (ghi audit `control.lockout`).
- Khung tối đa 64 KB; điện thoại 30 khung/giây, TV 200 khung/giây; tối đa 4 điện thoại/phòng; socket chưa xác thực bị đóng sau 8 giây.
- Không bao giờ ghi nội dung khung vào log, D1 hay audit. TV offline thì báo `TV_OFFLINE` ngay, không xếp hàng lệnh.
- Mã lỗi gửi cho client: `BAD_AUTH`, `REPLAY`, `RATE_LIMIT`, `TOO_LARGE`, `BAD_FRAME`, `ROOM_FULL`, `TV_OFFLINE`, `PLAN_REQUIRED`, `REVOKED`.

## Gói trả phí, thu hồi, đặt lại (bảng `control_rooms`)

Hàng được tạo khi một TV xác thực thành công lần đầu (audit `control.room_created`). Mặc định **chưa có gói**: TV vẫn kết nối (để báo trực tuyến) nhưng điện thoại nhận `PLAN_REQUIRED`.

| Cột | Ý nghĩa |
|---|---|
| `plan_active`, `plan_until` | Gói đang bật và hạn (NULL = không giới hạn). Kiểm khi điện thoại xác thực và mỗi ~60 giây (PING_CHECK_MS) theo nhịp ping của TV (hết hạn giữa chừng thì ngắt điện thoại). |
| `revoked` | 1 = chặn cả TV lẫn điện thoại (`REVOKED`). |
| `reset_gen` | Admin tăng lên để buộc ghép lại: DO xóa khóa TV đã nhớ + danh sách điện thoại, ngắt phiên. |
| `tv_online`, `last_seen_at` | Do DO ghi (xác thực, ping, đóng). Trang quản trị coi TV ngoại tuyến nếu quá 120 giây không có nhịp. |

Hai Worker (API và edge-gateway) không gọi nhau: DO **hỏi D1**, nên thay đổi từ trang quản trị có hiệu lực tối đa ~1 phút với phiên đang nối (và ngay lập tức với lần kết nối mới). Nếu D1 lỗi: điện thoại bị chặn (`PLAN_REQUIRED`, an toàn), TV đang nối không bị rớt.

Lưu ý TOFU: sau "Đặt lại", TV đầu tiên xác thực với phòng đó sẽ được nhớ khóa. Đặt lại chỉ nên dùng khi chính chủ sắp ghép lại ngay.

Cổng thanh toán chưa nối: bật/tắt gói là thao tác tay của quản trị viên trên trang Điều khiển (có audit).

## API quản trị (`/admin/v1/control`, cookie + CSRF, chỉ tài khoản nội bộ)

Dùng module quyền `devices` (không thêm quyền mới): `view` để xem, `write` để sửa.

| Phương thức | Đường dẫn | Việc |
|---|---|---|
| GET | `/rooms?q=&status=online\|offline` | danh sách phòng + tổng hợp |
| GET | `/rooms/:id` | một phòng |
| PATCH | `/rooms/:id` | `{name?, plan_active?, plan_until?}`; audit `control.plan_set` / `control.room_rename` |
| POST | `/rooms/:id/revoke` | `{revoked?: true}`; audit `control.revoke` / `control.unrevoke` |
| POST | `/rooms/:id/reset` | tăng `reset_gen`; audit `control.reset` |
| GET | `/audit?room_id=&limit=` | nhật ký `audit_log` có `object_type = 'control_room'` (thao tác admin + sự kiện hệ thống) |

## Triển khai

Không có bước nào riêng: workflow "Deploy Cloudflare" áp migration D1 (`0031`), publish Worker `ams-edge-gateway` kèm migration Durable Object `v2` (lớp `ControlRoom`), rồi `ams-api` và web admin như thường lệ. Domain `gw-ams.anio.vn` (production) và `gw-ams-stg.anio.vn` (staging) đã gắn sẵn với Worker này.

Kiểm tra sau deploy (cần một TV thật hoặc công cụ WebSocket): kết nối `wss://gw-ams.anio.vn/v1/control/room/<43 ký tự>?role=phone` phải nhận được `101` rồi bị đóng sau ~8 giây nếu không gửi khung xác thực (`AUTH_TIMEOUT`).

## Giới hạn đã biết

- Chưa chạy thật trên Cloudflare từ môi trường phát triển: kiểm thử gồm logic phòng (`RoomCore`), chính sách trên schema D1/SQLite thật, API quản trị và giao diện; lớp DO/WebSocket Hibernation chỉ qua `tsc`.
- Chi phí: mỗi phòng một DO; WebSocket Hibernation không tính thời gian nhàn rỗi, nhưng mỗi nhịp ping 30 giây của TV là một yêu cầu đến DO và ~1 lần ghi D1 mỗi 60 giây khi có ping (một câu UPDATE ... RETURNING).
