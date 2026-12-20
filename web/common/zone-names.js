'use strict';

/**
 * 出生点 / Bot 区域的**可读名**。
 *
 * 数据（maps-dump 的 `detail.spawns[].zoneName`）里绝大部分是游戏内部的 UUID，
 * 剩下 129 个是英文驼峰的内部名，例如森林的 `ZoneStoneBunker`。
 * 直接把它们摆到界面上就是「出生点: ZoneStoneBunker」——玩家看不懂，
 * 而这恰恰是有用信息（森林的 StoneBunker 就是社区说的"邪教地堡"，邪教徒刷新区）。
 *
 * 两条规则：
 *   1. 表里有的用中文名（用户 2026-11-15 问"这附近有个邪教地堡"就是这个点）；
 *   2. UUID / 纯数字的**不显示名字**，只写「出生点」——内部 id 对玩家没有任何意义；
 *      表里没有的英文名去掉 `Zone` 前缀、驼峰拆词，至少比原样好读。
 */

/** 内部 zoneName -> 中文名。按地图分组排，方便以后加。 */
export const ZONE_NAMES = {
  // ── 通用 / 跨图 ──
  ZoneBunker: '地堡',
  ZoneBunkeSniper: '地堡狙击点',
  ZoneStoneBunker: '石制地堡（邪教地堡）',
  ZoneBlockPost: '检查站',
  ZoneCrossRoad: '十字路口',
  ZoneRoad: '公路',
  ZoneTunnel: '隧道',
  ZoneBridge: '桥',
  Zone_Bridge: '桥',
  ZoneBrige: '桥',
  ZoneSnipeBrige: '桥头狙击点',
  ZoneColumn: '石柱',
  ZoneHighRocks: '高岩',
  Zone_Rocks: '岩石区',
  ZoneSandbox: '沙坑',
  ZoneTankSquare: '坦克广场',
  ZoneTrucks: '卡车区',
  ZoneContainers: '集装箱区',
  Zone_Containers: '集装箱区',
  ZoneHouse: '民房',
  ZoneOldHouse: '老房子',
  Zone_OldHouse: '老房子',
  Zone_DestroyedHouse: '废墟房屋',
  ZoneMiniHouse: '小屋',
  ZoneGreenHouses: '绿房子',
  ZoneRedHouse: '红房子',
  ZoneBarrack: '兵营',
  ZoneCenter: '中心区',
  ZoneCenterBot: '中心区',
  ZoneConstruction: '建筑工地',
  ZoneDepo: '机务段',
  ZoneVillage: '村庄',
  Zone_Village: '村庄',
  ZoneStartVillage: '起始村庄',
  ZoneClearVill: '空旷村庄',
  ZoneBrokenVill: '破败村庄',
  ZoneIsland: '岛屿',
  Zone_Island: '岛屿',
  ZoneWade: '涉水点',
  Zone_LongRoad: '长路',
  Zone_Hellicopter: '直升机残骸',
  Zone_Chalet: '别墅',
  ZoneSmuglers: '走私者营地',
  ZoneSubCommand: '地下指挥所',
  ZoneSubStorage: '地下仓库',

  // ── 海关 ──
  ZoneCustoms: '海关区',
  ZoneDormitory: '宿舍楼',
  ZoneGasStation: '加油站',
  ZoneOldAZS: '旧加油站',
  ZoneRailWays: '铁路',
  ZoneRailStrorage: '铁路仓库',
  ZoneScavBase: 'Scav 营地',
  ZoneScavBase2: 'Scav 营地 2',
  ZoneMvd: 'MVD 内务部大楼',
  ZoneGateTowerLeft: '左侧门塔',
  ZoneBusStation: '公交车站',
  ZoneCarShowroom: '汽车展厅',
  ZoneSnipeCarShowroom: '展厅狙击点',
  ZoneSnipeBuilding: '楼房狙击点',
  ZoneSnipeCard: '狙击位（卡点）',
  ZonePTOR1: '前哨 1',
  ZonePTOR2: '前哨 2',
  ZonePassClose: '近道',

  // ── 森林 ──
  ZoneForestSpawn: '森林出生点',
  ZoneForestGasStation: '森林加油站',
  ZoneForestTruck: '森林卡车',
  ZoneWoodCutter: '伐木场',
  ZoneUsecBase: 'USEC 营地',
  ZoneMeteoStation: '气象站',

  // ── 立交桥 ──
  ZoneIDEA: 'IDEA 商场',
  ZoneIDEAPark: 'IDEA 停车场',
  ZoneOLI: 'OLI 超市',
  ZoneGoshan: 'Goshan 超市',

  // ── 街区 ──
  ZoneClimova: '克利莫夫街',
  ZoneConcordia_1: '康科迪亚广场',
  ZoneConcordiaParking: '康科迪亚停车场',
  ZoneCinema: '电影院',
  ZoneSnipeCinema: '影院狙击点',
  ZoneHotel_1: '旅馆 1',
  ZoneHotel_2: '旅馆 2',

  // ── 海岸线 ──
  ZoneSanatorium1: '疗养院 1 区',
  ZoneSanatorium2: '疗养院 2 区',
  Zone_TreatmentBeach: '疗养海滩',
  Zone_TreatmentContainers: '疗养区集装箱',
  Zone_TreatmentRocks: '疗养区岩石',
  ZoneStilo: '斯蒂洛别墅',
  ZoneSnipeStilo: '斯蒂洛狙击点',
  ZoneSW00: '西南出生点 1',
  ZoneSW01: '西南出生点 2',
  ZoneSnipeSW01: '西南狙击点',

  // ── 工厂（Tagilla / Bot 区域）──
  ZoneFactory: '工厂区',
  ZoneFactoryCenter: '工厂中心',
  ZoneFactorySide: '工厂侧翼',
  ZoneTagilla: 'Tagilla 刷新区',
  BotZone: '机器人区域',
  BotZoneGate1: '1 号门区域',
  BotZoneBasement: '地下室',
  BotZoneEngineCenter: '发动机房中心',
  BotZoneEngineHide: '发动机房掩体',
  BotZoneRoom_Eng: '发动机房',
  BotZoneFloor1: '一层',
  BotZoneFloor2: '二层',
  BotZoneFront2: '前区',
  BotZoneInside_t4: '室内区',
  BotZoneKorrDown1: '下层走廊',
  BotZoneKorr_t2: '走廊',
  BotZoneOutside_t3: '室外区',
  BotZoneRoomsFour: '四联房',
  BotZoneStern: '船尾',
  BotZoneSternTop: '船尾上层',

  // ── 灯塔（军事区）──
  Zone1BD1HangarAmbush11: '1 号区 · 机库伏击点',
  Zone1BD1PortAmbush1: '1 号区 · 港口伏击点',
  Zone1ScavEnterStorm7: '1 号区 · Scav 进攻口',
  Zone1ScavMiddleAmbush5: '1 号区 · 中部伏击点',
  Zone1ScavPortStorm6: '1 号区 · 港口进攻口',
  Zone1ScavStoreStorm9: '1 号区 · 仓库进攻口',
  Zone1VSRF1Spawn3: '1 号区 · 俄军出生点',
  Zone1VSRFSnipeRoofPort2: '1 号区 · 港口屋顶狙击点',
  Zone1VSRFStoreAmbush10: '1 号区 · 仓库伏击点',
  Zone2BDPort28: '2 号区 · 港口点',
  Zone2BDPort30: '2 号区 · 港口点',
  Zone2BDPort31: '2 号区 · 港口点',
  Zone2BDPort32: '2 号区 · 港口点',
  Zone2BDWarehouse18: '2 号区 · 仓库',
  Zone2ScavContainers17: '2 号区 · 集装箱',
  Zone2ScavContainers25: '2 号区 · 集装箱',
  Zone2ScavsColumns20: '2 号区 · 石柱',
  Zone2ScavsWarehouse16: '2 号区 · 仓库',
  Zone2VSRFColumns22: '2 号区 · 俄军石柱',
  Zone2VSRFExit33: '2 号区 · 俄军出口',
  Zone2VSRFPassMiddle15: '2 号区 · 俄军中部通道',

  // ── 储备站 ──
  ZonePort: '港口',
  ZonePowerStation: '发电站',
  ZonePowerStationSniper: '发电站狙击点',
  ZoneSnipeStilo2: '狙击点',
};

