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
              <strong>Đầu vào (Input):</strong> Lịch sử xuất/nhập kho 30 ngày (PostgreSQL), số lượng tồn từng lô, ngày hết hạn, khoảng cách địa lý nhà cung cấp (km), và Bộ giả lập ngữ cảnh ngoại cảnh (Mưa ngập, Bão lũ, Cuối tuần).
            </li>
            <li>
              <strong>Tầng Thuật toán Định lượng:</strong> Trung bình trượt có trọng số (<strong>WMA</strong>) kết hợp xu hướng (<strong>Trend</strong>), Điểm đặt hàng lại động (<strong>ROP Dynamic</strong>), và Chỉ số rủi ro hết hạn (<strong>ExpiryRiskIndex</strong>).
            </li>
            <li>
              <strong>Tầng AI & Chịu lỗi (Fault-Tolerant AI):</strong> Mô hình ngôn ngữ lớn <strong>Gemini 2.0 Flash</strong> với kỹ thuật Grounding dữ liệu thật, đi kèm <strong>Rule-based Fallback Engine</strong> đảm bảo vận hành liên tục 100% khi mất mạng hoặc hết quota.
            </li>
            <li>
              <strong>Đánh giá Mô hình (Backtesting):</strong> Tự động chia tập Train (23 ngày trước) và tập Test (7 ngày cuối) để đo lường sai số <strong>MAE, RMSE, MAPE (%)</strong>.
            </li>
            <li>
              <strong>Đầu ra (Output & Feedback Loop):</strong> Bảng cảnh báo đứt gãy 48h, biểu đồ dự phóng cạn kho 14 ngày, kịch bản xả hàng chiết khấu và cơ chế tạo phiếu nhập/xuất <strong>1-Click Action</strong>.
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
