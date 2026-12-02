import { create } from 'zustand';

export const SCENARIO_CONFIGS = {
  NORMAL: {
    id: 'NORMAL',
    label: 'Ngày thường (Thời tiết ổn định)',
    shortLabel: 'Ổn định (x1.0)',
    icon: 'Sun',
    desc: 'Vận hành tiêu chuẩn theo định mức WMA + ROP động & FEFO. Thời tiết thuận lợi.',
    weatherBriefing:
      'Khu vực Nam Bộ và các tuyến hành lang logistics thời tiết thuận lợi, không có cảnh báo triều cường hay mưa dông lớn. Tuyến vận chuyển lưu thông đúng lịch trình.',
    leadTimeMultiplier: 1.0,
    demandMultiplier: 1.0,
    safetyStockMultiplier: 1.0,
    badgeColor: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30',
    accentColor: 'emerald',
    bannerText: 'Vận hành tiêu chuẩn. Thời tiết ổn định, các tuyến vận tải và nhà cung cấp hoạt động bình thường.',
    suggestedQuestions: [
      'Báo cáo nhanh tồn kho hôm nay',
      'Độ chính xác dự báo AI hiện tại thế nào?',
      'Lô hàng nào sắp hết hạn trong 30 ngày?',
      'Kiểm tra tồn kho bia Tiger & thịt heo CP',
    ],
  },
  RAIN_FLOOD: {
    id: 'RAIN_FLOOD',
    label: 'Mưa lớn & Ngập cục bộ',
    shortLabel: 'Mưa ngập (x1.25)',
    icon: 'CloudRain',
    desc: 'Mưa dông gây ngập cục bộ các tuyến nội đô TP.HCM và cửa ngõ QL1A, giao hàng trễ 0.5–1 ngày.',
    weatherBriefing:
      'Cảnh báo mưa lớn cục bộ: Một số tuyến nội đô TP.HCM và cửa ngõ QL1A xuất hiện ngập úng giờ cao điểm, thời gian giao hàng chậm 0.5–1 ngày. Hệ thống nâng hệ số an toàn x1.25.',
    leadTimeMultiplier: 1.25,
    demandMultiplier: 1.15,
    safetyStockMultiplier: 1.25,
    badgeColor: 'bg-sky-500/10 text-sky-400 border-sky-500/30',
    accentColor: 'sky',
    bannerText:
      '🌧️ CẢNH BÁO MƯA NGẬP CỤC BỘ: Giao thông nội đô và QL1A chậm nhẹ 0.5–1 ngày. Hệ số tồn an toàn nâng x1.25.',
    suggestedQuestions: [
      'Mưa lớn cục bộ ảnh hưởng thế nào đến các tuyến giao hàng?',
      'Mặt hàng nào nguy cơ đứt gãy trong 48h tới?',
      'Báo cáo nhanh tồn kho hôm nay',
    ],
  },
  STORM_CENTRAL: {
    id: 'STORM_CENTRAL',
    label: 'Bão lũ, Triều cường & Sạt lở đèo',
    shortLabel: 'Bão lũ (x1.6)',
    icon: 'CloudLightning',
    desc: 'Mưa bão lớn, triều cường ngập úng Nam Bộ & nguy cơ sạt lở đèo Bảo Lộc. Nguồn cung liên tỉnh trễ 2–3 ngày.',
    weatherBriefing:
      'Cảnh báo thời tiết xấu: Khu vực đang có mưa lớn diện rộng kết hợp triều cường ngập úng tại TP.HCM/Miền Tây; các tuyến đèo Lâm Đồng tiềm ẩn nguy cơ sạt lở. Lead time trễ 2–3 ngày, cần nhập dự phòng gấp.',
    leadTimeMultiplier: 1.6,
    demandMultiplier: 1.25,
    safetyStockMultiplier: 1.6,
    badgeColor: 'bg-amber-500/10 text-amber-400 border-amber-500/30',
    accentColor: 'amber',
    bannerText:
      '⚠️ CẢNH BÁO BÃO LŨ & NGẬP ÚNG: Triều cường Nam Bộ và sạt lở tuyến đèo Lâm Đồng khiến Lead time tăng x1.6. Hệ số an toàn nâng x1.6.',
    suggestedQuestions: [
      'Thời tiết bão lũ ngập úng ảnh hưởng thế nào đến các tuyến giao hàng?',
      'Mặt hàng nào nguy cơ đứt gãy trong 48h tới?',
      'Lô hàng nào sắp hết hạn trong 30 ngày?',
    ],
  },
  WEEKEND_PEAK: {
    id: 'WEEKEND_PEAK',
    label: 'Cao điểm Cuối tuần & Lễ hội',
    shortLabel: 'Cuối tuần (x1.35)',
    icon: 'Sparkles',
    desc: 'Sức mua bia, nước ngọt, thực phẩm tươi sống dự kiến tăng vọt +35% đến +50%.',
    weatherBriefing:
      'Dự báo cuối tuần thời tiết đẹp, thuận lợi cho hoạt động mua sắm gia đình. Nhu cầu tiêu thụ bia, nước giải khát và thực phẩm tươi sống dự kiến tăng đột biến +35% – 50%.',
    leadTimeMultiplier: 1.1,
    demandMultiplier: 1.35,
    safetyStockMultiplier: 1.3,
    badgeColor: 'bg-purple-500/10 text-purple-400 border-purple-500/30',
    accentColor: 'purple',
    bannerText:
      '🎉 CAO ĐIỂM CUỐI TUẦN: Sức mua đồ uống & thực phẩm tươi tăng mạnh. Hệ thống tự động đẩy ROP theo hệ số +35%.',
    suggestedQuestions: [
      'Mặt hàng nào nguy cơ đứt gãy trong 48h tới?',
      'Tồn kho bia Tiger và thịt heo CP thế nào?',
      'Độ chính xác dự báo AI hiện tại thế nào?',
    ],
  },
};

export const useScenarioStore = create((set) => ({
  currentScenario: 'NORMAL',
  config: SCENARIO_CONFIGS.NORMAL,

  setScenario: (scenarioKey) => {
    const validKey = SCENARIO_CONFIGS[scenarioKey] ? scenarioKey : 'NORMAL';
    if (typeof window !== 'undefined') {
      localStorage.setItem('wms_active_scenario', validKey);
      window.dispatchEvent(new CustomEvent('wms:scenario_changed', { detail: { scenario: validKey } }));
    }
    set({
      currentScenario: validKey,
      config: SCENARIO_CONFIGS[validKey],
    });
  },

  initFromStorage: () => {
    if (typeof window === 'undefined') return;
    const saved = localStorage.getItem('wms_active_scenario');
    if (saved && SCENARIO_CONFIGS[saved]) {
      set({
        currentScenario: saved,
        config: SCENARIO_CONFIGS[saved],
      });
    }
  },
}));
