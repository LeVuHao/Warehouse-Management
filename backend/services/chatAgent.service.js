const { GoogleGenerativeAI } = require('@google/generative-ai');
const { PrismaClient } = require('@prisma/client');
const {
  resolveScenarioConfig,
  calculateDynamicInventoryRisk,
  evaluateForecastModel,
} = require('./inventoryForecastService');

const prisma = new PrismaClient();
const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

const SEARCH_STOPWORDS = new Set([
  'tồn', 'kho', 'còn', 'bao', 'nhiêu', 'thế', 'nào', 'sao', 'vậy', 'kiểm', 'tra',
  'giúp', 'tôi', 'mình', 'em', 'anh', 'chị', 'xem', 'cho', 'hỏi', 'về', 'sản',
  'phẩm', 'mặt', 'hàng', 'của', 'và', 'hay', 'hoặc', 'ở', 'kệ', 'đâu', 'vị', 'trí',
  'cần', 'nhập', 'xuất', 'thêm', 'không', 'có', 'lập', 'phiếu', 'này', 'kia', 'đó',
]);

/**
 * ── Các hàm truy vấn dữ liệu thời gian thực (Database Tool Handlers) ──
 */

// 1. Tổng quan tình trạng kho
async function getWarehouseOverview() {
  try {
    const totalProducts = await prisma.product.count({ where: { is_active: true } });
    const totalSuppliers = await prisma.supplier.count({ where: { is_active: true } });

    const lowStock = await prisma.$queryRaw`
      SELECT COUNT(*)::int as count FROM "v_stock_balance" WHERE "current_stock" < "min_stock"
    `.catch(() => [{ count: 0 }]);

    const expiringLotsRes = await prisma.$queryRaw`
      SELECT COUNT(*)::int as count
      FROM "v_lot_stock"
      WHERE "expiry_date" IS NOT NULL
        AND "expiry_date" >= CURRENT_DATE
        AND ("expiry_date" - CURRENT_DATE) <= 30
        AND "available_lot_stock" > 0
    `.catch(() => [{ count: 0 }]);

    return {
      total_products: totalProducts,
      total_suppliers: totalSuppliers,
      low_stock_count: lowStock[0]?.count || 0,
      expiring_lots_count: expiringLotsRes[0]?.count || 0,
      system_time: new Date().toLocaleString('vi-VN'),
    };
  } catch (error) {
    console.error('getWarehouseOverview error:', error.message);
    return {
      total_products: 0,
      total_suppliers: 0,
      low_stock_count: 0,
      expiring_lots_count: 0,
      system_time: new Date().toLocaleString('vi-VN'),
    };
  }
}

