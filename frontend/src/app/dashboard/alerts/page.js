'use client';

import { useEffect, useMemo, useState, useCallback } from 'react';
import {
  AlertTriangle, CalendarClock, Clock, Loader2, ShieldAlert,
  TrendingDown, Trash2, Sparkles, TrendingUp, Tag, ArrowLeftRight, XCircle, RefreshCw,
} from 'lucide-react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/useAuthStore';

// ── Tab config ──────────────────────────────────────────────────────────────
const tabs = [
  { key: 'low_stock',     label: 'Tồn thấp',    icon: AlertTriangle, active: 'bg-red-500 text-white shadow-lg shadow-red-200',    idle: 'bg-white text-red-600 border-red-200 hover:bg-red-50' },
  { key: 'expiring_soon', label: 'Sắp hết hạn', icon: CalendarClock, active: 'bg-yellow-500 text-white shadow-lg shadow-yellow-200', idle: 'bg-white text-yellow-600 border-yellow-200 hover:bg-yellow-50' },
  { key: 'expired',       label: 'Đã hết hạn',  icon: TrendingDown,  active: 'bg-red-600 text-white shadow-lg shadow-red-200',    idle: 'bg-white text-red-700 border-red-200 hover:bg-red-50' },
  { key: 'slow_moving',   label: 'Tồn lâu',     icon: Clock,         active: 'bg-orange-500 text-white shadow-lg shadow-orange-200', idle: 'bg-white text-orange-600 border-orange-200 hover:bg-orange-50' },
];

// ── Risk badge ───────────────────────────────────────────────────────────────
const RISK_CONFIG = {
  CRITICAL: { label: 'Nguy cấp',    cls: 'bg-red-100 text-red-700 border border-red-300' },
  HIGH:     { label: 'Cao',         cls: 'bg-orange-100 text-orange-700 border border-orange-300' },
  MEDIUM:   { label: 'Trung bình',  cls: 'bg-yellow-100 text-yellow-700 border border-yellow-300' },
  LOW:      { label: 'An toàn',     cls: 'bg-green-100 text-green-700 border border-green-300' },
  EXPIRED:  { label: 'Hết hạn',     cls: 'bg-red-200 text-red-800 border border-red-400' },
};

function RiskBadge({ level }) {
  const cfg = RISK_CONFIG[level] || RISK_CONFIG.LOW;
  return (
    <span className={`inline-block rounded-full px-2.5 py-0.5 text-xs font-bold ${cfg.cls}`}>
      {cfg.label}
    </span>
  );
}

// ── Risk Gauge (SVG arc) ─────────────────────────────────────────────────────
function RiskGauge({ score = 0 }) {
  // score: 0.0 → 1.0
  const pct = Math.min(1, Math.max(0, score));
  const COLOR = pct >= 0.8 ? '#ef4444' : pct >= 0.5 ? '#f97316' : pct >= 0.2 ? '#eab308' : '#22c55e';
  const r = 20, cx = 28, cy = 28;
  const circumference = Math.PI * r; // half circle
  const dash = pct * circumference;

  return (
    <svg width="56" height="34" viewBox="0 0 56 36" className="flex-shrink-0">
      {/* track */}
      <path d={`M 8 28 A ${r} ${r} 0 0 1 48 28`} fill="none" stroke="#e2e8f0" strokeWidth="6" strokeLinecap="round" />
      {/* fill */}
      <path
        d={`M 8 28 A ${r} ${r} 0 0 1 48 28`}
        fill="none" stroke={COLOR} strokeWidth="6" strokeLinecap="round"
        strokeDasharray={`${dash} ${circumference}`}
      />
      <text x="28" y="34" textAnchor="middle" fontSize="9" fontWeight="700" fill={COLOR}>
        {Math.round(pct * 100)}%
      </text>
    </svg>
  );
}

