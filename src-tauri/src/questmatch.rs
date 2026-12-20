//! 任务名匹配（对应 Electron 版 `src/quest-shot.js` 的纯函数部分）。
//!
//! 用户原话：「如果匹配到了对应的任务，则勾选，但是存在部分名称很相似的任务，
//! 比如惩罚者-2 惩罚者-3，需要仔细分辨」。所以这里的原则是**宁可少勾，也不勾错**：
//!   1. 折叠后整行相等 → 勾；
//!   2. 整行里包含任务名，且"最长的那个"唯一 → 勾；
//!   3. 「名字 + 结尾数字」都对上（数字必须一致）→ 勾；
//!   4. 其余相似度高的（惩罚者-2 vs 惩罚者-3）→ 列为存疑，交给用户自己看。
//!
//! 折叠规则与 `src/search-fold.js` 完全一致（NFKC、乘号归一、小写、去括号引号空格连字符）。

use serde_json::{json, Value};
use std::collections::HashMap;
use unicode_normalization::UnicodeNormalization;

/// 相似度阈值：低于它的行直接当噪音丢掉（不列存疑，否则界面会被刷满）
pub const FUZZY_MIN: f64 = 0.66;
/// 只有"包含"匹配时，太短的任务名容易误伤（比如 2 个字的"信号"），要求至少这么长
pub const MIN_CONTAINS_LEN: usize = 3;

fn is_strip(c: char) -> bool {
    if c.is_whitespace() {
        return true;
    }
    matches!(
        c,
        '\'' | '"'
            | '`'
            | '('
            | ')'
            | '['
            | ']'
            | '{'
            | '}'
            | '<'
            | '>'
            | '“'
            | '”'
            | '‘'
            | '’'
            | '„'
            | '‟'
            | '‚'
            | '‛'
            | '「'
            | '」'
            | '『'
            | '』'
            | '【'
            | '】'
            | '〔'
            | '〕'
            | '〈'
            | '〉'
            | '《'
            | '》'
            | '·'
            | '.'
            | '-'
    )
}

/// 把文本折叠成"用于比较"的形态：NFKC → 乘号归一 → 小写 → 去括号引号空白与 - . ·
pub fn fold_text(input: &str) -> String {
    let mut lower = String::with_capacity(input.len());
    for c in input.nfkc() {
        match c {
            '×' | '✕' | '✖' => lower.push('x'),
            _ => lower.extend(c.to_lowercase()),
        }
    }
    lower.chars().filter(|c| !is_strip(*c)).collect()
}

/// 拆出结尾的数字（"惩罚者-3" -> ("惩罚者", Some("3"))）；没有数字则 None
pub fn split_trailing_num(folded: &str) -> (String, Option<String>) {
    let chars: Vec<char> = folded.chars().collect();
    let mut i = chars.len();
    while i > 0 && chars[i - 1].is_ascii_digit() {
        i -= 1;
    }
    if i == chars.len() {
        return (folded.to_string(), None);
    }
    let num: String = chars[i..].iter().collect();
    let head: String = chars[..i].iter().collect();
    let head_chars: Vec<char> = head.chars().collect();
    let mut k = head_chars.len();
    while k > 0 && !head_chars[k - 1].is_alphanumeric() {
        k -= 1;
    }
    let stem: String = head_chars[..k].iter().collect();
    let stem = if stem.is_empty() { head } else { stem };
    (stem, Some(num))
}

/// Dice 系数（基于二元组），0~1
pub fn similarity(a: &str, b: &str) -> f64 {
    if a.is_empty() || b.is_empty() {
        return 0.0;
    }
    if a == b {
        return 1.0;
    }
    let a: Vec<char> = a.chars().collect();
    let b: Vec<char> = b.chars().collect();
    if a.len() < 2 || b.len() < 2 {
        return 0.0;
    }
    let mut map: HashMap<(char, char), i32> = HashMap::new();
    for w in a.windows(2) {
        *map.entry((w[0], w[1])).or_insert(0) += 1;
    }
    let mut hit = 0usize;
    for w in b.windows(2) {
        if let Some(n) = map.get_mut(&(w[0], w[1])) {
            if *n > 0 {
                hit += 1;
                *n -= 1;
            }
        }
    }
    2.0 * hit as f64 / ((a.len() - 1 + b.len() - 1) as f64)
}

/// 索引里的一个任务
pub struct TaskInfo {
    pub id: String,
    pub name: String,
    /// 目标签名：重名任务靠它判断"是不是同一个任务的两个条目"
    pub sig: String,
}

