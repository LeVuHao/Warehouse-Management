# Smart WMS — Hệ thống Quản lý Kho Thông minh & Ra quyết định Bổ sung Hàng hóa Tự động

> **Đề tài môn Học Các Hệ Thống Thông Minh (PTIT TP.HCM)**  
> **Giảng viên hướng dẫn:** ThS. Nguyễn Ngọc Duy  
> **Repository chính:** `LeVuHao/Warehouse-Management` (đồng bộ trên nhánh `main` và `test`)

Hệ thống **Smart WMS** tập trung chuyên sâu vào **quản lý tồn kho thông minh và khuyến nghị vận hành kho nội bộ** theo mô hình **một vai trò thống nhất (`admin` — Quản lý kiêm Vận hành kho)**. Toàn bộ quy trình vận hành kho (tạo phiếu nhập, xác nhận hàng về, kiểm nhận QC + QR Code, xuất kho FEFO, trả hàng NCC) được gộp trực tiếp cho `admin` thực hiện xuyên suốt, giúp loại bỏ độ trễ phân vai khi demo/vận hành, đồng thời dồn trọng tâm vào các động cơ AI giảm tải thao tác thủ công.

Hệ thống kết hợp **Mô hình toán học kho vận**, **Học tham số thích nghi từ lịch sử kho (`ai_feedback_logs`)**, **Động cơ tự ra quyết định (`AUTO_ORDER` / `HOLD_ORDER` / `SUGGEST_APPROVAL`)** và **Gemini LLM được cá nhân hóa ngữ cảnh kho**.

---

## 0. Mô hình Một Vai trò Thống nhất (`admin` — Quản lý kho)

Để tối giản quy trình và tập trung vào bài toán AI kho vận, hệ thống hợp nhất toàn bộ nghiệp vụ về tài khoản duy nhất **`admin`** (`admin` / `admin123`):
- **Nghiệp vụ vận hành kho (thừa hưởng toàn bộ tác vụ kho hàng ngày):** Khởi tạo phiếu nhập (`IN_TRANSIT`), xác nhận hàng về (`ARRIVED`), trực tiếp kiểm nhận chất lượng QC đạt/loại, gán mã lô & HSD, quét QR Code (`INSPECTING` → `COMPLETED`), chỉnh tay HSD từng lô và `%` giảm giá xả hàng, tạo phiếu xuất kho FEFO (`SELL` / `RETURN`), quản lý sản phẩm (**22 sản phẩm đóng gói thuộc 3 nhóm hàng có HSD tối thiểu 3–4 tháng**, **6 kệ/3 Zones**) và **9 nhà cung cấp**.
- **Nghiệp vụ chiến lược & AI giảm tải thủ công:** Theo dõi hồ sơ trọng số đã học (`Learned Warehouse Profile`), xem xếp hạng NCC đa tiêu chí, kích hoạt tự động đặt hàng (`AUTO_ORDER`), giám sát lệnh tạm hoãn chống trùng (`HOLD_ORDER`) và xử lý lô cận hạn FEFO (`RETURN` / `DISCOUNT` / `DISPOSE`).

---

## 1. Trọng tâm Kiến trúc AI (5 Lớp Xử lý Kho)

```text
[Lịch sử Xuất/Nhập + Trạng thái Kệ + Lô Cận Date + Hàng Đang Về (IN_TRANSIT)]
                                  │
                                  ▼
  1. Learned Warehouse Profile (ai_feedback_logs -> Trọng số Speed/Cost + Qty Bias)
                                  │
                                  ▼
  2. Supply, Demand & Capacity Constraints (D_weighted, ROP_dynamic, Shelf Cap, Incoming Stock)
                                  │
                                  ▼
  3. Multi-Criteria Supplier Ranking (Chọn NCC tối ưu theo Lead Time, Lỗi, Giá, Khoảng cách)
                                  │
                                  ▼
  4. Autonomous Decision Engine (AUTO_ORDER / HOLD_ORDER / SUGGEST_APPROVAL)
                                  │
                                  ▼
  5. Personalized Gemini LLM & Warehouse Copilot (Giải thích XAI + Fallback tất định)
```

