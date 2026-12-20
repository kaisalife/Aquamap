'use strict';

/**
 * 撤离点阵营合并（纯函数，主图与雷达共用）。
 *
 * 上游数据里，同一扇撤离门会被按阵营拆成**两条**，id 完全相同、坐标差几米、
 * faction 一条 pmc 一条 scav。实测（2026-11 的 maps-dump）：
 *   工厂    3号门        scav y=1.59 / pmc y=3.17   （相距 2.4m）
 *   立交桥  铁路撤离点    scav y=19.92 / pmc y=20.92（相距 0.4m）
 *   森林    UN路障       scav y=1.43 / pmc y=1.68  （相距 0.9m）
 *   森林    郊区         pmc y=-9.15 / scav y=-11.15（相距 2.4m）
 *
 * 直接画出来就是两个几乎重叠的标记，一绿一橙；更糟的是两套高度不一样，
 * 其中一条常常落进别的楼层区间 —— 于是同一扇门一个实心一个半透明
 * （用户反馈的"工厂 3号门的撤离点，跟它一个高度也是半透明的"）。
 *
 * 合并规则（保守，只合并上游明确标成同一个点的）：
 *   - id 必须相同；
 *   - 平面距离 <= near（默认 15m，实测最大 2.4m，留足余量但不至于误合两个真门）；
 *   - 阵营互补（pmc + scav，或其中一条已经是 shared）。
 * 合并后 faction='shared'，位置取两点中点，高度也取中点（正好落回地面）。
 */

/** 归一化阵营：只有 scav 算 scav，其它一律 pmc（含空值，和渲染层的默认一致） */
export function factionKind(e) {
  const f = String((e && e.faction) || '').toLowerCase();
  if (f === 'shared' || f === 'pmc/scav' || f === 'pmcscav') return 'shared';
  if (f === 'scav') return 'scav';
  return 'pmc';
}

const num = (v, dflt) => (Number.isFinite(Number(v)) ? Number(v) : dflt);

/**
 * 这个撤离点是不是**真·合作**撤离点（必须 PMC 和 Scav 同时在场才走得了）。
 *
 * 用户 2026-12-10 明确纠正：「双方都能走不是合作！是必须一起走才叫合作」。
 *
 * 上游把两种情况全塞进 `faction: 'shared'`：
 *   ① **双方各自**都能走（All）—— 合并出来的那 8 条（工厂 3号门、立交桥铁路撤离点…）
 *      加上游本来就标 shared 但不带「合作」的 11 条（中心区 Nakatani地下室楼梯、EMERCOM 检查站…）
 *   ② **必须一起**走（co-op）—— 8 条，名字里都带「合作撤离点」/「合作撤离」
 * 原来两者都显示成「合作撤离点」，于是 Scav 玩家找"自己能单独走的门"时，那 19 条全躲在
 * "要两个人"的标签底下 —— 表现就是「中心区 / 立交桥没有 Scav 撤离点吗？」（2026-12-10 用户原话）。
 *
 * 分流方式（用户定稿：「不要『共用撤离点』，只分 scav pmc 合作」）：
 *   ② → `extract_shared`；① **不单独成图例行**，一条标记挂 `extract_pmc` + `alsoGroup: 'extract_scav'`
 *   （任一行开着就画、两行计数都算，见 map-view.js#hiddenByToggle 与 #buildMarkers 的 push()）。
 *   主组 2026-12-10 下午改成 PMC（用户原话：「点开 pmc，scav 的也打开了，而且不算 pmc 的」——
 *   装甲列车这种门 PMC 也能走，PMC 行的条数里必须有它）。所以这里只负责判断"是不是②"。
 *
 * 判定只看名字：上游没有专门的 co-op 字段，而中文名里的「合作」二字是唯一稳定的线索
 * （`co-op` / `coop` 一并认，防止哪天换成英文数据源）。
 *
 * @param {object|null|undefined} e 撤离点
 * @returns {boolean}
 */
export function isCoopExtract(e) {
  return /合作|co-?op/i.test(String((e && e.name) || ''));
}

/**
 * @param {Array} extracts detail.extracts
 * @param {{near?:number}} [opts]
 * @returns {Array} 合并后的新数组（不修改入参）
 */
