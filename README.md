# Smart WMS — Hệ thống Quản lý Kho Thông minh & AI Khuyến nghị Chuỗi cung ứng

Hệ thống Quản lý Kho Thông minh (**Smart WMS & AI Recommender System**) xây dựng phục vụ bài toán điều hành **Tổng kho phân phối hàng tiêu dùng nhanh (FMCG)** và đồ án môn **Phát triển các Hệ thống thông minh** (PTIT TP.HCM).

Trọng tâm của dự án không chỉ là quản lý xuất–nhập–tồn kho theo lô **FEFO (First Expired, First Out)**, mà là hệ thống **AI Khuyến nghị thông minh đa động cơ**: dự báo tốc độ tiêu thụ thực tế, tính điểm đặt hàng lại động theo mùa vụ, chấm điểm xếp hạng nhà cung cấp đa tiêu chí, gợi ý ghép combo xả hàng cận hạn theo luật kết hợp (Market Basket), tích hợp **Gemini 2.0 Flash** kèm cơ chế **Rule-based Fallback** chịu lỗi và lưu vết vòng lặp phản hồi người dùng (**Human Feedback Loop**).

---

## Mục lục

- [1. Kiến trúc tổng thể & 5 Động cơ AI](#1-kiến-trúc-tổng-thể--5-động-cơ-ai)
- [2. Cấu trúc Dữ liệu & Dataset Demo (30 SP FMCG)](#2-cấu-trúc-dữ-liệu--dataset-demo-30-sp-fmcg)
- [3. Cấu trúc Thư mục Dự án (Code Map cho Dev / AI)](#3-cấu-trúc-thư-mục-dự-án-code-map-cho-dev--ai)
- [4. Hệ thống API Endpoints chính](#4-hệ-thống-api-endpoints-chính)
- [5. Giao diện Người dùng & Luồng Thao tác 1-Click](#5-giao-diện-người-dùng--luồng-thao-tác-1-click)
- [6. Hướng dẫn Cài đặt & Chạy Local](#6-hướng-dẫn-cài-đặt--chạy-local)
- [7. Kiểm thử tự động (Jest & ESLint) & Docker](#7-kiểm-thử-tự-động-jest--eslint--docker)
- [8. Triển khai Production (Vercel / Render / Neon Cloud)](#8-triển-khai-production-vercel--render--neon-cloud)

---

## 1. Kiến trúc tổng thể & 5 Động cơ AI

Luồng xử lý khép kín theo chuẩn Hệ thống Thông minh:

```text
[PostgreSQL (Lịch sử 30d, Tồn lô FEFO, QC, Hợp đồng NCC)]
                          +
[Bộ giả lập Ngữ cảnh: NORMAL | RAINY_SEASON | WEEKEND_PEAK]
                          │
                          ▼
┌──────────────────────────────────────────────────────────┐
│ TẦNG ĐỊNH LƯỢNG & HỌC QUY LUẬT (inventoryForecastService) │
│  1. WMA (7d/15d/30d) + Linear Trend ➔ Dynamic ROP & DTS   │
│  2. Seasonal Classifier (DRY_STOCKPILE vs HUMIDITY_SENS.)│
│  3. Multi-Criteria Supplier Ranking [0..100]              │
│  4. Market Basket Rules (Support, Confidence, Lift)       │
│  5. ExpiryRiskIndex + Backtesting (Train 23d / Test 7d)   │
└──────────────────────────────────────────────────────────┘
                          │
                          ▼
┌──────────────────────────────────────────────────────────┐
│ TẦNG TƯ VẤN AI & CHỊU LỖI (gemini.service & chatAgent)   │
│  • Gemini 2.0 Flash với Database Grounding theo thời gian │
│  • Tự động chuyển sang Rule-based Fallback nếu lỗi/hết key│
└──────────────────────────────────────────────────────────┘
                          │
                          ▼
┌──────────────────────────────────────────────────────────┐
│ TẦNG HÀNH ĐỘNG & PHẢN HỒI (1-Click Draft + Feedback Loop) │
│  • Sinh sẵn Phiếu nhập / Phiếu xuất xả hàng / Xuất Combo │
│  • Ghi nhận ACCEPTED / MODIFIED / REJECTED vào DB         │
└──────────────────────────────────────────────────────────┘
```

### Chi tiết 5 Động cơ AI

1. **Dự báo nhu cầu & Điểm đặt hàng lại động (`WMA + Trend + Dynamic ROP`)**
   - Tốc độ tiêu thụ cơ sở dùng **Weighted Moving Average**:
     - 7 ngày gần nhất: trọng số `0.5`
     - Ngày 8–15: trọng số `0.3`
     - Ngày 16–30: trọng số `0.2`
     - Nhân với hệ số xu hướng `TrendFactor` (`avg7 / avg15`, giới hạn `[0.75, 1.35]`).
   - Công thức điểm đặt hàng lại động:
     $$\text{ROP}_{\text{dynamic}} = \lceil D_{\text{adj}} \times \text{LeadTime}_{\text{eff}} + \text{SS}_{\text{dynamic}} \rceil$$
   - Minh bạch giải thích (**XAI Trace**): trả về từng bước input ➔ tính toán ➔ số ngày dự kiến cạn kho (`Days to Stockout - DTS`).
   - **Backtesting tự động:** Lấy 23 ngày đầu làm tập Train dự báo cho 7 ngày cuối (Test), báo cáo **MAE**, **RMSE**, **MAPE (%)** và **Độ chính xác (%)**.

2. **Thích ứng Ngữ cảnh Mùa vụ nhẹ nhàng (`SCENARIO_FACTORS`)**
   - `NORMAL` (*Ngày thường*): `weatherMultiplier = 1.0`, `demandMultiplier = 1.0`, `safetyMultiplier = 1.0`.
   - `RAINY_SEASON` (*Mùa mưa & Độ ẩm cao*, tương thích ngược với các alias cũ `STORM`, `RAIN_FLOOD`, `STORM_CENTRAL`): Phân tách thành 2 vai trò (`getSeasonalProductRole`):
     - `DRY_STOCKPILE` *(Thực phẩm khô & Nhu yếu phẩm: mì gói, gạo, gia vị, dầu ăn...)*: tăng dự phòng nhẹ `+20%` (`rainyDemandFactor = 1.2`, `rainySafetyFactor = 1.25`).
     - `HUMIDITY_SENSITIVE` *(Thực phẩm tươi sống, rau củ, bánh quy, snack, đường...)*: nhắc đẩy bán hoặc giảm giá nhẹ `10–15%`, tránh nhập ôm hàng (`rainyDemandFactor = 0.95`, `coverDays = 5`).
   - `WEEKEND_PEAK` (*Cao điểm Cuối tuần & Lễ*): đẩy nhẹ sức mua nhóm đồ uống & tươi sống `+30%` đến `+35%`.

3. **Xếp hạng Nhà cung cấp Đa tiêu chí (`rankSuppliersForProduct`)**
   - Chấm điểm mọi NCC có liên kết giá hợp đồng (`supplier_product_prices`) trên thang `[0..100]` dựa trên 4 tiêu chí:
     - **Giá hợp đồng** (`priceScore`)
     - **Tốc độ giao hàng hiệu dụng** (`speedScore`, đã nhân hệ số mùa vụ & cự ly)
     - **Chất lượng QC lịch sử** (`qualityScore`, tính từ `accepted_quantity / received_quantity` trong `import_details`)
     - **Cự ly địa lý km** (`distanceScore`)
   - Trọng số thích ứng theo tình huống:
     - *Ngày thường:* Giá `42%` | Tốc độ `25%` | QC `20%` | Cự ly `13%`.
     - *Mùa mưa / Cuối tuần / Hàng gấp (`DTS <= 2.5` hoặc hết hàng):* Tốc độ `40%` | Giá `25%` | QC `20%` | Cự ly `15%`.

4. **Giám sát Hạn dùng FEFO (`ExpiryRiskIndex`) & Gợi ý Ghép Combo (`Market Basket`)**
   - `computeExpiryRiskIndex`: đánh giá rủi ro từng lô còn tồn theo `(days_until_expiry, daily_velocity, available_lot_stock)` để phân cấp `EXPIRED`, `CRITICAL`, `HIGH`, `MEDIUM`, `LOW` và đề xuất tỷ lệ giảm giá xả hàng hoặc trả NCC (`RETURN_OR_DISCOUNT`, `EMERGENCY_SELL`, `PROMOTIONAL_DISCOUNT`, `DISPOSE`).
   - `getComboRecommendations`: khai phá các đơn xuất bán (`SELL`, `COMPLETED`) gần đây để tính **Support (%)**, **Confidence (%)** và **Lift (x)** nhằm gợi ý các sản phẩm thường mua/xuất kèm khi xả hàng cận hạn (`/dashboard/alerts`) hoặc lập phiếu xuất mới (`/dashboard/exports/new`).

5. **Gemini 2.0 Copilot & Vòng lặp Phản hồi (`AiFeedbackLog`)**
   - `chatAgent.service.js` và `gemini.service.js` gửi toàn bộ số liệu thực tế từ PostgreSQL (Database Grounding) vào `gemini-2.0-flash`. Khi thiếu `GEMINI_API_KEY` hoặc API lỗi/hết quota, hệ thống tự chuyển mượt sang Rule-based Fallback Engine.
   - Bảng `ai_feedback_logs` (tự động tạo an toàn qua `ensureStockViews.js`) lưu lại mỗi thao tác `ACCEPTED`, `MODIFIED` (đổi sang NCC #2/#3), `REJECTED` (bỏ qua đề xuất), hiển thị **Tỷ lệ tin cậy AI (Acceptance Rate %)** trên Dashboard.

---

## 2. Cấu trúc Dữ liệu & Dataset Demo (30 SP FMCG)

Cơ sở dữ liệu PostgreSQL (Prisma ORM) gồm **11 bảng chính** và **2 SQL Views**:

| Nhóm bảng | Model / View | Mục đích |
| :--- | :--- | :--- |
| **Người dùng** | `User`, `RefreshToken` | Đăng nhập JWT + phân quyền `admin` / `staff` |
| **Danh mục** | `Product`, `Location`, `Supplier`, `SupplierProductPrice` | Sản phẩm, vị trí kệ theo Zone, NCC kèm tọa độ GPS (`lat/lng`, `distance_km`) & giá hợp đồng theo từng NCC |
| **Giao dịch** | `ImportReceipt`, `ImportDetail`, `ExportReceipt`, `ExportDetail` | Nhập kho theo từng lô (`batch_code`, `expiry_date`, QC `accepted_quantity`), xuất kho trừ tồn theo FEFO |
| **Học & Phản hồi AI** | `AiFeedbackLog` (`ai_feedback_logs`) | Lưu tương tác `ACCEPTED / MODIFIED / REJECTED` để đo độ tin cậy khuyến nghị |
| **Views hiệu năng** | `v_stock_balance`, `v_lot_stock` | Tổng hợp tồn thực tế & tồn khả dụng theo từng lô (tự động khởi tạo bởi `backend/db/ensureStockViews.js`) |

**Dataset chuẩn (`seed.js` + `seed_demo_ai.js`):**
- **30 sản phẩm FMCG trọng tâm** phân bố vào **4 Zone / 8 Kệ hàng**:
  1. `Thực phẩm tươi sống` (`TS001`–`TS008`)
  2. `Thực phẩm khô và Nhu yếu phẩm` (`TK001`–`TK008`)
  3. `Đồ uống và bánh kẹo` (`BK001`–`BK008`)
  4. `Hóa mỹ phẩm` (`MP001`–`MP006`)
- **10 Nhà cung cấp thực tế** (Vinamilk, Acecook, Masan, CP, Unilever, Nestlé, Coca-Cola, Suntory PepsiCo, KIDO, L'Oréal); mỗi sản phẩm có **2–3 NCC cạnh tranh** (NCC rẻ hơn nhưng giao chậm vs NCC nội thành giá nhỉnh hơn nhưng giao 1 ngày & QC cao).
- **Kịch bản demo sẵn từ `seed_demo_ai.js`:**
  - Lịch sử xuất kho 30 ngày theo các cụm/combo xuất kèm thực tế (`TS001 + TK007 + TS006`, `BK001 + BK008 + BK002`, `TK002 + TS004 + TK007`...).
  - 4 sản phẩm nguy cơ thiếu hàng trong 48h (`TS001`, `TK002`, `BK001`, `TS006`).
  - 4 lô hàng cận hạn bán chậm cần xả (`TS002`, `TS007`, `BK007`, `BK004`) và 2 lô quá hạn (`TS005`, `TK008`) để demo tiêu hủy.
  - 6 bản ghi `AiFeedbackLog` mẫu ban đầu.

---

## 3. Cấu trúc Thư mục Dự án (Code Map cho Dev / AI)

```text
wms-logistics-system/
├── render.yaml                             # Cấu hình deploy Render backend
├── docker-compose.yml                      # Chạy full-stack bằng Docker
├── docs/                                   # Tài liệu deploy, hướng dẫn test, kế hoạch nâng cấp
│
├── backend/                                # Express API + Prisma + AI Engines (Port 5001)
│   ├── server.js                           # Khởi tạo Express, CORS, Socket.IO, gọi ensureStockViews
│   ├── db/
│   │   └── ensureStockViews.js             # Tạo Views v_stock_balance, v_lot_stock & bảng ai_feedback_logs
│   ├── prisma/
│   │   ├── schema.prisma                   # 11 models PostgreSQL
│   │   ├── seed.js                         # Seed users, 10 NCC, 8 kệ (4 zones), 30 SP & giá cạnh tranh
│   │   ├── seed_demo_ai.js                 # Seed kịch bản 30 ngày lịch sử combo, QC, cận hạn, 48h & feedback
│   │   └── seed_rich_history.js            # (Legacy) Script seed lịch sử phiên bản cũ trước khi tinh gọn 30 SP
│   ├── services/
│   │   ├── inventoryForecastService.js     # Lõi toán học AI: WMA+Trend, Dynamic ROP, Seasonal, Supplier Ranking, Market Basket, ExpiryRiskIndex, Backtest, Feedback
│   │   ├── gemini.service.js               # Gọi Gemini 2.0 Flash cho Đề xuất nhập & Kịch bản xả hàng + Fallback
│   │   └── chatAgent.service.js            # AI Copilot Chatbot: DB Grounding + Gemini 2.0 + 1-Click Actions + Fallback
│   ├── controllers/
│   │   ├── inventoryController.js          # Tổng quan, cảnh báo, đề xuất nhập, dự báo 48h/14d, backtest, combos, feedback
│   │   ├── chatController.js               # Xử lý /api/chat
│   │   └── ...                             # auth, import, export, location, product, supplier, user controllers
│   ├── routes/                             # authRoutes, chatRoutes, exportRoutes, importRoutes, inventoryRoutes, locationRoutes, productRoutes, supplierRoutes, userRoutes
│   └── __tests__/
│       └── stockValidation.test.js         # 12 Jest unit tests (tồn kho, FEFO, mùa vụ, xếp hạng NCC)
│
└── frontend/                               # Next.js 16 (App Router) + React 19 + Tailwind v4 (Port 3000)
    └── src/
        ├── store/
        │   ├── useAuthStore.js             # State đăng nhập & phân quyền
        │   ├── useScenarioStore.js         # Ngữ cảnh toàn cục: NORMAL | RAINY_SEASON | WEEKEND_PEAK
        │   └── useDialogStore.js           # Global modal dialog
        ├── components/
        │   ├── ContextSimulatorBar.jsx     # Thanh chuyển kịch bản giả lập trên Header
        │   ├── AICopilotWidget.jsx         # Chatbot nổi + Radar thời tiết + Nút 1-Click + Feedback
        │   ├── SupplierMap.jsx             # Bản đồ Leaflet vị trí kho & NCC
        │   ├── QRScannerModal.jsx          # Quét QR bằng camera khi tạo phiếu nhập/xuất
        │   └── dashboard/
        │       └── DynamicForecastWidget.js # Top nguy cơ 48h, biểu đồ cạn kho 14d, XAI Trace, Backtest & Acceptance Rate
        └── app/
            ├── about/page.js               # Trang giới thiệu tĩnh (SSG)
            ├── login/page.js               # Đăng nhập
            └── dashboard/
                ├── layout.js               # Sidebar (nhóm AI lên đầu cho Admin) + Header + Copilot
                ├── page.js & DashboardClient.js # Tổng quan KPI, Forecast Widget, biểu đồ 7d & cơ cấu danh mục
                ├── replenishments/page.js  # AI Khuyến nghị Nhập hàng & Chọn NCC Top-K + Nút Bỏ qua/Tạo phiếu
                ├── alerts/page.js          # AI Giám sát Hạn dùng, Risk Gauge, Xả giảm % / Xả kèm Combo / Tiêu hủy
                ├── inventory/page.js       # Bảng tồn kho + ROP Động, DTS, mức rủi ro & nhãn mùa vụ
                ├── exports/new/page.js     # Tạo phiếu xuất FEFO + Thanh gợi ý Market Basket "+ Thêm nhanh"
                ├── imports/new/page.js     # Tạo phiếu nhập (nhận replenishmentDraft 1-Click) & QR Scanner
                ├── products/page.js        # Quản lý sản phẩm, mã QR & sơ đồ kệ hàng
                ├── suppliers/page.js       # Quản lý NCC & bản đồ khoảng cách
                └── users/, profile/        # Quản lý tài khoản
```

---

## 4. Hệ thống API Endpoints chính

Mọi API nghiệp vụ yêu cầu JWT Bearer Token (`Authorization: Bearer <token>`), trừ `/api/health` và `/api/auth/login|refresh`.

| Nhóm API | Endpoint tiêu biểu | Chức năng chính |
| :--- | :--- | :--- |
| **Health & Auth** | `GET /api/health`, `POST /api/auth/login`, `POST /api/auth/refresh` | Kiểm tra DB, cấp Access/Refresh Token |
| **AI Dự báo & Khuyến nghị** | `GET /api/inventory/forecast/risk-48h?scenario=...` | Danh sách sản phẩm nguy cơ cạn kho 48h + `recommended_suppliers` |
| | `GET /api/inventory/forecast/runout?scenario=...&days=14` | Chuỗi điểm dự phóng tồn kho 14 ngày & XAI trace |
| | `GET /api/inventory/forecast/backtest` | Kết quả kiểm thử Train 23d / Test 7d (`mae`, `rmse`, `mape_pct`, `accuracy_pct`) + `feedback_stats` |
| | `GET /api/inventory/replenishments/suggestions?scenario=...` | Gom đề xuất nhập theo NCC tối ưu |
| | `GET /api/inventory/replenishments/ai-suggest?scenario=...` | *(Admin)* AI phân tích chi tiết + Top-K NCC cạnh tranh + nhãn mùa vụ |
| **AI Hạn dùng & Combo** | `GET /api/inventory/alerts?scenario=...` | Cảnh báo tồn thấp, cận hạn, quá hạn, tồn chậm |
| | `GET /api/inventory/alerts/ai-liquidation?scenario=...` | *(Admin)* `ExpiryRiskIndex`, % chiết khấu xả hàng & `combo_recommendations` |
| | `GET /api/inventory/recommendations/combos?productIds=1,2` | Gợi ý sản phẩm thường xuất kèm (`Support`, `Confidence`, `Lift`) |
| | `POST /api/inventory/alerts/dispose` | *(Admin)* Tiêu hủy lô hàng đã hết hạn |
| **AI Feedback & Chatbot** | `POST /api/inventory/ai-feedback`, `GET /api/inventory/ai-feedback/stats` | Lưu và thống kê tỷ lệ chấp nhận đề xuất AI |
| | `POST /api/chat`, `GET /api/chat/overview` | Trợ lý AI Copilot có Database Grounding & 1-Click Draft |
| **Nghiệp vụ Kho** | `/api/inventory`, `/api/products`, `/api/suppliers`, `/api/locations`, `/api/imports`, `/api/exports`, `/api/users` | CRUD danh mục & quy trình duyệt phiếu nhập/xuất trừ tồn theo FEFO |

---

## 5. Giao diện Người dùng & Luồng Thao tác 1-Click

1. **Chuyển kịch bản tức thời (`ContextSimulatorBar`):** Trên thanh Header luôn có bộ chọn `Ổn định (x1.0)` / `Mùa mưa (+20%)` / `Cuối tuần (+35%)`. Khi chuyển đổi, toàn bộ Dashboard, `/dashboard/inventory`, `/dashboard/replenishments`, `/dashboard/alerts` và Chatbot tự động tính lại `Dynamic ROP`, `DTS`, điểm NCC và lời khuyên mùa vụ.
2. **Xem Top 48h & Độ tin cậy AI (`/dashboard`):** Bấm từng dòng sản phẩm nguy cơ 48h để xem đường dự phóng cạn kho 14 ngày và mở panel **XAI Trace** + **Backtesting & Acceptance Rate (%)**; bấm **Tạo phiếu nhập khẩn cấp 1-Click** để điền sẵn phiếu nhập.
3. **Chọn NCC tối ưu & Ghi nhận Feedback (`/dashboard/replenishments`):** Bấm **Gợi ý AI**, xem bảng xếp hạng `#1 / #2 / #3` cho từng sản phẩm, bấm chọn trực tiếp NCC muốn nhập (nếu chọn `#2/#3`, hệ thống tự ghi `MODIFIED`; nếu giữ `#1`, ghi `ACCEPTED`; nếu bấm **Bỏ qua**, ghi `REJECTED`).
4. **Xả hàng cận hạn kèm Combo (`/dashboard/alerts` & `/dashboard/exports/new`):** Ở tab **Sắp hết hạn**, bấm **AI Đề xuất Kịch bản Xả hàng**, sau đó bấm **Xả giảm X%** hoặc **Xả kèm Combo** để sang trang tạo phiếu xuất FEFO đã điền sẵn lô cận hạn + các món hay đi cùng. Ở trang tạo phiếu xuất bán (`SELL`), khi chọn sản phẩm bất kỳ, thanh **Market Basket** sẽ tự gợi ý thêm món đi kèm chỉ bằng 1 bấm **+ Thêm**.

---

## 6. Hướng dẫn Cài đặt & Chạy Local

### Yêu cầu môi trường
- **Node.js v18+**
- **PostgreSQL** (hoặc database miễn phí trên **Neon Cloud**)
- *(Tùy chọn)* `GEMINI_API_KEY` từ Google AI Studio (nếu bỏ trống, AI tự chạy chế độ Rule-based Fallback)

### Bước 1 — Clone repository

```bash
git clone https://github.com/LeVuHao/Warehouse-Management.git
cd Warehouse-Management
```

### Bước 2 — Cài đặt & Khởi chạy Backend (Port 5001)

```bash
cd backend
Copy-Item .env.example .env   # Linux/macOS: cp .env.example .env
# Mở .env điền DATABASE_URL, JWT_SECRET, JWT_REFRESH_SECRET (và GEMINI_API_KEY nếu có)

npm install
npx prisma generate
npx prisma db push            # Tạo cấu trúc bảng nếu DB mới hoàn toàn
npx prisma db seed            # Khởi tạo 4 users, 10 NCC, 8 kệ (4 zones), 30 SP FMCG
npm run db:seed-demo          # Khởi tạo lịch sử 30d combo, QC, cận hạn, nguy cơ 48h & feedback mẫu
npm run dev
```

### Bước 3 — Cài đặt & Khởi chạy Frontend (Port 3000)

Mở terminal mới:

```bash
cd frontend
Copy-Item .env.example .env   # Đảm bảo NEXT_PUBLIC_API_URL=http://localhost:5001/api
npm install
npm run dev
```

Truy cập: **http://localhost:3000**

### Tài khoản đăng nhập mặc định

| Vai trò | Tên đăng nhập | Mật khẩu | Ghi chú |
| :--- | :--- | :--- | :--- |
| Quản trị viên (Admin) | `admin` | `admin123` | Đầy đủ quyền AI Gợi ý, Xả hàng, Tiêu hủy & Phân quyền |
| Nhân viên kho (Staff) | `nhanvien1` | `nhanvien123` | Xem Dashboard, Tồn kho, Tạo phiếu nhập/xuất, Copilot |
| Nhân viên kho (Staff) | `nhanvien2` | `nhanvien123` | Tài khoản nhân viên kho |
| Nhân viên kho (Staff) | `huy123` | `nhanvien123` | Tài khoản nhân viên kho |

---

## 7. Kiểm thử tự động (Jest & ESLint) & Docker

### Chạy Unit Tests Backend
Kiểm tra logic xác thực số lượng nhập, tính toán `ExpiryRiskIndex`, chuyển đổi ngữ cảnh `RAINY_SEASON`, phân biệt `DRY_STOCKPILE` vs `HUMIDITY_SENSITIVE` và chấm điểm `rankSuppliersForProduct`:

```bash
cd backend
npm test
```
*Kết quả chuẩn: **12/12 test cases PASSED**.*

### Kiểm tra ESLint & Build Frontend

```bash
cd frontend
npx eslint src
npm run build
```

### Khởi chạy nhanh với Docker Compose

```bash
docker-compose up --build
```

---

## 8. Triển khai Production (Vercel / Render / Neon Cloud)

- **Database:** PostgreSQL trên **Neon Cloud** (`sslmode=require`). Bảng `ai_feedback_logs` và các SQL Views (`v_stock_balance`, `v_lot_stock`) được tự động khởi tạo khi backend boot qua `ensureStockViews.js`.
- **Backend (Render):** Root directory `backend/`, Build command `npm install && npm run build`, Start command `npm start`. Cấu hình `DATABASE_URL`, `JWT_SECRET`, `JWT_REFRESH_SECRET`, `CORS_ORIGIN` (domain Vercel không có dấu `/` cuối) và `GEMINI_API_KEY`.
- **Frontend (Vercel):** Root directory `frontend/`, cấu hình `NEXT_PUBLIC_API_URL` trỏ về `https://<backend-render-url>/api`.
- Xem chi tiết thêm trong [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md).