pub struct Index {
    pub tasks: Vec<TaskInfo>,
    by_name: HashMap<String, Vec<usize>>,
    by_stem: HashMap<String, Vec<(usize, String)>>,
    list: Vec<(usize, String)>,
}

fn norm_ws(v: &str) -> String {
    v.chars()
        .filter(|c| !c.is_whitespace())
        .flat_map(|c| c.to_lowercase())
        .collect()
}

fn objectives_sig(task: &Value) -> String {
    task.get("objectives")
        .and_then(|v| v.as_array())
        .map(|arr| {
            arr.iter()
                .map(|o| norm_ws(o.get("text").and_then(|t| t.as_str()).unwrap_or("")))
                .collect::<Vec<_>>()
                .join("|")
        })
        .unwrap_or_default()
}

/// 建索引（等价 `buildQuestIndex`）
pub fn build_index(tasks: &[Value]) -> Index {
    let mut by_name: HashMap<String, Vec<usize>> = HashMap::new();
    let mut by_stem: HashMap<String, Vec<(usize, String)>> = HashMap::new();
    let mut list: Vec<(usize, String)> = Vec::new();
    let mut infos: Vec<TaskInfo> = Vec::new();
    for t in tasks {
        let name = t.get("name").and_then(|v| v.as_str()).unwrap_or("");
        if name.is_empty() {
            continue;
        }
        let folded = fold_text(name);
        if folded.is_empty() {
            continue;
        }
        let idx = infos.len();
        infos.push(TaskInfo {
            id: t.get("id").and_then(|v| v.as_str()).unwrap_or("").to_string(),
            name: name.to_string(),
            sig: objectives_sig(t),
        });
        list.push((idx, folded.clone()));
        by_name.entry(folded.clone()).or_default().push(idx);
        let (stem, num) = split_trailing_num(&folded);
        if let Some(num) = num {
            by_stem.entry(stem).or_default().push((idx, num));
        }
    }
    Index {
        tasks: infos,
        by_name,
        by_stem,
        list,
    }
}

enum LineMatch {
    Hit { tasks: Vec<usize>, score: f64 },
    Ambiguous { cands: Vec<usize> },
}

/// 候选是不是"同一个任务的两个条目"（同名 + 目标也完全相同）
fn same_task_twice(index: &Index, cands: &[usize]) -> bool {
    if cands.len() < 2 {
        return false;
    }
    let first = &index.tasks[cands[0]];
    let name = norm_ws(&first.name);
    if name.is_empty() {
        return false;
    }
    let sig = &first.sig;
    cands.iter().all(|i| {
        let t = &index.tasks[*i];
        norm_ws(&t.name) == name && &t.sig == sig
    })
}

fn match_line(line: &str, index: &Index) -> Option<LineMatch> {
    let f = fold_text(line);
    if f.chars().count() < 2 {
        return None;
    }
    if f.chars().all(|c| c.is_ascii_digit()) {
        return None; // 纯数字行（等级/数量）没意义
    }

    // 1) 整行精确命中
    if let Some(exact) = index.by_name.get(&f) {
        if !exact.is_empty() {
            if exact.len() == 1 || same_task_twice(index, exact) {
                return Some(LineMatch::Hit {
                    tasks: vec![exact[0]],
                    score: 1.0,
                });
            }
            return Some(LineMatch::Ambiguous {
                cands: exact.clone(),
            });
        }
    }

    // 2) 整行里包含任务名：取最长的那个；最长的不唯一就算存疑（绝不猜）
    let mut hits: Vec<(usize, &String)> = Vec::new();
    for (i, folded) in &index.list {
        if folded.chars().count() < MIN_CONTAINS_LEN {
            continue;
        }
        if f.contains(folded.as_str()) {
            hits.push((*i, folded));
        }
    }
    if !hits.is_empty() {
        let max_len = hits
            .iter()
            .map(|(_, s)| s.chars().count())
            .max()
            .unwrap_or(0);
        let top: Vec<usize> = hits
            .iter()
            .filter(|(_, s)| s.chars().count() == max_len)
            .map(|(i, _)| *i)
            .collect();
        if top.len() == 1 {
            return Some(LineMatch::Hit {
                tasks: top,
                score: 0.92,
            });
        }
        return Some(LineMatch::Ambiguous { cands: top });
    }

    // 3)「名字 + 结尾数字」都对上：要求数字完全一致
    let (stem, num) = split_trailing_num(&f);
    if let Some(num) = num {
        if let Some(bucket) = index.by_stem.get(&stem) {
            if !bucket.is_empty() {
                let same: Vec<usize> = bucket
                    .iter()
                    .filter(|(_, n)| *n == num)
                    .map(|(i, _)| *i)
                    .collect();
                if same.len() == 1 {
                    return Some(LineMatch::Hit {
                        tasks: same,
                        score: 0.9,
                    });
                }
                if same.len() > 1 {
                    if same_task_twice(index, &same) {
                        return Some(LineMatch::Hit {
                            tasks: vec![same[0]],
                            score: 0.9,
                        });
                    }
                    return Some(LineMatch::Ambiguous { cands: same });
                }
                // 数字对不上：OCR 可能把 3 读成 2 —— 候选全列出来让用户判断
                if bucket.len() > 1 {
                    return Some(LineMatch::Ambiguous {
                        cands: bucket.iter().map(|(i, _)| *i).collect(),
                    });
                }
            }
        }
    }

    // 4) 兜底：相似度
    let mut top: Vec<(usize, f64)> = Vec::new();
    for (i, folded) in &index.list {
        let s = similarity(&f, folded);
        if s >= FUZZY_MIN {
            top.push((*i, s));
        }
    }
    if !top.is_empty() {
        top.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
        let best = top[0].1;
        let close: Vec<(usize, f64)> = top
            .into_iter()
            .filter(|(_, s)| best - *s < 0.06)
            .collect();
        if close.len() == 1 {
            return Some(LineMatch::Hit {
                tasks: vec![close[0].0],
                score: best,
            });
        }
        return Some(LineMatch::Ambiguous {
            cands: close.into_iter().map(|(i, _)| i).collect(),
        });
    }

    None
}

