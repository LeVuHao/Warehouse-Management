/**
 * Service AI Khuyến nghị & Toán học Chuỗi cung ứng (Intelligent Recommender & Supply Chain Engine)
 * 1. Tốc độ tiêu thụ: Trung bình Trượt Có Trọng Số (WMA) + Xu hướng (Trend)
 * 2. Khuyến nghị Ngoại cảnh nhẹ nhàng theo mùa vụ (Mùa mưa tích trữ đồ khô vs đẩy bán đồ nhạy ẩm; Cuối tuần)
 * 3. Khuyến nghị Xếp hạng Nhà cung cấp Đa tiêu chí (Multi-Criteria Supplier Ranking: Giá + Tốc độ + QC + Cự ly)
 * 4. Khuyến nghị Combo / Sản phẩm xuất kèm (Market Basket Association Rules: Support, Confidence, Lift)
 * 5. Chỉ số Rủi ro Hết hạn (ExpiryRiskIndex) & Đánh giá Mô hình Backtesting (MAE, RMSE, MAPE)
 */

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const SCENARIO_FACTORS = {
  NORMAL: {
    key: 'NORMAL',
    label: 'Ngày thường (Thời tiết ổn định)',
    weatherMultiplier: 1.0,
    demandMultiplier: 1.0,
    safetyMultiplier: 1.0,
    description: 'Vận hành chuẩn theo định mức WMA + ROP động & FEFO. Thời tiết thuận lợi.',
  },
  RAINY_SEASON: {
    key: 'RAINY_SEASON',
    label: 'Mùa mưa & Độ ẩm cao',
    weatherMultiplier: 1.2,
    demandMultiplier: 1.15,
    safetyMultiplier: 1.2,
    description:
      'Mùa mưa ẩm: Khuyến nghị nhập tích trữ nhẹ (+20%) nhóm đồ khô/mì/gia vị; nhắc đẩy bán hoặc giảm giá nhẹ (10–15%) nhóm rau tươi, bánh quy dễ ẩm.',
  },
  WEEKEND_PEAK: {
    key: 'WEEKEND_PEAK',
    label: 'Cao điểm Cuối tuần & Lễ',
    weatherMultiplier: 1.05,
    demandMultiplier: 1.3,
    safetyMultiplier: 1.25,
    description: 'Sức mua bia, nước giải khát và thực phẩm tươi sống tăng nhẹ +25% đến +35% dịp cuối tuần.',
  },
};

const WEATHER_FACTORS = {
  NORMAL: { key: 'NORMAL', label: SCENARIO_FACTORS.NORMAL.label, multiplier: 1.0 },
  RAINY_SEASON: { key: 'RAINY_SEASON', label: SCENARIO_FACTORS.RAINY_SEASON.label, multiplier: 1.2 },
  RAIN_FLOOD: { key: 'RAINY_SEASON', label: SCENARIO_FACTORS.RAINY_SEASON.label, multiplier: 1.2 },
  STORM_CENTRAL: { key: 'RAINY_SEASON', label: SCENARIO_FACTORS.RAINY_SEASON.label, multiplier: 1.2 },
  RAIN: { key: 'RAINY_SEASON', label: SCENARIO_FACTORS.RAINY_SEASON.label, multiplier: 1.2 },
  STORM: { key: 'RAINY_SEASON', label: SCENARIO_FACTORS.RAINY_SEASON.label, multiplier: 1.2 },
  WEEKEND_PEAK: { key: 'WEEKEND_PEAK', label: SCENARIO_FACTORS.WEEKEND_PEAK.label, multiplier: 1.05 },
};

function resolveScenarioConfig(scenario = 'NORMAL', weather = null) {
  const candidate = String(scenario || weather || 'NORMAL').toUpperCase();
  if (['RAIN', 'RAIN_FLOOD', 'STORM', 'STORM_CENTRAL', 'RAINY_SEASON'].includes(candidate)) {
    return SCENARIO_FACTORS.RAINY_SEASON;
  }
  return SCENARIO_FACTORS[candidate] || SCENARIO_FACTORS.NORMAL;
}

/**
 * Phân loại hành vi sản phẩm theo mùa mưa ẩm
 */
