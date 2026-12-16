const { GoogleGenerativeAI } = require('@google/generative-ai');
const { computeExpiryDiscountRule } = require('./inventoryForecastService');

const genAI = new GoogleGenerativeAI(process.env.GEMINI_API_KEY || '');
const GEMINI_MODEL_CHAIN = [
  process.env.GEMINI_MODEL,
  'gemini-3-flash-preview',
  'gemini-flash-latest',
  'gemini-flash-lite-latest',
].filter(Boolean);

async function generateWithGeminiChain({ systemInstruction, generationConfig, prompt }) {
  let lastErr = null;
  for (const modelName of GEMINI_MODEL_CHAIN) {
    try {
      const model = genAI.getGenerativeModel({
        model: modelName,
        systemInstruction,
        generationConfig,
      });
      const result = await model.generateContent(prompt);
      const text = result.response.text().trim();
      if (text) return { text, modelName };
    } catch (err) {
      lastErr = err;
    }
  }
  throw lastErr || new Error('Không gọi được model Gemini khả dụng');
}

const WAREHOUSE_SYSTEM_INSTRUCTION = `Bạn là Chuyên gia AI Điều phối Tồn kho Nội bộ cho hệ thống Smart WMS (22 SKU đóng gói FMCG, 3 Zones kệ, 9 Nhà cung cấp, mô hình Single-Admin).
NGUYÊN TẮC BẮT BUỘC CỦA KHO:
1. PHẠM VI: Tuyệt đối KHÔNG tư vấn bán hàng lẻ hay marketing upsell; chỉ phân tích bài toán kho: tồn kho, hàng đang về (incoming_stock), sức chứa kệ (shelf_free_capacity), tốc độ xuất (WMA+Trend), điểm đặt hàng lại động (ROP) và chọn nhà cung cấp tối ưu theo bộ trọng số đã học từ ai_feedback_logs.
2. CHỐNG ĐẶT TRÙNG & TRẦN KỆ: Nếu decision_mode là "HOLD_ORDER" thì bắt buộc suggested_qty = 0. Không bao giờ đề xuất vượt quá shelf_free_capacity của Zone.
3. ĐÁNH ĐỔI NHÀ CUNG CẤP: Chọn nhà cung cấp có tên nằm đúng trong danh sách competing_suppliers theo sự cân bằng Giá – Lead Time hiệu dụng – QC – Cự ly và các tiền lệ đã học của chủ kho.
4. MÙA VỤ: Vào Mùa mưa (RAINY_SEASON), nhóm đồ khô tích trữ (DRY_STOCKPILE) ưu tiên giữ đệm 10% lần nhập gần nhất khi tồn <= 20%; nhóm nhạy ẩm (HUMIDITY_SENSITIVE) nhập ít chu kỳ ngắn 5 ngày để tránh ẩm mốc.`;

const FEFO_SYSTEM_INSTRUCTION = `Bạn là Chuyên gia AI Giám sát Hạn dùng FEFO cho hệ thống Smart WMS (hàng đóng gói FMCG vòng đời >= 4 tháng).
NGUYÊN TẮC BẮT BUỘC:
1. Chỉ đề xuất nghiệp vụ kho: Trả NCC (RETURN), Xuất giải phóng FEFO (SELL/DISCOUNT), hoặc Tiêu hủy (DISPOSE). KHÔNG tư vấn bán lẻ.
2. PHÂN TẦNG VÒNG ĐỜI 10 THÁNG (300 ngày = HSD - NSX):
   - Lô hết hạn (days_until_expiry <= 0): bắt buộc action_type = "DISPOSE", discount_pct = 0.
   - Nhóm vòng đời < 10 tháng (< 300 ngày, nhóm bánh quy/snack nhạy ẩm): bắt buộc action_type = "OWNER_DECIDE", discount_pct = 0 để chủ kho tự quyết định % giảm.
   - Nhóm vòng đời >= 10 tháng (>= 300 ngày): còn 31–90 ngày (~3 tháng cuối) ưu tiên giảm nhẹ 5% để xuất sớm; còn <= 30 ngày nâng lên 15% / 30% / 40% hoặc trả NCC.`;

