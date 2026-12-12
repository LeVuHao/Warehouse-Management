/**
 * Script khởi tạo Dữ liệu Demo Chuẩn AI Khuyến nghị Thông minh (seed_demo_ai.js)
 * Tạo kịch bản thực tế 100% cho Hội đồng chấm đồ án:
 *  1. Chuỗi lịch sử xuất bán 30 ngày theo các Cặp/Combo thực tế (để Market Basket Recommender học đúng quy luật xuất kèm!).
 *  2. Lịch sử nhập kho với tỷ lệ đạt chuẩn QC khác nhau theo NCC (để Multi-Criteria Supplier Recommender chấm điểm công bằng).
 *  3. 4 lô hàng sắp hết hạn (3, 6, 11, 17 ngày) bán chậm để ExpiryRiskIndex báo CRITICAL / HIGH + gợi ý Combo xả hàng.
 *  4. 2 lô hàng đã quá hạn để demo nút Tiêu hủy.
 *  5. 4 sản phẩm tồn kho thấp / nguy cơ đứt gãy 48h (Thịt heo CP, Mì Hảo Hảo, Bia Tiger, Rau cải ngọt).
 *  6. Mẫu dữ liệu AiFeedbackLog khởi tạo cho vòng lặp phản hồi (Acceptance Rate).
 */

const { PrismaClient } = require('@prisma/client');
const ensureStockViews = require('../db/ensureStockViews');
const prisma = new PrismaClient();