function getSeasonalProductRole(product = {}) {
  const name = String(product.product_name || product.name || '').toLowerCase();
  const cat = String(product.category || '');

  // Nhóm dễ ẩm mốc hoặc hư hỏng nhanh khi độ ẩm cao -> nhắc đẩy bán/giảm giá nhẹ, không ôm kho
  if (
    cat === 'Thực phẩm tươi sống' ||
    name.includes('bánh quy') ||
    name.includes('snack') ||
    name.includes('đường') ||
    name.includes('rau') ||
    name.includes('xà lách')
  ) {
    return {
      role: 'HUMIDITY_SENSITIVE',
      badge: 'Nhạy độ ẩm — Ưu tiên đẩy bán',
      rainyDemandFactor: 0.95,
      rainySafetyFactor: 1.0,
      rainyAdvice: 'Hàng nhạy ẩm/date ngắn mùa mưa: không nhập ôm ồ ạt, nhắc đẩy bán hoặc giảm giá nhẹ 10–15% để quay vòng vốn.',
    };
  }

  // Nhóm đồ khô thiết yếu tích trữ mùa mưa -> khuyến nghị nhập dự trữ thêm nhẹ
  if (cat === 'Thực phẩm khô và Nhu yếu phẩm') {
    return {
      role: 'DRY_STOCKPILE',
      badge: 'Tích trữ mùa mưa (+20%)',
      rainyDemandFactor: 1.2,
      rainySafetyFactor: 1.25,
      rainyAdvice: 'Hàng thiết yếu tích trữ mùa mưa: nhu cầu dự trữ tại gia tăng ~20%, khuyến nghị nhập tăng cường nhẹ.',
    };
  }

  return {
    role: 'STANDARD',
    badge: 'Ổn định',
    rainyDemandFactor: 1.05,
    rainySafetyFactor: 1.1,
    rainyAdvice: 'Nhu cầu ổn định theo định mức tiêu chuẩn.',
  };
}

function getDistanceMultiplier(distanceKm) {
  const dist = Number(distanceKm || 20);
  if (dist <= 50) return 1.0;
  return Number((1.0 + (dist - 50) * 0.0005).toFixed(3));
}

function getWeekendMultiplier(date = new Date()) {
  const day = date.getDay();
  if (day === 0 || day === 6) return 1.3;
  if (day === 5) return 1.15;
  return 1.0;
}

/**
 * Thuật toán Trung bình Trượt Có Trọng Số (WMA) + Xu hướng (Trend) trên 30 ngày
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
      export_receipt: { select: { export_date: true } },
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

    const wmaRaw = 0.5 * avg7 + 0.3 * avg8_15 + 0.2 * avg16_30;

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
 * Lấy tỷ lệ chất lượng kiểm hàng (QC Acceptance Rate) của từng Nhà cung cấp
 */
async function getSupplierQualityMap(prismaInstance = prisma) {
  const details = await prismaInstance.importDetail.findMany({
    where: {
      received_quantity: { gt: 0 },
      import_receipt: { status: 'COMPLETED' },
    },
    select: {
      received_quantity: true,
      accepted_quantity: true,
      import_receipt: { select: { supplier_id: true } },
    },
  });

  const supMap = new Map();
  for (const d of details) {
    const supId = d.import_receipt?.supplier_id;
    if (!supId) continue;
    if (!supMap.has(supId)) {
      supMap.set(supId, { received: 0, accepted: 0 });
    }
    const cur = supMap.get(supId);
    cur.received += Number(d.received_quantity || 0);
    cur.accepted += Number(d.accepted_quantity ?? d.received_quantity ?? 0);
  }

  const rateMap = new Map();
  for (const [supId, stat] of supMap.entries()) {
    const rate = stat.received > 0 ? Math.min(1, stat.accepted / stat.received) : 0.95;
    rateMap.set(supId, Number(rate.toFixed(3)));
  }
  return rateMap;
}

/**
 * AI Khuyến nghị & Xếp hạng Nhà cung cấp Đa tiêu chí (Multi-Criteria Supplier Recommender)
 * Trọng số ngày thường: Giá (42%), Tốc độ giao (25%), Chất lượng QC (20%), Cự ly (13%)
 * Trọng số mùa mưa / gấp: Giá (25%), Tốc độ giao (40%), Chất lượng QC (20%), Cự ly (15%)
 */