### 1.1. Học hồ sơ ưu tiên kho (`Learned Warehouse Profile`)
- Hàm `computePreferencesFromLogs()` và `learnWarehousePreferences()` phân tích lịch sử thao tác trong bảng `ai_feedback_logs` (`ACCEPTED`, `MODIFIED`, `REJECTED`, `AUTO_EXECUTED`):
  - **Cập nhật trọng số ưu tiên NCC:** Khi quản lý chọn/sửa sang NCC có điểm giao nhanh (`faster`/`urgent`) hoặc NCC giá rẻ (`cheaper`), hệ thống điều chỉnh bộ trọng số `learned_normal_weights` và `learned_urgent_weights` (cộng hưởng tối đa `±0.14` trên trục Speed–Cost, chuẩn hóa tổng trọng số = `1.0`).
  - **Học hệ số điều chỉnh số lượng (`order_qty_bias`):** Tính tỷ lệ `actual_qty / suggested_qty` trên các phiếu đã duyệt/chỉnh sửa (giới hạn trong `[0.75, 1.35]`) để hiệu chỉnh lượng đặt gợi ý sát thói quen nhập hàng thực tế của thủ kho.

### 1.2. Ràng buộc Nguồn cung, Đầu ra & Sức chứa kệ ("Mua nhiều hay ít")
- **Tốc độ tiêu thụ có trọng số (`D_weighted`):** Kết hợp 70% trung bình xuất 7 ngày gần nhất và 30% trung bình 30 ngày, nhân với hệ số kịch bản (`NORMAL`, `RAINY_SEASON`, `WEEKEND_PEAK`).
- **Điểm đặt hàng lại động (`ROP_dynamic`):**
  $$ROP_{\text{dynamic}} = D_{\text{weighted}} \times (\text{LeadTime} \times f_{\text{weather}}) + Z \cdot \sigma \cdot \sqrt{\text{LeadTime} \times f_{\text{weather}}}$$
- **Chống đặt trùng hàng đang về (`getIncomingStockMap`):** Cộng tồn kho đang về từ các phiếu `ImportReceipt` ở trạng thái `IN_TRANSIT`, `ARRIVED`, `INSPECTING`, `PENDING_APPROVAL` vào `effective_stock = current_stock + incoming_stock`.
- **Giới hạn sức chứa kệ (`getZoneShelfCapacityMap`):** Truy vấn sức chứa còn trống (`capacity - current_qty`) của khu vực kệ (`StorageZone`) tương ứng nhóm hàng để chặn đặt vượt sức chứa vật lý của kho.
- **Nhãn lượng đặt theo ngữ cảnh (`quantity_stance_label`):**
  - `HOLD_NO_ORDER`: Đã có hàng đang về đủ phủ $ROP_{\text{dynamic}}$, hoặc kệ đầy, hoặc sức mua gần như bằng 0.
  - `BUY_MORE_STOCKPILE`: Mặt hàng đồ khô dự trữ mùa mưa (mì, gạo, gia vị...) khi tồn xuống `<= 20%` lần nhập gần nhất sẽ tự động nhập đệm **`10% × lần nhập gần nhất`** (vd nhập 100 thì tự nhập 10, sau đó chủ kho kiểm tra và có thể nhập thêm thủ công).
  - `BUY_LESS_SHORT_CYCLE`: Mặt hàng nhạy cảm độ ẩm (bánh quy, snack, đường) mùa mưa chuyển sang **nhập ít theo chu kỳ ngắn 5 ngày** để giảm rủi ro ẩm mốc.
  - `BUY_STANDARD_CYCLE`: Chu kỳ bổ sung chuẩn theo $ROP$ và giới hạn sức chứa kệ.

### 1.3. Chấm điểm & Chọn Nhà cung cấp Tối ưu (`rankSuppliersForProduct`)
So sánh các nhà cung cấp đang liên kết qua `supplier_product_prices` theo các tiêu chí chuẩn hóa:
1. Thời gian giao hàng thực tế (`Lead Time` có nhân hệ số chậm trễ mùa mưa),
2. Tỷ lệ lỗi lịch sử (`Defect Rate`),
3. Đơn giá nhập (`Unit Cost`),
4. Khoảng cách địa lý (`Distance km`) & Độ tin cậy (`Reliability`).

Áp dụng trực tiếp bộ trọng số đã học (`learned_normal_weights` / `learned_urgent_weights`) để xếp hạng Top nhà cung cấp cho từng SKU.

