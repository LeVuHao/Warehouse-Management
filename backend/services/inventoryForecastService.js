/**
 * Service AI Khuyến nghị & Tự ra quyết định Quản lý Kho (Warehouse AI Recommender & Autonomous Engine)
 * Trọng tâm thuần túy Quản lý Kho (không lan man sang nghiệp vụ bán hàng/POS):
 * 1. Nguồn đầu ra & Nhu cầu (Demand Engine): WMA (7d/15d/30d) + Trend + Tồn đang về (incoming_stock) + Trần sức chứa kệ (shelf_free_capacity)
 * 2. Thích ứng Ngữ cảnh Mùa vụ nhẹ nhàng: NORMAL | RAINY_SEASON (DRY_STOCKPILE +20% vs HUMIDITY_SENSITIVE mua ít/đẩy xử lý) | WEEKEND_PEAK
 * 3. Học từ Phản hồi Thủ kho (Learned Warehouse Profile): tự hiệu chỉnh trọng số NCC & xu hướng số lượng đặt từ ai_feedback_logs
 * 4. Nguồn cung cấp (Multi-Criteria Supplier Ranking [0..100]): Giá + Tốc độ + QC + Cự ly theo trọng số đã học
 * 5. Chính sách AI Tự ra quyết định (Autonomous Decision Policy): AUTO_ORDER | HOLD_ORDER | SUGGEST_APPROVAL
 * 6. Giám sát Hạn dùng FEFO (ExpiryRiskIndex) & Đánh giá Backtesting (Train 23d / Test 7d: MAE, RMSE, MAPE)
 */

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

