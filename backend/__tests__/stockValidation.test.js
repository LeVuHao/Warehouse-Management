const {
  validateImportItem,
  calculateImportTotal,
  isLowStock,
  isExpiringWithinDays,
} = require('../utils/stockValidation');
const {
  computeExpiryRiskIndex,
  resolveScenarioConfig,
  getSeasonalProductRole,
  rankSuppliersForProduct,
  computePreferencesFromLogs,
  evaluateAutonomousDecision,
  computeExpiryDiscountRule,
  holtDoubleExpForecast,
} = require('../services/inventoryForecastService');
const {
  buildFewShotExamples,
  applyReplenishmentGuardrails,
  applyExpiryGuardrails,
} = require('../services/gemini.service');

describe('validateImportItem', () => {
  test('rejects zero quantity', () => {
    expect(() => validateImportItem({ quantity: 0 })).toThrow();
  });

  test('rejects negative quantity', () => {
    expect(() => validateImportItem({ quantity: -1 })).toThrow();
  });

  test('accepts positive quantity', () => {
    expect(() => validateImportItem({ quantity: 10 })).not.toThrow();
  });
});

describe('calculateImportTotal', () => {
  test('sums line items correctly', () => {
    const items = [
      { quantity: 5, unit_price: 10000 },
      { quantity: 3, unit_price: 20000 },
    ];
    expect(calculateImportTotal(items)).toBe(110000);
  });
});

describe('isLowStock', () => {
  test('returns true when below minimum', () => {
    expect(isLowStock({ current_stock: 5, min_stock: 10 })).toBe(true);
  });

  test('returns false when sufficient', () => {
    expect(isLowStock({ current_stock: 15, min_stock: 10 })).toBe(false);
  });
});

describe('isExpiringWithinDays', () => {
  test('detects expiry within warning window', () => {
    const now = new Date('2026-05-29');
    const expiry = '2026-06-10';
    expect(isExpiringWithinDays(expiry, 30, now)).toBe(true);
  });
});

describe('computeExpiryRiskIndex', () => {
  test('marks zero-sales near-expiry lot as CRITICAL instead of MEDIUM', () => {
    const res = computeExpiryRiskIndex(
      { days_until_expiry: 4, available_lot_stock: 50 },
      0,
      false
    );
    expect(res.risk_level).toBe('CRITICAL');
    expect(res.will_expire_before_sold).toBe(true);
  });

  test('marks fast-moving lot with plenty of time as LOW', () => {
    const res = computeExpiryRiskIndex(
      { days_until_expiry: 25, available_lot_stock: 20 },
      5,
      true
    );
    expect(res.risk_level).toBe('LOW');
    expect(res.will_expire_before_sold).toBe(false);
  });
});

describe('resolveScenarioConfig', () => {
  test('maps legacy STORM alias and RAINY_SEASON properly', () => {
    expect(resolveScenarioConfig('STORM').key).toBe('RAINY_SEASON');
    expect(resolveScenarioConfig('RAIN_FLOOD').weatherMultiplier).toBe(1.2);
    expect(resolveScenarioConfig('RAINY_SEASON').demandMultiplier).toBe(1.15);
  });

  test('differentiates dry stockpile vs humidity sensitive roles in RAINY_SEASON', () => {
    const dry = getSeasonalProductRole({ category: 'Thực phẩm khô và Nhu yếu phẩm', name: 'Mì Hảo Hảo' });
    const humid = getSeasonalProductRole({ category: 'Đồ uống và bánh kẹo', name: 'Bánh quy Cosy' });
    expect(dry.role).toBe('DRY_STOCKPILE');
    expect(dry.rainyDemandFactor).toBeGreaterThan(1.0);
    expect(humid.role).toBe('HUMIDITY_SENSITIVE');
    expect(humid.rainyDemandFactor).toBeLessThan(1.0);
  });
});