### 1.4. Hệ thống Tự ra Quyết định (`evaluateAutonomousDecision` & `executeAutonomousReplenishments`)
Mỗi sản phẩm đi qua 3 nhánh quyết định tự động:
1. **`AUTO_ORDER` (Tự động tạo phiếu nhập `IN_TRANSIT`):** Kích hoạt theo 1 trong 2 nhánh:
   - **Đệm Mùa mưa 10% (`RAINY_10PCT_BUFFER`):** Khi ở kịch bản `RAINY_SEASON`, nhóm `DRY_STOCKPILE` có tồn `<= 20%` lần nhập gần nhất, `incoming_stock === 0`, NCC #1 `>= 82` điểm và kệ còn chỗ → tự đặt **`10% × last_import_qty`** (chủ kho kiểm tra & nhập bổ sung thủ công nếu cần).
   - **Bổ sung khẩn cấp (`CRITICAL_STOCKOUT`):** Mức rủi ro `CRITICAL` (`daysToStockout <= 1.2` hoặc tồn = 0), `incoming_stock === 0`, NCC #1 `>= 82` điểm, kệ còn chỗ và không thuộc nhóm nhạy ẩm.
   - Cơ chế chống trùng lặp 12 giờ (`[AI-AUTO]`): không tự sinh phiếu lặp lại nếu đã có phiếu tự động cho NCC này trong 12 giờ qua.
2. **`HOLD_ORDER` (Tạm hoãn đặt hàng):** Kích hoạt khi `incoming_stock` đã đủ phủ $ROP_{\text{dynamic}}$, kệ chứa đầy (`shelf_free_capacity <= 0`), hoặc nhu cầu gần như bằng 0.
3. **`SUGGEST_APPROVAL` (Đề xuất thủ kho duyệt 1-Click):** Các trường hợp cần người quản lý xem xét (`LOW`/`CRITICAL` nhưng chưa đủ điều kiện tự động đặt).

### 1.5. Cá nhân hóa Gemini LLM & Dự phòng Tất định
- **Prompt cá nhân hóa (`gemini.service.js`, `chatAgent.service.js`):** Truyền trực tiếp `learned_summary`, `order_qty_bias`, bộ trọng số đã học, `incoming_stock`, `shelf_free_capacity`, 2 nhà cung cấp cạnh tranh hàng đầu và quyết định tự động (`AUTO_ORDER`/`HOLD_ORDER`) vào prompt Gemini (nhiệt độ thấp `0.2`, trả JSON cấu trúc chặt chẽ).
- **Trợ lý AI Warehouse Copilot:** Trả lời truy vấn tồn kho, lô cận hạn FEFO, tiến độ hàng đang về, lý do AI tạm hoãn hay tự động đặt hàng trong phạm vi vận hành kho nội bộ.

### 1.6. Giám sát Hạn dùng FEFO & Giảm giá theo Vòng đời HSD (`computeExpiryRiskIndex`, `computeExpiryDiscountRule`)
- Tính `ExpiryRiskIndex` cho từng lô hàng còn tồn (`ImportDetail` còn `available_lot_stock > 0`) và phân tầng theo tổng vòng đời `HSD - NSX`:
  - **Hàng dài hạn (`>= 10 tháng` / `>= 300 ngày`):** Còn `31–90` ngày (~3 tháng) tự đề xuất giảm nhẹ **`5%`** (vd thùng sữa 500.000đ giảm 25.000đ); sát hạn hơn nâng dần lên `15%` (`16–30d`), `30%` (`8–15d`), `40%` (`1–7d`).
  - **Hàng ngắn hạn (`< 10 tháng` / `3–9 tháng`):** Nhóm nhạy cảm (bánh quy, snack...) **để chủ kho chủ động nhập/quyết định `%` giảm** trực tiếp trên giao diện `/dashboard/alerts` (không tự áp mức 5% ở mốc 90 ngày).
  - **Hết hạn (`<= 0` ngày):** Khóa xuất bán và chuyển sang **`DISPOSE`** (Tiêu hủy).
  - Hỗ trợ **chỉnh tay HSD từng lô (`PATCH /api/inventory/lots/:detailId/expiry`)** và **chỉnh tay `%` giảm giá** trước khi tạo phiếu xuất xả / trả NCC (`RETURN` / `SELL`).

---

## 2. Cấu trúc Thư mục & Endpoints Chính

- **Tài khoản đăng nhập mặc định:** `admin` / `admin123` (vai trò duy nhất Quản lý kiêm Vận hành kho).
- **Trình duyệt:** `http://localhost:3000` (Frontend kết nối Backend tại `http://localhost:5001/api`).

