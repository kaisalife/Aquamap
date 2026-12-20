/**
 * "这扇锁的钥匙关联可信吗" —— 渲染层与主进程共用同一条判据。
 *
 * 为什么要单独一个模块：`src/key-usage.js` 用这条判据算「用途」（主进程，CommonJS），
 * `renderer/common/map-view.js` 用它决定**要不要在地图上画这颗钥匙图标**（渲染层，ESM）。
 * 两边一旦不一致，就会出现"用途只写 6 处、地图上却在立交桥画了 13 颗"这种自相矛盾
 * （用户 2026-11-11 就是照这个发现的：工厂紧急出口钥匙开不了立交桥的车尾箱）。
 * `test/key-usage.test.js` 里有一条断言盯着两边的正则必须逐字一致。
 *
 * 数据背景（上游 maps-dump 的 `detail.locks`）：
 *   - 门锁（door）251 条，钥匙关联准确（200 把不同的钥匙），一律采信；
 *   - 车尾箱（trunk）43 条，`key` 字段是**按索引错位填的**：工厂紧急出口钥匙被挂到
 *     5 张图 30 个车尾箱上、USEC灯塔二号保险箱钥匙 6 个、USEC灯塔一号 1 个……
 *     只有名字里明确是车辆钥匙的（SMW / Merin / 快递车 / 卡车驾驶室 / 车钥匙 / 后备箱）
 *     才可能是真的。
 */

/** 名字像"车辆钥匙"的才采信车尾箱关联（和 src/key-usage.js 的 VEHICLE_KEY_RE 逐字一致） */
export const VEHICLE_KEY_RE = /(车钥匙|后备箱|卡车|轿车|货车|越野车|快递车|驾驶室|SMW|Merin)/i;

/**
 * 保险箱 / 箱子类钥匙：上游把它们的锁点标成 `trunk`，但那是容器不是车尾箱
 * （USEC 小屋保险箱、别墅保险箱……）。名字带保险/箱子的要放行，否则
 * 「USEC灯塔二号保险箱钥匙」在度假村/街区那几处图标全没了
 * （用户 2026-12-06）。和 src/key-usage.js 的 SAFE_KEY_RE 逐字一致。
 */
export const SAFE_KEY_RE = /(保险箱|保险柜|储物箱|箱子|行李箱|safe|case|stash)/i;

/**
 * 钥匙名里出现的地图关键词 -> 该图 key（和 src/key-usage.js 的 KEY_NAME_MAP_HINTS 逐字一致）。
 *
 * 用来挡"名字点名了某张图、锁却挂在别的图"的错挂。实测（用户 2026-11-15）：
 * 海关坐标 198.9, -1.8, -146.2 那扇 `door` 锁挂的是**工厂紧急出口钥匙**，
 * 而这把钥匙只开工厂的门 —— 上游 door 也有错挂，光靠"门锁一律信"挡不住。
 */
export const KEY_NAME_MAP_HINTS = [
  [/工厂/, 'factory'],
  [/海关/, 'customs'],
  [/森林/, 'woods'],
  [/立交桥/, 'interchange'],
  [/街区/, 'streets-of-tarkov'],
  [/海岸线/, 'shoreline'],
  [/实验室/, 'the-lab'],
  [/储备站/, 'reserve'],
  [/灯塔/, 'lighthouse'],
  [/中心区/, 'ground-zero'],
  [/码头/, 'terminal'],
  [/破冰船/, 'icebreaker'],
  [/迷宫/, 'the-labyrinth'],
];

/**
 * 这条锁的钥匙关联能不能采信。
 * @param {string} lockType door / trunk / …
 * @param {string} keyName 钥匙名
 * @param {string} [mapKey] 锁所在图的 key（给了才做"名称-地图一致性"检查）
 */
export function trustLockKey(lockType, keyName, mapKey) {
  const name = String(keyName || '');
  const isTrunk = String(lockType) === 'trunk';
  const isSafe = SAFE_KEY_RE.test(name);
  // 保险箱/箱子被上游错标成 trunk：名称里的地名不做一致性检查（同上）
  if (mapKey && !(isTrunk && isSafe)) {
    for (const [re, key] of KEY_NAME_MAP_HINTS) {
      if (re.test(name) && String(mapKey) !== key) return false;
    }
  }
  if (!isTrunk) return true;
  return VEHICLE_KEY_RE.test(name) || isSafe;
}