async function seedDemoAI() {
  console.log('[START] Seeding Demo AI Recommender dataset...');
  await ensureStockViews(prisma);

  const users = await prisma.user.findMany();
  const products = await prisma.product.findMany({
    where: { is_active: true },
    include: {
      supplier_prices: {
        where: { supplier: { is_active: true } },
        include: { supplier: true },
        orderBy: { contract_price: 'asc' },
      },
    },
    orderBy: { id: 'asc' },
  });
  const locations = await prisma.location.findMany();
  const suppliers = await prisma.supplier.findMany({ where: { is_active: true } });

  if (!users.length || !products.length || !suppliers.length) {
    throw new Error('Vui lòng chạy `npx prisma db seed` trước để tạo users, products, suppliers.');
  }

  const admin = users.find((u) => u.role === 'admin') || users[0];
  const staff = users.find((u) => u.role === 'staff') || users[0];

  const daysFromNow = (offsetDays) => {
    const d = new Date();
    d.setDate(d.getDate() + offsetDays);
    d.setHours(9, 0, 0, 0);
    return d;
  };

  console.log('Cleaning transaction & feedback tables...');
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE ai_feedback_logs, export_details, export_receipts, import_details, import_receipts RESTART IDENTITY CASCADE;'
  );

  let impSeq = 1;
  let expSeq = 1;
  const codePad = (n) => String(n).padStart(4, '0');

  async function createCompletedImport({ supplierId, dateOffset, items, note, rejectRatio = 0 }) {
    const receiptCode = `PN2612${codePad(impSeq++)}`;
    let total = 0;
    const detailsData = items.map((it, idx) => {
      const p = it.product;
      const loc = locations.find((l) => l.zone === p.category) || locations[0];
      const price = Number(it.price ?? p.supplier_prices[0]?.contract_price ?? p.unit_price ?? 50000);
      const rejected = Math.round(it.qty * rejectRatio);
      const accepted = Math.max(1, it.qty - rejected);
      total += price * accepted;
      return {
        product_id: p.id,
        quantity: accepted,
        expected_quantity: it.qty,
        received_quantity: it.qty,
        accepted_quantity: accepted,
        rejected_quantity: rejected,
        unit_price: price,
        batch_code: it.batchCode || `LOT-${p.product_code}-${impSeq}-${idx + 1}`,
        mfg_date: daysFromNow(dateOffset - 20),
        expiry_date: it.expiryOffset !== null ? daysFromNow(it.expiryOffset) : null,
        location_id: loc?.id || null,
      };
    });

    return prisma.importReceipt.create({
      data: {
        receipt_code: receiptCode,
        import_date: daysFromNow(dateOffset),
        supplier_id: supplierId,
        total_amount: total,
        status: 'COMPLETED',
        created_by: admin.id,
        inspected_by: staff.id,
        inspected_at: daysFromNow(dateOffset),
        completed_by: admin.id,
        completed_at: daysFromNow(dateOffset),
        note,
        details: { create: detailsData },
      },
      include: { details: true },
    });
  }

  async function createCompletedExport({ dateOffset, customerName, lines, note }) {
    const receiptCode = `PX2612${String(expSeq++).padStart(3, '0')}`;
    let total = 0;
    const detailsData = lines.map((ln) => {
      total += ln.price * ln.qty;
      return {
        product_id: ln.productId,
        import_detail_id: ln.lotId,
        quantity: ln.qty,
        selling_price: ln.price,
      };
    });

    return prisma.exportReceipt.create({
      data: {
        receipt_code: receiptCode,
        export_date: daysFromNow(dateOffset),
        reason: 'SELL',
        status: 'COMPLETED',
        customer_name: customerName,
        delivery_address: 'TP. Hồ Chí Minh',
        total_amount: total,
        created_by: staff.id,
        approved_by: admin.id,
        approved_at: daysFromNow(dateOffset),
        note,
        details: { create: detailsData },
      },
    });
  }

  // Tìm các sản phẩm chủ lực theo mã để gán kịch bản chính xác
  const byCode = new Map(products.map((p) => [p.product_code, p]));
  const pickByCodes = (codes) => codes.map((c) => byCode.get(c)).filter(Boolean);

  const criticalLowCodes = new Set(['TS001', 'TK002', 'BK001', 'TS006'].filter((c) => byCode.has(c)));
  const nearExpiryConfig = new Map([
    ['TS002', { expOffset: 3, remainQty: 55, slowSales: 2 }],  // Đùi gà CP - 3 ngày
    ['TS007', { expOffset: 6, remainQty: 45, slowSales: 2 }],  // Xà lách Đà Lạt - 6 ngày
    ['BK007', { expOffset: 11, remainQty: 75, slowSales: 4 }], // Bánh quy Cosy (nhạy ẩm!) - 11 ngày
    ['BK004', { expOffset: 16, remainQty: 60, slowSales: 5 }], // Sữa Vinamilk - 16 ngày
  ]);
  const expiredCodes = new Set(['TS005', 'TK008'].filter((c) => byCode.has(c)));

  const lotPool = new Map();

  console.log('1) Importing stock with multi-supplier QC profiles...');
  for (const p of products) {
    const supPrimary = p.supplier_prices[0]?.supplier_id || suppliers[0].id;
    const supSecondary = p.supplier_prices[1]?.supplier_id || null;
    const contractPrice = Number(p.supplier_prices[0]?.contract_price || p.unit_price || 50000);

    let importQty = 160;
    let expiryOffset = 180;

    if (criticalLowCodes.has(p.product_code)) {
      importQty = 95;
      expiryOffset = 45;
    } else if (nearExpiryConfig.has(p.product_code)) {
      const cfg = nearExpiryConfig.get(p.product_code);
      importQty = cfg.remainQty + cfg.slowSales;
      expiryOffset = cfg.expOffset;
    } else if (expiredCodes.has(p.product_code)) {
      importQty = 20;
      expiryOffset = -4;
    }

    // NCC chính (giá rẻ hơn) có tỷ lệ hàng lỗi nhỏ ~6%
    const r1 = await createCompletedImport({
      supplierId: supPrimary,
      dateOffset: -32,
      items: [{ product: p, qty: importQty, price: contractPrice, expiryOffset }],
      note: 'Nhập đầu kỳ từ NCC chính',
      rejectRatio: 0.06,
    });

    const lot1 = r1.details[0];
    lotPool.set(p.id, {
      lotId: lot1.id,
      remaining: lot1.quantity,
      sellPrice: Number(p.unit_price || contractPrice * 1.15),
    });

    // Với SP thường: nhập thêm 1 lô từ NCC nội thành thứ 2 (QC đạt 100%, chất lượng cao!)
    if (!criticalLowCodes.has(p.product_code) && !nearExpiryConfig.has(p.product_code) && !expiredCodes.has(p.product_code)) {
      const sup2 = supSecondary || supPrimary;
      const price2 = Number(p.supplier_prices[1]?.contract_price || contractPrice * 1.07);
      const r2 = await createCompletedImport({
        supplierId: sup2,
        dateOffset: -12,
        items: [{ product: p, qty: 100, price: price2, expiryOffset: 240 }],
        note: 'Bổ sung định kỳ từ NCC giao nhanh',
        rejectRatio: 0,
      });
      lotPool.get(p.id).remaining += r2.details[0].quantity;
    }
  }

  console.log('2) Generating 30-day co-occurring export bundles for Market Basket + Backtesting...');
  const customers = [
    'Bách Hóa Xanh Quận 10',
    'Bách Hóa Xanh Quận 3',
    'Bách Hóa Xanh Thủ Đức',
    'Bách Hóa Xanh Bình Thạnh',
    'Co.op Food Phú Nhuận',
  ];

  // Các cặp Combo mua kèm thực tế trong siêu thị
  const bundlePairs = [
    pickByCodes(['TS001', 'TK007', 'TS006']), // Thịt ba rọi + Tương ớt Chinsu + Rau cải ngọt
    pickByCodes(['BK001', 'BK008', 'BK002']), // Bia Tiger + Snack Lays + Coca-Cola
    pickByCodes(['TK002', 'TS004', 'TS007']), // Mì Hảo Hảo + Trứng gà + Xà lách
    pickByCodes(['TS002', 'TK007', 'TK004']), // Đùi gà CP + Tương ớt + Dầu ăn
    pickByCodes(['BK004', 'BK007']),          // Sữa Vinamilk + Bánh quy Cosy
    pickByCodes(['TK001', 'TK003', 'TK006']), // Gạo ST25 + Nước mắm + Hạt nêm
  ].filter((g) => g.length >= 2);

  for (let dayOffset = -29; dayOffset <= -1; dayOffset++) {
    const isRecent7 = dayOffset >= -7;

    // Xuất các đơn Combo để thuật toán Market Basket bắt được Support/Confidence/Lift thật!
    for (let bIdx = 0; bIdx < bundlePairs.length; bIdx++) {
      // Đảm bảo mỗi combo xuất hiện nhiều lần trong tháng
      if ((Math.abs(dayOffset) + bIdx) % 2 !== 0 && !isRecent7) continue;

      const bundle = bundlePairs[bIdx];
      const comboLines = [];
      for (const prod of bundle) {
        const info = lotPool.get(prod.id);
        if (!info || info.remaining <= 0) continue;

        let qty = isRecent7 ? 2 : 1;
        if (criticalLowCodes.has(prod.product_code)) {
          // Giữ lại đúng 3-6 đơn vị cho SP nguy cơ 48h!
          if (info.remaining <= 5) continue;
          qty = Math.min(2, info.remaining - 4);
        } else if (nearExpiryConfig.has(prod.product_code)) {
          const cfg = nearExpiryConfig.get(prod.product_code);
          if (info.remaining <= cfg.remainQty) continue;
          qty = 1;
        } else if (info.remaining <= 20) {
          continue;
        }

        if (qty > 0) {
          comboLines.push({ productId: prod.id, lotId: info.lotId, qty, price: info.sellPrice });
          info.remaining -= qty;
        }
      }

      if (comboLines.length >= 2) {
        await createCompletedExport({
          dateOffset: dayOffset,
          customerName: customers[Math.abs(dayOffset + bIdx) % customers.length],
          lines: comboLines,
          note: `Đơn xuất phân phối hỗn hợp ngày ${dayOffset}`,
        });
      }
    }

    // Xuất bổ sung đều cho các SP còn lại để Backtest MAE/MAPE có nhiều mẫu ổn định
    const miscLines = [];
    for (const p of products) {
      if (expiredCodes.has(p.product_code) || nearExpiryConfig.has(p.product_code)) continue;
      const info = lotPool.get(p.id);
      if (!info) continue;

      if (criticalLowCodes.has(p.product_code)) {
        if (info.remaining > 5) {
          const take = Math.min(2, info.remaining - 4);
          miscLines.push({ productId: p.id, lotId: info.lotId, qty: take, price: info.sellPrice });
          info.remaining -= take;
        }
      } else if (info.remaining > 35 && (p.id % 2 === 0 || isRecent7)) {
        const take = isRecent7 ? 2 : 1;
        miscLines.push({ productId: p.id, lotId: info.lotId, qty: take, price: info.sellPrice });
        info.remaining -= take;
      }
    }
    if (miscLines.length > 0) {
      await createCompletedExport({
        dateOffset: dayOffset,
        customerName: customers[Math.abs(dayOffset) % customers.length],
        lines: miscLines,
        note: `Xuất bán lẻ bổ sung ngày ${dayOffset}`,
      });
    }
  }

  console.log('3) Seeding 1 active IN_TRANSIT receipt (to demo HOLD_ORDER anti-duplicate) & Learned AI Feedback...');
  const holdTarget = products.find((p) => p.product_code === 'TS003') || products[2];
  if (holdTarget) {
    const holdSup = holdTarget.supplier_prices[0]?.supplier_id || suppliers[0].id;
    const holdPrice = Number(holdTarget.supplier_prices[0]?.contract_price || 85000);
    await prisma.importReceipt.create({
      data: {
        receipt_code: 'PN_IN_TRANSIT_01',
        import_date: daysFromNow(-1),
        supplier_id: holdSup,
        status: 'IN_TRANSIT',
        shipping_started_at: daysFromNow(-1),
        estimated_delivery_days: 1,
        total_amount: 40 * holdPrice,
        note: 'Đơn đang giao về kho (dùng kiểm chứng AI tự động HOLD_ORDER không đặt trùng)',
        created_by: admin.id,
        details: {
          create: [{ product_id: holdTarget.id, quantity: 40, expected_quantity: 40, unit_price: holdPrice }],
        },
      },
    });
  }

  const sampleFeedback = [
    { feature_type: 'REPLENISHMENT', product_id: products[0]?.id, supplier_id: suppliers[2]?.id, scenario: 'NORMAL', user_action: 'MODIFIED', recommended_value: '45', final_value: '45', note: 'Thủ kho đổi sang NCC nội thành giao nhanh (#2)', user_id: admin.id },
    { feature_type: 'REPLENISHMENT', product_id: products[9]?.id, supplier_id: suppliers[2]?.id, scenario: 'RAINY_SEASON', user_action: 'MODIFIED', recommended_value: '60', final_value: '55', note: 'Chọn NCC giao nhanh nội thành và giảm nhẹ lượng nhập', user_id: admin.id },
    { feature_type: 'REPLENISHMENT', product_id: products[16]?.id, supplier_id: suppliers[1]?.id, scenario: 'WEEKEND_PEAK', user_action: 'ACCEPTED', recommended_value: '50', final_value: '50', note: 'Chấp nhận khuyến nghị AI Top #1', user_id: admin.id },
    { feature_type: 'LIQUIDATION', product_id: products[1]?.id, supplier_id: suppliers[9]?.id, scenario: 'RAINY_SEASON', user_action: 'ACCEPTED', recommended_value: '30', final_value: '30', note: 'Lập phiếu xuất giải phóng FEFO', user_id: admin.id },
    { feature_type: 'SUPPLIER_RANK', product_id: products[0]?.id, supplier_id: suppliers[2]?.id, scenario: 'RAINY_SEASON', user_action: 'ACCEPTED', recommended_value: 'NCC Nội thành (#1)', final_value: 'NCC Nội thành (#1)', note: 'Ưu tiên giao nhanh 1 ngày', user_id: admin.id },
    { feature_type: 'LIQUIDATION', product_id: products[22]?.id, supplier_id: suppliers[6]?.id, scenario: 'RAINY_SEASON', user_action: 'ACCEPTED', recommended_value: '20', final_value: '20', note: 'Đẩy xuất lô bánh dễ ẩm', user_id: admin.id },
  ];

  for (const fb of sampleFeedback) {
    await prisma.aiFeedbackLog.create({ data: fb });
  }

  console.log('[OK] Demo AI Recommender dataset seeded successfully!');
}

seedDemoAI()
  .catch((err) => {
    console.error('[ERROR] seedDemoAI failed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
