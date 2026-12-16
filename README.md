# Smart WMS — Hệ thống Quản lý Kho Thông minh & Ra quyết định Bổ sung Hàng hóa Tự động

> **Đề tài môn Phát triển các Hệ thống Thông minh (PTIT TP.HCM)**  
> **Giảng viên hướng dẫn:** ThS. Nguyễn Ngọc Duy  
> **Repository chính:** [`LeVuHao/Warehouse-Management`](https://github.com/LeVuHao/Warehouse-Management) (đồng bộ trên nhánh `test` và `main`)  
> **Triển khai Online:** Frontend Vercel (`https://quan-ly-kho-hang-vnqv.vercel.app`) · Backend Render (`https://wms-backend-fsyd.onrender.com`) · DB Neon PostgreSQL

Hệ thống **Smart WMS** tập trung chuyên sâu vào **quản lý tồn kho thông minh và khuyến nghị vận hành kho nội bộ** theo mô hình **một vai trò thống nhất (`admin` — Quản lý kiêm Vận hành kho)**. Toàn bộ quy trình vận hành kho (tạo phiếu nhập, xác nhận hàng về, kiểm nhận QC + QR Code, xuất kho FEFO, trả hàng NCC) được hợp nhất cho tài khoản `admin` thực hiện xuyên suốt, giúp giảm thao tác dư thừa khi vận hành/demo và dồn trọng tâm vào các động cơ AI hỗ trợ ra quyết định.

Hệ thống kết hợp **Mô hình chuỗi thời gian (`WMA + Trend` & `Holt Double Exp`) + `Dynamic ROP`**, **Học tham số thích nghi có điều chuẩn L2 (`Online Pairwise Logistic Regression`)**, **Động cơ tự ra quyết định (`AUTO_ORDER` / `HOLD_ORDER` / `SUGGEST_APPROVAL`)** và **Gemini LLM (`gemini-3-flash-preview` / `gemini-flash-latest`) được dạy chuyên biệt theo miền kho kèm `Rule-based Fallback` tất định**.

---

## 0. Mô hình Một Vai trò Thống nhất (`admin` — Quản lý kho)

Để siết chặt phạm vi và tập trung vào bài toán AI kho vận, hệ thống hợp nhất toàn bộ nghiệp vụ về tài khoản duy nhất **`admin`** (`admin` / `admin123`):
- **Nghiệp vụ vận hành kho:** Khởi tạo phiếu nhập (`IN_TRANSIT`), xác nhận hàng về (`ARRIVED`), kiểm nhận chất lượng QC đạt/loại (`INSPECTING` → `COMPLETED`), gán mã lô & HSD, quét QR Code, chỉnh tay HSD từng lô và `%` giảm giá xả hàng, tạo phiếu xuất kho FEFO (`SELL` / `RETURN`), quản lý danh mục (**22 sản phẩm đóng gói FMCG thuộc 3 nhóm hàng có vòng đời từ 4 tháng trở lên**, **6 kệ / 3 Zones** trong bảng `locations`) và **9 nhà cung cấp**.
- **Nghiệp vụ chiến lược & AI hỗ trợ quyết định:** Theo dõi hồ sơ trọng số học bằng L2 (`Learned Warehouse Profile`), xem xếp hạng NCC đa tiêu chí `[0..100]`, kích hoạt AI tự ra quyết định (`AUTO_ORDER`), giám sát lệnh tự hoãn chống đặt trùng (`HOLD_ORDER`), kiểm chứng mô hình (`MAE`, `RMSE`, `WAPE`) và xử lý lô cận hạn FEFO (`DISCOUNT` / `RETURN` / `DISPOSE`).

---

## 1. Trọng tâm Kiến trúc AI (5 Lớp Xử lý Kho)

```text
[Lịch sử Xuất/Nhập 30 ngày + Tồn Kệ (locations) + Lô Cận Date + Hàng Đang Về (IN_TRANSIT)]
                                  │
                                  ▼
  1. Learned Warehouse Profile (Online Pairwise Logistic Regression + L2 trên ai_feedback_logs)
                                  │
                                  ▼
  2. Demand, Dynamic ROP & Benchmarks (WMA+Trend, Holt alpha/beta, ROP_dynamic, ShelfCap, Incoming)
                                  │
                                  ▼
  3. Multi-Criteria Supplier Ranking (4 tiêu chí [0..100]: Price, Effective LT, QC Rate, Distance)
                                  │
                                  ▼
  4. Autonomous Decision Engine (AUTO_ORDER / HOLD_ORDER / SUGGEST_APPROVAL)
                                  │
                                  ▼
  5. Domain-Trained Gemini (System Instruction + Dynamic Few-Shot + Guardrails) & Fallback
```

### 1.1. Học hồ sơ ưu tiên kho bằng Online Pairwise Logistic Regression + L2 (`Learned Warehouse Profile`)
Hàm `computePreferencesFromLogs()` và `learnWarehousePreferences()` phân tích tối đa `100` bản ghi phản hồi gần nhất trong bảng `ai_feedback_logs` (`ACCEPTED`, `MODIFIED`, `REJECTED`, `AUTO_EXECUTED`):
- **Tối ưu trọng số Giá vs Tốc độ bằng Online Pairwise Logistic Regression + L2 Regularization:**
  - Chuyển đổi từng thao tác `MODIFIED` (`±1.5`) và `ACCEPTED` (`±0.6`) thành mẫu so sánh cặp `(dxSpeed, dxPrice)` và chạy `12` vòng Gradient Ascent (`learning_rate = 0.08`, hệ số phạt `l2_lambda = 0.05`) để cực đại hóa log-likelihood (đo lường qua hàm mất mát `training_loss_bce`), tránh overfit trên tập mẫu nhỏ.
  - Tính độ lệch thuần `speed_bias ∈ [-0.10, +0.12]`, kẹp `speed ∈ [0.15, 0.52]`, `price ∈ [0.15, 0.55]`, giữ `quality = 0.20` và `distance = 0.13` (`normal`) / `0.15` (`urgent`) sao cho tổng 4 trọng số luôn bằng `1.0`.
- **Học hệ số điều chỉnh số lượng (`order_qty_bias`):** Kẹp từng tỷ lệ `final_value / recommended_value` trong `[0.65, 1.40]` đối với các phản hồi bổ sung hàng (`REPLENISH`), sau đó tính trung bình cộng và giới hạn trong `[0.80, 1.25]` để hiệu chỉnh lượng đặt sát thói quen thực tế của thủ kho.

### 1.2. Dự báo Nhu cầu, Đối chứng Holt (`α, β`), Dynamic ROP & Ràng buộc Kho
- **Tốc độ tiêu thụ có trọng số (`getProductWeightedVelocityMap`):**
  $$\text{WMA}(30\text{d}) = \left(0.5 \times \overline{D}_{7\text{d}} + 0.3 \times \overline{D}_{8-15\text{d}} + 0.2 \times \overline{D}_{16-30\text{d}}\right) \times \text{TrendFactor}$$
  trong đó $\text{TrendFactor} = \text{clamp}(\overline{D}_{7\text{d}} / \overline{D}_{15\text{d}}, 0.75, 1.35)$ (hoặc `1.15` nếu chưa có xuất trước đó nhưng 7 ngày gần nhất có xuất; fallback `max(0.5, min_stock / 15)` khi chưa có lịch sử xuất). Sau đó nhân với hệ số kịch bản (`NORMAL`, `RAINY_SEASON`, `WEEKEND_PEAK`) theo vai trò bảo quản sản phẩm (`DRY_STOCKPILE`, `HUMIDITY_SENSITIVE`, `STANDARD`) để ra `daily_demand_adj`.
- **Kiểm chứng Hold-out 23d / 7d & Mô hình `Holt Double Exponential Smoothing` (`holtDoubleExpForecast`):**
  Hàm `evaluateForecastModel()` đối chứng trực tiếp 4 mô hình trên tập dữ liệu thực (`n = 11` SKU trên Neon PostgreSQL):
  - `SMA 23 ngày (Baseline)`: `MAE = 1.98`, `RMSE = 2.14`, `WAPE = 70.6%`
  - `WMA (0.65 / 0.35)`: `MAE = 1.90`, `RMSE = 2.06`, `WAPE = 67.8%` (`MAPE = 66.3%`)
  - `WMA + TrendFactor`: `MAE = 1.80`, `RMSE = 1.97`, `WAPE = 64.3%`
  - `Holt Double Exp (Grid alpha, beta)`: `MAE = 0.89`, `RMSE = 1.15`, `WAPE = 31.7%`
- **Điểm đặt hàng lại động (`Dynamic ROP`):**
  $$\text{SafetyStock}_{\text{dynamic}} = \left\lceil \text{min\_stock} \times 0.4 \times \text{safetyFactor} \right\rceil$$
  $$\text{ROP}_{\text{dynamic}} = \left\lceil \text{daily\_demand\_adj} \times \text{effective\_lead\_time} + \text{SafetyStock}_{\text{dynamic}} \right\rceil$$
- **Chống đặt trùng hàng đang về (`getIncomingStockMap`):** Cộng tồn đang vận chuyển từ các phiếu `ImportReceipt` ở trạng thái `IN_TRANSIT`, `ARRIVED`, `INSPECTING`, `PENDING_APPROVAL` vào `effective_stock = current_stock + incoming_stock`.
- **Giới hạn sức chứa kệ (`getZoneShelfCapacityMap`):** Truy vấn trực tiếp bảng `locations` (`max_capacity - current_occupied`) theo từng `zone` tương ứng `category` để chặn đặt vượt sức chứa vật lý của kệ.
- **Lượng đặt mục tiêu & nhãn lập trường (`quantity_stance`):**
  - Chu kỳ phủ hàng (`targetDaysCover`): **`5` ngày** cho nhóm `HUMIDITY_SENSITIVE` vào mùa mưa (`BUY_LESS` — chia nhỏ lô giảm ẩm mốc), **`14` ngày** cho nhóm `DRY_STOCKPILE` vào mùa mưa (`BUY_MORE`), và **`10` ngày** cho vận hành chuẩn (`BUY_STANDARD`).
  - `BUY_NONE`: Khi AI quyết định tạm hoãn (`HOLD_ORDER`).

### 1.3. Chấm điểm & Xếp hạng Nhà cung cấp Đa tiêu chí (`rankSuppliersForProduct`)
So sánh các nhà cung cấp liên kết với SKU qua bảng `supplier_product_prices` trên thang `[0..100]` theo **4 trục tiêu chí** sử dụng trực tiếp bộ trọng số đã học (`learned_urgent_weights` khi nguy cấp/mùa mưa/cuối tuần hoặc `learned_normal_weights` khi ổn định):
1. **Đơn giá hợp đồng (`price_score`):** Chuẩn hóa theo tỷ lệ `minPrice / price × 100`.
2. **Tốc độ giao hàng hiệu chỉnh (`speed_score`):** Dựa trên `effective_lead_time = base_lead_time × weatherMultiplier × distanceMultiplier`.
3. **Chất lượng QC lịch sử (`quality_score`):** Tỷ lệ `accepted_quantity / received_quantity` từ các phiếu nhập `COMPLETED` (mặc định `0.95` nếu chưa có lịch sử).
4. **Cự ly địa lý (`distance_score`):** Hàm phạt tuyến tính theo `distance_km` từ kho đến NCC.

### 1.4. Hệ thống Tự ra Quyết định (`evaluateAutonomousDecision` & `executeAutonomousReplenishments`)
Mỗi SKU đi qua 3 chế độ `decision_mode`:
1. **`HOLD_ORDER` (Tạm hoãn đặt hàng):** Kích hoạt khi `incomingStock > 0 && currentStock + incomingStock > dynamicROP`, hoặc sức chứa kệ Zone đã đầy (`shelfFreeCapacity <= 0`), hoặc nhu cầu tiêu thụ quá chậm (`dailyDemandAdj <= 0.15 && currentStock > 0`).
2. **`AUTO_ORDER` (Tự động khởi tạo phiếu nhập `IN_TRANSIT` gắn nhãn `[AI-AUTO]`):** Kích hoạt khi `incomingStock === 0`, NCC `#1` đạt điểm `>= 82/100`, kệ còn đủ chỗ và thỏa mãn 1 trong 2 nhánh:
   - **Đệm Mùa mưa 10% (`RAINY_10PCT_BUFFER`):** Ở kịch bản `RAINY_SEASON`, nhóm `DRY_STOCKPILE` (*Thực phẩm khô và Nhu yếu phẩm*) có tồn `<= 20%` lần nhập `COMPLETED` gần nhất → tự động đặt **`max(1, round(0.10 × last_import_qty))`** để duy trì nguồn hàng dự phòng (sau đó chủ kho kiểm tra QC và có thể nhập thêm thủ công).
   - **Bổ sung khẩn cấp (`CRITICAL_STOCKOUT`):** Hàng cạn hoặc nguy cấp (`currentStock === 0 || daysToStockout <= 1.2`) và không thuộc nhóm nhạy độ ẩm (`HUMIDITY_SENSITIVE`).
   - Có **khóa chống trùng 12 giờ**: không tự sinh đơn trùng nếu đã có phiếu `[AI-AUTO]` cho cùng NCC trong 12 giờ gần nhất.
3. **`SUGGEST_APPROVAL` (Đề xuất thủ kho duyệt 1-Click):** Các mặt hàng dưới ngưỡng an toàn còn lại trình kèm `xai_trace` để `admin` duyệt tạo phiếu trong 1 click.

### 1.5. Giám sát Hạn dùng FEFO & Giảm giá theo Vòng đời HSD (`computeExpiryRiskIndex`, `computeExpiryDiscountRule`)
- Tính **`ExpiryRiskIndex`** cho từng lô hàng còn tồn khả dụng (`v_lot_stock.available_lot_stock > 0`):
  $$\text{DaysNeeded} = \frac{\text{available\_lot\_stock}}{\max(D,\ 0.05)}, \quad \text{BaseScore} = \text{clamp}\left(\frac{\text{DaysNeeded}/\text{DaysLeft} - 0.5}{2.5},\ 0,\ 1\right)$$
  Cộng thêm hệ số phạt `+0.15` trong mùa mưa cho nhóm nhạy độ ẩm (`HUMIDITY_SENSITIVE`) để phân loại `CRITICAL / HIGH / MEDIUM / LOW`.
- Phân tầng chính sách theo tổng vòng đời lô (`total_shelf_life_days = expiry_date - mfg_date`):
  - **Hàng dài hạn (`>= 300 ngày` / `>= 10 tháng`):** Còn `31–90 ngày` (~3 tháng cuối) tự đề xuất giảm nhẹ **`5%`** (vd thùng sữa UHT 500.000đ giảm 25.000đ); sát hạn hơn nâng dần lên `15%` (`16–30d`), `30%` (`8–15d`), `40%` (`1–7d`).
  - **Hàng ngắn hạn (`< 300 ngày` / `< 10 tháng`):** Nhóm nhạy cảm (bánh quy 5 tháng, snack 4 tháng) áp mã `OWNER_DECIDE` — **để chủ kho chủ động quyết định `%` giảm giá** trực tiếp trên giao diện `/dashboard/alerts`.
  - **Đã quá hạn (`<= 0 ngày`):** Gắn `DISPOSE`, khóa xuất bán và yêu cầu tiêu hủy.
  - Hỗ trợ **chỉnh tay HSD từng lô (`PATCH /api/inventory/lots/:detailId/expiry`)** và **chỉnh tay `%` giảm giá** trước khi tạo phiếu xuất xả / trả NCC.

### 1.6. Dạy Gemini theo miền kho (`System Instruction` + `Dynamic Few-Shot` + `Guardrails`)
- **Chuỗi model chủ động (`GEMINI_MODEL_CHAIN`):** Ưu tiên lần lượt `process.env.GEMINI_MODEL` → `gemini-3-flash-preview` → `gemini-flash-latest` → `gemini-flash-lite-latest`, đảm bảo hoạt động ổn định trước thay đổi vòng đời model của Google API.
- **System Instruction & Dynamic Few-Shot (`gemini.service.js`, `chatAgent.service.js`):** Tách `WAREHOUSE_SYSTEM_INSTRUCTION` / `FEFO_SYSTEM_INSTRUCTION` chuyên ngành kho FMCG (`temperature = 0.15`, `responseMimeType: 'application/json'`), nạp trực tiếp tối đa 4 tiền lệ `MODIFIED` / `ACCEPTED` gần nhất từ `ai_feedback_logs` (`buildFewShotExamples`) làm Few-Shot Learning trước khi yêu cầu Gemini tự suy luận 3 bước (`reasoning_steps`), chọn NCC hợp lệ (`chosen_supplier_name`) và chấm độ tin cậy (`confidence`).
- **Tầng Guardrail vật lý & chịu lỗi:** Hàm `applyReplenishmentGuardrails()` và `applyExpiryGuardrails()` khóa chặt ràng buộc kho (`HOLD_ORDER = 0`, trần `shelf_free_capacity`, cấm bịa tên NCC ngoài danh sách, khóa `% = 0` cho nhóm `< 10 tháng` và `DISPOSE` cho hàng hết hạn). Khi thiếu/lỗi `GEMINI_API_KEY`, hệ thống tự chuyển về `rule-based-fallback` bảo toàn 100% logic.

---

## 2. Cấu trúc Thư mục & API Trọng tâm

- **Tài khoản đăng nhập mặc định:** `admin` / `admin123` (vai trò thống nhất Quản lý kiêm Vận hành kho).
- **Địa chỉ Local:** Frontend `http://localhost:3000` kết nối Backend `http://localhost:5001/api`.

```text
wms-logistics-system/
├── backend/
│   ├── server.js                              # Express + Socket.IO server (cổng mặc định 5001)
│   ├── controllers/
│   │   ├── inventoryController.js             # AI Forecast, Replenishment, Autonomous, FEFO Alerts, Feedback
│   │   └── chatController.js                  # Endpoint AI Warehouse Copilot
│   ├── routes/
│   │   ├── inventoryRoutes.js                 # Định tuyến /api/inventory/*
│   │   └── chatRoutes.js                      # Định tuyến /api/chat
│   ├── services/
│   │   ├── inventoryForecastService.js        # L2 Learning, WMA+Trend, Holt, Dynamic ROP, Ranking, Autonomous, FEFO
│   │   ├── gemini.service.js                  # Gemini System Instruction + Dynamic Few-Shot + Guardrails
│   │   └── chatAgent.service.js               # AI Warehouse Copilot tra cứu PostgreSQL thời gian thực
│   ├── prisma/
│   │   ├── schema.prisma                      # Neon PostgreSQL Schema (role mặc định: admin)
│   │   ├── seed.js                            # Seed 1 tài khoản admin, 22 SP (3 nhóm), 9 NCC, 6 kệ / 3 Zones
│   │   └── seed_demo_ai.js                    # Seed lịch sử xuất/nhập, PN_IN_TRANSIT_01 & ai_feedback_logs
│   └── __tests__/stockValidation.test.js      # Bộ Unit Test Jest (22/22 test cases)
└── frontend/
    └── src/
        ├── lib/api.js                         # Axios client (mặc định http://localhost:5001/api) + JWT refresh
        ├── components/
        │   ├── AICopilotWidget.jsx            # Khung AI Copilot kèm Radar Thời tiết & Nút 1-Click
        │   ├── ContextSimulatorBar.jsx        # Thanh chuyển kịch bản (Ổn định / Mùa mưa / Cuối tuần)
        │   └── dashboard/DynamicForecastWidget.js  # Widget Tự quyết định AI, L2, Holt Benchmark & Runout
        └── app/dashboard/
            ├── layout.js                      # Sidebar thống nhất cho Admin
            ├── page.js & DashboardClient.js   # Tổng quan kho, Ngữ cảnh mùa vụ, Backtest & XAI Trace
            ├── replenishments/page.js         # Trung tâm Bổ sung Hàng, Top-3 NCC & Chain-of-Thought Gemini
            ├── alerts/page.js                 # Giám sát Hạn dùng FEFO, chỉnh tay % giảm & chỉnh tay HSD lô
            ├── imports/ & imports/[id]/       # Luồng Nhập kho: IN_TRANSIT -> ARRIVED -> QC -> COMPLETED
            ├── exports/ & exports/new/        # Tạo phiếu Xuất kho & Trả NCC chuẩn FEFO
            └── inventory/, products/, suppliers/, users/, profile/
```

### Nhóm API AI Trọng tâm
| Method | Endpoint | Chức năng |
| :--- | :--- | :--- |
| `GET` | `/api/inventory/replenishments/suggestions` | Cảnh báo thiếu hàng, `learned_profile`, `incoming_stock`, `shelf_free_capacity`, Top NCC & `decision_mode` |
| `GET` | `/api/inventory/replenishments/ai-suggest` | Gọi Gemini chuỗi model active (kèm Few-Shot + Guardrails + Fallback) giải thích lý do chọn NCC & lượng đặt |
| `POST` | `/api/inventory/ai-autonomous/run` | Chạy Engine tự ra quyết định: tự tạo `ImportReceipt` `IN_TRANSIT` cho mặt hàng `AUTO_ORDER` |
| `GET` | `/api/inventory/ai-autonomous/logs` | Xem nhật ký các quyết định tự động `AUTO_EXECUTED` gần nhất |
| `GET` | `/api/inventory/alerts/ai-liquidation` | Đề xuất xử lý lô cận date / hết hạn theo FEFO, quy tắc 10 tháng & suy luận Gemini |
| `GET` | `/api/inventory/forecast/risk-48h` | Danh sách sản phẩm nguy cơ cạn kho trong 48 giờ (`DTS <= 2`) |
| `GET` | `/api/inventory/forecast/runout` | Dự báo chuỗi thời gian cạn kho 14 ngày & `XAI Trace` |
| `GET` | `/api/inventory/forecast/backtest` | Đánh giá mô hình dự báo qua `MAE`, `RMSE`, `WAPE`, `MAPE` và đối chứng 4 mô hình (`SMA`, `WMA`, `WMA+Trend`, `Holt`) |
| `POST` / `GET` | `/api/inventory/ai-feedback` · `/ai-feedback/stats` | Ghi nhận phản hồi quản lý kho và thống kê tỷ lệ chấp nhận / tự động |
| `PATCH` | `/api/inventory/lots/:detailId/expiry` | Chủ kho chỉnh tay ngày hết hạn (`expiry_date`) của từng lô hàng |
| `POST` | `/api/chat` | Chatbot AI Warehouse Copilot hỏi đáp vận hành kho nội bộ theo PostgreSQL thật |

---

## 3. Hướng dẫn Cài đặt & Kiểm thử Local

### Backend (`Node.js` + `Express` + `Prisma` + `Neon PostgreSQL`)
Đảm bảo file `backend/.env` đã có `DATABASE_URL`, `JWT_SECRET`, `PORT=5001` và `GEMINI_API_KEY` (tùy chọn `GEMINI_MODEL` nếu muốn ghim model cụ thể; nếu bỏ trống key hệ thống vẫn chạy đầy đủ bằng `Rule-based Fallback`).
```bash
cd backend
npm install
npx prisma generate
npx prisma db seed
npm run db:seed-demo
npm test        # Chạy Jest Unit Test (22/22 tests trong __tests__/stockValidation.test.js)
npm run dev
```

### Frontend (`Next.js 16` + `Tailwind CSS`)
Đảm bảo `frontend/.env.local` (nếu cấu hình riêng) trỏ `NEXT_PUBLIC_API_URL=http://localhost:5001/api`.
```bash
cd frontend
npm install
npx eslint src/components/AICopilotWidget.jsx src/components/dashboard/DynamicForecastWidget.js src/app/dashboard/page.js src/app/dashboard/replenishments/page.js src/app/dashboard/alerts/page.js
npm run build
npm run dev
```
