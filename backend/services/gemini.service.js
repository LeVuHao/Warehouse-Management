const { GoogleGenerativeAI } = require('@google/generative-ai');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

/**
 * Gợi ý đặt hàng bổ sung thông minh kết hợp Thuật toán Chuỗi cung ứng (ROP, Velocity) & Gemini AI.
 * @param {Array} enrichedProducts - Danh sách SP kèm chỉ số chuỗi cung ứng (tốc độ bán, NCC chuẩn, giá hợp đồng...)
 * @param {Array} importHistory    - Lịch sử nhập hàng gần nhất
 * @returns {Array} Danh sách đề xuất chi tiết
 */
async function getReplenishmentSuggestions(enrichedProducts, importHistory = []) {
  // Chuẩn bị dữ liệu fallback chuẩn chỉnh (không bao giờ gán cứng Masan hay giá giả)
  const computeFallback = () => {
    return enrichedProducts.map((p) => {
      let dynamicReason = '';
      const surgeText = p.surge_active ? ' (Bao gồm +35% dự trữ đón đầu đợt mua sắm cao điểm cuối tuần)' : '';
      if (p.priority === 'urgent') {
        dynamicReason = `Tồn kho cạn kiệt (${p.current_stock} ${p.unit}). Với tốc độ xuất ${p.daily_velocity} ${p.unit}/ngày, dự kiến cạn kho trong ${p.runout_days} ngày. Trong khi NCC ${p.supplier_name} mất ${p.lead_time_days} ngày giao. Cần nhập gấp ${p.suggested_qty} ${p.unit} để tránh đứt gãy chuỗi cung ứng.${surgeText}`;
      } else if (p.priority === 'high') {
        dynamicReason = `Tồn kho thấp hơn mức an toàn (${p.current_stock}/${p.min_stock} ${p.unit}). Tốc độ tiêu thụ ổn định ${p.daily_velocity} ${p.unit}/ngày. Đề xuất nhập ${p.suggested_qty} ${p.unit} từ ${p.supplier_name} để duy trì chu kỳ bán 14 ngày tới.${surgeText}`;
      } else {
        dynamicReason = `Tồn kho tiệm cận điểm đặt hàng lại (ROP = ${p.reorder_point} ${p.unit}). Đề xuất bổ sung dự phòng ${p.suggested_qty} ${p.unit} theo kế hoạch định kỳ.${surgeText}`;
      }

      return {
        product_id: p.product_id,
        product_code: p.product_code,
        product_name: p.product_name,
        unit: p.unit,
        category: p.category,
        current_stock: p.current_stock,
        min_stock: p.min_stock,
        suggested_qty: p.suggested_qty,
        supplier_id: p.supplier_id,
        supplier_name: p.supplier_name,
        estimated_price: p.estimated_price,
        priority: p.priority,
        daily_velocity: p.daily_velocity,
        base_velocity: p.base_velocity,
        runout_days: p.runout_days,
        lead_time_days: p.lead_time_days,
        safety_stock: p.safety_stock,
        reorder_point: p.reorder_point,
        recommended_suppliers: p.recommended_suppliers || [],
        seasonal_role: p.seasonal_role || 'STANDARD',
        seasonal_badge: p.seasonal_badge || 'Ổn định',
        seasonal_advice: p.seasonal_advice || '',
        xai_trace: p.xai_trace || null,
        ai_engine: 'rule-based-fallback',
        reason: dynamicReason,
      };
    });
  };

  // Nếu không có API Key, sử dụng ngay kết quả tính toán thuật toán chuỗi cung ứng
  if (!process.env.GEMINI_API_KEY) {
    console.log('[AI Replenishment] Chưa cấu hình GEMINI_API_KEY, kích hoạt thuật toán Supply Chain nội bộ.');
    return computeFallback();
  }

  const prompt = `
Bạn là Giám đốc Chuỗi cung ứng (Supply Chain Director) hàng đầu tại chuỗi bán lẻ Việt Nam.
Dưới đây là bảng phân tích tồn kho và các chỉ số chuỗi cung ứng thực tế từ cơ sở dữ liệu:

--- DỮ LIỆU SẢN PHẨM & TỒN KHO THỰC TẾ ---
${JSON.stringify(
    enrichedProducts.map((p) => ({
      product_id: p.product_id,
      product_code: p.product_code,
      product_name: p.product_name,
      unit: p.unit,
      current_stock: p.current_stock,
      min_stock: p.min_stock,
      daily_velocity: `${p.daily_velocity} ${p.unit}/ngày`,
      estimated_runout_days: `${p.runout_days} ngày`,
      preferred_supplier: p.supplier_name,
      contract_price: p.estimated_price,
      lead_time_days: `${p.lead_time_days} ngày`,
      suggested_qty_by_algo: p.suggested_qty,
      priority: p.priority,
    })),
    null,
    2
  )}

Yêu cầu chuyên môn:
1. Đánh giá số lượng đặt hàng đề xuất (suggested_qty). Giữ nguyên hoặc điều chỉnh hợp lý dựa trên tốc độ tiêu thụ và thời gian giao hàng.
2. Tuyệt đối giữ đúng nhà cung cấp tương ứng (supplier_name) và đơn giá (estimated_price), không tự bịa nhà cung cấp khác.
3. Viết phân tích lý do (reason) sắc sảo, thuyết phục bằng tiếng Việt chuyên ngành Logistics (nêu rõ số ngày cạn kho, tốc độ bán, rủi ro thiếu hụt).
4. Phân loại mức độ ưu tiên chuẩn xác: urgent (khẩn cấp), high (cao), medium (trung bình).

Trả về ĐÚNG định dạng JSON array sau (không thêm markdown ngoài JSON):
[
  {
    "product_id": <số>,
    "suggested_qty": <số nguyên lượng đặt>,
    "priority": "urgent|high|medium",
    "reason": "<phân tích chuyên sâu 1-2 câu>"
  }
]`;

  try {
    const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();

    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('Gemini không trả về JSON hợp lệ');

    const aiOutputs = JSON.parse(jsonMatch[0]);

    // Hợp nhất kết quả AI với dữ liệu gốc chuẩn xác từ database
    return enrichedProducts.map((p) => {
      const aiItem = aiOutputs.find((item) => Number(item.product_id) === Number(p.product_id));
      return {
        product_id: p.product_id,
        product_code: p.product_code,
        product_name: p.product_name,
        unit: p.unit,
        category: p.category,
        current_stock: p.current_stock,
        min_stock: p.min_stock,
        suggested_qty: aiItem?.suggested_qty && aiItem.suggested_qty > 0 ? Number(aiItem.suggested_qty) : p.suggested_qty,
        supplier_id: p.supplier_id,
        supplier_name: p.supplier_name,
        estimated_price: p.estimated_price,
        priority: aiItem?.priority || p.priority,
        daily_velocity: p.daily_velocity,
        base_velocity: p.base_velocity,
        runout_days: p.runout_days,
        lead_time_days: p.lead_time_days,
        safety_stock: p.safety_stock,
        reorder_point: p.reorder_point,
        recommended_suppliers: p.recommended_suppliers || [],
        seasonal_role: p.seasonal_role || 'STANDARD',
        seasonal_badge: p.seasonal_badge || 'Ổn định',
        seasonal_advice: p.seasonal_advice || '',
        xai_trace: p.xai_trace || null,
        ai_engine: 'gemini-2.0-flash',
        reason: aiItem?.reason || p.baseline_reason,
      };
    });
  } catch (err) {
    console.warn('[AI Replenishment] Gemini API error (fallback to internal algorithm):', err.message);
    return computeFallback();
  }
}