/** 游戏内部 zone id（UUID 或纯十六进制）：对玩家没有意义，界面上一律不显示 */
const ZONE_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-|^[0-9a-f]{16,}$/i;

/**
 * 把一个 `zoneName` 变成界面上能看的名字。
 * @param {string} raw 数据里的 zoneName
 * @returns {string} 中文名 / 拆好的英文名 / 空串（UUID 这类不该显示的）
 */
export function zoneLabel(raw) {
  let s = String(raw == null ? '' : raw).trim();
  if (!s) return '';
  // 上游 2026-11-17 起在 zoneName 里带了**命名空间前缀**：`daily-boss:BotZone`、
  // `daily-boss:Zone2BDPort28`。不剥掉的话表里查不到、兜底还会把 `daily-boss:`
  // 原样摆到界面上（"出生点: daily-boss:BotZone"），实测把出生点中文名覆盖率
  // 从 99% 拉到 71%。
  const ns = s.match(/^daily-boss:(.+)$/i);
  if (ns) s = ns[1].trim();
  if (ZONE_NAMES[s]) return ZONE_NAMES[s];
  if (ZONE_ID_RE.test(s)) return '';
  // 兜底：去掉 Zone 前缀 + 驼峰拆词（`ZoneSomePlace` -> `Some Place`）
  const plain = s.replace(/^Zone[_]?/i, '').replace(/([a-z])([A-Z])/g, '$1 $2').trim();
  return plain || s;
}
