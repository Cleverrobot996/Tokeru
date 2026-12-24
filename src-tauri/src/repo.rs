use crate::db::now;
use crate::models::*;
use rusqlite::{params, Connection, OptionalExtension, Row};
use serde_json::Value;
use std::collections::HashMap;

const Q_COLS: &str = "id,set_id,section_id,material_id,number,label,qtype,stem,options_json,answer_json,explanation,points,position,source,tags_json,archived";
const Q_COLS_Q: &str = "q.id,q.set_id,q.section_id,q.material_id,q.number,q.label,q.qtype,q.stem,q.options_json,q.answer_json,q.explanation,q.points,q.position,q.source,q.tags_json,q.archived";

pub fn row_to_question(row: &Row) -> rusqlite::Result<Question> {
    let options: Value = serde_json::from_str(&row.get::<_, String>(8)?).unwrap_or(Value::Array(vec![]));
    let answer: Value = serde_json::from_str(&row.get::<_, String>(9)?).unwrap_or(Value::Object(Default::default()));
    let tags: Vec<String> = serde_json::from_str(&row.get::<_, String>(14)?).unwrap_or_default();
    Ok(Question {
        id: row.get(0)?,
        set_id: row.get(1)?,
        section_id: row.get(2)?,
        material_id: row.get(3)?,
        number: row.get(4)?,
        label: row.get(5)?,
        qtype: row.get(6)?,
        stem: row.get(7)?,
        options: serde_json::from_value(options).unwrap_or_default(),
        answer,
        explanation: row.get(10)?,
        points: row.get(11)?,
        position: row.get(12)?,
        source: row.get(13)?,
        tags,
        archived: row.get::<_, i64>(15)? != 0,
    })
}

pub fn question_by_id(conn: &Connection, id: i64) -> Result<Question, String> {
    conn.query_row(&format!("SELECT {Q_COLS} FROM questions WHERE id=?"), params![id], row_to_question)
        .map_err(|e| e.to_string())
}

pub fn section_by_id(conn: &Connection, id: i64) -> Result<Section, String> {
    conn.query_row(
        "SELECT id,set_id,key,title,subtitle,kind,position,audio_file,material_id FROM sections WHERE id=?",
        params![id],
        |r| Ok(Section { id: r.get(0)?, set_id: r.get(1)?, key: r.get(2)?, title: r.get(3)?, subtitle: r.get(4)?, kind: r.get(5)?, position: r.get(6)?, audio_file: r.get(7)?, material_id: r.get(8)? }),
    )
    .map_err(|e| e.to_string())
}

pub fn material_by_id(conn: &Connection, id: i64) -> Result<Material, String> {
    conn.query_row("SELECT id,set_id,key,title,content FROM materials WHERE id=?", params![id], |r| {
        Ok(Material { id: r.get(0)?, set_id: r.get(1)?, key: r.get(2)?, title: r.get(3)?, content: r.get(4)? })
    })
    .map_err(|e| e.to_string())
}

const SET_SUMMARY_COLS: &str = "SELECT s.id,s.title,s.subtitle,s.year,s.duration_minutes,s.source,s.audio_file,s.description,
    (SELECT COUNT(*) FROM questions q WHERE q.set_id=s.id),
    (SELECT COUNT(*) FROM sections x WHERE x.set_id=s.id),
    (SELECT COALESCE(SUM(points),0) FROM questions q WHERE q.set_id=s.id),
    (SELECT MAX(started_at) FROM attempts a WHERE a.set_id=s.id),
    s.tags_json,s.folder_id
    FROM sets s";

fn row_to_set_summary(r: &Row) -> rusqlite::Result<SetSummary> {
    Ok(SetSummary {
        id: r.get(0)?, title: r.get(1)?, subtitle: r.get(2)?, year: r.get(3)?, duration_minutes: r.get(4)?,
        source: r.get(5)?, audio_file: r.get(6)?, description: r.get(7)?, question_count: r.get(8)?,
        section_count: r.get(9)?, total_points: r.get(10)?, last_attempt_at: r.get(11)?,
        tags: parse_tags(r.get::<_, Option<String>>(12)?),
        folder_id: r.get(13)?,
    })
}

pub fn parse_tags(raw: Option<String>) -> Vec<String> {
    raw
        .and_then(|s| serde_json::from_str::<Vec<String>>(&s).ok())
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// 全部试卷（按 id 升序）。首页与题库的试卷列表都用它。
pub fn list_set_summaries(conn: &Connection) -> Result<Vec<SetSummary>, String> {
    let mut stmt = conn.prepare(&format!("{SET_SUMMARY_COLS} ORDER BY s.id")).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], row_to_set_summary).map_err(|e| e.to_string())?;
    let out: Result<Vec<SetSummary>, rusqlite::Error> = rows.collect();
    out.map_err(|e| e.to_string())
}

pub fn set_summary(conn: &Connection, set_id: Option<i64>) -> Result<SetSummary, String> {
    if let Some(id) = set_id {
        conn.query_row(&format!("{SET_SUMMARY_COLS} WHERE s.id=?"), params![id], row_to_set_summary).map_err(|e| e.to_string())
    } else {
        conn.query_row(&format!("{SET_SUMMARY_COLS} ORDER BY s.id LIMIT 1"), [], row_to_set_summary).map_err(|e| e.to_string())
    }
}