function buildFewShotExamples(feedbackLogs = [], mode = 'REPLENISH') {
  const target = mode === 'LIQUIDATION' ? 'LIQUIDATION' : 'REPLENISH';
  const filtered = (feedbackLogs || [])
    .filter((l) => String(l.feature_type || '').toUpperCase().includes(target))
    .slice(0, 4);

  if (filtered.length === 0) {
    return target === 'REPLENISH'
      ? 'Chưa có tiền lệ chỉnh tay; áp dụng cân bằng trọng số Giá/Tốc độ/QC/Cự ly theo bộ trọng số hiện hành.'
      : 'Chưa có tiền lệ thanh lý; áp dụng chuẩn phân tầng 10 tháng FEFO.';
  }

  return filtered
    .map((l, idx) => {
      const actionLabel = l.user_action || 'ACCEPTED';
      const qtyChange =
        l.recommended_value && l.final_value
          ? ` | Đề xuất=${l.recommended_value} -> Thủ kho chốt=${l.final_value}`
          : '';
      return `Tiền lệ #${idx + 1} [${l.scenario || 'NORMAL'} - ${actionLabel}${qtyChange}]: ${l.note || 'Chấp nhận khuyến nghị chuẩn'}`;
    })
    .join('\n');
}

/**
 * Guardrail vật lý bắt buộc cho kết quả Gemini Bổ sung hàng
 */
function applyReplenishmentGuardrails(aiItem, product) {
  let finalQty = product.suggested_qty;
  let guardrailNote = null;

  if (product.decision_mode === 'HOLD_ORDER') {
    finalQty = 0;
    guardrailNote = 'Guardrail: Khóa lượng đặt = 0 theo trạng thái HOLD_ORDER.';
  } else if (aiItem?.suggested_qty !== undefined && Number.isFinite(Number(aiItem.suggested_qty))) {
    let candidate = Math.max(0, Math.round(Number(aiItem.suggested_qty)));
    if (
      product.shelf_free_capacity !== null &&
      product.shelf_free_capacity !== undefined &&
      candidate > product.shelf_free_capacity
    ) {
      candidate = Math.max(0, product.shelf_free_capacity);
      guardrailNote = `Guardrail: Cắt lượng gợi ý của LLM về trần sức chứa kệ (${candidate}).`;
    }
    if (candidate === 0 && product.suggested_qty > 0 && product.decision_mode !== 'HOLD_ORDER') {
      finalQty = product.suggested_qty;
    } else {
      finalQty = candidate;
    }
  }

  const validSupplierNames = new Set((product.recommended_suppliers || []).map((s) => s.supplier_name));
  const chosenSupplier =
    aiItem?.chosen_supplier_name && validSupplierNames.has(aiItem.chosen_supplier_name)
      ? aiItem.chosen_supplier_name
      : product.supplier_name;

  const steps = Array.isArray(aiItem?.reasoning_steps) && aiItem.reasoning_steps.length > 0
    ? aiItem.reasoning_steps.slice(0, 3).map((s) => String(s))
    : product.xai_trace?.steps?.slice(0, 3) || [];

  const confidence =
    aiItem?.confidence !== undefined && Number.isFinite(Number(aiItem.confidence))
      ? Math.max(0, Math.min(1, Number(aiItem.confidence)))
      : 0.85;

  return {
    suggested_qty: finalQty,
    supplier_name: chosenSupplier,
    reasoning_steps: steps,
    confidence: Number(confidence.toFixed(2)),
    guardrail_note: guardrailNote,
  };
}

/**
 * Guardrail nghiệp vụ bắt buộc cho kết quả Gemini FEFO
 */
function applyExpiryGuardrails(aiItem, lot, rule) {
  let discountPct = rule.discount_pct;
  let actionType = rule.action_type;
  let guardrailNote = null;

  if (Number(lot.days_until_expiry) <= 0) {
    actionType = 'DISPOSE';
    discountPct = 0;
  } else if (rule.owner_decide_discount) {
    actionType = 'OWNER_DECIDE';
    discountPct = 0;
    if (aiItem?.discount_pct && Number(aiItem.discount_pct) > 0) {
      guardrailNote = 'Guardrail: Khóa % = 0 vì vòng đời < 10 tháng do chủ kho tự quyết.';
    }
  } else if (aiItem?.discount_pct !== undefined && Number.isFinite(Number(aiItem.discount_pct))) {
    discountPct = Math.max(0, Math.min(50, Math.round(Number(aiItem.discount_pct))));
    actionType = aiItem?.action_type || rule.action_type;
  }

  const steps = Array.isArray(aiItem?.reasoning_steps) && aiItem.reasoning_steps.length > 0
    ? aiItem.reasoning_steps.slice(0, 3).map((s) => String(s))
    : [
        `Đo vòng đời: Tổng HSD ${rule.shelf_life_months} tháng, còn ${lot.days_until_expiry} ngày.`,
        `Tốc độ xuất ${lot.daily_velocity}/ngày -> Cần ${lot.days_needed_to_sell} ngày để xuất hết ${lot.available_qty} ${lot.unit}.`,
        `Áp dụng chính sách ${rule.policy_label}.`,
      ];

  const confidence =
    aiItem?.confidence !== undefined && Number.isFinite(Number(aiItem.confidence))
      ? Math.max(0, Math.min(1, Number(aiItem.confidence)))
      : 0.88;

  return {
    action_type: actionType,
    discount_pct: discountPct,
    reasoning_steps: steps,
    confidence: Number(confidence.toFixed(2)),
    guardrail_note: guardrailNote,
  };
}

