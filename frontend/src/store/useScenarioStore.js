import { create } from 'zustand';

export const SCENARIO_CONFIGS = {
  NORMAL: {
    id: 'NORMAL',
    label: 'Ngày thường (Ổn định)',
    shortLabel: 'Ổn định (x1.0)',
    icon: 'Sun',
    desc: 'Vận hành tiêu chuẩn theo mô hình WMA + Dynamic ROP, xếp hạng NCC và xuất FEFO.',
    weatherBriefing:
      'Thời tiết ổn định, kho bảo quản khô ráo và các tuyến giao nhận từ nhà cung cấp đúng lịch trình.',
    leadTimeMultiplier: 1.0,
    demandMultiplier: 1.0,
    safetyStockMultiplier: 1.0,
    badgeColor: 'bg-emerald-500/10 text-emerald-400 border-emerald-500/30',
    accentColor: 'emerald',
    bannerText: 'Vận hành tiêu chuẩn. Điều kiện bảo quản khô ráo, chuỗi cung ứng hoạt động ổn định.',
    suggestedQuestions: [
      'Báo cáo nhanh tồn kho hôm nay',
      'Độ chính xác dự báo AI hiện tại thế nào?',
      'Lô hàng nào sắp hết hạn trong 30 ngày?',
      'Mặt hàng nào nguy cơ thiếu trong 48h tới?',
    ],
  },
  RAINY_SEASON: {
    id: 'RAINY_SEASON',
    label: 'Mùa mưa & Độ ẩm cao',
    shortLabel: 'Mùa mưa (+20%)',
    icon: 'CloudRain',
    desc: 'Tăng nhẹ dự phòng (+20%) cho đồ khô tích trữ; nhắc đẩy bán/giảm giá 10–15% nhóm bánh kẹo, tươi sống nhạy độ ẩm.',
    weatherBriefing:
      'Đang trong giai đoạn Mùa mưa & Độ ẩm cao: Hệ thống khuyến nghị nhập dự phòng nhẹ (+20%) đồ khô tích trữ, đồng thời đẩy bán sớm hàng nhạy độ ẩm hoặc cận date.',
    leadTimeMultiplier: 1.2,
    demandMultiplier: 1.05,
    safetyStockMultiplier: 1.2,
    badgeColor: 'bg-sky-500/10 text-sky-400 border-sky-500/30',
    accentColor: 'sky',
    bannerText:
      '🌧️ KỊCH BẢN MÙA MƯA & ĐỘ ẨM CAO: Tăng dự phòng nhẹ (+20%) cho đồ khô & nhắc đẩy bán sớm nhóm hàng nhạy độ ẩm.',
    suggestedQuestions: [
      'Mùa mưa & độ ẩm cao ảnh hưởng gì đến chiến lược nhập/xả hàng?',
      'Mặt hàng nào cần nhập bổ sung trong 48h tới?',
      'Lô hàng nào sắp hết hạn cần đẩy bán sớm?',
    ],
  },
  WEEKEND_PEAK: {
    id: 'WEEKEND_PEAK',
    label: 'Cao điểm Cuối tuần & Lễ hội',
    shortLabel: 'Cuối tuần (+35%)',
    icon: 'Sparkles',
    desc: 'Sức mua đồ uống, thực phẩm tươi và hàng tiêu dùng dự kiến tăng +35% cuối tuần.',
    weatherBriefing:
      'Dự báo cuối tuần thời tiết thuận lợi cho mua sắm gia đình. Nhu cầu bia, nước giải khát và thực phẩm tươi sống tăng khoảng +35%.',
    leadTimeMultiplier: 1.05,
    demandMultiplier: 1.35,
    safetyStockMultiplier: 1.25,
    badgeColor: 'bg-purple-500/10 text-purple-400 border-purple-500/30',
    accentColor: 'purple',
    bannerText:
      '🎉 CAO ĐIỂM CUỐI TUẦN: Sức mua đồ uống & thực phẩm tươi tăng mạnh. Hệ thống tự động nâng ROP +35%.',
    suggestedQuestions: [
      'Mặt hàng nào nguy cơ thiếu trong 48h tới?',
      'Nhà cung cấp nào được AI chấm điểm cao nhất hôm nay?',
      'Độ chính xác dự báo AI hiện tại thế nào?',
    ],
  },
};

const LEGACY_SCENARIO_MAP = {
  STORM_CENTRAL: 'RAINY_SEASON',
  RAIN_FLOOD: 'RAINY_SEASON',
  STORM: 'RAINY_SEASON',
};

export const useScenarioStore = create((set) => ({
  currentScenario: 'NORMAL',
  config: SCENARIO_CONFIGS.NORMAL,

  setScenario: (scenarioKey) => {
    const mappedKey = LEGACY_SCENARIO_MAP[scenarioKey] || scenarioKey;
    const validKey = SCENARIO_CONFIGS[mappedKey] ? mappedKey : 'NORMAL';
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
    const rawSaved = localStorage.getItem('wms_active_scenario');
    const mapped = LEGACY_SCENARIO_MAP[rawSaved] || rawSaved;
    if (mapped && SCENARIO_CONFIGS[mapped]) {
      if (mapped !== rawSaved) {
        localStorage.setItem('wms_active_scenario', mapped);
      }
      set({
        currentScenario: mapped,
        config: SCENARIO_CONFIGS[mapped],
      });
    }
  },
}));