export function mergeExtractFactions(extracts, opts = {}) {
  const arr = Array.isArray(extracts) ? extracts : [];
  const near = Number.isFinite(opts.near) ? opts.near : 15;
  const near2 = near * near;
  const used = new Set();
  const out = [];

  for (let i = 0; i < arr.length; i++) {
    if (used.has(i)) continue;
    const a = arr[i];
    const pa = a && a.position;
    if (!a || !pa || !a.id) { out.push(a); continue; }

    let partner = -1;
    for (let j = i + 1; j < arr.length; j++) {
      if (used.has(j)) continue;
      const b = arr[j];
      const pb = b && b.position;
      if (!b || !pb) continue;
      // 上游把"同一扇门被拆成两条"有两种写法：
      //  ① id 完全相同（工厂 3号门、立交桥铁路撤离点、森林 UN路障 / 郊区…）
      //  ② **id 不同但名字一样、坐标一模一样**（灯塔「通往海岸线的路」、海岸线「通往海关的路」）
      // 只按 id 配对会漏掉 ②，结果同一扇门画出一绿一橙两个标记 —— 用户反馈的"部分撤离点会显示两边"。
      // 名字相同 + 距离 ≤15m + 阵营互补，三个条件一起才合并，不会误伤两扇真的不同的门。
      const sameKey = (a.id && b.id && a.id === b.id)
        || (a.name && b.name && a.name === b.name);
      if (!sameKey) continue;
      const ka = factionKind(a), kb = factionKind(b);
      // 只有"一 pmc 一 scav"（或其中一条已经是 shared）才算同一扇门
      const pair = (ka === 'pmc' && kb === 'scav') || (ka === 'scav' && kb === 'pmc')
        || (ka === 'shared' && kb !== 'shared') || (kb === 'shared' && ka !== 'shared');
      if (!pair) continue;
      const dx = num(pa.x, 0) - num(pb.x, 0);
      const dz = num(pa.z, 0) - num(pb.z, 0);
      if (dx * dx + dz * dz > near2) continue;
      partner = j;
      break;
    }

    if (partner < 0) { out.push(a); continue; }

    const b = arr[partner];
    used.add(partner);
    const pb = b.position;
    const switches = [...(a.switches || [])];
    for (const s of b.switches || []) {
      if (!switches.some((x) => x && s && x.id === s.id)) switches.push(s);
    }
    const merged = {
      ...a,
      faction: 'shared',
      position: {
        x: (num(pa.x, 0) + num(pb.x, 0)) / 2,
        y: (num(pa.y, 0) + num(pb.y, 0)) / 2,
        z: (num(pa.z, 0) + num(pb.z, 0)) / 2,
      },
      // 门框轮廓保留更完整的那个（点数多的）
      outline: (a.outline || []).length >= (b.outline || []).length ? a.outline : b.outline,
      switches,
      // 撤离点条件（储备站 D-2 拉闸这类）：两条里任意一条带了就保留，别合丢
      condition: a.condition || b.condition || undefined,
      conditionShort: a.conditionShort || b.conditionShort || undefined,
      // 网站阵营口径（用户「scav撤离点数量听它的」）：两条里哪条被网站列进 SCAV/PMC 栏，
      // 合并后就仍算哪边能走 —— 直接沿用 a.siteSides 会把 b 那边的能走标志合丢
      siteSides: (a.siteSides || b.siteSides) ? {
        pmc: Boolean((a.siteSides && a.siteSides.pmc) || (b.siteSides && b.siteSides.pmc)),
        scav: Boolean((a.siteSides && a.siteSides.scav) || (b.siteSides && b.siteSides.scav)),
      } : undefined,
      mergedFactions: [factionKind(a), factionKind(b)],
    };
    // top / bottom 取包络（原来有值才写，避免 undefined -> Infinity）
    const tops = [a.top, b.top].filter((v) => Number.isFinite(Number(v))).map(Number);
    const bottoms = [a.bottom, b.bottom].filter((v) => Number.isFinite(Number(v))).map(Number);
    if (tops.length) merged.top = Math.max(...tops);
    if (bottoms.length) merged.bottom = Math.min(...bottoms);
    out.push(merged);
  }
  return out;
}