/**
 * Gợi ý đặt hàng bổ sung cá nhân hóa theo Hồ sơ đã học L2, Few-shot từ ai_feedback_logs & Guardrails.
 */
async function getReplenishmentSuggestions(enrichedProducts, learnedProfile = {}, feedbackLogs = []) {
  const fewShotCount = (feedbackLogs || []).filter((l) =>
    String(l.feature_type || '').toUpperCase().includes('REPLENISH')
  ).length;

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
        reasoning_steps: p.xai_trace?.steps?.slice(0, 3) || [],
        confidence: 0.85,
        few_shot_count: fewShotCount,
        guardrail_note: null,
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
  const fewShotText = buildFewShotExamples(feedbackLogs, 'REPLENISH');

  const prompt = `
--- HỒ SƠ HỌC L2 TỪ PHẢN HỒI THỦ KHO ---
- Thuật toán: ${learnedProfile?.learning_algorithm || 'Online Pairwise Logistic Regression + L2'}
- Chiến lược ưu tiên: ${profileNote}
- Hệ số điều chỉnh lượng đặt: ${learnedProfile?.order_qty_bias || 1.0}x
- Trọng số NCC áp dụng: ${JSON.stringify(learnedProfile?.learned_normal_weights || {})}

--- TIỀN LỆ QUYẾT ĐỊNH CỦA CHỦ KHO (DYNAMIC FEW-SHOT TRAINING) ---
${fewShotText}

--- DỮ LIỆU ĐẦU VÀO THỜI GIAN THỰC CỦA KHO ---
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
      dynamic_rop: p.reorder_point,
      estimated_runout_days: p.runout_days,
      seasonal_role: p.seasonal_badge,
      decision_mode: p.decision_mode,
      auto_rule: p.auto_rule || null,
      last_import_qty: p.last_import_qty || 0,
      quantity_stance: p.quantity_stance_label,
      competing_suppliers: (p.recommended_suppliers || []).slice(0, 3).map((s) => ({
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

Hãy tự suy luận theo tiền lệ chủ kho và nguyên tắc kho (không tự bịa NCC ngoài danh sách), trả về ĐÚNG JSON array:
[
  {
    "product_id": <số>,
    "chosen_supplier_name": "<tên NCC chính xác trong competing_suppliers>",
    "suggested_qty": <số nguyên >= 0; nếu HOLD_ORDER bắt buộc 0>,
    "priority": "urgent|high|medium",
    "confidence": <số từ 0.0 đến 1.0>,
    "reasoning_steps": [
      "<Bước 1: Đánh giá tồn + hàng đang về + sức chứa kệ>",
      "<Bước 2: So sánh đánh đổi Giá/Tốc độ/QC giữa các NCC theo hồ sơ kho>",
      "<Bước 3: Chốt lượng đặt theo mùa vụ và quy tắc an toàn>"
    ],
    "reason": "<tóm tắt 1-2 câu sắc gọn cho thủ kho>"
  }
]`;

  try {
    const { text, modelName } = await generateWithGeminiChain({
      systemInstruction: WAREHOUSE_SYSTEM_INSTRUCTION,
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.15,
      },
      prompt,
    });

    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('Gemini không trả về JSON hợp lệ');

    const aiOutputs = JSON.parse(jsonMatch[0]);

    return enrichedProducts.map((p) => {
      const aiItem = aiOutputs.find((item) => Number(item.product_id) === Number(p.product_id));
      const guarded = applyReplenishmentGuardrails(aiItem, p);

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
        suggested_qty: guarded.suggested_qty,
        supplier_id: p.supplier_id,
        supplier_name: guarded.supplier_name,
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
        reasoning_steps: guarded.reasoning_steps,
        confidence: guarded.confidence,
        few_shot_count: fewShotCount,
        guardrail_note: guarded.guardrail_note,
        ai_engine: modelName,
        reason: aiItem?.reason || p.decision_reason || p.baseline_reason,
      };
    });
  } catch (err) {
    console.warn('[AI Replenishment] Gemini API error (fallback to internal algorithm):', err.message);
    return computeFallback();
  }
}

