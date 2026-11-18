/**
 * Service tính toán Mô hình Ngoại cảnh, Điểm đặt hàng lại động (ROP_dynamic)
 * và Dự báo cạn kho (Runout / Days to Stockout)
 */

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

// Các hệ số thời tiết chuẩn hóa
const WEATHER_FACTORS = {
  NORMAL: { key: 'NORMAL', label: 'Thời tiết bình thường', multiplier: 1.0 },
  RAIN: { key: 'RAIN', label: 'Mưa rào / Ngập cục bộ', multiplier: 1.25 },
  STORM: { key: 'STORM', label: 'Bão lớn / Lũ lụt diện rộng', multiplier: 1.6 },
};

/**
 * Tính hệ số khoảng cách từ Supplier đến kho
 * Base: 0-50km = 1.0; mỗi 100km tiếp theo rủi ro trễ tăng ~5%
 */
function getDistanceMultiplier(distanceKm) {
  const dist = Number(distanceKm || 20);
  if (dist <= 50) return 1.0;
  return Number((1.0 + (dist - 50) * 0.0005).toFixed(3)); // vd 500km -> 1 + 450*0.0005 = 1.225
}

/**
 * Lấy hệ số tiêu thụ theo ngày trong tuần (Weekend Surge)
 * Cuối tuần (T6, T7, CN) tốc độ bán tăng 30% - 40%
 */
function getWeekendMultiplier(date = new Date()) {
  const day = date.getDay(); // 0: CN, 5: T6, 6: T7
  if (day === 0 || day === 6) return 1.35; // Thứ 7, CN tăng 35%
  if (day === 5) return 1.20; // Thứ 6 tăng 20%
  return 1.0; // Ngày trong tuần
}

/**
 * Lấy lịch sử xuất kho 30 ngày gần nhất để tính tốc độ bán trung bình/ngày (D_base)
 */