function rankSuppliersForProduct(candidateLinks = [], qualityMap = new Map(), scenarioCfg = SCENARIO_FACTORS.NORMAL, isUrgent = false) {
  if (!candidateLinks.length) return [];

  const prioritizeSpeed = scenarioCfg.key === 'RAINY_SEASON' || scenarioCfg.key === 'WEEKEND_PEAK' || isUrgent;
  const weights = prioritizeSpeed
    ? { price: 0.25, speed: 0.40, quality: 0.20, distance: 0.15 }
    : { price: 0.42, speed: 0.25, quality: 0.20, distance: 0.13 };

  const prices = candidateLinks.map((l) => Number(l.contract_price || 0)).filter((v) => v > 0);
  const minPrice = prices.length ? Math.min(...prices) : 1;

  const scored = candidateLinks.map((link) => {
    const sup = link.supplier || {};
    const price = Number(link.contract_price || 0);
    const distKm = Number(sup.distance_km || 20);
    const baseLead = Number(link.lead_time_days || 2);
    const distMul = getDistanceMultiplier(distKm);
    const effectiveLead = Number((baseLead * scenarioCfg.weatherMultiplier * distMul).toFixed(2));
    const qcRate = qualityMap.get(sup.id) ?? 0.95;

    const priceScore = price > 0 ? Math.min(100, (minPrice / price) * 100) : 70;
    const speedScore = Math.max(25, Math.min(100, 115 - effectiveLead * 22));
    const qualityScore = qcRate * 100;
    const distanceScore = Math.max(35, Math.min(100, 105 - distKm * 1.4));

    const totalScore = Number(
      (
        priceScore * weights.price +
        speedScore * weights.speed +
        qualityScore * weights.quality +
        distanceScore * weights.distance
      ).toFixed(1)
    );

    let reasonTag = 'Cân bằng tốt';
    if (prioritizeSpeed && effectiveLead <= 1.5) {
      reasonTag = 'Ưu tiên giao nhanh nội thành';
    } else if (price <= minPrice * 1.02) {
      reasonTag = 'Giá hợp đồng tốt nhất';
    } else if (qcRate >= 0.98) {
      reasonTag = 'Chất lượng QC cao nhất';
    }

    return {
      supplier_id: sup.id,
      supplier_name: sup.name,
      supplier_phone: sup.phone || '',
      contract_price: price,
      base_lead_time: baseLead,
      effective_lead_time: effectiveLead,
      distance_km: distKm,
      qc_rate_pct: Number((qcRate * 100).toFixed(1)),
      total_score: totalScore,
      breakdown: {
        price_score: Number(priceScore.toFixed(1)),
        speed_score: Number(speedScore.toFixed(1)),
        quality_score: Number(qualityScore.toFixed(1)),
        distance_score: Number(distanceScore.toFixed(1)),
      },
      reason_tag: reasonTag,
    };
  });

  scored.sort((a, b) => b.total_score - a.total_score);
  return scored.map((item, idx) => ({ rank: idx + 1, ...item }));
}

/**
 * AI Khuyến nghị Combo / Sản phẩm thường xuất kèm (Market Basket Association Rules)
 * Tính Support, Confidence, Lift từ lịch sử đơn xuất kho thực tế
 */
