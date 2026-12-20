//! 转生（Prestige）检测：Electron 版 `src/prestige.js` 的 Rust 移植（纯逻辑，不碰 IO）。
//!
//! 为什么单独一个模块：原料（`questlog::QuestEvent`）已经在 questlog.rs 里，
//! 判定本身只看"某模式下的全部任务事件"，做成纯函数才能单测；questlog.rs 只留一行接线。
//!
//! 判定条件（对齐 JS，JS 注释里写了用户原话与日期）：
//!   - 同一个模式下**任何任务**被重新接取都算候选，不再局限于六个新手任务（2026-11-22 放宽）；
//!   - 但**失败后重新接取不算转生**（2026-11-23）—— 只有"两次接取之间既没完成也没失败"，
//!     才说明上一世的东西凭空没了；
//!   - 几个"失败了会重接、而且重接很常见"的任务整条不参与判定（2026-11-24，见 [`PRESTIGE_IGNORE`]）；
//!   - **硬前提**：只有六个新手任务出现两批以上才认转生。实测 211 个会话的旧日志里
//!     PVE 有 6 个任务反复接取（中间几乎没有失败通知，因为游戏失败时经常不写日志），
//!     光靠"重复接取"会大面积误报；误报的代价是用户去点「删除转生前日志」（不可恢复），
//!     所以宁可漏判。
//!
//! 返回结构与 JS 逐字段对齐（渲染层 `web/map.js` 的 `askPrestigeNotice()` 直接读）：
//! `{prestige, at, source, repeated, batches, count, names, prestiges}`。

use serde_json::{json, Value};
use std::collections::{HashMap, HashSet};

use crate::questlog::QuestEvent;

/// 转生后最先接到的六个任务（id 来自 quests-dump，按名字核对过）
pub const STARTER_QUESTS: [&str; 6] = [
    "657315ddab5a49b71f098853", // 新手上路
    "59689fbd86f7740d137ebfc4", // 水瓶座行动
    "596a0e1686f7741ddf17dbee", // 供给计划
    "5ae448f286f77448d73c0131", // 燃油危机
    "5ae448bf86f7744d733e55ee", // Make ULTRA Great Again
    "5ae449c386f7744bde357697", // 探路者
];

/// **不参与转生判定**的任务（用户 2026-11-24）。
///
/// 共同毛病：失败了会重接、而且重接很常见，光看"接了两次"分不清是"上一世的东西没了"
/// 还是"这局没打完"。宁可漏判，也别误报转生。
/// 注意：只影响"判定"，不影响日志识别本身 —— 这些任务的接取/完成照样记账。
const PRESTIGE_IGNORE: [&str; 6] = [
    "60e71e8ed54b755a3b53eb67", // 猎人之路 - 无情杀手
    "60e71b62a0beca400d69efc4", // 护送
    "5d25cf2686f77443e75488d4", // 生存者之路 - 硬汉
    "5c0bbaa886f7746941031d82", // 一派胡言
    "5bc4893c86f774626f5ebf3e", // 塔科夫神射手 - 7
    "5c0be13186f7746f016734aa", // 狙击疯魔
];

/// 同一次转生接的任务会挤在一起：间隔超过这个就算新的一批
pub const BATCH_GAP_MS: i64 = 30 * 60 * 1000;

/// `repeated` 最多报几条（弹窗里只列前几个，再多是噪音）
const REPEATED_MAX: usize = 5;

#[derive(Clone, Copy, PartialEq, Eq)]
enum Kind {
    Started,
    Completed,
    Failed,
}

/// 时间戳统一成毫秒（游戏通知里的 `message.dt` 是秒；questlog 里可能已经是毫秒）
fn norm_dt(v: i64) -> i64 {
    if v <= 0 {
        0
    } else if v < 1_000_000_000_000 {
        v * 1000
    } else {
        v
    }
}

/// 按时间聚批（间隔 > [`BATCH_GAP_MS`] 算新的一批）。
///
/// 返回值里每批保持输入顺序（批内不再排序），因为 JS 只取每批的**第一条**当切点。
fn group_batches(hits: &[(i64, usize)]) -> Vec<Vec<(i64, usize)>> {
    let mut sorted: Vec<(i64, usize)> = hits.to_vec();
    sorted.sort_by_key(|h| h.0);
    let mut out: Vec<Vec<(i64, usize)>> = vec![vec![sorted[0]]];
    for h in sorted.into_iter().skip(1) {
        let last = out.last().map(|g| g[g.len() - 1].0).unwrap_or(0);
        if h.0 - last > BATCH_GAP_MS {
            out.push(vec![h]);
        } else if let Some(g) = out.last_mut() {
            g.push(h);
        }
    }
    out
}

