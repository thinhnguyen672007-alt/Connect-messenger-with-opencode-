# Dùng Messenger để sửa code bằng OpenCode

Bạn nhắn từ **tài khoản cá nhân đến một Fanpage** do bạn quản lý. Máy tính phải bật và có mạng. Bot chỉ chuyển lệnh `/code` của tài khoản đã ghép đến OpenCode. Mỗi lệnh tạo một phiên mới. Hãy nêu tên tệp và yêu cầu đầy đủ trong cùng một tin.

## 1. Chuẩn bị trên máy

Dùng Node.js 22.13 trở lên, Git, cloudflared và OpenCode 1.x. Bản đã thử là 1.19.0. [OpenCode 2 có API khác](https://opencode.ai/docs/migrate-v1/). Mở terminal tại thư mục bot. Nếu đang dùng bản đã chuẩn bị sẵn trên máy, có thể bỏ qua hai lệnh đầu.

```bash
npm ci
npm run setup
npm run test:flow
```

Kết quả mong đợi là `send check ok`. Bài kiểm tra chạy hoàn toàn trên máy, dùng dịch vụ mô phỏng. Lệnh setup tạo `.env` với ba mã ngẫu nhiên và giữ nguyên tệp nếu đã có. Nếu nâng cấp từ bản cũ, đối chiếu `.env.example`, bỏ các giá trị mẫu và tạo từng mã còn thiếu bằng `openssl rand -hex 32`.

**Chọn repo thử riêng.** Nếu đã có thư mục `../demo-code` cạnh thư mục bot thì dùng luôn. Nếu bạn tải từ GitHub, tạo repo thử bằng các lệnh sau trong thư mục bot khi chưa có `../demo-code`.

```bash
mkdir ../demo-code && git init ../demo-code
printf 'export function sum(a, b) { return a - b; }\n' > ../demo-code/sum.js
git -C ../demo-code add sum.js
```

Mở `opencode` ở repo thử. Chọn nhà cung cấp qua `/connect` và mô hình qua `/models` nếu chưa cấu hình. Thử hỏi một câu rồi thoát. Nhà cung cấp có thể tính phí. Hãy chọn dự án không chứa khóa API hay dữ liệu riêng tư. Nội dung liên quan có thể được gửi cho nhà cung cấp AI.

## 2. Tạo ứng dụng Meta và nối Fanpage

1. Tạo hoặc chọn một [Trang Facebook](https://www.facebook.com/pages/create/) mà bạn có quyền quản lý tin nhắn. Nên dùng Trang riêng để thử.
2. Vào [Meta for Developers](https://developers.facebook.com/apps/). Đăng ký tài khoản nhà phát triển nếu được hỏi. Chọn **Create App**, điền tên và email. Chọn trường hợp sử dụng có **Messenger** để nhắn tin qua Trang. Nếu giao diện yêu cầu chọn loại ứng dụng trước, chọn **Business** rồi thêm **Messenger**. Tên menu có thể khác theo tài khoản.
3. Ở **App settings → Basic**, lấy **App ID** và **App Secret**. Chỉ nhập chúng vào `.env` của bot trên máy.
4. Trong **Messenger → Settings** hoặc **Use cases → Messenger → Customize → API Setup**, kết nối Fanpage và cấp quyền. Tạo **Page Access Token** cho đúng Trang. Cần quyền `pages_messaging` để nhắn tin và `pages_manage_metadata` để kiểm tra đăng ký Trang. Nếu Meta yêu cầu callback trước, hãy làm bước 3 bên dưới rồi quay lại tạo token.
5. Khi thử ở chế độ phát triển, dùng tài khoản có vai trò trên ứng dụng và quyền với Trang. Dùng Messenger với tư cách cá nhân khi nhắn tin.

| Biến trong `.env` | Giá trị |
|---|---|
| `META_APP_ID` | App ID của ứng dụng |
| `APP_SECRET` | App Secret của cùng ứng dụng |
| `PAGE_ID` | ID dạng số của Fanpage, có thể xem trong phần thông tin Trang |
| `PAGE_ACCESS_TOKEN` | Token của chính Fanpage vừa kết nối |
| `VERIFY_TOKEN` | Đã tạo sẵn để Meta xác minh callback |
| `PAIRING_CODE` | Đã tạo sẵn để ghép tài khoản ở bước 4 |
| `OWNER_PSID` | Ban đầu để trống |
| `OPENCODE_SERVER_PASSWORD` | Đã tạo sẵn cho OpenCode, giữ nguyên |

Giữ nguyên `OPENCODE_URL=http://127.0.0.1:4096` và `PORT=3000`. Để trống `REDIS_URL` khi thử. Không cần Docker. Đừng gửi tệp `.env`, mã bí mật hoặc ảnh chụp có token cho người khác.

## 3. Mở ba terminal trong thư mục bot

Mỗi dòng dưới đây chạy ở một terminal riêng. Để cả ba chạy.

| Terminal | Lệnh | Kiểm tra |
|---|---|---|
| 1 | `npm run opencode -- ../demo-code` | Đúng đường dẫn repo thử, cổng 4096 |
| 2 | `npm run dev` | `listening on http://127.0.0.1:3000`. Lúc này `dispatch locked` là bình thường |
| 3 | `npm run tunnel` | Chép URL HTTPS có đuôi `.trycloudflare.com` do cloudflared cấp |

Tunnel là đường dẫn công khai để Meta gửi sự kiện đến bot. **Chỉ mở cổng bot 3000. Giữ OpenCode ở 127.0.0.1:4096.**

Trong phần Webhooks của Messenger, chọn đối tượng **Page** nếu được hỏi. Điền **Callback URL** dạng `https://ten-ngau-nhien.trycloudflare.com/webhook`. Dán đúng giá trị `VERIFY_TOKEN` vào **Verify token** rồi bấm **Verify and save**. Chọn sự kiện **messages** và bấm **Subscribe** cho đúng Fanpage. Cần cả đăng ký sự kiện và liên kết ứng dụng với Trang.

## 4. Ghép tài khoản cá nhân

1. Từ tài khoản của bạn, nhắn cho Fanpage `/pair MA_CUA_BAN`. Thay `MA_CUA_BAN` bằng giá trị `PAIRING_CODE` trên máy. Giữ một khoảng trắng sau `/pair`.
2. Nhìn terminal 2 ngay sau khi gửi. Tìm dòng `pairing candidate` và sao chép dãy số `ownerPsid` vào `OWNER_PSID` trong `.env`. PSID là mã Meta cấp riêng cho một người khi nhắn với một Trang. Không dùng ID trang cá nhân. Bước này chưa trả lời qua Messenger và chưa cấp quyền tự động.
3. Xóa giá trị `PAIRING_CODE`, để lại `PAIRING_CODE=`. Lưu tệp. Nhấn Ctrl+C ở terminal 2 rồi chạy lại `npm run dev`. Giữ nguyên terminal 3 để URL không đổi.
4. Mở terminal thứ tư tại thư mục bot. Thay tên miền ví dụ bằng đúng URL ở terminal 3, **bỏ phần /webhook**.

```bash
npm run preflight -- --url https://ten-ngau-nhien.trycloudflare.com
```

Sửa từng dòng `FAIL`. Nếu Graph không trả về danh sách trường đăng ký, kiểm tra thủ công `messages` khi thấy `WARN`. Dòng `preflight ok` xác nhận các bước kiểm tra đã chạy, khả năng sửa code cần thử tiếp ở bước 5.

## 5. Thử sửa code rồi kiểm tra

Nhắn cho Trang bằng đúng tài khoản vừa ghép.

> /code Trong sum.js, sửa hàm sum để trả về tổng hai số. Chỉ sửa tệp đó và giải thích trong một câu tiếng Việt.

Chờ phản hồi rồi chạy trong thư mục bot.

```bash
git -C ../demo-code diff -- sum.js
node --input-type=module -e "import { sum } from '../demo-code/sum.js'; console.log(sum(2, 3))"
```

Bạn cần thấy `a - b` đổi thành `a + b` và kết quả là `5`. Sau khi thử, dừng cả ba tiến trình bằng Ctrl+C. Khi đổi repo, đợi lệnh cũ hoàn tất, dừng bot và chạy lại terminal 1 với đường dẫn tuyệt đối của một bản sao Git riêng, rồi mở lại bot.

## Khi gặp lỗi

| Hiện tượng | Cách kiểm tra |
|---|---|
| Meta không xác minh | Dùng URL HTTPS mới nhất có `/webhook`, khớp `VERIFY_TOKEN` và chờ DNS cập nhật. Khởi động lại tunnel thường đổi URL |
| Không có dòng ghép tài khoản | Kiểm tra `PAGE_ID`, `APP_SECRET`, `messages`, quyền ứng dụng, đúng tài khoản cá nhân, mã ghép và `LOG_LEVEL=info` |
| Nhắn tin mà bot im lặng | Kiểm tra tiền tố `/code `, `OWNER_PSID`, khởi động lại sau khi sửa `.env`. Khi chưa ghép hoặc sai quyền, bot chủ động bỏ qua |
| `opencode.health` lỗi | Kiểm tra phiên bản 1.x, địa chỉ, mật khẩu và terminal 1. Khi thay mật khẩu phải chạy lại cả OpenCode và bot |
| `graph.me` hoặc lỗi 190 | Tạo lại Page Access Token của đúng Trang, cập nhật `.env` rồi khởi động lại bot |
| `graph.page_subscription` lỗi | Đối chiếu App ID, quyền `pages_manage_metadata`, đăng ký Trang và trường `messages` |
| OpenCode báo chưa hoàn tất | Xem `git status`, `git diff` và log trước khi nhắn lại. Tác vụ có thể đã sửa một phần |

**Giới hạn.** Bot yêu cầu OpenCode chặn shell, thao tác bên ngoài dự án và một số tệp nhạy cảm. Đây là giới hạn bằng quy tắc của OpenCode. Để cách ly mạnh hơn, dùng máy ảo hoặc tài khoản hệ điều hành riêng. Kiểm tra cả tệp mới bằng `git status` trước khi commit. Bot lưu lệnh và phản hồi trong SQLite trên máy. Hàng đợi đầu vào nằm trong bộ nhớ. Nếu máy tắt giữa chừng, kiểm tra các thay đổi thủ công vì bot không tự chạy lại lệnh sửa code.

Tài liệu tham khảo gồm [Messenger Platform](https://developers.facebook.com/documentation/business-messaging/messenger-platform/get-started), [Webhooks](https://developers.facebook.com/docs/graph-api/webhooks/getting-started/), [ứng dụng đăng ký với Trang](https://developers.facebook.com/docs/graph-api/reference/page/subscribed_apps/) và [phiên bản Graph API](https://developers.facebook.com/docs/graph-api/changelog/versions).
