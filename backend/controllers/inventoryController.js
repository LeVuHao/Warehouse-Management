const { PrismaClient } = require('@prisma/client');
const { sendLowStockAlert } = require('../services/email.service');
const { getReplenishmentSuggestions, getExpiryLiquidationAdvice } = require('../services/gemini.service');
const {
  SCENARIO_FACTORS,
  WEATHER_FACTORS,
  resolveScenarioConfig,
  getSeasonalProductRole,
  getProductWeightedVelocityMap,
  getSupplierQualityMap,
  getIncomingStockMap,
  getLastImportQtyMap,
  getZoneShelfCapacityMap,
  learnWarehousePreferences,
  rankSuppliersForProduct,
  evaluateAutonomousDecision,
  computeExpiryRiskIndex,
  computeExpiryDiscountRule,
  calculateDynamicInventoryRisk,
  executeAutonomousReplenishments,
  generateRunoutForecast,
  evaluateForecastModel,
  recordAiFeedback,
  getAiFeedbackStats,
} = require('../services/inventoryForecastService');

const prisma = new PrismaClient();
const responseCache = require('../utils/responseCache');

const toNumber = (value) => (value === null || value === undefined ? value : Number(value));
const toIsoDate = (value) => {
  if (!value) return value;
  if (value instanceof Date) return value.toISOString().split('T')[0];
  return value;
};

const serializeRow = (row) => {
  const result = {};
  for (const [key, value] of Object.entries(row)) {
    if (value instanceof Date) result[key] = toIsoDate(value);
    else if (typeof value === 'bigint') result[key] = Number(value);
    else if (value && typeof value === 'object' && typeof value.toNumber === 'function') result[key] = value.toNumber();
    else result[key] = value;
  }
  return result;
};

const formatDateCode = () => {
  const today = new Date();
  return [
    String(today.getFullYear()).slice(-2),
    String(today.getMonth() + 1).padStart(2, '0'),
    String(today.getDate()).padStart(2, '0'),
  ].join('');
};

const getNextReceiptCode = async ({ model, prefix, digits }) => {
  const fullPrefix = `${prefix}${formatDateCode()}`;
  const last = await prisma[model].findFirst({
    where: { receipt_code: { startsWith: fullPrefix } },
    orderBy: { receipt_code: 'desc' },
  });

  const lastSequence = last ? Number.parseInt(last.receipt_code.slice(-digits), 10) : 0;
  return `${fullPrefix}${String((Number.isNaN(lastSequence) ? 0 : lastSequence) + 1).padStart(digits, '0')}`;
};

// GET /api/inventory/next-import-code
exports.getNextImportCode = async (req, res) => {
  try {
    const receiptCode = await getNextReceiptCode({ model: 'importReceipt', prefix: 'PN', digits: 4 });
    return res.json({ success: true, receipt_code: receiptCode });
  } catch (error) {
    console.error('Error generating next import code:', error);
    return res.status(500).json({ success: false, error: 'Không thể tạo mã phiếu nhập kế tiếp.' });
  }
};

// GET /api/inventory/next-export-code
exports.getNextExportCode = async (req, res) => {
  try {
    const receiptCode = await getNextReceiptCode({ model: 'exportReceipt', prefix: 'PX', digits: 3 });
    return res.json({ success: true, receipt_code: receiptCode });
  } catch (error) {
    console.error('Error generating next export code:', error);
    return res.status(500).json({ success: false, error: 'Không thể tạo mã phiếu xuất kế tiếp.' });
  }
};

// GET /api/inventory
exports.getInventory = async (req, res) => {
  try {
    const { category, low_stock_only, scenario } = req.query;
    const activeScenario = scenario || req.headers['x-scenario'] || 'NORMAL';
    const cacheKey = `inv:${category || 'ALL'}:${low_stock_only || 'false'}:${activeScenario}`;

    const payload = await responseCache.getOrSet(cacheKey, 20000, async () => {
      const [rows, riskResult] = await Promise.all([
        prisma.$queryRaw`
          SELECT *
          FROM "v_stock_balance"
          WHERE (${category || null}::text IS NULL OR "category" = ${category || null})
            AND (${low_stock_only === 'true'}::boolean = false OR "current_stock" < "min_stock")
          ORDER BY "product_code" ASC
        `,
        calculateDynamicInventoryRisk({ scenario: activeScenario }).catch(() => null),
      ]);

      const riskMap = new Map(
        (riskResult?.all_products || []).map((p) => [p.product_id, p])
      );

      const inventory = rows.map((row) => {
        const base = serializeRow(row);
        const ai = riskMap.get(Number(base.product_id));
        return {
          ...base,
          dynamic_rop: ai?.dynamic_rop ?? base.min_stock,
          days_to_stockout: ai?.days_to_stockout ?? 999,
          risk_level: ai?.risk_level ?? (base.current_stock < base.min_stock ? 'WARNING' : 'SAFE'),
          seasonal_badge: ai?.seasonal_badge ?? 'Ổn định',
          daily_demand_adj: ai?.daily_demand_adj ?? 0,
        };
      });
      return { total: inventory.length, inventory };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching inventory:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải tồn kho hiện tại.' });
  }
};

// GET /api/inventory/lots/:productId
exports.getProductLots = async (req, res) => {
  try {
    const productId = parseInt(req.params.productId, 10);
    if (!productId) return res.status(400).json({ error: 'productId không hợp lệ.' });

    const lots = await prisma.$queryRaw`
      SELECT "lot_id"::int,
             COALESCE("batch_code", 'LOT-' || regexp_replace("receipt_code", '^PN', '') || '-' || "lot_id"::text) AS "batch_code",
             "expiry_date", "import_date", "supplier_id"::int,
             "import_qty"::int, "exported_qty"::int, "current_lot_stock"::int,
             "available_lot_stock"::int, "unit_price"::float, "receipt_code"
      FROM "v_lot_stock"
      WHERE "product_id" = ${productId}
      ORDER BY "expiry_date" ASC NULLS LAST, "import_date" ASC
    `;

    return res.json({
      product_id: productId,
      lots: lots.map(serializeRow),
      total: lots.length,
    });
  } catch (error) {
    console.error('Error fetching product lots:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải danh sách lô hàng.' });
  }
};

// GET /api/inventory/returnable-products?supplier_id=1
exports.getReturnableProducts = async (req, res) => {
  try {
    const supplierId = parseInt(req.query.supplier_id, 10);
    if (!supplierId) return res.status(400).json({ error: 'supplier_id là bắt buộc.' });

    const rows = await prisma.$queryRaw`
      SELECT
          p.id,
          p.product_code,
          p.name,
          p.unit,
          p.category,
          p.description,
          p.min_stock,
          p.min_days_to_sell,
          p.expiry_warning_days,
          p.unit_price::float,
          p.location_id,
          COALESCE(SUM(vls.available_lot_stock), 0)::int AS current_stock
      FROM "v_lot_stock" vls
      JOIN "products" p ON p.id = vls.product_id
      WHERE vls.supplier_id = ${supplierId}
        AND vls.available_lot_stock > 0
        AND p.is_active = TRUE
      GROUP BY p.id, p.product_code, p.name, p.unit, p.category,
               p.description, p.min_stock, p.min_days_to_sell,
               p.expiry_warning_days, p.unit_price, p.location_id
      ORDER BY p.product_code
    `;

    return res.json({
      supplier_id: supplierId,
      products: rows.map(serializeRow),
      total: rows.length,
    });
  } catch (error) {
    console.error('Error fetching returnable products:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải sản phẩm có thể trả NCC.' });
  }
};

