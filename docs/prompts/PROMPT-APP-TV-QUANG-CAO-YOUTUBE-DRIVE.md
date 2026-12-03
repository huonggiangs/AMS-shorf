# Prompt giao việc cho agent sửa app Mindo TV — hiển thị quảng cáo màn hình khóa / màn hình chặn (video upload + link YouTube / Google Drive)

> Dán nguyên văn nội dung dưới đây cho agent làm việc trên repo `huonggiangs/chanvideotv` (app TV `vn.anio.mindo.tv`). Đây là phần bổ sung cho `docs/AMS-DISPLAY.md` (nhánh `feat/ams-display`).
> Trạng thái xác minh: phần AMS (máy chủ) đã có test; phần app TV CHƯA được thử trên TV thật.

## 1. Bối cảnh
AMS (`https://ams.anio.vn`, cổng `gw-ams.anio.vn`) trả manifest quảng cáo cho TV đã ghép cặp. Mỗi creative có `delivery`:
- `upload`: tệp do AMS lưu (R2), có `sha256`, `size_bytes`, URL tải. (Giữ nguyên cách hiện tại.)
- `stream`: chỉ là liên kết, **AMS không lưu video**. Trường `kind` mới có thêm **`youtube`** và **`gdrive`** (ngoài `mp4|webm|hls|dash`).

Ví dụ phần tử manifest cho YouTube:
```json
{ "id":"cr_…","campaign_id":"…","delivery":"stream","kind":"youtube",
  "url":"https://www.youtube.com/watch?v=dQw4w9WgXcQ","duration_s":120,"duration_ms":120000,
  "px_w":null,"px_h":null,"format":"fullscreen","media_type":"video",
  "overlay":{"kid_safe":true,"contexts":["lock"]} }
```
Drive: `"kind":"gdrive","url":"https://drive.google.com/file/d/<ID>/view"`. Embed: `https://drive.google.com/file/d/<ID>/preview`. YouTube embed: `https://www.youtube-nocookie.com/embed/<ID>`.

## 2. Ràng buộc nghiệp vụ (AMS đã kiểm; app vẫn phải tự bảo vệ)
- Chỉ video **ngang 16:9**, tối đa **480 giây (8 phút)** cho youtube/gdrive. Upload vẫn 3–60 s, ≤40 MB (video) / ≤8 MB (ảnh), landscape.
- Chỉ hiển thị creative có `overlay.kid_safe=true` và `overlay.contexts` chứa `lock` (màn khóa) hoặc `shorts_block` (màn chặn, nếu AMS gửi).
- TV phải đã ghép cặp, trust level ≥ 1. Sắp theo `priority`.
- Không tải, không cache video YouTube/Drive trên TV (chỉ phát trực tuyến). Upload vẫn tải + kiểm sha256 như cũ.

## 3. Việc cần làm trong app
1. **Mở rộng parser manifest** (`apps/tv/...Ads*.kt` và WebView `Locked.tsx` / `Blocked.tsx`): chấp nhận `kind` = `youtube|gdrive` khi `delivery="stream"`. Hiện WebView bỏ qua mọi `stream`.
2. **Phát YouTube**: dùng WebView (đã có) nạp trang HTML cục bộ chứa IFrame Player (`https://www.youtube-nocookie.com/embed/<ID>?autoplay=1&controls=0&rel=0&modestbranding=1&playsinline=1&mute=0&enablejsapi=1`). Lắng nghe `onStateChange` (ENDED=0, ERROR) qua IFrame API/`postMessage`. Không dùng thư viện trích xuất luồng (vi phạm điều khoản YouTube, dễ hỏng).
3. **Phát Google Drive**: nhúng `https://drive.google.com/file/d/<ID>/preview` trong WebView. Drive không báo sự kiện kết thúc: dùng bộ đếm `duration_s` làm giới hạn, kết thúc khi hết giờ. Nếu Drive trả trang "cần đăng nhập/quá hạn mức tải" → coi là lỗi.
4. **Hạn mức thời lượng**: kết thúc theo sự kiện ENDED hoặc `duration_s + 2 s` (an toàn), tùy cái nào đến trước; không bao giờ vượt 480 s.
5. **Xử lý lỗi & offline**: mất mạng, lỗi nhúng (YouTube lỗi 101/150), Drive chặn → bỏ qua creative này, chuyển creative kế tiếp hoặc về màn mặc định, ghi log `TVNha/ads` và gửi sự kiện lỗi `ad_error {creative_id, code}` về AMS. Thử lại tối đa 2 lần, sau đó bỏ qua 15 phút.
6. **Lượt hiển thị**: chỉ tính `item_impression` khi phát ≥ 90% `duration_s` (giống stream hiện tại). Không tính khi lỗi/bị bỏ qua.
7. **Âm thanh/điều khiển**: ẩn thanh điều khiển, chặn bấm chọn trong khung nhúng, nút Back thoát quảng cáo theo hành vi màn khóa hiện tại. Không để tương tác của trẻ mở trang YouTube/Drive ngoài khung.
8. **Bảo mật WebView**: chỉ cho điều hướng tới `youtube-nocookie.com`, `www.youtube.com` (iframe api), `i.ytimg.com`, `drive.google.com`, `*.googleusercontent.com`; chặn mọi miền khác; tắt `allowFileAccess`, `javascript` chỉ bật cho trang đệm cục bộ.
9. **Kiểm thử**: thêm unit test cho parser manifest (3 loại kind mới), test hết giờ/ENDED/lỗi, test không vượt 480 s. Chạy lệnh mẫu: `adb shell am start -n vn.anio.mindo.tv/.ProgramActivity --ez sample true --ez force true` và `adb logcat -s TVNha/ads TVNha/ams`.
10. Tăng phiên bản (`version.json`) và cập nhật `docs/AMS-DISPLAY.md` + changelog.

## 4. Điều chưa xác minh (agent phải kiểm tra/ghi lại)
- Điều khoản YouTube khi dùng IFrame Player để chạy quảng cáo thương mại: cần xác nhận với pháp chế trước khi triển khai rộng (video có thể bị chủ kênh tắt nhúng hoặc xóa → quảng cáo ngừng).
- Autoplay trong WebView trên Android TV (cần `setMediaPlaybackRequiresUserGesture(false)`).
- Drive có giới hạn lượt xem/băng thông và có thể chèn trang cảnh báo.
- Chất lượng/độ trễ khi TV yếu mạng; cân nhắc `vq=hd1080`.

## 5. Tiêu chí nghiệm thu
- TV (BRAVIA/Android TV) phát được 1 video YouTube 16:9 ≤ 8 phút ở màn khóa và màn chặn, tự kết thúc, quay về màn cũ.
- Link riêng tư/bị xóa không làm treo màn khóa (bỏ qua ≤ 5 s).
- Không có request tới miền ngoài danh sách cho phép.
