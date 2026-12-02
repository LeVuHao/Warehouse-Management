/**
 * Service AI & Toán học Chuỗi cung ứng (Supply Chain Intelligence Engine)
 * - Tổng hợp dữ liệu lịch sử 30 ngày với Thuật toán Trung bình Trượt Có Trọng Số (WMA) & Xu hướng (Trend)
 * - Tính Điểm đặt hàng lại động (ROP_dynamic) & Dự báo cạn kho (Runout Forecast)
 * - Tính Chỉ số Rủi ro Hết hạn (ExpiryRiskIndex)
 * - Đánh giá chất lượng mô hình bằng Backtesting (MAE, RMSE, MAPE) trên tập Train/Test
 */

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

// Chuẩn hóa ngữ cảnh ngoại cảnh hợp nhất toàn hệ thống (Single Source of Truth)
const SCENARIO_FACTORS = {
  NORMAL: {
    key: 'NORMAL',
    label: 'Ngày thường (Ổn định)',
    weatherMultiplier: 1.0,
    demandMultiplier: 1.0,
    safetyMultiplier: 1.0,
    description: 'Vận hành chuẩn theo định mức ROP & FEFO. Thời tiết thuận lợi.',
  },
  RAIN_FLOOD: {
    key: 'RAIN_FLOOD',
    label: 'Mưa lớn & Ngập cục bộ',
    weatherMultiplier: 1.25,
    demandMultiplier: 1.15,
    safetyMultiplier: 1.25,
    description: 'Mưa lớn gây ngập cục bộ một số tuyến nội đô/QL1A, giao hàng chậm 0.5–1 ngày.',
  },
  STORM_CENTRAL: {
    key: 'STORM_CENTRAL',
    label: 'Bão lũ, Triều cường & Sạt lở đèo',
    weatherMultiplier: 1.6,
    demandMultiplier: 1.25,
    safetyMultiplier: 1.6,
    description: 'Mưa bão lớn, triều cường ngập úng Nam Bộ & sạt lở đèo Bảo Lộc. Lead time trễ 2–3 ngày.',
  },
  WEEKEND_PEAK: {
    key: 'WEEKEND_PEAK',
    label: 'Cao điểm Cuối tuần & Lễ hội',
    weatherMultiplier: 1.1,
    demandMultiplier: 1.35,
    safetyMultiplier: 1.3,
    description: 'Sức mua đồ uống, bia, thực phẩm tươi sống tăng đột biến +35% đến +50%.',
  },
};

// Backward-compatible mapping cho WEATHER_FACTORS
const WEATHER_FACTORS = {
  NORMAL: { key: 'NORMAL', label: SCENARIO_FACTORS.NORMAL.label, multiplier: 1.0 },
  RAIN: { key: 'RAIN_FLOOD', label: SCENARIO_FACTORS.RAIN_FLOOD.label, multiplier: 1.25 },
  RAIN_FLOOD: { key: 'RAIN_FLOOD', label: SCENARIO_FACTORS.RAIN_FLOOD.label, multiplier: 1.25 },
  STORM: { key: 'STORM_CENTRAL', label: SCENARIO_FACTORS.STORM_CENTRAL.label, multiplier: 1.6 },
  STORM_CENTRAL: { key: 'STORM_CENTRAL', label: SCENARIO_FACTORS.STORM_CENTRAL.label, multiplier: 1.6 },
  WEEKEND_PEAK: { key: 'WEEKEND_PEAK', label: SCENARIO_FACTORS.WEEKEND_PEAK.label, multiplier: 1.1 },
};

function resolveScenarioConfig(scenario = 'NORMAL', weather = null) {
  const candidate = String(scenario || weather || 'NORMAL').toUpperCase();
  if (candidate === 'RAIN') return SCENARIO_FACTORS.RAIN_FLOOD;
  if (candidate === 'STORM') return SCENARIO_FACTORS.STORM_CENTRAL;
  return SCENARIO_FACTORS[candidate] || SCENARIO_FACTORS.NORMAL;
}

/**
 * Hệ số rủi ro khoảng cách địa lý f(Distance)
 * Base: 0–50km = 1.0; mỗi 100km tiếp theo rủi ro trễ tăng ~5%
 */
function getDistanceMultiplier(distanceKm) {
  const dist = Number(distanceKm || 20);
  if (dist <= 50) return 1.0;
  return Number((1.0 + (dist - 50) * 0.0005).toFixed(3));
}

