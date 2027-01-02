# Hướng dẫn thiết lập Đăng nhập & Thanh toán Pi
**(Chỉ làm 1 lần)**

Hướng dẫn này giúp bạn kết nối app với Pi Network để người dùng có thể đăng nhập và thanh toán bằng Pi.

---

### Bước 1: Mở Developer Portal

1. Mở **Pi Browser** trên điện thoại.
2. Vào menu → chọn **Develop**.

---

### Bước 2: Tạo App mới (nếu chưa có)

Nếu bạn đã có App rồi thì bỏ qua bước này.

1. Bấm **New App**.
2. Nhập tên App (nên dùng cùng tên với App Builder).
3. Chọn **Testnet** (khuyến nghị lần đầu – an toàn với Test-Pi).
4. Điền thông tin cơ bản và tạo App.

Sau khi tạo xong bạn sẽ thấy dashboard của App với nhãn vàng **Testnet**.

---

### Bước 3: Lấy Server API Key

1. Trong dashboard App, bấm **App Configuration**.
2. Chọn **API Key**.
3. Tạo hoặc hiện **Server API Key**.
4. **Sao chép** toàn bộ chuỗi Key (giữ bí mật như mật khẩu).

---

### Bước 4: Tạo App Wallet (bắt buộc)

1. Vẫn trong **App Configuration**.
2. Chọn **App Wallets**.
3. Tạo ví cho App nếu chưa có.
4. Đây là ví sẽ nhận toàn bộ tiền thanh toán từ người dùng.

> Nếu chưa tạo App Wallet thì tiền sẽ không về được.

---

### Bước 5: Bật Pi Sign-In (khuyến nghị)

1. Quay lại màn hình chính của App.
2. Chọn **Pi Sign-In** (có thể đang hiện “Not Set Up”).
3. Làm theo hướng dẫn trên màn hình để bật.
4. Nếu được hỏi Redirect URI, có thể dùng `http://localhost` khi đang test.

---

### Bước 6: Dán Key vào App Builder

1. Mở **App Builder for Pi SoloHost** trên máy tính.
2. Vào **Cài đặt Pi** / **Pi Integration**.
3. Dán **Server API Key** vừa sao chép.
4. Bấm **Lưu**.

---

### Xong!

App của bạn giờ có thể:
- Cho người dùng **Đăng nhập bằng Pi**
- Nhận **thanh toán bằng Pi**
- Tiền vào thẳng **App Wallet** của bạn (không qua trung gian)

---

### Lưu ý quan trọng

| Mục            | Khuyến nghị                                              |
|----------------|----------------------------------------------------------|
| Mạng           | Bắt đầu với **Testnet** (nhãn vàng)                      |
| API Key        | Không bao giờ đưa lên frontend                           |
| App Wallet     | Bắt buộc phải tạo                                        |
| Mainnet        | Khi sẵn sàng, tạo App mới trên Mainnet và thay Key       |

---

### Nếu gặp lỗi

- Kiểm tra đã copy **đầy đủ** API Key chưa.
- Đảm bảo App đang ở **Testnet** hoặc **Mainnet** khớp với cài đặt trong App Builder.
- Xác nhận đã có **App Wallet** trong App Configuration → App Wallets.

Cần hỗ trợ → quay lại **App Configuration → API Key** và **App Wallets**.