// GET /api/inventory/dashboard
exports.getDashboard = async (req, res) => {
  try {
    const payload = await responseCache.getOrSet('dashboard-metrics', 20000, async () => {
      const now = new Date();
      const monthStart = new Date(now.getFullYear(), now.getMonth(), 1);

      const [summary, stockValue, monthlyImports, monthlyExports] = await Promise.all([
        prisma.$queryRaw`
          SELECT
            COUNT(DISTINCT "product_id")::int          AS "total_product_types",
            COALESCE(SUM("total_imported"), 0)::int    AS "total_imported_qty",
            COALESCE(SUM("total_exported"), 0)::int    AS "total_exported_qty",
            COALESCE(SUM("current_stock"), 0)::int     AS "total_current_stock"
          FROM "v_stock_balance"
        `,
        prisma.$queryRaw`
          SELECT COALESCE(SUM("current_lot_stock" * "unit_price"), 0)::float AS "total_stock_value"
          FROM "v_lot_stock"
          WHERE "current_lot_stock" > 0
        `,
        prisma.$queryRaw`
          SELECT COUNT(DISTINCT ir.id)::int AS "count", COALESCE(SUM(id.quantity), 0)::int AS "qty"
          FROM import_receipts ir
          JOIN import_details id ON id.receipt_id = ir.id
          WHERE ir.import_date >= ${monthStart}
            AND ir.status = 'COMPLETED'
        `,
        prisma.$queryRaw`
          SELECT COUNT(DISTINCT receipt_id)::int AS "count", COALESCE(SUM(quantity), 0)::int AS "qty"
          FROM export_details ed
          JOIN export_receipts er ON er.id = ed.receipt_id
          WHERE er.export_date >= ${monthStart}
            AND er.status = 'COMPLETED'
        `,
      ]);

      return {
        overview: {
          total_product_types: summary[0]?.total_product_types || 0,
          total_imported_qty: summary[0]?.total_imported_qty || 0,
          total_exported_qty: summary[0]?.total_exported_qty || 0,
          total_current_stock: summary[0]?.total_current_stock || 0,
          total_stock_value: stockValue[0]?.total_stock_value || 0,
        },
        this_month: {
          import_receipts_count: monthlyImports[0]?.count || 0,
          import_qty: monthlyImports[0]?.qty || 0,
          export_receipts_count: monthlyExports[0]?.count || 0,
          export_qty: monthlyExports[0]?.qty || 0,
        },
        generated_at: now.toISOString(),
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching inventory dashboard metrics:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải số liệu tổng quan.' });
  }
};

// GET /api/inventory/alerts
exports.getAlerts = async (req, res) => {
  try {
    const lowStock = await prisma.$queryRaw`
      SELECT "product_id"::int, "product_code", "product_name", "unit",
             "current_stock"::int, "min_stock"::int,
             ("min_stock" - "current_stock")::int AS "shortage"
      FROM "v_stock_balance"
      WHERE "current_stock" < "min_stock"
      ORDER BY "shortage" DESC
    `;

    const expiringSoonRaw = await prisma.$queryRaw`
      SELECT vls.lot_id::int, vls.product_id::int, vls.product_code, vls.product_name,
             COALESCE(vls.batch_code, 'LOT-' || regexp_replace(vls.receipt_code, '^PN', '') || '-' || vls.lot_id::text) AS batch_code,
             vls.expiry_date, id_raw.mfg_date,
             GREATEST(0, (vls.expiry_date - COALESCE(id_raw.mfg_date, vls.import_date)))::int AS total_shelf_life_days,
             vls.current_lot_stock::int,
             vls.available_lot_stock::int, vls.unit, vls.supplier_id::int,
             s.name AS supplier_name,
             vls.unit_price::float,
             (vls.expiry_date - CURRENT_DATE)::int AS days_until_expiry,
             p.min_days_to_sell::int, p.expiry_warning_days::int
      FROM v_lot_stock vls
      JOIN import_details id_raw ON id_raw.id = vls.lot_id
      JOIN products p ON p.id = vls.product_id
      LEFT JOIN suppliers s ON s.id = vls.supplier_id
      WHERE vls.expiry_date IS NOT NULL
        AND (vls.expiry_date - CURRENT_DATE) <= p.expiry_warning_days
        AND vls.expiry_date >= CURRENT_DATE
        AND vls.available_lot_stock > 0
      ORDER BY vls.expiry_date ASC
    `;

    const rawScenario = req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const scenarioCfg = resolveScenarioConfig(rawScenario);
    const velocityMap = await getProductWeightedVelocityMap(prisma);

    const expiringSoon = expiringSoonRaw.map(lot => {
      const pId = Number(lot.product_id);
      const velStats = velocityMap.get(pId);
      const hasSalesHistory = Boolean(velStats && velStats.wmaVelocity > 0);
      const riskData = computeExpiryRiskIndex(lot, velStats?.wmaVelocity || 0, hasSalesHistory, scenarioCfg.key);
      const discRule = computeExpiryDiscountRule({
        days_until_expiry: Number(lot.days_until_expiry),
        total_shelf_life_days: Number(lot.total_shelf_life_days || 365),
      });
      return {
        ...Object.fromEntries(Object.entries(lot).map(([k, v]) => {
          if (v instanceof Date) return [k, v.toISOString().split('T')[0]];
          if (typeof v === 'bigint') return [k, Number(v)];
          return [k, v];
        })),
        ...riskData,
        ...discRule,
      };
    });

    // Sắp xếp theo risk_score giảm dần để lô nguy hiểm nhất lên đầu
    expiringSoon.sort((a, b) => b.expiry_risk_score - a.expiry_risk_score);

    const expired = await prisma.$queryRaw`
      SELECT vls.lot_id::int, vls.product_id::int, vls.product_code, vls.product_name,
             COALESCE(vls.batch_code, 'LOT-' || regexp_replace(vls.receipt_code, '^PN', '') || '-' || vls.lot_id::text) AS batch_code,
             vls.expiry_date, vls.current_lot_stock::int,
             vls.available_lot_stock::int, vls.unit, vls.supplier_id::int,
             (vls.expiry_date - CURRENT_DATE)::int AS days_until_expiry,
             p.min_days_to_sell::int, p.expiry_warning_days::int
      FROM v_lot_stock vls
      JOIN products p ON p.id = vls.product_id
      WHERE vls.expiry_date IS NOT NULL
        AND vls.expiry_date < CURRENT_DATE
        AND vls.available_lot_stock > 0
      ORDER BY vls.expiry_date ASC
    `;

    const slowMovingThreshold = new Date();
    slowMovingThreshold.setDate(slowMovingThreshold.getDate() - 30);

    const slowMoving = await prisma.$queryRaw`
      SELECT
          vsb.product_id::int,
          vsb.product_code,
          vsb.product_name,
          vsb.unit,
          vsb.current_stock::int,
          MAX(er.export_date) AS last_export_date,
          (CURRENT_DATE - MAX(er.export_date))::int AS days_since_last_export
      FROM v_stock_balance vsb
      LEFT JOIN export_details ed ON ed.product_id = vsb.product_id
      LEFT JOIN export_receipts er
          ON er.id = ed.receipt_id
          AND er.status = 'COMPLETED'
          AND er.reason = 'SELL'
      WHERE vsb.current_stock > 0
      GROUP BY vsb.product_id, vsb.product_code, vsb.product_name,
               vsb.unit, vsb.current_stock
      HAVING MAX(er.export_date) IS NULL
          OR MAX(er.export_date) < ${slowMovingThreshold}
      ORDER BY last_export_date ASC NULLS FIRST
    `;

    const now = new Date();

    return res.json({
      generated_at: now.toISOString(),
      low_stock: lowStock,
      expiring_soon: expiringSoon,
      expired: expired.map(r => ({
        ...Object.fromEntries(Object.entries(r).map(([k, v]) => {
          if (v instanceof Date) return [k, v.toISOString().split('T')[0]];
          if (typeof v === 'bigint') return [k, Number(v)];
          return [k, v];
        })),
        risk_level: 'EXPIRED',
        risk_color: 'red',
      })),
      slow_moving: slowMoving.map(r => ({
        ...Object.fromEntries(Object.entries(r).map(([k, v]) => {
          if (v instanceof Date) return [k, v.toISOString().split('T')[0]];
          if (typeof v === 'bigint') return [k, Number(v)];
          return [k, v];
        })),
      })),
      summary: {
        low_stock_count: lowStock.length,
        expiring_soon_count: expiringSoon.length,
        expired_count: expired.length,
        slow_moving_count: slowMoving.length,
        critical_expiry_count: expiringSoon.filter(x => x.risk_level === 'CRITICAL').length,
      }
    });
  } catch (error) {
    console.error('Error fetching inventory alerts:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải cảnh báo kho.' });
  }
};

// GET /api/inventory/alerts/ai-liquidation  — Gemini gợi ý xả hàng thông minh
exports.getAiLiquidationAdvice = async (req, res) => {
  try {
    // Lấy danh sách lô hàng sắp hết hạn có nguy cơ cao (CRITICAL + HIGH)
    const expiringSoonRaw = await prisma.$queryRaw`
      SELECT vls.lot_id::int, vls.product_id::int, vls.product_code, vls.product_name,
             COALESCE(vls.batch_code, 'LOT-' || regexp_replace(vls.receipt_code, '^PN', '') || '-' || vls.lot_id::text) AS batch_code,
             vls.expiry_date, id_raw.mfg_date,
             GREATEST(0, (vls.expiry_date - COALESCE(id_raw.mfg_date, vls.import_date)))::int AS total_shelf_life_days,
             vls.available_lot_stock::int, vls.unit,
             vls.supplier_id::int, s.name AS supplier_name,
             vls.unit_price::float,
             (vls.expiry_date - CURRENT_DATE)::int AS days_until_expiry,
             p.min_days_to_sell::int, p.expiry_warning_days::int
      FROM v_lot_stock vls
      JOIN import_details id_raw ON id_raw.id = vls.lot_id
      JOIN products p ON p.id = vls.product_id
      LEFT JOIN suppliers s ON s.id = vls.supplier_id
      WHERE vls.expiry_date IS NOT NULL
        AND (vls.expiry_date - CURRENT_DATE) <= p.expiry_warning_days
        AND vls.expiry_date >= CURRENT_DATE
        AND vls.available_lot_stock > 0
      ORDER BY vls.expiry_date ASC
      LIMIT 25
    `;

    if (!expiringSoonRaw.length) {
      return res.json({ advice: [], ai_engine: 'rule-based-fallback', message: 'Không có lô hàng nào cần tư vấn xả hàng.' });
    }

    const rawScenario = req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const scenarioCfg = resolveScenarioConfig(rawScenario);
    const velMap = await getProductWeightedVelocityMap(prisma);

    const enrichedLotsRaw = expiringSoonRaw.map(lot => {
      const pId = Number(lot.product_id);
      const qty = Number(lot.available_lot_stock);
      const daysLeft = Number(lot.days_until_expiry);
      const totalShelfLife = Number(lot.total_shelf_life_days || 365);
      const velStats = velMap.get(pId);
      const hasSalesHistory = Boolean(velStats && velStats.wmaVelocity > 0);
      const riskData = computeExpiryRiskIndex(lot, velStats?.wmaVelocity || 0, hasSalesHistory, scenarioCfg.key);
      const discRule = computeExpiryDiscountRule({
        days_until_expiry: daysLeft,
        total_shelf_life_days: totalShelfLife,
      });
      const potential_loss = qty * Number(lot.unit_price || 0);
      return {
        lot_id: Number(lot.lot_id),
        product_id: pId,
        product_code: lot.product_code,
        product_name: lot.product_name,
        batch_code: lot.batch_code,
        supplier_id: lot.supplier_id ? Number(lot.supplier_id) : null,
        supplier_name: lot.supplier_name || 'Nhà cung cấp',
        unit: lot.unit,
        days_until_expiry: daysLeft,
        total_shelf_life_days: totalShelfLife,
        shelf_life_months: discRule.shelf_life_months,
        is_long_shelf_life: discRule.is_long_shelf_life,
        owner_decide_discount: discRule.owner_decide_discount,
        policy_label: discRule.policy_label,
        available_qty: qty,
        unit_price: Number(lot.unit_price || 0),
        potential_loss: parseFloat(potential_loss.toFixed(0)),
        daily_velocity: riskData.daily_velocity,
        days_needed_to_sell: riskData.days_needed_to_sell,
        risk_level: riskData.risk_level,
        expiry_risk_score: riskData.expiry_risk_score,
        seasonal_role: riskData.seasonal_role,
        seasonal_badge: riskData.seasonal_badge,
        xai_formula: riskData.xai_formula,
      };
    }).filter(l =>
      l.risk_level === 'CRITICAL' ||
      l.risk_level === 'HIGH' ||
      l.owner_decide_discount ||
      (l.is_long_shelf_life && l.days_until_expiry <= 90)
    );

    if (!enrichedLotsRaw.length) {
      return res.json({ advice: [], ai_engine: 'rule-based-fallback', message: 'Chưa có lô hàng nào ở mức nguy cơ CRITICAL hoặc HIGH.' });
    }

    const recentFeedbackLogs = await prisma.aiFeedbackLog
      .findMany({ orderBy: { created_at: 'desc' }, take: 12 })
      .catch(() => []);
    const advice = await getExpiryLiquidationAdvice(enrichedLotsRaw, recentFeedbackLogs);
    return res.json({
      generated_at: new Date().toISOString(),
      total_lots: enrichedLotsRaw.length,
      ai_engine: advice[0]?.ai_engine || 'rule-based-fallback',
      advice,
    });
  } catch (error) {
    console.error('AI liquidation advice error:', error.message);
    return res.status(500).json({ error: error.message || 'Không thể tải tư vấn xả hàng AI.' });
  }
};

// POST /api/inventory/alerts/dispose
exports.disposeLot = async (req, res) => {
  try {
    const { import_detail_id, product_id, quantity } = req.body;
    
    if (!import_detail_id || !product_id || quantity === undefined) {
      return res.status(400).json({ error: 'Thiếu thông tin lô hàng cần tiêu hủy.' });
    }

    if (quantity <= 0) {
      return res.status(400).json({ error: 'Số lượng tiêu hủy phải lớn hơn 0.' });
    }

    // 1. Generate receipt_code for disposal
    const today = new Date();
    const prefix = 'PX' + [
      String(today.getFullYear()).slice(-2),
      String(today.getMonth() + 1).padStart(2, '0'),
      String(today.getDate()).padStart(2, '0'),
    ].join('');

    const last = await prisma.exportReceipt.findFirst({
      where: { receipt_code: { startsWith: prefix } },
      orderBy: { receipt_code: 'desc' },
    });

    const lastSequence = last ? Number.parseInt(last.receipt_code.slice(-3), 10) : 0;
    const nextSequence = (Number.isNaN(lastSequence) ? 0 : lastSequence) + 1;
    const receipt_code = `${prefix}${String(nextSequence).padStart(3, '0')}`;

    // 2. Create ExportReceipt with reason DISPOSE
    const exportReceipt = await prisma.exportReceipt.create({
      data: {
        receipt_code,
        export_date: today,
        reason: 'DISPOSE',
        status: 'COMPLETED',
        note: `Tiêu hủy tự động từ cảnh báo lô hàng hết hạn (Lot ID: ${import_detail_id})`,
        created_by: req.user.id,
        approved_by: req.user.id,
        approved_at: today,
        details: {
          create: {
            product_id: parseInt(product_id, 10),
            import_detail_id: parseInt(import_detail_id, 10),
            quantity: parseInt(quantity, 10),
            selling_price: 0
          }
        }
      }
    });

    return res.json({ success: true, message: 'Đã tiêu hủy lô hàng thành công.', receipt_code });
  } catch (error) {
    console.error('Error disposing lot:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tiêu hủy lô hàng.' });
  }
};

// GET /api/inventory/stats
exports.getStats = async (req, res) => {
  try {
    const payload = await responseCache.getOrSet('stats-7days', 20000, async () => {
      const today = new Date();
      const startDate = new Date(today);
      startDate.setDate(today.getDate() - 6);
      const startDateStr = [
        startDate.getFullYear(),
        String(startDate.getMonth() + 1).padStart(2, '0'),
        String(startDate.getDate()).padStart(2, '0'),
      ].join('-');

      const [impRows, expRows, categoryStock] = await Promise.all([
        prisma.$queryRaw`
          SELECT TO_CHAR(ir.import_date, 'YYYY-MM-DD') AS day_key, COALESCE(SUM(id.quantity), 0)::int AS qty
          FROM import_details id
          JOIN import_receipts ir ON ir.id = id.receipt_id
          WHERE ir.import_date >= ${startDateStr}::DATE
            AND ir.status = 'COMPLETED'
          GROUP BY TO_CHAR(ir.import_date, 'YYYY-MM-DD')
        `,
        prisma.$queryRaw`
          SELECT TO_CHAR(er.export_date, 'YYYY-MM-DD') AS day_key, COALESCE(SUM(ed.quantity), 0)::int AS qty
          FROM export_details ed
          JOIN export_receipts er ON er.id = ed.receipt_id
          WHERE er.export_date >= ${startDateStr}::DATE
            AND er.status = 'COMPLETED'
          GROUP BY TO_CHAR(er.export_date, 'YYYY-MM-DD')
        `,
        prisma.$queryRaw`
          SELECT
              COALESCE(category, 'Chưa phân loại') as name,
              COALESCE(SUM(current_stock), 0)::float as value
          FROM v_stock_balance
          GROUP BY category
          ORDER BY value DESC
        `,
      ]);

      const impMap = new Map(impRows.map((r) => [r.day_key, Number(r.qty || 0)]));
      const expMap = new Map(expRows.map((r) => [r.day_key, Number(r.qty || 0)]));
      const stats_7days = [];

      for (let i = 6; i >= 0; i--) {
        const d = new Date(today);
        d.setDate(today.getDate() - i);
        const dayKey = [
          d.getFullYear(),
          String(d.getMonth() + 1).padStart(2, '0'),
          String(d.getDate()).padStart(2, '0'),
        ].join('-');
        const dateLabel = `${String(d.getDate()).padStart(2, '0')}/${String(d.getMonth() + 1).padStart(2, '0')}`;
        stats_7days.push({
          date: dateLabel,
          import: impMap.get(dayKey) || 0,
          export: expMap.get(dayKey) || 0,
        });
      }

      return { stats_7days, category_stock: categoryStock };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching inventory stats:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải thống kê biểu đồ.' });
  }
};

// GET /api/inventory/bell-notifications
exports.getBellNotifications = async (req, res) => {
  try {
    const payload = await responseCache.getOrSet('bell-notifications', 15000, async () => {
    const [lowStock, expiringSoon, expired, pendingImports, pendingReturns, recentImports, recentExports] = await Promise.all([
      prisma.$queryRaw`SELECT COUNT(*)::int AS c FROM "v_stock_balance" WHERE "current_stock" < "min_stock"`,
      prisma.$queryRaw`
        SELECT COUNT(*)::int AS c
        FROM "v_lot_stock" vls
        JOIN "products" p ON p.id = vls.product_id
        WHERE vls.expiry_date IS NOT NULL
          AND (vls.expiry_date - CURRENT_DATE) <= p.expiry_warning_days
          AND vls.expiry_date >= CURRENT_DATE
          AND vls.available_lot_stock > 0
      `,
      prisma.$queryRaw`
        SELECT COUNT(*)::int AS c
        FROM "v_lot_stock" vls
        WHERE vls.expiry_date IS NOT NULL
          AND vls.expiry_date < CURRENT_DATE
          AND vls.available_lot_stock > 0
      `,
      prisma.importReceipt.count({ where: { status: { in: ['ARRIVED', 'INSPECTING', 'PENDING_APPROVAL'] } } }),
      prisma.exportReceipt.count({ where: { reason: 'RETURN', status: 'PENDING_APPROVAL' } }),
      prisma.importReceipt.findMany({
        orderBy: { created_at: 'desc' },
        take: 5,
        include: { creator: { select: { full_name: true } } },
      }),
      prisma.exportReceipt.findMany({
        orderBy: { created_at: 'desc' },
        take: 5,
        include: { creator: { select: { full_name: true } } },
      }),
    ]);

    const alerts = [];
    if (lowStock[0]?.c > 0) alerts.push({ type: 'low_stock', message: `Có ${lowStock[0].c} sản phẩm dưới mức tồn kho tối thiểu.` });
    if (expiringSoon[0]?.c > 0) alerts.push({ type: 'expiring_soon', message: `Có ${expiringSoon[0].c} lô hàng sắp hết hạn.` });
    if (expired[0]?.c > 0) alerts.push({ type: 'expired', message: `Có ${expired[0].c} lô hàng đã hết hạn.` });
    if (pendingImports > 0) alerts.push({ type: 'arrival_confirmation', message: `Có ${pendingImports} phiếu nhập cần xử lý.` });
    if (pendingReturns > 0) alerts.push({ type: 'pending_return', message: `Có ${pendingReturns} phiếu trả NCC đang chờ duyệt.` });

    const activities = [...recentImports.map((item) => ({
      type: 'import',
      created_at: item.created_at,
      message: `${item.creator?.full_name || 'Người dùng'} vừa tạo phiếu nhập ${item.receipt_code}`,
    })), ...recentExports.map((item) => ({
      type: 'export',
      created_at: item.created_at,
      message: `${item.creator?.full_name || 'Người dùng'} vừa tạo phiếu xuất ${item.receipt_code}`,
    }))].sort((a, b) => b.created_at - a.created_at).slice(0, 5).map(({ type, message }) => ({ type, message }));

    const alertsCount = Number(lowStock[0]?.c || 0)
      + Number(expiringSoon[0]?.c || 0)
      + Number(expired[0]?.c || 0)
      + Number(pendingImports || 0)
      + Number(pendingReturns || 0);

      return {
        alerts_count: alertsCount,
        alerts,
        activities,
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching bell notifications:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải thông báo.' });
  }
};

// GET /api/inventory/replenishments/suggestions
exports.getReplenishmentSuggestions = async (req, res) => {
  try {
    const rawScenario = req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const scenarioCfg = resolveScenarioConfig(rawScenario);
    const isRainySeason = scenarioCfg.key === 'RAINY_SEASON';

    const payload = await responseCache.getOrSet(`rep-suggestions:${scenarioCfg.key}`, 20000, async () => {
      const lowStockProducts = await prisma.$queryRaw`
        SELECT "product_id"::int, "product_code", "product_name", "unit", "category",
               "current_stock"::int, "min_stock"::int
        FROM "v_stock_balance"
        WHERE "current_stock" < "min_stock"
        ORDER BY "product_code" ASC
      `;

      if (lowStockProducts.length === 0) {
        return { suggestions: [], total_suppliers: 0, total_items: 0, scenario: scenarioCfg.key };
      }

      const lowStockIds = lowStockProducts.map((p) => Number(p.product_id));
      const [fallbackSupplier, qualityMap, learnedPrefs, allLinks] = await Promise.all([
        prisma.supplier.findFirst({ where: { is_active: true }, orderBy: { name: 'asc' } }),
        getSupplierQualityMap(prisma),
        learnWarehousePreferences(prisma),
        prisma.supplierProductPrice.findMany({
          where: { product_id: { in: lowStockIds }, supplier: { is_active: true } },
          include: { supplier: true },
          orderBy: { contract_price: 'asc' },
        }),
      ]);

      const linksByProduct = new Map();
      for (const lnk of allLinks) {
        if (!linksByProduct.has(lnk.product_id)) linksByProduct.set(lnk.product_id, []);
        linksByProduct.get(lnk.product_id).push(lnk);
      }

      const suggestionsBySupplier = new Map();

      for (const product of lowStockProducts) {
        const links = linksByProduct.get(product.product_id) || [];

        const ranked = rankSuppliersForProduct(links, qualityMap, scenarioCfg, Number(product.current_stock) === 0, learnedPrefs);
        const topSup = ranked[0];
        const supplier = topSup
          ? { id: topSup.supplier_id, name: topSup.supplier_name, phone: topSup.supplier_phone }
          : fallbackSupplier;
        if (!supplier) continue;

        const seasonal = getSeasonalProductRole(product);
        const safetyMultiplier = isRainySeason ? seasonal.rainySafetyFactor : scenarioCfg.safetyMultiplier;
        const shortage = Math.max(0, Number(product.min_stock) - Number(product.current_stock));
        const safetyBuffer = Math.ceil(Number(product.min_stock) * (safetyMultiplier - 1));
        const targetMult = isRainySeason && seasonal.role === 'HUMIDITY_SENSITIVE' ? 1.3 : 2 * safetyMultiplier;
        const suggestedQty = Math.max(
          shortage + safetyBuffer,
          Math.ceil(Number(product.min_stock) * targetMult) - Number(product.current_stock)
        );
        const unitPrice = topSup ? Number(topSup.contract_price) : 0;
        const leadTimeDays = topSup ? Number(topSup.effective_lead_time) : 2;
        const estimatedAmount = suggestedQty * unitPrice;

        if (!suggestionsBySupplier.has(supplier.id)) {
          suggestionsBySupplier.set(supplier.id, {
            supplier_id: supplier.id,
            supplier_name: supplier.name,
            supplier_phone: supplier.phone,
            items: [],
            total_estimated_amount: 0,
            max_lead_time_days: 0,
          });
        }

        const group = suggestionsBySupplier.get(supplier.id);
        group.items.push({
          product_id: product.product_id,
          product_code: product.product_code,
          product_name: product.product_name,
          unit: product.unit,
          category: product.category,
          current_stock: Number(product.current_stock),
          min_stock: Number(product.min_stock),
          shortage,
          suggested_qty: suggestedQty,
          unit_price: unitPrice,
          estimated_amount: estimatedAmount,
          lead_time_days: leadTimeDays,
        });
        group.total_estimated_amount += estimatedAmount;
        group.max_lead_time_days = Math.max(group.max_lead_time_days, leadTimeDays);
      }

      const suggestions = Array.from(suggestionsBySupplier.values());
      return {
        suggestions,
        total_suppliers: suggestions.length,
        total_items: suggestions.reduce((sum, supplier) => sum + supplier.items.length, 0),
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error fetching replenishment suggestions:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi lập đề xuất bổ sung hàng.' });
  }
};

// GET /api/imports (recent)
exports.getImports = async (req, res) => {
  try {
    const imports = await prisma.importReceipt.findMany({
      include: {
        supplier: true
      },
      orderBy: {
        import_date: 'desc'
      },
      take: 20
    });
    
    const result = imports.map(imp => ({
      id: imp.id,
      receipt_code: imp.receipt_code,
      supplier_name: imp.supplier?.name || '—',
      import_date: imp.import_date ? imp.import_date.toISOString().split('T')[0] : '—',
      status: imp.status,
      total_amount: Number(imp.total_amount)
    }));
    
    return res.json(result);
  } catch (error) {
    console.error('Error fetching import receipts:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải danh sách phiếu nhập.' });
  }
};

// GET /api/exports (recent)
exports.getExports = async (req, res) => {
  try {
    const exports = await prisma.exportReceipt.findMany({
      include: {
        supplier: true
      },
      orderBy: {
        export_date: 'desc'
      },
      take: 20
    });
    
    const result = exports.map(exp => ({
      id: exp.id,
      receipt_code: exp.receipt_code,
      reason: exp.reason,
      supplier_name: exp.supplier?.name || '—',
      export_date: exp.export_date ? exp.export_date.toISOString().split('T')[0] : '—',
      status: exp.status,
      total_amount: Number(exp.total_amount)
    }));
    
    return res.json(result);
  } catch (error) {
    console.error('Error fetching export receipts:', error);
    return res.status(500).json({ error: 'Lỗi hệ thống khi tải danh sách phiếu xuất.' });
  }
};

// POST /api/inventory/alerts/send-email — gửi email cảnh báo tồn thấp (admin)
exports.sendLowStockEmail = async (req, res) => {
  try {
    const lowStock = await prisma.$queryRaw`
      SELECT "product_code", "product_name",
             "current_stock"::int, "min_stock"::int,
             ("min_stock" - "current_stock")::int AS "shortage"
      FROM "v_stock_balance"
      WHERE "current_stock" < "min_stock"
      ORDER BY "shortage" DESC
      LIMIT 50
    `;

    if (!lowStock.length) {
      return res.json({ success: true, message: 'Không có sản phẩm tồn thấp để gửi cảnh báo.', sent: 0 });
    }

    const adminEmail =
      process.env.ADMIN_ALERT_EMAIL ||
      req.user?.email ||
      process.env.EMAIL_USER;

    if (!adminEmail) {
      return res.status(400).json({ error: 'Chưa cấu hình ADMIN_ALERT_EMAIL hoặc email admin.' });
    }

    await sendLowStockAlert(lowStock, adminEmail);

    return res.json({
      success: true,
      message: `Đã gửi email cảnh báo tới ${adminEmail}`,
      sent: lowStock.length,
      sentTo: adminEmail,
    });
  } catch (error) {
    console.error('sendLowStockEmail error:', error);
    return res.status(500).json({
      error: error.message || 'Không thể gửi email cảnh báo.',
    });
  }
};

// ── Gemini AI: Gợi ý đặt hàng bổ sung thông minh (Chuỗi cung ứng + AI) ──────
exports.getAiReplenishmentSuggestions = async (req, res) => {
  try {
    const rawScenario = req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const scenarioCfg = resolveScenarioConfig(rawScenario);
    const isRainySeason = scenarioCfg.key === 'RAINY_SEASON';

    // 1. Lấy toàn bộ danh sách sản phẩm từ v_stock_balance để bao gồm cả hàng thiếu dưới min_stock, hàng đang về & đồ khô đạt ngưỡng 20% mùa mưa
    let allRows = [];
    try {
      allRows = await prisma.$queryRaw`
        SELECT "product_id", "product_code", "product_name", "unit", "category",
               "min_stock"::int, "current_stock"::int,
               ("min_stock" - "current_stock")::int AS "shortage"
        FROM "v_stock_balance"
        ORDER BY "shortage" DESC
      `;
    } catch {
      allRows = await prisma.$queryRaw`
        SELECT
          p.id            AS product_id,
          p.product_code  AS product_code,
          p.name          AS product_name,
          p.unit          AS unit,
          p.category      AS category,
          p.min_stock,
          COALESCE(SUM(id2.quantity - COALESCE(ed.exported, 0)), 0) AS current_stock,
          (p.min_stock - COALESCE(SUM(id2.quantity - COALESCE(ed.exported, 0)), 0)) AS shortage
        FROM products p
        LEFT JOIN import_details id2 ON id2.product_id = p.id
          AND EXISTS (SELECT 1 FROM import_receipts ir WHERE ir.id = id2.receipt_id AND ir.status = 'COMPLETED')
        LEFT JOIN (
          SELECT product_id, SUM(quantity) AS exported
          FROM export_details ed2
          JOIN export_receipts er ON er.id = ed2.receipt_id AND er.status = 'COMPLETED'
          GROUP BY product_id
        ) ed ON ed.product_id = p.id
        WHERE p.is_active = true
        GROUP BY p.id, p.product_code, p.name, p.unit, p.category, p.min_stock
        ORDER BY shortage DESC
      `;
    }

    const [
      velocityMap,
      qualityMap,
      incomingMap,
      lastImportMap,
      zoneCapMap,
      learnedPrefs,
      supplierPrices,
      recentImports,
      defaultActiveSupplier,
    ] = await Promise.all([
      getProductWeightedVelocityMap(prisma),
      getSupplierQualityMap(prisma),
      getIncomingStockMap(prisma),
      getLastImportQtyMap(prisma),
      getZoneShelfCapacityMap(prisma),
      learnWarehousePreferences(prisma),
      prisma.supplierProductPrice.findMany({
        where: { supplier: { is_active: true } },
        include: { supplier: true },
        orderBy: { contract_price: 'asc' },
      }),
      prisma.importDetail.findMany({
        where: { import_receipt: { status: 'COMPLETED' } },
        include: { import_receipt: { include: { supplier: true } } },
        orderBy: { import_receipt: { import_date: 'desc' } },
        take: 60,
      }),
      prisma.supplier.findFirst({ where: { is_active: true }, orderBy: { id: 'asc' } }),
    ]);

    const lowStockRows = (allRows || []).filter((r) => {
      const pId = Number(r.product_id);
      const stock = Math.max(0, Number(r.current_stock || 0));
      const minStock = Math.max(1, Number(r.min_stock || 10));
      const inc = incomingMap.get(pId)?.qty || 0;
      const lastImp = lastImportMap.get(pId)?.qty || 0;
      const role = getSeasonalProductRole(r).role;
      const rainyDryTrigger = isRainySeason && role === 'DRY_STOCKPILE' && lastImp > 0 && stock <= lastImp * 0.20;
      return stock < minStock || inc > 0 || rainyDryTrigger;
    }).slice(0, 20);

    if (lowStockRows.length === 0) {
      return res.json({
        message: 'Kho hàng an toàn: Không có sản phẩm nào chạm ngưỡng bổ sung hoặc kích hoạt mùa mưa.',
        low_stock_count: 0,
        learned_profile: learnedPrefs,
        suggestions: [],
      });
    }
    const now = new Date();
    const dayOfWeek = now.getDay();
    const isWeekendSurge = dayOfWeek === 5 || dayOfWeek === 6 || dayOfWeek === 0;
    const isWeekendScenario = scenarioCfg.key === 'WEEKEND_PEAK' || (!isRainySeason && isWeekendSurge);
    const dayNames = ['Chủ Nhật', 'Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy'];
    const currentDayName = dayNames[dayOfWeek];

    // 6. Tính toán các chỉ số Kho + Học tập + Tự ra quyết định + XAI Trace
    const enrichedProducts = lowStockRows.map((row) => {
      const pId = Number(row.product_id);
      const currentStock = Math.max(0, Number(row.current_stock || 0));
      const minStock = Math.max(1, Number(row.min_stock || 10));
      const shortage = Math.max(0, minStock - currentStock);
      const seasonal = getSeasonalProductRole(row);

      const incomingInfo = incomingMap.get(pId) || { qty: 0, receipts: [] };
      const incomingStock = incomingInfo.qty;
      const lastImportInfo = lastImportMap.get(pId) || { qty: 0, date: null, receipt_code: '' };
      const zoneCap = zoneCapMap.get(row.category || 'Chung');
      const shelfFreeCapacity = zoneCap ? zoneCap.free : null;

      const velStats = velocityMap.get(pId);
      const hasHistory = Boolean(velStats && velStats.wmaVelocity > 0);
      const baseVelocity = hasHistory
        ? velStats.wmaVelocity
        : Number(Math.max(1, minStock / 10).toFixed(1));

      const isFreshOrBeverage = row.category === 'Thực phẩm tươi sống' || row.category === 'Đồ uống và bánh kẹo';
      let demandMultiplier = 1.0;
      if (isRainySeason) {
        demandMultiplier = seasonal.rainyDemandFactor;
      } else if (isWeekendScenario && isFreshOrBeverage) {
        demandMultiplier = scenarioCfg.demandMultiplier > 1 ? scenarioCfg.demandMultiplier : 1.3;
      }
      const forecastVelocity = Number((baseVelocity * demandMultiplier).toFixed(2));

      const candidateLinks = supplierPrices.filter((sp) => sp.product_id === pId);
      const isUrgentNeed = currentStock === 0 || (forecastVelocity > 0 && currentStock / forecastVelocity <= 2.5);
      const rankedSuppliers = rankSuppliersForProduct(candidateLinks, qualityMap, scenarioCfg, isUrgentNeed, learnedPrefs);

      const topSup = rankedSuppliers[0];
      const recentImport = recentImports.find((imp) => imp.product_id === pId);

      const supplierId = topSup?.supplier_id || recentImport?.import_receipt?.supplier_id || defaultActiveSupplier?.id || 1;
      const supplierName = topSup?.supplier_name || recentImport?.import_receipt?.supplier?.name || defaultActiveSupplier?.name || 'Nhà cung cấp đối tác';
      const contractPrice = topSup ? Number(topSup.contract_price) : (recentImport ? Number(recentImport.unit_price) : 50000);
      const distanceKm = topSup?.distance_km ?? 20;
      const baseLeadTime = topSup?.base_lead_time || 2;
      const leadTimeDays = topSup?.effective_lead_time || baseLeadTime;

      const safetyMultiplier = isRainySeason ? seasonal.rainySafetyFactor : scenarioCfg.safetyMultiplier;
      const safetyStock = Math.ceil(minStock * 0.4 * safetyMultiplier);
      const reorderPoint = Math.ceil((forecastVelocity * leadTimeDays) + safetyStock);
      const runoutDays = forecastVelocity > 0 ? Number((currentStock / forecastVelocity).toFixed(1)) : 999;

      const coverDays = isRainySeason && seasonal.role === 'HUMIDITY_SENSITIVE' ? 5 : (isRainySeason && seasonal.role === 'DRY_STOCKPILE' ? 14 : 10);
      const rawNeeded = Math.max(
        0,
        reorderPoint - (currentStock + incomingStock) + Math.ceil(forecastVelocity * coverDays)
      );
      const biasedQty = Math.round(rawNeeded * (learnedPrefs?.order_qty_bias || 1.0));
      const baseSuggestedQty = shelfFreeCapacity !== null && shelfFreeCapacity > 0
        ? Math.min(biasedQty, Math.max(0, shelfFreeCapacity))
        : biasedQty;

      const autoEval = evaluateAutonomousDecision({
        currentStock,
        incomingStock,
        dynamicROP: reorderPoint,
        daysToStockout: runoutDays,
        bestSup: topSup || { total_score: 75, supplier_name: supplierName },
        seasonal,
        shelfFreeCapacity,
        dailyDemandAdj: forecastVelocity,
        trendFactor: velStats?.trendFactor || 1.0,
        suggestedQty: baseSuggestedQty,
        isBelowROP: currentStock <= reorderPoint,
        scenarioKey: scenarioCfg.key,
        lastImportQty: lastImportInfo.qty,
      });
      const suggestedQty = autoEval.recommended_auto_qty || baseSuggestedQty;

      let priority = 'medium';
      if (currentStock === 0 || runoutDays <= leadTimeDays) {
        priority = 'urgent';
      } else if (currentStock < minStock) {
        priority = 'high';
      }

      let surgeNote = '';
      if (isRainySeason) {
        surgeNote = ` [${seasonal.badge}] ${seasonal.rainyAdvice}`;
      } else if (isWeekendScenario && isFreshOrBeverage) {
        surgeNote = ` Cao điểm cuối tuần (${currentDayName}): tốc độ xuất tăng x${demandMultiplier}.`;
      }

      return {
        product_id: pId,
        product_code: row.product_code || `SP-${pId}`,
        product_name: row.product_name,
        unit: row.unit || 'cái',
        category: row.category || 'Hàng hóa',
        current_stock: currentStock,
        incoming_stock: incomingStock,
        incoming_receipts: incomingInfo.receipts,
        last_import_qty: lastImportInfo.qty,
        last_import_receipt: lastImportInfo.receipt_code,
        shelf_free_capacity: shelfFreeCapacity,
        min_stock: minStock,
        shortage,
        daily_velocity: forecastVelocity,
        base_velocity: baseVelocity,
        surge_active: isWeekendScenario && isFreshOrBeverage,
        runout_days: runoutDays,
        lead_time_days: leadTimeDays,
        safety_stock: safetyStock,
        reorder_point: reorderPoint,
        suggested_qty: autoEval.decision_mode === 'HOLD_ORDER' ? 0 : suggestedQty,
        supplier_id: supplierId,
        supplier_name: supplierName,
        estimated_price: contractPrice,
        recommended_suppliers: rankedSuppliers.slice(0, 3),
        seasonal_role: seasonal.role,
        seasonal_badge: seasonal.badge,
        seasonal_advice: seasonal.rainyAdvice,
        decision_mode: autoEval.decision_mode,
        auto_rule: autoEval.auto_rule || null,
        decision_label: autoEval.decision_label,
        quantity_stance: autoEval.quantity_stance,
        quantity_stance_label: autoEval.quantity_stance_label,
        decision_reason: autoEval.decision_reason,
        priority,
        xai_trace: {
          inputs: {
            current_stock: currentStock,
            incoming_stock: incomingStock,
            shelf_free_capacity: shelfFreeCapacity,
            min_stock: minStock,
            export_30d_total: velStats?.totalQty30 || 0,
            distance_km: distanceKm,
            base_lead_time: baseLeadTime,
            scenario: scenarioCfg.label,
          },
          steps: [
            hasHistory
              ? `WMA(30d) = (0.5×${velStats.avg7} + 0.3×${velStats.avg8_15} + 0.2×${velStats.avg16_30}) × Trend(${velStats.trendFactor}) = ${baseVelocity}/ngày`
              : `Chưa có lịch sử xuất 30d ➔ Tốc độ ước lượng = ${baseVelocity}/ngày`,
            `D_adj = ${baseVelocity} × K_mùa_vụ(${demandMultiplier}) [${seasonal.badge}] = ${forecastVelocity}/ngày`,
            `Tồn đang về = ${incomingStock} | Chỗ trống kệ = ${shelfFreeCapacity ?? 'N/A'}`,
            topSup
              ? `NCC #1 (Trọng số đã học): ${topSup.supplier_name} (Điểm ${topSup.total_score}/100 - ${topSup.reason_tag})`
              : `NCC mặc định: ${supplierName}`,
            `ROP_động = ⌈(${forecastVelocity} × ${leadTimeDays}) + ${safetyStock}⌉ = ${reorderPoint} ➔ ${autoEval.decision_label}`,
          ],
        },
        baseline_reason: `${autoEval.decision_reason}${surgeNote}`,
      };
    });

    const recentFeedbackLogs = await prisma.aiFeedbackLog
      .findMany({ orderBy: { created_at: 'desc' }, take: 12 })
      .catch(() => []);
    const suggestions = await getReplenishmentSuggestions(enrichedProducts, learnedPrefs, recentFeedbackLogs);

    return res.json({
      generated_at: new Date().toISOString(),
      low_stock_count: lowStockRows.length,
      ai_engine: suggestions[0]?.ai_engine || 'rule-based-fallback',
      learned_profile: learnedPrefs,
      market_context: {
        scenario: scenarioCfg.key,
        scenario_label: scenarioCfg.label,
        current_day: currentDayName,
        is_weekend_surge: isWeekendScenario,
        is_rainy_season: isRainySeason,
        note: scenarioCfg.description,
      },
      suggestions,
    });
  } catch (error) {
    console.error('AI replenishment error:', error.message);
    return res.status(500).json({
      error: error.message || 'Không thể tạo gợi ý bổ sung hàng AI.',
    });
  }
};

// GET /api/inventory/forecast/risk-48h
exports.get48hRiskProducts = async (req, res) => {
  try {
    const { scenario, weather = 'NORMAL', weekend_factor } = req.query;
    const activeScenario = scenario || weather || 'NORMAL';
    const cacheKey = `risk48h:${activeScenario}:${weekend_factor || 'auto'}`;

    const payload = await responseCache.getOrSet(cacheKey, 20000, async () => {
      const result = await calculateDynamicInventoryRisk({
        scenario: activeScenario,
        weather,
        customWeekendFactor: weekend_factor ? Number(weekend_factor) : null,
      });

      return {
        success: true,
        scenario_factors: SCENARIO_FACTORS,
        weather_factors: WEATHER_FACTORS,
        context: result.context,
        total_critical: result.top_48h_risk.length,
        top_48h_risk: result.top_48h_risk,
        summary: {
          out_of_stock: result.all_products.filter((p) => p.risk_level === 'OUT_OF_STOCK').length,
          critical_48h: result.top_48h_risk.length,
          warning_rop: result.all_products.filter((p) => p.risk_level === 'WARNING').length,
          safe: result.all_products.filter((p) => p.risk_level === 'SAFE').length,
        },
      };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error calculating 48h risk:', error);
    return res.status(500).json({ success: false, error: 'Không thể tính toán rủi ro đứt gãy 48h.' });
  }
};

// GET /api/inventory/forecast/runout
exports.getRunoutForecast = async (req, res) => {
  try {
    const { productId, days = 14, scenario, weather = 'NORMAL', weekend_factor } = req.query;
    const activeScenario = scenario || weather || 'NORMAL';
    const cacheKey = `runout:${productId || 'auto'}:${days}:${activeScenario}:${weekend_factor || 'auto'}`;

    const payload = await responseCache.getOrSet(cacheKey, 20000, async () => {
      const forecast = await generateRunoutForecast({
        productId: productId ? Number(productId) : null,
        days: Number(days),
        scenario: activeScenario,
        weather,
        customWeekendFactor: weekend_factor ? Number(weekend_factor) : null,
      });
      return { success: true, forecast };
    });

    return res.json(payload);
  } catch (error) {
    console.error('Error generating runout forecast:', error);
    return res.status(500).json({ success: false, error: 'Không thể tạo biểu đồ dự báo cạn kho.' });
  }
};

// GET /api/inventory/forecast/backtest
exports.getForecastBacktest = async (req, res) => {
  try {
    const payload = await responseCache.getOrSet('forecast-backtest', 20000, async () => {
      const [evaluation, feedbackStats, learnedProfile] = await Promise.all([
        evaluateForecastModel(prisma),
        getAiFeedbackStats(prisma),
        learnWarehousePreferences(prisma),
      ]);
      return {
        success: true,
        evaluation,
        feedback_stats: feedbackStats,
        learned_profile: learnedProfile,
      };
    });
    return res.json(payload);
  } catch (error) {
    console.error('Error evaluating forecast model:', error);
    return res.status(500).json({ success: false, error: 'Không thể đánh giá sai số mô hình dự báo.' });
  }
};

// POST /api/inventory/ai-autonomous/run
exports.runAutonomousDecisions = async (req, res) => {
  try {
    const rawScenario = req.body?.scenario || req.query.scenario || req.headers['x-scenario'] || 'NORMAL';
    const result = await executeAutonomousReplenishments({
      scenario: rawScenario,
      triggeredByUserId: req.user?.id || null,
      prismaInstance: prisma,
    });
    return res.json({
      success: true,
      ...result,
    });
  } catch (error) {
    console.error('Error running autonomous decisions:', error);
    return res.status(500).json({ success: false, error: 'Không thể thực thi chính sách AI tự ra quyết định.' });
  }
};

// GET /api/inventory/ai-autonomous/logs
exports.getAutonomousLogs = async (req, res) => {
  try {
    const [autoReceipts, learnedProfile, feedbackStats] = await Promise.all([
      prisma.importReceipt.findMany({
        where: { note: { contains: '[AI-AUTO]' } },
        include: {
          supplier: { select: { name: true } },
          details: { include: { product: { select: { product_code: true, name: true, unit: true } } } },
        },
        orderBy: { created_at: 'desc' },
        take: 10,
      }),
      learnWarehousePreferences(prisma),
      getAiFeedbackStats(prisma),
    ]);

    return res.json({
      success: true,
      learned_profile: learnedProfile,
      feedback_stats: feedbackStats,
      autonomous_receipts: autoReceipts.map((r) => ({
        id: r.id,
        receipt_code: r.receipt_code,
        status: r.status,
        supplier_name: r.supplier?.name || 'NCC',
        total_amount: Number(r.total_amount || 0),
        created_at: r.created_at,
        note: r.note,
        items: r.details.map((d) => ({
          product_code: d.product?.product_code,
          product_name: d.product?.name,
          qty: d.expected_quantity,
          unit: d.product?.unit,
        })),
      })),
    });
  } catch (error) {
    console.error('Error loading autonomous logs:', error);
    return res.status(500).json({ success: false, error: 'Không thể tải nhật ký quyết định tự động của AI.' });
  }
};

// PATCH /api/inventory/lots/:detailId/expiry — Chủ kho chỉnh tay HSD / NSX của lô hàng
exports.updateLotExpiry = async (req, res) => {
  try {
    const detailId = Number(req.params.detailId);
    const { expiry_date, mfg_date } = req.body;
    if (!detailId || !expiry_date) {
      return res.status(400).json({ success: false, error: 'Vui lòng nhập ngày hết hạn hợp lệ.' });
    }
    const expDateObj = new Date(expiry_date);
    if (Number.isNaN(expDateObj.getTime())) {
      return res.status(400).json({ success: false, error: 'Định dạng ngày hết hạn không hợp lệ.' });
    }
    const data = { expiry_date: expDateObj };
    if (mfg_date) {
      const mfgObj = new Date(mfg_date);
      if (!Number.isNaN(mfgObj.getTime())) data.mfg_date = mfgObj;
    }

    const updated = await prisma.importDetail.update({
      where: { id: detailId },
      data,
    });
    return res.json({ success: true, lot: updated, message: 'Đã cập nhật hạn sử dụng lô hàng.' });
  } catch (error) {
    console.error('Error updating lot expiry:', error);
    return res.status(500).json({ success: false, error: 'Không thể cập nhật hạn sử dụng của lô.' });
  }
};

// POST /api/inventory/ai-feedback
exports.postAiFeedback = async (req, res) => {
  try {
    const {
      feature_type,
      product_id,
      supplier_id,
      scenario,
      user_action,
      recommended_value,
      final_value,
      note,
    } = req.body;

    if (!feature_type || !user_action) {
      return res.status(400).json({ success: false, error: 'Thiếu feature_type hoặc user_action.' });
    }

    const created = await recordAiFeedback({
      feature_type,
      product_id,
      supplier_id,
      scenario,
      user_action,
      recommended_value,
      final_value,
      note,
      user_id: req.user?.id || null,
      prismaInstance: prisma,
    });

    return res.status(201).json({ success: true, log: created });
  } catch (error) {
    console.error('Error recording AI feedback:', error);
    return res.status(500).json({ success: false, error: 'Không thể lưu phản hồi tương tác AI.' });
  }
};

// GET /api/inventory/ai-feedback/stats
exports.getAiFeedbackStatistics = async (req, res) => {
  try {
    const stats = await getAiFeedbackStats(prisma);
    return res.json({ success: true, stats });
  } catch (error) {
    console.error('Error getting AI feedback stats:', error);
    return res.status(500).json({ success: false, error: 'Không thể tải thống kê phản hồi AI.' });
  }
};
