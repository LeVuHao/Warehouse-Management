/**
 * Script khởi tạo Dữ liệu Demo Chuẩn AI Quản lý Kho Thuần túy (seed_demo_ai.js)
 *  - Toàn bộ 22 SP FMCG thuộc 3 Zones (bỏ tươi sống; HSD tối thiểu 3-4 tháng trở lên).
 *  - Lịch sử nhập nhiều đợt (mốc gần nhất để AI đối chiếu 10% lần nhập gần nhất khi vào Mùa mưa).
 *  - Nhóm hàng cận hạn phân 2 loại tuổi thọ: >= 10 tháng (>= 300d, giảm 5% ở mốc 3 tháng) và < 10 tháng (Chủ kho tự quyết).
 *  - 1 đơn đang về kho PN_IN_TRANSIT_01 (cho BK002) để minh họa AI tự động HOLD_ORDER chống đặt trùng.
 */

const { PrismaClient } = require('@prisma/client');
const ensureStockViews = require('../db/ensureStockViews');
const prisma = new PrismaClient();

async function seedDemoAI() {
  console.log('[START] Seeding Demo AI Warehouse dataset (22 packaged SKUs, 3 zones)...');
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
    throw new Error('Vui lòng chạy `npx prisma db seed` trước để tạo admin, products, suppliers.');
  }

  const admin = users.find((u) => u.role === 'admin') || users[0];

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
        mfg_date: daysFromNow(it.mfgOffset ?? (dateOffset - 20)),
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
        inspected_by: admin.id,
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
        delivery_address: null,
        total_amount: total,
        created_by: admin.id,
        approved_by: admin.id,
        approved_at: daysFromNow(dateOffset),
        note,
        details: { create: detailsData },
      },
    });
  }

  const byCode = new Map(products.map((p) => [p.product_code, p]));
  const pickByCodes = (codes) => codes.map((c) => byCode.get(c)).filter(Boolean);

  // SP thiếu hàng / kích hoạt quy tắc Mùa mưa nhập 10% lần nhập gần nhất (last_import_qty = 100 -> tồn còn <= 20%)
  const rainyAutoBufferTarget = new Map([
    ['TK002', { lastImportQty: 100, targetRemain: 14 }], // Mì Hảo Hảo: lần nhập gần nhất 100, tồn còn 14 -> tự nhập 10!
    ['TK001', { lastImportQty: 80, targetRemain: 12 }],  // Gạo ST25: lần nhập gần nhất 80, tồn còn 12 -> tự nhập 8!
  ]);
  const criticalLowCodes = new Set(['BK001', 'TK003'].filter((c) => byCode.has(c)));

  // Các lô cận hạn minh họa rõ 2 quy tắc:
  //  - HSD >= 10 tháng (>= 300d): BK004 (12 tháng, còn 85d -> giảm 5% = 25.000đ/500k), BK006 (12 tháng, còn 22d -> 15%), TK004 (12 tháng, còn 12d -> 30%)
  //  - HSD < 10 tháng (< 300d): BK007 (5 tháng = 150d, còn 25d -> chủ kho chủ động), BK008 (4 tháng = 120d, còn 18d -> chủ kho chủ động)
  const nearExpiryConfig = new Map([
    ['BK004', { mfgOffset: -275, expOffset: 85, remainQty: 40, slowSales: 2 }],  // Sữa Vinamilk 500k (12 tháng, còn ~3 tháng -> -5% = 25k)
    ['BK006', { mfgOffset: -343, expOffset: 22, remainQty: 50, slowSales: 2 }],  // Aquafina (12 tháng, còn 22 ngày -> -15%)
    ['TK004', { mfgOffset: -353, expOffset: 12, remainQty: 45, slowSales: 2 }],  // Dầu ăn Simply (12 tháng, còn 12 ngày -> -30%)
    ['BK007', { mfgOffset: -125, expOffset: 25, remainQty: 65, slowSales: 3 }],  // Bánh quy Cosy (HSD 5 tháng < 10 tháng, còn 25d -> Chủ kho tự quyết)
    ['BK008', { mfgOffset: -102, expOffset: 18, remainQty: 55, slowSales: 2 }],  // Snack Lays (HSD 4 tháng < 10 tháng, còn 18d -> Chủ kho tự quyết)
  ]);
  const expiredCodes = new Set(['TK008', 'MP006'].filter((c) => byCode.has(c)));

  const lotPool = new Map();

  console.log('1) Importing multi-month stock history with realistic QC & shelf-life profiles...');
  for (const p of products) {
    const supPrimary = p.supplier_prices[0]?.supplier_id || suppliers[0].id;
    const supSecondary = p.supplier_prices[1]?.supplier_id || supPrimary;
    const contractPrice = Number(p.supplier_prices[0]?.contract_price || p.unit_price || 50000);

    let importQty = 150;
    let mfgOffset = -45;
    let expiryOffset = 365; // Mặc định 12 tháng trở lên

    if (rainyAutoBufferTarget.has(p.product_code)) {
      const cfg = rainyAutoBufferTarget.get(p.product_code);
      importQty = cfg.lastImportQty;
      mfgOffset = -40;
      expiryOffset = 320; // tổng vòng đời 360d (12 tháng)
    } else if (criticalLowCodes.has(p.product_code)) {
      importQty = 85;
      mfgOffset = -35;
      expiryOffset = 330;
    } else if (nearExpiryConfig.has(p.product_code)) {
      const cfg = nearExpiryConfig.get(p.product_code);
      importQty = cfg.remainQty + cfg.slowSales;
      mfgOffset = cfg.mfgOffset;
      expiryOffset = cfg.expOffset;
    } else if (expiredCodes.has(p.product_code)) {
      importQty = 20;
      mfgOffset = -370;
      expiryOffset = -5;
    }

    // Lần nhập kỳ trước (~4 tháng trước) cho nhóm đồ khô để có lịch sử đối chiếu thực tế
    if (rainyAutoBufferTarget.has(p.product_code)) {
      await createCompletedImport({
        supplierId: supSecondary,
        dateOffset: -120,
        items: [{ product: p, qty: importQty, price: contractPrice, mfgOffset: -150, expiryOffset: 210 }],
        note: 'Đợt nhập dự trữ 4 tháng trước (lịch sử kho)',
        rejectRatio: 0,
      });
    }

    // Lần nhập gần nhất (NCC chính giá tốt hơn, có tỷ lệ lỗi QC ~6%)
    const r1 = await createCompletedImport({
      supplierId: supPrimary,
      dateOffset: -32,
      items: [{ product: p, qty: importQty, price: contractPrice, mfgOffset, expiryOffset }],
      note: 'Đợt nhập gần nhất từ NCC chính',
      rejectRatio: rainyAutoBufferTarget.has(p.product_code) ? 0 : 0.06,
    });

    const lot1 = r1.details[0];
    lotPool.set(p.id, {
      lotId: lot1.id,
      remaining: lot1.quantity,
      sellPrice: Number(p.unit_price || contractPrice * 1.15),
    });

    // SP ổn định có thêm lô nhập bổ sung từ NCC nội thành (QC 100%, hạn dài >= 12 tháng)
    if (!rainyAutoBufferTarget.has(p.product_code) && !criticalLowCodes.has(p.product_code) && !nearExpiryConfig.has(p.product_code) && !expiredCodes.has(p.product_code)) {
      const price2 = Number(p.supplier_prices[1]?.contract_price || contractPrice * 1.07);
      const isShortLifeCategory = p.product_code === 'BK007' || p.product_code === 'BK008';
      const r2 = await createCompletedImport({
        supplierId: supSecondary,
        dateOffset: -14,
        items: [{
          product: p,
          qty: 90,
          price: price2,
          mfgOffset: -20,
          expiryOffset: isShortLifeCategory ? 130 : 345,
        }],
        note: 'Bổ sung định kỳ từ NCC giao nhanh nội thành',
        rejectRatio: 0,
      });
      lotPool.get(p.id).remaining += r2.details[0].quantity;
    }
  }

  console.log('2) Generating 30-day warehouse export history for WMA + Backtesting...');
  const warehouses = [
    'Đại lý phân phối Quận 10',
    'Đại lý phân phối Quận 3',
    'Kho trung chuyển Thủ Đức',
    'Cửa hàng liên kết Bình Thạnh',
    'Đại lý Phú Nhuận',
  ];

  const dispatchGroups = [
    pickByCodes(['TK002', 'TK001', 'TK007']),
    pickByCodes(['BK001', 'BK002', 'BK003']),
    pickByCodes(['TK003', 'TK005', 'TK006']),
    pickByCodes(['BK005', 'MP001', 'MP003']),
  ].filter((g) => g.length >= 2);

  for (let dayOffset = -29; dayOffset <= -1; dayOffset++) {
    const isRecent7 = dayOffset >= -7;

    for (let bIdx = 0; bIdx < dispatchGroups.length; bIdx++) {
      if ((Math.abs(dayOffset) + bIdx) % 2 !== 0 && !isRecent7) continue;

      const group = dispatchGroups[bIdx];
      const lines = [];
      for (const prod of group) {
        const info = lotPool.get(prod.id);
        if (!info || info.remaining <= 0) continue;

        let qty = isRecent7 ? 2 : 1;
        if (rainyAutoBufferTarget.has(prod.product_code)) {
          const cfg = rainyAutoBufferTarget.get(prod.product_code);
          if (info.remaining <= cfg.targetRemain) continue;
          qty = Math.min(isRecent7 ? 4 : 3, info.remaining - cfg.targetRemain);
        } else if (criticalLowCodes.has(prod.product_code)) {
          if (info.remaining <= 5) continue;
          qty = Math.min(3, info.remaining - 4);
        } else if (nearExpiryConfig.has(prod.product_code)) {
          const cfg = nearExpiryConfig.get(prod.product_code);
          if (info.remaining <= cfg.remainQty) continue;
          qty = 1;
        } else if (info.remaining <= 20) {
          continue;
        }

        if (qty > 0) {
          lines.push({ productId: prod.id, lotId: info.lotId, qty, price: info.sellPrice });
          info.remaining -= qty;
        }
      }

      if (lines.length >= 2) {
        await createCompletedExport({
          dateOffset: dayOffset,
          customerName: warehouses[Math.abs(dayOffset + bIdx) % warehouses.length],
          lines,
          note: `Phiếu xuất kho phân phối ngày ${dayOffset}`,
        });
      }
    }

    const miscLines = [];
    for (const p of products) {
      if (expiredCodes.has(p.product_code) || nearExpiryConfig.has(p.product_code)) continue;
      const info = lotPool.get(p.id);
      if (!info) continue;

      if (rainyAutoBufferTarget.has(p.product_code)) {
        const cfg = rainyAutoBufferTarget.get(p.product_code);
        if (info.remaining > cfg.targetRemain) {
          const take = Math.min(4, info.remaining - cfg.targetRemain);
          miscLines.push({ productId: p.id, lotId: info.lotId, qty: take, price: info.sellPrice });
          info.remaining -= take;
        }
      } else if (criticalLowCodes.has(p.product_code)) {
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
        customerName: warehouses[Math.abs(dayOffset) % warehouses.length],
        lines: miscLines,
        note: `Xuất phân phối bổ sung ngày ${dayOffset}`,
      });
    }
  }

  console.log('3) Seeding 1 active IN_TRANSIT receipt (PN_IN_TRANSIT_01 for HOLD_ORDER) & Learned AI Feedback...');
  const holdTarget = byCode.get('BK002') || products[8];
  if (holdTarget) {
    const holdSup = holdTarget.supplier_prices[0]?.supplier_id || suppliers[0].id;
    const holdPrice = Number(holdTarget.supplier_prices[0]?.contract_price || 168000);
    await prisma.importReceipt.create({
      data: {
        receipt_code: 'PN_IN_TRANSIT_01',
        import_date: daysFromNow(-1),
        supplier_id: holdSup,
        status: 'IN_TRANSIT',
        shipping_started_at: daysFromNow(-1),
        estimated_delivery_days: 1,
        total_amount: 40 * holdPrice,
        note: 'Đơn đang giao về kho (kiểm chứng AI tự động HOLD_ORDER không đặt trùng)',
        created_by: admin.id,
        details: {
          create: [{ product_id: holdTarget.id, quantity: 40, expected_quantity: 40, unit_price: holdPrice }],
        },
      },
    });
  }

  const sampleFeedback = [
    { feature_type: 'REPLENISHMENT', product_id: byCode.get('TK002')?.id || products[1]?.id, supplier_id: suppliers[2]?.id, scenario: 'NORMAL', user_action: 'MODIFIED', recommended_value: '45', final_value: '45', note: 'Chủ kho đổi sang NCC nội thành giao nhanh (#2)', user_id: admin.id },
    { feature_type: 'REPLENISHMENT', product_id: byCode.get('TK001')?.id || products[0]?.id, supplier_id: suppliers[2]?.id, scenario: 'RAINY_SEASON', user_action: 'MODIFIED', recommended_value: '40', final_value: '38', note: 'Ưu tiên NCC giao nhanh nội thành vào mùa mưa', user_id: admin.id },
    { feature_type: 'REPLENISHMENT', product_id: byCode.get('BK001')?.id || products[8]?.id, supplier_id: suppliers[1]?.id, scenario: 'WEEKEND_PEAK', user_action: 'ACCEPTED', recommended_value: '50', final_value: '50', note: 'Chấp nhận khuyến nghị AI Top #1', user_id: admin.id },
    { feature_type: 'LIQUIDATION', product_id: byCode.get('BK004')?.id || products[11]?.id, supplier_id: suppliers[4]?.id, scenario: 'NORMAL', user_action: 'ACCEPTED', recommended_value: '5', final_value: '5', note: 'Duyệt giảm 5% (25.000đ/thùng 500k) cho lô sữa còn ~3 tháng', user_id: admin.id },
    { feature_type: 'LIQUIDATION', product_id: byCode.get('BK007')?.id || products[14]?.id, supplier_id: suppliers[6]?.id, scenario: 'RAINY_SEASON', user_action: 'MODIFIED', recommended_value: '0', final_value: '12', note: 'Hàng bánh quy HSD 5 tháng (< 10 tháng): chủ kho tự chốt giảm 12%', user_id: admin.id },
  ];

  for (const fb of sampleFeedback) {
    await prisma.aiFeedbackLog.create({ data: fb });
  }

  console.log('[OK] Demo AI Warehouse dataset seeded successfully!');
}

seedDemoAI()
  .catch((err) => {
    console.error('[ERROR] seedDemoAI failed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