/// 判断某个模式的日志里有没有转生痕迹。
///
/// * `events` —— 该模式的**全部**事件（不要先按 cutOff 过滤：切点本身就是从全量里算出来的）。
///   用 `&[&QuestEvent]` 是为了让 questlog 那边能直接把手里的借用列表传进来，不复制事件。
/// * `name_of` —— id -> 任务名（等价于 JS 的 `questNameOf`），用来在弹窗里说"哪个任务接了两次"。
///   查不到返回空串即可，`repeated[].name` 会退回 id。
///
/// `prestige=true` 时 `at` 是"这一世的起点"（**毫秒**）：早于它的通知都属于上一世。
/// `prestiges` 是历次转生的时刻（升序，转生 N 次就有 N 个），`at` 取最后一个。
pub fn detect(events: &[&QuestEvent], name_of: &dyn Fn(&str) -> String) -> Value {
    // 每个任务的**完整时间线**（接取/完成/失败都要），后面判断"这次重新接取有没有解释"。
    //
    // 这里用 `Vec` + `HashMap`(id -> 下标) 而不是直接用 HashMap：JS 的 Map 按插入顺序遍历，
    // `repeated` 里"同一时刻的两个任务谁排前面"就依赖这个顺序。Rust 的 HashMap 遍历顺序是随机的，
    // 直接用会让结果每次运行都不同（测试会偶发红），所以显式保住插入顺序。
    let mut ids: Vec<String> = Vec::new();
    let mut index: HashMap<String, usize> = HashMap::new();
    let mut timeline: Vec<Vec<(i64, Kind)>> = Vec::new();

    for ev in events {
        let id = ev.quest_id.to_ascii_lowercase();
        if id.is_empty() {
            continue;
        }
        if PRESTIGE_IGNORE.contains(&id.as_str()) {
            continue; // 这几条不参与转生判定（用户 2026-11-24）
        }
        let dt = norm_dt(ev.dt);
        if dt == 0 {
            continue; // 没有时间戳就没法切，别拿它当依据
        }
        let kind = match ev.status.as_str() {
            "completed" => Kind::Completed,
            "failed" => Kind::Failed,
            "started" => Kind::Started,
            _ => continue,
        };
        let qi = match index.get(&id).copied() {
            Some(i) => i,
            None => {
                ids.push(id.clone());
                timeline.push(Vec::new());
                let i = timeline.len() - 1;
                index.insert(id, i);
                i
            }
        };
        timeline[qi].push((dt, kind));
    }

    let mut all_starts: Vec<(i64, usize)> = Vec::new();
    for (qi, arr) in timeline.iter().enumerate() {
        for x in arr {
            if x.1 == Kind::Started {
                all_starts.push((x.0, qi));
            }
        }
    }
    if all_starts.is_empty() {
        return json!({
            "prestige": false, "at": Value::Null, "source": Value::Null,
            "repeated": [], "batches": 0, "count": 0,
            "names": [], "prestiges": [],
        });
    }

    // ① 找出"**解释不了的**重新接取"：两次接取之间既没完成也没失败，才说明上一世的东西凭空没了。
    //
    // 用户 2026-11-23 明确：任务失败后重新接取不算转生，而且这种任务不少。
    // 所以判断依据不是"接了两次"，而是"接第二次之前，那条任务既没完成也没失败过"。
    // 中间有 failed / completed 的，一律当正常流程跳过（失败重接、重复任务再刷）。
    // 记 (任务下标, 接取次数, 第一次解释不了的接取时间)。
    let mut repeated: Vec<(usize, usize, i64)> = Vec::new();
    for (qi, arr) in timeline.iter().enumerate() {
        let mut starts: Vec<i64> = arr
            .iter()
            .filter(|x| x.1 == Kind::Started)
            .map(|x| x.0)
            .collect();
        if starts.len() < 2 {
            continue;
        }
        starts.sort_unstable();
        let mut first_unexplained = 0i64;
        for i in 1..starts.len() {
            let prev = starts[i - 1];
            let cur = starts[i];
            let explained = arr.iter().any(|x| {
                x.0 > prev && x.0 < cur && (x.1 == Kind::Completed || x.1 == Kind::Failed)
            });
            if !explained {
                first_unexplained = cur;
                break;
            }
        }
        if first_unexplained == 0 {
            continue;
        }
        // `lastAt` 用第一次"解释不了"的接取时间，最接近转生那一刻
        repeated.push((qi, starts.len(), first_unexplained));
    }
    if repeated.is_empty() {
        // 对齐 JS：这一支 `source` 是 null、`batches` 硬写 1（不是 0）、`names` 空。
        // 别"顺手修"成 0 —— 渲染层拿 `batches>=2` 判"能不能自动定切点"，1 和 0 在这里等价，
        // 但弹窗里「转生次数」是 `batches-1`，写成 0 会显示 -1。
        return json!({
            "prestige": false, "at": Value::Null, "source": Value::Null,
            "repeated": [], "batches": 1, "count": all_starts.len(),
            "names": [], "prestiges": [],
        });
    }
    repeated.sort_by_key(|r| r.2); // 稳定排序：同时刻的保持插入顺序（对齐 JS 的 Array#sort）

    // ② 切点：只有**六个新手任务出现两批以上**才敢自动定分界 —— 那才是转生的确凿证据。
    //
    // 为什么不一刀切"取新手任务最新一次"：实测日志里普通任务重复了 5 个（都是失败后重接），
    // 但六个新手任务**只有一批**。这时候"最新一次"就是这一世的起点，拿它当切点会把整段日志切掉。
    let starter_set: HashSet<&str> = STARTER_QUESTS.iter().copied().collect();
    let starter_hits: Vec<(i64, usize)> = all_starts
        .iter()
        .copied()
        .filter(|(_, qi)| starter_set.contains(ids[*qi].as_str()))
        .collect();

    let mut at: Option<i64> = None;
    let mut prestiges: Vec<i64> = Vec::new();
    let source;
    let mut batches = 0usize;
    if !starter_hits.is_empty() {
        let groups = group_batches(&starter_hits);
        batches = groups.len();
        if groups.len() >= 2 {
            // **多次转生**（用户 2026-12-01）：3 批新手任务 = 转生过 2 次。
            // 每一批的第一条就是那一次的"这一世起点"，全留下，弹窗里可以逐个选。
            prestiges = groups[1..].iter().map(|g| g[0].0).collect();
            at = prestiges.last().copied(); // 默认切最近一次：更早的那些都被它包住了
            source = "starter";
        } else {
            source = "single"; // 新手任务只有一批：分不清哪次才是转生，不敢自动切
        }
    } else {
        source = "none";
    }

    // 弹窗里"检测依据"那句会点名新手任务；同名去重（JS 用的 Set）
    let mut names: Vec<String> = Vec::new();
    let mut seen_names: HashSet<String> = HashSet::new();
    for (_, qi) in &starter_hits {
        let n = name_of(&ids[*qi]);
        if !n.is_empty() && seen_names.insert(n.clone()) {
            names.push(n);
        }
    }

    let repeated_out: Vec<Value> = repeated
        .iter()
        .take(REPEATED_MAX)
        .map(|(qi, count, last_at)| {
            let id = &ids[*qi];
            let name = name_of(id);
            json!({
                "questId": id,
                // 和 JS 一致：`nameOf(id) || id`，查不到名字就退回 id（弹窗里别显示空白）
                "name": if name.is_empty() { id.clone() } else { name },
                "count": count,
                "lastAt": last_at,
            })
        })
        .collect();

    // **硬前提**（用户 2026-11-24）：只有六个新手任务出现两批以上，才认转生。
    // 代价是"转生后还没接新手任务"时漏判 —— 漏判只是任务列表多几条旧的，宁可漏。
    let confirmed = batches >= 2;
    json!({
        "prestige": confirmed,
        "at": if confirmed { json!(at) } else { Value::Null },
        "source": source,
        "repeated": repeated_out,
        "batches": batches,
        "count": all_starts.len(),
        "names": names,
        "prestiges": prestiges,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    const S1: &str = "657315ddab5a49b71f098853"; // 新手上路
    const S2: &str = "59689fbd86f7740d137ebfc4"; // 水瓶座行动
    /// 2023-11-14 的毫秒时间戳：>= 1e12，norm_dt 不会当秒再乘 1000
    const T0: i64 = 1_700_000_000_000;

    fn ev(quest_id: &str, status: &str, dt: i64) -> QuestEvent {
        QuestEvent {
            event_id: format!("{quest_id}|{status}|{dt}"),
            quest_id: quest_id.to_string(),
            status: status.to_string(),
            dt,
            mode: "pve".to_string(),
        }
    }

    /// 六个新手任务各接一次（= 一批）
    fn starter_batch(at: i64) -> Vec<QuestEvent> {
        STARTER_QUESTS
            .iter()
            .map(|id| ev(id, "started", at))
            .collect()
    }

    fn run(evs: &[QuestEvent]) -> Value {
        let refs: Vec<&QuestEvent> = evs.iter().collect();
        detect(&refs, &|_: &str| String::new())
    }

    #[test]
    fn detects_two_starter_batches_as_prestige() {
        // 最典型的一次转生：上一世接过六个新手任务，转生后又接一遍
        let mut evs = starter_batch(T0);
        evs.extend(starter_batch(T0 + 3_600_000)); // 一小时后 = 新的一批
        let out = run(&evs);
        assert_eq!(out["prestige"], true);
        assert_eq!(out["source"], "starter");
        assert_eq!(out["at"], json!(T0 + 3_600_000)); // 第二批的第一条
        assert_eq!(out["batches"], 2);
        assert_eq!(out["count"], 12);
        assert_eq!(out["prestiges"], json!([T0 + 3_600_000]));
    }

    #[test]
    fn normalizes_second_timestamps() {
        // 游戏通知里的 `message.dt` 是秒：切点必须还是毫秒
        let secs = 1_700_000_000i64;
        let mut evs = starter_batch(secs);
        evs.extend(starter_batch(secs + 3600));
        let out = run(&evs);
        assert_eq!(out["at"], json!(1_700_000_000_000i64 + 3_600_000));
        assert_eq!(out["prestiges"], json!([1_700_000_000_000i64 + 3_600_000]));
    }

    #[test]
    fn single_starter_batch_is_not_prestige() {
        // 只有一批新手任务 = 没有"解释不了的重复接取" -> 走 JS 的提前返回分支
        let out = run(&starter_batch(T0));
        assert_eq!(out["prestige"], false);
        assert_eq!(out["at"], Value::Null);
        assert_eq!(out["source"], Value::Null);
        // JS 这一支把 batches 硬写 1、names 给空数组，别改成 0
        assert_eq!(out["batches"], 1);
        assert_eq!(out["count"], 6);
        assert_eq!(out["names"], json!([]));
    }

    #[test]
    fn one_starter_batch_with_unexplained_repeat_is_single() {
        // 新手任务只凑成一批，但普通任务被"凭空"重接 -> source='single'，不敢自动切
        let evs = vec![
            ev(S1, "started", T0),
            ev(S1, "started", T0 + 60_000), // 一分钟内又接一次，中间既没完成也没失败
            ev(S2, "started", T0 + 120_000),
        ];
        let out = run(&evs);
        assert_eq!(out["prestige"], false);
        assert_eq!(out["source"], "single");
        assert_eq!(out["at"], Value::Null);
        assert_eq!(out["batches"], 1);
        assert_eq!(out["prestiges"], json!([]));
        assert_eq!(out["count"], 3);
        assert_eq!(out["repeated"][0]["questId"], S1);
        assert_eq!(out["repeated"][0]["count"], 2);
        assert_eq!(out["repeated"][0]["lastAt"], json!(T0 + 60_000));
    }

    #[test]
    fn no_starter_quest_means_source_none() {
        // 日志里压根没有新手任务（旧的/被清过）-> source='none'，让用户手选时间
        let other = "600000000000000000000001";
        let evs = vec![
            ev(other, "started", T0),
            ev(other, "started", T0 + 60_000),
        ];
        let out = run(&evs);
        assert_eq!(out["prestige"], false);
        assert_eq!(out["source"], "none");
        assert_eq!(out["batches"], 0);
        assert_eq!(out["at"], Value::Null);
        assert_eq!(out["prestiges"], json!([]));
        assert_eq!(out["count"], 2);
    }

    #[test]
    fn failed_or_completed_then_restart_is_explained() {
        // 用户 2026-11-23：任务失败后重新接取不算转生；完成后再刷更不算
        let evs = vec![
            ev(S1, "started", T0),
            ev(S1, "failed", T0 + 1_000),
            ev(S1, "started", T0 + 2_000),
            ev(S2, "started", T0 + 100_000),
            ev(S2, "completed", T0 + 101_000),
            ev(S2, "started", T0 + 102_000),
        ];
        let out = run(&evs);
        assert_eq!(out["prestige"], false);
        assert_eq!(out["at"], Value::Null);
        assert_eq!(out["repeated"], json!([]));
        assert_eq!(out["batches"], 1);
    }

    #[test]
    fn ignore_list_quests_do_not_trigger_detection() {
        // 无情杀手在 PRESTIGE_IGNORE 里：接两次也不该进 repeated（实测重接 23 次）
        let huntsman = "60e71e8ed54b755a3b53eb67";
        let evs = vec![
            ev(huntsman, "started", T0),
            ev(huntsman, "started", T0 + 60_000),
        ];
        let out = run(&evs);
        assert_eq!(out["prestige"], false);
        assert_eq!(out["source"], Value::Null);
        assert_eq!(out["batches"], 0);
        assert_eq!(out["count"], 0);
        assert_eq!(out["repeated"], json!([]));
    }

    #[test]
    fn three_batches_give_two_prestiges_and_pick_the_latest() {
        // 用户 2026-12-01：3 批新手任务 = 玩过 3 世 = 转生 2 次
        let mut evs = starter_batch(T0);
        evs.extend(starter_batch(T0 + 7_200_000));
        evs.extend(starter_batch(T0 + 14_400_000));
        let refs: Vec<&QuestEvent> = evs.iter().collect();
        let out = detect(&refs, &|id: &str| format!("名称-{id}"));
        assert_eq!(out["prestige"], true);
        assert_eq!(out["batches"], 3);
        assert_eq!(out["prestiges"], json!([T0 + 7_200_000, T0 + 14_400_000]));
        assert_eq!(out["at"], json!(T0 + 14_400_000)); // 默认切最近一次
        assert_eq!(out["count"], 18);
        // names 是新手任务名去重后的列表（六个不同 id -> 六条）
        assert_eq!(out["names"].as_array().unwrap().len(), 6);
    }

    #[test]
    fn batch_gap_is_strictly_greater_than_30_minutes() {
        // JS 是 `sorted[i].dt - cur[last].dt > BATCH_GAP_MS`，正好 30 分钟算同一批
        let just_inside = vec![ev(S1, "started", T0), ev(S1, "started", T0 + BATCH_GAP_MS)];
        assert_eq!(run(&just_inside)["batches"], 1);
        assert_eq!(run(&just_inside)["prestige"], false);
        let just_outside = vec![
            ev(S1, "started", T0),
            ev(S1, "started", T0 + BATCH_GAP_MS + 1),
        ];
        let out = run(&just_outside);
        assert_eq!(out["batches"], 2);
        assert_eq!(out["prestige"], true);
        assert_eq!(out["at"], json!(T0 + BATCH_GAP_MS + 1));
    }

    #[test]
    fn repeated_names_come_from_lookup_and_fall_back_to_id() {
        let q1 = "600000000000000000000001";
        let q2 = "600000000000000000000002";
        let evs = vec![
            ev(q1, "started", T0),
            ev(q1, "started", T0 + 60_000),
            ev(q2, "started", T0 + 120_000),
            ev(q2, "started", T0 + 180_000),
        ];
        let refs: Vec<&QuestEvent> = evs.iter().collect();
        let out = detect(&refs, &|id: &str| {
            if id == q1 {
                "任务甲".to_string()
            } else {
                String::new()
            }
        });
        assert_eq!(out["repeated"][0]["name"], "任务甲");
        assert_eq!(out["repeated"][1]["name"], q2); // 查不到名字就用 id
    }

    #[test]
    fn repeated_is_capped_at_five() {
        let mut evs: Vec<QuestEvent> = Vec::new();
        for i in 0..7 {
            let id = format!("{i:024}");
            evs.push(ev(&id, "started", T0 + i * 60_000));
            evs.push(ev(&id, "started", T0 + i * 60_000 + 1_000));
        }
        let out = run(&evs);
        assert_eq!(out["repeated"].as_array().unwrap().len(), REPEATED_MAX);
        assert_eq!(out["count"], 14);
    }
}