/**
 * Hệ số chu kỳ theo ngày trong tuần
 */
function getWeekendMultiplier(date = new Date()) {
  const day = date.getDay(); // 0: CN, 5: T6, 6: T7
  if (day === 0 || day === 6) return 1.35;
  if (day === 5) return 1.2;
  return 1.0;
}

/**
 * Tính tốc độ tiêu thụ theo Thuật toán Trung bình Trượt Có Trọng Số (WMA) + Xu hướng (Trend)
 * Cửa sổ: 7 ngày gần nhất (50%), 8-15 ngày (30%), 16-30 ngày (20%)
 */
async function getProductWeightedVelocityMap(prismaInstance = prisma) {
  const now = new Date();
  const thirtyDaysAgo = new Date(now);
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const exportDetails = await prismaInstance.exportDetail.findMany({
    where: {
      export_receipt: {
        status: 'COMPLETED',
        reason: 'SELL',
        export_date: { gte: thirtyDaysAgo },
      },
    },
    select: {
      product_id: true,
      quantity: true,
      export_receipt: {
        select: { export_date: true },
      },
    },
  });

  const bucketMap = new Map();
  for (const detail of exportDetails) {
    const pId = detail.product_id;
    if (!bucketMap.has(pId)) {
      bucketMap.set(pId, { sum7: 0, sum8_15: 0, sum16_30: 0, total30: 0, txCount: 0 });
    }
    const b = bucketMap.get(pId);
    const expDate = new Date(detail.export_receipt.export_date);
    const daysAgo = Math.max(0, Math.floor((now - expDate) / 86400000));
    const qty = Number(detail.quantity || 0);

    b.total30 += qty;
    b.txCount += 1;
    if (daysAgo < 7) b.sum7 += qty;
    else if (daysAgo < 15) b.sum8_15 += qty;
    else b.sum16_30 += qty;
  }

  const result = new Map();
  for (const [pId, b] of bucketMap.entries()) {
    const avg7 = b.sum7 / 7;
    const avg8_15 = b.sum8_15 / 8;
    const avg16_30 = b.sum16_30 / 15;
    const avgPrev23 = (b.sum8_15 + b.sum16_30) / 23;

    // WMA: ưu tiên dữ liệu 7 ngày gần nhất
    const wmaRaw = 0.5 * avg7 + 0.3 * avg8_15 + 0.2 * avg16_30;

    // Hệ số xu hướng tăng/giảm (Trend ratio), chặn trong [0.85, 1.35] để tránh nhiễu đột biến
    let trendFactor = 1.0;
    if (avgPrev23 > 0) {
      trendFactor = Math.min(1.35, Math.max(0.85, avg7 / avgPrev23));
    } else if (avg7 > 0) {
      trendFactor = 1.15;
    }

    const wmaWithTrend = Number((wmaRaw * trendFactor).toFixed(2));
    result.set(pId, {
      totalQty30: b.total30,
      txCount: b.txCount,
      avg7: Number(avg7.toFixed(2)),
      avg8_15: Number(avg8_15.toFixed(2)),
      avg16_30: Number(avg16_30.toFixed(2)),
      simpleAvg30: Number((b.total30 / 30).toFixed(2)),
      wmaRaw: Number(wmaRaw.toFixed(2)),
      trendFactor: Number(trendFactor.toFixed(2)),
      wmaVelocity: wmaWithTrend,
    });
  }

  return result;
}

/**
 * Tính ExpiryRiskIndex cho một lô hàng dựa trên tốc độ tiêu thụ thực tế (WMA)
 * Sửa lỗi logic: Nếu sản phẩm có 0 lượt bán trong 30 ngày -> tốc độ bán rất thấp (0.1/ngày) => CRITICAL!
 */
