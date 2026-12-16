const { GoogleGenerativeAI } = require('@google/generative-ai');
const { PrismaClient } = require('@prisma/client');
const {
  resolveScenarioConfig,
  calculateDynamicInventoryRisk,
  evaluateForecastModel,
  getAiFeedbackStats,
  computeExpiryDiscountRule,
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
      FROM "v_lot_stock" vls
      JOIN "products" p ON p.id = vls.product_id
      WHERE vls."expiry_date" IS NOT NULL
        AND vls."expiry_date" >= CURRENT_DATE
        AND (vls."expiry_date" - CURRENT_DATE) <= p.expiry_warning_days
        AND vls."available_lot_stock" > 0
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
             GREATEST(0, (vls.expiry_date - COALESCE(id_lot.mfg_date, vls.import_date)))::int AS total_shelf_life_days,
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
        total_shelf_life_days: Number(l.total_shelf_life_days || 365),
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
  const isRainySeason = cfg.key === 'RAINY_SEASON';
  const isWeekendScenario = cfg.key === 'WEEKEND_PEAK';

  const dayNames = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
  const dayName = dayNames[dayOfWeek];

  let weatherBriefing =
    'Thời tiết ổn định, điều kiện bảo quản kho khô ráo và các hành lang vận chuyển từ NCC hoạt động đúng lịch trình.';

  if (isRainySeason) {
    weatherBriefing =
      'Đang trong giai đoạn Mùa mưa & Độ ẩm cao: Với đồ khô thiết yếu (mì, gạo, gia vị...) tồn <= 20% lần nhập gần nhất, AI tự động tạo phiếu nhập đệm 10% để giữ hàng dự trữ; còn bánh quy/snack/đường nhạy ẩm chỉ nhập chu kỳ ngắn 5 ngày.';
  } else if (isWeekendScenario) {
    weatherBriefing =
      'Dự báo cuối tuần nhu cầu đồ uống và bánh kẹo tăng +30% đến +35% so với ngày thường.';
  }

  const corridors = [
    {
      route: 'Đồng bằng Sông Cửu Long (Long An, Tiền Giang) ➔ TP.HCM',
      products: 'Gạo ST25, nông sản khô tích trữ',
      risk_level: isRainySeason ? '🟡 Giao chậm nhẹ ~0.5 ngày (kích hoạt đệm 10%)' : '🟢 Ổn định',
      reason: isRainySeason
        ? 'Nhu cầu dự trữ đồ khô tăng vào mùa mưa; AI tự động nhập trước 10% lần nhập gần nhất nếu tồn xuống thấp.'
        : 'Hành lang vận tải miền Tây thông suốt, giao chuẩn 1–2 ngày.',
    },
    {
      route: 'Đồng Nai & Bình Dương ➔ TP.HCM',
      products: 'Đồ uống đóng lon, sữa hộp, gia vị đóng gói',
      risk_level: '🟢 Ổn định (1–2 ngày)',
      reason: 'Khoảng cách ~20–35km, nhà cung cấp đối tác đáp ứng tốt.',
    },
    {
      route: 'Nội thành TP.HCM (Tân Bình, Q1, Q7, Thủ Đức)',
      products: 'Mì Hảo Hảo (Acecook), Sữa Vinamilk, Masan, KIDO (Bánh quy/Dầu ăn)',
      risk_level: '🟢 Rất nhanh (0.5–1 ngày)',
      reason: 'Các kho/nhà máy trong bán kính 15km, AI ưu tiên chấm điểm cao khi cần bù hàng gấp.',
    },
  ];

  return {
    scenario: cfg.key,
    scenario_title: cfg.label,
    current_time: now.toLocaleString('vi-VN'),
    day_name: dayName,
    is_rainy_season: isRainySeason,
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
    const discRule = computeExpiryDiscountRule({
      days_until_expiry: topLot.days_left,
      total_shelf_life_days: topLot.total_shelf_life_days || 365,
    });
    const pct = discRule.discount_pct || 0;
    const discountPrice = Math.round((topLot.unit_price || 0) * (1 - pct / 100));
    actions.push({
      id: 'act-export-liquidation',
      type: 'create_export',
      title: `⚡ Xuất xả hàng FEFO: ${topLot.product_name}`,
      description: `Lô ${topLot.batch_code} (còn ${topLot.days_left} ngày) — Gợi ý giảm ${pct}% thu hồi vốn`,
      draftData: {
        reason: 'SELL',
        customerName: 'Đại lý phân phối xả hàng nhanh',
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
        'Tồn kho bia Tiger và nước mắm Nam Ngư thế nào?',
        'Tư vấn rủi ro chuỗi cung ứng',
      ],
    };
  }

  const [overview, expiringLots, externalContext, searchResults, riskAnalysis, backtest, feedbackStats] =
    await Promise.all([
      getWarehouseOverview(),
      getExpiringLots(30),
      Promise.resolve(getSupplyChainExternalContext(scenario)),
      searchInventory(cleanMsg),
      calculateDynamicInventoryRisk({ scenario }),
      evaluateForecastModel(prisma),
      getAiFeedbackStats(prisma),
    ]);

  const actions = await buildValidActions(riskAnalysis, expiringLots, externalContext);
  const learnedProfile = riskAnalysis.learned_profile || {};
  const autoItems = (riskAnalysis.all_products || []).filter((p) => p.decision_mode === 'AUTO_ORDER');
  const holdItems = (riskAnalysis.all_products || []).filter((p) => p.decision_mode === 'HOLD_ORDER');

  // 1. Thử gọi Gemini AI cá nhân hóa theo System Instruction chuyên ngành + Lịch sử kho
  if (process.env.GEMINI_API_KEY) {
    try {
      const copilotSystemInstruction = `Bạn là Trợ lý AI Điều phối Kho hàng (Smart WMS Inventory Copilot) cho mô hình Single-Admin (22 SKU FMCG đóng gói, vòng đời >= 4 tháng, 6 kệ / 3 Zones, 9 NCC).
PHẠM VI NGHIÊM NGẶT: Chỉ tư vấn nghiệp vụ Quản lý Kho (nhập bổ sung, chọn nhà cung cấp theo trọng số L2, mua nhiều hay ít, hàng đang về, sức chứa kệ, hạn dùng FEFO phân tầng 10 tháng, tự ra quyết định). KHÔNG bịa đặt số liệu ngoài context PostgreSQL cung cấp và KHÔNG tư vấn chiến lược bán hàng lẻ.`;

      const copilotModels = [
        process.env.GEMINI_MODEL,
        'gemini-3-flash-preview',
        'gemini-flash-latest',
        'gemini-flash-lite-latest',
      ].filter(Boolean);

      const benchmarkNote = (backtest.benchmark_comparison || [])
        .map((b) => `${b.model}: MAE=${b.mae}, WAPE=${b.wape_pct}%`)
        .join(' | ');

      const systemPrompt = `
--- HỒ SƠ HỌC L2 & CÁ NHÂN HÓA KHO ---
- Thuật toán: ${learnedProfile.learning_algorithm || 'Online Pairwise Logistic Regression + L2'}
- Xu hướng thủ kho đã học: ${learnedProfile.learned_summary || 'Mặc định cân bằng'}
- Mặt hàng đủ điều kiện AI Tự động đặt hàng (AUTO_ORDER): ${autoItems.length} SP (${autoItems.map((p) => p.product_code).join(', ') || 'Không'})
- Mặt hàng AI Tự quyết định hoãn mua (HOLD_ORDER): ${holdItems.length} SP (${holdItems.map((p) => `${p.product_code}: ${p.decision_reason}`).slice(0, 3).join(' | ') || 'Không'})

--- DỮ LIỆU KHO THỜI GIAN THỰC ---
- Tổng danh mục: ${overview.total_products} SP | ${overview.total_suppliers} NCC | Tồn thấp: ${overview.low_stock_count} SP
- Top 48h nguy cơ kèm tồn đang về & NCC tối ưu: ${JSON.stringify(
        riskAnalysis.top_48h_risk.slice(0, 4).map((p) => ({
          name: p.product_name,
          stock: p.current_stock,
          incoming: p.incoming_stock,
          rop: p.dynamic_rop,
          dts: p.days_to_stockout,
          stance: p.quantity_stance_label,
          decision: p.decision_label,
          best_supplier: p.supplier_name,
          supplier_score: p.recommended_suppliers?.[0]?.total_score || null,
        }))
      )}
- Lô cận hạn (30 ngày): ${JSON.stringify(expiringLots.slice(0, 5))}
- Kết quả tra cứu SP: ${JSON.stringify(searchResults.slice(0, 4))}
- Backtesting 7d (n=${backtest.sample_count}): MAE=${backtest.mae}, RMSE=${backtest.rmse}, WAPE=${backtest.wape_pct ?? 'N/A'}% | Đối chứng: ${benchmarkNote || 'N/A'} | Feedback Acceptance=${feedbackStats.acceptance_rate_pct}%

--- NGỮ CẢNH MÙA VỤ ---
- Kịch bản: ${externalContext.scenario_title} | ${externalContext.weather_briefing}

Yêu cầu trả lời ngắn gọn, súc tích bằng tiếng Việt (Markdown), chỉ dẫn chứng số liệu thật từ context trên.
`;

      const sanitizedHistory = (history || [])
        .slice(-6)
        .map((h) => ({
          role: h.sender === 'user' ? 'user' : 'model',
          parts: [{ text: String(h.text || '') }],
        }));
      while (sanitizedHistory.length > 0 && sanitizedHistory[0].role !== 'user') {
        sanitizedHistory.shift();
      }

      const fullPrompt = `${systemPrompt}\n\nNgười dùng (${user.full_name || 'Thủ kho'}): ${cleanMsg}`;
      let reply = '';
      let engineUsed = 'gemini-3-flash-preview';
      let lastChatErr = null;
      for (const mName of copilotModels) {
        try {
          const model = genAI.getGenerativeModel({
            model: mName,
            systemInstruction: copilotSystemInstruction,
            generationConfig: { temperature: 0.2 },
          });
          const chat = model.startChat({ history: sanitizedHistory });
          const result = await chat.sendMessage(fullPrompt);
          reply = result.response.text();
          if (reply) {
            engineUsed = mName;
            break;
          }
        } catch (mErr) {
          lastChatErr = mErr;
        }
      }
      if (!reply) throw lastChatErr || new Error('Gemini Copilot không phản hồi');

      return {
        reply,
        engine_used: engineUsed,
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
  if (lowerMsg.includes('chính xác') || lowerMsg.includes('backtest') || lowerMsg.includes('sai số') || lowerMsg.includes('thuật toán') || lowerMsg.includes('48h') || lowerMsg.includes('đứt gãy') || lowerMsg.includes('nhà cung cấp') || lowerMsg.includes('ncc')) {
    const topRiskLines = riskAnalysis.top_48h_risk.slice(0, 4).map(
      (p, i) => {
        const topSup = p.recommended_suppliers?.[0];
        const supScoreText = topSup ? `Điểm ${topSup.total_score}/100 - ${topSup.reason_tag}` : `Lead time ${p.effective_lead_time}d`;
        return `${i + 1}. **${p.product_name}** (\`${p.product_code}\`) — *${p.seasonal_badge}*\n   - Tồn **${p.current_stock}** / ROP **${p.dynamic_rop}** — Cạn sau **${p.days_to_stockout} ngày**\n   - NCC Khuyến nghị #1: *${p.supplier_name}* (${supScoreText})`;
      }
    ).join('\n');

    return {
      reply: `🧠 **Báo cáo Mô hình AI Khuyến nghị [Kịch bản: ${externalContext.scenario_title}]:**\n\n` +
        `• **Thuật toán dự báo & Xếp hạng:** WMA (7d/15d/30d) + Trend + Dynamic ROP + Multi-Criteria Supplier Scoring.\n` +
        `• **Backtesting (Train 23 ngày ➔ Test 7 ngày cuối):**\n` +
        `  - Độ chính xác: **${backtest.accuracy_pct}%** | MAE: **${backtest.mae}** đv/ngày | MAPE: **${backtest.mape_pct}%**\n` +
        `• **Tỷ lệ chấp nhận khuyến nghị (Human Feedback):** **${feedbackStats.acceptance_rate_pct}%** (${feedbackStats.accepted_count}/${feedbackStats.total_interactions} lượt)\n\n` +
        `🚨 **Top mặt hàng cần nhập trong 48h tới (${riskAnalysis.top_48h_risk.length} SP):**\n` +
        (topRiskLines || '✅ Kho chưa có mặt hàng nào ở mức nguy cơ 48h.'),
      engine_used: 'rule-based-fallback',
      actions,
      scenario: externalContext.scenario,
      weather_briefing: externalContext.weather_briefing,
      suggestions: ['Báo cáo nhanh tồn kho hôm nay', 'Tư vấn mùa mưa và độ ẩm', 'Lô hàng nào sắp hết hạn?'],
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

  // Nhánh 2: Hỏi về rủi ro thời tiết, mùa vụ, mùa mưa, độ ẩm, cuối tuần
  if (lowerMsg.includes('thời tiết') || lowerMsg.includes('mùa mưa') || lowerMsg.includes('ẩm') || lowerMsg.includes('bão') || lowerMsg.includes('mưa') || lowerMsg.includes('rủi ro') || lowerMsg.includes('cuối tuần') || lowerMsg.includes('mùa vụ')) {
    const corridorInfo = externalContext.corridors.map((c) =>
      `• **${c.route}** (${c.products}):\n  - Trạng thái: **${c.risk_level}**\n  - Đánh giá: *${c.reason}*`
    ).join('\n\n');

    return {
      reply: `🌦️ **Khuyến nghị Kho theo Thời tiết & Mùa vụ [${externalContext.scenario_title}]:**\n\n` +
        `🌤️ **Nhận định hiện tại:** ${externalContext.weather_briefing}\n\n` +
        `🚛 **Tình hình các tuyến cung ứng:**\n${corridorInfo}\n\n` +
        `💡 **Chiến lược AI phân tách 2 nhóm hàng:**\n` +
        `1. **Nhóm Đồ khô & Tích trữ** (mì gói, gạo ST25, dầu ăn, gia vị): Dự phòng nhẹ **+20%** tránh thiếu hàng mùa mưa.\n` +
        `2. **Nhóm Nhạy độ ẩm & Date ngắn** (rau củ, bánh quy, đường): Nhập ít (chu kỳ 5 ngày) và ưu tiên xuất FEFO / trả NCC sớm.\n` +
        `3. Bấm nút 1-Click bên dưới để lập phiếu nhập theo NCC có điểm AI cao nhất.`,
      engine_used: 'rule-based-fallback',
      actions,
      scenario: externalContext.scenario,
      weather_briefing: externalContext.weather_briefing,
      suggestions: ['Mặt hàng nào nguy cơ thiếu trong 48h tới?', 'Báo cáo nhanh tồn kho hôm nay'],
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
