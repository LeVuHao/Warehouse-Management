const { GoogleGenerativeAI } = require('@google/generative-ai');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');

/**
 * Gợi ý đặt hàng bổ sung cá nhân hóa theo Hồ sơ đã học của Kho, Nguồn cung cạnh tranh,
 * Nguồn đầu ra, Tồn đang về & Sức chứa kệ + Rule-based Fallback chịu lỗi.
 */
async function getReplenishmentSuggestions(enrichedProducts, learnedProfile = {}) {
  const computeFallback = () => {
    return enrichedProducts.map((p) => {
      let dynamicReason = p.decision_reason || '';
      if (!dynamicReason) {
        if (p.decision_mode === 'HOLD_ORDER') {
          dynamicReason = `AI tự quyết định hoãn đặt hàng: ${p.incoming_stock > 0 ? `đã có ${p.incoming_stock} ${p.unit} đang giao về kho` : 'khu vực kệ đầy hoặc tiêu thụ chậm'}.`;
        } else if (p.priority === 'urgent') {
          dynamicReason = `Tồn kho nguy cấp (${p.current_stock} ${p.unit}, hết sau ${p.runout_days}d). ${p.quantity_stance_label || 'Đề xuất nhập'} +${p.suggested_qty} ${p.unit} từ ${p.supplier_name} (LT ${p.lead_time_days}d).`;
        } else {
          dynamicReason = `Tồn ${p.current_stock}/${p.min_stock} ${p.unit} (ROP=${p.reorder_point}). ${p.quantity_stance_label || 'Nhập'} +${p.suggested_qty} ${p.unit} từ ${p.supplier_name}.`;
        }
      }

      return {
        product_id: p.product_id,
        product_code: p.product_code,
        product_name: p.product_name,
        unit: p.unit,
        category: p.category,
        current_stock: p.current_stock,
        incoming_stock: p.incoming_stock || 0,
        shelf_free_capacity: p.shelf_free_capacity ?? null,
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
        decision_mode: p.decision_mode || 'SUGGEST_APPROVAL',
        decision_label: p.decision_label || 'AI Đề xuất (Chờ duyệt)',
        quantity_stance: p.quantity_stance || 'BUY_STANDARD',
        quantity_stance_label: p.quantity_stance_label || 'Mua định mức chuẩn',
        decision_reason: p.decision_reason || dynamicReason,
        xai_trace: p.xai_trace || null,
        ai_engine: 'rule-based-fallback',
        reason: dynamicReason,
      };
    });
  };

  if (!process.env.GEMINI_API_KEY) {
    console.log('[AI Replenishment] Chưa cấu hình GEMINI_API_KEY, kích hoạt thuật toán nội bộ.');
    return computeFallback();
  }

  const profileNote = learnedProfile?.learned_summary || 'Chưa có lịch sử hiệu chỉnh trọng số; dùng bộ trọng số cân bằng.';

  const prompt = `
Bạn là Chuyên gia AI Điều phối Kho hàng nội bộ (Warehouse Inventory AI).
KHÔNG tư vấn bán hàng/upsell khách lẻ; chỉ tập trung phân tích: (1) Nên mua nhiều, mua ít hay tự hoãn mua, (2) Chọn nhà cung cấp nào tối ưu theo hồ sơ đã học của kho.

--- HỒ SƠ ĐÃ HỌC TỪ PHẢN HỒI THỦ KHO (PERSONALIZATION) ---
- Chiến lược ưu tiên đã học: ${profileNote}
- Hệ số điều chỉnh lượng đặt học được: ${learnedProfile?.order_qty_bias || 1.0}x
- Trọng số NCC áp dụng: ${JSON.stringify(learnedProfile?.learned_normal_weights || {})}

--- DỮ LIỆU NGUỒN CUNG, ĐẦU RA & SỨC CHỨA KỆ ---
${JSON.stringify(
    enrichedProducts.map((p) => ({
      product_id: p.product_id,
      product_code: p.product_code,
      product_name: p.product_name,
      unit: p.unit,
      current_stock: p.current_stock,
      incoming_stock: p.incoming_stock || 0,
      shelf_free_capacity: p.shelf_free_capacity,
      min_stock: p.min_stock,
      daily_velocity: p.daily_velocity,
      estimated_runout_days: p.runout_days,
      seasonal_role: p.seasonal_badge,
      decision_mode: p.decision_mode,
      quantity_stance: p.quantity_stance_label,
      suggested_qty_by_algo: p.suggested_qty,
      competing_suppliers: (p.recommended_suppliers || []).slice(0, 2).map((s) => ({
        name: s.supplier_name,
        score: s.total_score,
        price: s.contract_price,
        lead_time: s.effective_lead_time,
        qc_pct: s.qc_rate_pct,
      })),
    })),
    null,
    2
  )}

Yêu cầu:
1. Nếu decision_mode là "HOLD_ORDER", giữ suggested_qty = 0 và giải thích vì sao kho hoãn mua (có hàng đang về hoặc kệ đầy/chậm).
2. Với các mặt hàng cần nhập, nêu rõ lý do chọn NCC #1 dựa trên trọng số đã học của kho (giá vs tốc độ vs QC) và giải thích vì sao nên mua nhiều hay mua ít (mùa vụ, tốc độ xuất, chỗ trống kệ).
3. Không bịa tên NCC ngoài danh sách.

Trả về ĐÚNG JSON array (không thêm text ngoài JSON):
[
  {
    "product_id": <số>,
    "suggested_qty": <số nguyên >= 0>,
    "priority": "urgent|high|medium",
    "reason": "<phân tích cá nhân hóa 1-2 câu tập trung vào bài toán kho>"
  }
]`;

  try {
    const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();

    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('Gemini không trả về JSON hợp lệ');

    const aiOutputs = JSON.parse(jsonMatch[0]);

    return enrichedProducts.map((p) => {
      const aiItem = aiOutputs.find((item) => Number(item.product_id) === Number(p.product_id));
      const finalQty =
        p.decision_mode === 'HOLD_ORDER'
          ? 0
          : aiItem?.suggested_qty !== undefined && Number(aiItem.suggested_qty) >= 0
          ? Number(aiItem.suggested_qty)
          : p.suggested_qty;

      return {
        product_id: p.product_id,
        product_code: p.product_code,
        product_name: p.product_name,
        unit: p.unit,
        category: p.category,
        current_stock: p.current_stock,
        incoming_stock: p.incoming_stock || 0,
        shelf_free_capacity: p.shelf_free_capacity ?? null,
        min_stock: p.min_stock,
        suggested_qty: finalQty,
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
        decision_mode: p.decision_mode || 'SUGGEST_APPROVAL',
        decision_label: p.decision_label || 'AI Đề xuất (Chờ duyệt)',
        quantity_stance: p.quantity_stance || 'BUY_STANDARD',
        quantity_stance_label: p.quantity_stance_label || 'Mua định mức chuẩn',
        decision_reason: p.decision_reason || '',
        xai_trace: p.xai_trace || null,
        ai_engine: 'gemini-2.0-flash',
        reason: aiItem?.reason || p.decision_reason || p.baseline_reason,
      };
    });
  } catch (err) {
    console.warn('[AI Replenishment] Gemini API error (fallback to internal algorithm):', err.message);
    return computeFallback();
  }
}