async function getComboRecommendations({ productIds = [], limit = 4, prismaInstance = prisma } = {}) {
  const targetIds = productIds.map(Number).filter((n) => !Number.isNaN(n) && n > 0);
  if (targetIds.length === 0) return [];

  const exportRows = await prismaInstance.exportDetail.findMany({
    where: {
      export_receipt: {
        status: 'COMPLETED',
        reason: 'SELL',
      },
    },
    select: {
      receipt_id: true,
      product_id: true,
    },
  });

  // Gom nhóm sản phẩm theo từng phiếu xuất (baskets)
  const baskets = new Map();
  for (const row of exportRows) {
    if (!baskets.has(row.receipt_id)) {
      baskets.set(row.receipt_id, new Set());
    }
    baskets.get(row.receipt_id).add(row.product_id);
  }

  const totalBaskets = baskets.size;
  if (totalBaskets === 0) return [];

  const targetCountMap = new Map(); // số giỏ chứa ít nhất 1 targetId
  const itemFreq = new Map();
  const coCount = new Map();
  const targetSet = new Set(targetIds);

  let anchorBasketCount = 0;
  for (const prodSet of baskets.values()) {
    for (const pId of prodSet) {
      itemFreq.set(pId, (itemFreq.get(pId) || 0) + 1);
    }

    const hasAnchor = targetIds.some((tid) => prodSet.has(tid));
    if (hasAnchor) {
      anchorBasketCount += 1;
      for (const pId of prodSet) {
        if (!targetSet.has(pId)) {
          coCount.set(pId, (coCount.get(pId) || 0) + 1);
        }
      }
      for (const tid of targetIds) {
        if (prodSet.has(tid)) targetCountMap.set(tid, (targetCountMap.get(tid) || 0) + 1);
      }
    }
  }

  if (anchorBasketCount === 0 || coCount.size === 0) return [];

  const candidateIds = Array.from(coCount.keys());
  const candidateProducts = await prismaInstance.product.findMany({
    where: { id: { in: candidateIds }, is_active: true },
    select: { id: true, product_code: true, name: true, unit: true, category: true, unit_price: true },
  });

  let stockMap = new Map();
  try {
    const stockRows = await prismaInstance.$queryRaw`
      SELECT product_id::int, current_stock::int FROM "v_stock_balance" WHERE product_id = ANY(${candidateIds}::int[])
    `;
    stockMap = new Map(stockRows.map((r) => [Number(r.product_id), Number(r.current_stock)]));
  } catch {
    // fallback
  }

  const recommendations = candidateProducts.map((p) => {
    const pairCount = coCount.get(p.id) || 0;
    const confidence = pairCount / anchorBasketCount; // P(B | A)
    const supportB = (itemFreq.get(p.id) || 1) / totalBaskets;
    const lift = confidence / supportB;
    const stock = stockMap.get(p.id) ?? 0;

    return {
      product_id: p.id,
      product_code: p.product_code,
      product_name: p.name,
      unit: p.unit || 'sp',
      category: p.category,
      unit_price: Number(p.unit_price || 0),
      current_stock: stock,
      co_occurrence_count: pairCount,
      anchor_orders_count: anchorBasketCount,
      confidence_pct: Number((confidence * 100).toFixed(1)),
      support_pct: Number(((pairCount / totalBaskets) * 100).toFixed(1)),
      lift: Number(lift.toFixed(2)),
      reason: `Xuất kèm cùng đơn ${Number((confidence * 100).toFixed(0))}% (${pairCount}/${anchorBasketCount} đơn) • Lift ${lift.toFixed(2)}x`,
    };
  });

  return recommendations
    .filter((r) => r.current_stock > 0)
    .sort((a, b) => b.confidence_pct - a.confidence_pct || b.lift - a.lift)
    .slice(0, limit);
}

/**
 * Tính ExpiryRiskIndex cho một lô hàng
 */
function computeExpiryRiskIndex(lot, dailyVelocity, hasSalesHistory = true, scenarioKey = 'NORMAL') {
  const daysLeft = Number(lot.days_until_expiry) || 0;
  const qty = Number(lot.available_lot_stock ?? lot.available_qty ?? lot.current_lot_stock ?? 0);

  const D = hasSalesHistory && dailyVelocity > 0 ? Number(dailyVelocity) : 0.1;
  const daysNeeded = qty / D;

  const seasonal = getSeasonalProductRole(lot);
  const humidityPenalty =
    scenarioKey === 'RAINY_SEASON' && seasonal.role === 'HUMIDITY_SENSITIVE' ? 0.15 : 0;

  const ratio = daysLeft > 0 ? daysNeeded / daysLeft : 10;
  const baseScore = daysLeft <= 0 ? 1.0 : Math.min(1, Math.max(0, (ratio - 0.5) / 2.5));
  const rawScore = Math.min(1, baseScore + humidityPenalty);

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
    seasonal_role: seasonal.role,
    seasonal_badge: seasonal.badge,
    will_expire_before_sold: daysNeeded > daysLeft,
    xai_formula: `DaysNeeded = ${qty} / ${D.toFixed(2)} = ${daysNeeded.toFixed(1)} ngày | DaysLeft = ${daysLeft} ngày | Ratio = ${ratio.toFixed(2)}${humidityPenalty > 0 ? ' + 0.15 (Nhạy ẩm mùa mưa)' : ''} ➔ Score = ${rawScore.toFixed(3)} (${risk_level})`,
  };
}