async function getProductVelocityMap(prismaInstance = prisma) {
  const thirtyDaysAgo = new Date();
  thirtyDaysAgo.setDate(thirtyDaysAgo.getDate() - 30);

  const exportDetails = await prismaInstance.exportDetail.findMany({
    where: {
      export_receipt: {
        status: 'COMPLETED',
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

  const productStats = new Map();
  for (const detail of exportDetails) {
    const pId = detail.product_id;
    if (!productStats.has(pId)) {
      productStats.set(pId, { totalQty: 0, count: 0 });
    }
    const stat = productStats.get(pId);
    stat.totalQty += detail.quantity;
    stat.count += 1;
  }

  return productStats;
}

/**
 * Tính toán Điểm đặt hàng lại động (ROP_dynamic) và Days To Stockout (DTS) cho toàn bộ sản phẩm
 */
async function calculateDynamicInventoryRisk({ weather = 'NORMAL', customWeekendFactor = null, prismaInstance = prisma } = {}) {
  const weatherConfig = WEATHER_FACTORS[weather.toUpperCase()] || WEATHER_FACTORS.NORMAL;
  const weatherMultiplier = weatherConfig.multiplier;
  
  const now = new Date();
  const weekendMultiplier = customWeekendFactor !== null ? Number(customWeekendFactor) : getWeekendMultiplier(now);

  // 1. Lấy tồn kho hiện tại qua view hoặc query fallback
  let stockBalances = [];
  try {
    stockBalances = await prismaInstance.$queryRaw`
      SELECT * FROM "v_stock_balance" ORDER BY "product_code" ASC
    `;
  } catch (err) {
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

  // 2. Lấy tốc độ tiêu thụ 30 ngày
  const velocityMap = await getProductVelocityMap(prismaInstance);

  // 3. Lấy thông tin nhà cung cấp & Lead time của sản phẩm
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

    // Tính D_base (nhu cầu tiêu thụ cơ bản/ngày)
    const exportStat = velocityMap.get(productId);
    let baseVelocity = 0;
    if (exportStat && exportStat.totalQty > 0) {
      baseVelocity = Number((exportStat.totalQty / 30).toFixed(1));
    } else {
      baseVelocity = Number(Math.max(1, (minStock / 15)).toFixed(1));
    }

    // Nhu cầu điều chỉnh theo cuối tuần/mùa vụ: D_adj = D_base * K_weekend
    const isWeekendSensitive = row.category === 'Thực phẩm tươi sống' || 
                               row.category === 'Đồ uống và bánh kẹo' || 
                               row.category === 'Nhu yếu phẩm';
    const effectiveWeekendFactor = isWeekendSensitive ? weekendMultiplier : (1 + (weekendMultiplier - 1) * 0.5);
    const dailyDemandAdj = Number((baseVelocity * effectiveWeekendFactor).toFixed(2));

    // Nhà cung cấp & Lead Time
    const supplierPrice = supplierPrices.find((sp) => sp.product_id === productId);
    const supplier = supplierPrice?.supplier || defaultSupplier;
    const baseLeadTime = supplierPrice?.lead_time_days || 3;
    const distanceKm = supplier?.distance_km ? Number(supplier.distance_km) : 35;
    
    // Hệ số khoảng cách: f(Distance)
    const distanceMultiplier = getDistanceMultiplier(distanceKm);

    // Lead time điều chỉnh ngoại cảnh: LeadTime_adj = LeadTime_base * K_weather * f(Distance)
    const effectiveLeadTime = Number((baseLeadTime * weatherMultiplier * distanceMultiplier).toFixed(2));

    // Safety Stock động: SS_dynamic = min_stock * 0.4 * K_weather * f(Distance)
    const dynamicSafetyStock = Math.ceil(minStock * 0.4 * weatherMultiplier * Math.sqrt(distanceMultiplier));

    // ROP Dynamic: ROP_dynamic = (D_adj * LeadTime_adj) + SS_dynamic
    const dynamicROP = Math.ceil((dailyDemandAdj * effectiveLeadTime) + dynamicSafetyStock);

    // Days To Stockout (DTS): Số ngày dự kiến cạn kho
    const daysToStockout = dailyDemandAdj > 0 
      ? Number((currentStock / dailyDemandAdj).toFixed(1)) 
      : 999;

    // Đánh giá nguy cơ
    const isRisk48h = daysToStockout <= 2.0;
    const isBelowROP = currentStock <= dynamicROP;

    let riskLevel = 'SAFE'; // SAFE, WARNING, CRITICAL, OUT_OF_STOCK
    if (currentStock === 0) {
      riskLevel = 'OUT_OF_STOCK';
    } else if (isRisk48h) {
      riskLevel = 'CRITICAL';
    } else if (isBelowROP) {
      riskLevel = 'WARNING';
    }

    return {
      product_id: productId,
      product_code: row.product_code,
      product_name: row.product_name || row.name,
      category: row.category || 'Chung',
      unit: row.unit || 'cái',
      current_stock: currentStock,
      min_stock: minStock,
      base_velocity: baseVelocity,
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
      days_to_stockout: daysToStockout,
      is_risk_48h: isRisk48h,
      is_below_rop: isBelowROP,
      risk_level: riskLevel,
      factors: {
        weather_factor: weatherMultiplier,
        weather_label: weatherConfig.label,
        weekend_factor: Number(effectiveWeekendFactor.toFixed(2)),
        distance_factor: distanceMultiplier,
      },
    };
  });

  // Lọc danh sách Top mặt hàng nguy cơ đứt gãy trong 48h tới
  const top48hRisk = analyzedProducts
    .filter((p) => p.days_to_stockout <= 2.0 || p.risk_level === 'CRITICAL' || p.risk_level === 'OUT_OF_STOCK')
    .sort((a, b) => a.days_to_stockout - b.days_to_stockout);

  return {
    context: {
      weather: weatherConfig,
      weekend_multiplier: weekendMultiplier,
      generated_at: new Date().toISOString(),
    },
    top_48h_risk: top48hRisk,
    all_products: analyzedProducts,
  };
}

/**
 * Tạo dữ liệu đường dự báo chu kỳ cạn kho (Runout Trajectory) cho 1 sản phẩm hoặc Top sản phẩm
 */
async function generateRunoutForecast({ productId = null, days = 14, weather = 'NORMAL', prismaInstance = prisma } = {}) {
  const riskAnalysis = await calculateDynamicInventoryRisk({ weather, prismaInstance });
  let productsToForecast = riskAnalysis.all_products;

  if (productId) {
    productsToForecast = productsToForecast.filter((p) => p.product_id === Number(productId));
  } else {
    productsToForecast = productsToForecast
      .filter((p) => p.daily_demand_adj > 0)
      .sort((a, b) => a.days_to_stockout - b.days_to_stockout)
      .slice(0, 5);
  }

  const now = new Date();
  const forecastDays = Math.max(7, Math.min(30, Number(days) || 14));

  // Tạo chuỗi ngày
  const timeline = [];
  for (let i = 0; i <= forecastDays; i++) {
    const d = new Date(now);
    d.setDate(d.getDate() + i);
    const dayName = ['CN', 'T2', 'T3', 'T4', 'T5', 'T6', 'T7'][d.getDay()];
    const dateStr = `${d.getDate()}/${d.getMonth() + 1} (${dayName})`;
    timeline.push({
      day_index: i,
      date_str: dateStr,
      is_weekend: d.getDay() === 0 || d.getDay() === 6,
    });
  }

  // Tạo trajectory cho từng sản phẩm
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

      // Tiêu thụ cho ngày tiếp theo (cuối tuần x hệ số)
      const dailyDrop = point.is_weekend 
        ? prod.daily_demand_adj * 1.15 
        : prod.daily_demand_adj;
      runningStock = Math.max(0, runningStock - dailyDrop);
    }

    return {
      product_id: prod.product_id,
      product_code: prod.product_code,
      product_name: prod.product_name,
      unit: prod.unit,
      current_stock: prod.current_stock,
      days_to_stockout: prod.days_to_stockout,
      dynamic_rop: prod.dynamic_rop,
      dynamic_safety_stock: prod.dynamic_safety_stock,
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

module.exports = {
  WEATHER_FACTORS,
  calculateDynamicInventoryRisk,
  generateRunoutForecast,
};