/**
 * Tư vấn xử lý lô cận hạn / quá hạn trong kho (FEFO Liquidation / Return to Supplier / Dispose)
 */
async function getExpiryLiquidationAdvice(enrichedLots) {
  const computeFallbackAdvice = () =>
    enrichedLots.map((lot) => {
      let action_type, discount_pct, reason, urgency;
      const d = lot.days_until_expiry;
      const qty = lot.available_qty;
      const lossRisk = (lot.potential_loss || 0).toLocaleString('vi-VN');

      if (d <= 0) {
        action_type = 'DISPOSE';
        discount_pct = 0;
        urgency = 'CRITICAL';
        reason = `Lô ${lot.batch_code} đã quá hạn sử dụng. Tự động khóa xuất kho và lập phiếu tiêu hủy ${qty} ${lot.unit}.`;
      } else if (d <= 7) {
        action_type = 'EMERGENCY_SELL';
        discount_pct = 40;
        urgency = 'CRITICAL';
        reason = `Còn ${d} ngày đến hạn — cần ${lot.days_needed_to_sell} ngày để xuất hết theo tốc độ ${lot.daily_velocity}/ngày. Xuất thanh lý gấp (-40%) hoặc trả NCC để thu hồi ${lossRisk} đ.`;
      } else if (d <= 15) {
        action_type = 'RETURN_OR_DISCOUNT';
        discount_pct = 30;
        urgency = 'HIGH';
        reason = `Lô ${lot.batch_code} còn ${d} ngày (< ${lot.days_needed_to_sell} ngày cần xuất hết). Ưu tiên lập phiếu trả NCC hoặc xuất giải phóng kho (-30%).`;
      } else {
        action_type = 'PROMOTIONAL_DISCOUNT';
        discount_pct = 15;
        urgency = 'MEDIUM';
        reason = `Lô ${lot.batch_code} còn ${d} ngày với ${qty} ${lot.unit}. Đẩy xuất ưu tiên FEFO sớm (-15%) để giải phóng sức chứa kệ.`;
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
        xai_formula: lot.xai_formula || '',
        urgency,
        action_type,
        discount_pct,
        potential_loss: lot.potential_loss,
        estimated_recovery: Math.round((lot.potential_loss || 0) * (1 - discount_pct / 100)),
        ai_engine: 'rule-based-fallback',
        reason,
      };
    });

  if (!process.env.GEMINI_API_KEY) {
    return computeFallbackAdvice();
  }

  const prompt = `
Bạn là Chuyên gia Quản trị Tồn kho FEFO & Xử lý Hàng cận hạn.
Dưới đây là các lô hàng có chỉ số rủi ro hết hạn cao tại kho (chỉ tư vấn nghiệp vụ kho: Trả NCC, Xuất giải phóng kho FEFO, hoặc Tiêu hủy — KHÔNG tư vấn bán lẻ):

${JSON.stringify(
    enrichedLots.map((l) => ({
      lot_id: l.lot_id,
      product_name: l.product_name,
      batch_code: l.batch_code,
      days_until_expiry: l.days_until_expiry,
      available_qty: l.available_qty,
      daily_velocity: l.daily_velocity,
      days_needed_to_sell: l.days_needed_to_sell,
      seasonal_badge: l.seasonal_badge,
      supplier_name: l.supplier_name,
    })),
    null,
    2
  )}

Trả về ĐÚNG JSON array:
[
  {
    "lot_id": <số>,
    "urgency": "CRITICAL|HIGH|MEDIUM",
    "action_type": "EMERGENCY_SELL|RETURN_OR_DISCOUNT|PROMOTIONAL_DISCOUNT|DISPOSE",
    "discount_pct": <0-50>,
    "reason": "<phân tích nghiệp vụ kho ngắn gọn 1-2 câu>"
  }
]`;

  try {
    const model = genAI.getGenerativeModel({ model: 'gemini-2.0-flash' });
    const result = await model.generateContent(prompt);
    const text = result.response.text().trim();
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('Invalid JSON');

    const aiList = JSON.parse(jsonMatch[0]);
    return enrichedLots.map((lot) => {
      const ai = aiList.find((x) => Number(x.lot_id) === Number(lot.lot_id));
      const disc = ai?.discount_pct !== undefined ? Number(ai.discount_pct) : lot.days_until_expiry <= 7 ? 40 : 25;
      return {
        ...lot,
        urgency: ai?.urgency || lot.risk_level,
        action_type: ai?.action_type || (lot.days_until_expiry <= 0 ? 'DISPOSE' : 'RETURN_OR_DISCOUNT'),
        discount_pct: disc,
        estimated_recovery: Math.round((lot.potential_loss || 0) * (1 - disc / 100)),
        ai_engine: 'gemini-2.0-flash',
        reason: ai?.reason || `Ưu tiên xử lý lô ${lot.batch_code} còn ${lot.days_until_expiry} ngày.`,
      };
    });
  } catch (err) {
    console.warn('[AI Liquidation] Gemini error, fallback:', err.message);
    return computeFallbackAdvice();
  }
}

module.exports = { getReplenishmentSuggestions, getExpiryLiquidationAdvice };
