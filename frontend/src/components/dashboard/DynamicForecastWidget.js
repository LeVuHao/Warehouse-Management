'use client';

import { useState, useEffect } from 'react';
import { useRouter } from 'next/navigation';
import api from '@/lib/api';
import {
  CloudRain, Sun, CloudLightning, Calendar, MapPin, AlertOctagon,
  ArrowRight, ShieldAlert, Sparkles, RefreshCw, TrendingDown,
  Activity, CheckCircle2, ChevronRight
} from 'lucide-react';
import {
  ResponsiveContainer, LineChart, Line, XAxis, YAxis, CartesianGrid,
  Tooltip, Legend, ReferenceLine
} from 'recharts';

export default function DynamicForecastWidget() {
  const router = useRouter();

  const [weather, setWeather] = useState('NORMAL'); // 'NORMAL' | 'RAIN' | 'STORM'
  const [weekendBoost, setWeekendBoost] = useState('1.35');
  const [loading, setLoading] = useState(true);
  const [riskData, setRiskData] = useState(null);
  const [runoutData, setRunoutData] = useState(null);
  const [selectedProductId, setSelectedProductId] = useState(null);

  const fetchRiskAndRunout = async (weatherMode, weekendFactor, targetProductId = null) => {
    setLoading(true);
    try {
      const [riskRes, runoutRes] = await Promise.all([
        api.get('/inventory/forecast/risk-48h', {
          params: { weather: weatherMode, weekend_factor: weekendFactor }
        }),
        api.get('/inventory/forecast/runout', {
          params: {
            weather: weatherMode,
            days: 14,
            productId: targetProductId || undefined
          }
        })
      ]);

      setRiskData(riskRes.data || null);
      setRunoutData(runoutRes.data?.forecast || null);
      if (!targetProductId && runoutRes.data?.forecast?.products?.length > 0) {
        setSelectedProductId(runoutRes.data.forecast.products[0].product_id);
      }
    } catch (err) {
      console.error('Lỗi khi tải dữ liệu dự báo động:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    fetchRiskAndRunout(weather, weekendBoost, selectedProductId);
  }, [weather, weekendBoost]);

  const handleProductSelect = async (pId) => {
    setSelectedProductId(pId);
    try {
      const runoutRes = await api.get('/inventory/forecast/runout', {
        params: {
          weather,
          days: 14,
          productId: pId
        }
      });
      setRunoutData(runoutRes.data?.forecast || null);
    } catch (err) {
      console.error('Lỗi tải trajectory sản phẩm:', err);
    }
  };

  const activeProductTrajectory = runoutData?.products?.find(
    (p) => p.product_id === selectedProductId
  ) || runoutData?.products?.[0];

  const chartPoints = activeProductTrajectory?.trajectory || [];

  return (
    <div className="space-y-6">
      {/* 1. THANH ĐIỀU HƯỚNG MÔ HÌNH HỆ SỐ NGOẠI CẢNH (Context Multipliers Bar) */}
      <div className="rounded-2xl border border-indigo-200/60 dark:border-indigo-900/40 bg-gradient-to-r from-indigo-50/70 via-white to-sky-50/60 dark:from-slate-900/90 dark:via-slate-900 dark:to-slate-850 p-5 shadow-sm">
        <div className="flex flex-col lg:flex-row items-start lg:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2">
              <span className="flex h-2.5 w-2.5 rounded-full bg-indigo-600 animate-ping" />
              <h3 className="text-base font-bold text-slate-850 dark:text-white flex items-center gap-2">
                <Sparkles className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
                Mô Hình Quản Trị Ngoại Cảnh & Điểm Đặt Hàng Lại Động (ROP Dynamic)
              </h3>
            </div>
            <p className="text-xs text-slate-500 dark:text-slate-400">
              Tự động hiệu chỉnh Lead Time theo thời tiết, nhu cầu theo chu kỳ cuối tuần và rủi ro khoảng cách địa lý (km).
            </p>
          </div>

          {/* Bộ điều khiển kịch bản thời tiết & cuối tuần */}
          <div className="flex flex-wrap items-center gap-2.5 bg-white dark:bg-slate-800/80 p-1.5 rounded-xl border border-slate-200/80 dark:border-slate-700 shadow-xs">
            <span className="text-[11px] font-bold text-slate-500 uppercase px-2">Thời tiết:</span>
            
            <button
              onClick={() => setWeather('NORMAL')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                weather === 'NORMAL'
                  ? 'bg-emerald-500 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
              }`}
            >
              <Sun className="w-3.5 h-3.5" />
              Bình thường (x1.0)
            </button>

            <button
              onClick={() => setWeather('RAIN')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                weather === 'RAIN'
                  ? 'bg-amber-500 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
              }`}
            >
              <CloudRain className="w-3.5 h-3.5" />
              Mưa bão vừa (x1.25)
            </button>

            <button
              onClick={() => setWeather('STORM')}
              className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-semibold transition cursor-pointer ${
                weather === 'STORM'
                  ? 'bg-rose-600 text-white shadow-xs'
                  : 'text-slate-600 dark:text-slate-300 hover:bg-slate-100 dark:hover:bg-slate-700'
              }`}
            >
              <CloudLightning className="w-3.5 h-3.5" />
              Bão lũ ngập úng (x1.6)
            </button>
          </div>
        </div>

        {/* Thông số hệ số hiện hành */}
        <div className="mt-4 pt-3 border-t border-slate-200/60 dark:border-slate-800/80 grid grid-cols-2 md:grid-cols-4 gap-3 text-xs">
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <CloudRain className="w-4 h-4 text-sky-500" />
            <span>Hệ số thời tiết ($K_{'{'}weather{'}'}$):</span>
            <span className="font-bold text-indigo-600 dark:text-indigo-400">
              x{weather === 'NORMAL' ? '1.0' : weather === 'RAIN' ? '1.25' : '1.60'}
            </span>
          </div>
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <Calendar className="w-4 h-4 text-amber-500" />
            <span>Tăng tốc cuối tuần ($K_{'{'}weekend{'}'}$):</span>
            <span className="font-bold text-amber-600 dark:text-amber-400">+35%</span>
          </div>
          <div className="flex items-center gap-2 text-slate-600 dark:text-slate-300">
            <MapPin className="w-4 h-4 text-emerald-500" />
            <span>Khoảng cách địa lý:</span>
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
                Top Mặt Hàng Nguy Cơ Đứt Gãy Nguồn Cung Trong 48h Tới (Days to Stockout ≤ 2)
                <span className="px-2 py-0.5 rounded-full text-xs bg-red-100 dark:bg-red-900/60 text-red-700 dark:text-red-300 font-extrabold">
                  {riskData?.top_48h_risk?.length || 0} sản phẩm
                </span>
              </h3>
              <p className="text-xs text-slate-500 dark:text-slate-400">
                Tồn kho không đủ đáp ứng tiêu thụ trước khi nhà cung cấp kịp giao hàng bù đắp (Current Stock ≤ ROP Dynamic).
              </p>
            </div>
          </div>

          <button
            onClick={() => router.push('/dashboard/imports/new')}
            className="flex items-center gap-1.5 px-3.5 py-2 rounded-xl bg-red-600 hover:bg-red-700 text-white text-xs font-bold transition shadow-sm cursor-pointer"
          >
            Tạo đơn nhập hàng khẩn cấp <ChevronRight className="w-4 h-4" />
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
            <table className="w-full text-left text-xs text-slate-600 dark:text-slate-350">
              <thead className="text-[11px] uppercase tracking-wider text-slate-500 bg-slate-50 dark:bg-slate-950/60 border-b border-slate-200/70 dark:border-slate-800">
                <tr>
                  <th className="px-4 py-3">Mã SP</th>
                  <th className="px-4 py-3">Tên sản phẩm</th>
                  <th className="px-4 py-3 text-right">Tồn hiện tại</th>
                  <th className="px-4 py-3 text-right">Tiêu thụ ($D_{'{'}adj{'}'}$/ngày)</th>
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
                          {prod.category} • Đơn vị: {prod.unit}
                        </span>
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
                        <div className="font-medium text-slate-700 dark:text-slate-300 truncate max-w-[150px]">
                          {prod.supplier_name}
                        </div>
                        <div className="text-[10px] text-slate-400 flex items-center gap-1.5 mt-0.5">
                          <MapPin className="w-3 h-3 text-slate-400" />
                          <span>{prod.distance_km}km</span>
                          <span>•</span>
                          <span className="font-semibold text-amber-600 dark:text-amber-400">
                            Lead time: {prod.effective_lead_time}d
                          </span>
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

      {/* 3. BIỂU ĐỒ ĐƯỜNG DỰ BÁO CHU KỲ CẠN KHO (Runout Forecast Trajectory) */}
      <div className="rounded-2xl border border-slate-200/60 dark:border-slate-800 bg-white dark:bg-slate-900 p-6 shadow-sm">
        <div className="flex flex-col md:flex-row items-start md:items-center justify-between gap-4 mb-6">
          <div>
            <h3 className="text-base font-bold text-slate-850 dark:text-white flex items-center gap-2">
              <TrendingDown className="h-5 w-5 text-indigo-600 dark:text-indigo-400" />
              Biểu Đồ Đường Dự Báo Chu Kỳ Cạn Kho (Runout Forecast - 14 Ngày Tới)
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mt-1">
              Đường dự phóng số lượng tồn kho theo chu kỳ tiêu thụ động, thời tiết và sức mua cuối tuần.
            </p>
          </div>

          {/* Chọn mặt hàng để vẽ biểu đồ */}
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
          <div className="grid grid-cols-2 md:grid-cols-4 gap-3 mb-6 p-4 rounded-xl bg-slate-50/70 dark:bg-slate-850/50 border border-slate-200/60 dark:border-slate-800 text-xs">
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
                tickFormatter={(val) => `${val}`}
              />
              <Tooltip
                contentStyle={{
                  backgroundColor: 'rgba(15, 23, 42, 0.95)',
                  borderRadius: '12px',
                  border: 'none',
                  color: '#fff',
                  boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.3)',
                  fontSize: '12px'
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

              {/* Ngưỡng ROP Dynamic */}
              {activeProductTrajectory && (
                <ReferenceLine
                  y={activeProductTrajectory.dynamic_rop}
                  stroke="#f59e0b"
                  strokeDasharray="4 4"
                  label={{
                    value: `Ngưỡng ROP: ${activeProductTrajectory.dynamic_rop}`,
                    fill: '#f59e0b',
                    fontSize: 10,
                    position: 'insideTopLeft'
                  }}
                />
              )}

              {/* Ngưỡng Safety Stock */}
              {activeProductTrajectory && (
                <ReferenceLine
                  y={activeProductTrajectory.dynamic_safety_stock}
                  stroke="#10b981"
                  strokeDasharray="3 3"
                  label={{
                    value: `Safety Stock: ${activeProductTrajectory.dynamic_safety_stock}`,
                    fill: '#10b981',
                    fontSize: 10,
                    position: 'insideBottomLeft'
                  }}
                />
              )}

              {/* Ngưỡng 0 (Cạn kho hoàn toàn) */}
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
      </div>
    </div>
  );
}