function computeExpiryRiskIndex(lot, dailyVelocity, hasSalesHistory = true) {
  const daysLeft = Number(lot.days_until_expiry) || 0;
  const qty = Number(lot.available_lot_stock ?? lot.available_qty ?? lot.current_lot_stock ?? 0);

  // Nếu không có lịch sử bán trong 30 ngày, xem như hàng ế (D = 0.1/ngày) thay vì giả định bán hết kịp
  const D = hasSalesHistory && dailyVelocity > 0 ? Number(dailyVelocity) : 0.1;
  const daysNeeded = qty / D;

  const ratio = daysLeft > 0 ? daysNeeded / daysLeft : 10;
  const rawScore = daysLeft <= 0 ? 1.0 : Math.min(1, Math.max(0, (ratio - 0.5) / 2.5));

  let risk_level, risk_color;
  if (rawScore >= 0.8 || daysLeft <= 0) {
    risk_level = 'CRITICAL';
    risk_color = 'red';
  } else if (rawScore >= 0.5) {
    risk_level = 'HIGH';
    risk_color = 'orange';
  } else if (rawScore >= 0.2) {
    risk_level = 'MEDIUM';
    risk_color = 'yellow';
  } else {
    risk_level = 'LOW';
    risk_color = 'green';
  }

  return {
    daily_velocity: parseFloat(D.toFixed(2)),
    has_sales_history: Boolean(hasSalesHistory && dailyVelocity > 0),
    days_needed_to_sell: parseFloat(daysNeeded.toFixed(1)),
    days_until_expiry: daysLeft,
    expiry_risk_score: parseFloat(rawScore.toFixed(3)),
    risk_level,
    risk_color,
    will_expire_before_sold: daysNeeded > daysLeft,
    xai_formula: `DaysNeeded = ${qty} / ${D.toFixed(2)} = ${daysNeeded.toFixed(1)} ngày | DaysLeft = ${daysLeft} ngày | Ratio = ${ratio.toFixed(2)} ➔ RiskScore = ${rawScore.toFixed(3)} (${risk_level})`,
  };
}

/**
 * Tính toán Điểm đặt hàng lại động (ROP_dynamic) và Days To Stockout (DTS)
 * Kèm XAI Trace (Input -> Thuật toán -> Output) cho từng sản phẩm
 */
