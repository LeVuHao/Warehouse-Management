const {
  validateImportItem,
  calculateImportTotal,
  isLowStock,
  isExpiringWithinDays,
} = require('../utils/stockValidation');
const {
  computeExpiryRiskIndex,
  resolveScenarioConfig,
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
  test('maps legacy STORM alias and RAIN_FLOOD properly', () => {
    expect(resolveScenarioConfig('STORM').key).toBe('STORM_CENTRAL');
    expect(resolveScenarioConfig('RAIN_FLOOD').weatherMultiplier).toBe(1.25);
  });
});