describe('rankSuppliersForProduct', () => {
  test('ranks competing suppliers by composite weighted score [0..100]', () => {
    const ranked = rankSuppliersForProduct(
      [
        { contract_price: 90000, lead_time_days: 5, supplier: { id: 1, name: 'NCC Giá Rẻ Chậm', distance_km: 80 } },
        { contract_price: 95000, lead_time_days: 1, supplier: { id: 2, name: 'NCC Gần Nhanh Chất Lượng', distance_km: 12 } },
      ],
      new Map([[1, 0.9], [2, 0.99]]),
      resolveScenarioConfig('RAINY_SEASON'),
      true
    );
    expect(ranked).toHaveLength(2);
    expect(ranked[0].rank).toBe(1);
    expect(ranked[0].supplier_id).toBe(2);
    expect(ranked[0].total_score).toBeGreaterThanOrEqual(ranked[1].total_score);
  });
});

describe('computePreferencesFromLogs', () => {
  test('learns speed preference boost and qty bias from warehouse feedback', () => {
    const prefs = computePreferencesFromLogs([
      {
        feature_type: 'REPLENISHMENT',
        user_action: 'MODIFIED',
        recommended_value: '100',
        final_value: '90',
        note: 'Chọn NCC giao nhanh (#2)',
        supplier: { distance_km: 8 },
      },
      {
        feature_type: 'REPLENISHMENT',
        user_action: 'MODIFIED',
        recommended_value: '50',
        final_value: '45',
        note: 'Ưu tiên nội thành giao nhanh',
        supplier: { distance_km: 5 },
      },
    ]);
    expect(prefs.speed_bias).toBeGreaterThan(0);
    expect(prefs.learned_normal_weights.speed).toBeGreaterThan(0.25);
    expect(prefs.order_qty_bias).toBe(0.9);
    expect(prefs.learning_algorithm).toMatch(/Logistic Regression.*L2/);
    expect(typeof prefs.training_loss_bce).toBe('number');
  });
});

describe('evaluateAutonomousDecision', () => {
  test('triggers AUTO_ORDER when stock is critical, no incoming stock, high supplier score & shelf fits', () => {
    const res = evaluateAutonomousDecision({
      currentStock: 2,
      incomingStock: 0,
      dynamicROP: 20,
      daysToStockout: 0.5,
      bestSup: { supplier_name: 'Masan', total_score: 91 },
      seasonal: { role: 'DRY_STOCKPILE' },
      shelfFreeCapacity: 120,
      dailyDemandAdj: 4,
      trendFactor: 1.15,
      suggestedQty: 60,
      isBelowROP: true,
    });
    expect(res.decision_mode).toBe('AUTO_ORDER');
    expect(res.quantity_stance).toBe('BUY_MORE');
  });

  test('triggers HOLD_ORDER when incoming stock already covers dynamic ROP', () => {
    const res = evaluateAutonomousDecision({
      currentStock: 5,
      incomingStock: 30,
      dynamicROP: 25,
      daysToStockout: 1.0,
      bestSup: { supplier_name: 'Masan', total_score: 91 },
      seasonal: { role: 'STANDARD' },
      shelfFreeCapacity: 100,
      dailyDemandAdj: 5,
      suggestedQty: 0,
      isBelowROP: true,
    });
    expect(res.decision_mode).toBe('HOLD_ORDER');
    expect(res.quantity_stance).toBe('BUY_NONE');
  });

  test('triggers RAINY_SEASON 10% buffer AUTO_ORDER of lastImportQty when dry staple stock <= 20%', () => {
    const res = evaluateAutonomousDecision({
      currentStock: 14,
      incomingStock: 0,
      dynamicROP: 35,
      daysToStockout: 1.8,
      bestSup: { supplier_name: 'Masan', total_score: 90 },
      seasonal: { role: 'DRY_STOCKPILE' },
      shelfFreeCapacity: 300,
      dailyDemandAdj: 8,
      suggestedQty: 80,
      isBelowROP: true,
      scenarioKey: 'RAINY_SEASON',
      lastImportQty: 100,
    });
    expect(res.decision_mode).toBe('AUTO_ORDER');
    expect(res.auto_rule).toBe('RAINY_10PCT_BUFFER');
    expect(res.recommended_auto_qty).toBe(10);
  });
});