// 2. Tra cứu sản phẩm & tồn kho thông minh (tách từ khóa từ câu hỏi tự nhiên + sửa lỗi SQL IN)
async function searchInventory(keyword) {
  try {
    const raw = (keyword || '')
      .replace(/[?!.,;:()"]/g, ' ')
      .trim()
      .toLowerCase();

    if (!raw) return [];

    const tokens = raw
      .split(/\s+/)
      .filter((t) => t.length >= 2 && !SEARCH_STOPWORDS.has(t));

    // Nếu không trích được token riêng, trả về [] (tránh match toàn bảng khi hỏi chung chung)
    if (tokens.length === 0) return [];

    const orClauses = [];
    for (const token of tokens.slice(0, 6)) {
      orClauses.push({ name: { contains: token, mode: 'insensitive' } });
      orClauses.push({ product_code: { contains: token, mode: 'insensitive' } });
      orClauses.push({ category: { contains: token, mode: 'insensitive' } });
    }

    const products = await prisma.product.findMany({
      where: {
        is_active: true,
        OR: orClauses,
      },
      include: {
        default_location: true,
        supplier_prices: {
          where: { supplier: { is_active: true } },
          include: { supplier: true },
          orderBy: { contract_price: 'asc' },
          take: 1,
        },
      },
      take: 8,
    });

    if (products.length === 0) return [];

    const productIds = products.map((p) => Number(p.id));
    let stockMap = new Map();
    try {
      const stockRows = await prisma.$queryRaw`
        SELECT product_id::int, current_stock::int
        FROM "v_stock_balance"
        WHERE product_id = ANY(${productIds}::int[])
      `;
      stockMap = new Map(stockRows.map((r) => [Number(r.product_id), Number(r.current_stock)]));
    } catch (sqlErr) {
      console.warn('searchInventory stock lookup warning:', sqlErr.message);
    }

    // Chấm điểm mức độ khớp để xếp sản phẩm liên quan nhất lên đầu
    return products
      .map((p) => {
        const lowerName = (p.name || '').toLowerCase();
        const lowerCode = (p.product_code || '').toLowerCase();
        const score = tokens.reduce(
          (acc, t) => acc + (lowerName.includes(t) || lowerCode.includes(t) ? 1 : 0),
          0
        );
        const bestPrice = p.supplier_prices[0];
        return {
          product_id: p.id,
          product_code: p.product_code,
          name: p.name,
          unit: p.unit || 'sp',
          category: p.category,
          current_stock: stockMap.get(p.id) ?? 0,
          min_stock: p.min_stock,
          unit_price: Number(bestPrice?.contract_price || p.unit_price || 0),
          shelf_location: p.default_location
            ? `${p.default_location.location_code} (${p.default_location.zone})`
            : 'Chưa định vị',
          preferred_supplier_id: bestPrice?.supplier?.id || null,
          preferred_supplier: bestPrice?.supplier?.name || 'Chưa liên kết',
          lead_time_days: bestPrice?.lead_time_days || 2,
          _matchScore: score,
        };
      })
      .sort((a, b) => b._matchScore - a._matchScore);
  } catch (error) {
    console.error('searchInventory error:', error.message);
    return [];
  }
}

// 3. Tra cứu lô hàng cận hạn sử dụng thực tế còn tồn khả dụng (FEFO từ v_lot_stock)
async function getExpiringLots(days = 30) {
  try {
    const horizon = Number(days) || 30;
    const rows = await prisma.$queryRaw`
      SELECT vls.lot_id::int,
             vls.product_id::int,
             vls.product_code,
             vls.product_name,
             COALESCE(vls.batch_code, 'LOT-' || vls.lot_id::text) AS batch_code,
             vls.expiry_date,
             vls.available_lot_stock::int,
             vls.current_lot_stock::int,
             vls.unit,
             vls.unit_price::float,
             vls.supplier_id::int,
             s.name AS supplier_name,
             l.location_code,
             l.zone,
             (vls.expiry_date - CURRENT_DATE)::int AS days_left
      FROM "v_lot_stock" vls
      JOIN import_details id_lot ON id_lot.id = vls.lot_id
      LEFT JOIN locations l ON l.id = id_lot.location_id
      LEFT JOIN suppliers s ON s.id = vls.supplier_id
      WHERE vls.expiry_date IS NOT NULL
        AND vls.available_lot_stock > 0
        AND (vls.expiry_date - CURRENT_DATE) <= ${horizon}
      ORDER BY vls.expiry_date ASC
      LIMIT 10
    `;

    return rows.map((l) => {
      const daysLeft = Number(l.days_left);
      const isExpired = daysLeft < 0;
      const exp = new Date(l.expiry_date);
      return {
        lot_id: Number(l.lot_id),
        product_id: Number(l.product_id),
        product_code: l.product_code,
        product_name: l.product_name || 'Sản phẩm',
        batch_code: l.batch_code,
        quantity: Number(l.available_lot_stock),
        unit: l.unit || 'sp',
        unit_price: Number(l.unit_price || 0),
        expiry_date: exp.toLocaleDateString('vi-VN'),
        days_left: daysLeft,
        status: isExpired ? `Đã quá hạn ${Math.abs(daysLeft)} ngày` : `Còn ${daysLeft} ngày`,
        shelf: l.location_code ? `${l.location_code} (${l.zone})` : 'Kho chính',
        supplier_id: l.supplier_id ? Number(l.supplier_id) : null,
        supplier: l.supplier_name || 'N/A',
      };
    });
  } catch (error) {
    console.error('getExpiringLots error:', error.message);
    return [];
  }
}

// 4. Bối cảnh rủi ro chuỗi cung ứng & Ngoại cảnh (External World Intelligence)
function getSupplyChainExternalContext(scenario = 'NORMAL') {
  const cfg = resolveScenarioConfig(scenario);
  const now = new Date();
  const dayOfWeek = now.getDay();
  const isStormScenario = cfg.key === 'STORM_CENTRAL';
  const isRainScenario = cfg.key === 'RAIN_FLOOD';
  const isWeatherBad = isStormScenario || isRainScenario;
  const isWeekendScenario = cfg.key === 'WEEKEND_PEAK';

  const dayNames = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
  const dayName = dayNames[dayOfWeek];

  let weatherBriefing =
    'Thời tiết khu vực Nam Bộ và các hành lang vận chuyển chính hiện tại thuận lợi, không có cảnh báo triều cường hay mưa dông lớn. Tuyến vận tải hoạt động đúng tiến độ.';

  if (isStormScenario) {
    weatherBriefing =
      'Cảnh báo thời tiết xấu: Khu vực Nam Bộ & Miền Tây đang có mưa dông diện rộng kết hợp triều cường ngập úng nhiều tuyến đường; tuyến đèo Đà Lạt - Lâm Đồng tiềm ẩn nguy cơ sạt lở. Lead time giao hàng dự kiến trễ 2–3 ngày, cần ưu tiên nhập dự phòng.';
  } else if (isRainScenario) {
    weatherBriefing =
      'Cảnh báo mưa lớn cục bộ: Một số tuyến nội đô TP.HCM và cửa ngõ QL1A xuất hiện ngập úng giờ cao điểm, có thể làm chậm giao hàng từ 0.5–1 ngày. Khuyến nghị nâng tồn an toàn nhẹ x1.25.';
  } else if (isWeekendScenario) {
    weatherBriefing =
      'Dự báo cuối tuần thời tiết đẹp, thuận lợi cho hoạt động mua sắm gia đình. Nhu cầu tiêu thụ bia, nước giải khát và thực phẩm tươi sống dự kiến tăng vọt +35% đến +50%.';
  }

  const corridors = [
    {
      route: 'Lâm Đồng (Đà Lạt) ➔ TP.HCM',
      products: 'Rau cải, xà lách, cà chua beef organic',
      risk_level: isStormScenario
        ? '🔴 KHẨN CẤP: Chậm 2–3 ngày do sạt lở đèo Bảo Lộc / QL20'
        : isRainScenario
        ? '🟡 Chậm 1 ngày do đường đèo trơn trượt'
        : 'Ổn định (Cảnh báo nhẹ mùa mưa)',
      reason: isStormScenario
        ? 'Mưa lớn gây sạt lở đèo Bảo Lộc / QL20. Xe tải phải đi vòng ĐT725 kéo dài Lead Time +3 ngày.'
        : 'Tuyến đèo Bảo Lộc / QL20 cần theo dõi khi mưa lớn.',
    },
    {
      route: 'Đồng bằng Sông Cửu Long (Long An, Tiền Giang) ➔ TP.HCM',
      products: 'Gạo ST25, trái cây, nông sản miền Tây',
      risk_level: isWeatherBad ? '🟡 Chậm 1–2 ngày (Triều cường / Mưa ngập QL1A)' : 'Ổn định',
      reason: isWeatherBad
        ? 'Triều cường dâng cao kết hợp mưa lớn làm ngập cục bộ cửa ngõ phía Tây TP.HCM.'
        : 'Hành lang vận tải miền Tây thông suốt, giao chuẩn 1–2 ngày.',
    },
    {
      route: 'Đồng Nai (Biên Hòa) ➔ TP.HCM',
      products: 'Thịt heo CP, gà CP, sữa Nestlé',
      risk_level: isStormScenario ? '🟡 Cần chú ý (Ngập cục bộ QL1A)' : 'Ổn định',
      reason: 'Khoảng cách gần (~31km qua Xa lộ Hà Nội), thời gian giao chuẩn 1–2 ngày.',
    },
    {
      route: 'Nội thành TP.HCM (Tân Bình, Q7, Q1)',
      products: 'Mì Hảo Hảo (Acecook), Sữa Vinamilk, Masan, PepsiCo',
      risk_level: '🟢 Rất nhanh (0.5–1 ngày)',
      reason: 'Các nhà máy trong bán kính 10km, ưu tiên điều chuyển nội thành để thay thế nguồn cung xa.',
    },
  ];

  return {
    scenario: cfg.key,
    scenario_title: cfg.label,
    current_time: now.toLocaleString('vi-VN'),
    day_name: dayName,
    is_storm_scenario: isStormScenario,
    is_rain_scenario: isRainScenario,
    is_weekend_surge: isWeekendScenario,
    seasonal_factors: cfg.description,
    weather_briefing: weatherBriefing,
    corridors,
  };
}

/**
 * Tạo Action 1-Click hợp lệ 100% từ dữ liệu thực trong DB (không hardcode sai NCC!)
 */
async function buildValidActions(riskAnalysis, expiringLots, externalContext) {
  const actions = [];

  // Action 1: Tạo phiếu nhập cho NCC có nhiều mặt hàng nguy cơ nhất (đảm bảo hợp lệ SupplierProductPrice)
  const riskyItems = (riskAnalysis?.all_products || []).filter(
    (p) => (p.is_below_rop || p.is_risk_48h) && p.supplier_id
  );

  if (riskyItems.length > 0) {
    // Nhóm theo supplier_id để chọn NCC hợp lệ có nhiều hàng cần nhập nhất
    const bySup = new Map();
    for (const item of riskyItems) {
      if (!bySup.has(item.supplier_id)) {
        bySup.set(item.supplier_id, {
          supplierId: String(item.supplier_id),
          supplierName: item.supplier_name,
          items: [],
        });
      }
      bySup.get(item.supplier_id).items.push(item);
    }

    const bestGroup = Array.from(bySup.values()).sort((a, b) => b.items.length - a.items.length)[0];
    if (bestGroup && bestGroup.items.length > 0) {
      const selectedItems = bestGroup.items.slice(0, 3).map((it) => ({
        productId: it.product_id,
        productName: it.product_name,
        quantity: String(Math.max(10, it.suggested_qty || it.min_stock)),
        price: String(Math.round(it.contract_price || 0)),
      }));

      actions.push({
        id: 'act-import-replenish',
        type: 'create_import',
        title: `⚡ Tạo phiếu nhập bổ sung (${bestGroup.supplierName})`,
        description: `Tự động điền ${selectedItems.length} SP dưới ngưỡng ROP (${externalContext.scenario_title})`,
        draftData: {
          supplierId: bestGroup.supplierId,
          supplierName: bestGroup.supplierName,
          note: `Phiếu nhập dự phòng ${externalContext.scenario_title} - Tự động từ AI Copilot`,
          items: selectedItems,
        },
      });
    }
  }

  // Action 2: Tạo phiếu xuất xả hàng FEFO cho lô cận hạn gần nhất (chưa quá hạn)
  const sellableExpiring = expiringLots.filter((l) => l.days_left >= 0 && l.quantity > 0);
  if (sellableExpiring.length > 0) {
    const topLot = sellableExpiring[0];
    const discountPrice = Math.round((topLot.unit_price || 0) * (topLot.days_left <= 7 ? 0.6 : 0.75));
    actions.push({
      id: 'act-export-liquidation',
      type: 'create_export',
      title: `⚡ Xuất xả hàng FEFO: ${topLot.product_name}`,
      description: `Lô ${topLot.batch_code} (còn ${topLot.days_left} ngày) — Gợi ý giảm ${topLot.days_left <= 7 ? '40%' : '25%'} thu hồi vốn`,
      draftData: {
        reason: 'SELL',
        customerName: 'Đại lý xả hàng nhanh / Bách Hóa Xanh Outlet',
        note: `Xuất xả hàng ưu tiên FEFO lô ${topLot.batch_code} (còn ${topLot.days_left} ngày) - Đề xuất AI Copilot`,
        items: [
          {
            productId: topLot.product_id,
            productName: topLot.product_name,
            importDetailId: topLot.lot_id,
            quantity: String(topLot.quantity),
            sellingPrice: String(discountPrice),
          },
        ],
      },
    });
  }

  return actions;
}

/**
 * ── Hàm xử lý Chat chính: Kết hợp Gemini 2.0 + Database Grounding + Intelligent Rule Fallback ──
 */
async function processChatMessage({ message, history = [], user = {}, scenario = 'NORMAL' }) {
  const cleanMsg = (message || '').trim();
  if (!cleanMsg) {
    return {
      reply: 'Xin chào! Tôi là Trợ lý AI Thủ kho. Bạn có thể hỏi tôi về tồn kho, hạn sử dụng FEFO, dự báo đứt gãy 48h hoặc độ chính xác mô hình AI.',
      engine_used: 'rule-based-fallback',
      suggestions: [
        'Báo cáo nhanh tồn kho hôm nay',
        'Lô hàng nào sắp hết hạn trong 30 ngày?',
        'Tồn kho bia Tiger và thịt heo CP thế nào?',
        'Tư vấn rủi ro chuỗi cung ứng',
      ],
    };
  }

  const [overview, expiringLots, externalContext, searchResults, riskAnalysis, backtest] = await Promise.all([
    getWarehouseOverview(),
    getExpiringLots(30),
    Promise.resolve(getSupplyChainExternalContext(scenario)),
    searchInventory(cleanMsg),
    calculateDynamicInventoryRisk({ scenario }),
    evaluateForecastModel(prisma),
  ]);

  const actions = await buildValidActions(riskAnalysis, expiringLots, externalContext);

  // 1. Thử gọi Gemini AI với Context Grounding đầy đủ
  if (process.env.GEMINI_API_KEY) {
    try {
      const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });

      const systemPrompt = `
Bạn là Trợ lý AI Thủ kho & Chuyên gia Quản trị Chuỗi cung ứng (WMS Logistics Copilot) tại Việt Nam.
Bạn có quyền truy cập trực tiếp vào dữ liệu thời gian thực của kho hàng và kết quả thuật toán WMA+Trend / Dynamic ROP.

--- THÔNG TIN KHO THỜI GIAN THỰC TỪ DATABASE ---
- Tổng mặt hàng: ${overview.total_products} SP | Nhà cung cấp: ${overview.total_suppliers} NCC
- Số SP tồn thấp: ${overview.low_stock_count} SP | Top nguy cơ đứt gãy 48h: ${riskAnalysis.top_48h_risk.length} SP
- Top 48h nguy cơ: ${JSON.stringify(riskAnalysis.top_48h_risk.slice(0, 4).map((p) => ({ name: p.product_name, stock: p.current_stock, rop: p.dynamic_rop, dts: p.days_to_stockout, supplier: p.supplier_name })))}
- Số lô hàng cận hạn (30 ngày): ${expiringLots.length} lô
- Danh sách lô sắp hết hạn: ${JSON.stringify(expiringLots.slice(0, 5))}
- Kết quả tra cứu sản phẩm liên quan trong câu hỏi: ${JSON.stringify(searchResults.slice(0, 4))}
- Đánh giá mô hình dự báo (Backtest 7d): MAE=${backtest.mae}, MAPE=${backtest.mape_pct}%, Độ chính xác=${backtest.accuracy_pct}% (n=${backtest.sample_count})

--- TRI THỨC BỐI CẢNH NGOẠI CẢNH & THỊ TRƯỜNG VIỆT NAM ---
- Hôm nay: ${externalContext.day_name} (${externalContext.current_time})
- Kịch bản đang kích hoạt: ${externalContext.scenario_title} (${externalContext.seasonal_factors})
- Điểm tin thời tiết & vận tải: ${externalContext.weather_briefing}
- Tuyến đường vận chuyển: ${JSON.stringify(externalContext.corridors)}

Yêu cầu trả lời:
1. Trả lời trực tiếp, rõ ràng, thân thiện bằng tiếng Việt.
2. Chỉ dẫn chứng số liệu thật từ context ở trên (tên SP, tồn kho, mã lô batch_code, hạn dùng, tên nhà cung cấp, vị trí kệ). Tuyệt đối không bịa số liệu.
3. Lồng ghép 1–2 câu nhận định ngắn gọn về thời tiết & tác động vận tải (${externalContext.weather_briefing}).
4. Trình bày bằng Markdown rõ ràng, dễ đọc.
`;

      const chat = model.startChat({
        history: (history || []).slice(-6).map((h) => ({
          role: h.sender === 'user' ? 'user' : 'model',
          parts: [{ text: h.text }],
        })),
      });

      const fullPrompt = `${systemPrompt}\n\nNgười dùng (${user.full_name || 'Thủ kho'}): ${cleanMsg}`;
      const result = await chat.sendMessage(fullPrompt);
      const reply = result.response.text();

      return {
        reply,
        engine_used: 'gemini-2.0-flash',
        scenario: externalContext.scenario,
        scenario_title: externalContext.scenario_title,
        weather_briefing: externalContext.weather_briefing,
        data_context: {
          matched_products: searchResults.length,
          expiring_lots: expiringLots.length,
          risk_48h_count: riskAnalysis.top_48h_risk.length,
          backtest_accuracy: backtest.accuracy_pct,
        },
        actions,
        suggestions: [
          'Độ chính xác dự báo AI hiện tại thế nào?',
          'Mặt hàng nào nguy cơ đứt gãy trong 48h tới?',
          'Lô hàng nào sắp hết hạn trong 30 ngày?',
        ],
      };
    } catch (err) {
      console.warn('[ChatAgent] Gemini API error, chuyển sang chế độ Rule-based Engine:', err.message);
    }
  }

  // 2. Chế độ Dự phòng Thông minh (Intelligent Rule-Based Fallback Engine - Chương 3 Fault Tolerance)
  const lowerMsg = cleanMsg.toLowerCase();

  // Nhánh 0: Hỏi về thuật toán AI / đánh giá mô hình / backtest / 48h
  if (lowerMsg.includes('chính xác') || lowerMsg.includes('backtest') || lowerMsg.includes('sai số') || lowerMsg.includes('thuật toán') || lowerMsg.includes('48h') || lowerMsg.includes('đứt gãy')) {
    const topRiskLines = riskAnalysis.top_48h_risk.slice(0, 4).map(
      (p, i) => `${i + 1}. **${p.product_name}** (\`${p.product_code}\`): Tồn **${p.current_stock}** / ROP **${p.dynamic_rop}** — Cạn sau **${p.days_to_stockout} ngày** (NCC: *${p.supplier_name}*, Lead time ${p.effective_lead_time}d)`
    ).join('\n');

    return {
      reply: `🧠 **Báo cáo Thuật toán & Độ chính xác Mô hình AI [Kịch bản: ${externalContext.scenario_title}]:**\n\n` +
        `• **Thuật toán tốc độ bán:** Weighted Moving Average (WMA 7d/15d/30d) + Linear Trend Factor.\n` +
        `• **Đánh giá Backtesting (Train 23 ngày ➔ Test 7 ngày cuối):**\n` +
        `  - Độ chính xác dự báo: **${backtest.accuracy_pct}%** (trên ${backtest.sample_count} mặt hàng có giao dịch)\n` +
        `  - Sai số tuyệt đối TB (MAE): **${backtest.mae}** đơn vị/ngày | MAPE: **${backtest.mape_pct}%**\n\n` +
        `🚨 **Top mặt hàng nguy cơ đứt gãy 48h (${riskAnalysis.top_48h_risk.length} SP):**\n` +
        (topRiskLines || '✅ Không có mặt hàng nào có nguy cơ đứt gãy trong 48h tới.'),
      engine_used: 'rule-based-fallback',
      actions,
      scenario: externalContext.scenario,
      weather_briefing: externalContext.weather_briefing,
      suggestions: ['Báo cáo nhanh tồn kho hôm nay', 'Tư vấn rủi ro chuỗi cung ứng', 'Lô hàng nào sắp hết hạn?'],
    };
  }

  // Nhánh 1: Hỏi về hạn sử dụng / cận date / hết hạn
  if (lowerMsg.includes('hạn') || lowerMsg.includes('hết hạn') || lowerMsg.includes('date') || lowerMsg.includes('lô')) {
    if (expiringLots.length === 0) {
      return {
        reply: `✅ **Kho hàng đang rất an toàn!** Hiện tại không có lô hàng nào cận hạn sử dụng trong vòng 30 ngày tới theo chiến lược xuất hàng **FEFO**.\n\n🌦️ *Ghi chú thời tiết:* ${externalContext.weather_briefing}`,
        engine_used: 'rule-based-fallback',
        actions,
        scenario: externalContext.scenario,
        weather_briefing: externalContext.weather_briefing,
        suggestions: ['Báo cáo tồn kho hiện tại', 'Mặt hàng nào nguy cơ đứt gãy trong 48h tới?', 'Tư vấn rủi ro chuỗi cung ứng'],
      };
    }

    const lotList = expiringLots.slice(0, 5).map((l, idx) =>
      `${idx + 1}. **${l.product_name}** (Mã: \`${l.product_code}\`)\n   - Số lô: **${l.batch_code}** | Tồn khả dụng: **${l.quantity} ${l.unit}**\n   - Hạn dùng: **${l.expiry_date}** (${l.status})\n   - Vị trí: 📍 **${l.shelf}** | NCC: *${l.supplier}*`
    ).join('\n\n');

    return {
      reply: `⚠️ **Phát hiện ${expiringLots.length} lô hàng cận/quá hạn còn tồn khả dụng:**\n\n${lotList}\n\n💡 *Khuyến nghị:* Theo quy trình **FEFO**, bạn có thể bấm nút 1-Click bên dưới để lập phiếu xuất xả hàng thu hồi vốn ngay.\n\n🌦️ *Ghi chú thời tiết:* ${externalContext.weather_briefing}`,
      engine_used: 'rule-based-fallback',
      actions,
      scenario: externalContext.scenario,
      weather_briefing: externalContext.weather_briefing,
      suggestions: ['Kiểm tra tồn kho tổng thể', 'Mặt hàng nào nguy cơ đứt gãy trong 48h tới?'],
    };
  }

  // Nhánh 2: Hỏi về rủi ro thời tiết, mùa vụ, bão lũ, ngập úng, hạn hán, cuối tuần
  if (lowerMsg.includes('thời tiết') || lowerMsg.includes('bão') || lowerMsg.includes('mưa') || lowerMsg.includes('ngập') || lowerMsg.includes('hạn hán') || lowerMsg.includes('rủi ro') || lowerMsg.includes('cuối tuần') || lowerMsg.includes('mùa vụ')) {
    const corridorInfo = externalContext.corridors.map((c) =>
      `• **${c.route}** (${c.products}):\n  - Trạng thái: **${c.risk_level}**\n  - Đánh giá: *${c.reason}*`
    ).join('\n\n');

    return {
      reply: `🌦️ **Phân tích Rủi ro Thời tiết & Chuỗi Cung ứng [${externalContext.scenario_title}]:**\n\n` +
        `🌤️ **Điểm tin thời tiết:** ${externalContext.weather_briefing}\n\n` +
        `🚛 **Tình hình các hành lang vận chuyển chính:**\n${corridorInfo}\n\n` +
        `💡 **Chiến lược đề xuất của AI:**\n` +
        `1. Kích hoạt mức tồn an toàn cao hơn cho nhóm Rau củ quả, Thực phẩm tươi sống.\n` +
        `2. Tận dụng các nhà cung ứng nội thành TP.HCM (Vinamilk, Acecook, Masan) để bù nhanh trong 24h.\n` +
        `3. Bấm nút 1-Click bên dưới để tự động tạo phiếu nhập kho theo đúng NCC hợp đồng.`,
      engine_used: 'rule-based-fallback',
      actions,
      scenario: externalContext.scenario,
      weather_briefing: externalContext.weather_briefing,
      suggestions: ['Mặt hàng nào nguy cơ đứt gãy trong 48h tới?', 'Báo cáo nhanh tồn kho hôm nay'],
    };
  }

  // Nhánh 3: Tra cứu cụ thể sản phẩm hoặc tìm kiếm tồn kho
  if (searchResults.length > 0) {
    const productCards = searchResults.slice(0, 4).map((p) => {
      const stockStatus = p.current_stock < p.min_stock
        ? `🔴 **Thiếu hụt (Tồn: ${p.current_stock} / Min: ${p.min_stock} ${p.unit})**`
        : `🟢 **Đủ tồn (Tồn: ${p.current_stock} / Min: ${p.min_stock} ${p.unit})**`;

      return `📦 **${p.name}** (\`${p.product_code}\`)\n   - Tình trạng: ${stockStatus}\n   - Vị trí lưu kho: 📍 **${p.shelf_location}**\n   - Đơn giá hợp đồng: ~**${new Intl.NumberFormat('vi-VN', { style: 'currency', currency: 'VND' }).format(p.unit_price)}**\n   - Đối tác cung ứng: *${p.preferred_supplier}*`;
    }).join('\n\n');

    return {
      reply: `🔍 **Kết quả tra cứu sản phẩm trong kho:**\n\n${productCards}\n\n🌦️ *Tình hình vận tải:* ${externalContext.weather_briefing}`,
      engine_used: 'rule-based-fallback',
      actions,
      scenario: externalContext.scenario,
      weather_briefing: externalContext.weather_briefing,
      suggestions: ['Lập đề xuất bổ sung hàng tự động', 'Lô hàng nào sắp hết hạn trong 30 ngày?'],
    };
  }

  // Nhánh 4: Báo cáo tổng quan kho
  if (lowerMsg.includes('tổng quan') || lowerMsg.includes('báo cáo') || lowerMsg.includes('tình hình') || lowerMsg.includes('kho')) {
    return {
      reply: `📊 **Báo cáo Tình trạng Kho hàng WMS (${overview.system_time}) [${externalContext.scenario_title}]:**\n\n` +
        `• Tổng danh mục hàng hóa: **${overview.total_products} sản phẩm** | **${overview.total_suppliers} NCC**\n` +
        `• Cảnh báo tồn thấp: **${overview.low_stock_count} mặt hàng** | Nguy cơ đứt gãy 48h: **${riskAnalysis.top_48h_risk.length} SP**\n` +
        `• Cảnh báo hạn dùng: **${overview.expiring_lots_count} lô hàng** cận date trong 30 ngày\n` +
        `• Độ chính xác mô hình dự báo (Backtest 7d): **${backtest.accuracy_pct}%** (MAE: ${backtest.mae})\n\n` +
        `🌦️ **Điểm tin thời tiết & vận tải:** ${externalContext.weather_briefing}`,
      engine_used: 'rule-based-fallback',
      actions,
      scenario: externalContext.scenario,
      weather_briefing: externalContext.weather_briefing,
      suggestions: ['Mặt hàng nào nguy cơ đứt gãy trong 48h tới?', 'Lô hàng nào sắp hết hạn trong 30 ngày?', 'Độ chính xác dự báo AI hiện tại thế nào?'],
    };
  }

  // Mặc định: Phản hồi hướng dẫn
  return {
    reply: `👋 **Xin chào! Tôi là Trợ lý AI Thủ kho (WMS Copilot) [Kịch bản: ${externalContext.scenario_title}].**\n\n` +
      `🌦️ **Điểm tin thời tiết & vận tải:**\n${externalContext.weather_briefing}\n\n` +
      `Tôi có thể hỗ trợ bạn:\n` +
      `1. 📦 **Tra cứu tức thì:** Hỏi số lượng tồn, vị trí kệ (ví dụ: *"Bia Tiger còn bao nhiêu?", "Thịt heo CP ở kệ nào?"*).\n` +
      `2. ⚠️ **Kiểm tra hạn sử dụng FEFO:** Lọc lô cận hạn còn tồn khả dụng.\n` +
      `3. 📈 **Dự báo đứt gãy 48h & Độ chính xác AI:** Xem mô hình WMA+Trend và kết quả Backtest.\n` +
      `4. ⚡ **Hành động 1-Click:** Tự động điền và tạo phiếu nhập/xuất đúng nhà cung cấp hợp đồng.`,
    engine_used: 'rule-based-fallback',
    actions,
    scenario: externalContext.scenario,
    weather_briefing: externalContext.weather_briefing,
    suggestions: [
      'Báo cáo nhanh tồn kho hôm nay',
      'Mặt hàng nào nguy cơ đứt gãy trong 48h tới?',
      'Lô hàng nào sắp hết hạn trong 30 ngày?',
      'Độ chính xác dự báo AI hiện tại thế nào?',
    ],
  };
}

module.exports = {
  processChatMessage,
  getWarehouseOverview,
  searchInventory,
  getExpiringLots,
  getSupplyChainExternalContext,
};