/// 状态归一化：既吃界面文字，也吃已经规范的 active/done/failed
pub fn norm_status(v: &str) -> &'static str {
    let s = v.trim();
    if s.is_empty() {
        return "";
    }
    if matches!(s, "active" | "进行中" | "已接受") {
        return "active";
    }
    if matches!(s, "failed" | "失败") {
        return "failed";
    }
    if matches!(s, "done" | "已完成" | "完成") {
        return "done";
    }
    ""
}

/// 从一行文字里摘出状态（角色页把状态写在行尾）
pub fn pick_status(line: &str) -> &'static str {
    let tail = line.trim_end();
    for (word, status) in [
        ("进行中", "active"),
        ("已完成", "done"),
        ("完成", "done"),
        ("失败", "failed"),
    ] {
        if tail.ends_with(word) {
            return status;
        }
    }
    ""
}

fn strip_status_tail(line: &str) -> String {
    let tail = line.trim_end();
    for word in ["进行中", "已完成", "完成", "失败"] {
        if let Some(head) = tail.strip_suffix(word) {
            return head.trim_end().to_string();
        }
    }
    line.to_string()
}

/// 把识别出来的所有行匹配成任务。
///
/// 字符串 = 角色任务页（状态从行尾摘）；对象 `{line, status}` = 商人任务页（状态来自底色/徽标）。
pub fn match_quest_lines(lines: &[Value], index: &Index) -> Value {
    // id -> (score, json)
    let mut matched: Vec<(String, f64, Value)> = Vec::new();
    let mut ambiguous: Vec<Value> = Vec::new();
    let mut unmatched = 0usize;

    for raw in lines {
        let (raw_line, status) = if let Some(obj) = raw.as_object() {
            (
                obj.get("line").and_then(|v| v.as_str()).unwrap_or("").to_string(),
                norm_status(obj.get("status").and_then(|v| v.as_str()).unwrap_or("")),
            )
        } else {
            let s = raw.as_str().unwrap_or("").to_string();
            let st = pick_status(&s);
            let line = if st.is_empty() {
                s
            } else {
                strip_status_tail(&s)
            };
            (line, st)
        };
        let line = raw_line.trim().to_string();
        if line.is_empty() {
            continue;
        }
        match match_line(&line, index) {
            None => unmatched += 1,
            Some(LineMatch::Hit { tasks, score }) => {
                let t = &index.tasks[tasks[0]];
                let entry = json!({
                    "id": t.id,
                    "name": t.name,
                    "line": line,
                    "score": score,
                    "status": status,
                });
                match matched.iter_mut().find(|(id, _, _)| *id == t.id) {
                    Some(slot) => {
                        if slot.1 < score {
                            slot.1 = score;
                            slot.2 = entry;
                        }
                    }
                    None => matched.push((t.id.clone(), score, entry)),
                }
            }
            Some(LineMatch::Ambiguous { cands }) => {
                let list: Vec<Value> = cands
                    .iter()
                    .map(|i| {
                        let t = &index.tasks[*i];
                        json!({ "id": t.id, "name": t.name })
                    })
                    .collect();
                ambiguous.push(json!({ "line": line, "candidates": list }));
            }
        }
    }

    json!({
        "matched": matched.into_iter().map(|(_, _, v)| v).collect::<Vec<_>>(),
        "ambiguous": ambiguous,
        "unmatched": unmatched,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tasks() -> Vec<Value> {
        vec![
            json!({"id":"a","name":"惩罚者 - 2","objectives":[{"text":"杀掉 5 个"}]}),
            json!({"id":"b","name":"惩罚者 - 3","objectives":[{"text":"杀掉 10 个"}]}),
            json!({"id":"c","name":"夜间扫荡","objectives":[{"text":"21:00-05:00 击杀"}]}),
            json!({"id":"d","name":"人靠衣装 - 1","objectives":[{"text":"找到衣服"}]}),
            json!({"id":"e","name":"人靠衣装 - 1","objectives":[{"text":"找到衣服"}]}),
        ]
    }

    #[test]
    fn folds_fullwidth_and_punctuation() {
        assert_eq!(fold_text("惩罚者 - 3"), "惩罚者3");
        assert_eq!(fold_text("“Hawk”火药"), "hawk火药");
        assert_eq!(fold_text("１２．７×５５"), "127x55");
    }

    #[test]
    fn splits_trailing_number() {
        assert_eq!(
            split_trailing_num("惩罚者3"),
            ("惩罚者".to_string(), Some("3".to_string()))
        );
        assert_eq!(split_trailing_num("夜间扫荡"), ("夜间扫荡".to_string(), None));
    }

    #[test]
    fn exact_and_contains_hit() {
        let idx = build_index(&tasks());
        let r = match_quest_lines(&[json!("夜间扫荡")], &idx);
        assert_eq!(r["matched"][0]["name"], "夜间扫荡");
        // 行里带等级/数量：包含匹配
        let r = match_quest_lines(&[json!("击杀 夜间扫荡 0/5")], &idx);
        assert_eq!(r["matched"][0]["id"], "c");
    }

    #[test]
    fn number_must_match() {
        let idx = build_index(&tasks());
        // OCR 少个横杠也能落到同一个 stem，靠数字区分
        let r = match_quest_lines(&[json!("惩罚者3")], &idx);
        assert_eq!(r["matched"][0]["id"], "b");
        // 数字对不上 -> 存疑，绝不勾
        let r = match_quest_lines(&[json!("惩罚者-7")], &idx);
        assert_eq!(r["matched"].as_array().unwrap().len(), 0);
        assert_eq!(r["ambiguous"].as_array().unwrap().len(), 1);
    }

    #[test]
    fn duplicate_entries_are_not_ambiguous() {
        let idx = build_index(&tasks());
        let r = match_quest_lines(&[json!("人靠衣装 - 1")], &idx);
        assert_eq!(r["matched"].as_array().unwrap().len(), 1);
        assert_eq!(r["ambiguous"].as_array().unwrap().len(), 0);
    }

    #[test]
    fn status_tail_is_parsed_and_stripped() {
        assert_eq!(pick_status("夜间扫荡 进行中！"), "");
        assert_eq!(pick_status("夜间扫荡 进行中"), "active");
        assert_eq!(pick_status("夜间扫荡 已完成"), "done");
        assert_eq!(pick_status("夜间扫荡 失败"), "failed");
        let idx = build_index(&tasks());
        let r = match_quest_lines(&[json!("夜间扫荡 进行中")], &idx);
        assert_eq!(r["matched"][0]["status"], "active");
        assert_eq!(r["matched"][0]["line"], "夜间扫荡");
    }

    #[test]
    fn trader_rows_use_given_status() {
        let idx = build_index(&tasks());
        let r = match_quest_lines(
            &[json!({"line":"惩罚者 - 3","status":"done"})],
            &idx,
        );
        assert_eq!(r["matched"][0]["id"], "b");
        assert_eq!(r["matched"][0]["status"], "done");
    }

    #[test]
    fn fuzzy_far_apart_is_noise() {
        let idx = build_index(&tasks());
        let r = match_quest_lines(&[json!("完全无关的一行字")], &idx);
        assert_eq!(r["matched"].as_array().unwrap().len(), 0);
        assert_eq!(r["ambiguous"].as_array().unwrap().len(), 0);
        assert_eq!(r["unmatched"], 1);
    }
}