// ── Action type label ─────────────────────────────────────────────────────────
const ACTION_CONFIG = {
  EMERGENCY_SELL:      { label: 'Xả khẩn cấp',   icon: XCircle,       cls: 'bg-red-50 text-red-700' },
  RETURN_OR_DISCOUNT:  { label: 'Trả / Chiết khấu', icon: ArrowLeftRight, cls: 'bg-orange-50 text-orange-700' },
  PROMOTIONAL_DISCOUNT:{ label: 'Khuyến mãi',    icon: Tag,            cls: 'bg-yellow-50 text-yellow-700' },
  DISPOSE:             { label: 'Tiêu hủy',       icon: Trash2,         cls: 'bg-slate-100 text-slate-600' },
};

function ActionBadge({ type }) {
  const cfg = ACTION_CONFIG[type] || ACTION_CONFIG.PROMOTIONAL_DISCOUNT;
  const Icon = cfg.icon;
  return (
    <span className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-xs font-semibold ${cfg.cls}`}>
      <Icon className="h-3.5 w-3.5" />
      {cfg.label}
    </span>
  );
}

// ── Main page ────────────────────────────────────────────────────────────────
export default function AlertsPage() {
  const { user } = useAuthStore();
  const [activeTab, setActiveTab] = useState('low_stock');
  const [alerts, setAlerts] = useState({});
  const [loading, setLoading] = useState(true);
  const [isDisposing, setIsDisposing] = useState(false);
  const [disposeConfirmItem, setDisposeConfirmItem] = useState(null);

  // AI Liquidation state
  const [aiAdvice, setAiAdvice] = useState([]);
  const [aiLoading, setAiLoading] = useState(false);
  const [aiLoaded, setAiLoaded] = useState(false);
  const [showAiPanel, setShowAiPanel] = useState(false);

  const loadAlerts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get('/inventory/alerts');
      setAlerts(res.data || {});
    } catch (error) {
      console.error('Failed to load alerts:', error);
      setAlerts({});
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => { loadAlerts(); }, [loadAlerts]);

  const handleDisposeClick = (item) => {
    if (user?.role !== 'admin') {
      alert('Chỉ Admin mới có quyền tiêu hủy lô hàng.');
      return;
    }
    setDisposeConfirmItem(item);
  };

  const confirmDisposeLot = async () => {
    if (!disposeConfirmItem) return;
    setIsDisposing(true);
    try {
      await api.post('/inventory/alerts/dispose', {
        import_detail_id: disposeConfirmItem.lot_id,
        product_id: disposeConfirmItem.product_id,
        quantity: disposeConfirmItem.available_lot_stock,
      });
      await loadAlerts();
      setDisposeConfirmItem(null);
    } catch (error) {
      alert(error.response?.data?.error || 'Lỗi khi tiêu hủy lô hàng.');
    } finally {
      setIsDisposing(false);
    }
  };

  const loadAiAdvice = async () => {
    setAiLoading(true);
    setShowAiPanel(true);
    try {
      const res = await api.get('/inventory/alerts/ai-liquidation');
      setAiAdvice(res.data?.advice || []);
      setAiLoaded(true);
    } catch (err) {
      console.error('AI liquidation error:', err);
      setAiAdvice([]);
    } finally {
      setAiLoading(false);
    }
  };

  const data = useMemo(() => alerts[activeTab] || [], [alerts, activeTab]);
  const summary = alerts.summary || {};

  // ── Expiring Soon — Enhanced table with RiskGauge ────────────────────────
  const renderExpiringSoonTable = () => (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-sm text-slate-600">
          <tr>
            {['Mã SP', 'Tên sản phẩm', 'Mã lô', 'Ngày hết hạn', 'Còn lại (ngày)', 'Tốc độ bán/ngày', 'Cần (ngày) để bán hết', 'Mức độ rủi ro', 'Chỉ số rủi ro'].map(col => (
              <th key={col} className="px-4 py-4 whitespace-nowrap">{col}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((item, idx) => (
            <tr
              key={`es-${item.lot_id}-${idx}`}
              className={`border-t border-slate-100 hover:bg-slate-50/70 ${item.risk_level === 'CRITICAL' ? 'bg-red-50/40' : item.risk_level === 'HIGH' ? 'bg-orange-50/30' : ''}`}
            >
              <td className="px-4 py-3 font-mono text-xs font-semibold text-cyan-700">{item.product_code}</td>
              <td className="px-4 py-3 text-slate-700 max-w-[180px]">{item.product_name}</td>
              <td className="px-4 py-3 font-mono text-xs text-slate-500">{item.batch_code || '—'}</td>
              <td className="px-4 py-3 text-slate-700">
                {item.expiry_date ? new Date(item.expiry_date).toLocaleDateString('vi-VN') : '—'}
              </td>
              <td className="px-4 py-3">
                <span className={`font-bold ${item.days_until_expiry <= 7 ? 'text-red-600' : item.days_until_expiry <= 15 ? 'text-orange-500' : 'text-yellow-600'}`}>
                  {item.days_until_expiry} ngày
                </span>
              </td>
              <td className="px-4 py-3 text-slate-600">
                {item.daily_velocity ? `${item.daily_velocity} ${item.unit}/ngày` : '—'}
              </td>
              <td className="px-4 py-3">
                {item.days_needed_to_sell != null ? (
                  <span className={`font-semibold ${item.will_expire_before_sold ? 'text-red-600' : 'text-green-600'}`}>
                    {item.days_needed_to_sell} ngày
                    {item.will_expire_before_sold && <span className="ml-1 text-xs">(⚠️ không kịp!)</span>}
                  </span>
                ) : '—'}
              </td>
              <td className="px-4 py-3">
                <RiskBadge level={item.risk_level} />
              </td>
              <td className="px-4 py-3">
                <RiskGauge score={item.expiry_risk_score || 0} />
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  // ── Low Stock table ────────────────────────────────────────────────────────
  const renderLowStockTable = () => (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-sm text-slate-600">
          <tr>
            {['Mã SP', 'Tên sản phẩm', 'ĐVT', 'Tồn hiện tại', 'Ngưỡng tối thiểu', 'Cần nhập thêm'].map(col => (
              <th key={col} className="px-4 py-4">{col}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((item, idx) => (
            <tr key={`ls-${item.product_id}-${idx}`} className="border-t border-slate-100 hover:bg-slate-50/70">
              <td className="px-4 py-3 font-mono text-xs font-semibold text-cyan-700">{item.product_code}</td>
              <td className="px-4 py-3 text-slate-700">{item.product_name}</td>
              <td className="px-4 py-3 text-slate-600">{item.unit}</td>
              <td className="px-4 py-3 font-semibold text-slate-700">{item.current_stock}</td>
              <td className="px-4 py-3 text-slate-600">{item.min_stock}</td>
              <td className="px-4 py-3"><span className="font-bold text-red-600">{item.shortage}</span></td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  // ── Expired table ──────────────────────────────────────────────────────────
  const renderExpiredTable = () => (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-sm text-slate-600">
          <tr>
            {['Mã SP', 'Tên sản phẩm', 'Mã lô', 'Ngày hết hạn', 'Còn lại', 'Tình trạng', 'Thao tác'].map(col => (
              <th key={col} className="px-4 py-4">{col}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((item, idx) => (
            <tr key={`ex-${item.lot_id}-${idx}`} className="border-t border-slate-100 bg-red-50/20 hover:bg-red-50/40">
              <td className="px-4 py-3 font-mono text-xs font-semibold text-cyan-700">{item.product_code}</td>
              <td className="px-4 py-3 text-slate-700">{item.product_name}</td>
              <td className="px-4 py-3 font-mono text-xs text-slate-500">{item.batch_code || '—'}</td>
              <td className="px-4 py-3 text-slate-700">
                {item.expiry_date ? new Date(item.expiry_date).toLocaleDateString('vi-VN') : '—'}
              </td>
              <td className="px-4 py-3 font-semibold text-slate-700">{item.current_lot_stock}</td>
              <td className="px-4 py-3">
                <span className="font-bold text-red-600">Quá hạn {Math.abs(item.days_until_expiry || 0)} ngày</span>
              </td>
              <td className="px-4 py-3">
                <button
                  onClick={() => handleDisposeClick(item)}
                  className="inline-flex items-center gap-1.5 rounded-lg bg-red-50 px-3 py-1.5 text-xs font-semibold text-red-600 hover:bg-red-100 transition-colors border border-red-200"
                >
                  <Trash2 className="h-3.5 w-3.5" /> Tiêu hủy
                </button>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  // ── Slow Moving table ──────────────────────────────────────────────────────
  const renderSlowMovingTable = () => (
    <div className="overflow-x-auto">
      <table className="w-full text-left text-sm">
        <thead className="bg-slate-50 text-sm text-slate-600">
          <tr>
            {['Mã SP', 'Tên sản phẩm', 'ĐVT', 'Tồn hiện tại', 'Xuất lần cuối', 'Số ngày chưa xuất'].map(col => (
              <th key={col} className="px-4 py-4">{col}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.map((item, idx) => (
            <tr key={`sm-${item.product_id}-${idx}`} className="border-t border-slate-100 hover:bg-slate-50/70">
              <td className="px-4 py-3 font-mono text-xs font-semibold text-cyan-700">{item.product_code}</td>
              <td className="px-4 py-3 text-slate-700">{item.product_name}</td>
              <td className="px-4 py-3 text-slate-600">{item.unit}</td>
              <td className="px-4 py-3 font-semibold text-slate-700">{item.current_stock}</td>
              <td className="px-4 py-3 text-slate-600">
                {item.last_export_date ? new Date(item.last_export_date).toLocaleDateString('vi-VN') : 'Chưa từng xuất'}
              </td>
              <td className="px-4 py-3">
                <span className="font-bold text-orange-600">
                  {item.days_since_last_export != null ? `${item.days_since_last_export} ngày` : 'Chưa rõ'}
                </span>
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  const renderTable = () => {
    if (data.length === 0) {
      return (
        <div className="flex h-56 flex-col items-center justify-center gap-2 text-center text-slate-500">
          <ShieldAlert className="h-10 w-10 text-slate-300" />
          <p className="text-sm font-semibold">
            {activeTab === 'low_stock' ? 'Tất cả sản phẩm đều ổn định.'
              : activeTab === 'expiring_soon' ? 'Không có lô hàng nào sắp hết hạn.'
              : activeTab === 'expired' ? 'Không có lô hàng hết hạn.'
              : 'Không có sản phẩm tồn lâu.'}
          </p>
        </div>
      );
    }
    if (activeTab === 'expiring_soon') return renderExpiringSoonTable();
    if (activeTab === 'low_stock') return renderLowStockTable();
    if (activeTab === 'expired') return renderExpiredTable();
    return renderSlowMovingTable();
  };

  const tabTitle = {
    low_stock: 'Cảnh báo tồn thấp',
    expiring_soon: 'Trung tâm Giám sát Hạn dùng (ExpiryRisk)',
    expired: 'Cảnh báo hàng đã hết hạn',
    slow_moving: 'Cảnh báo tồn lâu',
  };
  const tabDesc = {
    low_stock: 'Danh sách sản phẩm có tồn kho dưới ngưỡng tối thiểu.',
    expiring_soon: 'Lô hàng sắp hết hạn — tính chỉ số ExpiryRiskIndex theo tốc độ bán (D) và số ngày còn lại. Lô càng đỏ = nguy cơ tiêu hủy càng cao.',
    expired: 'Danh sách các lô hàng đã quá hạn sử dụng, cần xử lý trả NCC hoặc hủy theo quy trình.',
    slow_moving: 'Sản phẩm còn tồn nhưng chưa có phiếu xuất bán trong 30 ngày qua.',
  };

  return (
    <div className="space-y-6">
      {/* Header */}
      <div className="rounded-2xl border border-slate-200 bg-white p-5 shadow-sm">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-cyan-500 text-white shadow-lg shadow-cyan-200">
              <ShieldAlert className="h-5 w-5" />
            </div>
            <div>
              <h1 className="text-xl font-bold text-slate-800">{tabTitle[activeTab]}</h1>
              <p className="text-sm text-slate-500">{tabDesc[activeTab]}</p>
            </div>
          </div>
          {/* Summary badges */}
          <div className="flex flex-wrap gap-2 text-xs font-semibold">
            {summary.critical_expiry_count > 0 && (
              <span className="rounded-full bg-red-100 px-3 py-1 text-red-700 border border-red-200">
                🔴 {summary.critical_expiry_count} lô nguy cấp
              </span>
            )}
            {summary.expiring_soon_count > 0 && (
              <span className="rounded-full bg-yellow-100 px-3 py-1 text-yellow-700 border border-yellow-200">
                ⚠️ {summary.expiring_soon_count} lô sắp hết hạn
              </span>
            )}
            {summary.expired_count > 0 && (
              <span className="rounded-full bg-red-200 px-3 py-1 text-red-800 border border-red-300">
                ❌ {summary.expired_count} lô đã hết hạn
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Tabs */}
      <div className="flex flex-wrap gap-2">
        {tabs.map((tab) => {
          const Icon = tab.icon;
          const isActive = activeTab === tab.key;
          const count = (alerts[tab.key] || []).length;
          return (
            <button
              key={tab.key}
              onClick={() => setActiveTab(tab.key)}
              className={`inline-flex items-center gap-2 rounded-xl border px-5 py-2.5 text-sm font-semibold transition ${isActive ? tab.active : tab.idle}`}
            >
              <Icon className="h-4 w-4" />
              {tab.label}
              {count > 0 && (
                <span className="rounded-full bg-white/30 px-2 py-0.5 text-xs font-bold">{count}</span>
              )}
            </button>
          );
        })}
      </div>

      {/* AI Liquidation Button — chỉ hiện ở tab Sắp hết hạn */}
      {activeTab === 'expiring_soon' && user?.role === 'admin' && (
        <div className="flex items-center gap-3">
          <button
            onClick={loadAiAdvice}
            disabled={aiLoading}
            className="inline-flex items-center gap-2 rounded-xl bg-gradient-to-r from-violet-600 to-cyan-500 px-5 py-2.5 text-sm font-semibold text-white shadow-lg hover:from-violet-700 hover:to-cyan-600 transition disabled:opacity-60"
          >
            {aiLoading ? <Loader2 className="h-4 w-4 animate-spin" /> : <Sparkles className="h-4 w-4" />}
            {aiLoading ? 'AI đang phân tích...' : 'AI Đề xuất Kịch bản Xả hàng'}
          </button>
          {aiLoaded && (
            <button onClick={() => setShowAiPanel(v => !v)} className="text-sm text-slate-500 hover:text-slate-700 underline underline-offset-2">
              {showAiPanel ? 'Ẩn kết quả' : 'Xem kết quả AI'}
            </button>
          )}
        </div>
      )}

      {/* AI Liquidation Panel */}
      {showAiPanel && activeTab === 'expiring_soon' && (
        <div className="rounded-2xl border border-violet-200 bg-gradient-to-br from-violet-50 to-white shadow-sm overflow-hidden">
          <div className="flex items-center gap-3 border-b border-violet-100 bg-violet-50 px-5 py-3">
            <Sparkles className="h-5 w-5 text-violet-600" />
            <h2 className="font-bold text-violet-800">Kịch bản Xả hàng Thông minh — Gemini AI</h2>
            <span className="ml-auto text-xs text-violet-500">{aiAdvice.length} lô được phân tích</span>
          </div>

          {aiLoading ? (
            <div className="flex h-40 items-center justify-center gap-3 text-violet-600">
              <Loader2 className="h-6 w-6 animate-spin" />
              <span className="text-sm font-medium">Đang phân tích lô hàng và tính toán chiến lược...</span>
            </div>
          ) : aiAdvice.length === 0 ? (
            <div className="flex h-32 items-center justify-center text-slate-500 text-sm">
              Không có lô hàng nào cần tư vấn xả hàng khẩn cấp.
            </div>
          ) : (
            <div className="divide-y divide-violet-100">
              {aiAdvice.map((item, idx) => (
                <div key={`ai-${item.lot_id}-${idx}`} className="flex gap-4 p-5 hover:bg-violet-50/50 transition">
                  {/* Risk gauge */}
                  <div className="flex flex-col items-center gap-1 flex-shrink-0">
                    <RiskBadge level={item.risk_level} />
                    <span className="text-xs text-slate-500 mt-1">{item.days_until_expiry}ngày còn lại</span>
                  </div>
                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <span className="font-bold text-slate-800">{item.product_name}</span>
                      <span className="font-mono text-xs text-slate-400">{item.batch_code}</span>
                      <ActionBadge type={item.action_type} />
                      {item.discount_pct > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-green-100 px-2.5 py-0.5 text-xs font-bold text-green-700 border border-green-200">
                          <TrendingUp className="h-3 w-3" /> Chiết khấu {item.discount_pct}%
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-slate-600 leading-relaxed">{item.reason}</p>
                    {item.estimated_recovery > 0 && (
                      <p className="mt-1 text-xs text-green-700 font-semibold">
                        💰 Thu hồi ước tính: {item.estimated_recovery.toLocaleString('vi-VN')} đ
                        {item.potential_loss > 0 && (
                          <span className="ml-2 text-red-500 font-normal">
                            (Rủi ro mất: {item.potential_loss.toLocaleString('vi-VN')} đ)
                          </span>
                        )}
                      </p>
                    )}
                  </div>
                  {/* Qty */}
                  <div className="text-right flex-shrink-0">
                    <span className="text-lg font-bold text-slate-700">{item.available_qty}</span>
                    <span className="text-xs text-slate-400 block">{item.unit}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {/* Main table */}
      <div className="overflow-hidden rounded-2xl border border-slate-200 bg-white shadow-sm">
        {loading ? (
          <div className="flex h-56 items-center justify-center">
            <Loader2 className="h-8 w-8 animate-spin text-cyan-500" />
          </div>
        ) : renderTable()}
      </div>

      {/* Dispose Modal */}
      {disposeConfirmItem && (
        <div className="fixed inset-0 z-[60] flex items-center justify-center p-4 bg-slate-950/65 backdrop-blur-sm">
          <div className="w-full max-w-md rounded-2xl bg-white border border-slate-200 shadow-2xl flex flex-col">
            <div className="p-6">
              <div className="flex items-center gap-3 text-red-600 mb-4">
                <AlertTriangle className="h-6 w-6" />
                <h3 className="text-lg font-bold">Xác nhận tiêu hủy</h3>
              </div>
              <p className="text-sm text-slate-600">
                Lô hàng này đã hết hạn. Bạn có chắc chắn muốn lập phiếu xuất tiêu hủy toàn bộ số tồn còn lại (
                <strong>{disposeConfirmItem.available_lot_stock || disposeConfirmItem.current_lot_stock} {disposeConfirmItem.unit}</strong>) không?
              </p>
              <p className="text-xs text-red-500 mt-2">Hành động này không thể hoàn tác.</p>
            </div>
            <div className="px-6 py-4 bg-slate-50 border-t border-slate-100 flex justify-end gap-3 rounded-b-2xl">
              <button
                onClick={() => setDisposeConfirmItem(null)}
                disabled={isDisposing}
                className="px-4 py-2 text-sm font-semibold text-slate-600 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors"
              >
                Hủy bỏ
              </button>
              <button
                onClick={confirmDisposeLot}
                disabled={isDisposing}
                className="px-4 py-2 text-sm font-semibold text-white bg-red-600 rounded-lg hover:bg-red-700 flex items-center gap-2 disabled:opacity-50 transition-colors"
              >
                {isDisposing ? <Loader2 className="h-4 w-4 animate-spin" /> : <Trash2 className="h-4 w-4" />}
                {isDisposing ? 'Đang xử lý...' : 'Xác nhận tiêu hủy'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