/**
 * Tính toán Điểm đặt hàng lại động (ROP_dynamic), Days To Stockout (DTS) & Top NCC khuyến nghị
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

  const [velocityMap, qualityMap, supplierPrices, defaultSupplier] = await Promise.all([
    getProductWeightedVelocityMap(prismaInstance),
    getSupplierQualityMap(prismaInstance),
    prismaInstance.supplierProductPrice.findMany({
      where: { supplier: { is_active: true } },
      include: { supplier: true },
      orderBy: { contract_price: 'asc' },
    }),
    prismaInstance.supplier.findFirst({
      where: { is_active: true },
      orderBy: { id: 'asc' },
    }),
  ]);

  const analyzedProducts = stockBalances.map((row) => {
    const productId = Number(row.product_id || row.id);
    const currentStock = Math.max(0, Number(row.current_stock || 0));
    const minStock = Math.max(1, Number(row.min_stock || 10));
    const seasonal = getSeasonalProductRole(row);

    const velStats = velocityMap.get(productId);
    const hasHistory = Boolean(velStats && velStats.wmaVelocity > 0);
    const baseVelocity = hasHistory
      ? velStats.wmaVelocity
      : Number(Math.max(0.5, minStock / 15).toFixed(2));

    // Điều chỉnh nhu cầu nhẹ nhàng theo mùa vụ
    let effectiveDemandFactor = 1.0;
    if (scenarioCfg.key === 'RAINY_SEASON') {
      effectiveDemandFactor = seasonal.rainyDemandFactor;
    } else if (scenarioCfg.key === 'WEEKEND_PEAK' || weekendMultiplier > 1.0) {
      const isWeekendHot = row.category === 'Thực phẩm tươi sống' || row.category === 'Đồ uống và bánh kẹo';
      effectiveDemandFactor = isWeekendHot ? Math.max(weekendMultiplier, scenarioCfg.demandMultiplier) : 1.05;
    }

    const dailyDemandAdj = Number((baseVelocity * effectiveDemandFactor).toFixed(2));

    // Xếp hạng đa tiêu chí các NCC của sản phẩm này
    const candidateLinks = supplierPrices.filter((sp) => sp.product_id === productId);
    const provisionalStockout = dailyDemandAdj > 0 ? currentStock / dailyDemandAdj : 999;
    const isUrgentNeed = currentStock === 0 || provisionalStockout <= 2.5;
    const rankedSuppliers = rankSuppliersForProduct(candidateLinks, qualityMap, scenarioCfg, isUrgentNeed);

    const bestSup = rankedSuppliers[0] || {
      supplier_id: defaultSupplier?.id || null,
      supplier_name: defaultSupplier?.name || 'Chưa liên kết',
      supplier_phone: defaultSupplier?.phone || '',
      contract_price: 50000,
      base_lead_time: 2,
      effective_lead_time: 2,
      distance_km: Number(defaultSupplier?.distance_km || 20),
      total_score: 75,
      reason_tag: 'NCC mặc định',
    };

    const distanceMultiplier = getDistanceMultiplier(bestSup.distance_km);
    const safetyFactor = scenarioCfg.key === 'RAINY_SEASON' ? seasonal.rainySafetyFactor : scenarioCfg.safetyMultiplier;
    const dynamicSafetyStock = Math.ceil(minStock * 0.4 * safetyFactor);

    const dynamicROP = Math.ceil(dailyDemandAdj * bestSup.effective_lead_time + dynamicSafetyStock);
    const daysToStockout =
      dailyDemandAdj > 0 ? Number((currentStock / dailyDemandAdj).toFixed(1)) : 999;

    const isRisk48h = daysToStockout <= 2.0;
    const isBelowROP = currentStock <= dynamicROP;

    let riskLevel = 'SAFE';
    if (currentStock === 0) riskLevel = 'OUT_OF_STOCK';
    else if (isRisk48h) riskLevel = 'CRITICAL';
    else if (isBelowROP) riskLevel = 'WARNING';

    // Nếu hàng nhạy ẩm mùa mưa, gợi ý nhập vừa đủ chu kỳ ngắn (5 ngày) thay vì tích trữ 10 ngày
    const targetDaysCover = scenarioCfg.key === 'RAINY_SEASON' && seasonal.role === 'HUMIDITY_SENSITIVE' ? 5 : 10;
    const suggestedQty = Math.max(
      0,
      dynamicROP - currentStock + Math.ceil(dailyDemandAdj * targetDaysCover)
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
      seasonal_role: seasonal.role,
      seasonal_badge: seasonal.badge,
      seasonal_advice: seasonal.rainyAdvice,
      base_lead_time: bestSup.base_lead_time,
      effective_lead_time: bestSup.effective_lead_time,
      distance_km: bestSup.distance_km,
      supplier_id: bestSup.supplier_id,
      supplier_name: bestSup.supplier_name,
      supplier_phone: bestSup.supplier_phone,
      contract_price: bestSup.contract_price,
      recommended_suppliers: rankedSuppliers.slice(0, 3),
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
          base_lead_time: bestSup.base_lead_time,
          distance_km: bestSup.distance_km,
          export_30d_total: velStats?.totalQty30 || 0,
        },
        steps: [
          hasHistory
            ? `WMA(30d) = (0.5×${velStats.avg7} + 0.3×${velStats.avg8_15} + 0.2×${velStats.avg16_30}) × Trend(${velStats.trendFactor}) = ${baseVelocity}/ngày`
            : `Chưa có lịch sử xuất 30d ➔ Tốc độ ước lượng = ${baseVelocity}/ngày`,
          `D_adj = ${baseVelocity} × K_mùa_vụ(${effectiveDemandFactor.toFixed(2)}) [${seasonal.badge}] = ${dailyDemandAdj}/ngày`,
          `NCC Khuyến nghị #1: ${bestSup.supplier_name} (Điểm ${bestSup.total_score}/100 - ${bestSup.reason_tag})`,
          `SS_động = ⌈${minStock} × 0.4 × ${safetyFactor}⌉ = ${dynamicSafetyStock}`,
          `ROP_động = ⌈(${dailyDemandAdj} × ${bestSup.effective_lead_time}) + ${dynamicSafetyStock}⌉ = ${dynamicROP} ${row.unit || 'sp'}`,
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
 * Tạo dữ liệu đường dự báo chu kỳ cạn kho 14 ngày tới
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

      const dayFactor = point.is_weekend
        ? Math.max(point.day_weekend_factor, prod.factors.weekend_factor)
        : prod.factors.weekend_factor;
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
        train_recent_7d: 0,
        train_older_16d: 0,
        test_last_7d: 0,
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

/**
 * Ghi nhận & Thống kê Phản hồi Thủ kho đối với Khuyến nghị AI (Feedback Loop)
 */