async function calculateDynamicInventoryRisk({
  scenario = 'NORMAL',
  weather = null,
  customWeekendFactor = null,
  prismaInstance = prisma,
} = {}) {
  const scenarioCfg = resolveScenarioConfig(scenario, weather);
  const weatherMultiplier = scenarioCfg.weatherMultiplier;

  const now = new Date();
  const baseWeekend =
    scenarioCfg.key === 'WEEKEND_PEAK'
      ? scenarioCfg.demandMultiplier
      : getWeekendMultiplier(now);
  const weekendMultiplier =
    customWeekendFactor !== null ? Number(customWeekendFactor) : baseWeekend;

  // 1. Tồn kho hiện tại
  let stockBalances = [];
  try {
    stockBalances = await prismaInstance.$queryRaw`
      SELECT * FROM "v_stock_balance" ORDER BY "product_code" ASC
    `;
  } catch {
    stockBalances = await prismaInstance.product.findMany({
      where: { is_active: true },
      select: {
        id: true,
        product_code: true,
        name: true,
        unit: true,
        category: true,
        min_stock: true,
      },
    });
  }

  // 2. Tốc độ tiêu thụ WMA + Trend
  const velocityMap = await getProductWeightedVelocityMap(prismaInstance);

  // 3. Thông tin NCC ưu tiên (giá hợp đồng tốt nhất & active)
  const supplierPrices = await prismaInstance.supplierProductPrice.findMany({
    where: { supplier: { is_active: true } },
    include: { supplier: true },
    orderBy: { contract_price: 'asc' },
  });

  const defaultSupplier = await prismaInstance.supplier.findFirst({
    where: { is_active: true },
    orderBy: { id: 'asc' },
  });

  const analyzedProducts = stockBalances.map((row) => {
    const productId = Number(row.product_id || row.id);
    const currentStock = Math.max(0, Number(row.current_stock || 0));
    const minStock = Math.max(1, Number(row.min_stock || 10));

    const velStats = velocityMap.get(productId);
    const hasHistory = Boolean(velStats && velStats.wmaVelocity > 0);
    const baseVelocity = hasHistory
      ? velStats.wmaVelocity
      : Number(Math.max(0.5, minStock / 15).toFixed(2));

    // Nhóm nhạy cảm với cuối tuần / lễ hội / thời tiết
    const isSeasonalSensitive =
      row.category === 'Thực phẩm tươi sống' ||
      row.category === 'Đồ uống và bánh kẹo' ||
      row.category === 'Thực phẩm khô và Nhu yếu phẩm';

    const rawDemandBoost = Math.max(weekendMultiplier, scenarioCfg.demandMultiplier);
    const effectiveDemandFactor = isSeasonalSensitive
      ? rawDemandBoost
      : Number((1 + (rawDemandBoost - 1) * 0.4).toFixed(2));

    const dailyDemandAdj = Number((baseVelocity * effectiveDemandFactor).toFixed(2));

    // Nhà cung cấp & Lead Time
    const supplierPrice = supplierPrices.find((sp) => sp.product_id === productId);
    const supplier = supplierPrice?.supplier || defaultSupplier;
    const baseLeadTime = supplierPrice?.lead_time_days || 2;
    const distanceKm = supplier?.distance_km ? Number(supplier.distance_km) : 25;
    const distanceMultiplier = getDistanceMultiplier(distanceKm);

    // LeadTime_adj = LeadTime_base * K_weather * f(Distance)
    const effectiveLeadTime = Number(
      (baseLeadTime * weatherMultiplier * distanceMultiplier).toFixed(2)
    );

    // SS_dynamic = min_stock * 0.4 * K_safety * sqrt(f(Distance))
    const dynamicSafetyStock = Math.ceil(
      minStock * 0.4 * scenarioCfg.safetyMultiplier * Math.sqrt(distanceMultiplier)
    );

    // ROP_dynamic = (D_adj * LeadTime_adj) + SS_dynamic
    const dynamicROP = Math.ceil(dailyDemandAdj * effectiveLeadTime + dynamicSafetyStock);

    // Days To Stockout (DTS)
    const daysToStockout =
      dailyDemandAdj > 0 ? Number((currentStock / dailyDemandAdj).toFixed(1)) : 999;

    const isRisk48h = daysToStockout <= 2.0;
    const isBelowROP = currentStock <= dynamicROP;

    let riskLevel = 'SAFE';
    if (currentStock === 0) riskLevel = 'OUT_OF_STOCK';
    else if (isRisk48h) riskLevel = 'CRITICAL';
    else if (isBelowROP) riskLevel = 'WARNING';

    const suggestedQty = Math.max(
      0,
      dynamicROP - currentStock + Math.ceil(dailyDemandAdj * 7)
    );

    return {
      product_id: productId,
      product_code: row.product_code,
      product_name: row.product_name || row.name,
      category: row.category || 'Chung',
      unit: row.unit || 'cái',
      current_stock: currentStock,
      min_stock: minStock,
      base_velocity: baseVelocity,
      velocity_method: hasHistory ? 'WMA+Trend (30d)' : 'Fallback (min_stock/15)',
      wma_stats: velStats || null,
      daily_demand_adj: dailyDemandAdj,
      base_lead_time: baseLeadTime,
      effective_lead_time: effectiveLeadTime,
      distance_km: distanceKm,
      supplier_id: supplier?.id || null,
      supplier_name: supplier?.name || 'Chưa liên kết',
      supplier_phone: supplier?.phone || '',
      contract_price: supplierPrice ? Number(supplierPrice.contract_price) : 50000,
      dynamic_safety_stock: dynamicSafetyStock,
      dynamic_rop: dynamicROP,
      suggested_qty: suggestedQty,
      days_to_stockout: daysToStockout,
      is_risk_48h: isRisk48h,
      is_below_rop: isBelowROP,
      risk_level: riskLevel,
      factors: {
        scenario_key: scenarioCfg.key,
        scenario_label: scenarioCfg.label,
        weather_factor: weatherMultiplier,
        weather_label: scenarioCfg.label,
        weekend_factor: Number(effectiveDemandFactor.toFixed(2)),
        distance_factor: distanceMultiplier,
      },
      xai_trace: {
        inputs: {
          current_stock: currentStock,
          min_stock: minStock,
          base_lead_time: baseLeadTime,
          distance_km: distanceKm,
          export_30d_total: velStats?.totalQty30 || 0,
        },
        steps: [
          hasHistory
            ? `WMA(30d) = 0.5×${velStats.avg7} (7d) + 0.3×${velStats.avg8_15} (8-15d) + 0.2×${velStats.avg16_30} (16-30d) × Trend(${velStats.trendFactor}) = ${baseVelocity}/ngày`
            : `Chưa có lịch sử xuất 30d ➔ Tốc độ ước lượng = ${baseVelocity}/ngày`,
          `D_adj = ${baseVelocity} × K_nhu_cầu(${effectiveDemandFactor.toFixed(2)}) = ${dailyDemandAdj}/ngày`,
          `LeadTime_adj = ${baseLeadTime} ngày × K_thời_tiết(${weatherMultiplier}) × f(Khoảng_cách=${distanceMultiplier}) = ${effectiveLeadTime} ngày`,
          `SS_động = ⌈${minStock} × 0.4 × ${scenarioCfg.safetyMultiplier} × √${distanceMultiplier}⌉ = ${dynamicSafetyStock}`,
          `ROP_động = ⌈(${dailyDemandAdj} × ${effectiveLeadTime}) + ${dynamicSafetyStock}⌉ = ${dynamicROP} ${row.unit || 'sp'}`,
        ],
        output_summary: `Tồn ${currentStock} vs ROP ${dynamicROP} ➔ Cạn sau ${daysToStockout} ngày (${riskLevel})`,
      },
    };
  });

  const top48hRisk = analyzedProducts
    .filter((p) => p.days_to_stockout <= 2.0 || p.risk_level === 'CRITICAL' || p.risk_level === 'OUT_OF_STOCK')
    .sort((a, b) => a.days_to_stockout - b.days_to_stockout);

  return {
    context: {
      scenario: scenarioCfg,
      weather: { key: scenarioCfg.key, label: scenarioCfg.label, multiplier: weatherMultiplier },
      weekend_multiplier: weekendMultiplier,
      generated_at: new Date().toISOString(),
    },
    top_48h_risk: top48hRisk,
    all_products: analyzedProducts,
  };
}

