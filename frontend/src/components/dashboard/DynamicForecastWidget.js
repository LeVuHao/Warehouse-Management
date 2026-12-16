'use client';

import { useState, useEffect, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import api from '@/lib/api';
import { useScenarioStore, SCENARIO_CONFIGS } from '@/store/useScenarioStore';
import {
  CloudRain, Sun, CloudLightning, Calendar, MapPin, AlertOctagon,
  Sparkles, RefreshCw, TrendingDown, Activity, CheckCircle2,
  ChevronRight, Cpu, BarChart3, ChevronDown, ChevronUp, FilePlus
} from 'lucide-react';
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, Legend, ReferenceLine
} from 'recharts';

const SCENARIO_ICONS = {
  NORMAL: Sun,
  RAINY_SEASON: CloudRain,
  WEEKEND_PEAK: Sparkles,
};

export default function DynamicForecastWidget() {
  const router = useRouter();
  const { currentScenario, config, setScenario } = useScenarioStore();

  const [loading, setLoading] = useState(true);
  const [riskData, setRiskData] = useState(null);
  const [runoutData, setRunoutData] = useState(null);
  const [backtestData, setBacktestData] = useState(null);
  const [feedbackStats, setFeedbackStats] = useState(null);
  const [learnedProfile, setLearnedProfile] = useState(null);
  const [autoLogs, setAutoLogs] = useState([]);
  const [autoRunning, setAutoRunning] = useState(false);
  const [autoResultMsg, setAutoResultMsg] = useState('');
  const [selectedProductId, setSelectedProductId] = useState(null);
  const [showXaiPanel, setShowXaiPanel] = useState(true);
  const [showBacktestPanel, setShowBacktestPanel] = useState(false);

  const loadForecastData = useCallback(async (scenarioKey, targetProductId = null) => {
    setLoading(true);
    try {
      const [riskRes, runoutRes, backtestRes, autoRes] = await Promise.all([
        api.get('/inventory/forecast/risk-48h', {
          params: { scenario: scenarioKey },
        }),
        api.get('/inventory/forecast/runout', {
          params: {
            scenario: scenarioKey,
            days: 14,
            productId: targetProductId || undefined,
          },
        }),
        api.get('/inventory/forecast/backtest').catch(() => ({ data: null })),
        api.get('/inventory/ai-autonomous/logs').catch(() => ({ data: null })),
      ]);

      setRiskData(riskRes.data || null);
      const forecast = runoutRes.data?.forecast || null;
      setRunoutData(forecast);
      if (backtestRes?.data?.evaluation) {
        setBacktestData(backtestRes.data.evaluation);
      }
      if (backtestRes?.data?.feedback_stats) {
        setFeedbackStats(backtestRes.data.feedback_stats);
      }
      if (backtestRes?.data?.learned_profile) {
        setLearnedProfile(backtestRes.data.learned_profile);
      }
      if (autoRes?.data?.autonomous_receipts) {
        setAutoLogs(autoRes.data.autonomous_receipts);
      }
      if (!targetProductId && forecast?.products?.length > 0) {
        setSelectedProductId(forecast.products[0].product_id);
      }
    } catch (err) {
      console.error('Lỗi khi tải dữ liệu dự báo động:', err);
    } finally {
      setLoading(false);
    }
  }, []);

  const handleRunAutonomous = async () => {
    setAutoRunning(true);
    setAutoResultMsg('');
    try {
      const res = await api.post('/inventory/ai-autonomous/run', { scenario: currentScenario });
      const count = res.data?.executed_count || 0;
      const holdCount = res.data?.hold_decisions?.length || 0;
      setAutoResultMsg(
        count > 0
          ? `AI đã tự động lập ${count} phiếu nhập khẩn cấp (IN_TRANSIT) và tự hoãn ${holdCount} mặt hàng đã đủ tồn đang về.`
          : `Chưa có phiếu mới cần tự đặt thêm (đã kiểm tra chống trùng đơn; tự hoãn ${holdCount} mặt hàng).`
      );
      await loadForecastData(currentScenario, selectedProductId);
    } catch (err) {
      setAutoResultMsg(err.response?.data?.error || 'Chỉ Admin mới có quyền kích hoạt AI tự động đặt hàng.');
    } finally {
      setAutoRunning(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      loadForecastData(currentScenario, selectedProductId);
    }, 0);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [currentScenario, loadForecastData]);

  const handleProductSelect = async (pId) => {
    setSelectedProductId(pId);
    try {
      const runoutRes = await api.get('/inventory/forecast/runout', {
        params: {
          scenario: currentScenario,
          days: 14,
          productId: pId,
        },
      });
      setRunoutData(runoutRes.data?.forecast || null);
    } catch (err) {
      console.error('Lỗi tải trajectory sản phẩm:', err);
    }
  };

  // 1-Click Action: Gom các mặt hàng nguy cơ 48h theo NCC chính đầu tiên để điền phiếu nhập khẩn cấp
  const handleCreateEmergencyImport = () => {
    const criticalList = (riskData?.top_48h_risk || []).filter((p) => p.supplier_id);
    if (criticalList.length === 0) {
      router.push('/dashboard/imports/new');
      return;
    }

    const primarySupId = criticalList[0].supplier_id;
    const sameSupItems = criticalList.filter((p) => p.supplier_id === primarySupId);

    const draft = {
      supplierId: String(primarySupId),
      supplierName: criticalList[0].supplier_name,
      note: `Nhập khẩn cấp nguy cơ đứt gãy 48h (${config.label}) - Đề xuất từ mô hình Dynamic ROP`,
      items: sameSupItems.map((p) => ({
        product_id: p.product_id,
        product_name: p.product_name,
        product_code: p.product_code,
        unit: p.unit,
        quantity: Math.max(10, p.suggested_qty || p.min_stock),
        unit_price: p.contract_price,
        category: p.category,
      })),
    };

    localStorage.setItem('replenishmentDraft', JSON.stringify(draft));
    api
      .post('/inventory/ai-feedback', {
        feature_type: 'REPLENISHMENT',
        product_id: sameSupItems[0]?.product_id,
        supplier_id: Number(primarySupId),
        scenario: currentScenario,
        user_action: 'ACCEPTED',
        recommended_value: sameSupItems[0]?.suggested_qty,
        final_value: sameSupItems[0]?.suggested_qty,
        note: '1-Click nhập khẩn cấp 48h từ Dashboard',
      })
      .catch(() => {});
    router.push('/dashboard/imports/new?draft=replenishment');
  };

  const activeProductTrajectory =
    runoutData?.products?.find((p) => p.product_id === selectedProductId) ||
    runoutData?.products?.[0];

  const chartPoints = activeProductTrajectory?.trajectory || [];
  const contextWeekend = riskData?.context?.weekend_multiplier || config.demandMultiplier;

  return (
    <div className="space-y-6">
      {/* 1. THANH ĐIỀU HƯỚNG MÔ HÌNH HỆ SỐ NGOẠI CẢNH (Hợp nhất với ContextSimulatorBar) */}
      <div className="rounded-2xl border border-indigo-200/60 dark:border-indigo-900/40 bg-gradient-to-r from-indigo-50/70 via-white to-sky-50/60 dark:from-slate-900/90 dark:via-slate-900 dark:to-slate-900 p-5 shadow-sm">
        <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="flex h-2.5 w-2.5 rounded-full bg-indigo-600 animate-ping" />
              <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
                <Sparkles className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
                Mô Hình Ngoại Cảnh & Điểm Đặt Hàng Lại Động (WMA + Dynamic ROP)
              </h3>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Đồng bộ trực tiếp với thanh Giả lập Ngữ cảnh toàn hệ thống: hiệu chỉnh Lead Time, tốc độ bán WMA và rủi ro khoảng cách (km).
            </p>
          </div>

          {/* Bộ chuyển đổi ngữ cảnh đồng bộ Store */}
          <div className="flex flex-wrap items-center gap-1.5 bg-white dark:bg-slate-800/80 p-1.5 rounded-xl border border-slate-200/80 dark:border-slate-700 shadow-xs">
            {Object.values(SCENARIO_CONFIGS).map((sc) => {
              const Icon = SCENARIO_ICONS[sc.id] || Sun;
              const isSelected = currentScenario === sc.id;
              return (
                <button
                  key={sc.id}
                  type="button"
                  onClick={() => setScenario(sc.id)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                    isSelected
                      ? 'bg-indigo-600 text-white shadow-xs'
                      : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
                  }`}
                >
                  <Icon className="w-3.5 h-3.5" />
                  <span>{sc.shortLabel}</span>
                </button>
              );
            })}
          </div>
        </div>

        {/* Thông số hệ số hiện hành (Text thuần sạch đẹp, không lỗi LaTeX) */}
        <div className="mt-4 pt-3 border-t border-slate-200/60 dark:border-slate-800/80 grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <CloudRain className="w-4 h-4 text-sky-500" />
            <span>Hệ số thời tiết (K_weather):</span>
            <span className="font-bold text-indigo-600 dark:text-indigo-400">
              x{config.leadTimeMultiplier}
            </span>
          </div>
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <Calendar className="w-4 h-4 text-amber-500" />
            <span>Hệ số nhu cầu (K_demand):</span>
            <span className="font-bold text-amber-600 dark:text-amber-400">
              x{Number(Math.max(contextWeekend, config.demandMultiplier)).toFixed(2)}
            </span>
          </div>
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <MapPin className="w-4 h-4 text-emerald-500" />
            <span>Hệ số địa lý:</span>
            <span className="font-bold text-emerald-600 dark:text-emerald-400">f(Distance km)</span>
          </div>
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <Activity className="w-4 h-4 text-rose-500" />
            <span>Cảnh báo đứt gãy 48h:</span>
            <span className="font-extrabold text-rose-600 dark:text-rose-400">
              {riskData?.total_critical || 0} mặt hàng
            </span>
          </div>
        </div>
      </div>

      {/* 2. BẢNG DANH SÁCH TOP CÁC MẶT HÀNG CÓ NGUY CƠ ĐỨT GÃY NGUỒN CUNG TRONG 48H TỚI */}
      <div className="rounded-2xl border border-red-200 dark:border-red-900/50 bg-white dark:bg-slate-900 p-5 shadow-sm">
        <div className="flex flex-col sm:flex-row items-start sm:items-center justify-between gap-3 mb-4">
          <div className="flex items-center gap-2.5">
            <div className="p-2 bg-red-100 dark:bg-red-900/40 rounded-xl text-red-600 dark:text-red-400">
              <AlertOctagon className="h-5 w-5 animate-bounce" />
            </div>
            <div>
              <h3 className="text-base font-bold text-red-950 dark:text-red-200 flex items-center gap-2">
                Top Mặt Hàng Nguy Cơ Đứt Gãy Nguồn Cung Trong 48h Tới (DTS ≤ 2 ngày)
                <span className="px-2 py-0.5 rounded-full text-xs bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300 font-extrabold">
                  {riskData?.top_48h_risk?.length || 0} sản phẩm
                </span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Tồn kho không đủ đáp ứng tốc độ tiêu thụ WMA trước khi nhà cung cấp kịp giao hàng bù đắp (Tồn ≤ ROP Động).
              </p>
            </div>
          </div>

          <button
            type="button"
            onClick={handleCreateEmergencyImport}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition shadow-sm cursor-pointer"
          >
            <FilePlus className="w-3.5 h-3.5" />
            Tạo phiếu nhập khẩn cấp 1-Click
            <ChevronRight className="w-4 h-4" />
          </button>
        </div>

        {loading ? (
          <div className="py-10 text-center text-xs text-slate-500 flex items-center justify-center gap-2">
            <RefreshCw className="w-4 h-4 animate-spin text-red-500" /> Đang tính toán ma trận rủi ro động...
          </div>
        ) : !riskData?.top_48h_risk || riskData.top_48h_risk.length === 0 ? (
          <div className="py-8 text-center text-xs text-slate-500 dark:text-slate-400 bg-emerald-50/50 dark:bg-emerald-950/20 rounded-xl border border-emerald-200/50 dark:border-emerald-900/40 flex flex-col items-center gap-1.5">
            <CheckCircle2 className="w-6 h-6 text-emerald-500" />
            <span className="font-semibold text-emerald-800 dark:text-emerald-300">
              Tuyệt vời! Không có mặt hàng nào có nguy cơ đứt gãy trong 48h tới.
            </span>
            <span className="text-[11px] text-slate-500">Tất cả hàng hoá đều trên ngưỡng dự trữ an toàn động.</span>
          </div>
        ) : (
          <div className="overflow-x-auto rounded-xl border border-slate-200/70 dark:border-slate-800">
            <table className="w-full text-left text-xs text-slate-600 dark:text-slate-300">
              <thead className="text-[11px] uppercase tracking-wider text-slate-500 bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200/70 dark:border-slate-800">
                <tr>
                  <th className="px-4 py-3">Mã SP</th>
                  <th className="px-4 py-3">Tên sản phẩm</th>
                  <th className="px-4 py-3 text-right">Tồn hiện tại</th>
                  <th className="px-4 py-3 text-right">Tiêu thụ (D_adj/ngày)</th>
                  <th className="px-4 py-3 text-center">Dự kiến cạn (DTS)</th>
                  <th className="px-4 py-3 text-right">ROP Động</th>
                  <th className="px-4 py-3">Nhà cung cấp & Lead time</th>
                  <th className="px-4 py-3 text-center">Mức nguy cơ</th>
                  <th className="px-4 py-3 text-center">Thao tác</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-200/60 dark:divide-slate-800/60">
                {riskData.top_48h_risk.map((prod) => {
                  const isSelected = selectedProductId === prod.product_id;
                  return (
                    <tr
                      key={prod.product_id}
                      onClick={() => handleProductSelect(prod.product_id)}
                      className={`cursor-pointer transition-colors ${
                        isSelected
                          ? 'bg-indigo-50/70 dark:bg-indigo-950/30'
                          : 'hover:bg-slate-50/60 dark:hover:bg-slate-900/40'
                      }`}
                    >
                      <td className="px-4 py-3 font-mono font-bold text-slate-800 dark:text-slate-200">
                        {prod.product_code}
                      </td>
                      <td className="px-4 py-3 font-semibold text-slate-800 dark:text-slate-200">
                        {prod.product_name}
                        <span className="block text-[10px] text-slate-400 font-normal">
                          {prod.category} • {prod.unit}
                        </span>
                        {prod.seasonal_badge && prod.seasonal_role && prod.seasonal_role !== 'NORMAL' && (
                          <span
                            className={`mt-1 inline-block px-1.5 py-0.5 rounded text-[9.5px] font-semibold ${
                              prod.seasonal_role === 'DRY_STOCKPILE'
                                ? 'bg-sky-100 text-sky-700 dark:bg-sky-900/50 dark:text-sky-300'
                                : prod.seasonal_role === 'HUMIDITY_SENSITIVE'
                                ? 'bg-amber-100 text-amber-700 dark:bg-amber-900/50 dark:text-amber-300'
                                : 'bg-purple-100 text-purple-700 dark:bg-purple-900/50 dark:text-purple-300'
                            }`}
                          >
                            {prod.seasonal_badge}
                          </span>
                        )}
                      </td>
                      <td className="px-4 py-3 text-right font-extrabold text-red-600 dark:text-red-400">
                        {prod.current_stock}
                      </td>
                      <td className="px-4 py-3 text-right font-medium">
                        {prod.daily_demand_adj} <span className="text-[10px] text-slate-400">/ngày</span>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span className="inline-flex items-center px-2 py-0.5 rounded-full text-[11px] font-extrabold bg-red-100 dark:bg-red-950/70 text-red-700 dark:text-red-300 border border-red-200 dark:border-red-900">
                          {prod.days_to_stockout <= 0 ? 'Hết hàng (0h)' : `${prod.days_to_stockout} ngày (~${Math.round(prod.days_to_stockout * 24)}h)`}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-right font-bold text-indigo-600 dark:text-indigo-400">
                        {prod.dynamic_rop} {prod.unit}
                      </td>
                      <td className="px-4 py-3">
                        <div className="font-medium text-slate-700 dark:text-slate-300 truncate max-w-[165px]">
                          {prod.supplier_name}
                        </div>
                        <div className="text-[10px] text-slate-400 flex items-center flex-wrap gap-1.5 mt-0.5">
                          <MapPin className="w-3 h-3 text-slate-400" />
                          <span>{prod.distance_km}km</span>
                          <span>•</span>
                          <span className="font-semibold text-amber-600 dark:text-amber-400">
                            LT: {prod.effective_lead_time}d
                          </span>
                          {prod.recommended_suppliers?.[0] && (
                            <span className="rounded bg-indigo-50 dark:bg-indigo-950/60 px-1.5 py-0.2 font-bold text-indigo-600 dark:text-indigo-300">
                              AI: {prod.recommended_suppliers[0].total_score}/100
                            </span>
                          )}
                        </div>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <span
                          className={`inline-block px-2 py-0.5 rounded text-[10px] font-bold ${
                            prod.risk_level === 'OUT_OF_STOCK'
                              ? 'bg-rose-600 text-white animate-pulse'
                              : 'bg-red-500 text-white'
                          }`}
                        >
                          {prod.risk_level === 'OUT_OF_STOCK' ? 'ĐÃ CẠN KHO' : 'ĐỨT GÃY 48H'}
                        </span>
                      </td>
                      <td className="px-4 py-3 text-center">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleProductSelect(prod.product_id);
                          }}
                          className="px-2 py-1 rounded-md text-[11px] font-semibold bg-white dark:bg-slate-800 border border-slate-200 dark:border-slate-700 text-indigo-600 hover:bg-indigo-50 dark:hover:bg-slate-700 transition"
                        >
                          Xem chu kỳ
                        </button>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* 3. BIỂU ĐỒ ĐƯỜNG DỰ BÁO CHU KỲ CẠN KHO + XAI MINH BẠCH + BACKTEST ĐÁNH GIÁ */}
      <div className="rounded-2xl border border-slate-200/60 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-sm space-y-6">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4">
          <div>
            <h3 className="text-base font-bold text-slate-900 dark:text-white flex items-center gap-2">
              <TrendingDown className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
              Biểu Đồ Dự Báo Chu Kỳ Cạn Kho (14 Ngày Tới)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Đường dự phóng tồn kho theo tốc độ tiêu thụ có trọng số (WMA), hệ số thời tiết và sức mua cuối tuần.
            </p>
          </div>

          {runoutData?.products && runoutData.products.length > 0 && (
            <div className="flex items-center gap-2">
              <span className="text-xs font-semibold text-slate-500">Mặt hàng trực quan:</span>
              <select
                value={selectedProductId || ''}
                onChange={(e) => handleProductSelect(Number(e.target.value))}
                className="text-xs font-semibold rounded-xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-800 px-3 py-1.5 text-slate-800 dark:text-slate-200 focus:outline-hidden focus:ring-2 focus:ring-indigo-500"
              >
                {runoutData.products.map((p) => (
                  <option key={p.product_id} value={p.product_id}>
                    {p.product_code} - {p.product_name} (Còn {p.days_to_stockout}d)
                  </option>
                ))}
              </select>
            </div>
          )}
        </div>

        {/* Thông số nhanh của mặt hàng đang chọn */}
        {activeProductTrajectory && (
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 p-4 rounded-xl bg-slate-50/70 dark:bg-slate-800/50 border border-slate-200/60 dark:border-slate-800 text-xs">
            <div>
              <span className="text-slate-400 block text-[11px]">Sản phẩm:</span>
              <span className="font-bold text-slate-800 dark:text-slate-200">
                {activeProductTrajectory.product_name} ({activeProductTrajectory.product_code})
              </span>
            </div>
            <div>
              <span className="text-slate-400 block text-[11px]">Tồn kho hiện tại:</span>
              <span className="font-extrabold text-indigo-600 dark:text-indigo-400 text-sm">
                {activeProductTrajectory.current_stock} {activeProductTrajectory.unit}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block text-[11px]">Ngưỡng ROP Động:</span>
              <span className="font-extrabold text-amber-600 dark:text-amber-400 text-sm">
                {activeProductTrajectory.dynamic_rop} {activeProductTrajectory.unit}
              </span>
            </div>
            <div>
              <span className="text-slate-400 block text-[11px]">Tồn an toàn (Safety Stock):</span>
              <span className="font-extrabold text-emerald-600 dark:text-emerald-400 text-sm">
                {activeProductTrajectory.dynamic_safety_stock} {activeProductTrajectory.unit}
              </span>
            </div>
          </div>
        )}

        {/* Line Chart */}
        <div className="h-72 w-full">
          <ResponsiveContainer width="100%" height="100%">
            <LineChart data={chartPoints} margin={{ top: 10, right: 30, left: 0, bottom: 0 }}>
              <CartesianGrid strokeDasharray="3 3" stroke="rgba(148, 163, 184, 0.2)" vertical={false} />
              <XAxis
                dataKey="date_str"
                stroke="#94a3b8"
                fontSize={11}
                tickLine={false}
                axisLine={{ stroke: '#cbd5e1' }}
              />
              <YAxis
                stroke="#94a3b8"
                fontSize={11}
                tickLine={false}
                axisLine={false}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: 'rgba(15, 23, 42, 0.95)',
                  borderRadius: '12px',
                  border: 'none',
                  color: '#fff',
                  boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.3)',
                  fontSize: '12px',
                }}
                formatter={(value, name) => {
                  if (name === 'projected_stock') return [`${value} đơn vị`, 'Tồn kho dự phóng'];
                  if (name === 'dynamic_rop') return [`${value} đơn vị`, 'Điểm đặt hàng lại (ROP)'];
                  if (name === 'safety_stock') return [`${value} đơn vị`, 'Tồn an toàn (Safety Stock)'];
                  return [value, name];
                }}
              />
              <Legend
                verticalAlign="top"
                align="right"
                wrapperStyle={{ paddingBottom: '15px', fontSize: '11px' }}
                iconType="circle"
              />

              {activeProductTrajectory && (
                <ReferenceLine
                  y={activeProductTrajectory.dynamic_rop}
                  stroke="#f59e0b"
                  strokeDasharray="4 4"
                  label={{
                    value: `Ngưỡng ROP: ${activeProductTrajectory.dynamic_rop}`,
                    fill: '#f59e0b',
                    fontSize: 10,
                    position: 'insideTopLeft',
                  }}
                />
              )}

              {activeProductTrajectory && (
                <ReferenceLine
                  y={activeProductTrajectory.dynamic_safety_stock}
                  stroke="#10b981"
                  strokeDasharray="3 3"
                  label={{
                    value: `Safety Stock: ${activeProductTrajectory.dynamic_safety_stock}`,
                    fill: '#10b981',
                    fontSize: 10,
                    position: 'insideBottomLeft',
                  }}
                />
              )}

              <ReferenceLine y={0} stroke="#ef4444" strokeWidth={1.5} />

              <Line
                name="projected_stock"
                type="monotone"
                dataKey="projected_stock"
                stroke="#6366f1"
                strokeWidth={3}
                dot={{ r: 3, fill: '#6366f1' }}
                activeDot={{ r: 6 }}
              />
            </LineChart>
          </ResponsiveContainer>
        </div>

        {/* 4. KHỐI EXPLAINABLE AI (XAI) & BACKTESTING ĐÁNH GIÁ MÔ HÌNH */}
        <div className="grid grid-cols-1 lg:grid-cols-2 gap-4 pt-2 border-t border-slate-200/70 dark:border-slate-800">
          {/* XAI Pipeline Breakdown */}
          {activeProductTrajectory?.xai_trace && (
            <div className="rounded-xl border border-indigo-200/70 dark:border-indigo-900/50 bg-indigo-50/40 dark:bg-indigo-950/20 p-4">
              <button
                type="button"
                onClick={() => setShowXaiPanel((v) => !v)}
                className="w-full flex items-center justify-between text-xs font-bold text-indigo-800 dark:text-indigo-300"
              >
                <span className="flex items-center gap-2">
                  <Cpu className="w-4 h-4 text-indigo-600" />
                  Minh Bạch Thuật Toán AI (Input ➔ WMA+Trend ➔ ROP Động)
                </span>
                {showXaiPanel ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </button>

              {showXaiPanel && (
                <div className="mt-3 space-y-2 text-[11px] text-slate-700 dark:text-slate-300">
                  <div className="rounded-lg bg-white/80 dark:bg-slate-900/60 p-2.5 border border-indigo-100 dark:border-indigo-900/40">
                    <span className="font-bold text-indigo-700 dark:text-indigo-400">1. Đầu vào (Input DB): </span>
                    Tồn = <strong>{activeProductTrajectory.xai_trace.inputs.current_stock}</strong> |
                    Min = <strong>{activeProductTrajectory.xai_trace.inputs.min_stock}</strong> |
                    Xuất 30d = <strong>{activeProductTrajectory.xai_trace.inputs.export_30d_total}</strong> |
                    Cự ly NCC = <strong>{activeProductTrajectory.xai_trace.inputs.distance_km}km</strong>
                  </div>
                  <div className="rounded-lg bg-white/80 dark:bg-slate-900/60 p-2.5 border border-indigo-100 dark:border-indigo-900/40 space-y-1">
                    <span className="font-bold text-indigo-700 dark:text-indigo-400 block">2. Luồng tính toán từng bước:</span>
                    {activeProductTrajectory.xai_trace.steps.map((st, idx) => (
                      <div key={idx} className="font-mono text-[10.5px] leading-snug">
                        • {st}
                      </div>
                    ))}
                  </div>
                  <div className="rounded-lg bg-emerald-50 dark:bg-emerald-950/30 p-2 border border-emerald-200 dark:border-emerald-900/40 font-semibold text-emerald-800 dark:text-emerald-300">
                    3. Đầu ra (Output): {activeProductTrajectory.xai_trace.output_summary}
                  </div>
                </div>
              )}
            </div>
          )}

          {/* Backtesting Evaluation Metrics (Chapter 2 & 3) */}
          <div className="rounded-xl border border-teal-200/70 dark:border-teal-900/50 bg-teal-50/40 dark:bg-teal-950/20 p-4">
            <button
              type="button"
              onClick={() => setShowBacktestPanel((v) => !v)}
              className="w-full flex items-center justify-between text-xs font-bold text-teal-800 dark:text-teal-300"
            >
              <span className="flex items-center gap-2">
                <BarChart3 className="w-4 h-4 text-teal-600" />
                Đánh Giá Mô Hình Dự Báo (Backtesting: Train 23d ➔ Test 7d)
              </span>
              <span className="flex items-center gap-1.5">
                {backtestData && (
                  <span className="rounded-full bg-teal-100 dark:bg-teal-900/60 px-2 py-0.5 text-[10px] font-extrabold text-teal-700 dark:text-teal-200">
                    Chính xác: {backtestData.accuracy_pct}%
                  </span>
                )}
                {showBacktestPanel ? <ChevronUp className="w-4 h-4" /> : <ChevronDown className="w-4 h-4" />}
              </span>
            </button>

            {backtestData ? (
              <div className="mt-3 space-y-2.5 text-[11px]">
                <div className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                  <div className="rounded-lg bg-white dark:bg-slate-900/60 p-2 text-center border border-teal-100 dark:border-teal-900/40">
                    <span className="text-[10px] text-slate-400 block">Sai số TB (MAE)</span>
                    <span className="font-extrabold text-sm text-slate-800 dark:text-white">{backtestData.mae}</span>
                    <span className="text-[10px] text-slate-400 block">đv/ngày</span>
                  </div>
                  <div className="rounded-lg bg-white dark:bg-slate-900/60 p-2 text-center border border-teal-100 dark:border-teal-900/40">
                    <span className="text-[10px] text-slate-400 block">MAPE (%)</span>
                    <span className="font-extrabold text-sm text-amber-600 dark:text-amber-400">{backtestData.mape_pct}%</span>
                    <span className="text-[10px] text-slate-400 block">RMSE: {backtestData.rmse}</span>
                  </div>
                  <div className="rounded-lg bg-white dark:bg-slate-900/60 p-2 text-center border border-teal-100 dark:border-teal-900/40">
                    <span className="text-[10px] text-slate-400 block">WAPE (%)</span>
                    <span className="font-extrabold text-sm text-emerald-600 dark:text-emerald-400">
                      {backtestData.wape_pct !== undefined ? `${backtestData.wape_pct}%` : `${backtestData.accuracy_pct}%`}
                    </span>
                    <span className="text-[10px] text-slate-400 block">n = {backtestData.sample_count} SP</span>
                  </div>
                  <div className="rounded-lg bg-white dark:bg-slate-900/60 p-2 text-center border border-indigo-100 dark:border-indigo-900/40">
                    <span className="text-[10px] text-slate-400 block">Tin cậy AI (Feedback)</span>
                    <span className="font-extrabold text-sm text-indigo-600 dark:text-indigo-400">
                      {feedbackStats?.acceptance_rate_pct ?? 0}%
                    </span>
                    <span className="text-[10px] text-slate-400 block">
                      {feedbackStats?.accepted_count ?? 0} nhận • {feedbackStats?.modified_count ?? 0} sửa / {feedbackStats?.total_interactions ?? 0} log
                    </span>
                  </div>
                </div>

                {showBacktestPanel && backtestData.benchmark_comparison?.length > 0 && (
                  <div className="overflow-x-auto rounded-lg border border-indigo-100 dark:border-indigo-900/40 bg-white dark:bg-slate-900/60">
                    <table className="w-full text-left text-[10.5px]">
                      <thead className="bg-indigo-50 dark:bg-slate-800 text-indigo-700 dark:text-indigo-300">
                        <tr>
                          <th className="px-2.5 py-1.5">Mô hình đối chứng (Train 23d ➔ Test 7d)</th>
                          <th className="px-2.5 py-1.5 text-right">MAE</th>
                          <th className="px-2.5 py-1.5 text-right">RMSE</th>
                          <th className="px-2.5 py-1.5 text-right">WAPE</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {backtestData.benchmark_comparison.map((b) => (
                          <tr key={b.model}>
                            <td className="px-2.5 py-1 font-medium">{b.model}</td>
                            <td className="px-2.5 py-1 text-right">{b.mae}</td>
                            <td className="px-2.5 py-1 text-right">{b.rmse}</td>
                            <td className="px-2.5 py-1 text-right font-semibold text-teal-700 dark:text-teal-300">{b.wape_pct}%</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {showBacktestPanel && backtestData.samples?.length > 0 && (
                  <div className="overflow-x-auto rounded-lg border border-teal-100 dark:border-teal-900/40 bg-white dark:bg-slate-900/60">
                    <table className="w-full text-left text-[10.5px]">
                      <thead className="bg-teal-50 dark:bg-slate-800 text-slate-500">
                        <tr>
                          <th className="px-2.5 py-1.5">Sản phẩm</th>
                          <th className="px-2.5 py-1.5 text-right">Dự báo (Train)</th>
                          <th className="px-2.5 py-1.5 text-right">Thực tế (Test 7d)</th>
                          <th className="px-2.5 py-1.5 text-right">Sai số |e|</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-100 dark:divide-slate-800">
                        {backtestData.samples.slice(0, 5).map((s) => (
                          <tr key={s.product_id}>
                            <td className="px-2.5 py-1.5 font-medium truncate max-w-[140px]">{s.product_code} - {s.product_name}</td>
                            <td className="px-2.5 py-1.5 text-right">{s.predicted_daily}/d</td>
                            <td className="px-2.5 py-1.5 text-right font-semibold">{s.actual_daily}/d</td>
                            <td className="px-2.5 py-1.5 text-right text-amber-600">{s.abs_error}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : (
              <p className="mt-2 text-[11px] text-slate-500">Chưa có đủ dữ liệu xuất kho 30 ngày để chạy kiểm thử Backtest.</p>
            )}
          </div>

          {/* Chính sách AI Tự ra Quyết định & Hồ sơ Học tập */}
          <div className="rounded-xl border border-indigo-200/80 dark:border-indigo-900/50 bg-indigo-50/40 dark:bg-indigo-950/20 p-4 space-y-2.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <span className="flex items-center gap-2 text-xs font-bold text-indigo-900 dark:text-indigo-200">
                <Cpu className="w-4 h-4 text-indigo-600" />
                AI Tự Ra Quyết Định & Trọng Số Đã Học
              </span>
              <button
                type="button"
                onClick={handleRunAutonomous}
                disabled={autoRunning}
                className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 px-3 py-1.5 text-[11px] font-bold text-white shadow-xs transition disabled:opacity-60 cursor-pointer"
              >
                {autoRunning ? <RefreshCw className="w-3 h-3 animate-spin" /> : <Sparkles className="w-3 h-3" />}
                {autoRunning ? 'Đang xử lý...' : 'Kích hoạt AI Tự quyết định'}
              </button>
            </div>

            {learnedProfile && (
              <p className="text-[11px] text-slate-700 dark:text-slate-300 leading-relaxed">
                🧠 <strong>Hồ sơ kho:</strong> {learnedProfile.learned_summary}
              </p>
            )}

            {autoResultMsg && (
              <p className="rounded-lg bg-emerald-50 dark:bg-emerald-950/40 border border-emerald-200 dark:border-emerald-800 px-2.5 py-1.5 text-[11px] font-medium text-emerald-800 dark:text-emerald-300">
                {autoResultMsg}
              </p>
            )}

            {autoLogs.length > 0 && (
              <div className="space-y-1.5">
                <p className="text-[10.5px] font-bold uppercase tracking-wider text-slate-500">
                  Phiếu nhập AI đã tự khởi tạo gần đây:
                </p>
                {autoLogs.slice(0, 3).map((rec) => (
                  <div
                    key={rec.id}
                    onClick={() => router.push(`/dashboard/imports/${rec.id}`)}
                    className="flex items-center justify-between rounded-lg border border-indigo-100 dark:border-indigo-900/40 bg-white dark:bg-slate-900/70 px-2.5 py-1.5 text-[11px] cursor-pointer hover:border-indigo-400 transition"
                  >
                    <div>
                      <span className="font-mono font-bold text-indigo-600 dark:text-indigo-400">{rec.receipt_code}</span>
                      <span className="mx-1.5 text-slate-400">•</span>
                      <span className="font-medium text-slate-700 dark:text-slate-200">{rec.supplier_name}</span>
                    </div>
                    <span className="rounded bg-amber-100 dark:bg-amber-900/50 px-1.5 py-0.5 text-[10px] font-bold text-amber-800 dark:text-amber-300">
                      {rec.status}
                    </span>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
