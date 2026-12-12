import Link from 'next/link';

/** SSG: trang tĩnh giới thiệu kiến trúc Hệ thống Thông minh */
export const metadata = {
  title: 'Kiến trúc Hệ thống Thông minh | Smart WMS',
  description:
    'Hệ thống Quản lý Kho Thông minh (Smart WMS & Supply Chain AI) — Đồ án môn Phát triển các Hệ thống thông minh, PTIT TP.HCM.',
  keywords: [
    'Smart WMS', 'Hệ thống thông minh', 'Machine Learning', 'ROP Dynamic',
    'FEFO', 'WMA', 'Gemini AI', 'PTIT'
  ],
};

export default function AboutPage() {
  return (
    <main className="min-h-screen bg-slate-50 text-slate-800 dark:bg-slate-950 dark:text-slate-100">
      <div className="mx-auto max-w-4xl px-6 py-16">
        <p className="text-sm font-semibold uppercase tracking-wider text-cyan-600">
          Môn học: Phát triển các Hệ thống thông minh — PTIT TP.HCM
        </p>
        <h1 className="mt-2 text-4xl font-bold">
          Hệ thống Quản lý Kho Thông minh (Smart WMS & Supply Chain Copilot)
        </h1>
        <p className="mt-4 text-lg text-slate-600 dark:text-slate-400">
          Ứng dụng tích hợp trí tuệ nhân tạo hỗ trợ Tổng kho Phân phối FMCG giải quyết bài toán dự báo đứt gãy nguồn cung
          theo ngoại cảnh và kiểm soát rủi ro cận hạn sử dụng (FEFO).
        </p>

        <section className="mt-10 space-y-4 rounded-2xl border border-slate-200 bg-white p-6 shadow-sm dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-xl font-semibold">Luồng xử lý Hệ thống Thông minh (Input ➔ Algo/AI ➔ Output)</h2>
          <ul className="list-disc space-y-2 pl-6 text-slate-600 dark:text-slate-400">
            <li>
              <strong>Đầu vào (Input):</strong> Lịch sử xuất/nhập kho 30 ngày (PostgreSQL), tồn đang về (IN_TRANSIT), sức chứa trống từng kệ hàng, tỷ lệ QC nhà cung cấp, hạn dùng FEFO và ngữ cảnh mùa vụ (Ngày thường, Mùa mưa & Độ ẩm cao, Cao điểm Cuối tuần).
            </li>
            <li>
              <strong>Tầng Thuật toán Kho & Học từ Phản hồi:</strong> Trung bình trượt có trọng số (<strong>WMA + Trend</strong>), Điểm đặt hàng lại động (<strong>ROP Dynamic</strong>), Xếp hạng NCC Đa tiêu chí (<strong>Learned Weights</strong>) và Chỉ số rủi ro hết hạn (<strong>ExpiryRiskIndex</strong>).
            </li>
            <li>
              <strong>Tầng AI Cá nhân hóa & Chịu lỗi:</strong> Mô hình <strong>Gemini 2.0 Flash</strong> tiêm trực tiếp hồ sơ đã học của kho, đi kèm <strong>Rule-based Fallback Engine</strong> đảm bảo vận hành liên tục khi mất mạng hoặc hết quota.
            </li>
            <li>
              <strong>Chính sách Tự ra Quyết định & Đánh giá:</strong> Phân 3 mức hành động tự động (<strong>AUTO_ORDER</strong>, <strong>HOLD_ORDER</strong>, <strong>SUGGEST_APPROVAL</strong>), kiểm chứng sai số bằng <strong>Backtesting (MAE, RMSE, MAPE)</strong> và lưu vết <strong>Feedback Loop</strong>.
            </li>
          </ul>
        </section>

        <section className="mt-6 space-y-2 rounded-2xl border border-slate-200 bg-white p-6 dark:border-slate-800 dark:bg-slate-900">
          <h2 className="text-xl font-semibold">Kiến trúc Tách biệt Module (Decoupled Architecture)</h2>
          <p className="text-slate-600 dark:text-slate-400">
            Module Quản lý Kho nghiệp vụ (Next.js + Express + Prisma PostgreSQL) tách biệt hoàn toàn với Module Trí tuệ Nhân tạo & Dự báo Chuỗi cung ứng (`inventoryForecastService`, `gemini.service`, `chatAgent.service`).
          </p>
        </section>

        <div className="mt-10 flex flex-wrap gap-4">
          <Link
            href="/login"
            className="rounded-xl bg-cyan-600 px-6 py-3 font-semibold text-white hover:bg-cyan-700"
          >
            Đăng nhập hệ thống
          </Link>
          <Link
            href="/dashboard"
            className="rounded-xl border border-slate-300 px-6 py-3 font-semibold hover:bg-slate-100 dark:border-slate-700 dark:hover:bg-slate-800"
          >
            Vào Dashboard
          </Link>
        </div>
      </div>
    </main>
  );
}