/**
 * Tạo dữ liệu đường dự báo chu kỳ cạn kho (Runout Trajectory) 14 ngày tới
 * Sửa lỗi: Không nhân trùng lặp hệ số cuối tuần
 */
async function generateRunoutForecast({
  productId = null,
  days = 14,
  scenario = 'NORMAL',
  weather = null,
  customWeekendFactor = null,
  prismaInstance = prisma,
} = {}) {
  const riskAnalysis = await calculateDynamicInventoryRisk({
    scenario,
    weather,
    customWeekendFactor,
    prismaInstance,
  });
  let productsToForecast = riskAnalysis.all_products;

  if (productId) {
    productsToForecast = productsToForecast.filter((p) => p.product_id === Number(productId));
  } else {
    productsToForecast = productsToForecast
      .filter((p) => p.daily_demand_adj > 0)
      .sort((a, b) => a.days_to_stockout - b.days_to_stockout)
      .slice(0, 8);
  }

  const now = new Date();
  const forecastDays = Math.max(7, Math.min(30, Number(days) || 14));
  const scenarioCfg = riskAnalysis.context.scenario;

  const timeline = [];
  for (let i = 0; i <= forecastDays; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() + i);
    const dayOfWeek = d.getDay();
    const dayName = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][dayOfWeek];
    timeline.push({
      day_index: i,
      date_str: `${d.getDate()}/${d.getMonth() + 1} (${dayName})`,
      is_weekend: dayOfWeek === 0 || dayOfWeek === 6 || dayOfWeek === 5,
      day_weekend_factor: getWeekendMultiplier(d),
    });
  }

  const trajectories = productsToForecast.map((prod) => {
    let runningStock = prod.current_stock;
    const dataPoints = [];

    for (const point of timeline) {
      dataPoints.push({
        day_index: point.day_index,
        date_str: point.date_str,
        is_weekend: point.is_weekend,
        projected_stock: Math.max(0, Math.round(runningStock)),
        dynamic_rop: prod.dynamic_rop,
        safety_stock: prod.dynamic_safety_stock,
      });

      // Tính tiêu thụ cho ngày i dựa trên base_velocity (không nhân trùng!)
      const dayFactor = Math.max(point.day_weekend_factor, scenarioCfg.demandMultiplier);
      const dailyDrop = Number((prod.base_velocity * dayFactor).toFixed(2));
      runningStock = Math.max(0, runningStock - dailyDrop);
    }

    return {
      product_id: prod.product_id,
      product_code: prod.product_code,
      product_name: prod.product_name,
      unit: prod.unit,
      current_stock: prod.current_stock,
      base_velocity: prod.base_velocity,
      daily_demand_adj: prod.daily_demand_adj,
      days_to_stockout: prod.days_to_stockout,
      dynamic_rop: prod.dynamic_rop,
      dynamic_safety_stock: prod.dynamic_safety_stock,
      xai_trace: prod.xai_trace,
      trajectory: dataPoints,
    };
  });

  return {
    forecast_days: forecastDays,
    timeline,
    products: trajectories,
    context: riskAnalysis.context,
  };
}

/**
 * Đánh giá chất lượng mô hình dự báo (Backtesting: Train 23 ngày trước -> Test 7 ngày cuối)
 * Tính các độ đo chuẩn mực môn Hệ thống thông minh: MAE, RMSE, MAPE (%)
 */