module.exports = { getReplenishmentSuggestions, getExpiryLiquidationAdvice };

/**
 * Gemini AI: Tư vấn kịch bản xả hàng thông minh cho các lô sắp hết hạn.
 * @param {Array} enrichedLots - Danh sách lô hàng có nguy cơ cao kèm chỉ số rủi ro
 * @returns {Array} Danh sách tư vấn hành động theo từng lô
 */
async function getExpiryLiquidationAdvice(enrichedLots) {
  // Fallback thuật toán nội bộ — không cần Gemini API key
  const computeFallbackAdvice = () => enrichedLots.map(lot => {
    let action_type, discount_pct, reason, urgency;
    const d = lot.days_until_expiry;
    const qty = lot.available_qty;
    const lossRisk = (lot.potential_loss || 0).toLocaleString('vi-VN');

    if (d <= 0) {
      action_type = 'DISPOSE';
      discount_pct = 0;
      urgency = 'CRITICAL';
      reason = `Lô hàng ${lot.batch_code} đã quá hạn sử dụng. Lập phiếu tiêu hủy ngay để xử lý ${qty} ${lot.unit} còn tồn, tránh vi phạm vệ sinh an toàn thực phẩm.`;
    } else if (d <= 7) {
      action_type = 'EMERGENCY_SELL';
      discount_pct = 40;
      urgency = 'CRITICAL';
      reason = `Chỉ còn ${d} ngày đến hạn — tốc độ bán hiện tại ${lot.daily_velocity} ${lot.unit}/ngày cần ${lot.days_needed_to_sell} ngày để hết hàng. Áp dụng ngay chiết khấu 40% để thu hồi vốn ${lossRisk} đ, hoặc liên hệ NCC thương lượng đổi trả.`;
    } else if (d <= 15) {
      action_type = 'RETURN_OR_DISCOUNT';
      discount_pct = 30;
      urgency = 'HIGH';
      reason = `Lô ${lot.batch_code} còn ${d} ngày, cần ${lot.days_needed_to_sell} ngày để bán hết với tốc độ ${lot.daily_velocity} ${lot.unit}/ngày. Liên hệ NCC thương lượng đổi trả trước, nếu không thực hiện đề xuất chiết khấu 30% để đẩy nhanh vòng quay.`;
    } else {
      action_type = 'PROMOTIONAL_DISCOUNT';
      discount_pct = 15;
      urgency = 'MEDIUM';
      reason = `Lô ${lot.batch_code} còn ${d} ngày với ${qty} ${lot.unit} tồn kho. Tốc độ bán ${lot.daily_velocity} ${lot.unit}/ngày cần ${lot.days_needed_to_sell} ngày để hết — cần can thiệp sớm. Triển khai chương trình khuyến mãi chiết khấu 15% để tăng tốc độ tiêu thụ.`;
    }

    return {
      lot_id: lot.lot_id,
      product_id: lot.product_id,
      product_code: lot.product_code,
      product_name: lot.product_name,
      batch_code: lot.batch_code,
      supplier_id: lot.supplier_id || null,
      supplier_name: lot.supplier_name || null,
      unit_price: lot.unit_price || 0,
      days_until_expiry: d,
      available_qty: qty,
      unit: lot.unit,
      daily_velocity: lot.daily_velocity,
      days_needed_to_sell: lot.days_needed_to_sell,
      expiry_risk_score: lot.expiry_risk_score,
      risk_level: lot.risk_level,
      seasonal_role: lot.seasonal_role || 'STANDARD',
      seasonal_badge: lot.seasonal_badge || 'Ổn định',
      combo_recommendations: lot.combo_recommendations || [],
      xai_formula: lot.xai_formula || null,
      ai_engine: 'rule-based-fallback',
      action_type,
      discount_pct,
      urgency,
      reason,
      estimated_recovery: discount_pct > 0
        ? parseFloat((qty * lot.unit_price * (1 - discount_pct / 100)).toFixed(0))
        : 0,
      potential_loss: lot.potential_loss,
    };
  });

  if (!process.env.GEMINI_API_KEY) {
    console.log('[AI Liquidation] GEMINI_API_KEY chưa cấu hình, kích hoạt thuật toán nội bộ.');
    return computeFallbackAdvice();
  }

  const prompt = `
Bạn là Chuyên gia Quản lý Hàng hóa (Merchandise Risk Manager) tại tổng kho FMCG Việt Nam.
Dưới đây là danh sách lô hàng có NGUY CƠ HẾT HẠN trước khi bán hết, kèm các chỉ số rủi ro đã được tính toán:

--- DỮ LIỆU LÔ HÀNG CÓ NGUY CƠ ---
${JSON.stringify(enrichedLots.map(l => ({
    lot_id: l.lot_id,
    product_name: l.product_name,
    batch_code: l.batch_code,
    unit: l.unit,
    days_until_expiry: `${l.days_until_expiry} ngày`,
    available_qty: l.available_qty,
    daily_velocity: `${l.daily_velocity} ${l.unit}/ngày`,
    days_needed_to_sell: `${l.days_needed_to_sell} ngày`,
    unit_price: l.unit_price,
    potential_loss_vnd: l.potential_loss,
    risk_level: l.risk_level,
  })), null, 2)}

Nhiệm vụ: Với mỗi lô hàng, hãy đề xuất kịch bản xử lý xả hàng CỤ THỂ nhất:
- Nếu days_until_expiry <= 7: Ưu tiên trả NCC (nếu còn hạn) hoặc chiết khấu 35-45% để thu hồi vốn tối đa.
- Nếu days_until_expiry 8-15: Đề xuất chiết khấu 20-35% kết hợp combo/bundle bán kèm.
- Nếu days_until_expiry 16-30: Đề xuất chương trình khuyến mãi nhẹ 10-20%, đặt ở vị trí trưng bày ưu tiên.
- Chỉ dẫn loại hành động (action_type): EMERGENCY_SELL | RETURN_OR_DISCOUNT | PROMOTIONAL_DISCOUNT | DISPOSE
- Viết reason bằng tiếng Việt chuyên nghiệp Logistics, nêu rõ nguy cơ tài chính và hành động cụ thể.

Trả về ĐÚNG định dạng JSON array (không thêm markdown):
[
  {
    "lot_id": <số>,
    "action_type": "EMERGENCY_SELL | RETURN_OR_DISCOUNT | PROMOTIONAL_DISCOUNT | DISPOSE",
    "discount_pct": <số nguyên 0-50>,
    "urgency": "CRITICAL | HIGH | MEDIUM",
    "reason": "<phân tích 2-3 câu chuyên sâu>"
  }
]`;

  try {
    const { GoogleGenerativeAI } = require('@google/generative-ai');
    const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY);
    const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();

    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('Gemini không trả về JSON hợp lệ');

    const aiOutputs = JSON.parse(jsonMatch[0]);

    return enrichedLots.map(lot => {
      const aiItem = aiOutputs.find(x => Number(x.lot_id) === Number(lot.lot_id));
      const discount = aiItem?.discount_pct ?? (lot.days_until_expiry <= 7 ? 40 : lot.days_until_expiry <= 15 ? 30 : 15);
      return {
        lot_id: lot.lot_id,
        product_id: lot.product_id,
        product_code: lot.product_code,
        product_name: lot.product_name,
        batch_code: lot.batch_code,
        supplier_id: lot.supplier_id || null,
        supplier_name: lot.supplier_name || null,
        unit_price: lot.unit_price || 0,
        days_until_expiry: lot.days_until_expiry,
        available_qty: lot.available_qty,
        unit: lot.unit,
        daily_velocity: lot.daily_velocity,
        days_needed_to_sell: lot.days_needed_to_sell,
        expiry_risk_score: lot.expiry_risk_score,
        risk_level: lot.risk_level,
        seasonal_role: lot.seasonal_role || 'STANDARD',
        seasonal_badge: lot.seasonal_badge || 'Ổn định',
        combo_recommendations: lot.combo_recommendations || [],
        xai_formula: lot.xai_formula || null,
        ai_engine: 'gemini-2.0-flash',
        action_type: aiItem?.action_type || 'PROMOTIONAL_DISCOUNT',
        discount_pct: discount,
        urgency: aiItem?.urgency || lot.risk_level,
        reason: aiItem?.reason || `Lô ${lot.batch_code} cần can thiệp xả hàng để tránh thiệt hại tài chính.`,
        estimated_recovery: parseFloat((lot.available_qty * lot.unit_price * (1 - discount / 100)).toFixed(0)),
        potential_loss: lot.potential_loss,
      };
    });
  } catch (err) {
    console.warn('[AI Liquidation] Gemini API error (fallback to internal):', err.message);
    return computeFallbackAdvice();
  }
}