pub fn update_set_title(conn: &Connection, set_id: i64, title: &str) -> Result<(), String> {
    let title = title.trim();
    if title.is_empty() { return Err("试卷名不能为空。".into()); }
    conn.execute("UPDATE sets SET title=? WHERE id=?", params![title, set_id]).map_err(|e| e.to_string())?;
    Ok(())
}

pub fn update_set_tags(conn: &Connection, set_id: i64, tags: &[String]) -> Result<(), String> {
    let clean: Vec<String> = tags.iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
    conn.execute("UPDATE sets SET tags_json=? WHERE id=?", params![serde_json::to_string(&clean).map_err(|e| e.to_string())?, set_id]).map_err(|e| e.to_string())?;
    Ok(())
}

/// 标签栏列表：名称、颜色、排序和已归类标签数。
pub fn list_tag_groups(conn: &Connection) -> Result<Vec<TagGroup>, String> {
    let mut stmt = conn
        .prepare(
            "SELECT g.id,g.name,g.color,g.position,
             (SELECT COUNT(*) FROM tag_assignments a WHERE a.group_id=g.id)
             FROM tag_groups g ORDER BY g.position,g.id",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(TagGroup {
                id: r.get(0)?,
                name: r.get(1)?,
                color: r.get(2)?,
                position: r.get(3)?,
                tag_count: r.get(4)?,
            })
        })
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn tag_group_id_by_name(conn: &Connection, name: &str) -> Result<Option<i64>, String> {
    conn.query_row("SELECT id FROM tag_groups WHERE name=?", params![name.trim()], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())
}