/**
 * Tư vấn xử lý lô cận hạn / quá hạn trong kho (FEFO Liquidation / Return / Dispose)
 * Sử dụng System Instruction + Dynamic Few-Shot + Guardrails phân tầng 10 tháng.
 */
async function getExpiryLiquidationAdvice(enrichedLots, feedbackLogs = []) {
  const fewShotCount = (feedbackLogs || []).filter((l) =>
    String(l.feature_type || '').toUpperCase().includes('LIQUIDATION')
  ).length;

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

      const guarded = applyExpiryGuardrails(null, lot, rule);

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
        action_type: guarded.action_type,
        discount_pct: guarded.discount_pct,
        potential_loss: lot.potential_loss,
        estimated_recovery: Math.round((lot.potential_loss || 0) * (1 - guarded.discount_pct / 100)),
        reasoning_steps: guarded.reasoning_steps,
        confidence: guarded.confidence,
        few_shot_count: fewShotCount,
        guardrail_note: guarded.guardrail_note,
        ai_engine: 'rule-based-fallback',
        reason,
      };
    });

  if (!process.env.GEMINI_API_KEY) {
    return computeFallbackAdvice();
  }

  const fewShotText = buildFewShotExamples(feedbackLogs, 'LIQUIDATION');

  const prompt = `
--- TIỀN LỆ XỬ LÝ CẬN HẠN CỦA CHỦ KHO (DYNAMIC FEW-SHOT TRAINING) ---
${fewShotText}

--- DANH SÁCH LÔ HÀNG CẦN PHÂN TÍCH ---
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
    "discount_pct": <0-50; nếu < 10 tháng bắt buộc 0>,
    "confidence": <0.0-1.0>,
    "reasoning_steps": [
      "<Bước 1: Đánh giá vòng đời >=10t hay <10t và số ngày còn lại>",
      "<Bước 2: So sánh DaysNeeded vs DaysLeft>",
      "<Bước 3: Đề xuất % giảm hoặc Trả NCC thu hồi vốn>"
    ],
    "reason": "<phân tích nghiệp vụ kho ngắn gọn 1-2 câu>"
  }
]`;

  try {
    const { text, modelName } = await generateWithGeminiChain({
      systemInstruction: FEFO_SYSTEM_INSTRUCTION,
      generationConfig: {
        responseMimeType: 'application/json',
        temperature: 0.15,
      },
      prompt,
    });
    const jsonMatch = text.match(/\[[\s\S]*\]/);
    if (!jsonMatch) throw new Error('Invalid JSON');

    const aiList = JSON.parse(jsonMatch[0]);
    return enrichedLots.map((lot) => {
      const ai = aiList.find((x) => Number(x.lot_id) === Number(lot.lot_id));
      const rule = computeExpiryDiscountRule({
        days_until_expiry: lot.days_until_expiry,
        total_shelf_life_days: lot.total_shelf_life_days || 365,
      });
      const guarded = applyExpiryGuardrails(ai, lot, rule);
      return {
        ...lot,
        shelf_life_months: rule.shelf_life_months,
        is_long_shelf_life: rule.is_long_shelf_life,
        owner_decide_discount: rule.owner_decide_discount,
        policy_label: rule.policy_label,
        urgency: ai?.urgency || rule.urgency,
        action_type: guarded.action_type,
        discount_pct: guarded.discount_pct,
        estimated_recovery: Math.round((lot.potential_loss || 0) * (1 - guarded.discount_pct / 100)),
        reasoning_steps: guarded.reasoning_steps,
        confidence: guarded.confidence,
        few_shot_count: fewShotCount,
        guardrail_note: guarded.guardrail_note,
        ai_engine: modelName,
        reason: ai?.reason || `Ưu tiên xử lý lô ${lot.batch_code} còn ${lot.days_until_expiry} ngày.`,
      };
    });
  } catch (err) {
    console.warn('[AI Liquidation] Gemini error, fallback:', err.message);
    return computeFallbackAdvice();
  }
}

module.exports = {
  getReplenishmentSuggestions,
  getExpiryLiquidationAdvice,
  buildFewShotExamples,
  applyReplenishmentGuardrails,
  applyExpiryGuardrails,
};
