/**
 * 「需要拉闸的撤离点」↔「闸」的对应关系。
 *
 * 上游（tarkov.dev / kaedeori）给的东西是这样的：
 *   · `detail.switches[]` —— 闸的**坐标**有（id / name / switchType / position）
 *   · `detail.extracts[].switches[]` —— **永远是空数组**（实测储备站/立交桥/灯塔/中心区全是 `[]`）
 *   · `detail.extracts[].condition` —— 也是空的
 *   · `switches[].activates` —— 偶尔有，但指的是"闸→闸"（D-2 Power Switch → D-2 Door Switch），
 *     不是"闸→撤离点"
 *
 * 所以"哪个闸开哪个撤离点"只能人工补。而且**不能靠名字自动配**：闸名是英文
 * （`Bunker Hermetic Door Power Switch`），撤离点名是中文（`地堡密闭门`），
 * 一张图里闸和撤离点的数量也根本不相等（立交桥 6 个闸 / 9 个撤离点）。
 *
 * 结构：`mapKey -> [{ extract: 撤离点名, switch: 闸名 }]`
 *   · `extract` 必须和 `data/maps-dump.json` 里 `detail.extracts[].name` **一字不差**
 *   · `switch` 必须是同图 `detail.switches[].name` 里存在的名字
 * 两条都由 `test/extract-switch-links.test.js` 逐条校验，写错就红。
 *
 * 渲染：用户点撤离点图标时，`MapView#renderSwitchLink` 从撤离点画一条黄色虚线到闸
 * （用户 2026-11-16："将撤离点和闸之间加一个连线，黄色的虚线就行"）。
 */
import { inferSwitchFor } from './switch-infer.js';

export const EXTRACT_SWITCH_LINKS = {
  // 储备站：两个密闭门撤离点，各有一个电闸。
  // 注意 D-2 有两个闸：`D-2 Power Switch`（总闸，玩家要拉的就是它）和
  // `D-2 Door Switch`（门本身，不用玩家操作）—— 只连总闸。
  reserve: [
    { extract: '地堡密闭门', switch: 'Bunker Hermetic Door Power Switch' },
    { extract: 'D-2', switch: 'D-2 Power Switch' },
  ],
  // 立交桥：安全屋撤离点要拉安全屋的电闸。
  // 另外 `Mall Main Power Switch` / `Object 14 Container Switch` / 两个 Alarms Switch
  // 到底对应哪个撤离点（发电站载具？走私者隧道？）不确定，等用户确认再补 ——
  // 瞎连比不连更坑。
  interchange: [
    { extract: '安全屋撤离点', switch: 'Saferoom Exfil Switch' },
  ],
};

/** 取某张图的全部对应关系（没有就空数组） */
export function switchLinksFor(mapKey) {
  return EXTRACT_SWITCH_LINKS[String(mapKey || '')] || [];
}

/**
 * 查某个撤离点对应的闸（同图、按撤离点名）。
 * @returns {{extract:string, switch:string}|null}
 */
export function switchLinkFor(mapKey, extractName) {
  const name = String(extractName || '').trim();
  if (!name) return null;
  return switchLinksFor(mapKey).find((x) => x.extract === name) || null;
}

/**
 * 直接把「撤离点 → 闸」的连线数据算出来（渲染层要的世界坐标）。
 *
 * @param {string} mapKey 地图 key（detail.key）
 * @param {string} extractName 撤离点名
 * @param {Array} switches detail.switches（闸列表，带 position）
 * @returns {{from:{x:number,z:number}, to:{x:number,z:number}, label:string}|null}
 *   撤离点坐标由调用方补（`from` 这里先留空，见 map-view 的 push 处），
 *   找不到对应闸时返回 null。
 */
export function switchTargetOf(mapKey, extractName, switches, extract) {
  const name = String(extractName || '').trim();
  const list = switches || [];

  // ① 人工表优先（wiki 核对过，最准）
  const link = switchLinkFor(mapKey, name);
  if (link) {
    const sw = list.find((s) => s && s.name === link.switch);
    const pos = sw && sw.position;
    if (pos && Number.isFinite(pos.x) && Number.isFinite(pos.z)) {
      return {
        to: { x: pos.x, z: pos.z, y: pos.y },
        switchName: link.switch,
        source: 'curated',
        label: `${link.switch}（拉闸后 ${name} 可用）`,
      };
    }
  }

  // ② 人工表没登记 -> 从条件文本里推断（见 switch-infer.js）。
  //    只有**高置信度**才用：打平又没距离优势的宁可空着，瞎连一条线比不连更坑。
  const inf = inferSwitchFor(extract || { name }, list);
  if (!inf || !inf.confident) return null;
  const pos = inf.sw && inf.sw.position;
  if (!pos || !Number.isFinite(pos.x) || !Number.isFinite(pos.z)) return null;
  return {
    to: { x: pos.x, z: pos.z, y: pos.y },
    switchName: inf.sw.name,
    source: 'inferred',
    label: `${inf.sw.name}（按撤离条件推断，拉闸后 ${name} 可用）`,
  };
}