async function recordAiFeedback({
  feature_type,
  product_id = null,
  supplier_id = null,
  scenario = 'NORMAL',
  user_action,
  recommended_value = null,
  final_value = null,
  note = null,
  user_id = null,
  prismaInstance = prisma,
}) {
  return prismaInstance.aiFeedbackLog.create({
    data: {
      feature_type: String(feature_type || 'GENERAL'),
      product_id: product_id ? Number(product_id) : null,
      supplier_id: supplier_id ? Number(supplier_id) : null,
      scenario: String(scenario || 'NORMAL'),
      user_action: String(user_action || 'ACCEPTED'),
      recommended_value: recommended_value !== null ? String(recommended_value) : null,
      final_value: final_value !== null ? String(final_value) : null,
      note: note ? String(note) : null,
      user_id: user_id ? Number(user_id) : null,
    },
  });
}

async function getAiFeedbackStats(prismaInstance = prisma) {
  try {
    const logs = await prismaInstance.aiFeedbackLog.findMany({
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    const total = logs.length;
    if (total === 0) {
      return {
        total_interactions: 0,
        accepted_count: 0,
        modified_count: 0,
        rejected_count: 0,
        acceptance_rate_pct: 0,
        recent_logs: [],
      };
    }

    const accepted = logs.filter((l) => l.user_action === 'ACCEPTED').length;
    const modified = logs.filter((l) => l.user_action === 'MODIFIED').length;
    const rejected = logs.filter((l) => l.user_action === 'REJECTED').length;
    const acceptanceRate = Number((((accepted + modified * 0.5) / total) * 100).toFixed(1));

    return {
      total_interactions: total,
      accepted_count: accepted,
      modified_count: modified,
      rejected_count: rejected,
      acceptance_rate_pct: acceptanceRate,
      recent_logs: logs.slice(0, 6),
    };
  } catch (err) {
    console.warn('getAiFeedbackStats warning:', err.message);
    return {
      total_interactions: 0,
      accepted_count: 0,
      modified_count: 0,
      rejected_count: 0,
      acceptance_rate_pct: 0,
      recent_logs: [],
    };
  }
}

module.exports = {
  SCENARIO_FACTORS,
  WEATHER_FACTORS,
  resolveScenarioConfig,
  getSeasonalProductRole,
  getProductWeightedVelocityMap,
  getSupplierQualityMap,
  rankSuppliersForProduct,
  getComboRecommendations,
  computeExpiryRiskIndex,
  calculateDynamicInventoryRisk,
  generateRunoutForecast,
  evaluateForecastModel,
  recordAiFeedback,
  getAiFeedbackStats,
};