/// 把标签归入某一栏；group_id 为 None 时移出（未归类）。
pub fn set_tag_group(conn: &Connection, tag: &str, group_id: Option<i64>) -> Result<(), String> {
    let tag = tag.trim();
    if tag.is_empty() {
        return Err("标签名不能为空。".into());
    }
    match group_id {
        Some(gid) => {
            let exists: Option<i64> = conn
                .query_row("SELECT id FROM tag_groups WHERE id=?", params![gid], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?;
            if exists.is_none() {
                return Err("标签栏不存在，可能已被删除。".into());
            }
            conn.execute(
                "INSERT INTO tag_assignments(tag,group_id) VALUES(?,?) ON CONFLICT(tag) DO UPDATE SET group_id=excluded.group_id",
                params![tag, gid],
            )
            .map_err(|e| e.to_string())?;
        }
        None => {
            conn.execute("DELETE FROM tag_assignments WHERE tag=?", params![tag]).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 全部标签及使用次数：集合标签（学科/来源等）与题目标签（题型等）合并。
pub fn list_tags(conn: &Connection) -> Result<Vec<TagInfo>, String> {
    let mut groups: HashMap<String, (Option<i64>, String, String)> = HashMap::new();
    {
        let mut stmt = conn
            .prepare("SELECT a.tag,g.id,g.name,g.color FROM tag_assignments a LEFT JOIN tag_groups g ON g.id=a.group_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let tag: String = r.get(0)?;
                Ok((tag, (r.get(1)?, r.get::<_, Option<String>>(2)?.unwrap_or_default(), r.get::<_, Option<String>>(3)?.unwrap_or_default())))
            })
            .map_err(|e| e.to_string())?;
        for row in rows {
            let (tag, group) = row.map_err(|e| e.to_string())?;
            groups.insert(tag, group);
        }
    }
    let mut map: std::collections::BTreeMap<String, (i64, i64)> = std::collections::BTreeMap::new();
    let mut stmt = conn.prepare("SELECT tags_json FROM sets").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| r.get::<_, Option<String>>(0)).map_err(|e| e.to_string())?;
    for row in rows {
        for tag in parse_tags(row.map_err(|e| e.to_string())?) {
            map.entry(tag).or_default().0 += 1;
        }
    }
    let mut stmt = conn.prepare("SELECT tags_json FROM questions WHERE archived=0").map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| r.get::<_, Option<String>>(0)).map_err(|e| e.to_string())?;
    for row in rows {
        for tag in parse_tags(row.map_err(|e| e.to_string())?) {
            map.entry(tag).or_default().1 += 1;
        }
    }
    let mut out: Vec<TagInfo> = map
        .into_iter()
        .map(|(name, (set_count, question_count))| {
            let (group_id, group_name, group_color) = groups.remove(&name).unwrap_or((None, String::new(), String::new()));
            TagInfo { name, set_count, question_count, group_id, group_name, group_color }
        })
        .collect();
    out.sort_by(|a, b| (b.set_count + b.question_count).cmp(&(a.set_count + a.question_count)).then(a.name.cmp(&b.name)));
    Ok(out)
}

pub fn get_set_detail(conn: &Connection, set_id: Option<i64>) -> Result<SetDetail, String> {
    let summary = set_summary(conn, set_id)?;
    let id = summary.id;
    let sections = {
        let mut stmt = conn.prepare("SELECT id,set_id,key,title,subtitle,kind,position,audio_file,material_id FROM sections WHERE set_id=? ORDER BY position").map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![id], |r| Ok(Section { id: r.get(0)?, set_id: r.get(1)?, key: r.get(2)?, title: r.get(3)?, subtitle: r.get(4)?, kind: r.get(5)?, position: r.get(6)?, audio_file: r.get(7)?, material_id: r.get(8)? })).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    let materials = {
        let mut stmt = conn.prepare("SELECT id,set_id,key,title,content FROM materials WHERE set_id=? ORDER BY id").map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![id], |r| Ok(Material { id: r.get(0)?, set_id: r.get(1)?, key: r.get(2)?, title: r.get(3)?, content: r.get(4)? })).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    let questions = {
        let mut stmt = conn.prepare(&format!("SELECT {Q_COLS} FROM questions WHERE set_id=? ORDER BY position,number")).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![id], row_to_question).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    Ok(SetDetail { summary, sections, materials, questions })
}

/// 下推全部筛选条件到 SQL，再在筛选结果上分页并返回真实总数。
/// 标签按标签栏分组：同栏 OR、跨栏 AND，题目标签或所属试卷标签命中都算。
fn bank_where(conn: &Connection, f: &BankFilters) -> Result<(String, Vec<rusqlite::types::Value>), String> {
    use rusqlite::types::Value as SqlValue;
    let mut where_sql: Vec<String> = vec!["1=1".into()];
    let mut args: Vec<SqlValue> = Vec::new();
    if let Some(v) = f.set_id { where_sql.push("q.set_id=?".into()); args.push(SqlValue::Integer(v)); }
    if let Some(v) = f.section_id { where_sql.push("q.section_id=?".into()); args.push(SqlValue::Integer(v)); }
    if let Some(v) = f.qtype.as_ref().filter(|v| !v.is_empty()) { where_sql.push("q.qtype=?".into()); args.push(SqlValue::Text(v.clone())); }
    if let Some(v) = f.qtypes.as_ref().filter(|v| !v.is_empty()) {
        let marks = v.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        where_sql.push(format!("q.qtype IN ({marks})"));
        for item in v { args.push(SqlValue::Text(item.clone())); }
    }
    if let Some(v) = f.folder_id {
        where_sql.push("(q.folder_id=? OR s.folder_id=?)".into());
        args.push(SqlValue::Integer(v));
        args.push(SqlValue::Integer(v));
    }
    if f.unfiled == Some(true) {
        where_sql.push("q.folder_id IS NULL AND (s.id IS NULL OR s.folder_id IS NULL)".into());
    }
    if let Some(ids) = f.ids.as_ref().filter(|v| !v.is_empty()) {
        let marks = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        where_sql.push(format!("q.id IN ({marks})"));
        for id in ids { args.push(SqlValue::Integer(*id)); }
    }
    if let Some(ids) = f.set_ids.as_ref().filter(|v| !v.is_empty()) {
        let marks = ids.iter().map(|_| "?").collect::<Vec<_>>().join(",");
        where_sql.push(format!("q.set_id IN ({marks})"));
        for id in ids { args.push(SqlValue::Integer(*id)); }
    }
    if let Some(v) = f.q.as_ref().filter(|v| !v.trim().is_empty()) {
        where_sql.push("(q.stem LIKE ? OR q.explanation LIKE ? OR q.label LIKE ? OR q.tags_json LIKE ? OR COALESCE(s.title,'') LIKE ? OR COALESCE(s.subtitle,'') LIKE ?)".into());
        let pat = format!("%{}%", v.trim());
        for _ in 0..6 { args.push(SqlValue::Text(pat.clone())); }
    }
    match f.archived.as_deref() {
        Some("archived") => where_sql.push("q.archived=1".into()),
        Some("all") => {}
        _ => where_sql.push("q.archived=0".into()),
    }
    let mut want_tags: Vec<String> = f.tags.clone().unwrap_or_default().into_iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
    if let Some(tag) = f.tag.as_ref().map(|t| t.trim()).filter(|t| !t.is_empty()) {
        if !want_tags.iter().any(|x| x == tag) { want_tags.push(tag.to_string()); }
    }
    if !want_tags.is_empty() {
        // 读取标签分组，把同一栏的标签合并为一组 OR 条件。
        use std::collections::BTreeMap;
        let mut by_group: BTreeMap<String, Vec<String>> = BTreeMap::new();
        for tag in &want_tags {
            let gid: Option<i64> = conn
                .query_row("SELECT group_id FROM tag_assignments WHERE tag=?", params![tag], |r| r.get(0))
                .optional()
                .map_err(|e| e.to_string())?
                .flatten();
            let key = gid.map(|g| format!("g{g}")).unwrap_or_else(|| "ungrouped".into());
            by_group.entry(key).or_default().push(tag.clone());
        }
        for (_group, names) in by_group {
            let json = serde_json::to_string(&names).map_err(|e| e.to_string())?;
            where_sql.push(
                "(EXISTS(SELECT 1 FROM json_each(q.tags_json) je WHERE je.value IN (SELECT value FROM json_each(?)))
                  OR EXISTS(SELECT 1 FROM json_each(COALESCE(s.tags_json,'[]')) je WHERE je.value IN (SELECT value FROM json_each(?))))".into(),
            );
            args.push(SqlValue::Text(json.clone()));
            args.push(SqlValue::Text(json));
        }
    }
    Ok((where_sql.join(" AND "), args))
}

