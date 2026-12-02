/**
 * Script khởi tạo Dữ liệu Demo Chuẩn AI (seed_demo_ai.js)
 * Tạo kịch bản thực tế 100% cho Hội đồng chấm đồ án:
 *  1. Chuỗi lịch sử xuất bán 30 ngày liên tục (tăng tốc 7 ngày gần nhất) để WMA + Backtest (MAE/MAPE) hoạt động chuẩn xác.
 *  2. 4 lô hàng sắp hết hạn (2, 5, 10, 18 ngày) bán chậm để ExpiryRiskIndex báo CRITICAL / HIGH.
 *  3. 2 lô hàng đã quá hạn để demo nút Tiêu hủy.
 *  4. 4 sản phẩm tồn kho thấp / nguy cơ đứt gãy 48h (trong đó có SP tươi sống & đồ uống) liên kết đúng NCC trong SupplierProductPrice.
 */

const { PrismaClient } = require('@prisma/client');
const prisma = new PrismaClient();

async function seedDemoAI() {
  console.log('[START] Seeding Demo AI dataset (WMS Intelligent Systems)...');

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

  console.log('Cleaning existing import/export transaction tables...');
  await prisma.$executeRawUnsafe(
    'TRUNCATE TABLE export_details, export_receipts, import_details, import_receipts RESTART IDENTITY CASCADE;'
  );

  let impSeq = 1;
  let expSeq = 1;
  const codePad = (n) => String(n).padStart(4, '0');

  // Helper tạo 1 phiếu nhập COMPLETED theo đúng NCC hợp đồng
  async function createCompletedImport({ supplierId, dateOffset, items, note }) {
    const receiptCode = `PN2612${codePad(impSeq++)}`;
    let total = 0;
    const detailsData = items.map((it, idx) => {
      const p = it.product;
      const loc = locations.find((l) => l.zone === p.category) || locations[0];
      const price = Number(it.price ?? p.supplier_prices[0]?.contract_price ?? p.unit_price ?? 50000);
      total += price * it.qty;
      return {
        product_id: p.id,
        quantity: it.qty,
        expected_quantity: it.qty,
        received_quantity: it.qty,
        accepted_quantity: it.qty,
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

  // Helper tạo 1 phiếu xuất COMPLETED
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

  // Nhóm sản phẩm chính:
  // 0..3: Nguy cơ đứt gãy 48h & tồn thấp (nhu cầu bán đều 30 ngày qua, tồn còn rất ít!)
  // 4..7: Lô cận date 2, 5, 10, 16 ngày + bán chậm => ExpiryRiskIndex CRITICAL / HIGH
  // 8..9: Lô đã quá hạn => tab Đã hết hạn
  // Còn lại: Tồn khỏe mạnh, bán đều 30 ngày qua để Backtesting chính xác!

  const criticalLowStockSet = new Set(products.slice(0, 4).map((p) => p.id));
  const nearExpirySet = new Map([
    [products[4]?.id, { expOffset: 3, remainQty: 65, slowSales: 2 }],  // 3 ngày nữa hết hạn, còn 65, bán 2/30d -> CRITICAL
    [products[5]?.id, { expOffset: 6, remainQty: 55, slowSales: 3 }],  // 6 ngày nữa hết hạn -> CRITICAL
    [products[6]?.id, { expOffset: 11, remainQty: 80, slowSales: 6 }], // 11 ngày -> HIGH
    [products[7]?.id, { expOffset: 17, remainQty: 90, slowSales: 9 }], // 17 ngày -> HIGH/MEDIUM
  ]);
  const expiredSet = new Set([products[8]?.id, products[9]?.id].filter(Boolean));

  const lotPool = new Map(); // product_id -> [{ lotId, remaining, price }]

  console.log('1) Importing baseline & scenario stock per valid supplier...');
  for (const p of products) {
    const supId = p.supplier_prices[0]?.supplier_id || suppliers[0].id;
    const contractPrice = Number(p.supplier_prices[0]?.contract_price || p.unit_price || 50000);

    let importQty = 180;
    let expiryOffset = 180;

    if (criticalLowStockSet.has(p.id)) {
      // Nhập 95, sẽ bán 90 trong 30 ngày qua -> còn 5 (< min_stock 10, DTS ~ 1.5 ngày => ĐỨT GÃY 48H!)
      importQty = 95;
      expiryOffset = 45;
    } else if (nearExpirySet.has(p.id)) {
      const cfg = nearExpirySet.get(p.id);
      importQty = cfg.remainQty + cfg.slowSales;
      expiryOffset = cfg.expOffset;
    } else if (expiredSet.has(p.id)) {
      importQty = 25;
      expiryOffset = -4; // Đã quá hạn 4 ngày
    }

    const receipt = await createCompletedImport({
      supplierId: supId,
      dateOffset: -32,
      items: [{ product: p, qty: importQty, price: contractPrice, expiryOffset }],
      note: 'Nhập hàng đầu kỳ phục vụ vận hành & AI',
    });

    const createdLot = receipt.details[0];
    lotPool.set(p.id, {
      lotId: createdLot.id,
      remaining: importQty,
      sellPrice: Number(p.unit_price || contractPrice * 1.15),
    });

    // Với các SP khỏe mạnh khác, nhập thêm 1 lô mới còn xa hạn
    if (!criticalLowStockSet.has(p.id) && !nearExpirySet.has(p.id) && !expiredSet.has(p.id)) {
      const r2 = await createCompletedImport({
        supplierId: supId,
        dateOffset: -10,
        items: [{ product: p, qty: 120, price: contractPrice, expiryOffset: 240 }],
        note: 'Bổ sung tồn kho định kỳ',
      });
      lotPool.get(p.id).remaining += 120;
      lotPool.get(p.id).lotId2 = r2.details[0].id;
    }
  }

  console.log('2) Generating 30-day realistic export sales for WMA + Backtesting...');
  const customers = [
    'Bách Hóa Xanh Quận 10',
    'Bách Hóa Xanh Quận 3',
    'Bách Hóa Xanh Thủ Đức',
    'Bách Hóa Xanh Bình Thạnh',
    'Co.op Food Phú Nhuận',
  ];

  // Tạo chuỗi bán đều đặn trong 30 ngày qua (ngày -29 đến -1)
  for (let dayOffset = -29; dayOffset <= -1; dayOffset++) {
    const lines = [];
    const isRecent7Days = dayOffset >= -7;

    for (const p of products) {
      if (expiredSet.has(p.id)) continue;

      const info = lotPool.get(p.id);
      if (!info || info.remaining <= 0) continue;

      if (criticalLowStockSet.has(p.id)) {
        // Bán đều mỗi ngày 3 đơn vị trong 30 ngày (tổng ~90), chừa lại 3-6 đơn vị => nguy cơ 48h!
        const take = dayOffset >= -3 && info.remaining <= 5 ? 0 : Math.min(3, Math.max(0, info.remaining - 4));
        if (take > 0) {
          lines.push({ productId: p.id, lotId: info.lotId, qty: take, price: info.sellPrice });
          info.remaining -= take;
        }
      } else if (nearExpirySet.has(p.id)) {
        // Chỉ bán 1 vài đơn vị rải rác (hàng ế -> ExpiryRiskIndex cực cao!)
        const cfg = nearExpirySet.get(p.id);
        if ((dayOffset === -25 || dayOffset === -15 || dayOffset === -5) && info.remaining > cfg.remainQty) {
          const take = Math.min(2, info.remaining - cfg.remainQty);
          if (take > 0) {
            lines.push({ productId: p.id, lotId: info.lotId, qty: take, price: info.sellPrice });
            info.remaining -= take;
          }
        }
      } else if (p.id % 2 === 0 || isRecent7Days) {
        // Sản phẩm ổn định: bán đều 2-4 đv/ngày (nhích nhẹ 7 ngày cuối) để Backtest MAE/MAPE chuẩn xác
        const targetTake = isRecent7Days ? 3 : 2;
        if (info.remaining > 25) {
          lines.push({ productId: p.id, lotId: info.lotId, qty: targetTake, price: info.sellPrice });
          info.remaining -= targetTake;
        }
      }
    }

    if (lines.length > 0) {
      await createCompletedExport({
        dateOffset: dayOffset,
        customerName: customers[Math.abs(dayOffset) % customers.length],
        lines,
        note: `Xuất phân phối bán lẻ ngày ${dayOffset}`,
      });
    }
  }

  console.log('[OK] Demo AI dataset seeded successfully!');
  console.log(' - Critical 48h / Low-stock products:', criticalLowStockSet.size);
  console.log(' - Near-expiry CRITICAL/HIGH lots:', nearExpirySet.size);
  console.log(' - Expired lots ready for dispose test:', expiredSet.size);
}

seedDemoAI()
  .catch((err) => {
    console.error('[ERROR] seedDemoAI failed:', err);
    process.exit(1);
  })
  .finally(() => prisma.$disconnect());