describe('computeExpiryDiscountRule', () => {
  test('applies 5% discount at 3-month window (~85d) for >= 10-month shelf life products', () => {
    const res = computeExpiryDiscountRule({ days_until_expiry: 85, total_shelf_life_days: 365 });
    expect(res.is_long_shelf_life).toBe(true);
    expect(res.discount_pct).toBe(5);
    expect(res.owner_decide_discount).toBe(false);
  });

  test('delegates discount decision to warehouse owner for < 10-month shelf life products', () => {
    const res = computeExpiryDiscountRule({ days_until_expiry: 25, total_shelf_life_days: 150 });
    expect(res.is_long_shelf_life).toBe(false);
    expect(res.owner_decide_discount).toBe(true);
    expect(res.discount_pct).toBe(0);
  });
});

describe('holtDoubleExpForecast', () => {
  test('selects optimal alpha/beta by minimizing training SSE on trending series', () => {
    const res = holtDoubleExpForecast([2, 3, 4, 5, 6, 7, 8]);
    expect(res.forecast).toBeGreaterThan(7.5);
    expect(res.alpha).toBeGreaterThan(0);
    expect(res.beta).toBeGreaterThan(0);
  });
});

describe('Gemini Domain Training & Physical Guardrails', () => {
  test('buildFewShotExamples extracts domain precedents from feedback logs', () => {
    const text = buildFewShotExamples([
      { feature_type: 'REPLENISHMENT', scenario: 'RAINY_SEASON', user_action: 'MODIFIED', recommended_value: '40', final_value: '38', note: 'Chọn Masan giao nhanh' },
      { feature_type: 'LIQUIDATION', scenario: 'NORMAL', user_action: 'ACCEPTED', recommended_value: '5', final_value: '5', note: 'Giảm 5% mốc 3 tháng' },
    ], 'REPLENISH');
    expect(text).toContain('RAINY_SEASON');
    expect(text).toContain('38');
    expect(text).not.toContain('LIQUIDATION');
  });

  test('applyReplenishmentGuardrails clamps shelf capacity and forces HOLD_ORDER to 0', () => {
    const holdRes = applyReplenishmentGuardrails(
      { suggested_qty: 50, chosen_supplier_name: 'Fake NCC' },
      { decision_mode: 'HOLD_ORDER', suggested_qty: 0, shelf_free_capacity: 100, supplier_name: 'Masan', recommended_suppliers: [{ supplier_name: 'Masan' }] }
    );
    expect(holdRes.suggested_qty).toBe(0);
    expect(holdRes.supplier_name).toBe('Masan');

    const capRes = applyReplenishmentGuardrails(
      { suggested_qty: 500, chosen_supplier_name: 'Masan', confidence: 0.92 },
      { decision_mode: 'SUGGEST_APPROVAL', suggested_qty: 40, shelf_free_capacity: 60, supplier_name: 'Masan', recommended_suppliers: [{ supplier_name: 'Masan' }] }
    );
    expect(capRes.suggested_qty).toBe(60);
    expect(capRes.guardrail_note).toContain('60');
  });

  test('applyExpiryGuardrails enforces OWNER_DECIDE 0% invariant for < 10-month lots', () => {
    const rule = computeExpiryDiscountRule({ days_until_expiry: 20, total_shelf_life_days: 120 });
    const guarded = applyExpiryGuardrails(
      { action_type: 'EMERGENCY_SELL', discount_pct: 35 },
      { days_until_expiry: 20, available_qty: 50, daily_velocity: 0.5, days_needed_to_sell: 100, unit: 'Gói' },
      rule
    );
    expect(guarded.action_type).toBe('OWNER_DECIDE');
    expect(guarded.discount_pct).toBe(0);
    expect(guarded.guardrail_note).toContain('< 10 tháng');
  });
});

const responseCache = require('../utils/responseCache');

describe('responseCache TTL & invalidation', () => {
  test('caches values within TTL and clears cleanly on mutation', async () => {
    responseCache.clearAll();
    let calls = 0;
    const loader = async () => {
      calls += 1;
      return { ok: calls };
    };
    const first = await responseCache.getOrSet('k1', 5000, loader);
    const second = await responseCache.getOrSet('k1', 5000, loader);
    expect(first.ok).toBe(1);
    expect(second.ok).toBe(1);
    expect(calls).toBe(1);

    responseCache.clearAll();
    const third = await responseCache.getOrSet('k1', 5000, loader);
    expect(third.ok).toBe(2);
    expect(calls).toBe(2);
  });
});
