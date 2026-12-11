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
} = require('../services/inventoryForecastService');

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
    const humid = getSeasonalProductRole({ category: 'Thực phẩm tươi sống', name: 'Bánh quy bơ' });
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
