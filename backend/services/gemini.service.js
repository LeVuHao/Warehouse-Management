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
        last_import_qty: p.last_import_qty || 0,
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
      auto_rule: p.auto_rule || null,
      last_import_qty: p.last_import_qty || 0,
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
        last_import_qty: p.last_import_qty || 0,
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

const { computeExpiryDiscountRule } = require('./inventoryForecastService');

/**
 * Tư vấn xử lý lô cận hạn / quá hạn trong kho (FEFO Liquidation / Return to Supplier / Dispose)
 * Phân tách rõ theo Tổng vòng đời HSD:
 *  - HSD >= 10 tháng (>= 300d): còn 31-90d (3 tháng) -> giảm 5%; 16-30d -> 15%; 8-15d -> 30%; 1-7d -> 40%
 *  - HSD < 10 tháng (< 300d): nhóm nhạy cảm -> Chủ kho chủ động quyết định % giảm
 */
async function getExpiryLiquidationAdvice(enrichedLots) {
  const computeFallbackAdvice = () =>
    enrichedLots.map((lot) => {
      let reason;
      const d = lot.days_until_expiry;
      const qty = lot.available_qty;
      const lossRisk = (lot.potential_loss || 0).toLocaleString('vi-VN');
      const rule = computeExpiryDiscountRule({
        days_until_expiry: d,
        total_shelf_life_days: lot.total_shelf_life_days || 365,
      });

      if (rule.action_type === 'DISPOSE') {
        reason = `Lô ${lot.batch_code} đã quá hạn sử dụng. Tự động khóa xuất kho và lập phiếu tiêu hủy ${qty} ${lot.unit}.`;
      } else if (rule.owner_decide_discount) {
        reason = `Lô ${lot.batch_code} có tổng HSD ${rule.shelf_life_months} tháng (< 10 tháng), còn ${d} ngày. Nhóm nhạy cảm: để chủ kho chủ động quyết định % giảm giá hoặc xuất trả NCC.`;
      } else if (rule.action_type === 'EARLY_DISCOUNT_5') {
        const savedPerUnit = Math.round(Number(lot.unit_price || 0) * 0.05).toLocaleString('vi-VN');
        reason = `Lô ${lot.batch_code} (HSD ≥ 10 tháng) còn ${d} ngày (~3 tháng cuối). AI tự đề xuất giảm nhẹ 5% (-${savedPerUnit} đ/${lot.unit}) để đẩy xuất FEFO sớm; chủ kho có thể chỉnh tay thêm.`;
      } else {
        reason = `Lô ${lot.batch_code} (HSD ≥ 10 tháng) còn ${d} ngày — cần ${lot.days_needed_to_sell} ngày để xuất hết. Đề xuất giảm ${rule.discount_pct}% hoặc trả NCC để thu hồi ${lossRisk} đ.`;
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
        total_shelf_life_days: lot.total_shelf_life_days || 365,
        shelf_life_months: rule.shelf_life_months,
        is_long_shelf_life: rule.is_long_shelf_life,
        owner_decide_discount: rule.owner_decide_discount,
        policy_label: rule.policy_label,
        available_qty: qty,
        unit: lot.unit,
        daily_velocity: lot.daily_velocity,
        days_needed_to_sell: lot.days_needed_to_sell,
        expiry_risk_score: lot.expiry_risk_score,
        risk_level: lot.risk_level,
        seasonal_role: lot.seasonal_role || 'STANDARD',
        seasonal_badge: lot.seasonal_badge || 'Ổn định',
        xai_formula: lot.xai_formula || '',
        urgency: rule.urgency,
        action_type: rule.action_type,
        discount_pct: rule.discount_pct,
        potential_loss: lot.potential_loss,
        estimated_recovery: Math.round((lot.potential_loss || 0) * (1 - rule.discount_pct / 100)),
        ai_engine: 'rule-based-fallback',
        reason,
      };
    });

  if (!process.env.GEMINI_API_KEY) {
    return computeFallbackAdvice();
  }

  const prompt = `
Bạn là Chuyên gia Quản trị Tồn kho FEFO & Xử lý Hàng cận hạn.
Quy tắc chính sách của kho:
- Chỉ tư vấn nghiệp vụ kho (Trả NCC, Xuất giải phóng kho FEFO, hoặc Tiêu hủy — KHÔNG tư vấn bán lẻ).
- Hàng có tổng HSD >= 10 tháng (>= 300 ngày): khi còn 31-90 ngày (3 tháng cuối) ưu tiên giảm nhẹ 5% để xuất sớm; còn <= 30d tăng lên 15% / 30% / 40%.
- Hàng có tổng HSD < 10 tháng (< 300 ngày): đặt action_type = "OWNER_DECIDE", discount_pct = 0 để chủ kho chủ động quyết định mức giảm phù hợp.

${JSON.stringify(
    enrichedLots.map((l) => {
      const rule = computeExpiryDiscountRule({
        days_until_expiry: l.days_until_expiry,
        total_shelf_life_days: l.total_shelf_life_days || 365,
      });
      return {
        lot_id: l.lot_id,
        product_name: l.product_name,
        batch_code: l.batch_code,
        unit_price: l.unit_price,
        days_until_expiry: l.days_until_expiry,
        total_shelf_life_days: l.total_shelf_life_days || 365,
        shelf_life_months: rule.shelf_life_months,
        is_long_shelf_life: rule.is_long_shelf_life,
        suggested_policy_discount_pct: rule.discount_pct,
        available_qty: l.available_qty,
        daily_velocity: l.daily_velocity,
        days_needed_to_sell: l.days_needed_to_sell,
        supplier_name: l.supplier_name,
      };
    }),
    null,
    2
  )}

Trả về ĐÚNG JSON array:
[
  {
    "lot_id": <số>,
    "urgency": "CRITICAL|HIGH|MEDIUM",
    "action_type": "EARLY_DISCOUNT_5|OWNER_DECIDE|EMERGENCY_SELL|RETURN_OR_DISCOUNT|PROMOTIONAL_DISCOUNT|DISPOSE",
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
      const rule = computeExpiryDiscountRule({
        days_until_expiry: lot.days_until_expiry,
        total_shelf_life_days: lot.total_shelf_life_days || 365,
      });
      const disc = rule.owner_decide_discount
        ? 0
        : ai?.discount_pct !== undefined
        ? Number(ai.discount_pct)
        : rule.discount_pct;
      return {
        ...lot,
        shelf_life_months: rule.shelf_life_months,
        is_long_shelf_life: rule.is_long_shelf_life,
        owner_decide_discount: rule.owner_decide_discount,
        policy_label: rule.policy_label,
        urgency: ai?.urgency || rule.urgency,
        action_type: rule.owner_decide_discount ? 'OWNER_DECIDE' : (ai?.action_type || rule.action_type),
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