const SCENARIO_FACTORS = {
  NORMAL: {
    key: 'NORMAL',
    label: 'Ngày thường (Ổn định)',
    weatherMultiplier: 1.0,
    demandMultiplier: 1.0,
    safetyMultiplier: 1.0,
    description: 'Vận hành kho tiêu chuẩn theo WMA + Dynamic ROP, tồn đang về và sức chứa kệ.',
  },
  RAINY_SEASON: {
    key: 'RAINY_SEASON',
    label: 'Mùa mưa & Độ ẩm cao',
    weatherMultiplier: 1.2,
    demandMultiplier: 1.15,
    safetyMultiplier: 1.2,
    description:
      'Mùa mưa ẩm: Tăng nhẹ dự phòng (+20%) cho đồ khô tích trữ; giảm lượng nhập (chu kỳ 5 ngày) và nhắc xuất sớm đồ nhạy độ ẩm.',
  },
  WEEKEND_PEAK: {
    key: 'WEEKEND_PEAK',
    label: 'Cao điểm Cuối tuần & Lễ',
    weatherMultiplier: 1.05,
    demandMultiplier: 1.3,
    safetyMultiplier: 1.25,
    description: 'Tốc độ xuất kho đồ uống và thực phẩm tươi tăng +25% đến +35% dịp cuối tuần.',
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

const BASE_WEIGHTS = {
  normal: { price: 0.42, speed: 0.25, quality: 0.20, distance: 0.13 },
  urgent: { price: 0.25, speed: 0.40, quality: 0.20, distance: 0.15 },
};

function clamp(val, min, max) {
  return Math.max(min, Math.min(max, val));
}

function resolveScenarioConfig(scenario = 'NORMAL', weather = null) {
  const candidate = String(scenario || weather || 'NORMAL').toUpperCase();
  if (['RAIN', 'RAIN_FLOOD', 'STORM', 'STORM_CENTRAL', 'RAINY_SEASON'].includes(candidate)) {
    return SCENARIO_FACTORS.RAINY_SEASON;
  }
  return SCENARIO_FACTORS[candidate] || SCENARIO_FACTORS.NORMAL;
}

/**
 * Phân loại hành vi bảo quản & dự trữ sản phẩm theo mùa mưa ẩm
 */
function getSeasonalProductRole(product = {}) {
  const name = String(product.product_name || product.name || '').toLowerCase();
  const cat = String(product.category || '');

  if (
    name.includes('bánh quy') ||
    name.includes('snack') ||
    name.includes('đường')
  ) {
    return {
      role: 'HUMIDITY_SENSITIVE',
      badge: 'Nhạy độ ẩm — Mua ít & Xuất sớm',
      rainyDemandFactor: 0.95,
      rainySafetyFactor: 1.0,
      rainyAdvice: 'Hàng nhạy độ ẩm/HSD 3–6 tháng vào mùa mưa: chỉ nhập chu kỳ ngắn (5 ngày), ưu tiên xuất FEFO hoặc trả NCC sớm.',
    };
  }

  if (cat === 'Thực phẩm khô và Nhu yếu phẩm') {
    return {
      role: 'DRY_STOCKPILE',
      badge: 'Đồ khô tích trữ (Đệm 10% mùa mưa)',
      rainyDemandFactor: 1.2,
      rainySafetyFactor: 1.25,
      rainyAdvice: 'Đồ khô thiết yếu mùa mưa: AI tự động nhập đệm 10% lần nhập gần nhất khi tồn <= 20%, chủ kho kiểm tra và có thể nhập thêm thủ công.',
    };
  }

  return {
    role: 'STANDARD',
    badge: 'Ổn định',
    rainyDemandFactor: 1.05,
    rainySafetyFactor: 1.1,
    rainyAdvice: 'Nhu cầu xuất kho ổn định theo định mức tiêu chuẩn.',
  };
}

function getDistanceMultiplier(distanceKm = 0) {
  const km = Number(distanceKm || 0);
  if (km <= 15) return 1.0;
  if (km <= 50) return 1.1;
  if (km <= 150) return 1.25;
  return 1.4;
}

function getWeekendMultiplier(targetDate = new Date()) {
  const day = targetDate.getDay();
  if (day === 5) return 1.2;
  if (day === 6 || day === 0) return 1.3;
  return 1.0;
}

function sigmoid(z) {
  const safeZ = clamp(Number(z || 0), -20, 20);
  return 1 / (1 + Math.exp(-safeZ));
}

/**
 * Học Hồ sơ Ưu tiên của Kho bằng Online Pairwise Logistic Regression + L2 Regularization
 * Tối ưu trọng số Giá vs Tốc độ trên các cặp phản hồi thủ kho (chống overfit trên tập mẫu nhỏ).
 */
function computePreferencesFromLogs(logs = []) {
  const total = logs.length;
  if (total === 0) {
    return {
      sample_count: 0,
      speed_bias: 0,
      order_qty_bias: 1.0,
      learned_normal_weights: { ...BASE_WEIGHTS.normal },
      learned_urgent_weights: { ...BASE_WEIGHTS.urgent },
      preferred_strategy: 'Cân bằng tiêu chuẩn (chưa có dữ liệu hiệu chỉnh)',
      learned_summary: 'Hệ thống đang dùng bộ trọng số chuẩn; sẵn sàng tự học ngay khi thủ kho phản hồi hoặc chỉnh sửa đề xuất.',
      learning_algorithm: 'Online Pairwise Logistic Regression + L2 Regularization',
      l2_lambda: 0.05,
      learning_rate: 0.08,
      training_loss_bce: null,
    };
  }

  let speedSignals = 0;
  let priceSignals = 0;
  const qtyRatios = [];
  const pairwiseSamples = [];

  for (const log of logs) {
    const action = String(log.user_action || '').toUpperCase();
    const note = String(log.note || '').toLowerCase();
    const dist = log.supplier?.distance_km !== undefined ? Number(log.supplier.distance_km) : null;

    if (action === 'MODIFIED' || action === 'ACCEPTED') {
      const weightSignal = action === 'MODIFIED' ? 1.5 : 0.6;
      const isFastSignal =
        note.includes('nhanh') ||
        note.includes('nội thành') ||
        note.includes('rank #2') ||
        (dist !== null && dist <= 12);
      const isCheapSignal = note.includes('rẻ') || note.includes('giá');

      if (isFastSignal) {
        speedSignals += weightSignal;
        pairwiseSamples.push({ dxSpeed: 0.35, dxPrice: -0.35, y: 1, wSample: weightSignal });
      } else if (isCheapSignal) {
        priceSignals += weightSignal;
        pairwiseSamples.push({ dxSpeed: -0.35, dxPrice: 0.35, y: 1, wSample: weightSignal });
      } else {
        pairwiseSamples.push({ dxSpeed: 0.02, dxPrice: -0.02, y: 0.5, wSample: 0.5 });
      }

      const rec = Number(log.recommended_value);
      const fin = Number(log.final_value);
      if (rec > 0 && fin > 0 && String(log.feature_type || '').includes('REPLENISH')) {
        qtyRatios.push(clamp(fin / rec, 0.65, 1.4));
      }
    }
  }

  // Chạy Online Gradient Ascent tối ưu log-likelihood có chuẩn hóa L2 quanh trọng số nền BASE_WEIGHTS
  const lr = 0.08;
  const l2Lambda = 0.05;
  let thetaShift = 0; // tham số dịch tuyến tính trên không gian logistic giữa tốc độ & giá
  const epochs = 12;

  for (let ep = 0; ep < epochs; ep++) {
    for (const smp of pairwiseSamples) {
      const margin = thetaShift * (smp.dxSpeed - smp.dxPrice);
      const pred = sigmoid(margin);
      const grad = smp.wSample * (smp.y - pred) * (smp.dxSpeed - smp.dxPrice) - l2Lambda * thetaShift;
      thetaShift += lr * grad;
    }
  }

  let bceSum = 0;
  for (const smp of pairwiseSamples) {
    const prob = clamp(sigmoid(thetaShift * (smp.dxSpeed - smp.dxPrice)), 1e-4, 1 - 1e-4);
    bceSum += -(smp.y * Math.log(prob) + (1 - smp.y) * Math.log(1 - prob));
  }
  const trainingLossBce = pairwiseSamples.length > 0 ? Number((bceSum / pairwiseSamples.length).toFixed(4)) : null;

  const heuristicBias = (speedSignals - priceSignals) * 0.02;
  const mlDelta = Number((Math.tanh(thetaShift * 0.5) * 0.11).toFixed(3));
  const netSpeedBias = clamp(Number((0.5 * heuristicBias + 0.5 * mlDelta).toFixed(3)), -0.10, 0.12);

  const adaptWeights = (base) => {
    const nextSpeed = clamp(Number((base.speed + netSpeedBias).toFixed(3)), 0.15, 0.52);
    const nextPrice = clamp(Number((base.price - netSpeedBias).toFixed(3)), 0.15, 0.55);
    const remain = Number((1 - base.quality - base.distance).toFixed(3));
    const pairSum = nextSpeed + nextPrice;
    return {
      price: Number(((nextPrice / pairSum) * remain).toFixed(3)),
      speed: Number(((nextSpeed / pairSum) * remain).toFixed(3)),
      quality: base.quality,
      distance: base.distance,
    };
  };

  const learnedNormal = adaptWeights(BASE_WEIGHTS.normal);
  const learnedUrgent = adaptWeights(BASE_WEIGHTS.urgent);
  const avgQtyBias = qtyRatios.length
    ? clamp(Number((qtyRatios.reduce((a, b) => a + b, 0) / qtyRatios.length).toFixed(2)), 0.80, 1.25)
    : 1.0;

  let strategy = 'Cân bằng Giá & Tốc độ';
  if (netSpeedBias >= 0.03) strategy = 'Ưu tiên NCC giao nhanh nội thành';
  else if (netSpeedBias <= -0.03) strategy = 'Ưu tiên tối ưu Giá hợp đồng';

  const summary = `Học L2 từ ${total} phản hồi kho: ${strategy} (trọng số tốc độ ${(learnedNormal.speed * 100).toFixed(0)}% vs giá ${(learnedNormal.price * 100).toFixed(0)}%); hệ số lượng đặt = ${avgQtyBias}x.`;

  return {
    sample_count: total,
    speed_bias: netSpeedBias,
    order_qty_bias: avgQtyBias,
    learned_normal_weights: learnedNormal,
    learned_urgent_weights: learnedUrgent,
    preferred_strategy: strategy,
    learned_summary: summary,
    learning_algorithm: 'Online Pairwise Logistic Regression + L2 Regularization',
    l2_lambda: l2Lambda,
    learning_rate: lr,
    training_loss_bce: trainingLossBce,
  };
}

async function learnWarehousePreferences(prismaInstance = prisma) {
  try {
    const logs = await prismaInstance.aiFeedbackLog.findMany({
      orderBy: { created_at: 'desc' },
      take: 100,
    });
    const supIds = [...new Set(logs.map((l) => l.supplier_id).filter(Boolean))];
    let supMap = new Map();
    if (supIds.length > 0) {
      const sups = await prismaInstance.supplier.findMany({
        where: { id: { in: supIds } },
        select: { id: true, distance_km: true },
      });
      supMap = new Map(sups.map((s) => [s.id, s]));
    }
    const enrichedLogs = logs.map((l) => ({
      ...l,
      supplier: l.supplier_id ? supMap.get(l.supplier_id) : null,
    }));
    return computePreferencesFromLogs(enrichedLogs);
  } catch (err) {
    console.warn('learnWarehousePreferences warning:', err.message);
    return computePreferencesFromLogs([]);
  }
}

/**
 * Nguồn đầu vào đang trên đường về kho (Incoming Stock) để không đặt trùng đơn
 */
async function getIncomingStockMap(prismaInstance = prisma) {
  try {
    const activeDetails = await prismaInstance.importDetail.findMany({
      where: {
        import_receipt: {
          status: { in: ['IN_TRANSIT', 'ARRIVED', 'INSPECTING', 'PENDING_APPROVAL'] },
        },
      },
      select: {
        product_id: true,
        expected_quantity: true,
        accepted_quantity: true,
        quantity: true,
        import_receipt: { select: { receipt_code: true, status: true } },
      },
    });

    const map = new Map();
    for (const d of activeDetails) {
      const qty = Number(d.accepted_quantity ?? d.expected_quantity ?? d.quantity ?? 0);
      if (qty <= 0) continue;
      if (!map.has(d.product_id)) {
        map.set(d.product_id, { qty: 0, receipts: [] });
      }
      const entry = map.get(d.product_id);
      entry.qty += qty;
      const code = d.import_receipt?.receipt_code;
      if (code && !entry.receipts.includes(code)) {
        entry.receipts.push(code);
      }
    }
    return map;
  } catch (err) {
    console.warn('getIncomingStockMap warning:', err.message);
    return new Map();
  }
}

/**
 * Lấy lần nhập COMPLETED gần nhất của từng sản phẩm (phục vụ quy tắc đệm 10% mùa mưa)
 */
async function getLastImportQtyMap(prismaInstance = prisma) {
  try {
    const details = await prismaInstance.importDetail.findMany({
      where: {
        import_receipt: { status: 'COMPLETED' },
      },
      select: {
        product_id: true,
        accepted_quantity: true,
        expected_quantity: true,
        quantity: true,
        import_receipt: { select: { import_date: true, receipt_code: true } },
      },
      orderBy: { import_receipt: { import_date: 'desc' } },
    });

    const map = new Map();
    for (const d of details) {
      if (map.has(d.product_id)) continue;
      const qty = Number(d.accepted_quantity ?? d.expected_quantity ?? d.quantity ?? 0);
      if (qty <= 0) continue;
      map.set(d.product_id, {
        qty,
        date: d.import_receipt?.import_date || null,
        receipt_code: d.import_receipt?.receipt_code || '',
      });
    }
    return map;
  } catch (err) {
    console.warn('getLastImportQtyMap warning:', err.message);
    return new Map();
  }
}

/**
 * Ràng buộc Sức chứa Kệ còn trống theo Zone (Category)
 */
async function getZoneShelfCapacityMap(prismaInstance = prisma) {
  try {
    const locations = await prismaInstance.location.findMany({
      where: { is_active: true },
      select: { zone: true, max_capacity: true, current_occupied: true },
    });
    const zoneMap = new Map();
    for (const loc of locations) {
      const free = Math.max(0, Number(loc.max_capacity || 0) - Number(loc.current_occupied || 0));
      const zoneName = loc.zone || 'Chung';
      if (!zoneMap.has(zoneName)) {
        zoneMap.set(zoneName, { max: 0, occupied: 0, free: 0 });
      }
      const cur = zoneMap.get(zoneName);
      cur.max += Number(loc.max_capacity || 0);
      cur.occupied += Number(loc.current_occupied || 0);
      cur.free += free;
    }
    return zoneMap;
  } catch (err) {
    console.warn('getZoneShelfCapacityMap warning:', err.message);
    return new Map();
  }
}

/**
 * Nguồn đầu ra: Tính tốc độ xuất kho WMA (7d=0.5, 8-15d=0.3, 16-30d=0.2) + TrendFactor
 */
async function getProductWeightedVelocityMap(prismaInstance = prisma) {
  const now = new Date();
  const d30 = new Date(now);
  d30.setDate(d30.getDate() - 30);

  const exportDetails = await prismaInstance.exportDetail.findMany({
    where: {
      export_receipt: {
        status: 'COMPLETED',
        reason: 'SELL',
        export_date: { gte: d30 },
      },
    },
    select: {
      product_id: true,
      quantity: true,
      export_receipt: { select: { export_date: true } },
    },
  });

  const statsMap = new Map();
  for (const row of exportDetails) {
    const pId = row.product_id;
    const qty = Number(row.quantity || 0);
    const expDate = new Date(row.export_receipt.export_date);
    const daysAgo = Math.max(0, Math.floor((now - expDate) / 86400000));

    if (!statsMap.has(pId)) {
      statsMap.set(pId, { qty7: 0, qty8_15: 0, qty16_30: 0, totalQty30: 0 });
    }
    const entry = statsMap.get(pId);
    entry.totalQty30 += qty;
    if (daysAgo <= 7) entry.qty7 += qty;
    else if (daysAgo <= 15) entry.qty8_15 += qty;
    else entry.qty16_30 += qty;
  }

  const velocityMap = new Map();
  for (const [pId, s] of statsMap.entries()) {
    const avg7 = s.qty7 / 7;
    const avg8_15 = s.qty8_15 / 8;
    const avg16_30 = s.qty16_30 / 15;
    const rawWma = 0.5 * avg7 + 0.3 * avg8_15 + 0.2 * avg16_30;
    const avg15 = (s.qty7 + s.qty8_15) / 15;
    let trendFactor = 1.0;
    if (avg15 > 0.05) {
      trendFactor = clamp(avg7 / avg15, 0.75, 1.35);
    } else if (avg7 > 0) {
      trendFactor = 1.15;
    }

    const wmaVelocity = Number((rawWma * trendFactor).toFixed(2));
    velocityMap.set(pId, {
      avg7: Number(avg7.toFixed(2)),
      avg8_15: Number(avg8_15.toFixed(2)),
      avg16_30: Number(avg16_30.toFixed(2)),
      trendFactor: Number(trendFactor.toFixed(2)),
      wmaVelocity,
      totalQty30: s.totalQty30,
    });
  }

  return velocityMap;
}

/**
 * Nguồn cung cấp: Tỷ lệ đạt chuẩn QC lịch sử của từng Nhà cung cấp
 */
async function getSupplierQualityMap(prismaInstance = prisma) {
  const details = await prismaInstance.importDetail.findMany({
    where: {
      import_receipt: { status: 'COMPLETED' },
      received_quantity: { gt: 0 },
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
    if (!supMap.has(supId)) supMap.set(supId, { received: 0, accepted: 0 });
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
 * AI Chấm điểm & Xếp hạng Nhà cung cấp Đa tiêu chí (sử dụng Trọng số đã học từ Feedback)
 */
function rankSuppliersForProduct(
  candidateLinks = [],
  qualityMap = new Map(),
  scenarioCfg = SCENARIO_FACTORS.NORMAL,
  isUrgent = false,
  learnedPrefs = null
) {
  if (!candidateLinks.length) return [];

  const prioritizeSpeed = scenarioCfg.key === 'RAINY_SEASON' || scenarioCfg.key === 'WEEKEND_PEAK' || isUrgent;
  const weights = prioritizeSpeed
    ? (learnedPrefs?.learned_urgent_weights || BASE_WEIGHTS.urgent)
    : (learnedPrefs?.learned_normal_weights || BASE_WEIGHTS.normal);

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
    const speedScore = clamp(115 - effectiveLead * 22, 25, 100);
    const qualityScore = qcRate * 100;
    const distanceScore = clamp(105 - distKm * 1.4, 35, 100);

    const totalScore = Number(
      (
        priceScore * weights.price +
        speedScore * weights.speed +
        qualityScore * weights.quality +
        distanceScore * weights.distance
      ).toFixed(1)
    );

    let reasonTag = 'Cân bằng tối ưu';
    if (prioritizeSpeed && effectiveLead <= 1.5) reasonTag = 'Ưu tiên giao nhanh nội thành';
    else if (price <= minPrice * 1.02) reasonTag = 'Giá hợp đồng tốt nhất';
    else if (qcRate >= 0.98) reasonTag = 'Chất lượng QC cao nhất';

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
      weights_applied: weights,
      reason_tag: reasonTag,
    };
  });

  scored.sort((a, b) => b.total_score - a.total_score);
  return scored.map((item, idx) => ({ rank: idx + 1, ...item }));
}

/**
 * Chính sách AI Tự ra quyết định cho từng mặt hàng trong Kho (Autonomous Decision Policy)
 */
function evaluateAutonomousDecision({
  currentStock,
  incomingStock = 0,
  dynamicROP,
  daysToStockout,
  bestSup,
  seasonal,
  shelfFreeCapacity = null,
  dailyDemandAdj = 0,
  trendFactor = 1.0,
  suggestedQty = 0,
  isBelowROP = false,
  scenarioKey = 'NORMAL',
  lastImportQty = 0,
}) {
  const effectiveStock = currentStock + incomingStock;
  const supScore = Number(bestSup?.total_score || 0);

  // Mức 1: AI Tự động HOÃN MUA (Hold Order) khi có hàng đang về đủ hoặc hết kệ
  if (incomingStock > 0 && effectiveStock > dynamicROP) {
    return {
      decision_mode: 'HOLD_ORDER',
      decision_label: 'AI Tự hoãn đặt (Đã có hàng về)',
      quantity_stance: 'BUY_NONE',
      quantity_stance_label: 'Không mua thêm (0)',
      decision_reason: `Đã có +${incomingStock} đv đang trên đường về kho (tổng dự kiến ${effectiveStock} > ROP ${dynamicROP}) — AI tự quyết định không đặt trùng đơn.`,
    };
  }

  if (shelfFreeCapacity !== null && shelfFreeCapacity <= 0 && isBelowROP) {
    return {
      decision_mode: 'HOLD_ORDER',
      decision_label: 'AI Tự hoãn đặt (Kệ đầy)',
      quantity_stance: 'BUY_NONE',
      quantity_stance_label: 'Tạm hoãn (Kệ đầy)',
      decision_reason: 'Khu vực kệ lưu trữ đã đạt sức chứa tối đa (trống 0 chỗ) — AI hoãn nhập, yêu cầu giải phóng tồn kho trước.',
    };
  }

  // Mức 2A: Quy tắc Mùa mưa — Đồ khô dự trữ tồn <= 20% lần nhập gần nhất -> Tự động nhập 10% lần nhập gần nhất
  const rainyBufferQty = lastImportQty > 0 ? Math.max(1, Math.round(lastImportQty * 0.10)) : 0;
  const canFitRainyBuffer = shelfFreeCapacity === null || shelfFreeCapacity >= rainyBufferQty;
  if (
    scenarioKey === 'RAINY_SEASON' &&
    seasonal.role === 'DRY_STOCKPILE' &&
    incomingStock === 0 &&
    lastImportQty > 0 &&
    currentStock <= lastImportQty * 0.20 &&
    supScore >= 82 &&
    rainyBufferQty > 0 &&
    canFitRainyBuffer
  ) {
    return {
      decision_mode: 'AUTO_ORDER',
      auto_rule: 'RAINY_10PCT_BUFFER',
      recommended_auto_qty: rainyBufferQty,
      decision_label: 'AI Tự nhập đệm 10% (Mùa mưa)',
      quantity_stance: 'BUY_MORE',
      quantity_stance_label: `Tự động nhập 10% (${rainyBufferQty} đv)`,
      decision_reason: `Vào Mùa mưa & tồn kho (${currentStock}) <= 20% lần nhập gần nhất (${lastImportQty}): AI tự động tạo phiếu nhập ${rainyBufferQty} đv (= 10% × ${lastImportQty}) từ ${bestSup?.supplier_name || 'NCC #1'} để giữ hàng dự trữ; chủ kho kiểm tra và có thể nhập thêm thủ công.`,
    };
  }

  if (dailyDemandAdj <= 0.15 && currentStock > 0) {
    return {
      decision_mode: 'HOLD_ORDER',
      decision_label: 'AI Tự hoãn (Tiêu thụ chậm)',
      quantity_stance: 'BUY_NONE',
      quantity_stance_label: 'Không nhập thêm',
      decision_reason: `Tốc độ xuất kho quá thấp (${dailyDemandAdj}/ngày) — AI tự giữ nguyên tồn, tránh đọng vốn.`,
    };
  }

  // Xác định nên Mua Nhiều / Mua Ít / Mua Chuẩn
  let quantity_stance = 'BUY_STANDARD';
  let quantity_stance_label = 'Mua định mức chuẩn';
  if (seasonal.role === 'HUMIDITY_SENSITIVE' || (shelfFreeCapacity !== null && shelfFreeCapacity < suggestedQty)) {
    quantity_stance = 'BUY_LESS';
    quantity_stance_label = 'Mua ít / Chia nhỏ lô';
  } else if (seasonal.role === 'DRY_STOCKPILE' || trendFactor >= 1.12) {
    quantity_stance = 'BUY_MORE';
    quantity_stance_label = 'Mua nhiều / Tăng dự trữ';
  }

  // Mức 2B: AI TỰ ĐỘNG ĐẶT HÀNG (Autonomous Execution) khi nguy cấp + NCC đạt độ tin cậy cao
  const canFitShelf = shelfFreeCapacity === null || shelfFreeCapacity >= Math.min(suggestedQty, 10);
  if (
    incomingStock === 0 &&
    (currentStock === 0 || daysToStockout <= 1.2) &&
    supScore >= 82 &&
    seasonal.role !== 'HUMIDITY_SENSITIVE' &&
    suggestedQty > 0 &&
    canFitShelf
  ) {
    return {
      decision_mode: 'AUTO_ORDER',
      auto_rule: 'CRITICAL_STOCKOUT',
      decision_label: 'AI Tự động lập phiếu nhập',
      quantity_stance,
      quantity_stance_label,
      decision_reason: `Nguy cấp (${daysToStockout}d cạn kho), chưa có đơn đang về, NCC #1 đạt độ tin cậy ${supScore}/100 và kệ còn trống ➔ Đủ điều kiện AI tự động khởi tạo đơn nhập.`,
    };
  }

  // Mức 3: Đề xuất cho Admin duyệt 1-Click
  return {
    decision_mode: 'SUGGEST_APPROVAL',
    decision_label: 'AI Đề xuất (Chờ duyệt)',
    quantity_stance,
    quantity_stance_label,
    decision_reason:
      seasonal.role === 'HUMIDITY_SENSITIVE'
        ? `Hàng nhạy độ ẩm/HSD ngắn: AI khuyên mua ít (chu kỳ 5 ngày = +${suggestedQty}) qua ${bestSup?.supplier_name || 'NCC'} để tránh tồn quá hạn.`
        : `Tồn kho dưới ngưỡng an toàn (DTS ${daysToStockout}d): AI đề xuất nhập +${suggestedQty} từ ${bestSup?.supplier_name || 'NCC'} (${supScore}/100).`,
  };
}

/**
 * Quy tắc Giảm giá Cận hạn phân tầng theo Tổng vòng đời HSD:
 *  - Tổng HSD >= 10 tháng (>= 300 ngày): còn 31-90d (3 tháng) -> tự đề xuất giảm 5%; sát hạn hơn -> 15% / 30% / 40%
 *  - Tổng HSD < 10 tháng (< 300 ngày): nhóm nhạy cảm -> Chủ kho chủ động quyết định % giảm
 */
function computeExpiryDiscountRule({ days_until_expiry, total_shelf_life_days = 365 }) {
  const d = Number(days_until_expiry);
  const shelfLife = Number(total_shelf_life_days || 0);
  const isLongShelfLife = shelfLife >= 300;
  const shelfLifeMonths = Number((shelfLife / 30).toFixed(1));

  if (d <= 0) {
    return {
      action_type: 'DISPOSE',
      discount_pct: 0,
      urgency: 'CRITICAL',
      is_long_shelf_life: isLongShelfLife,
      shelf_life_months: shelfLifeMonths,
      owner_decide_discount: false,
      policy_label: 'Đã quá hạn — Cần tiêu hủy',
    };
  }

  if (!isLongShelfLife) {
    return {
      action_type: 'OWNER_DECIDE',
      discount_pct: 0,
      urgency: d <= 15 ? 'HIGH' : 'MEDIUM',
      is_long_shelf_life: false,
      shelf_life_months: shelfLifeMonths,
      owner_decide_discount: true,
      policy_label: `HSD ngắn (${shelfLifeMonths} tháng < 10 tháng) — Chủ kho chủ động % giảm`,
    };
  }

  if (d <= 7) {
    return {
      action_type: 'EMERGENCY_SELL',
      discount_pct: 40,
      urgency: 'CRITICAL',
      is_long_shelf_life: true,
      shelf_life_months: shelfLifeMonths,
      owner_decide_discount: false,
      policy_label: 'HSD ≥ 10 tháng (còn <= 7 ngày) — Xả khẩn -40%',
    };
  }
  if (d <= 15) {
    return {
      action_type: 'RETURN_OR_DISCOUNT',
      discount_pct: 30,
      urgency: 'HIGH',
      is_long_shelf_life: true,
      shelf_life_months: shelfLifeMonths,
      owner_decide_discount: false,
      policy_label: 'HSD ≥ 10 tháng (còn <= 15 ngày) — Trả NCC / Giảm 30%',
    };
  }
  if (d <= 30) {
    return {
      action_type: 'PROMOTIONAL_DISCOUNT',
      discount_pct: 15,
      urgency: 'HIGH',
      is_long_shelf_life: true,
      shelf_life_months: shelfLifeMonths,
      owner_decide_discount: false,
      policy_label: 'HSD ≥ 10 tháng (còn <= 30 ngày) — Đề xuất giảm 15%',
    };
  }
  if (d <= 90) {
    return {
      action_type: 'EARLY_DISCOUNT_5',
      discount_pct: 5,
      urgency: 'MEDIUM',
      is_long_shelf_life: true,
      shelf_life_months: shelfLifeMonths,
      owner_decide_discount: false,
      policy_label: 'HSD ≥ 10 tháng (còn ~3 tháng) — AI đề xuất giảm nhẹ 5%',
    };
  }

  return {
    action_type: 'SAFE',
    discount_pct: 0,
    urgency: 'LOW',
    is_long_shelf_life: true,
    shelf_life_months: shelfLifeMonths,
    owner_decide_discount: false,
    policy_label: 'An toàn (> 90 ngày)',
  };
}

/**
 * Chỉ số Rủi ro Hết hạn FEFO
 */
function computeExpiryRiskIndex(lot, dailyVelocity = 0, hasSalesHistory = true, scenario = 'NORMAL') {
  const daysLeft = Number(lot.days_until_expiry);
  const qty = Number(lot.available_lot_stock || lot.current_lot_stock || lot.available_qty || 0);
  const seasonal = getSeasonalProductRole(lot);
  const isRainy = resolveScenarioConfig(scenario).key === 'RAINY_SEASON';

  const D = hasSalesHistory && dailyVelocity > 0 ? dailyVelocity : 0.05;
  const daysNeeded = qty / D;
  const ratio = daysLeft > 0 ? daysNeeded / daysLeft : 99;
  const humidityPenalty = isRainy && seasonal.role === 'HUMIDITY_SENSITIVE' ? 0.15 : 0;

  const baseScore = daysLeft <= 0 ? 1.0 : clamp((ratio - 0.5) / 2.5, 0, 1);
  const rawScore = Math.min(1, baseScore + humidityPenalty);

  let risk_level = 'LOW';
  let risk_color = 'green';
  if (rawScore >= 0.8 || daysLeft <= 0) {
    risk_level = 'CRITICAL';
    risk_color = 'red';
  } else if (rawScore >= 0.5) {
    risk_level = 'HIGH';
    risk_color = 'orange';
  } else if (rawScore >= 0.2) {
    risk_level = 'MEDIUM';
    risk_color = 'yellow';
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
    xai_formula: `DaysNeeded = ${qty} / ${D.toFixed(2)} = ${daysNeeded.toFixed(1)} ngày | DaysLeft = ${daysLeft} ngày${humidityPenalty > 0 ? ' + 0.15 (Nhạy ẩm)' : ''} ➔ Score = ${rawScore.toFixed(3)} (${risk_level})`,
  };
}

/**
 * Trung tâm tính toán Rủi ro Tồn kho, Học tập & Tự ra quyết định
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
      select: { id: true, product_code: true, name: true, unit: true, category: true, min_stock: true },
    });
  }

  const [velocityMap, qualityMap, incomingMap, lastImportMap, zoneCapMap, learnedPrefs, supplierPrices, defaultSupplier] =
    await Promise.all([
      getProductWeightedVelocityMap(prismaInstance),
      getSupplierQualityMap(prismaInstance),
      getIncomingStockMap(prismaInstance),
      getLastImportQtyMap(prismaInstance),
      getZoneShelfCapacityMap(prismaInstance),
      learnWarehousePreferences(prismaInstance),
      prismaInstance.supplierProductPrice.findMany({
        where: { supplier: { is_active: true } },
        include: { supplier: true },
        orderBy: { contract_price: 'asc' },
      }),
      prismaInstance.supplier.findFirst({ where: { is_active: true }, orderBy: { id: 'asc' } }),
    ]);

  const analyzedProducts = stockBalances.map((row) => {
    const productId = Number(row.product_id || row.id);
    const currentStock = Math.max(0, Number(row.current_stock || 0));
    const minStock = Math.max(1, Number(row.min_stock || 10));
    const seasonal = getSeasonalProductRole(row);

    const incomingInfo = incomingMap.get(productId) || { qty: 0, receipts: [] };
    const incomingStock = incomingInfo.qty;
    const lastImportInfo = lastImportMap.get(productId) || { qty: 0, date: null, receipt_code: '' };
    const zoneCap = zoneCapMap.get(row.category || 'Chung');
    const shelfFreeCapacity = zoneCap ? zoneCap.free : null;

    const velStats = velocityMap.get(productId);
    const hasHistory = Boolean(velStats && velStats.wmaVelocity > 0);
    const baseVelocity = hasHistory
      ? velStats.wmaVelocity
      : Number(Math.max(0.5, minStock / 15).toFixed(2));

    let effectiveDemandFactor = 1.0;
    if (scenarioCfg.key === 'RAINY_SEASON') {
      effectiveDemandFactor = seasonal.rainyDemandFactor;
    } else if (scenarioCfg.key === 'WEEKEND_PEAK' || weekendMultiplier > 1.0) {
      const isWeekendHot = row.category === 'Thực phẩm tươi sống' || row.category === 'Đồ uống và bánh kẹo';
      effectiveDemandFactor = isWeekendHot ? Math.max(weekendMultiplier, scenarioCfg.demandMultiplier) : 1.05;
    }

    const dailyDemandAdj = Number((baseVelocity * effectiveDemandFactor).toFixed(2));
    const candidateLinks = supplierPrices.filter((sp) => sp.product_id === productId);
    const provisionalStockout = dailyDemandAdj > 0 ? currentStock / dailyDemandAdj : 999;
    const isUrgentNeed = currentStock === 0 || provisionalStockout <= 2.5;
    const rankedSuppliers = rankSuppliersForProduct(candidateLinks, qualityMap, scenarioCfg, isUrgentNeed, learnedPrefs);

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
    const daysToStockout = dailyDemandAdj > 0 ? Number((currentStock / dailyDemandAdj).toFixed(1)) : 999;

    const isRisk48h = daysToStockout <= 2.0;
    const isBelowROP = currentStock <= dynamicROP;

    let riskLevel = 'SAFE';
    if (currentStock === 0) riskLevel = 'OUT_OF_STOCK';
    else if (isRisk48h) riskLevel = 'CRITICAL';
    else if (isBelowROP) riskLevel = 'WARNING';

    // Tính số lượng nên mua: kết hợp chu kỳ mùa vụ + hệ số đã học + trừ tồn đang về + giới hạn sức chứa kệ
    const targetDaysCover =
      scenarioCfg.key === 'RAINY_SEASON' && seasonal.role === 'HUMIDITY_SENSITIVE'
        ? 5
        : scenarioCfg.key === 'RAINY_SEASON' && seasonal.role === 'DRY_STOCKPILE'
        ? 14
        : 10;

    const rawNeeded = Math.max(
      0,
      dynamicROP - (currentStock + incomingStock) + Math.ceil(dailyDemandAdj * targetDaysCover)
    );
    const biasedQty = Math.round(rawNeeded * (learnedPrefs?.order_qty_bias || 1.0));
    const baseSuggestedQty = shelfFreeCapacity !== null && shelfFreeCapacity > 0
      ? Math.min(biasedQty, Math.max(0, shelfFreeCapacity))
      : biasedQty;

    const autoEval = evaluateAutonomousDecision({
      currentStock,
      incomingStock,
      dynamicROP,
      daysToStockout,
      bestSup,
      seasonal,
      shelfFreeCapacity,
      dailyDemandAdj,
      trendFactor: velStats?.trendFactor || 1.0,
      suggestedQty: baseSuggestedQty,
      isBelowROP,
      scenarioKey: scenarioCfg.key,
      lastImportQty: lastImportInfo.qty,
    });
    const suggestedQty = autoEval.recommended_auto_qty || baseSuggestedQty;

    return {
      product_id: productId,
      product_code: row.product_code,
      product_name: row.product_name || row.name,
      category: row.category || 'Chung',
      unit: row.unit || 'cái',
      current_stock: currentStock,
      incoming_stock: incomingStock,
      incoming_receipts: incomingInfo.receipts,
      last_import_qty: lastImportInfo.qty,
      last_import_receipt: lastImportInfo.receipt_code,
      shelf_free_capacity: shelfFreeCapacity,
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
      suggested_qty: autoEval.decision_mode === 'HOLD_ORDER' ? 0 : suggestedQty,
      days_to_stockout: daysToStockout,
      is_risk_48h: isRisk48h,
      is_below_rop: isBelowROP,
      risk_level: riskLevel,
      decision_mode: autoEval.decision_mode,
      auto_rule: autoEval.auto_rule || null,
      decision_label: autoEval.decision_label,
      quantity_stance: autoEval.quantity_stance,
      quantity_stance_label: autoEval.quantity_stance_label,
      decision_reason: autoEval.decision_reason,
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
          incoming_stock: incomingStock,
          shelf_free_capacity: shelfFreeCapacity,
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
          `Tồn đang về (IN_TRANSIT) = ${incomingStock} | Chỗ trống kệ = ${shelfFreeCapacity ?? 'Không giới hạn'}${lastImportInfo.qty > 0 ? ` | Lần nhập gần nhất = ${lastImportInfo.qty}` : ''}`,
          `NCC #1 (Trọng số đã học): ${bestSup.supplier_name} (${bestSup.total_score}/100 - ${bestSup.reason_tag})`,
          `ROP_động = ⌈(${dailyDemandAdj} × ${bestSup.effective_lead_time}) + ${dynamicSafetyStock}⌉ = ${dynamicROP} ➔ Quyết định: ${autoEval.decision_label}`,
        ],
        output_summary: autoEval.decision_reason,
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
    learned_profile: learnedPrefs,
    top_48h_risk: top48hRisk,
    all_products: analyzedProducts,
  };
}

/**
 * Thực thi Chính sách AI Tự ra quyết định (Autonomous Replenishment Execution)
 * Tự động tạo ImportReceipt (IN_TRANSIT) cho các mặt hàng đạt AUTO_ORDER (chống tạo trùng!)
 */
async function executeAutonomousReplenishments({
  scenario = 'NORMAL',
  triggeredByUserId = null,
  prismaInstance = prisma,
} = {}) {
  const risk = await calculateDynamicInventoryRisk({ scenario, prismaInstance });
  const autoItems = risk.all_products.filter((p) => p.decision_mode === 'AUTO_ORDER' && p.supplier_id && p.suggested_qty > 0);
  const holdItems = risk.all_products.filter((p) => p.decision_mode === 'HOLD_ORDER');

  let creatorId = triggeredByUserId ? Number(triggeredByUserId) : null;
  if (!creatorId) {
    const adminUser = await prismaInstance.user.findFirst({ where: { role: 'admin', is_active: true }, orderBy: { id: 'asc' } });
    creatorId = adminUser?.id || 1;
  }

  const bySup = new Map();
  for (const item of autoItems) {
    if (!bySup.has(item.supplier_id)) {
      bySup.set(item.supplier_id, { supplier_id: item.supplier_id, supplier_name: item.supplier_name, items: [] });
    }
    bySup.get(item.supplier_id).items.push(item);
  }

  const cutoff12h = new Date(Date.now() - 12 * 60 * 60 * 1000);
  const executedReceipts = [];

  for (const group of bySup.values()) {
    const recentAuto = await prismaInstance.importReceipt.findFirst({
      where: {
        supplier_id: group.supplier_id,
        status: { not: 'CANCELLED' },
        created_at: { gte: cutoff12h },
        note: { contains: '[AI-AUTO]' },
      },
    });
    if (recentAuto) continue;

    const today = new Date();
    const prefix = `PN${String(today.getFullYear()).slice(-2)}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const last = await prismaInstance.importReceipt.findFirst({
      where: { receipt_code: { startsWith: prefix } },
      orderBy: { receipt_code: 'desc' },
    });
    const seq = last ? parseInt(last.receipt_code.slice(-4), 10) + 1 : 1;
    const receiptCode = `${prefix}${String(Number.isNaN(seq) ? 1 : seq).padStart(4, '0')}`;

    const totalAmount = group.items.reduce((s, it) => s + Number(it.suggested_qty) * Number(it.contract_price || 0), 0);
    const maxLead = Math.max(1, Math.ceil(Math.max(...group.items.map((it) => Number(it.effective_lead_time || 1)))));

    const created = await prismaInstance.importReceipt.create({
      data: {
        receipt_code: receiptCode,
        import_date: today,
        supplier_id: group.supplier_id,
        status: 'IN_TRANSIT',
        shipping_started_at: today,
        estimated_delivery_days: maxLead,
        total_amount: totalAmount,
        note: `[AI-AUTO] Hệ thống AI tự động đặt hàng bổ sung khẩn cấp (${risk.context.scenario.label})`,
        created_by: creatorId,
        details: {
          create: group.items.map((it) => ({
            product_id: it.product_id,
            quantity: it.suggested_qty,
            expected_quantity: it.suggested_qty,
            unit_price: Number(it.contract_price || 0),
          })),
        },
      },
      include: { supplier: { select: { name: true } }, details: { include: { product: { select: { name: true, product_code: true } } } } },
    });

    await prismaInstance.aiFeedbackLog.create({
      data: {
        feature_type: 'AUTONOMOUS_ORDER',
        product_id: group.items[0].product_id,
        supplier_id: group.supplier_id,
        scenario: risk.context.scenario.key,
        user_action: 'AUTO_EXECUTED',
        recommended_value: String(group.items[0].suggested_qty),
        final_value: String(group.items[0].suggested_qty),
        note: `AI tự tạo phiếu ${receiptCode} (${group.items.length} SP) do nguy cấp & độ tin cậy >= 82/100`,
        user_id: creatorId,
      },
    }).catch(() => {});

    executedReceipts.push({
      id: created.id,
      receipt_code: created.receipt_code,
      supplier_name: created.supplier?.name || group.supplier_name,
      total_amount: Number(created.total_amount),
      items_count: created.details.length,
      items: created.details.map((d) => `${d.product?.product_code}: +${d.expected_quantity}`),
    });
  }

  return {
    scenario: risk.context.scenario,
    learned_profile: risk.learned_profile,
    executed_count: executedReceipts.length,
    executed_receipts: executedReceipts,
    auto_candidates_count: autoItems.length,
    hold_decisions: holdItems.map((h) => ({
      product_id: h.product_id,
      product_code: h.product_code,
      product_name: h.product_name,
      incoming_stock: h.incoming_stock,
      decision_reason: h.decision_reason,
    })),
  };
}

/**
 * Dự báo chu kỳ cạn kho 14 ngày
 */
async function generateRunoutForecast({
  productId = null,
  days = 14,
  scenario = 'NORMAL',
  weather = null,
  customWeekendFactor = null,
  prismaInstance = prisma,
} = {}) {
  const riskAnalysis = await calculateDynamicInventoryRisk({ scenario, weather, customWeekendFactor, prismaInstance });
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
    const dow = d.getDay();
    timeline.push({
      day_index: i,
      date_str: `${d.getDate()}/${d.getMonth() + 1} (${['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][dow]})`,
      is_weekend: dow === 0 || dow === 6 || dow === 5,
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
        min_stock: prod.min_stock,
        safety_stock: prod.dynamic_safety_stock,
      });
      const stepFactor = point.is_weekend && riskAnalysis.context.scenario.key === 'WEEKEND_PEAK' ? 1.15 : 1.0;
      runningStock = Math.max(0, runningStock - prod.daily_demand_adj * stepFactor);
    }

    return {
      product_id: prod.product_id,
      product_code: prod.product_code,
      product_name: prod.product_name,
      unit: prod.unit,
      current_stock: prod.current_stock,
      incoming_stock: prod.incoming_stock,
      dynamic_rop: prod.dynamic_rop,
      days_to_stockout: prod.days_to_stockout,
      daily_demand_adj: prod.daily_demand_adj,
      seasonal_badge: prod.seasonal_badge,
      decision_mode: prod.decision_mode,
      decision_label: prod.decision_label,
      xai_trace: prod.xai_trace,
      trajectory: dataPoints,
    };
  });

  return {
    context: riskAnalysis.context,
    learned_profile: riskAnalysis.learned_profile,
    horizon_days: forecastDays,
    products: trajectories,
  };
}

/**
 * Holt's Double Exponential Smoothing với Grid Search (alpha, beta) trên chuỗi ngày huấn luyện
 */
function holtDoubleExpForecast(dailySeries = [], alphas = [0.2, 0.4, 0.6], betas = [0.1, 0.2, 0.3]) {
  if (!Array.isArray(dailySeries) || dailySeries.length < 2) {
    const val = dailySeries?.[0] || 0;
    return { forecast: Number(val.toFixed(2)), alpha: 0.4, beta: 0.1, train_sse: 0 };
  }

  let best = { forecast: dailySeries[dailySeries.length - 1], alpha: 0.4, beta: 0.1, train_sse: Infinity };

  for (const alpha of alphas) {
    for (const beta of betas) {
      let level = dailySeries[0];
      let trend = dailySeries[1] - dailySeries[0];
      let sse = 0;

      for (let t = 1; t < dailySeries.length; t++) {
        const y = dailySeries[t];
        const yHat = Math.max(0, level + trend);
        sse += Math.pow(y - yHat, 2);
        const nextLevel = alpha * y + (1 - alpha) * (level + trend);
        const nextTrend = beta * (nextLevel - level) + (1 - beta) * trend;
        level = nextLevel;
        trend = nextTrend;
      }

      const nextDay = clamp(level + trend, 0, Math.max(10, Math.max(...dailySeries) * 2));
      if (sse < best.train_sse) {
        best = {
          forecast: Number(nextDay.toFixed(2)),
          alpha,
          beta,
          train_sse: Number(sse.toFixed(2)),
        };
      }
    }
  }

  return best;
}

/**
 * Đánh giá Backtesting & Đối chứng 4 mô hình (SMA23, WMA Hold-out, WMA+Trend, Holt alpha/beta)
 * Train 23 ngày -> Test 7 ngày (MAE, RMSE, WAPE, MAPE)
 */
async function evaluateForecastModel(prismaInstance = prisma) {
  const now = new Date();
  const d30 = new Date(now);
  d30.setDate(d30.getDate() - 30);
  const d7 = new Date(now);
  d7.setDate(d7.getDate() - 7);

  const exportDetails = await prismaInstance.exportDetail.findMany({
    where: {
      export_receipt: {
        status: 'COMPLETED',
        reason: 'SELL',
        export_date: { gte: d30 },
      },
    },
    select: {
      product_id: true,
      quantity: true,
      product: { select: { product_code: true, name: true, unit: true } },
      export_receipt: { select: { export_date: true } },
    },
  });

  const productMap = new Map();
  for (const row of exportDetails) {
    const pId = row.product_id;
    const expDate = new Date(row.export_receipt.export_date);
    if (!productMap.has(pId)) {
      productMap.set(pId, {
        product_id: pId,
        product_code: row.product?.product_code || `SP-${pId}`,
        product_name: row.product?.name || 'Sản phẩm',
        trainQtyRecent: 0,
        trainQtyOlder: 0,
        trainQty7: 0,
        testQty7: 0,
        trainDailySeries: new Array(23).fill(0),
      });
    }
    const entry = productMap.get(pId);
    const qty = Number(row.quantity || 0);
    if (expDate >= d7) {
      entry.testQty7 += qty;
    } else {
      const daysBeforeTest = Math.floor((d7 - expDate) / 86400000);
      if (daysBeforeTest <= 7) entry.trainQty7 += qty;
      if (daysBeforeTest <= 10) entry.trainQtyRecent += qty;
      else entry.trainQtyOlder += qty;
      const bucketIdx = clamp(22 - daysBeforeTest, 0, 22);
      entry.trainDailySeries[bucketIdx] += qty;
    }
  }

  const samples = [];
  const benchAgg = {
    sma: { absSum: 0, sqSum: 0 },
    wma: { absSum: 0, sqSum: 0 },
    wmaTrend: { absSum: 0, sqSum: 0 },
    holt: { absSum: 0, sqSum: 0 },
    actualSum: 0,
  };

  for (const p of productMap.values()) {
    const trainTotal = p.trainQtyRecent + p.trainQtyOlder;
    if (trainTotal === 0 || p.testQty7 === 0) continue;

    const avgTrainRecent = p.trainQtyRecent / 10;
    const avgTrainOlder = p.trainQtyOlder / 13;
    const predictedDaily = Number((0.65 * avgTrainRecent + 0.35 * avgTrainOlder).toFixed(2));
    const smaDaily = Number((trainTotal / 23).toFixed(2));
    const tf = avgTrainRecent > 0.05 ? clamp((p.trainQty7 / 7) / avgTrainRecent, 0.75, 1.35) : 1.0;
    const wmaTrendDaily = Number((predictedDaily * tf).toFixed(2));
    const holtRes = holtDoubleExpForecast(p.trainDailySeries);

    const actualDaily = Number((p.testQty7 / 7).toFixed(2));
    const absErr = Math.abs(actualDaily - predictedDaily);
    const sqErr = Math.pow(actualDaily - predictedDaily, 2);
    const ape = actualDaily > 0 ? Math.min(100, (absErr / actualDaily) * 100) : 0;

    benchAgg.actualSum += actualDaily;
    benchAgg.sma.absSum += Math.abs(actualDaily - smaDaily);
    benchAgg.sma.sqSum += Math.pow(actualDaily - smaDaily, 2);
    benchAgg.wma.absSum += absErr;
    benchAgg.wma.sqSum += sqErr;
    benchAgg.wmaTrend.absSum += Math.abs(actualDaily - wmaTrendDaily);
    benchAgg.wmaTrend.sqSum += Math.pow(actualDaily - wmaTrendDaily, 2);
    benchAgg.holt.absSum += Math.abs(actualDaily - holtRes.forecast);
    benchAgg.holt.sqSum += Math.pow(actualDaily - holtRes.forecast, 2);

    samples.push({
      product_id: p.product_id,
      product_code: p.product_code,
      product_name: p.product_name,
      predicted_daily: predictedDaily,
      wma_trend_daily: wmaTrendDaily,
      holt_daily: holtRes.forecast,
      actual_daily: actualDaily,
      abs_error: Number(absErr.toFixed(2)),
      sq_error: sqErr,
      ape_pct: Number(ape.toFixed(1)),
    });
  }

  if (samples.length === 0) {
    return {
      evaluated_at: now.toISOString(),
      method: 'Hold-out Time Split (Train: 23d | Test: 7d)',
      sample_count: 0,
      mae: 0,
      rmse: 0,
      wape_pct: 0,
      mape_pct: 0,
      accuracy_pct: 0,
      status: 'INSUFFICIENT_DATA',
      benchmark_comparison: [],
      samples: [],
    };
  }

  const n = samples.length;
  const mae = samples.reduce((s, x) => s + x.abs_error, 0) / n;
  const rmse = Math.sqrt(samples.reduce((s, x) => s + x.sq_error, 0) / n);
  const mape = samples.reduce((s, x) => s + x.ape_pct, 0) / n;
  const wape = benchAgg.actualSum > 0 ? (benchAgg.wma.absSum / benchAgg.actualSum) * 100 : 0;
  const accuracy = Math.max(0, 100 - mape);
  samples.sort((a, b) => b.actual_daily - a.actual_daily);

  const summarize = (key, label) => {
    const mMae = benchAgg[key].absSum / n;
    const mRmse = Math.sqrt(benchAgg[key].sqSum / n);
    const mWape = benchAgg.actualSum > 0 ? (benchAgg[key].absSum / benchAgg.actualSum) * 100 : 0;
    return {
      model: label,
      mae: Number(mMae.toFixed(2)),
      rmse: Number(mRmse.toFixed(2)),
      wape_pct: Number(mWape.toFixed(1)),
    };
  };

  return {
    evaluated_at: now.toISOString(),
    method: 'Hold-out Time Split (Train: 23 ngày trước | Test: 7 ngày gần nhất)',
    sample_count: n,
    mae: Number(mae.toFixed(2)),
    rmse: Number(rmse.toFixed(2)),
    wape_pct: Number(wape.toFixed(1)),
    mape_pct: Number(mape.toFixed(1)),
    accuracy_pct: Number(accuracy.toFixed(1)),
    status: wape <= 40 || accuracy >= 75 ? 'HEALTHY' : 'NEEDS_RECALIBRATION',
    benchmark_comparison: [
      summarize('sma', 'SMA 23 ngày (Baseline)'),
      summarize('wma', 'WMA (0.65 / 0.35)'),
      summarize('wmaTrend', 'WMA + TrendFactor'),
      summarize('holt', 'Holt Double Exp (Grid alpha, beta)'),
    ],
    samples: samples.slice(0, 8),
  };
}

/**
 * Feedback Loop (Ghi nhận & Thống kê tỷ lệ chấp nhận + lịch sử tự động)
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
        auto_executed_count: 0,
        acceptance_rate_pct: 0,
        recent_logs: [],
      };
    }

    const accepted = logs.filter((l) => l.user_action === 'ACCEPTED').length;
    const modified = logs.filter((l) => l.user_action === 'MODIFIED').length;
    const rejected = logs.filter((l) => l.user_action === 'REJECTED').length;
    const autoExecuted = logs.filter((l) => l.user_action === 'AUTO_EXECUTED').length;
    const humanTotal = accepted + modified + rejected;
    const acceptanceRate = humanTotal > 0
      ? Number((((accepted + modified * 0.5) / humanTotal) * 100).toFixed(1))
      : 100.0;

    return {
      total_interactions: total,
      accepted_count: accepted,
      modified_count: modified,
      rejected_count: rejected,
      auto_executed_count: autoExecuted,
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
      auto_executed_count: 0,
      acceptance_rate_pct: 0,
      recent_logs: [],
    };
  }
}

module.exports = {
  SCENARIO_FACTORS,
  WEATHER_FACTORS,
  BASE_WEIGHTS,
  resolveScenarioConfig,
  getSeasonalProductRole,
  computePreferencesFromLogs,
  learnWarehousePreferences,
  getIncomingStockMap,
  getLastImportQtyMap,
  getZoneShelfCapacityMap,
  getProductWeightedVelocityMap,
  getSupplierQualityMap,
  rankSuppliersForProduct,
  evaluateAutonomousDecision,
  computeExpiryRiskIndex,
  computeExpiryDiscountRule,
  holtDoubleExpForecast,
  calculateDynamicInventoryRisk,
  executeAutonomousReplenishments,
  generateRunoutForecast,
  evaluateForecastModel,
  recordAiFeedback,
  getAiFeedbackStats,
};