async function evaluateForecastModel(prismaInstance = prisma) {
  const now = new Date();
  const thirtyDaysAgo = new Date(now);
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const exportDetails = await prismaInstance.exportDetail.findMany({
    where: {
      export_receipt: {
        status: 'COMPLETED',
        reason: 'SELL',
        export_date: { gte: thirtyDaysAgo },
      },
    },
    select: {
      product_id: true,
      quantity: true,
      product: { select: { product_code: true, name: true, unit: true } },
      export_receipt: { select: { export_date: true } },
    },
  });

  const statsMap = new Map();
  for (const d of exportDetails) {
    const pId = d.product_id;
    if (!statsMap.has(pId)) {
      statsMap.set(pId, {
        product_id: pId,
        product_code: d.product?.product_code || `SP-${pId}`,
        product_name: d.product?.name || `Sản phẩm #${pId}`,
        unit: d.product?.unit || 'sp',
        train_recent_7d: 0, // ngày 8..14 trước (làm gần nhất của tập train)
        train_older_16d: 0, // ngày 15..30 trước
        test_last_7d: 0,    // ngày 0..6 gần nhất (tập Test thực tế)
      });
    }
    const row = statsMap.get(pId);
    const daysAgo = Math.max(0, Math.floor((now - new Date(d.export_receipt.export_date)) / 86400000));
    const qty = Number(d.quantity || 0);

    if (daysAgo < 7) row.test_last_7d += qty;
    else if (daysAgo < 15) row.train_recent_7d += qty;
    else row.train_older_16d += qty;
  }

  const samples = [];
  for (const row of statsMap.values()) {
    const trainTotal = row.train_recent_7d + row.train_older_16d;
    if (trainTotal === 0 && row.test_last_7d === 0) continue;

    // Dự báo tốc độ/ngày từ tập Train (23 ngày trước)
    const trainAvgRecent = row.train_recent_7d / 8;
    const trainAvgOlder = row.train_older_16d / 15;
    const predictedDaily = Number((0.6 * trainAvgRecent + 0.4 * trainAvgOlder).toFixed(2));
    const actualDaily = Number((row.test_last_7d / 7).toFixed(2));

    const absError = Math.abs(actualDaily - predictedDaily);
    const sqError = absError * absError;
    const ape = actualDaily > 0 ? Math.min(100, (absError / actualDaily) * 100) : (predictedDaily > 0 ? 100 : 0);

    samples.push({
      product_id: row.product_id,
      product_code: row.product_code,
      product_name: row.product_name,
      unit: row.unit,
      predicted_daily: predictedDaily,
      actual_daily: actualDaily,
      abs_error: Number(absError.toFixed(2)),
      ape_pct: Number(ape.toFixed(1)),
      sq_error: sqError,
    });
  }

  if (samples.length === 0) {
    return {
      evaluated_at: now.toISOString(),
      method: 'Hold-out Time Split (Train: 23 ngày trước | Test: 7 ngày gần nhất)',
      sample_count: 0,
      mae: 0,
      rmse: 0,
      mape_pct: 0,
      accuracy_pct: 0,
      status: 'INSUFFICIENT_DATA',
      samples: [],
    };
  }

  const n = samples.length;
  const mae = samples.reduce((s, x) => s + x.abs_error, 0) / n;
  const rmse = Math.sqrt(samples.reduce((s, x) => s + x.sq_error, 0) / n);
  const mape = samples.reduce((s, x) => s + x.ape_pct, 0) / n;
  const accuracy = Math.max(0, 100 - mape);

  samples.sort((a, b) => b.actual_daily - a.actual_daily);

  return {
    evaluated_at: now.toISOString(),
    method: 'Hold-out Time Split (Train: 23 ngày trước | Test: 7 ngày gần nhất)',
    sample_count: n,
    mae: Number(mae.toFixed(2)),
    rmse: Number(rmse.toFixed(2)),
    mape_pct: Number(mape.toFixed(1)),
    accuracy_pct: Number(accuracy.toFixed(1)),
    status: accuracy >= 75 ? 'HEALTHY' : 'NEEDS_RECALIBRATION',
    samples: samples.slice(0, 8),
  };
}

module.exports = {
  SCENARIO_FACTORS,
  WEATHER_FACTORS,
  resolveScenarioConfig,
  getProductWeightedVelocityMap,
  computeExpiryRiskIndex,
  calculateDynamicInventoryRisk,
  generateRunoutForecast,
  evaluateForecastModel,
};