```text
wms-logistics-system/
├── backend/
│   ├── controllers/inventoryController.js   # API AI Forecast, Replenishment, Autonomous, Liquidation
│   ├── routes/inventoryRoutes.js            # Định tuyến API /api/inventory/*
│   ├── services/
│   │   ├── inventoryForecastService.js      # Thuật toán ROP, Learning, Supplier Ranking, Autonomous Engine
│   │   ├── gemini.service.js                # Cá nhân hóa Gemini LLM cho Bổ sung & FEFO (kèm Fallback)
│   │   └── chatAgent.service.js             # AI Warehouse Copilot Chat Service
│   ├── prisma/
│   │   ├── schema.prisma                    # Neon PostgreSQL Schema (role mặc định: admin)
│   │   ├── seed.js                          # Seed 1 tài khoản admin, 22 SP (3 nhóm), 9 NCC, 6 kệ/3 Zones
│   │   └── seed_demo_ai.js                  # Seed lịch sử 4 tháng, PN_IN_TRANSIT_01 & ai_feedback_logs
│   └── __tests__/stockValidation.test.js    # Bộ Unit Test Jest (18/18 test cases)
└── frontend/
    └── src/
        ├── components/dashboard/DynamicForecastWidget.js  # Widget Tự quyết định AI, Trọng số đã học & Runout
        └── app/dashboard/
            ├── layout.js                    # Sidebar thống nhất cho Admin (kho + AI, bỏ phân vai staff)
            ├── imports/[id]/page.js         # Luồng Nhập kho liền mạch: Hàng về -> QC -> Hoàn tất
            ├── replenishments/page.js       # Trung tâm Bổ sung Hàng & Cá nhân hóa NCC
            ├── alerts/page.js               # Giám sát Hạn dùng FEFO, chỉnh tay % giảm & chỉnh tay HSD lô
            ├── exports/new/page.js          # Tạo phiếu Xuất kho & Trả NCC chuẩn FEFO
            └── products/page.js             # Danh mục 3 nhóm hàng đóng gói chuẩn hóa của kho
```

### Nhóm API AI Trọng tâm
| Method | Endpoint | Chức năng |
| :--- | :--- | :--- |
| `GET` | `/api/inventory/replenishments/suggestions` | Cảnh báo thiếu hàng, `learned_profile`, `incoming_stock`, `shelf_free_capacity`, Top NCC & `decision_mode` |
| `GET` | `/api/inventory/replenishments/ai-suggest` | Gọi Gemini LLM cá nhân hóa (kèm Fallback) giải thích chi tiết lý do chọn NCC & lượng đặt |
| `POST` | `/api/inventory/ai-autonomous/run` | Chạy Engine tự ra quyết định: tự động tạo `ImportReceipt` `IN_TRANSIT` cho mặt hàng `AUTO_ORDER` |
| `GET` | `/api/inventory/ai-autonomous/logs` | Xem nhật ký các quyết định tự động `AUTO_EXECUTED` gần nhất |
| `GET` | `/api/inventory/alerts/ai-liquidation` | Đề xuất xử lý lô cận date / hết hạn (`RETURN` / `DISCOUNT` / `DISPOSE`) theo FEFO |
| `GET` | `/api/inventory/forecast/risk-48h` | Danh sách sản phẩm nguy cơ cạn kho trong 48 giờ |
| `GET` | `/api/inventory/forecast/runout` | Dự báo chuỗi thời gian cạn kho 14 ngày & `XAI Trace` |
| `GET` | `/api/inventory/forecast/backtest` | Đánh giá mô hình dự báo qua `MAE`, `RMSE`, `MAPE` |
| `POST` / `GET` | `/api/inventory/ai-feedback` · `/ai-feedback/stats` | Ghi nhận phản hồi quản lý kho và thống kê tỷ lệ chấp nhận / tự động |
| `PATCH` | `/api/inventory/lots/:detailId/expiry` | Chủ kho chỉnh tay ngày hết hạn (`expiry_date`) của từng lô hàng |
| `POST` | `/api/chat` | Chatbot AI Warehouse Copilot hỏi đáp vận hành kho nội bộ |

---

## 3. Hướng dẫn Cài đặt & Kiểm thử Local

### Backend (`Node.js` + `Express` + `Prisma`)
```bash
cd backend
npm install
npx prisma generate
npx prisma db seed
npm run db:seed-demo
npm test        # Chạy Jest Unit Test (18 tests trong __tests__/stockValidation.test.js)
npm run dev
```

### Frontend (`Next.js 16` + `Tailwind CSS`)
```bash
cd frontend
npm install
npx eslint src/
npm run build
npm run dev
```
