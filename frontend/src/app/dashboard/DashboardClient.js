'use client';

import { useState, useEffect } from 'react';
import { useAuthStore } from '@/store/useAuthStore';
import { useRouter } from 'next/navigation';
import api from '@/lib/api';
import {
  Layers, ArrowDownLeft, ArrowUpRight, AlertCircle, Loader2, ArrowRight
} from 'lucide-react';
import {
  BarChart, Bar, XAxis, YAxis, CartesianGrid, Tooltip, Legend, ResponsiveContainer,
  PieChart, Pie, Cell
} from 'recharts';
import DynamicForecastWidget from '@/components/dashboard/DynamicForecastWidget';

const COLORS = ['#06b6d4', '#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#ec4899', '#64748b'];

export default function DashboardClient() {
  const { user, logout } = useAuthStore();
  const router = useRouter();

  const [mounted, setMounted] = useState(false);
  const [loading, setLoading] = useState(true);

  // States for metrics
  const [overview, setOverview] = useState({
    total_product_types: 0,
    total_current_stock: 0,
    total_stock_value: 0,
  });
  const [thisMonth, setThisMonth] = useState({
    import_receipts_count: 0,
    export_receipts_count: 0,
  });
  const [alerts, setAlerts] = useState({
    low_stock_count: 0,
    expiring_soon_count: 0,
    expired_count: 0,
    slow_moving_count: 0,
    low_stock: [],
    expiring_soon: [],
    expired: [],
    slow_moving: [],
  });
  const [recentImports, setRecentImports] = useState([]);
  const [recentExports, setRecentExports] = useState([]);
  const [chartData, setChartData] = useState({
    stats_7days: [],
    category_stock: []
  });

  const handleLogout = () => {
    logout();
    window.location.href = '/login';
  };

  const loadDashboardData = async () => {
    setLoading(true);
    try {
      const [dashRes, alertRes, impRes, expRes, statsRes] = await Promise.all([
        api.get('/inventory/dashboard'),
        api.get('/inventory/alerts'),
        api.get('/imports'),
        api.get('/exports'),
        api.get('/inventory/stats'),
      ]);

      setOverview(dashRes.data.overview || {});
      setThisMonth(dashRes.data.this_month || {});
      
      const alertData = alertRes.data || {};
      setAlerts({
        low_stock_count: alertData.summary?.low_stock_count || 0,
        expiring_soon_count: alertData.summary?.expiring_soon_count || 0,
        expired_count: alertData.summary?.expired_count || 0,
        slow_moving_count: alertData.summary?.slow_moving_count || 0,
        low_stock: alertData.low_stock || [],
        expiring_soon: alertData.expiring_soon || [],
        expired: alertData.expired || [],
        slow_moving: alertData.slow_moving || [],
      });

      setRecentImports((impRes.data?.data || []).slice(0, 5));
      setRecentExports((expRes.data?.data || []).slice(0, 5));
      setChartData(statsRes.data || { stats_7days: [], category_stock: [] });
    } catch (err) {
      console.error('Failed to fetch dashboard metrics:', err);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    const timer = setTimeout(() => {
      setMounted(true);
      loadDashboardData();
    }, 0);
    return () => clearTimeout(timer);
  }, []);

  const formatCurrency = (val) =>
    new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(val || 0);

  if (!user) return null;

  if (loading) {
    return (
      <div className="flex h-96 flex-col items-center justify-center gap-3">
        <Loader2 className="h-10 w-10 animate-spin text-indigo-600 dark:text-indigo-400" />
        <p className="text-sm text-slate-500 dark:text-slate-400">Đang phân tích số liệu kho hàng...</p>
      </div>
    );
  }

  return (
    <div className="space-y-6">
      {/* KPI Cards Grid */}
      <div className="grid grid-cols-1 gap-5 sm:grid-cols-2 lg:grid-cols-4">
        {/* Card 1: Total Types */}
        <div className="relative overflow-hidden rounded-2xl border border-slate-200/60 dark:border-slate-800/80 bg-white dark:bg-slate-900/20 p-5 shadow-sm">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-550">Tổng dòng sản phẩm</p>
              <h3 className="mt-2 text-3xl font-bold text-slate-850 dark:text-white">{overview.total_product_types}</h3>
            </div>
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-indigo-50 dark:bg-indigo-950/40 text-indigo-650 dark:text-indigo-400">
              <Layers className="h-5.5 w-5.5" />
            </div>
          </div>
        </div>

        {/* Card 2: Monthly Imports */}
        <div className="relative overflow-hidden rounded-2xl border border-slate-200/60 dark:border-slate-800/80 bg-white dark:bg-slate-900/20 p-5 shadow-sm">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-550">Phiếu nhập tháng này</p>
              <h3 className="mt-2 text-3xl font-bold text-slate-850 dark:text-white">{thisMonth.import_receipts_count}</h3>
            </div>
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-emerald-50 dark:bg-emerald-950/40 text-emerald-650 dark:text-emerald-400">
              <ArrowDownLeft className="h-5.5 w-5.5" />
            </div>
          </div>
        </div>

        {/* Card 3: Monthly Exports */}
        <div className="relative overflow-hidden rounded-2xl border border-slate-200/60 dark:border-slate-800/80 bg-white dark:bg-slate-900/20 p-5 shadow-sm">
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-550">Phiếu xuất kho tháng này</p>
              <h3 className="mt-2 text-3xl font-bold text-slate-850 dark:text-white">{thisMonth.export_receipts_count}</h3>
            </div>
            <div className="flex h-11 w-11 items-center justify-center rounded-xl bg-amber-50 dark:bg-amber-950/40 text-amber-650 dark:text-amber-400">
              <ArrowUpRight className="h-5.5 w-5.5" />
            </div>
          </div>
        </div>

        {/* Card 4: Low Stock Alert */}
        <div
          onClick={() => router.push('/dashboard/replenishments')}
          className="cursor-pointer group relative overflow-hidden rounded-2xl border border-slate-200/60 dark:border-slate-800/80 bg-white dark:bg-slate-900/20 p-5 shadow-sm hover:border-rose-300 dark:hover:border-rose-900/50 transition"
        >
          <div className="flex items-center justify-between">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-400 dark:text-slate-550">Cảnh báo tồn thấp</p>
              <h3 className="mt-2 text-3xl font-bold text-slate-850 dark:text-white">{alerts.low_stock_count}</h3>
              <p className="mt-1 inline-flex items-center gap-1 text-[11px] font-medium text-indigo-600 dark:text-indigo-400">
                Xem AI khuyến nghị <ArrowRight className="h-3 w-3 transition-transform group-hover:translate-x-0.5" />
              </p>
            </div>
            <div className={`flex h-11 w-11 items-center justify-center rounded-xl transition-all ${
              alerts.low_stock_count > 0 
                ? 'bg-rose-50 dark:bg-rose-950/40 text-rose-600 dark:text-rose-400 animate-pulse' 
                : 'bg-slate-50 dark:bg-slate-950/40 text-slate-400'
            }`}>
              <AlertCircle className="h-5.5 w-5.5" />
            </div>
          </div>
        </div>
      </div>

      {/* Inventory Valuation card */}
      <div className="rounded-2xl border border-slate-200/60 dark:border-slate-800/80 bg-gradient-to-r from-indigo-50/50 via-white to-indigo-50/20 dark:from-slate-900/40 dark:via-slate-900/20 dark:to-slate-900/10 p-6 shadow-sm">
        <p className="text-xs font-semibold uppercase tracking-wider text-slate-400">Tổng giá trị lưu trữ kho hiện tại</p>
        <p className="mt-2 text-3xl font-extrabold text-indigo-755 dark:text-indigo-400 tracking-tight">
          {formatCurrency(overview.total_stock_value)}
        </p>
        <p className="mt-1 text-sm text-slate-500">
          Tổng số lượng thực tế: <strong className="text-slate-800 dark:text-slate-200">{overview.total_current_stock?.toLocaleString()}</strong> đơn vị sản phẩm.
        </p>
      </div>

      {/* Widget Quản trị Ngoại cảnh & Biểu đồ dự báo chu kỳ cạn kho + Top 48h */}
      {mounted && <DynamicForecastWidget />}

      {/* Charts Section */}
      {mounted && (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
          {/* Bar Chart: Import/Export last 7 days */}
          <div className="rounded-2xl border border-slate-200/60 dark:border-slate-800 bg-white dark:bg-slate-900/20 p-6 shadow-sm">
            <h3 className="mb-4 text-base font-bold text-slate-850 dark:text-white">Xu hướng xuất nhập kho (7 ngày qua)</h3>
            <div className="h-80 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <BarChart data={chartData.stats_7days}>
                  <CartesianGrid strokeDasharray="3 3" vertical={false} stroke="#e2e8f0" className="dark:stroke-slate-800" />
                  <XAxis
                    dataKey="date"
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: '#64748b', fontSize: 11 }}
                    dy={8}
                  />
                  <YAxis
                    axisLine={false}
                    tickLine={false}
                    tick={{ fill: '#64748b', fontSize: 11 }}
                  />
                  <Tooltip
                    contentStyle={{
                      backgroundColor: 'rgba(15, 23, 42, 0.95)',
                      borderRadius: '12px',
                      border: 'none',
                      color: '#fff',
                      boxShadow: '0 10px 15px -3px rgb(0 0 0 / 0.3)'
                    }}
                    cursor={{ fill: 'rgba(99, 102, 241, 0.05)' }}
                  />
                  <Legend iconType="circle" wrapperStyle={{ paddingTop: '15px', fontSize: 12 }} />
                  <Bar name="Nhập kho" dataKey="import" fill="#06b6d4" radius={[4, 4, 0, 0]} />
                  <Bar name="Xuất kho" dataKey="export" fill="#f59e0b" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Pie Chart: Inventory by Category */}
          <div className="rounded-2xl border border-slate-200/60 dark:border-slate-800 bg-white dark:bg-slate-900/20 p-6 shadow-sm flex flex-col">
            <h3 className="mb-4 text-base font-bold text-slate-850 dark:text-white">Cơ cấu lưu lượng theo danh mục</h3>
            <div className="flex-1 grid grid-cols-1 sm:grid-cols-2 items-center gap-4">
              <div className="h-64 w-full">
                <ResponsiveContainer width="100%" height="100%">
                  <PieChart>
                    <Pie
                      data={chartData.category_stock.filter(item => item.value > 0)}
                      cx="50%"
                      cy="50%"
                      innerRadius={60}
                      outerRadius={85}
                      paddingAngle={4}
                      dataKey="value"
                      nameKey="name"
                      stroke="none"
                    >
                      {chartData.category_stock.filter(item => item.value > 0).map((entry, index) => (
                        <Cell key={`cell-${index}`} fill={COLORS[index % COLORS.length]} />
                      ))}
                    </Pie>
                    <Tooltip
                      contentStyle={{
                        backgroundColor: 'rgba(15, 23, 42, 0.95)',
                        borderRadius: '12px',
                        border: 'none',
                        color: '#fff',
                      }}
                      formatter={(value) => [`${value.toLocaleString()} đơn vị`, 'Lưu lượng']}
                    />
                  </PieChart>
                </ResponsiveContainer>
              </div>

              <div className="space-y-3.5 max-h-60 overflow-y-auto pr-1">
                {(() => {
                  const total = chartData.category_stock.reduce((sum, item) => sum + item.value, 0);
                  return chartData.category_stock
                    .filter(item => item.value > 0)
                    .sort((a, b) => b.value - a.value)
                    .map((item, index) => {
                      const percent = total > 0 ? (item.value / total) * 100 : 0;
                      return (
                        <div key={index} className="flex flex-col gap-1">
                          <div className="flex items-center justify-between text-xs">
                            <div className="flex items-center gap-2">
                              <div
                                className="w-2.5 h-2.5 rounded-full shrink-0"
                                style={{ backgroundColor: COLORS[index % COLORS.length] }}
                              />
                              <span className="font-semibold text-slate-700 dark:text-slate-300 truncate max-w-[130px]" title={item.name}>
                                {item.name}
                              </span>
                            </div>
                            <span className="font-bold text-slate-800 dark:text-slate-200">{percent.toFixed(1)}%</span>
                          </div>
                          <div className="w-full h-1 bg-slate-100 dark:bg-slate-800 rounded-full overflow-hidden">
                            <div
                              className="h-full rounded-full transition-all duration-500"
                              style={{
                                width: `${percent}%`,
                                backgroundColor: COLORS[index % COLORS.length]
                              }}
                            />
                          </div>
                        </div>
                      );
                    });
                })()}
              </div>
            </div>
          </div>
        </div>
      )}

      {/* Tables: Recent Imports & Exports */}
      <div className="grid grid-cols-1 gap-6 lg:grid-cols-2">
        {/* Recent Imports */}
        <div className="rounded-2xl border border-slate-200/60 dark:border-slate-800 bg-white dark:bg-slate-900/20 p-5 shadow-sm flex flex-col h-[380px]">
          <h3 className="mb-4 text-base font-bold text-slate-850 dark:text-white flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-emerald-500"></span>
            Nhập kho gần đây
          </h3>
          
          <div className="flex-1 overflow-y-auto pr-1 space-y-3 scrollbar-thin">
            {recentImports.length === 0 ? (
              <p className="text-xs text-slate-400 py-8 text-center">Chưa có giao dịch nhập kho.</p>
            ) : (
              recentImports.map(imp => (
                <div key={imp.id} className="p-3 border border-slate-100 dark:border-slate-800/80 rounded-xl bg-slate-50/40 dark:bg-slate-950/20 flex flex-col gap-1 hover:border-indigo-500/30 transition-colors">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono font-bold text-indigo-650 dark:text-indigo-400">{imp.receipt_code}</span>
                    <span className="text-[10px] text-slate-400">{imp.import_date}</span>
                  </div>
                  <div className="text-xs font-semibold text-slate-700 dark:text-slate-300 truncate">{imp.supplier_name}</div>
                  <div className="flex justify-between items-center mt-1">
                    <span className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-bold ${
                      imp.status === 'COMPLETED' ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/30' : 'bg-amber-50 text-amber-600'
                    }`}>{imp.status}</span>
                    <span className="text-xs font-extrabold text-slate-800 dark:text-slate-200">{formatCurrency(imp.total_amount)}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>

        {/* Recent Exports */}
        <div className="rounded-2xl border border-slate-200/60 dark:border-slate-800 bg-white dark:bg-slate-900/20 p-5 shadow-sm flex flex-col h-[380px]">
          <h3 className="mb-4 text-base font-bold text-slate-850 dark:text-white flex items-center gap-2">
            <span className="h-2 w-2 rounded-full bg-amber-500"></span>
            Xuất kho gần đây
          </h3>
          
          <div className="flex-1 overflow-y-auto pr-1 space-y-3 scrollbar-thin">
            {recentExports.length === 0 ? (
              <p className="text-xs text-slate-400 py-8 text-center">Chưa có giao dịch xuất kho.</p>
            ) : (
              recentExports.map(exp => (
                <div key={exp.id} className="p-3 border border-slate-100 dark:border-slate-800/80 rounded-xl bg-slate-50/40 dark:bg-slate-950/20 flex flex-col gap-1 hover:border-indigo-500/30 transition-colors">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-mono font-bold text-indigo-650 dark:text-indigo-400">{exp.receipt_code}</span>
                    <span className="text-[10px] text-slate-400">{exp.export_date}</span>
                  </div>
                  <div className="text-xs text-slate-500 flex items-center gap-1">
                    <span>Lý do:</span>
                    <span className="font-bold text-slate-700 dark:text-slate-300">{exp.reason}</span>
                  </div>
                  <div className="flex justify-between items-center mt-1">
                    <span className={`inline-block px-1.5 py-0.5 rounded text-[10px] font-bold ${
                      exp.status === 'COMPLETED' ? 'bg-emerald-50 text-emerald-600 dark:bg-emerald-950/30' : 'bg-amber-50 text-amber-600'
                    }`}>{exp.status}</span>
                    <span className="text-xs font-extrabold text-slate-800 dark:text-slate-200">{formatCurrency(exp.total_amount)}</span>
                  </div>
                </div>
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
