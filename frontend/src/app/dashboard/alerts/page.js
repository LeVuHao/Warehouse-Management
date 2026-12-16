'use client';

import { useEffect, useMemo, useState, useCallback } from 'react';
import { useRouter } from 'next/navigation';
import {
  AlertTriangle, CalendarClock, Clock, Loader2, ShieldAlert,
  TrendingDown, Trash2, Sparkles, TrendingUp, Tag, ArrowLeftRight, XCircle, FilePlus, Cpu, Edit3, Check, X,
} from 'lucide-react';
import api from '@/lib/api';
import { useAuthStore } from '@/store/useAuthStore';
import { useScenarioStore } from '@/store/useScenarioStore';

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
  EARLY_DISCOUNT_5:     { label: 'Giảm sớm 5% (~3 tháng)', icon: Tag,            cls: 'bg-emerald-50 text-emerald-700 border border-emerald-200' },
  OWNER_DECIDE:         { label: 'Chủ kho tự quyết %',    icon: Edit3,          cls: 'bg-purple-50 text-purple-700 border border-purple-200' },
  EMERGENCY_SELL:       { label: 'Xả khẩn cấp',           icon: XCircle,        cls: 'bg-red-50 text-red-700' },
  RETURN_OR_DISCOUNT:   { label: 'Trả / Chiết khấu',      icon: ArrowLeftRight, cls: 'bg-orange-50 text-orange-700' },
  PROMOTIONAL_DISCOUNT: { label: 'Khuyến mãi',            icon: Tag,            cls: 'bg-yellow-50 text-yellow-700' },
  DISPOSE:              { label: 'Tiêu hủy',              icon: Trash2,         cls: 'bg-slate-100 text-slate-600' },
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
  const router = useRouter();
  const { user } = useAuthStore();
  const { currentScenario, config } = useScenarioStore();
  const [activeTab, setActiveTab] = useState('low_stock');
  const [alerts, setAlerts] = useState({});
  const [loading, setLoading] = useState(true);
  const [isDisposing, setIsDisposing] = useState(false);
  const [disposeConfirmItem, setDisposeConfirmItem] = useState(null);

  // AI Liquidation state
  const [aiAdvice, setAiAdvice] = useState([]);
  const [aiEngine, setAiEngine] = useState('');
  const [aiLoading, setAiLoading] = useState(false);
  const [aiLoaded, setAiLoaded] = useState(false);
  const [showAiPanel, setShowAiPanel] = useState(false);
  const [customDiscounts, setCustomDiscounts] = useState({});
  const [editingLotId, setEditingLotId] = useState(null);
  const [editingExpiryValue, setEditingExpiryValue] = useState('');
  const [savingExpiry, setSavingExpiry] = useState(false);

  const loadAlerts = useCallback(async () => {
    setLoading(true);
    try {
      const res = await api.get('/inventory/alerts', {
        params: { scenario: currentScenario },
      });
      setAlerts(res.data || {});
    } catch (error) {
      console.error('Failed to load alerts:', error);
      setAlerts({});
    } finally {
      setLoading(false);
    }
  }, [currentScenario]);

  useEffect(() => {
    const timer = setTimeout(() => {
      loadAlerts();
    }, 0);
    return () => clearTimeout(timer);
  }, [loadAlerts]);

  const handleCreateLiquidationDraft = (item, mode = 'SELL') => {
    if (mode === 'DISPOSE') {
      handleDisposeClick({
        lot_id: item.lot_id,
        product_id: item.product_id,
        available_lot_stock: item.available_qty,
        unit: item.unit,
      });
      return;
    }

    const isReturn = mode === 'RETURN' && item.supplier_id;
    const rawPct = customDiscounts[item.lot_id] !== undefined ? Number(customDiscounts[item.lot_id]) : Number(item.discount_pct || 0);
    const effectiveDiscount = Math.max(0, Math.min(90, Number.isNaN(rawPct) ? 0 : rawPct));
    const discountedPrice = Math.max(
      0,
      Math.round(Number(item.unit_price || 0) * (1 - effectiveDiscount / 100))
    );
    const isModifiedByOwner = !isReturn && effectiveDiscount !== Number(item.discount_pct || 0);

    const draftItems = [
      {
        productId: item.product_id,
        productName: item.product_name,
        importDetailId: item.lot_id,
        quantity: String(item.available_qty || 1),
        sellingPrice: String(isReturn ? Number(item.unit_price || 0) : discountedPrice),
      },
    ];

    const draft = {
      reason: isReturn ? 'RETURN' : 'SELL',
      supplierId: isReturn ? String(item.supplier_id) : '',
      customerName: isReturn ? '' : 'Đại lý phân phối xả hàng nhanh',
      note: isReturn
        ? `Trả NCC lô cận date ${item.batch_code} (còn ${item.days_until_expiry} ngày) - Đề xuất AI`
        : `Xuất xả hàng giảm ${effectiveDiscount}% lô ${item.batch_code} (còn ${item.days_until_expiry} ngày)${isModifiedByOwner ? ' - Chủ kho tinh chỉnh' : ' - Đề xuất AI'}`,
      items: draftItems,
    };

    api
      .post('/inventory/ai-feedback', {
        feature_type: 'LIQUIDATION',
        product_id: item.product_id,
        supplier_id: item.supplier_id || null,
        scenario: currentScenario,
        user_action: isModifiedByOwner ? 'MODIFIED' : 'ACCEPTED',
        recommended_value: Number(item.discount_pct || 0),
        final_value: effectiveDiscount,
        note: `1-Click ${mode} lô ${item.batch_code} (giảm ${effectiveDiscount}%)`,
      })
      .catch(() => {});

    localStorage.setItem('liquidationDraft', JSON.stringify(draft));
    router.push('/dashboard/exports/new?draft=liquidation');
  };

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
      const res = await api.get('/inventory/alerts/ai-liquidation', {
        params: { scenario: currentScenario },
      });
      const list = res.data?.advice || [];
      setAiAdvice(list);
      const initDisc = {};
      list.forEach((it) => {
        initDisc[it.lot_id] = it.discount_pct ?? 0;
      });
      setCustomDiscounts(initDisc);
      setAiEngine(res.data?.ai_engine || 'rule-based-fallback');
      setAiLoaded(true);
    } catch (err) {
      console.error('AI liquidation error:', err);
      setAiAdvice([]);
    } finally {
      setAiLoading(false);
    }
  };

  const handleSaveLotExpiry = async (lotId) => {
    if (!editingExpiryValue) return;
    setSavingExpiry(true);
    try {
      await api.patch(`/inventory/lots/${lotId}/expiry`, { expiry_date: editingExpiryValue });
      setEditingLotId(null);
      setEditingExpiryValue('');
      await loadAlerts();
      if (showAiPanel) {
        await loadAiAdvice();
      }
    } catch (err) {
      alert(err.response?.data?.error || 'Không thể cập nhật hạn sử dụng của lô.');
    } finally {
      setSavingExpiry(false);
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
                {editingLotId === item.lot_id ? (
                  <div className="flex items-center gap-1">
                    <input
                      type="date"
                      value={editingExpiryValue}
                      onChange={(e) => setEditingExpiryValue(e.target.value)}
                      className="rounded border border-cyan-400 px-1.5 py-0.5 text-xs"
                    />
                    <button
                      type="button"
                      disabled={savingExpiry}
                      onClick={() => handleSaveLotExpiry(item.lot_id)}
                      className="rounded bg-emerald-600 p-1 text-white hover:bg-emerald-700"
                      title="Lưu HSD"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingLotId(null)}
                      className="rounded bg-slate-200 p-1 text-slate-600 hover:bg-slate-300"
                      title="Hủy"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <span>{item.expiry_date ? new Date(item.expiry_date).toLocaleDateString('vi-VN') : '—'}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingLotId(item.lot_id);
                        setEditingExpiryValue(item.expiry_date ? String(item.expiry_date).slice(0, 10) : '');
                      }}
                      className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-cyan-700"
                      title="Chỉnh tay hạn sử dụng"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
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
                {editingLotId === item.lot_id ? (
                  <div className="flex items-center gap-1">
                    <input
                      type="date"
                      value={editingExpiryValue}
                      onChange={(e) => setEditingExpiryValue(e.target.value)}
                      className="rounded border border-cyan-400 px-1.5 py-0.5 text-xs"
                    />
                    <button
                      type="button"
                      disabled={savingExpiry}
                      onClick={() => handleSaveLotExpiry(item.lot_id)}
                      className="rounded bg-emerald-600 p-1 text-white hover:bg-emerald-700"
                      title="Lưu HSD"
                    >
                      <Check className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => setEditingLotId(null)}
                      className="rounded bg-slate-200 p-1 text-slate-600 hover:bg-slate-300"
                      title="Hủy"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </div>
                ) : (
                  <div className="flex items-center gap-1.5">
                    <span>{item.expiry_date ? new Date(item.expiry_date).toLocaleDateString('vi-VN') : '—'}</span>
                    <button
                      type="button"
                      onClick={() => {
                        setEditingLotId(item.lot_id);
                        setEditingExpiryValue(item.expiry_date ? String(item.expiry_date).slice(0, 10) : '');
                      }}
                      className="rounded p-1 text-slate-400 hover:bg-slate-100 hover:text-cyan-700"
                      title="Chỉnh tay hạn sử dụng"
                    >
                      <Edit3 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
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
        <div className="rounded-2xl border border-violet-200 dark:border-violet-800 bg-gradient-to-br from-violet-50 to-white dark:from-slate-900 dark:to-slate-950 shadow-sm overflow-hidden">
          <div className="flex flex-wrap items-center gap-3 border-b border-violet-100 dark:border-violet-900 bg-violet-50 dark:bg-violet-950/40 px-5 py-3">
            <Sparkles className="h-5 w-5 text-violet-600 dark:text-violet-400" />
            <h2 className="font-bold text-violet-800 dark:text-violet-200">Kịch bản Xả hàng Thông minh</h2>
            <span className="inline-flex items-center gap-1 rounded-full bg-indigo-50 px-2.5 py-0.5 text-[11px] font-semibold text-indigo-700 border border-indigo-200">
              {config.shortLabel}
            </span>
            {aiEngine && (
              <span className="inline-flex items-center gap-1 rounded-full bg-white dark:bg-slate-800 px-2.5 py-0.5 text-[11px] font-semibold text-violet-700 dark:text-violet-300 border border-violet-200 dark:border-violet-700">
                <Cpu className="h-3 w-3" />
                {String(aiEngine || '').startsWith('gemini')
                  ? `Engine: ${aiEngine}`
                  : 'Engine: Rule-based Fallback'}
              </span>
            )}
            <span className="ml-auto text-xs text-violet-500 dark:text-violet-300">{aiAdvice.length} lô được phân tích</span>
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
            <div className="divide-y divide-violet-100 dark:divide-slate-800">
              {aiAdvice.map((item, idx) => {
                const effectivePct = customDiscounts[item.lot_id] !== undefined ? Number(customDiscounts[item.lot_id]) : Number(item.discount_pct || 0);
                const cleanPct = Math.max(0, Math.min(90, Number.isNaN(effectivePct) ? 0 : effectivePct));
                const discountedUnit = Math.round(Number(item.unit_price || 0) * (1 - cleanPct / 100));
                const liveRecovery = Math.round(Number(item.potential_loss || 0) * (1 - cleanPct / 100));
                return (
                <div key={`ai-${item.lot_id}-${idx}`} className="flex flex-col lg:flex-row gap-4 p-5 hover:bg-violet-50/50 dark:hover:bg-slate-800/40 transition">
                  {/* Risk gauge */}
                  <div className="flex lg:flex-col items-center gap-2 lg:gap-1 flex-shrink-0">
                    <RiskBadge level={item.risk_level} />
                    <span className="text-xs text-slate-500 dark:text-slate-400 mt-1">{item.days_until_expiry} ngày còn lại</span>
                    {item.shelf_life_months > 0 && (
                      <span className="text-[10px] font-semibold text-slate-400">
                        Vòng đời: {item.shelf_life_months} tháng
                      </span>
                    )}
                  </div>
                  {/* Content */}
                  <div className="flex-1 min-w-0">
                    <div className="flex flex-wrap items-center gap-2 mb-1">
                      <span className="font-bold text-slate-800 dark:text-slate-100">{item.product_name}</span>
                      <span className="font-mono text-xs text-slate-400">{item.batch_code}</span>
                      <ActionBadge type={item.action_type} />
                      {item.seasonal_badge && item.seasonal_role && item.seasonal_role !== 'NORMAL' && (
                        <span className="inline-flex items-center gap-1 rounded-full bg-sky-100 dark:bg-sky-950/60 px-2.5 py-0.5 text-[11px] font-semibold text-sky-700 dark:text-sky-300 border border-sky-200 dark:border-sky-800">
                          {item.seasonal_badge}
                        </span>
                      )}
                    </div>
                    <p className="text-sm text-slate-600 dark:text-slate-300 leading-relaxed">{item.reason}</p>
                    {item.action_type !== 'DISPOSE' && (
                      <div className="mt-2 flex flex-wrap items-center gap-3 rounded-xl border border-emerald-200/80 bg-emerald-50/60 px-3 py-2 text-xs">
                        <label className="flex items-center gap-1.5 font-semibold text-emerald-900">
                          <TrendingUp className="h-3.5 w-3.5 text-emerald-700" />
                          Chỉnh tay % giảm giá:
                          <input
                            type="number"
                            min={0}
                            max={90}
                            value={cleanPct}
                            onChange={(e) =>
                              setCustomDiscounts((prev) => ({
                                ...prev,
                                [item.lot_id]: Math.max(0, Math.min(90, Number(e.target.value || 0))),
                              }))
                            }
                            className="w-16 rounded-lg border border-emerald-300 bg-white px-2 py-0.5 text-center font-bold text-emerald-800 focus:border-emerald-500 focus:outline-none"
                          />
                          <span>%</span>
                        </label>
                        {item.unit_price > 0 && (
                          <span className="text-slate-600">
                            Giá sau giảm: <strong className="text-emerald-800">{discountedUnit.toLocaleString('vi-VN')} đ/{item.unit}</strong>
                            <span className="text-slate-400 ml-1">(gốc {Number(item.unit_price).toLocaleString('vi-VN')} đ)</span>
                          </span>
                        )}
                      </div>
                    )}
                    {item.xai_formula && (
                      <p className="mt-1.5 rounded-lg bg-slate-100/80 dark:bg-slate-800/80 px-2.5 py-1 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                        📐 {item.xai_formula}
                      </p>
                    )}
                    {String(aiEngine || '').startsWith('gemini') && Array.isArray(item.reasoning_steps) && item.reasoning_steps.length > 0 && (
                      <div className="mt-1.5 rounded-lg border border-violet-200/70 bg-violet-50/60 dark:border-violet-800/50 dark:bg-violet-950/30 px-2.5 py-1.5 text-[11px] text-violet-900 dark:text-violet-200 space-y-0.5">
                        <p className="font-semibold">
                          🧠 Suy luận Gemini FEFO {item.confidence ? `• Tin cậy ${Math.round(item.confidence * 100)}%` : ''}:
                        </p>
                        {item.reasoning_steps.map((rs, rIdx) => (
                          <p key={rIdx} className="font-mono text-[10.5px]">{rIdx + 1}. {rs}</p>
                        ))}
                      </div>
                    )}
                    {liveRecovery > 0 && (
                      <p className="mt-1.5 text-xs text-green-700 dark:text-green-400 font-semibold">
                        💰 Thu hồi ước tính: {liveRecovery.toLocaleString('vi-VN')} đ
                        {item.potential_loss > 0 && (
                          <span className="ml-2 text-red-500 font-normal">
                            (Rủi ro mất: {item.potential_loss.toLocaleString('vi-VN')} đ)
                          </span>
                        )}
                      </p>
                    )}
                  </div>
                  {/* Qty & 1-Click Actions */}
                  <div className="flex lg:flex-col items-center lg:items-end justify-between gap-2 flex-shrink-0">
                    <div className="lg:text-right">
                      <span className="text-lg font-bold text-slate-700 dark:text-slate-200">{item.available_qty}</span>
                      <span className="text-xs text-slate-400 ml-1 lg:ml-0 lg:block">{item.unit}</span>
                    </div>
                    <div className="flex flex-wrap justify-end gap-1.5">
                      {item.action_type === 'DISPOSE' ? (
                        <button
                          type="button"
                          onClick={() => handleCreateLiquidationDraft(item, 'DISPOSE')}
                          className="inline-flex items-center gap-1 rounded-xl bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-700 transition"
                        >
                          <Trash2 className="h-3.5 w-3.5" /> Tiêu hủy ngay
                        </button>
                      ) : (
                        <>
                          {item.supplier_id && (item.action_type === 'RETURN_OR_DISCOUNT' || item.days_until_expiry <= 30) && (
                            <button
                              type="button"
                              onClick={() => handleCreateLiquidationDraft(item, 'RETURN')}
                              className="inline-flex items-center gap-1 rounded-xl bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-700 transition"
                            >
                              <ArrowLeftRight className="h-3.5 w-3.5" /> Trả NCC (1-Click)
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={() => handleCreateLiquidationDraft(item, 'SELL')}
                            className="inline-flex items-center gap-1 rounded-xl bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-violet-700 transition shadow-sm"
                          >
                            <FilePlus className="h-3.5 w-3.5" /> Xả giảm {cleanPct}%
                          </button>
                        </>
                      )}
                    </div>
                  </div>
                </div>
                );
              })}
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
          <div className="w-full max-w-md rounded-2xl bg-white dark:bg-slate-900 border border-slate-200 dark:border-slate-800 shadow-2xl flex flex-col">
            <div className="p-6">
              <div className="flex items-center gap-3 text-red-600 dark:text-red-400 mb-4">
                <AlertTriangle className="h-6 w-6" />
                <h3 className="text-lg font-bold">Xác nhận tiêu hủy</h3>
              </div>
              <p className="text-sm text-slate-600 dark:text-slate-300">
                Lô hàng này đã hết hạn. Bạn có chắc chắn muốn lập phiếu xuất tiêu hủy toàn bộ số tồn còn lại (
                <strong>{disposeConfirmItem.available_lot_stock || disposeConfirmItem.current_lot_stock} {disposeConfirmItem.unit}</strong>) không?
              </p>
              <p className="text-xs text-red-500 mt-2">Hành động này không thể hoàn tác.</p>
            </div>
            <div className="px-6 py-4 bg-slate-50 dark:bg-slate-950/60 border-t border-slate-100 dark:border-slate-800 flex justify-end gap-3 rounded-b-2xl">
              <button
                onClick={() => setDisposeConfirmItem(null)}
                disabled={isDisposing}
                className="px-4 py-2 text-sm font-semibold text-slate-600 dark:text-slate-300 bg-white dark:bg-slate-800 border border-slate-300 dark:border-slate-700 rounded-lg hover:bg-slate-50 dark:hover:bg-slate-700 disabled:opacity-50 transition-colors"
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
