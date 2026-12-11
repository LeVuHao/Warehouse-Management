'use client';

import { useCallback, useEffect, useState } from 'react';
import { Activity, FileSpreadsheet, Loader2, PackageSearch, Search, Warehouse } from 'lucide-react';
import * as XLSX from 'xlsx';
import api from '@/lib/api';
import { useScenarioStore } from '@/store/useScenarioStore';

const formatNumber = (value) => Number(value || 0).toLocaleString('vi-VN');

const RISK_STYLES = {
  OUT_OF_STOCK: { label: 'Đã cạn kho', cls: 'bg-rose-100 text-rose-700 border-rose-300' },
  CRITICAL: { label: 'Nguy cấp 48h', cls: 'bg-red-100 text-red-700 border-red-300' },
  WARNING: { label: 'Dưới ROP', cls: 'bg-amber-100 text-amber-700 border-amber-300' },
  SAFE: { label: 'An toàn', cls: 'bg-emerald-100 text-emerald-700 border-emerald-300' },
};

export default function InventoryPage() {
  const { currentScenario, config } = useScenarioStore();
  const [inventory, setInventory] = useState([]);
  const [loading, setLoading] = useState(true);
  const [search, setSearch] = useState('');
  const [lowStockOnly, setLowStockOnly] = useState(false);

  const loadInventory = useCallback(async () => {
    setLoading(true);
    try {
      const params = { scenario: currentScenario };
      if (lowStockOnly) params.low_stock_only = true;
      const res = await api.get('/inventory', { params });
      setInventory(res.data.inventory || []);
    } catch (error) {
      console.error('Failed to load inventory:', error);
      setInventory([]);
    } finally {
      setLoading(false);
    }
  }, [lowStockOnly, currentScenario]);

  useEffect(() => {
    const timer = setTimeout(() => {
      loadInventory();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadInventory]);

  const filteredInventory = inventory.filter((item) => {
    const term = search.toLowerCase();
    return (
      item.product_code?.toLowerCase().includes(term) ||
      item.product_name?.toLowerCase().includes(term) ||
      item.category?.toLowerCase().includes(term)
    );
  });

  const exportExcel = () => {
    const rows = filteredInventory.map((item, index) => ({
      STT: index + 1,
      'Mã SP': item.product_code,
      'Tên sản phẩm': item.product_name,
      'Danh mục': item.category,
      'Đơn vị': item.unit,
      'Tổng nhập': item.total_imported,
      'Tổng xuất': item.total_exported,
      'Tồn hiện tại': item.current_stock,
      'Ngưỡng tối thiểu': item.min_stock,
      'ROP Động AI': item.dynamic_rop ?? item.min_stock,
      'Tốc độ bán (đv/ngày)': item.daily_demand_adj ?? 0,
      'Dự kiến cạn (ngày)': item.days_to_stockout ?? 999,
    }));
    const worksheet = XLSX.utils.json_to_sheet(rows);
    const workbook = XLSX.utils.book_new();
    XLSX.utils.book_append_sheet(workbook, worksheet, 'BaoCaoTonKho');
    XLSX.writeFile(workbook, `Bao_Cao_Ton_Kho_${new Date().toISOString().split('T')[0]}.xlsx`);
  };

  return (
    <div className="space-y-6">
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-col gap-4 md:flex-row md:items-center md:justify-between">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-cyan-500 text-white shadow-lg shadow-cyan-200">
              <Warehouse className="h-5 w-5" />
            </div>
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <h1 className="text-xl font-bold text-slate-800">Tồn kho & Sức khỏe AI</h1>
                <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-0.5 text-xs font-semibold text-indigo-700 border border-indigo-200">
                  <Activity className="h-3.5 w-3.5" /> {config.label}
                </span>
              </div>
              <p className="text-sm text-slate-500">
                Theo dõi tồn thực tế song song với Dynamic ROP, tốc độ tiêu thụ WMA và cảnh báo mùa vụ.
              </p>
            </div>
          </div>

          <button
            onClick={exportExcel}
            disabled={filteredInventory.length === 0}
            className="inline-flex items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-lg shadow-emerald-200 transition hover:bg-emerald-700 disabled:opacity-50 disabled:shadow-none"
          >
            <FileSpreadsheet className="h-4 w-4" />
            Xuất Excel
          </button>
        </div>
      </div>

      <div className="flex flex-col gap-3 rounded-2xl border border-slate-200 bg-white p-4 shadow-sm md:flex-row md:items-center">
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-slate-400" />
          <input
            value={search}
            onChange={(event) => setSearch(event.target.value)}
            placeholder="Tìm theo mã, tên sản phẩm hoặc danh mục..."
            className="w-full rounded-xl border border-slate-300 bg-white py-2.5 pl-10 pr-3 text-sm outline-none transition focus:border-cyan-500 focus:ring-1 focus:ring-cyan-500"
          />
        </div>
        <label className="flex items-center gap-2 rounded-xl border border-slate-200 px-3 py-2.5 text-sm font-semibold text-slate-600">
          <input
            type="checkbox"
            checked={lowStockOnly}
            onChange={(event) => setLowStockOnly(event.target.checked)}
            className="h-4 w-4 rounded border-slate-300 text-cyan-600 focus:ring-cyan-500"
          />
          Chỉ xem tồn thấp
        </label>
      </div>

      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        {loading ? (
          <div className="flex h-56 items-center justify-center">
            <Loader2 className="h-8 w-8 animate-spin text-cyan-500" />
          </div>
        ) : filteredInventory.length === 0 ? (
          <div className="flex h-56 flex-col items-center justify-center gap-2 text-center text-slate-500">
            <PackageSearch className="h-10 w-10 text-slate-300" />
            <p className="text-sm font-semibold">Chưa có dữ liệu tồn kho phù hợp</p>
            <p className="text-xs">Dữ liệu sẽ xuất hiện sau khi có phiếu nhập/xuất hoàn tất.</p>
          </div>
        ) : (
          <div className="overflow-x-auto">
            <table className="w-full text-left text-sm">
              <thead className="bg-slate-50 text-xs uppercase tracking-wider text-slate-600">
                <tr>
                  <th className="px-4 py-4">Mã SP</th>
                  <th className="px-4 py-4">Tên sản phẩm</th>
                  <th className="px-4 py-4">Danh mục</th>
                  <th className="px-4 py-4 text-right">Nhập / Xuất</th>
                  <th className="px-4 py-4 text-right">Tồn / Min</th>
                  <th className="px-4 py-4 text-right">Tốc độ & ROP Động</th>
                  <th className="px-4 py-4">Trạng thái AI & Mùa vụ</th>
                </tr>
              </thead>
              <tbody>
                {filteredInventory.map((item) => {
                  const isLow = Number(item.current_stock || 0) < Number(item.min_stock || 0);
                  const riskCfg = RISK_STYLES[item.risk_level] || RISK_STYLES.SAFE;
                  const dtsText =
                    item.days_to_stockout >= 999
                      ? 'Ổn định dài hạn'
                      : item.days_to_stockout <= 0
                      ? 'Cạn hàng (0d)'
                      : `Cạn sau ~${item.days_to_stockout} ngày`;

                  return (
                    <tr key={item.product_id} className="border-t border-slate-100 hover:bg-slate-50/70">
                      <td className="px-4 py-4 font-mono text-xs font-semibold text-cyan-700">{item.product_code}</td>
                      <td className="px-4 py-4">
                        <div className="font-semibold text-slate-800">{item.product_name}</div>
                        <div className="text-xs text-slate-400">ĐVT: {item.unit || '-'}</div>
                      </td>
                      <td className="px-4 py-4 text-slate-500 text-xs">{item.category || '-'}</td>
                      <td className="px-4 py-4 text-right text-xs text-slate-600">
                        <div>+{formatNumber(item.total_imported)}</div>
                        <div className="text-slate-400">-{formatNumber(item.total_exported)}</div>
                      </td>
                      <td className="px-4 py-4 text-right">
                        <span className={`font-bold ${isLow ? 'text-red-600' : 'text-emerald-600'}`}>
                          {formatNumber(item.current_stock)}
                        </span>
                        <span className="text-xs text-slate-400"> / {formatNumber(item.min_stock)}</span>
                      </td>
                      <td className="px-4 py-4 text-right text-xs">
                        <div className="font-semibold text-indigo-700">ROP: {formatNumber(item.dynamic_rop ?? item.min_stock)}</div>
                        <div className="text-slate-500">~{item.daily_demand_adj ?? 0} {item.unit}/ngày</div>
                      </td>
                      <td className="px-4 py-4">
                        <div className="flex flex-col items-start gap-1">
                          <span className={`inline-block rounded-full border px-2 py-0.5 text-[11px] font-bold ${riskCfg.cls}`}>
                            {riskCfg.label} • {dtsText}
                          </span>
                          {item.seasonal_badge && item.seasonal_badge !== 'Tiêu chuẩn' && (
                            <span className="inline-block rounded bg-sky-50 px-2 py-0.5 text-[10.5px] font-medium text-sky-700 border border-sky-200">
                              {item.seasonal_badge}
                            </span>
                          )}
                        </div>
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
      </div>
    </div>
  );
}