fn bank_order(sort: Option<&str>) -> &'static str {
    match sort {
        Some("added_desc") => "q.id DESC",
        Some("added_asc") => "q.id ASC",
        Some("number_desc") => "q.number DESC, q.id ASC",
        Some("number_asc") => "q.number ASC, q.id ASC",
        _ => "q.position ASC, q.number ASC, q.id ASC",
    }
}

pub fn list_bank(conn: &Connection, f: &BankFilters) -> Result<BankResult, String> {
    let (where_str, args) = bank_where(conn, f)?;
    let from = "FROM questions q LEFT JOIN sets s ON s.id=q.set_id";
    let total: i64 = conn
        .query_row(&format!("SELECT COUNT(*) {from} WHERE {where_str}"), rusqlite::params_from_iter(args.iter()), |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let limit = f.limit.unwrap_or(500).clamp(1, 2000);
    let offset = f.offset.unwrap_or(0).max(0);
    let order = bank_order(f.sort.as_deref());
    let sql = format!("SELECT {Q_COLS_Q} {from} WHERE {where_str} ORDER BY {order} LIMIT {limit} OFFSET {offset}");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(rusqlite::params_from_iter(args.iter()), row_to_question).map_err(|e| e.to_string())?;
    let questions = rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?;
    let mut ids_stmt = conn
        .prepare(&format!("SELECT DISTINCT q.set_id {from} WHERE {where_str} ORDER BY q.set_id"))
        .map_err(|e| e.to_string())?;
    let matched_set_ids = ids_stmt
        .query_map(rusqlite::params_from_iter(args.iter()), |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    Ok(BankResult { total, questions, matched_set_ids })
}

/// 当前筛选条件命中的全部题目 ID（用于跨分页全选），顺序与列表一致。
pub fn list_bank_ids(conn: &Connection, f: &BankFilters) -> Result<Vec<i64>, String> {
    let (where_str, args) = bank_where(conn, f)?;
    let order = bank_order(f.sort.as_deref());
    let sql = format!("SELECT q.id FROM questions q LEFT JOIN sets s ON s.id=q.set_id WHERE {where_str} ORDER BY {order}");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let rows = stmt.query_map(rusqlite::params_from_iter(args.iter()), |r| r.get::<_, i64>(0)).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

/// 题库中未归档题目的题型及数量，按数量降序、题型名升序。
pub fn list_qtypes(conn: &Connection) -> Result<Vec<QTypeInfo>, String> {
    let mut stmt = conn
        .prepare("SELECT qtype,COUNT(*) FROM questions WHERE archived=0 GROUP BY qtype ORDER BY COUNT(*) DESC, qtype ASC")
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| Ok(QTypeInfo { qtype: r.get(0)?, count: r.get(1)? }))
        .map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn attempt_summary(conn: &Connection, id: i64) -> Result<AttemptSummary, String> {
    conn.query_row(
        "SELECT a.id,a.set_id,a.title,a.mode,a.status,a.started_at,a.finished_at,a.total_score,a.max_score,
         (SELECT COUNT(*) FROM attempt_questions q WHERE q.attempt_id=a.id),
         (SELECT COUNT(*) FROM answers x WHERE x.attempt_id=a.id AND trim(x.raw)<>''),
         (SELECT MAX(x.updated_at) FROM answers x WHERE x.attempt_id=a.id AND trim(x.raw)<>''),
         (SELECT COUNT(*) FROM answers x WHERE x.attempt_id=a.id AND trim(x.raw)<>'' AND (x.graded_by='pending' OR x.is_correct IS NULL)),
         a.time_limit,a.timer_deadline_ms,
         (SELECT COUNT(*) FROM answers x WHERE x.attempt_id=a.id AND trim(x.raw)<>'' AND x.is_correct=0)
         FROM attempts a WHERE a.id=?",
        params![id],
        |r| Ok(AttemptSummary {
            id: r.get(0)?, set_id: r.get(1)?, title: r.get(2)?, mode: r.get(3)?, status: r.get(4)?,
            started_at: r.get(5)?, finished_at: r.get(6)?, total_score: r.get(7)?, max_score: r.get(8)?,
            question_count: r.get(9)?, answered_count: r.get(10)?, pending_count: r.get(12)?, last_saved_at: r.get(11)?,
            time_limit: r.get(13)?, timer_deadline_ms: r.get(14)?, zero_count: r.get(15)?,
        }),
    )
    .map_err(|e| e.to_string())
}

/// 练习详情只读开始练习时写下的快照：改题库分值、改题型、删卷或撤销导入都不会改变历史。
pub fn get_attempt_detail(conn: &Connection, id: i64) -> Result<AttemptDetail, String> {
    let summary = attempt_summary(conn, id)?;
    let (time_limit, timer_deadline_ms): (i64, Option<i64>) = conn
        .query_row("SELECT time_limit,timer_deadline_ms FROM attempts WHERE id=?", params![id], |r| Ok((r.get(0)?, r.get(1)?)))
        .map_err(|e| e.to_string())?;
    let mut answers: HashMap<i64, (String, Option<i64>, i64, Option<String>, String)> = HashMap::new();
    {
        let mut stmt = conn.prepare("SELECT question_id,raw,is_correct,score,graded_by,comment FROM answers WHERE attempt_id=?").map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![id], |r| Ok((r.get::<_, i64>(0)?, (r.get::<_, String>(1)?, r.get(2)?, r.get(3)?, r.get(4)?, r.get::<_, String>(5)?)))).map_err(|e| e.to_string())?;
        for row in rows {
            let (qid, data) = row.map_err(|e| e.to_string())?;
            answers.insert(qid, data);
        }
    }
    let mut questions = vec![];
    let mut ids = vec![];
    {
        let mut stmt = conn
            .prepare("SELECT question_id,set_id,section_id,material_id,number,label,qtype,stem,options_json,answer_json,explanation,points,position,source,tags_json,archived FROM attempt_questions WHERE attempt_id=? ORDER BY slot, question_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![id], row_to_question).map_err(|e| e.to_string())?;
        for row in rows {
            let q = row.map_err(|e| e.to_string())?;
            let a = answers.get(&q.id).cloned().unwrap_or(("".into(), None, 0, None, String::new()));
            ids.push(q.id);
            let graded = a.3.is_some() && a.3.as_deref() != Some("pending") && a.3.as_deref() != Some("unanswered");
            questions.push(AttemptQuestion {
                question: q,
                answer_raw: a.0,
                is_correct: a.1,
                score: if graded || a.3.is_some() { Some(a.2) } else { None },
                graded_by: a.3,
                comment: a.4,
            });
        }
    }
    let sections: Vec<Section> = {
        let mut stmt = conn
            .prepare("SELECT section_id,set_id,key,title,subtitle,kind,position,audio_file,material_id FROM attempt_sections WHERE attempt_id=? ORDER BY position, section_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |r| Ok(Section {
                id: r.get(0)?, set_id: r.get(1)?, key: r.get(2)?, title: r.get(3)?, subtitle: r.get(4)?,
                kind: r.get(5)?, position: r.get(6)?, audio_file: r.get(7)?, material_id: r.get(8)?,
            }))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    let materials: Vec<Material> = {
        let mut stmt = conn
            .prepare("SELECT material_id,set_id,key,title,content FROM attempt_materials WHERE attempt_id=? ORDER BY material_id")
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![id], |r| Ok(Material { id: r.get(0)?, set_id: r.get(1)?, key: r.get(2)?, title: r.get(3)?, content: r.get(4)? }))
            .map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    // 整卷快照独立于题库：删卷后 attempts.set_id 会被置空，但 attempt_sets 仍在，继续用它显示标题、配乐与整卷信息。
    let set = conn.query_row(
            "SELECT set_id,title,subtitle,year,duration_minutes,source,audio_file,description,tags_json,folder_id FROM attempt_sets WHERE attempt_id=?",
            params![id],
            |r| {
                let total_points: i64 = questions.iter().map(|q| q.question.points).sum();
                let s = SetSummary {
                    id: r.get(0)?,
                    title: r.get(1)?,
                    subtitle: r.get(2)?,
                    year: r.get(3)?,
                    duration_minutes: r.get(4)?,
                    source: r.get(5)?,
                    audio_file: r.get(6)?,
                    description: r.get(7)?,
                    question_count: questions.len() as i64,
                    section_count: sections.len() as i64,
                    total_points,
                    last_attempt_at: Some(summary.started_at.clone()),
                    tags: parse_tags(r.get::<_, Option<String>>(8)?),
                    folder_id: r.get(9)?,
                };
                Ok(s)
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;
    let registered_mistake_ids: Vec<i64> = {
        let mut stmt = conn.prepare("SELECT question_id FROM mistake_events WHERE attempt_id=? ORDER BY question_id").map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![id], |r| r.get::<_, i64>(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    Ok(AttemptDetail { summary, question_ids: ids, questions, sections, materials, time_limit, timer_deadline_ms, registered_mistake_ids, set })
}

fn records_where(from: &Option<String>, to: &Option<String>, status: &Option<String>) -> (String, Vec<rusqlite::types::Value>) {
    use rusqlite::types::Value as SqlValue;
    let mut where_sql = "a.status IN ('submitted','in_progress')".to_string();
    let mut args: Vec<SqlValue> = Vec::new();
    if let Some(v) = from.as_ref().filter(|v| !v.is_empty()) {
        where_sql.push_str(" AND date(COALESCE(a.finished_at,a.started_at))>=date(?)");
        args.push(SqlValue::Text(v.clone()));
    }
    if let Some(v) = to.as_ref().filter(|v| !v.is_empty()) {
        where_sql.push_str(" AND date(COALESCE(a.finished_at,a.started_at))<=date(?)");
        args.push(SqlValue::Text(v.clone()));
    }
    match status.as_deref() {
        Some("in_progress") => where_sql.push_str(" AND a.status='in_progress'"),
        Some("pending") => where_sql.push_str(&format!(" AND a.status='submitted' AND EXISTS (SELECT 1 FROM answers x WHERE x.attempt_id=a.id AND {PENDING_ANSWER_WHERE})")),
        Some("done") => where_sql.push_str(&format!(" AND a.status='submitted' AND NOT EXISTS (SELECT 1 FROM answers x WHERE x.attempt_id=a.id AND {PENDING_ANSWER_WHERE})")),
        _ => {}
    }
    (where_sql, args)
}

const RECORD_ORDER: &str = " ORDER BY COALESCE(a.finished_at,(SELECT MAX(x.updated_at) FROM answers x WHERE x.attempt_id=a.id AND trim(x.raw)<>''),a.started_at) DESC, a.id DESC";

/// 练习记录（含进行中）按日期筛选后分页，同时返回筛选结果真实总数。
pub fn list_records(conn: &Connection, from: Option<String>, to: Option<String>, status: Option<String>, limit: Option<i64>, offset: Option<i64>) -> Result<(Vec<AttemptSummary>, i64), String> {
    let (where_sql, args) = records_where(&from, &to, &status);
    let total: i64 = conn
        .query_row(&format!("SELECT COUNT(*) FROM attempts a WHERE {where_sql}"), rusqlite::params_from_iter(args.iter()), |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let limit = limit.unwrap_or(100).clamp(1, 500);
    let offset = offset.unwrap_or(0).max(0);
    let sql = format!("SELECT a.id FROM attempts a WHERE {where_sql}{RECORD_ORDER} LIMIT {limit} OFFSET {offset}");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let ids: Vec<i64> = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    let mut out = vec![];
    for id in ids {
        out.push(attempt_summary(conn, id)?);
    }
    Ok((out, total))
}

const HOME_RECENT_LIMIT: i64 = 20;
const HOME_DONE_LIMIT: i64 = 6;
const PENDING_ANSWER_WHERE: &str = "trim(x.raw)<>'' AND (x.graded_by='pending' OR x.is_correct IS NULL)";

fn attempt_ids_by_sql(conn: &Connection, sql: &str) -> Result<Vec<i64>, String> {
    let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| r.get::<_, i64>(0)).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

fn attempt_summaries(conn: &Connection, ids: &[i64]) -> Result<Vec<AttemptSummary>, String> {
    let mut out = Vec::with_capacity(ids.len());
    for id in ids {
        out.push(attempt_summary(conn, *id)?);
    }
    Ok(out)
}

/// 首页按状态在全库统计数量，并取最近待办；较早的草稿和待评不会因最近的记录分页而消失。
/// 草稿先从全库按紧急程度选出：已到时优先，其次最早截止的限时练习，最后才是最近保存的不限时草稿；
/// 截取前 20 条发生在排序之后，避免大量较新的普通草稿把已到时或最早截止的草稿挤出首页。
pub fn home_overview(conn: &Connection) -> Result<HomeOverview, String> {
    let in_progress_count: i64 = conn
        .query_row("SELECT COUNT(*) FROM attempts WHERE status='in_progress'", [], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    let pending_attempt_count: i64 = conn
        .query_row(
            &format!("SELECT COUNT(*) FROM attempts a WHERE a.status='submitted' AND EXISTS (SELECT 1 FROM answers x WHERE x.attempt_id=a.id AND {PENDING_ANSWER_WHERE})"),
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let pending_question_count: i64 = conn
        .query_row(
            &format!("SELECT COUNT(*) FROM answers x JOIN attempts a ON a.id=x.attempt_id WHERE a.status='submitted' AND {PENDING_ANSWER_WHERE}"),
            [],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let now_ms = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0);
    let draft_ids = {
        let sql = format!(
            "SELECT a.id FROM attempts a WHERE a.status='in_progress' ORDER BY \
             CASE WHEN a.timer_deadline_ms IS NOT NULL AND a.timer_deadline_ms <= ?1 THEN 0 \
                  WHEN a.timer_deadline_ms IS NOT NULL THEN 1 ELSE 2 END ASC, \
             CASE WHEN a.timer_deadline_ms IS NOT NULL THEN a.timer_deadline_ms END ASC, \
             COALESCE((SELECT MAX(x.updated_at) FROM answers x WHERE x.attempt_id=a.id AND trim(x.raw)<>''),a.started_at) DESC, \
             a.id DESC LIMIT {HOME_RECENT_LIMIT}"
        );
        let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![now_ms], |r| r.get::<_, i64>(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    let pending_ids = attempt_ids_by_sql(
        conn,
        &format!(
            "SELECT a.id FROM attempts a WHERE a.status='submitted' AND EXISTS (SELECT 1 FROM answers x WHERE x.attempt_id=a.id AND {PENDING_ANSWER_WHERE}){RECORD_ORDER} LIMIT {HOME_RECENT_LIMIT}"
        ),
    )?;
    let done_ids = attempt_ids_by_sql(
        conn,
        &format!(
            "SELECT a.id FROM attempts a WHERE a.status='submitted' AND NOT EXISTS (SELECT 1 FROM answers x WHERE x.attempt_id=a.id AND {PENDING_ANSWER_WHERE}){RECORD_ORDER} LIMIT {HOME_DONE_LIMIT}"
        ),
    )?;
    Ok(HomeOverview {
        in_progress_count,
        pending_attempt_count,
        pending_question_count,
        drafts: attempt_summaries(conn, &draft_ids)?,
        pending_attempts: attempt_summaries(conn, &pending_ids)?,
        recent_done: attempt_summaries(conn, &done_ids)?,
    })
}

/// 进行中的草稿列表，可按试卷和模式过滤；试卷入口用它按自己的试卷查草稿，不再从记录分页里碰运气。
pub fn list_drafts(conn: &Connection, set_id: Option<i64>, mode: Option<String>) -> Result<Vec<AttemptSummary>, String> {
    use rusqlite::types::Value as SqlValue;
    let mut sql = "SELECT a.id FROM attempts a WHERE a.status='in_progress'".to_string();
    let mut args: Vec<SqlValue> = Vec::new();
    if let Some(sid) = set_id {
        sql.push_str(" AND a.set_id=?");
        args.push(SqlValue::Integer(sid));
    }
    if let Some(m) = mode.filter(|m| !m.is_empty()) {
        sql.push_str(" AND a.mode=?");
        args.push(SqlValue::Text(m));
    }
    sql.push_str(RECORD_ORDER);
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let ids: Vec<i64> = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?
        .collect::<Result<Vec<_>, _>>()
        .map_err(|e| e.to_string())?;
    attempt_summaries(conn, &ids)
}

pub fn list_record_ids(conn: &Connection, from: Option<String>, to: Option<String>, status: Option<String>) -> Result<Vec<i64>, String> {
    let (where_sql, args) = records_where(&from, &to, &status);
    let sql = format!("SELECT a.id FROM attempts a WHERE {where_sql}{RECORD_ORDER}");
    let mut stmt = conn.prepare(&sql).map_err(|e| e.to_string())?;
    let ids = stmt
        .query_map(rusqlite::params_from_iter(args.iter()), |r| r.get::<_, i64>(0))
        .map_err(|e| e.to_string())?;
    ids.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn list_mistakes(conn: &Connection) -> Result<Vec<Mistake>, String> {
    let mut stmt = conn.prepare(
        "SELECT m.id,q.id,q.set_id,q.section_id,q.material_id,q.number,q.label,q.qtype,q.stem,q.options_json,q.answer_json,q.explanation,q.points,q.position,q.source,q.tags_json,q.archived,
         s.title,sec.title,m.wrong_count,m.correct_streak,m.last_wrong_at,m.last_correct_at,m.status,m.origin,m.due_at,m.note,m.manual_added
         FROM mistakes m JOIN questions q ON q.id=m.question_id
         LEFT JOIN sets s ON s.id=q.set_id LEFT JOIN sections sec ON sec.id=q.section_id
         ORDER BY date(m.due_at) ASC, m.id DESC",
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| {
        let q = Question {
            id: r.get(1)?, set_id: r.get(2)?, section_id: r.get(3)?, material_id: r.get(4)?, number: r.get(5)?,
            label: r.get(6)?, qtype: r.get(7)?, stem: r.get(8)?,
            options: serde_json::from_str(&r.get::<_, String>(9)?).unwrap_or_default(),
            answer: serde_json::from_str(&r.get::<_, String>(10)?).unwrap_or(Value::Null),
            explanation: r.get(11)?, points: r.get(12)?, position: r.get(13)?, source: r.get(14)?,
            tags: serde_json::from_str(&r.get::<_, String>(15)?).unwrap_or_default(), archived: r.get::<_, i64>(16)? != 0,
        };
        Ok(Mistake {
            id: r.get(0)?, question_id: q.id, question: q,
            set_title: r.get(17)?, section_title: r.get(18)?, wrong_count: r.get(19)?, correct_streak: r.get(20)?,
            last_wrong_at: r.get(21)?, last_correct_at: r.get(22)?, status: r.get(23)?, origin: r.get(24)?,
            due_at: r.get(25)?, note: r.get(26)?, manual_added: r.get::<_, i64>(27)? != 0,
        })
    }).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

pub fn list_folders(conn: &Connection) -> Result<Vec<Folder>, String> {
    let mut stmt = conn.prepare(
        "SELECT f.id,f.name,f.parent_id,f.sort,
         (SELECT COUNT(*) FROM sets s WHERE s.folder_id=f.id),
         (SELECT COUNT(*) FROM questions q WHERE q.folder_id=f.id)
         FROM folders f ORDER BY f.sort,f.id",
    ).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| Ok(Folder { id: r.get(0)?, name: r.get(1)?, parent_id: r.get(2)?, sort: r.get(3)?, set_count: r.get(4)?, question_count: r.get(5)?, children: vec![] })).map_err(|e| e.to_string())?;
    let flat: Vec<Folder> = rows.collect::<Result<_, _>>().map_err(|e| e.to_string())?;
    let mut by_parent: HashMap<Option<i64>, Vec<Folder>> = HashMap::new();
    let ids: std::collections::HashSet<i64> = flat.iter().map(|f| f.id).collect();
    for f in flat {
        let parent = if f.parent_id.map(|p| ids.contains(&p)).unwrap_or(false) { f.parent_id } else { None };
        by_parent.entry(parent).or_default().push(f);
    }
    fn attach(id: Option<i64>, map: &mut HashMap<Option<i64>, Vec<Folder>>) -> Vec<Folder> {
        let mut list = map.remove(&id).unwrap_or_default();
        for f in &mut list { f.children = attach(Some(f.id), map); }
        list
    }
    Ok(attach(None, &mut by_parent))
}

/// 收录错题：
/// - 带 attempt_id 时表示这次练习里这道题确实做错了；同一次练习重复收录完全幂等，
///   不同的新练习再次收录才会把错误次数 +1、连对清零、状态恢复待学习；不会改写手动收录标记；
/// - 不带 attempt_id 是手动收录：不增加错误次数；重复点击幂等；若原题已掌握则恢复待学习。
pub fn add_mistake(conn: &Connection, qid: i64, origin: &str, attempt_id: Option<i64>) -> Result<(), String> {
    let ts = now();
    let existing: Option<(i64, String)> = conn
        .query_row("SELECT id,status FROM mistakes WHERE question_id=?", params![qid], |r| Ok((r.get(0)?, r.get(1)?)))
        .optional()
        .map_err(|e| e.to_string())?;
    let Some(aid) = attempt_id else {
        match existing {
            None => {
                let exists_q: i64 = conn.query_row("SELECT COUNT(*) FROM questions WHERE id=?", params![qid], |r| r.get(0)).map_err(|e| e.to_string())?;
                if exists_q == 0 { return Err("题目不存在，可能已被删除。".into()); }
                conn.execute(
                    "INSERT INTO mistakes(question_id,origin,wrong_count,correct_streak,last_wrong_at,status,due_at,note,manual_added) VALUES(?,?,0,0,NULL,'learning','','',1)",
                    params![qid, origin],
                ).map_err(|e| e.to_string())?;
            }
            Some((id, status)) => {
                if status == "mastered" {
                    conn.execute("UPDATE mistakes SET status='learning', correct_streak=0, manual_added=1, due_at='' WHERE id=?", params![id]).map_err(|e| e.to_string())?;
                } else {
                    conn.execute("UPDATE mistakes SET manual_added=1, due_at='' WHERE id=?", params![id]).map_err(|e| e.to_string())?;
                }
            }
        }
        return Ok(());
    };
    let in_attempt: i64 = conn
        .query_row("SELECT COUNT(*) FROM attempt_questions WHERE attempt_id=? AND question_id=?", params![aid, qid], |r| r.get(0))
        .map_err(|e| e.to_string())?;
    if in_attempt == 0 {
        return Err("这道题不属于这次练习，无法按练习收录。".into());
    }
    let already: Option<i64> = conn
        .query_row("SELECT 1 FROM mistake_events WHERE attempt_id=? AND question_id=?", params![aid, qid], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if already.is_some() {
        return Ok(());
    }
    conn.execute(
        "INSERT INTO mistake_events(attempt_id,question_id,created_at) VALUES(?,?,?)",
        params![aid, qid, ts],
    ).map_err(|e| e.to_string())?;
    match existing {
        None => {
            // 题不在题库（只存在于快照）时不写错题本，避免外键失败；它仍保留在历史里。
            let exists_q: i64 = conn.query_row("SELECT COUNT(*) FROM questions WHERE id=?", params![qid], |r| r.get(0)).map_err(|e| e.to_string())?;
            if exists_q == 0 { return Ok(()); }
            conn.execute(
                "INSERT INTO mistakes(question_id,origin,wrong_count,correct_streak,last_wrong_at,status,due_at,note,manual_added) VALUES(?,?,1,0,?,'learning','','',0)",
                params![qid, origin, ts],
            ).map_err(|e| e.to_string())?;
        }
        Some((id, _)) => {
            conn.execute(
                "UPDATE mistakes SET wrong_count=wrong_count+1, correct_streak=0, status='learning', last_wrong_at=?, due_at='', origin=? WHERE id=?",
                params![ts, origin, id],
            ).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

pub fn get_import_batch(conn: &Connection, batch_id: i64) -> Result<ImportedBatch, String> {
    conn.query_row("SELECT id,set_id,title FROM import_batches WHERE id=?", params![batch_id], |r| {
        Ok(ImportedBatch { batch_id: r.get(0)?, set_id: r.get(1)?, title: r.get(2)? })
    })
    .optional()
    .map_err(|e| e.to_string())?
    .ok_or_else(|| "导入批次不存在。".to_string())
}
