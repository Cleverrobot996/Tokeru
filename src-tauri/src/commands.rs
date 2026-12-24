use crate::ai;
use crate::db::{self, now, put_setting, Db};
use crate::grading;
use crate::models::*;
use crate::repo;
use rusqlite::{params, Connection, OptionalExtension};
use serde_json::{json, Value};
use std::fs;
use std::path::{Path, PathBuf};
use tauri::State;

type R<T> = Result<T, String>;

fn lock<'a>(state: &'a State<'_, Db>) -> std::sync::MutexGuard<'a, rusqlite::Connection> {
    state.conn.lock().unwrap()
}

#[tauri::command]
pub fn list_sets(state: State<'_, Db>) -> R<Vec<SetSummary>> {
    let conn = lock(&state);
    repo::list_set_summaries(&conn)
}

#[tauri::command]
pub fn get_set(state: State<'_, Db>, set_id: Option<i64>) -> R<SetDetail> {
    let conn = lock(&state);
    repo::get_set_detail(&conn, set_id)
}

#[tauri::command]
pub fn list_bank(state: State<'_, Db>, filters: BankFilters) -> R<BankResult> {
    let conn = lock(&state);
    repo::list_bank(&conn, &filters)
}

#[tauri::command]
pub fn list_qtypes(state: State<'_, Db>) -> R<Vec<QTypeInfo>> {
    let conn = lock(&state);
    repo::list_qtypes(&conn)
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn deadline_from_minutes(minutes: i64) -> Option<i64> {
    if minutes > 0 { Some(now_ms() + minutes * 60_000) } else { None }
}

const MAX_TIMER_MINUTES: i64 = 1440;

fn validate_time_limit(minutes: i64) -> R<()> {
    if !(0..=MAX_TIMER_MINUTES).contains(&minutes) {
        return Err("倒计时需要在 0 到 1440 分钟之间。".into());
    }
    Ok(())
}

/// 开始练习时把题目、分区、材料、整卷信息与当时分值一起写成快照，并确定计分依据。
/// 调用方提供事务，方便「重新开始」把新建与清除放在同一个原子操作里。
fn create_attempt_in_tx(tx: &rusqlite::Transaction, set_id: Option<i64>, question_ids: Option<Vec<i64>>, mode: Option<String>, title: Option<String>, time_limit: Option<i64>) -> R<i64> {
    let raw_ids: Vec<i64> = match question_ids {
        Some(v) if !v.is_empty() => v,
        _ => {
            let sid = set_id.ok_or("至少选一道题。")?;
            let mut stmt = tx.prepare("SELECT id FROM questions WHERE set_id=? ORDER BY position,number").map_err(|e| e.to_string())?;
            let rows = stmt.query_map(params![sid], |r| r.get(0)).map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<i64>, _>>().map_err(|e| e.to_string())?
        }
    };
    let mut ids: Vec<i64> = Vec::new();
    for id in raw_ids {
        if !ids.contains(&id) { ids.push(id); }
    }
    if ids.is_empty() { return Err("至少选一道题。".into()); }
    let mode_s = mode.unwrap_or_else(|| "custom".into());
    // 整卷未显式传时长时读取设置里的默认计时（0 表示不限时）。
    let minutes = match time_limit {
        Some(v) => { validate_time_limit(v)?; v }
        None if mode_s == "exam" => setting(tx, "default_timer", "0").parse::<i64>().unwrap_or(0).clamp(0, MAX_TIMER_MINUTES),
        None => 0,
    };
    let deadline = deadline_from_minutes(minutes);
    let mut snapshots: Vec<Question> = Vec::with_capacity(ids.len());
    for id in &ids {
        let q = repo::question_by_id(tx, *id).map_err(|_| format!("题目 {id} 不存在或已删除。"))?;
        snapshots.push(q);
    }
    let title = title.unwrap_or_else(|| {
        set_id.and_then(|sid| tx.query_row("SELECT title FROM sets WHERE id=?", params![sid], |r| r.get::<_, String>(0)).ok()).unwrap_or_else(|| "自选题".into())
    });
    let max_score: i64 = snapshots.iter().map(|q| q.points.max(0)).sum();
    tx.execute(
        "INSERT INTO attempts(set_id,title,mode,status,started_at,time_limit,total_score,max_score,question_ids_json,paper_answers_json,timer_deadline_ms) VALUES(?,?,?, 'in_progress',?,?,0,?,?,'{}',?)",
        params![set_id, title, mode_s, now(), minutes, max_score, serde_json::to_string(&ids).unwrap(), deadline],
    ).map_err(|e| e.to_string())?;
    let attempt_id = tx.last_insert_rowid();
    if let Some(sid) = set_id {
        if let Ok(s) = repo::set_summary(tx, Some(sid)) {
            tx.execute(
                "INSERT OR IGNORE INTO attempt_sets(attempt_id,set_id,title,subtitle,year,duration_minutes,source,audio_file,description,tags_json,folder_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                params![attempt_id, s.id, s.title, s.subtitle, s.year, s.duration_minutes, s.source, s.audio_file, s.description, serde_json::to_string(&s.tags).unwrap_or_else(|_| "[]".into()), s.folder_id],
            ).map_err(|e| e.to_string())?;
        }
    }
    let mut seen_sections: std::collections::HashSet<i64> = std::collections::HashSet::new();
    let mut seen_materials: std::collections::HashSet<i64> = std::collections::HashSet::new();
    for (slot, q) in snapshots.iter().enumerate() {
        tx.execute(
            "INSERT INTO attempt_questions(attempt_id,question_id,slot,position,number,label,set_id,section_id,material_id,qtype,stem,options_json,answer_json,explanation,points,source,tags_json,archived)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
            params![
                attempt_id, q.id, slot as i64, q.position, q.number, q.label, q.set_id, q.section_id, q.material_id,
                q.qtype, q.stem, serde_json::to_string(&q.options).unwrap_or_else(|_| "[]".into()),
                serde_json::to_string(&q.answer).unwrap_or_else(|_| "{}".into()), q.explanation, q.points, q.source,
                serde_json::to_string(&q.tags).unwrap_or_else(|_| "[]".into()), if q.archived { 1 } else { 0 }
            ],
        ).map_err(|e| e.to_string())?;
        if seen_sections.insert(q.section_id) {
            if let Ok(s) = repo::section_by_id(tx, q.section_id) {
                tx.execute(
                    "INSERT OR IGNORE INTO attempt_sections(attempt_id,section_id,set_id,key,title,subtitle,kind,position,audio_file,material_id) VALUES(?,?,?,?,?,?,?,?,?,?)",
                    params![attempt_id, s.id, s.set_id, s.key, s.title, s.subtitle, s.kind, s.position, s.audio_file, s.material_id],
                ).map_err(|e| e.to_string())?;
            }
        }
        if let Some(mid) = q.material_id {
            if seen_materials.insert(mid) {
                if let Ok(m) = repo::material_by_id(tx, mid) {
                    tx.execute(
                        "INSERT OR IGNORE INTO attempt_materials(attempt_id,material_id,set_id,key,title,content) VALUES(?,?,?,?,?,?)",
                        params![attempt_id, m.id, m.set_id, m.key, m.title, m.content],
                    ).map_err(|e| e.to_string())?;
                }
            }
        }
    }
    Ok(attempt_id)
}

#[tauri::command]
pub fn create_attempt(state: State<'_, Db>, set_id: Option<i64>, question_ids: Option<Vec<i64>>, mode: Option<String>, title: Option<String>, time_limit: Option<i64>) -> R<i64> {
    let mut conn = lock(&state);
    create_attempt_db(&mut conn, set_id, question_ids, mode, title, time_limit)
}

pub(crate) fn create_attempt_db(conn: &mut Connection, set_id: Option<i64>, question_ids: Option<Vec<i64>>, mode: Option<String>, title: Option<String>, time_limit: Option<i64>) -> R<i64> {
    use rusqlite::TransactionBehavior;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
    let id = create_attempt_in_tx(&tx, set_id, question_ids, mode, title, time_limit)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(id)
}

fn delete_attempt_rows(conn: &Connection, attempt_id: i64) -> R<()> {
    for table in ["answers", "attempt_questions", "attempt_sections", "attempt_materials", "attempt_sets", "mistake_events"] {
        conn.execute(&format!("DELETE FROM {table} WHERE attempt_id=?"), params![attempt_id]).map_err(|e| e.to_string())?;
    }
    conn.execute("DELETE FROM attempts WHERE id=?", params![attempt_id]).map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn delete_attempt_db(conn: &mut Connection, attempt_id: i64) -> R<()> {
    use rusqlite::TransactionBehavior;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
    delete_attempt_rows(&tx, attempt_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

/// 重新开始一份整卷练习：先核对旧草稿确属这份试卷且仍在进行中，
/// 在同一事务内创建新练习并清除旧草稿；任何一步失败都保留旧草稿和答案。
pub(crate) fn restart_attempt_db(conn: &mut Connection, old_attempt_id: i64, set_id: i64, title: Option<String>, time_limit: Option<i64>) -> R<i64> {
    use rusqlite::TransactionBehavior;
    let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate).map_err(|e| e.to_string())?;
    let old: Option<(String, Option<i64>, String)> = tx
        .query_row("SELECT status,set_id,mode FROM attempts WHERE id=?", params![old_attempt_id], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .optional()
        .map_err(|e| e.to_string())?;
    let (status, old_set, old_mode) = old.ok_or("要重新开始的练习不存在。")?;
    if status != "in_progress" {
        return Err("要重新开始的练习已经不在进行中。".into());
    }
    if old_set != Some(set_id) {
        return Err("要清除的草稿不属于当前试卷。".into());
    }
    if old_mode != "exam" {
        return Err("只能重新开始整卷练习的草稿。".into());
    }
    let next = create_attempt_in_tx(&tx, Some(set_id), None, Some("exam".into()), title, time_limit)?;
    delete_attempt_rows(&tx, old_attempt_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(next)
}

#[tauri::command]
pub fn restart_attempt(state: State<'_, Db>, attempt_id: i64, set_id: i64, title: Option<String>, time_limit: Option<i64>) -> R<i64> {
    let mut conn = lock(&state);
    restart_attempt_db(&mut conn, attempt_id, set_id, title, time_limit)
}

/* 同一份试卷如果还有没交卷的整卷练习，就直接接着做，避免每次进页面都新建一条空记录。 */
#[tauri::command]
pub fn resume_attempt(state: State<'_, Db>, set_id: i64, mode: Option<String>) -> R<Option<i64>> {
    let conn = lock(&state);
    // 整卷入口只接整卷练习；自选题/错题复习各有自己的 mode，不能混用同一条未完成记录。
    let mode = mode.unwrap_or_else(|| "exam".into());
    conn.query_row(
        "SELECT id FROM attempts WHERE status='in_progress' AND set_id=? AND mode=? ORDER BY id DESC LIMIT 1",
        params![set_id, mode],
        |r| r.get::<_, i64>(0),
    )
    .optional()
    .map_err(|e| e.to_string())
}

#[tauri::command]
pub fn get_attempt(state: State<'_, Db>, attempt_id: i64) -> R<AttemptDetail> {
    let conn = lock(&state);
    repo::get_attempt_detail(&conn, attempt_id)
}

/// 保存作答：已交卷一律拒绝；只允许保存本次练习快照里的题目；可选版本号防止晚到的旧写入覆盖新作答。
#[tauri::command]
pub fn save_answer(state: State<'_, Db>, attempt_id: i64, question_id: i64, raw: String, version: Option<i64>) -> R<()> {
    let conn = lock(&state);
    save_answer_db(&conn, attempt_id, question_id, raw, version)
}

pub(crate) fn save_answer_db(conn: &Connection, attempt_id: i64, question_id: i64, raw: String, version: Option<i64>) -> R<()> {
    let status: Option<String> = conn.query_row("SELECT status FROM attempts WHERE id=?", params![attempt_id], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    let status = status.ok_or("练习不存在。")?;
    if status != "in_progress" {
        return Err("这次练习已经交卷，不能再修改答案。".into());
    }
    let points: Option<i64> = conn
        .query_row("SELECT points FROM attempt_questions WHERE attempt_id=? AND question_id=?", params![attempt_id, question_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let points = points.ok_or("这道题不属于这次练习。")?;
    let existing_version: Option<i64> = conn
        .query_row("SELECT version FROM answers WHERE attempt_id=? AND question_id=?", params![attempt_id, question_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let next_version = match (version, existing_version) {
        (Some(v), Some(old)) if v < old => return Ok(()),
        (Some(v), _) => v,
        (None, Some(old)) => old + 1,
        (None, None) => 1,
    };
    conn.execute(
        "INSERT INTO answers(attempt_id,question_id,raw,is_correct,score,max_score,graded_by,updated_at,version) VALUES(?,?,?,NULL,0,?,'auto',?,?)
         ON CONFLICT(attempt_id,question_id) DO UPDATE SET raw=excluded.raw, updated_at=excluded.updated_at, version=excluded.version, max_score=excluded.max_score",
        params![attempt_id, question_id, raw, points, now(), next_version],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// 交卷在一个事务里完成：按快照判分、写入每题得分并更新整卷状态；重复交卷直接返回已有结果。
#[tauri::command]
pub fn submit_attempt(state: State<'_, Db>, attempt_id: i64) -> R<i64> {
    let mut conn = lock(&state);
    submit_attempt_db(&mut conn, attempt_id)
}

pub(crate) fn submit_attempt_db(conn: &mut Connection, attempt_id: i64) -> R<i64> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let status: Option<String> = tx.query_row("SELECT status FROM attempts WHERE id=?", params![attempt_id], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    let status = status.ok_or("练习不存在。")?;
    if status == "submitted" {
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(attempt_id);
    }
    let detail = repo::get_attempt_detail(&tx, attempt_id)?;
    let mut total = 0i64;
    let mut max_score = 0i64;
    for aq in &detail.questions {
        let g = grading::grade_one(&aq.question, &aq.answer_raw);
        total += g.score;
        max_score += aq.question.points;
        tx.execute(
            "INSERT INTO answers(attempt_id,question_id,raw,is_correct,score,max_score,graded_by,updated_at) VALUES(?,?,?,?,?,?,?,?)
             ON CONFLICT(attempt_id,question_id) DO UPDATE SET raw=excluded.raw,is_correct=excluded.is_correct,score=excluded.score,max_score=excluded.max_score,graded_by=excluded.graded_by,updated_at=excluded.updated_at,version=COALESCE(answers.version,0)+1",
            params![attempt_id, aq.question.id, aq.answer_raw, g.is_correct, g.score, aq.question.points, g.graded_by, now()],
        ).map_err(|e| e.to_string())?;
    }
    let changed = tx
        .execute(
            "UPDATE attempts SET status='submitted',finished_at=?,total_score=?,max_score=? WHERE id=? AND status='in_progress'",
            params![now(), total, max_score, attempt_id],
        )
        .map_err(|e| e.to_string())?;
    if changed == 0 {
        tx.commit().map_err(|e| e.to_string())?;
        return Ok(attempt_id);
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(attempt_id)
}

/// 自评用交卷快照里的分值做满分，不会因为题库后来改分值而变化。
#[tauri::command]
pub fn self_grade(state: State<'_, Db>, attempt_id: i64, question_id: i64, score: i64) -> R<()> {
    let mut conn = lock(&state);
    self_grade_db(&mut conn, attempt_id, question_id, score)
}

pub(crate) fn self_grade_db(conn: &mut Connection, attempt_id: i64, question_id: i64, score: i64) -> R<()> {
    let status: Option<String> = conn.query_row("SELECT status FROM attempts WHERE id=?", params![attempt_id], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    let status = status.ok_or("练习不存在。")?;
    if status != "submitted" {
        return Err("交卷后才能评分。".into());
    }
    let max: Option<i64> = conn
        .query_row("SELECT points FROM attempt_questions WHERE attempt_id=? AND question_id=?", params![attempt_id, question_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let max = max.ok_or("这道题不属于这次练习。")?.max(0);
    let score = score.clamp(0, max);
    let is_correct = if score >= max { 1 } else if score > 0 { -1 } else { 0 };
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute(
        "INSERT INTO answers(attempt_id,question_id,raw,is_correct,score,max_score,graded_by,updated_at) VALUES(?,?,'',?,?,?,'self',?)
         ON CONFLICT(attempt_id,question_id) DO UPDATE SET score=excluded.score,is_correct=excluded.is_correct,max_score=excluded.max_score,graded_by='self',updated_at=excluded.updated_at,version=COALESCE(answers.version,0)+1",
        params![attempt_id, question_id, is_correct, score, max, now()],
    ).map_err(|e| e.to_string())?;
    let total: i64 = tx
        .query_row(
            "SELECT COALESCE(SUM(a.score),0) FROM answers a JOIN attempt_questions aq ON aq.attempt_id=a.attempt_id AND aq.question_id=a.question_id WHERE a.attempt_id=?",
            params![attempt_id],
            |r| r.get(0),
        )
        .map_err(|e| e.to_string())?;
    let max_total: i64 = tx.query_row("SELECT COALESCE(SUM(points),0) FROM attempt_questions WHERE attempt_id=?", params![attempt_id], |r| r.get(0)).map_err(|e| e.to_string())?;
    tx.execute("UPDATE attempts SET total_score=?,max_score=? WHERE id=?", params![total, max_total, attempt_id]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn list_records(state: State<'_, Db>, from: Option<String>, to: Option<String>, limit: Option<i64>, offset: Option<i64>, status: Option<String>) -> R<RecordPage> {
    let conn = lock(&state);
    let (records, total) = repo::list_records(&conn, from, to, status, limit, offset)?;
    Ok(RecordPage { total, records })
}

#[tauri::command]
pub fn get_home_overview(state: State<'_, Db>) -> R<HomeOverview> {
    let conn = lock(&state);
    repo::home_overview(&conn)
}

#[tauri::command]
pub fn list_drafts(state: State<'_, Db>, set_id: Option<i64>, mode: Option<String>) -> R<Vec<AttemptSummary>> {
    let conn = lock(&state);
    repo::list_drafts(&conn, set_id, mode)
}

#[tauri::command]
pub fn list_record_ids(state: State<'_, Db>, from: Option<String>, to: Option<String>, status: Option<String>) -> R<Vec<i64>> {
    let conn = lock(&state);
    repo::list_record_ids(&conn, from, to, status)
}

#[tauri::command]
pub fn list_bank_ids(state: State<'_, Db>, filters: BankFilters) -> R<Vec<i64>> {
    let conn = lock(&state);
    repo::list_bank_ids(&conn, &filters)
}

#[tauri::command]
pub fn get_questions(state: State<'_, Db>, question_ids: Vec<i64>) -> R<Vec<Question>> {
    let conn = lock(&state);
    let mut out = Vec::with_capacity(question_ids.len());
    for id in question_ids {
        if let Ok(q) = repo::question_by_id(&conn, id) { out.push(q); }
    }
    Ok(out)
}

/// 开始、修改或取消倒计时：把截止时刻（Unix 毫秒）落在练习记录上，返回给前端用于按真实时间计算剩余值。
#[tauri::command]
pub fn set_attempt_timer(state: State<'_, Db>, attempt_id: i64, minutes: Option<i64>) -> R<AttemptTimer> {
    let conn = lock(&state);
    set_attempt_timer_db(&conn, attempt_id, minutes)
}

pub(crate) fn set_attempt_timer_db(conn: &Connection, attempt_id: i64, minutes: Option<i64>) -> R<AttemptTimer> {
    let status: Option<String> = conn.query_row("SELECT status FROM attempts WHERE id=?", params![attempt_id], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    let status = status.ok_or("练习不存在。")?;
    if status != "in_progress" {
        return Err("这次练习已经交卷，不能再修改倒计时。".into());
    }
    let m = minutes.unwrap_or(0);
    validate_time_limit(m)?;
    let deadline = deadline_from_minutes(m);
    conn.execute("UPDATE attempts SET time_limit=?,timer_deadline_ms=? WHERE id=?", params![m, deadline, attempt_id]).map_err(|e| e.to_string())?;
    Ok(AttemptTimer { time_limit: m, timer_deadline_ms: deadline })
}

#[tauri::command]
pub fn delete_attempt(state: State<'_, Db>, attempt_id: i64) -> R<()> {
    let mut conn = lock(&state);
    delete_attempt_db(&mut conn, attempt_id)
}

#[tauri::command]
pub fn list_mistakes(state: State<'_, Db>) -> R<Vec<Mistake>> {
    let conn = lock(&state);
    repo::list_mistakes(&conn)
}

#[tauri::command]
pub fn collect_mistakes(state: State<'_, Db>, question_ids: Vec<i64>, origin: Option<String>, attempt_id: Option<i64>) -> R<()> {
    let mut conn = lock(&state);
    collect_mistakes_db(&mut conn, question_ids, origin, attempt_id)
}

pub(crate) fn collect_mistakes_db(conn: &mut Connection, question_ids: Vec<i64>, origin: Option<String>, attempt_id: Option<i64>) -> R<()> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for id in question_ids {
        repo::add_mistake(&tx, id, origin.as_deref().unwrap_or("manual"), attempt_id)?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn set_mistake_status(state: State<'_, Db>, mistake_id: i64, status: String) -> R<()> {
    let conn = lock(&state);
    set_mistake_status_db(&conn, mistake_id, &status)
}

pub(crate) fn set_mistake_status_db(conn: &Connection, mistake_id: i64, status: &str) -> R<()> {
    if status != "mastered" && status != "learning" {
        return Err("错题状态只能是待复习或已掌握。".into());
    }
    // 手动切换状态要同步连对次数：恢复待复习归零，标为已掌握记为 2 次连对并记录掌握时间；不能只取较大值。
    let changed = if status == "mastered" {
        conn.execute("UPDATE mistakes SET status='mastered',correct_streak=2,last_correct_at=? WHERE id=?", params![now(), mistake_id])
    } else {
        conn.execute("UPDATE mistakes SET status='learning',correct_streak=0 WHERE id=?", params![mistake_id])
    }.map_err(|e| e.to_string())?;
    if changed == 0 {
        return Err("错题不存在，可能已被删除。".into());
    }
    Ok(())
}

fn setting(conn: &rusqlite::Connection, key: &str, default: &str) -> String {
    db::get_setting(conn, key).unwrap_or_else(|| default.to_string())
}

fn setting_bool(conn: &rusqlite::Connection, key: &str, default: bool) -> bool {
    db::get_setting(conn, key).map(|v| v == "1").unwrap_or(default)
}

/// 读取 API Key，兼容旧版本使用的 deepseek_api_key。
fn api_key(conn: &rusqlite::Connection) -> String {
    let current = setting(conn, "api_key", "");
    if current.trim().is_empty() { setting(conn, "deepseek_api_key", "") } else { current }
}

/// 从地址推断协议。显式 provider 优先；这个函数只处理旧数据或视觉端点。
fn provider_from_base(base: &str) -> String {
    let b = base.trim().to_ascii_lowercase();
    if b.is_empty() {
        String::new()
    } else if b.contains("anthropic") {
        "anthropic".into()
    } else if b.contains("dashscope") || b.contains("aliyuncs") {
        "dashscope".into()
    } else if b.contains("deepseek") {
        "deepseek".into()
    } else if ["127.0.0.1", "localhost", "0.0.0.0", "[::1]"].iter().any(|h| b.contains(h)) {
        "ollama".into()
    } else {
        "openai".into()
    }
}

fn normalize_provider(provider: &str, base: &str) -> String {
    match provider.trim().to_ascii_lowercase().as_str() {
        "deepseek" | "openai" | "anthropic" | "ollama" | "dashscope" => provider.trim().to_ascii_lowercase(),
        _ => provider_from_base(base),
    }
}

#[derive(Clone)]
struct AiCall {
    key: String,
    base: String,
    model: String,
    provider: String,
    thinking: bool,
}

impl AiCall {
    fn ensure_ready(&self) -> R<()> {
        if self.base.trim().is_empty() || self.model.trim().is_empty() {
            return Err("未配置 AI 服务，请先到设置页填写 API 地址与模型。".into());
        }
        if self.key.trim().is_empty() && !is_local_base(&self.base) {
            return Err("还没有配置 API Key，请先到设置页填写。".into());
        }
        Ok(())
    }
}

fn is_local_base(base: &str) -> bool {
    ["127.0.0.1", "localhost", "0.0.0.0", "[::1]"].iter().any(|h| base.contains(h))
}

#[tauri::command]
pub fn get_settings(state: State<'_, Db>) -> R<AppSettings> {
    let conn = lock(&state);
    let presets: Vec<i64> = serde_json::from_str(&setting(&conn, "timer_presets", "[30,60,90,130]")).unwrap_or_else(|_| vec![30, 60, 90, 130]);
    let base_url = setting(&conn, "base_url", "");
    let provider = if base_url.trim().is_empty() { String::new() } else { normalize_provider(&setting(&conn, "provider", ""), &base_url) };
    Ok(AppSettings {
        provider,
        model: setting(&conn, "model", ""),
        base_url,
        thinking: setting_bool(&conn, "thinking", false),
        thinking_organize: setting_bool(&conn, "thinking_organize", setting_bool(&conn, "thinking", false)),
        thinking_vision: setting_bool(&conn, "thinking_vision", setting_bool(&conn, "thinking", false)),
        thinking_explain: setting_bool(&conn, "thinking_explain", setting_bool(&conn, "thinking", false)),
        has_api_key: !api_key(&conn).trim().is_empty(),
        custom_prompt: setting(&conn, "custom_prompt", ""),
        timer_presets: presets,
        default_timer: setting(&conn, "default_timer", "0").parse().unwrap_or(0),
        accent: setting(&conn, "accent", "violet"),
        theme: setting(&conn, "theme", "system"),
        vision_model: setting(&conn, "vision_model", ""),
        vision_base_url: setting(&conn, "vision_base_url", ""),
    })
}

#[tauri::command]
pub fn save_settings(state: State<'_, Db>, settings: Value) -> R<AppSettings> {
    let conn = lock(&state);
    let obj = settings.as_object().ok_or("settings 必须是对象")?;
    for (k, v) in obj {
        let key = match k.as_str() {
            "apiKey" => "api_key",
            "clearKey" => continue,
            "provider" => "provider",
            "base_url" => "base_url",
            "custom_prompt" => "custom_prompt",
            "timer_presets" => "timer_presets",
            "default_timer" => "default_timer",
            "accent" => "accent",
            "theme" => "theme",
            "thinking" => "thinking",
            "thinking_organize" => "thinking_organize",
            "thinking_vision" => "thinking_vision",
            "thinking_explain" => "thinking_explain",
            "model" => "model",
            "vision_model" => "vision_model",
            "vision_base_url" => "vision_base_url",
            _ => continue,
        };
        let text = match v {
            Value::String(s) => s.clone(),
            Value::Bool(b) => if *b { "1".into() } else { "0".into() },
            Value::Number(n) => n.to_string(),
            Value::Array(a) => serde_json::to_string(a).unwrap_or_default(),
            _ => continue,
        };
        if key != "api_key" || !text.is_empty() {
            put_setting(&conn, key, &text);
        }
    }
    if obj.get("clearKey").and_then(|v| v.as_bool()).unwrap_or(false) {
        put_setting(&conn, "api_key", "");
        put_setting(&conn, "deepseek_api_key", "");
    }
    drop(conn);
    get_settings(state)
}

/// 临时配置优先（设置页未保存的表单值），空字段回退到已保存设置。
/// Key 只在本次调用中使用，不写数据库，也不出现在日志里。
fn resolve_ai(conn: &rusqlite::Connection, cfg: Option<&AiConfigInput>, scene: &str) -> AiCall {
    let base = cfg
        .map(|c| c.base_url.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| setting(conn, "base_url", ""));
    let model = cfg
        .map(|c| c.model.trim().to_string())
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| setting(conn, "model", ""));
    let key = cfg
        .and_then(|c| c.api_key.clone())
        .map(|k| k.trim().to_string())
        .filter(|k| !k.is_empty())
        .unwrap_or_else(|| api_key(conn));
    let explicit = cfg.and_then(|c| c.provider.clone()).unwrap_or_else(|| setting(conn, "provider", ""));
    let provider = normalize_provider(&explicit, &base);
    let fallback = setting_bool(conn, "thinking", false);
    let scene_thinking = setting_bool(conn, &format!("thinking_{scene}"), fallback);
    let thinking = cfg.and_then(|c| c.thinking).unwrap_or(scene_thinking);
    AiCall { key, base, model, provider, thinking }
}

/// 视觉端点可以单独指向另一家兼容服务；未单独填写时沿用主配置。
fn resolve_vision(conn: &rusqlite::Connection) -> AiCall {
    let vision_base = setting(conn, "vision_base_url", "");
    let vision_model = setting(conn, "vision_model", "");
    let base = if vision_base.trim().is_empty() { setting(conn, "base_url", "") } else { vision_base };
    let model = if vision_model.trim().is_empty() { setting(conn, "model", "") } else { vision_model };
    let provider = if setting(conn, "vision_base_url", "").trim().is_empty() {
        normalize_provider(&setting(conn, "provider", ""), &base)
    } else {
        provider_from_base(&base)
    };
    AiCall {
        key: api_key(conn),
        base,
        model,
        provider,
        thinking: setting_bool(conn, "thinking_vision", setting_bool(conn, "thinking", false)),
    }
}

/// 测试连接：只用配置本身发一句最短的请求，不依赖题库里有没有题目。
/// 成功会返回实际模型名和耗时；失败把服务端原文带回设置页，避免只显示“测试失败”。
#[tauri::command]
pub async fn ai_test(state: State<'_, Db>, config: AiConfigInput, kind: Option<String>) -> R<AiTestResult> {
    let vision = kind.as_deref() == Some("vision");
    let call = {
        let conn = lock(&state);
        resolve_ai(&conn, Some(&config), if vision { "vision" } else { "explain" })
    };
    if call.base.trim().is_empty() || call.model.trim().is_empty() {
        return Err("请先填写 API 地址和模型名。".into());
    }
    if call.key.trim().is_empty() && !is_local_base(&call.base) {
        return Err("还没有填写 API Key。".into());
    }
    let started = std::time::Instant::now();
    let result = if vision {
        ai::vision_test(&call.key, &call.base, &call.model, &call.provider, call.thinking).await?
    } else {
        ai::complete("你是连接测试助手。只回复 OK，不要解释。", "请回复 OK。", &call.key, &call.base, &call.model, &call.provider, call.thinking).await?
    };
    Ok(AiTestResult {
        ok: true,
        model: result.model,
        elapsed_ms: started.elapsed().as_millis() as i64,
        message: if result.content.trim().is_empty() { "连接成功".into() } else { result.content.trim().chars().take(80).collect() },
    })
}

/// 获取模型列表：用表单里的地址和 Key 直接查询，不必先保存。
#[tauri::command]
pub async fn ai_models(state: State<'_, Db>, config: AiConfigInput, kind: Option<String>) -> R<Vec<String>> {
    let vision = kind.as_deref() == Some("vision");
    let call = {
        let conn = lock(&state);
        resolve_ai(&conn, Some(&config), if vision { "vision" } else { "organize" })
    };
    if call.base.trim().is_empty() {
        return Err("请先填写 API 地址。".into());
    }
    if call.key.trim().is_empty() && !is_local_base(&call.base) {
        return Err("还没有填写 API Key。".into());
    }
    ai::list_models(&call.key, &call.base, &call.provider).await
}

/// 通用补全：导入材料清洗、标签整理等场景直接复用已保存的 AI 配置。
#[tauri::command]
pub async fn ai_complete(state: State<'_, Db>, system: String, user: String, config: Option<AiConfigInput>, scene: Option<String>) -> R<AiResult> {
    if user.trim().is_empty() {
        return Err("没有要发送给 AI 的内容。".into());
    }
    let call = {
        let conn = lock(&state);
        resolve_ai(&conn, config.as_ref(), scene.as_deref().unwrap_or("organize"))
    };
    call.ensure_ready()?;
    ai::complete(&system, &user, &call.key, &call.base, &call.model, &call.provider, call.thinking).await
}

/// 历史结果页的讲解题面：只要带 attempt_id 就读取练习快照里的原题，避免题库改题后通用讲解换题。
/// 仅个人分析、清单和追问附加当次作答与评分；通用解释只使用快照题目。
fn explain_subject(conn: &Connection, question_id: i64, mode: &str, attempt_id: Option<i64>) -> R<(Question, Option<String>)> {
    if let Some(aid) = attempt_id {
        let detail = repo::get_attempt_detail(conn, aid)?;
        let aq = detail
            .questions
            .iter()
            .find(|x| x.question.id == question_id)
            .ok_or_else(|| "这道题不属于这次练习。".to_string())?;
        let context = if matches!(mode, "analyze" | "rubric" | "followup") {
            Some(ai::attempt_context(&aq.answer_raw, aq.score, aq.question.points))
        } else {
            None
        };
        Ok((aq.question.clone(), context))
    } else {
        Ok((repo::question_by_id(conn, question_id)?, None))
    }
}

#[tauri::command]
pub async fn ai_explain(state: State<'_, Db>, question_id: i64, mode: Option<String>, custom_prompt: Option<String>, followup: Option<String>, thinking: Option<bool>, attempt_id: Option<i64>) -> R<AiResult> {
    let mode = mode.unwrap_or_else(|| "explain".into());
    let (question, attempt_context, mut call, prompt_setting) = {
        let conn = lock(&state);
        let (q, ctx) = explain_subject(&conn, question_id, &mode, attempt_id)?;
        let call = resolve_ai(&conn, None, "explain");
        let prompt = setting(&conn, "custom_prompt", "");
        (q, ctx, call, prompt)
    };
    if let Some(th) = thinking { call.thinking = th; }
    call.ensure_ready()?;
    let custom = custom_prompt.unwrap_or(prompt_setting);
    let content = ai::explain(&question, &mode, &custom, followup.as_deref(), attempt_context.as_deref(), &call.key, &call.base, &call.model, &call.provider, call.thinking).await?;
    Ok(content)
}

/// 多模态自动分图：把页面图片和题目清单交给视觉模型，返回原始 JSON 文本。
/// 返回内容由前端做宽松解析，兼容不同模型对 bbox/题号的写法。
#[tauri::command]
pub async fn ai_vision_segment(state: State<'_, Db>, pages: Vec<String>, questions: Vec<VisionQuestion>) -> R<AiResult> {
    if pages.is_empty() {
        return Err("没有可分析的页面，请先选择 PDF 或图片。".into());
    }
    if pages.len() > 20 {
        return Err("一次最多分析 20 页，请分批处理。".into());
    }
    if questions.is_empty() {
        return Err("这份试卷还没有题目。".into());
    }
    let call = {
        let conn = lock(&state);
        resolve_vision(&conn)
    };
    if call.base.trim().is_empty() || call.model.trim().is_empty() {
        return Err("未配置视觉模型。请到设置页填写「多模态模型」和端点，或沿用上面的 AI 服务。".into());
    }
    call.ensure_ready()?;
    ai::vision_segment(&pages, &questions, &call.key, &call.base, &call.model, &call.provider, call.thinking).await
}

#[tauri::command]
pub async fn ai_vision_ocr(state: State<'_, Db>, pages: Vec<String>) -> R<AiResult> {
    if pages.is_empty() {
        return Err("没有可识别的页面，请先选择 PDF 或图片。".into());
    }
    if pages.len() > 8 {
        return Err("单次最多识别 8 页，请分批处理。".into());
    }
    let call = {
        let conn = lock(&state);
        resolve_vision(&conn)
    };
    if call.base.trim().is_empty() || call.model.trim().is_empty() {
        return Err("未配置视觉模型。请到设置页填写「多模态模型」和端点，或沿用上面的 AI 服务。".into());
    }
    call.ensure_ready()?;
    ai::vision_ocr(&pages, &call.key, &call.base, &call.model, &call.provider, call.thinking).await
}

fn ai_object(raw: &str) -> R<Value> {
    let start = raw.find('{').ok_or("AI 没有返回 JSON 对象。")?;
    let end = raw.rfind('}').ok_or("AI 返回的 JSON 不完整。")?;
    if end <= start {
        return Err("AI 返回的 JSON 不完整。".into());
    }
    serde_json::from_str(&raw[start..=end]).map_err(|e| format!("AI 返回的 JSON 无法解析：{e}"))
}

/// 把 AI 给的分值缩放成目标总分。浮点只用于比例，最终仍是整数。
fn normalize_score_plan(items: &mut [ScoreItem], total: i64) -> R<()> {
    if items.is_empty() {
        return Err("没有可分配分值的题目。".into());
    }
    let n = items.len() as i64;
    let sum: i64 = items.iter().map(|i| i.points.max(0)).sum();
    if sum == total {
        return Ok(());
    }
    if sum <= 0 {
        let base = total / n;
        let mut remain = total - base * n;
        for item in items.iter_mut() {
            item.points = base + if remain > 0 { 1 } else { 0 };
            remain -= 1;
        }
        return Ok(());
    }
    for item in items.iter_mut() {
        item.points = ((item.points.max(0) as f64) * (total as f64) / (sum as f64)).floor() as i64;
    }
    let mut remain = total - items.iter().map(|i| i.points).sum::<i64>();
    let mut index = 0usize;
    while remain > 0 {
        items[index % items.len()].points += 1;
        remain -= 1;
        index += 1;
    }
    // 每题至少 1 分：先补零分题，再从最高分题里扣回，保证合计仍严格等于目标总分。
    if total >= n {
        for item in items.iter_mut() {
            if item.points < 1 { item.points = 1; }
        }
        let mut over = items.iter().map(|i| i.points).sum::<i64>() - total;
        while over > 0 {
            let Some(best) = items.iter_mut().filter(|i| i.points > 1).max_by_key(|i| i.points) else { break };
            best.points -= 1;
            over -= 1;
        }
        let mut remain = total - items.iter().map(|i| i.points).sum::<i64>();
        let mut idx = 0usize;
        while remain > 0 {
            items[idx % items.len()].points += 1;
            remain -= 1;
            idx += 1;
        }
    }
    Ok(())
}

/// 让 AI 按指定总分给整份试卷分配每题分值。
/// 返回结构化结果，用户确认后再调用 apply_score_plan 落库。
#[tauri::command]
pub async fn ai_plan_scores(state: State<'_, Db>, set_id: i64, total: i64, instructions: Option<String>) -> R<ScorePlanResult> {
    if !(1..=10000).contains(&total) {
        return Err("目标总分需要在 1 到 10000 之间。".into());
    }
    let (set_title, questions, call) = {
        let conn = lock(&state);
        let detail = repo::get_set_detail(&conn, Some(set_id))?;
        let call = resolve_ai(&conn, None, "organize");
        (detail.summary.title, detail.questions, call)
    };
    if questions.is_empty() {
        return Err("这份试卷还没有题目。".into());
    }
    if total < questions.len() as i64 {
        return Err("目标总分不能小于题目数量：每道题至少需要 1 分。".into());
    }
    call.ensure_ready()?;
    let mut list = String::new();
    for q in &questions {
        let stem = q.stem.chars().take(300).collect::<String>().replace(['\n', '\r'], " ");
        list.push_str(&format!(
            "- id={} number={} label={} 题型={} 当前分值={} 题干={}\n",
            q.id, q.number, q.label, q.qtype, q.points, stem
        ));
    }
    let extra = instructions.unwrap_or_default();
    let user = format!(
        "试卷：{set_title}\n目标总分：{total} 分。共 {} 道题。\n\
         请按题型、难度和题量把总分分配到每一道题；所有题目分值之和必须正好等于 {total}。\n\
         题型参考：单选/多选通常 3-6 分，填空 2-5 分，简答/写作按工作量给更高分值；不要给 0 分。\n\
         只能使用下面列出的 id（题号可能重复，必须用 id 唯一定位），不要新增、合并或遗漏题目。\n\
         {}{}\n\
         只输出 JSON，格式：{{\"items\":[{{\"id\":123,\"number\":1,\"points\":5,\"reason\":\"简短理由\"}}]}}\n\n题目清单：\n{list}",
        questions.len(),
        if extra.trim().is_empty() { String::new() } else { format!("用户补充要求：{}\n", extra.trim()) },
        ""
    );
    let result = ai::complete(
        "你是考试命题与评分助手。你只输出 JSON，不输出解释或 Markdown。分值必须是正整数或 0，且总和严格等于用户要求的总分。",
        &user,
        &call.key,
        &call.base,
        &call.model,
        &call.provider,
        call.thinking,
    )
    .await?;
    let value = ai_object(&result.content)?;
    let arr = value
        .get("items")
        .or_else(|| value.get("scores"))
        .or_else(|| value.get("questions"))
        .and_then(Value::as_array)
        .ok_or("AI 没有返回 items 数组。")?;
    let by_id: std::collections::HashMap<i64, &Question> = questions.iter().map(|q| (q.id, q)).collect();
    let mut number_counts: std::collections::HashMap<i64, usize> = std::collections::HashMap::new();
    for q in &questions { *number_counts.entry(q.number).or_default() += 1; }
    let mut items: Vec<ScoreItem> = Vec::new();
    let mut used_ids: std::collections::HashSet<i64> = std::collections::HashSet::new();
    for it in arr {
        let id = import_i64(it, &["id", "question_id", "questionId"], -1);
        let number = import_i64(it, &["number", "no", "题号", "label"], -1);
        let points = import_i64(it, &["points", "score", "分值"], -1);
        if points < 0 {
            continue;
        }
        let question = if id >= 0 {
            by_id.get(&id).copied()
        } else if number >= 0 && number_counts.get(&number).copied().unwrap_or(0) == 1 {
            questions.iter().find(|q| q.number == number)
        } else {
            None
        };
        let Some(q) = question else { continue };
        if !used_ids.insert(q.id) {
            return Err(format!("AI 对题目 id={} 返回了多次分值分配，请重试。", q.id));
        }
        let reason = import_text(it, &["reason", "why", "理由", "说明"]);
        items.push(ScoreItem { question_id: Some(q.id), number: q.number, points: points.min(10000), reason });
    }
    if items.is_empty() {
        return Err("AI 没有返回可用的分值分配，请重试。".into());
    }
    let missing: Vec<String> = questions.iter().filter(|q| !used_ids.contains(&q.id)).map(|q| q.number.to_string()).collect();
    if !missing.is_empty() {
        return Err(format!("AI 分配的分值与试卷不一致（缺题号 {} 或题号重复导致无法定位），请重试。", missing.join("、")));
    }
    let before: i64 = items.iter().map(|i| i.points).sum();
    normalize_score_plan(&mut items, total)?;
    let allocated: i64 = items.iter().map(|i| i.points).sum();
    let note = if before == total {
        "分值合计与目标总分一致。".into()
    } else {
        format!("AI 原始合计 {before} 分，已按目标总分等比调整为 {allocated} 分。")
    };
    Ok(ScorePlanResult { total, allocated, items, model: result.model, note })
}

/// 把用户确认过的分值写回题库。
/// - 只按题目 ID 定位（旧调用未带 question_id 时仅在题号唯一时回退，重号直接拒绝）；
/// - 进行中的整卷、自选、错题复习练习按快照里实际引用的题目同步分值并重算满分，已交卷历史保持冻结。
#[tauri::command]
pub fn apply_score_plan(state: State<'_, Db>, set_id: i64, items: Vec<ScoreItem>) -> R<SetSummary> {
    let mut conn = lock(&state);
    apply_score_plan_db(&mut conn, set_id, items)
}

pub(crate) fn apply_score_plan_db(conn: &mut Connection, set_id: i64, items: Vec<ScoreItem>) -> R<SetSummary> {
    if items.is_empty() {
        return Err("没有要应用的分值。".into());
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    for item in &items {
        if item.points < 1 {
            return Err(format!("第 {} 题的分值必须至少为 1 分，分值未写入。", item.number));
        }
        let changed = if let Some(qid) = item.question_id {
            tx.execute(
                "UPDATE questions SET points=? WHERE id=? AND set_id=?",
                params![item.points, qid, set_id],
            ).map_err(|e| e.to_string())?
        } else {
            let count: i64 = tx.query_row("SELECT COUNT(*) FROM questions WHERE set_id=? AND number=?", params![set_id, item.number], |r| r.get(0)).map_err(|e| e.to_string())?;
            if count == 0 {
                return Err(format!("试卷里找不到题号 {}，分值未写入。", item.number));
            }
            if count > 1 {
                return Err(format!("题号 {} 重复出现，无法按题号定位；请使用题目 ID 分配分值。", item.number));
            }
            tx.execute("UPDATE questions SET points=? WHERE set_id=? AND number=?", params![item.points, set_id, item.number]).map_err(|e| e.to_string())?
        };
        if changed == 0 {
            return Err(format!("试卷里找不到题目（题号 {}），分值未写入。", item.number));
        }
    }
    // 找出实际引用了这份试卷题目的进行中练习：整卷、自选、错题复习都覆盖。
    let attempt_ids: Vec<i64> = {
        let mut stmt = tx
            .prepare("SELECT DISTINCT a.id FROM attempts a WHERE a.status='in_progress' AND (a.set_id=? OR EXISTS (SELECT 1 FROM attempt_questions aq WHERE aq.attempt_id=a.id AND aq.set_id=?))")
            .map_err(|e| e.to_string())?;
        let rows = stmt.query_map(params![set_id, set_id], |r| r.get::<_, i64>(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    for aid in attempt_ids {
        tx.execute(
            "UPDATE attempt_questions SET points=(SELECT q.points FROM questions q WHERE q.id=attempt_questions.question_id)
             WHERE attempt_id=? AND set_id=? AND EXISTS (SELECT 1 FROM questions q WHERE q.id=attempt_questions.question_id)",
            params![aid, set_id],
        ).map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE answers SET max_score=COALESCE((SELECT aq.points FROM attempt_questions aq WHERE aq.attempt_id=answers.attempt_id AND aq.question_id=answers.question_id), max_score)
             WHERE attempt_id=? AND EXISTS (SELECT 1 FROM attempt_questions aq WHERE aq.attempt_id=answers.attempt_id AND aq.question_id=answers.question_id)",
            params![aid],
        ).map_err(|e| e.to_string())?;
        tx.execute("UPDATE answers SET score=MIN(score, max_score) WHERE attempt_id=? AND score > max_score", params![aid]).map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE answers SET is_correct=CASE WHEN (is_correct IS NOT NULL OR graded_by IN ('self','ai')) AND raw<>'' THEN CASE WHEN max_score>0 AND score>=max_score THEN 1 WHEN score>0 THEN -1 ELSE 0 END ELSE is_correct END WHERE attempt_id=?",
            params![aid],
        ).map_err(|e| e.to_string())?;
        tx.execute(
            "UPDATE attempts SET
               max_score=(SELECT COALESCE(SUM(points),0) FROM attempt_questions WHERE attempt_id=attempts.id),
               total_score=(SELECT COALESCE(SUM(a.score),0) FROM answers a JOIN attempt_questions aq ON aq.attempt_id=a.attempt_id AND aq.question_id=a.question_id WHERE a.attempt_id=attempts.id)
             WHERE id=? AND status='in_progress'",
            params![aid],
        ).map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    repo::set_summary(&conn, Some(set_id))
}

/// 请求发出前记下的答案评分代次。自评、AI 写入都会推进它；显式重判只允许覆盖请求开始时已经存在的旧评分，
/// 请求期间用户刚做的修改同样不能被晚到的模型回包覆盖。
fn answer_grade_state(conn: &Connection, attempt_id: i64, question_id: i64) -> R<Option<AnswerGradeState>> {
    conn.query_row(
        "SELECT COALESCE(version,0),graded_by,is_correct FROM answers WHERE attempt_id=? AND question_id=?",
        params![attempt_id, question_id],
        |r| Ok(AnswerGradeState { version: r.get(0)?, graded_by: r.get(1)?, is_correct: r.get(2)? }),
    )
    .optional()
    .map_err(|e| e.to_string())
}

#[derive(Clone)]
struct AnswerGradeState {
    version: i64,
    graded_by: Option<String>,
    is_correct: Option<i64>,
}

fn answer_is_pending(state: &AnswerGradeState) -> bool {
    state.is_correct.is_none() && !matches!(state.graded_by.as_deref(), Some("self" | "ai" | "unanswered"))
}

/// AI 已返回的待写入分数。`expected_version` 是发起请求时的评分代次。
struct AiGradeWrite {
    question_id: i64,
    number: i64,
    label: String,
    max_score: i64,
    expected_version: i64,
    raw_score: i64,
    comment: String,
}

struct AiGradeCommit {
    items: Vec<GradeItemResult>,
    skipped: Vec<GradeSkippedItem>,
    total_score: i64,
    max_score: i64,
}

/// 在一个事务里重新确认待评状态/评分代次，再写回 AI 结果。
/// - `only_pending=true`（仅判待评）：请求期间已经变成自评、AI 评或其他非待评的题全部跳过并保留现分。
/// - `only_pending=false`（显式重判）：允许覆盖请求开始时已有的评分（含自评），但请求期间版本又变化的题仍跳过，
///   避免第二个晚到的回包覆盖刚提交的手动评分。
fn commit_ai_grades(conn: &mut Connection, attempt_id: i64, only_pending: bool, writes: Vec<AiGradeWrite>) -> R<AiGradeCommit> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let status: Option<String> = tx.query_row("SELECT status FROM attempts WHERE id=?", params![attempt_id], |r| r.get(0)).optional().map_err(|e| e.to_string())?;
    if status.as_deref() != Some("submitted") {
        return Err("交卷后才能 AI 判卷。".into());
    }
    let mut items: Vec<GradeItemResult> = Vec::new();
    let mut skipped: Vec<GradeSkippedItem> = Vec::new();
    for w in writes {
        let current = answer_grade_state(&tx, attempt_id, w.question_id)?;
        let Some(current) = current else {
            skipped.push(GradeSkippedItem { question_id: w.question_id, number: w.number, label: w.label, reason: "答案已不存在，未写入 AI 评分。".into() });
            continue;
        };
        let skip_reason = if current.version != w.expected_version {
            Some(if current.graded_by.as_deref() == Some("self") {
                "请求期间已手动评分，已保留自评分。"
            } else {
                "请求期间评分已更新，已保留现有评分。"
            })
        } else if only_pending && !answer_is_pending(&current) {
            Some("这道题已有评分，仅判待评不会覆盖。")
        } else {
            None
        };
        if let Some(reason) = skip_reason {
            skipped.push(GradeSkippedItem { question_id: w.question_id, number: w.number, label: w.label, reason: reason.into() });
            continue;
        }
        // 满分严格取请求时快照里的分值，0 分题不能被抬成 1 分。
        let max_score = w.max_score.max(0);
        let score = w.raw_score.clamp(0, max_score);
        let is_correct = if score >= max_score { 1 } else if score > 0 { -1 } else { 0 };
        let changed = tx.execute(
            "UPDATE answers SET score=?,is_correct=?,max_score=?,graded_by='ai',comment=?,updated_at=?,version=COALESCE(version,0)+1
             WHERE attempt_id=? AND question_id=? AND COALESCE(version,0)=?",
            params![score, is_correct, max_score, &w.comment, now(), attempt_id, w.question_id, w.expected_version],
        ).map_err(|e| e.to_string())?;
        if changed == 0 {
            skipped.push(GradeSkippedItem { question_id: w.question_id, number: w.number, label: w.label, reason: "评分在写入前已更新，已保留现有评分。".into() });
            continue;
        }
        items.push(GradeItemResult {
            question_id: w.question_id,
            number: w.number,
            label: w.label,
            score,
            max_score,
            comment: w.comment,
        });
    }
    let (total_score, max_score): (i64, i64) = tx
        .query_row(
            "SELECT
               (SELECT COALESCE(SUM(a.score),0) FROM answers a JOIN attempt_questions aq ON aq.attempt_id=a.attempt_id AND aq.question_id=a.question_id WHERE a.attempt_id=?1),
               (SELECT COALESCE(SUM(points),0) FROM attempt_questions WHERE attempt_id=?1)",
            params![attempt_id],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;
    tx.execute("UPDATE attempts SET total_score=?,max_score=? WHERE id=?", params![total_score, max_score, attempt_id]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(AiGradeCommit { items, skipped, total_score, max_score })
}

/// AI 判主观题：只处理已作答的主观题，按参考答案与评分点给分并写评语。
/// 选择题/填空/完形仍由本地 grading.rs 自动判分，避免 AI 改坏客观题结果。
#[tauri::command]
pub async fn ai_grade_attempt(state: State<'_, Db>, attempt_id: i64, only_pending: Option<bool>) -> R<GradeAttemptResult> {
    let only_pending = only_pending.unwrap_or(true);
    let (detail, call, target_versions) = {
        let conn = lock(&state);
        let detail = repo::get_attempt_detail(&conn, attempt_id)?;
        let call = resolve_ai(&conn, None, "explain");
        let mut versions = std::collections::HashMap::new();
        for aq in &detail.questions {
            if let Some(state) = answer_grade_state(&conn, attempt_id, aq.question.id)? {
                versions.insert(aq.question.id, state.version);
            }
        }
        (detail, call, versions)
    };
    call.ensure_ready()?;
    let targets: Vec<&AttemptQuestion> = detail
        .questions
        .iter()
        .filter(|aq| {
            let raw = aq.answer_raw.trim();
            if raw.is_empty() {
                return false;
            }
            let subjective = matches!(aq.question.qtype.as_str(), "short_answer" | "writing" | "dictation");
            let pending = aq.is_correct.is_none() || aq.graded_by.as_deref() == Some("pending");
            if only_pending {
                pending && (subjective || aq.graded_by.as_deref() == Some("pending"))
            } else {
                subjective || pending
            }
        })
        .collect();
    if detail.summary.status != "submitted" {
        return Err("交卷后才能 AI 判卷。".into());
    }
    if targets.is_empty() {
        return Err(if only_pending {
            "没有待判的主观题。客观题已自动判分，需要重判时再点「AI 判卷」。".into()
        } else {
            "这次练习没有可判的主观题。".into()
        });
    }
    if targets.len() > 60 {
        return Err("一次最多判 60 道主观题，请减少题量后重试。".into());
    }
    let payload: Vec<Value> = targets
        .iter()
        .map(|aq| {
            let reference = serde_json::to_string(&aq.question.answer).unwrap_or_default();
            json!({
                "id": aq.question.id,
                "number": aq.question.number,
                "label": aq.question.label,
                "qtype": aq.question.qtype,
                "points": aq.question.points,
                "stem": aq.question.stem.chars().take(2000).collect::<String>(),
                "reference": reference.chars().take(2400).collect::<String>(),
                "explanation": aq.question.explanation.chars().take(1200).collect::<String>(),
                "student_answer": aq.answer_raw.chars().take(4000).collect::<String>(),
            })
        })
        .collect();
    let user = format!(
        "试卷：{}\n请逐题判分。分数必须是 0 到该题满分之间的整数；按参考答案和评分点给分，允许部分分。\n\
         评语用简体中文，60 字内，指出得分点和最需要改的一处，不要重复题干。\n\
         必须使用输入里的 id 定位题目，不要漏题；number 只作参考。\n\
         只输出 JSON：{{\"items\":[{{\"id\":123,\"score\":3,\"comment\":\"...\"}}]}}\n\n题目与作答：\n{}",
        detail.summary.title,
        serde_json::to_string_pretty(&payload).unwrap_or_default()
    );
    let result = ai::complete(
        "你是严格但公平的阅卷老师。只输出 JSON，不输出 Markdown 或解释。你必须按参考答案判分，不能因为字迹或表达偏好随意扣分。",
        &user,
        &call.key,
        &call.base,
        &call.model,
        &call.provider,
        call.thinking,
    )
    .await?;
    let value = ai_object(&result.content)?;
    let arr = value
        .get("items")
        .or_else(|| value.get("scores"))
        .or_else(|| value.get("questions"))
        .and_then(Value::as_array)
        .ok_or("AI 没有返回 items 数组。")?;
    let target_ids: std::collections::HashSet<i64> = targets.iter().map(|aq| aq.question.id).collect();
    let mut by_id: std::collections::HashMap<i64, (i64, String)> = std::collections::HashMap::new();
    // 只收集「没有有效 id」的旧式题号条目，稍后仅在输入侧/输出侧都唯一时回退。
    let mut by_number_raw: std::collections::HashMap<i64, Vec<(i64, String)>> = std::collections::HashMap::new();
    for it in arr {
        let id = import_i64(it, &["id", "question_id", "questionId"], -1);
        let number = import_i64(it, &["number", "no", "题号", "label"], -1);
        let score = import_i64(it, &["score", "points", "得分"], -1);
        if score < 0 || (id < 0 && number < 0) {
            continue;
        }
        let comment: String = import_text(it, &["comment", "comments", "reason", "评语", "反馈"]).chars().take(500).collect();
        if id >= 0 {
            if !target_ids.contains(&id) {
                // 明确给出的 id 不在本次待判范围：忽略，不再用题号猜题。
                continue;
            }
            if by_id.contains_key(&id) {
                return Err(format!("AI 对题目 id={id} 返回了重复评分，未写入任何分数。"));
            }
            by_id.insert(id, (score, comment));
        } else if number >= 0 {
            by_number_raw.entry(number).or_default().push((score, comment));
        }
    }
    if by_id.is_empty() && by_number_raw.is_empty() {
        return Err("AI 没有返回可用的判分结果，请重试。".into());
    }
    // 输入侧：整份练习（不只待判题）里同题号只能有一道，才允许旧式题号回退。
    let mut input_number_counts: std::collections::HashMap<i64, usize> = std::collections::HashMap::new();
    for aq in &detail.questions {
        *input_number_counts.entry(aq.question.number).or_default() += 1;
    }
    let mut writes: Vec<AiGradeWrite> = Vec::new();
    let mut missing: Vec<i64> = Vec::new();
    for aq in &targets {
        // 常规路径必须按题目 id；旧模型的题号回退要求输入侧唯一、输出侧也只有一条，杜绝一题号覆盖多题。
        let found = if let Some(hit) = by_id.get(&aq.question.id) {
            Some(hit.clone())
        } else {
            let input_unique = input_number_counts.get(&aq.question.number).copied().unwrap_or(0) == 1;
            let output_unique = by_number_raw.get(&aq.question.number).map(|v| v.len() == 1).unwrap_or(false);
            if input_unique && output_unique {
                by_number_raw.get(&aq.question.number).and_then(|v| v.first().cloned())
            } else {
                None
            }
        };
        let Some((raw_score, comment)) = found else {
            missing.push(aq.question.number);
            continue;
        };
        // 满分严格取快照分值，0 分题不能被抬成 1 分。
        let max_score = aq.question.points.max(0);
        writes.push(AiGradeWrite {
            question_id: aq.question.id,
            number: aq.question.number,
            label: aq.question.label.clone(),
            max_score,
            expected_version: target_versions.get(&aq.question.id).copied().unwrap_or(0),
            raw_score,
            comment,
        });
    }
    if writes.is_empty() {
        return Err("AI 返回的题号与这次练习不匹配，没有写入分数。".into());
    }
    let mut conn = lock(&state);
    let committed = commit_ai_grades(&mut conn, attempt_id, only_pending, writes)?;
    Ok(GradeAttemptResult {
        attempt_id,
        graded: committed.items.len() as i64,
        total_score: committed.total_score,
        max_score: committed.max_score,
        model: result.model,
        items: committed.items,
        missing,
        skipped: committed.skipped,
    })
}

#[tauri::command]
pub fn ai_classify(state: State<'_, Db>, question_ids: Vec<i64>, instruction: Option<String>) -> R<Vec<ClassifyItem>> {
    let conn = lock(&state);
    let want = instruction.unwrap_or_default();
    let mut out = vec![];
    for id in question_ids.iter().take(200) {
        if let Ok(q) = repo::question_by_id(&conn, *id) {
            out.push(ClassifyItem {
                question_id: q.id, number: q.number, stem: q.stem.clone(), current_type: q.qtype.clone(),
                proposed_type: q.qtype.clone(), proposed_tags: q.tags.clone(), duplicate_group: None,
                reason: if want.is_empty() { "本地规则：保持原题型，可手动修改后应用。".into() } else { format!("本地规则预览（AI 整理需在设置里配置 Key）：{want}") },
            });
        }
    }
    Ok(out)
}

/// 题库编辑的统一入口（Tauri 与 MCP 共用）。
/// 改题型时同步校验/迁移答案与选项结构，避免旧答案字段留在新题型下变成不可判。
/// 历史练习读的是开始时的快照，这里的编辑不会回溯改变已产生的历史题意与分值。
pub(crate) fn update_question_fields(
    conn: &mut Connection,
    question_id: i64,
    qtype: Option<String>,
    tags: Option<Vec<String>>,
    stem: Option<String>,
    answer: Option<Value>,
    options: Option<Vec<OptionItem>>,
) -> R<()> {
    // Tauri、MCP 领域编辑 edit.update_question 与独立 update_question 都走这里：
    // 只改答案或选项也是合法修改，完全没给字段才拒绝，避免入口各写一套判断。
    if qtype.is_none() && tags.is_none() && stem.is_none() && answer.is_none() && options.is_none() {
        return Err("update_question 没有要修改的字段。".into());
    }
    if let Some(stem_html) = stem.as_ref() {
        if stem_html.trim().is_empty() {
            return Err("题干不能为空。".into());
        }
        if stem_html.len() > 8 * 1024 * 1024 {
            return Err("题干超过 8 MB。".into());
        }
    }
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let existing = repo::question_by_id(&tx, question_id).map_err(|_| "题目不存在，可能已经被删除。".to_string())?;
    let new_qtype = match qtype.filter(|s| !s.trim().is_empty()) {
        Some(qt) => {
            let qt = qt.trim().to_string();
            if !grading::is_known_qtype(&qt) {
                return Err(format!("不支持的题型：{qt}"));
            }
            qt
        }
        None => existing.qtype.clone(),
    };
    let options_changed = options.is_some();
    let new_options = options.unwrap_or_else(|| existing.options.clone());
    let type_changed = new_qtype != existing.qtype;
    let answer_provided = answer.is_some();
    let answer_changed = answer_provided || type_changed;
    let new_answer = match answer {
        Some(a) => a,
        None if type_changed => grading::migrate_answer(&existing.qtype, &new_qtype, &new_options, &existing.answer)?,
        None => existing.answer.clone(),
    };
    if answer_changed || options_changed {
        if let Some(problem) = grading::answer_problem(&new_qtype, &new_options, &new_answer) {
            return Err(format!(
                "答案不符合「{}」的要求：{}。请先编辑答案或选项后再改题型。",
                qtype_label_cn(&new_qtype), problem
            ));
        }
    }
    if let Some(t) = tags.as_ref() {
        tx.execute("UPDATE questions SET tags_json=? WHERE id=?", params![serde_json::to_string(t).unwrap_or_else(|_| "[]".into()), question_id]).map_err(|e| e.to_string())?;
    }
    if let Some(stem_html) = stem.as_ref() {
        tx.execute("UPDATE questions SET stem=? WHERE id=?", params![stem_html, question_id]).map_err(|e| e.to_string())?;
    }
    if type_changed || answer_provided {
        tx.execute("UPDATE questions SET qtype=?,answer_json=? WHERE id=?", params![new_qtype, serde_json::to_string(&new_answer).unwrap_or_else(|_| "{}".into()), question_id]).map_err(|e| e.to_string())?;
    }
    if options_changed {
        tx.execute("UPDATE questions SET options_json=? WHERE id=?", params![serde_json::to_string(&new_options).unwrap_or_else(|_| "[]".into()), question_id]).map_err(|e| e.to_string())?;
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

fn qtype_label_cn(qtype: &str) -> &'static str {
    match qtype {
        "choice_single" => "单项选择", "choice_multi" => "多项选择", "fill_blank" => "填空", "cloze" => "完形填空",
        "true_false" => "判断", "short_answer" => "简答", "writing" => "写作", "dictation" => "听写", "matching" => "匹配",
        _ => "该题型",
    }
}

#[tauri::command]
pub fn update_question(
    state: State<'_, Db>,
    question_id: i64,
    qtype: Option<String>,
    tags: Option<Vec<String>>,
    stem: Option<String>,
    answer: Option<Value>,
    options: Option<Vec<OptionItem>>,
) -> R<()> {
    let mut conn = lock(&state);
    update_question_fields(&mut conn, question_id, qtype, tags, stem, answer, options)
}

#[tauri::command]
pub fn list_system_fonts() -> Vec<String> {
    crate::fonts::list_system_fonts()
}

#[tauri::command]
pub fn rename_set(state: State<'_, Db>, set_id: i64, title: String) -> R<SetSummary> {
    let conn = lock(&state);
    repo::update_set_title(&conn, set_id, &title)?;
    repo::set_summary(&conn, Some(set_id))
}

#[tauri::command]
pub fn update_set_tags(state: State<'_, Db>, set_id: i64, tags: Vec<String>) -> R<SetSummary> {
    let conn = lock(&state);
    repo::update_set_tags(&conn, set_id, &tags)?;
    repo::set_summary(&conn, Some(set_id))
}

/// 删除整份试卷的题库数据（题目、分区、材料、错题与导入批次）。
/// 已产生的练习记录与作答保留为快照存档；整卷、自选、错题复习的历史都不会因为删卷而丢题或丢分。
#[tauri::command]
pub fn delete_set(state: State<'_, Db>, set_id: i64) -> R<()> {
    let mut conn = lock(&state);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    delete_set_in_tx(&tx, set_id)?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

pub(crate) fn delete_set_in_tx(tx: &rusqlite::Transaction<'_>, set_id: i64) -> R<()> {
    tx.execute("DELETE FROM import_batches WHERE set_id=?", params![set_id]).map_err(|e| e.to_string())?;
    let removed = tx.execute("DELETE FROM sets WHERE id=?", params![set_id]).map_err(|e| e.to_string())?;
    if removed == 0 {
        return Err("试卷不存在，可能已经被删除。".into());
    }
    Ok(())
}

#[tauri::command]
pub fn list_tags(state: State<'_, Db>) -> R<Vec<TagInfo>> {
    let conn = lock(&state);
    repo::list_tags(&conn)
}

fn strip_tag(json: &str, tag: &str) -> String {
    let mut tags: Vec<String> = serde_json::from_str(json).unwrap_or_default();
    tags.retain(|t| t != tag);
    serde_json::to_string(&tags).unwrap_or_else(|_| "[]".into())
}

/// 删除标签：同时清掉 sets/questions 的 tags_json 与 tag_assignments。
/// 这里按行读取再写回，兼容旧库里可能出现的非标准 JSON 数组。
#[tauri::command]
pub fn delete_tag(state: State<'_, Db>, tag: String) -> R<()> {
    let tag = tag.trim();
    if tag.is_empty() {
        return Err("标签不能为空。".into());
    }
    let mut conn = lock(&state);
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    tx.execute("DELETE FROM tag_assignments WHERE tag=?", params![tag])
        .map_err(|e| e.to_string())?;
    for table in ["sets", "questions"] {
        let rows: Vec<(i64, String)> = {
            let mut stmt = tx
                .prepare(&format!("SELECT id,tags_json FROM {table}"))
                .map_err(|e| e.to_string())?;
            let mapped = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get::<_, String>(1)?)))
                .map_err(|e| e.to_string())?;
            mapped.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        for (id, json) in rows {
            let next = strip_tag(&json, tag);
            if next != json {
                tx.execute(&format!("UPDATE {table} SET tags_json=? WHERE id=?"), params![next, id])
                    .map_err(|e| e.to_string())?;
            }
        }
    }
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn list_tag_groups(state: State<'_, Db>) -> R<Vec<TagGroup>> {
    let conn = lock(&state);
    repo::list_tag_groups(&conn)
}

#[tauri::command]
pub fn create_tag_group(state: State<'_, Db>, name: String, color: Option<String>) -> R<i64> {
    let conn = lock(&state);
    let name = name.trim();
    if name.is_empty() {
        return Err("标签栏名称不能为空。".into());
    }
    let exists: Option<i64> = conn
        .query_row("SELECT id FROM tag_groups WHERE name=?", params![name], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if exists.is_some() {
        return Err(format!("标签栏「{name}」已经存在。"));
    }
    let color = color.map(|c| c.trim().to_string()).filter(|c| !c.is_empty()).unwrap_or_else(|| "violet".into());
    conn.execute(
        "INSERT INTO tag_groups(name,color,position,created_at) VALUES(?,?,(SELECT COALESCE(MAX(position),0)+1 FROM tag_groups),?)",
        params![name, color, now()],
    )
    .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

#[tauri::command]
pub fn rename_tag_group(state: State<'_, Db>, group_id: i64, name: String, color: Option<String>) -> R<()> {
    let conn = lock(&state);
    let name = name.trim();
    if name.is_empty() {
        return Err("标签栏名称不能为空。".into());
    }
    let conflict: Option<i64> = conn
        .query_row("SELECT id FROM tag_groups WHERE name=? AND id<>?", params![name, group_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if conflict.is_some() {
        return Err(format!("标签栏「{name}」已经存在。"));
    }
    conn.execute("UPDATE tag_groups SET name=? WHERE id=?", params![name, group_id]).map_err(|e| e.to_string())?;
    if let Some(color) = color.map(|c| c.trim().to_string()).filter(|c| !c.is_empty()) {
        conn.execute("UPDATE tag_groups SET color=? WHERE id=?", params![color, group_id]).map_err(|e| e.to_string())?;
    }
    Ok(())
}

#[tauri::command]
pub fn delete_tag_group(state: State<'_, Db>, group_id: i64) -> R<()> {
    let conn = lock(&state);
    conn.execute("UPDATE tag_assignments SET group_id=NULL WHERE group_id=?", params![group_id]).map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM tag_groups WHERE id=?", params![group_id]).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn assign_tag_group(state: State<'_, Db>, tag: String, group_id: Option<i64>) -> R<()> {
    let conn = lock(&state);
    repo::set_tag_group(&conn, &tag, group_id)
}

#[tauri::command]
pub fn assign_tags_group(state: State<'_, Db>, tags: Vec<String>, group_id: Option<i64>) -> R<()> {
    let conn = lock(&state);
    for tag in tags {
        repo::set_tag_group(&conn, &tag, group_id)?;
    }
    Ok(())
}

fn json_object_in(text: &str) -> Option<Value> {
    let start = text.find('{')?;
    let end = text.rfind('}')?;
    if end <= start {
        return None;
    }
    serde_json::from_str(&text[start..=end]).ok()
}

fn parse_tag_suggestions(content: &str, allowed_groups: &[String]) -> Vec<TagSuggestion> {
    let Some(v) = json_object_in(content) else { return vec![] };
    let allowed: std::collections::HashSet<&str> = allowed_groups.iter().map(String::as_str).collect();
    let mut out: Vec<TagSuggestion> = vec![];
    let mut push = |tag: &str, group: &str| {
        let tag = tag.trim();
        let group = group.trim();
        if tag.is_empty() || out.iter().any(|s| s.tag == tag) {
            return;
        }
        out.push(TagSuggestion {
            tag: tag.to_string(),
            group: if allowed.contains(group) { group.to_string() } else { String::new() },
        });
    };
    if let Some(items) = v.get("assignments").and_then(Value::as_array).or_else(|| v.get("items").and_then(Value::as_array)) {
        for item in items {
            let tag = item.get("tag").and_then(Value::as_str).unwrap_or("").trim();
            let group = item.get("group").and_then(Value::as_str).unwrap_or("").trim();
            push(tag, group);
        }
        return out;
    }
    if let Some(map) = v.as_object() {
        for (tag, group) in map {
            if let Some(group) = group.as_str() {
                push(tag, group);
            }
        }
    }
    out
}

#[tauri::command]
pub async fn ai_organize_tags(state: State<'_, Db>) -> R<Vec<TagSuggestion>> {
    let (tags, groups, call) = {
        let conn = lock(&state);
        let tags = repo::list_tags(&conn)?;
        let groups = repo::list_tag_groups(&conn)?;
        let call = resolve_ai(&conn, None, "organize");
        (tags, groups, call)
    };
    if tags.is_empty() {
        return Ok(vec![]);
    }
    call.ensure_ready()?;
    let group_names = groups.iter().map(|g| g.name.clone()).collect::<Vec<_>>();
    let tag_lines = tags
        .iter()
        .map(|t| {
            let used = t.set_count + t.question_count;
            format!("- {}（出现 {} 次，当前：{}）", t.name, used, if t.group_name.is_empty() { "未归类" } else { &t.group_name })
        })
        .collect::<Vec<_>>()
        .join("\n");
    let example = r#"{"assignments":[{"tag":"数学","group":"学科"},{"tag":"真题","group":""}]}"#;
    let user = format!(
        "现有标签栏（只能使用这些栏目，不要新建）：{}\n\n待整理标签：\n{}\n\n请把每个标签归入最合适的一栏；不确定的留空表示未归类。只输出 JSON：\n{}",
        group_names.join(" / "),
        tag_lines,
        example
    );
    let system = "你是题库标签整理助手。你只做标签分类，不改变标签名，不新建标签栏。只输出 JSON，不要解释。";
    let result = ai::complete(system, &user, &call.key, &call.base, &call.model, &call.provider, call.thinking).await?;
    let mut suggestions = parse_tag_suggestions(&result.content, &group_names);
    /* 模型漏掉的标签也返回一条“未归类”，让预览完整可勾选。 */
    for tag in &tags {
        if !suggestions.iter().any(|s| s.tag == tag.name) {
            suggestions.push(TagSuggestion { tag: tag.name.clone(), group: String::new() });
        }
    }
    Ok(suggestions)
}

#[tauri::command]
pub fn apply_tag_suggestions(state: State<'_, Db>, items: Vec<TagSuggestion>) -> R<()> {
    let conn = lock(&state);
    for item in items {
        let group_id = if item.group.trim().is_empty() {
            None
        } else {
            repo::tag_group_id_by_name(&conn, &item.group)?
        };
        repo::set_tag_group(&conn, &item.tag, group_id)?;
    }
    Ok(())
}

#[tauri::command]
pub fn list_folders(state: State<'_, Db>) -> R<Vec<Folder>> {
    let conn = lock(&state);
    repo::list_folders(&conn)
}

#[tauri::command]
pub fn create_folder(state: State<'_, Db>, name: String, parent_id: Option<i64>) -> R<i64> {
    let conn = lock(&state);
    conn.execute("INSERT INTO folders(name,parent_id,sort,created_at) VALUES(?,?,(SELECT COALESCE(MAX(sort),0)+1 FROM folders),?)", params![name.trim(), parent_id, now()]).map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

#[tauri::command]
pub fn rename_folder(state: State<'_, Db>, folder_id: i64, name: String) -> R<()> {
    let conn = lock(&state);
    conn.execute("UPDATE folders SET name=? WHERE id=?", params![name.trim(), folder_id]).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn delete_folder(state: State<'_, Db>, folder_id: i64) -> R<()> {
    let conn = lock(&state);
    conn.execute("UPDATE folders SET parent_id=NULL WHERE parent_id=?", params![folder_id]).map_err(|e| e.to_string())?;
    conn.execute("UPDATE sets SET folder_id=NULL WHERE folder_id=?", params![folder_id]).map_err(|e| e.to_string())?;
    conn.execute("UPDATE questions SET folder_id=NULL WHERE folder_id=?", params![folder_id]).map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM folders WHERE id=?", params![folder_id]).map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn assign_folder(state: State<'_, Db>, folder_id: Option<i64>, set_id: Option<i64>, question_ids: Option<Vec<i64>>) -> R<()> {
    let conn = lock(&state);
    if let Some(sid) = set_id {
        conn.execute("UPDATE sets SET folder_id=? WHERE id=?", params![folder_id, sid]).map_err(|e| e.to_string())?;
    }
    if let Some(ids) = question_ids {
        for id in ids {
            conn.execute("UPDATE questions SET folder_id=? WHERE id=?", params![folder_id, id]).map_err(|e| e.to_string())?;
        }
    }
    Ok(())
}

/// 备份会随文件被复制、发给别人，API Key / MCP Token 不能留在里面。
const SECRET_SETTING_KEYS: [&str; 3] = ["api_key", "deepseek_api_key", "mcp_token"];
/// 这些是本机运行配置：恢复备份时保留当前值，避免数据库里的开关与正在运行的 AI/MCP 服务状态冲突。
const LOCAL_RUNTIME_SETTING_KEYS: [&str; 6] = ["api_key", "deepseek_api_key", "mcp_token", "mcp_enabled", "mcp_port", "mcp_readonly"];
const CORE_RESTORE_TABLES: [&str; 13] = [
    "settings", "tag_groups", "folders", "sets", "materials", "sections", "questions",
    "import_batches", "attempts", "answers", "mistakes", "ai_runs", "tag_assignments",
];

fn safe_media_rel(raw: &str) -> Option<String> {
    let clean = raw.trim().trim_start_matches('/').replace('\\', "/");
    if clean.is_empty() { return None; }
    let clean = clean.strip_prefix("media/").unwrap_or(&clean).to_string();
    if clean.is_empty() || clean.split('/').any(|p| p.is_empty() || p == "." || p == "..") {
        return None;
    }
    Some(clean)
}

fn referenced_media(conn: &Connection) -> R<Vec<String>> {
    let mut out = std::collections::BTreeSet::new();
    // 当前题库与历史练习快照合并收集：删掉原卷后，仍可查看/继续的练习独占音频也要随迁移包带走。
    for sql in [
        "SELECT DISTINCT audio_file FROM sets WHERE audio_file IS NOT NULL AND trim(audio_file)<>''",
        "SELECT DISTINCT audio_file FROM sections WHERE audio_file IS NOT NULL AND trim(audio_file)<>''",
        "SELECT DISTINCT audio_file FROM attempt_sets WHERE audio_file IS NOT NULL AND trim(audio_file)<>''",
        "SELECT DISTINCT audio_file FROM attempt_sections WHERE audio_file IS NOT NULL AND trim(audio_file)<>''",
    ] {
        let mut stmt = conn.prepare(sql).map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0)).map_err(|e| e.to_string())?;
        for row in rows {
            if let Some(rel) = safe_media_rel(&row.map_err(|e| e.to_string())?) {
                out.insert(rel);
            }
        }
    }
    Ok(out.into_iter().collect())
}

fn unique_backup_dir(dir: &Path) -> PathBuf {
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    let mut candidate = dir.join(format!("tokero-{stamp}"));
    let mut suffix = 1;
    while candidate.exists() {
        candidate = dir.join(format!("tokero-{stamp}-{suffix}"));
        suffix += 1;
    }
    candidate
}

/// 生成包含 SQLite 快照、被引用听力音频与清单的迁移包目录。
/// 先在隐藏的临时目录写完全部文件，成功清理密钥后再原子改名，失败不会出现在可恢复列表里。
#[tauri::command]
pub fn backup_now(state: State<'_, Db>) -> R<String> {
    let conn = lock(&state);
    backup_now_db(&state.data_dir, &conn)
}

pub(crate) fn backup_now_db(data_dir: &Path, conn: &Connection) -> R<String> {
    let dir = data_dir.join("backups");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let refs = referenced_media(conn)?;
    let final_dir = unique_backup_dir(&dir);
    let name = final_dir.file_name().map(|s| s.to_string_lossy().to_string()).unwrap_or_default();
    let temp_dir = dir.join(format!(".partial-{}", uuid::Uuid::new_v4().simple()));
    let result = (|| -> R<()> {
        let media_out = temp_dir.join("media");
        fs::create_dir_all(&media_out).map_err(|e| format!("创建备份临时目录失败：{e}"))?;
        let temp_db = temp_dir.join("tokero.db");
        conn.execute("VACUUM INTO ?", params![temp_db.to_string_lossy().to_string()]).map_err(|e| e.to_string())?;
        {
            // VACUUM INTO 会连 settings 一起复制；打开副本删掉密钥，备份才可安全外传。
            let backup = Connection::open(&temp_db).map_err(|e| format!("打开备份文件失败：{e}"))?;
            for key in SECRET_SETTING_KEYS {
                backup.execute("DELETE FROM settings WHERE key=?", params![key]).map_err(|e| format!("清理备份密钥失败：{e}"))?;
            }
        }
        let mut copied: Vec<String> = Vec::new();
        let mut missing: Vec<String> = Vec::new();
        for rel in &refs {
            let media_src = data_dir.join("media").join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
            // 兼容旧版把音频直接放在数据目录根位置的用户文件。
            let legacy_src = data_dir.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
            let src = if media_src.is_file() { Some(media_src) } else if legacy_src.is_file() { Some(legacy_src) } else { None };
            if let Some(src) = src {
                let dst = media_out.join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
                if let Some(parent) = dst.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
                fs::copy(&src, &dst).map_err(|e| format!("复制音频 {rel} 失败：{e}"))?;
                copied.push(rel.clone());
            } else {
                missing.push(rel.clone());
            }
        }
        let manifest = serde_json::json!({
            "format": 1,
            "app": "Tokeru",
            "created_at": chrono::Local::now().to_rfc3339(),
            "database": "tokero.db",
            "media": copied,
            "missing_media": missing,
            "note": "包含题库数据库与被引用的听力音频；题干内嵌图片已随数据库保存。",
        });
        fs::write(temp_dir.join("manifest.json"), serde_json::to_string_pretty(&manifest).unwrap_or_else(|_| "{}".into()))
            .map_err(|e| format!("写入备份清单失败：{e}"))?;
        Ok(())
    })();
    if let Err(err) = result {
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(err);
    }
    if let Err(e) = fs::rename(&temp_dir, &final_dir) {
        let _ = fs::remove_dir_all(&temp_dir);
        return Err(format!("完成备份失败：{e}"));
    }
    Ok(name)
}

#[tauri::command]
pub fn list_backups(state: State<'_, Db>) -> R<Vec<String>> {
    list_backups_db(&state.data_dir)
}

pub(crate) fn list_backups_db(data_dir: &Path) -> R<Vec<String>> {
    let dir = data_dir.join("backups");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    let mut names: Vec<String> = fs::read_dir(&dir)
        .map_err(|e| e.to_string())?
        .filter_map(|entry| entry.ok())
        .filter_map(|entry| {
            let path = entry.path();
            let name = entry.file_name().to_string_lossy().to_string();
            if name.starts_with('.') { return None; }
            if path.is_file() && path.extension().and_then(|x| x.to_str()) == Some("db") {
                return Some(name);
            }
            if path.is_dir() && path.join("manifest.json").is_file() && path.join("tokero.db").is_file() {
                return Some(name);
            }
            None
        })
        .collect();
    names.sort_by(|a, b| b.cmp(a));
    Ok(names)
}

#[tauri::command]
pub fn backup_dir(state: State<'_, Db>) -> R<String> {
    let dir = state.data_dir.join("backups");
    fs::create_dir_all(&dir).map_err(|e| e.to_string())?;
    Ok(dir.to_string_lossy().to_string())
}

/// 只允许恢复 backups 目录里的 .db 旧备份或迁移包目录，避免任意文件被 ATTACH 或复制媒体。
fn backup_source(data_dir: &Path, raw: &str) -> R<PathBuf> {
    let dir = data_dir.join("backups");
    let candidate = if Path::new(raw).is_absolute() { PathBuf::from(raw) } else { dir.join(raw) };
    let root = fs::canonicalize(&dir).map_err(|e| format!("备份目录不可用：{e}"))?;
    let source = fs::canonicalize(&candidate).map_err(|_| "备份不存在。".to_string())?;
    if !source.starts_with(&root) {
        return Err("只能恢复 backups 目录里的备份。".into());
    }
    if source.is_dir() {
        if !source.join("tokero.db").is_file() || !source.join("manifest.json").is_file() {
            return Err("备份文件夹不完整：缺少 tokero.db 或 manifest.json。".into());
        }
        return Ok(source);
    }
    if source.extension().and_then(|x| x.to_str()) != Some("db") {
        return Err("只能恢复 .db 备份或 Tokeru 迁移包文件夹。".into());
    }
    Ok(source)
}

/// 恢复时按列名复制，不依赖表内列顺序；新版本的表/列在旧备份里缺失时会跳过并由 reconcile 补齐。
const RESTORE_TABLES: [(&str, &str); 18] = [
    ("settings", "key,value"),
    ("tag_groups", "id,name,color,position,created_at"),
    ("folders", "id,name,parent_id,sort,created_at"),
    ("sets", "id,title,subtitle,year,duration_minutes,source,audio_file,description,tags_json,created_at,folder_id"),
    ("materials", "id,set_id,key,title,content"),
    ("sections", "id,set_id,key,title,subtitle,kind,position,audio_file,material_id"),
    ("questions", "id,set_id,section_id,material_id,number,label,qtype,stem,options_json,answer_json,explanation,points,position,source,tags_json,archived,folder_id,created_at"),
    ("import_batches", "id,set_id,title,created_at"),
    ("attempts", "id,set_id,title,mode,status,started_at,finished_at,time_limit,total_score,max_score,question_ids_json,paper_answers_json,timer_deadline_ms"),
    ("attempt_sets", "attempt_id,set_id,title,subtitle,year,duration_minutes,source,audio_file,description,tags_json,folder_id"),
    ("attempt_questions", "attempt_id,question_id,slot,position,number,label,set_id,section_id,material_id,qtype,stem,options_json,answer_json,explanation,points,source,tags_json,archived"),
    ("attempt_sections", "attempt_id,section_id,set_id,key,title,subtitle,kind,position,audio_file,material_id"),
    ("attempt_materials", "attempt_id,material_id,set_id,key,title,content"),
    ("answers", "id,attempt_id,question_id,raw,is_correct,score,max_score,graded_by,updated_at,comment,version"),
    ("mistakes", "id,question_id,origin,wrong_count,correct_streak,last_wrong_at,last_correct_at,status,due_at,note"),
    ("mistake_events", "attempt_id,question_id,created_at"),
    ("ai_runs", "id,question_id,mode,model,custom_prompt,prompt_summary,response_html,reasoning_html,created_at"),
    ("tag_assignments", "tag,group_id"),
];

fn table_columns(conn: &Connection, schema: &str, table: &str) -> R<Vec<String>> {
    let mut stmt = conn.prepare(&format!("PRAGMA {schema}.table_info({table})")).map_err(|e| e.to_string())?;
    let rows = stmt.query_map([], |r| r.get::<_, String>(1)).map_err(|e| e.to_string())?;
    rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())
}

#[cfg(test)]
fn copy_media_tree(src: &Path, dst: &Path, copied: &mut i64) -> R<()> {
    if !src.is_dir() { return Ok(()); }
    fs::create_dir_all(dst).map_err(|e| e.to_string())?;
    for entry in fs::read_dir(src).map_err(|e| e.to_string())? {
        let entry = entry.map_err(|e| e.to_string())?;
        let path = entry.path();
        let name = entry.file_name();
        if name.to_string_lossy().starts_with('.') { continue; }
        let target = dst.join(&name);
        if path.is_dir() {
            copy_media_tree(&path, &target, copied)?;
        } else if path.is_file() {
            if let Some(parent) = target.parent() { fs::create_dir_all(parent).map_err(|e| e.to_string())?; }
            fs::copy(&path, &target).map_err(|e| format!("恢复音频 {} 失败：{e}", path.display()))?;
            *copied += 1;
        }
    }
    Ok(())
}

fn collect_media_sources(root: &Path) -> R<Vec<(String, PathBuf)>> {
    fn walk(dir: &Path, prefix: &str, out: &mut std::collections::BTreeMap<String, PathBuf>) -> R<()> {
        for entry in fs::read_dir(dir).map_err(|e| format!("读取备份音频目录失败：{e}"))? {
            let entry = entry.map_err(|e| e.to_string())?;
            let name = entry.file_name();
            let text = name.to_string_lossy().to_string();
            if text.starts_with('.') { continue; }
            let ty = entry.file_type().map_err(|e| e.to_string())?;
            if ty.is_symlink() { continue; }
            let rel = if prefix.is_empty() { text } else { format!("{prefix}/{text}") };
            if ty.is_dir() {
                walk(&entry.path(), &rel, out)?;
            } else if ty.is_file() {
                out.insert(rel, entry.path());
            }
        }
        Ok(())
    }
    if !root.is_dir() { return Ok(vec![]); }
    let mut out = std::collections::BTreeMap::new();
    walk(root, "", &mut out)?;
    Ok(out.into_iter().collect())
}

/// 逐级创建音频目标文件夹并记录本次新建的目录；失败回滚时只删除自己新建的空目录。
fn ensure_dir_tracked(path: &Path, created: &mut Vec<PathBuf>) -> R<()> {
    if path.is_dir() { return Ok(()); }
    if path.exists() {
        return Err(format!("无法创建音频文件夹：{} 已存在同名文件。", path.display()));
    }
    if let Some(parent) = path.parent() {
        ensure_dir_tracked(parent, created)?;
    }
    match fs::create_dir(path) {
        Ok(_) => {
            created.push(path.to_path_buf());
            Ok(())
        }
        Err(_e) if path.is_dir() => Ok(()),
        Err(e) => Err(format!("创建音频文件夹 {} 失败：{e}", path.display())),
    }
}

/// 检查某个音频目标当前能否写入。同名文件夹、只读文件、无法访问的路径都在动数据库之前报错。
fn validate_restore_target(target: &Path, rel: &str) -> R<bool> {
    match fs::symlink_metadata(target) {
        Ok(meta) => {
            if meta.is_dir() {
                return Err(format!("恢复失败：目标音频位置被同名文件夹占用（{rel}），未修改任何数据。"));
            }
            if !meta.file_type().is_symlink() && !meta.is_file() {
                return Err(format!("恢复失败：目标音频位置不是普通文件（{rel}），未修改任何数据。"));
            }
            if meta.permissions().readonly() {
                return Err(format!("恢复失败：目标音频文件为只读（{rel}），未修改任何数据。"));
            }
            Ok(true)
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
        Err(e) => Err(format!("检查音频目标 {rel} 失败：{e}，未修改任何数据。")),
    }
}

struct RestoreMediaItem {
    rel: String,
    staged: PathBuf,
    target: PathBuf,
    backup: PathBuf,
    saved: bool,
    installed: bool,
}

/// 迁移包里的音频先暂存在各自目标文件旁，原文件改名保存。数据库提交前任何一步失败都能逆序还原：
/// 删掉本次写入的新文件、把原文件改回原位，并清掉暂存文件；最后才让 SQLite 事务回滚。
#[derive(Default)]
struct RestoreMediaSet {
    items: Vec<RestoreMediaItem>,
    created_dirs: Vec<PathBuf>,
}

impl RestoreMediaSet {
    fn install_with(&mut self, mut hook: impl FnMut(usize, &Path) -> R<()>) -> R<()> {
        for (idx, item) in self.items.iter_mut().enumerate() {
            validate_restore_target(&item.target, &item.rel)?;
            if item.target.exists() || fs::symlink_metadata(&item.target).is_ok() {
                fs::rename(&item.target, &item.backup)
                    .map_err(|e| format!("替换音频 {} 失败：{e}", item.rel))?;
                item.saved = true;
            }
            hook(idx, &item.target)?;
            fs::rename(&item.staged, &item.target)
                .map_err(|e| format!("写入恢复音频 {} 失败：{e}", item.rel))?;
            item.installed = true;
        }
        Ok(())
    }

    fn finish(&mut self) {
        // 数据库已经提交：删掉保存的旧文件即可。新创建的文件夹里有刚恢复的音频，保留不动。
        for item in &mut self.items {
            if item.saved {
                let _ = fs::remove_file(&item.backup);
                item.saved = false;
            }
            item.installed = false;
        }
        self.created_dirs.clear();
    }

    fn rollback(&mut self) {
        for item in self.items.iter_mut().rev() {
            if item.installed {
                if fs::remove_file(&item.target).is_err() {
                    let _ = fs::rename(&item.target, &item.staged);
                }
                item.installed = false;
            }
            if item.saved {
                if fs::rename(&item.backup, &item.target).is_ok() {
                    item.saved = false;
                } else if fs::copy(&item.backup, &item.target).is_ok() {
                    let _ = fs::remove_file(&item.backup);
                    item.saved = false;
                } else {
                    eprintln!("恢复回滚：无法还原音频 {}", item.target.display());
                }
            }
            let _ = fs::remove_file(&item.staged);
        }
        for dir in self.created_dirs.iter().rev() {
            let _ = fs::remove_dir(dir);
        }
        self.created_dirs.clear();
    }
}

fn stage_restore_media(data_dir: &Path, sources: &[(String, PathBuf)]) -> R<RestoreMediaSet> {
    let mut set = RestoreMediaSet::default();
    let result = (|| -> R<()> {
        let media_root = data_dir.join("media");
        fs::create_dir_all(&media_root).map_err(|e| format!("媒体目录不可用：{e}"))?;
        if !media_root.is_dir() {
            return Err("媒体目录位置不是文件夹，无法恢复音频。".into());
        }
        let full_id = uuid::Uuid::new_v4().simple().to_string();
        let id = &full_id[..12];
        for (idx, (rel, source)) in sources.iter().enumerate() {
            let parts: Vec<&str> = rel.split('/').collect();
            if parts.iter().any(|p| p.is_empty() || *p == "." || *p == "..") {
                return Err(format!("备份清单包含不安全的音频路径：{rel}"));
            }
            let mut target = media_root.clone();
            for part in &parts { target.push(part); }
            validate_restore_target(&target, rel)?;
            let parent = target.parent().ok_or_else(|| format!("无效的音频目标路径：{rel}"))?;
            ensure_dir_tracked(parent, &mut set.created_dirs)?;
            let staged = parent.join(format!(".tokero-restore-{id}-{idx}.tmp"));
            let backup = parent.join(format!(".tokero-restore-{id}-{idx}.bak"));
            if let Err(e) = fs::copy(source, &staged) {
                let _ = fs::remove_file(&staged);
                return Err(format!("暂存音频 {rel} 失败：{e}，未修改任何数据。"));
            }
            // fs::copy 在 Windows 会继承源文件的只读属性；暂存副本需可写，回滚时才能可靠删除/还原。
            let staged_meta = match fs::metadata(&staged) {
                Ok(meta) => meta,
                Err(e) => {
                    let _ = fs::remove_file(&staged);
                    return Err(format!("检查暂存音频 {rel} 失败：{e}，未修改任何数据。"));
                }
            };
            let mut staged_perms = staged_meta.permissions();
            if staged_perms.readonly() {
                staged_perms.set_readonly(false);
                if let Err(e) = fs::set_permissions(&staged, staged_perms) {
                    let _ = fs::remove_file(&staged);
                    return Err(format!("准备恢复音频 {rel} 失败：{e}，未修改任何数据。"));
                }
            }
            set.items.push(RestoreMediaItem {
                rel: rel.clone(),
                staged,
                target,
                backup,
                saved: false,
                installed: false,
            });
        }
        Ok(())
    })();
    if let Err(err) = result {
        set.rollback();
        return Err(err);
    }
    Ok(set)
}

#[tauri::command]
pub fn restore_backup(state: State<'_, Db>, path: String) -> R<RestoreResult> {
    let conn = lock(&state);
    restore_backup_db(&state.data_dir, &conn, &path)
}

pub(crate) fn restore_backup_db(data_dir: &Path, conn: &Connection, path: &str) -> R<RestoreResult> {
    // 生产路径不注入故障；测试用内部入口模拟“第一个音频已替换、第二个写入失败”。
    let mut no_failure = |_: usize, _: &Path| -> R<()> { Ok(()) };
    restore_backup_db_with(data_dir, conn, path, &mut no_failure)
}

fn restore_backup_db_with<F>(data_dir: &Path, conn: &Connection, path: &str, install_hook: &mut F) -> R<RestoreResult>
where
    F: FnMut(usize, &Path) -> R<()>,
{
    let src = backup_source(data_dir, path)?;
    let is_package = src.is_dir();
    let db_src = if is_package { src.join("tokero.db") } else { src.clone() };
    // 先完整暂存音频并检查每个目标是否可写。任何文件失败都发生在数据库事务开始之前。
    let mut media_set = if is_package {
        let sources = collect_media_sources(&src.join("media"))?;
        stage_restore_media(data_dir, &sources)?
    } else {
        RestoreMediaSet::default()
    };
    if let Err(e) = conn.execute("ATTACH DATABASE ? AS bak", params![db_src.to_string_lossy().to_string()]) {
        media_set.rollback();
        return Err(format!("无法读取备份：{e}"));
    }
    // 数据库恢复、旧备份整理、音频替换全部放在同一个工作阶段：数据库提交之前任何错误都回滚两边。
    let outcome = (|| -> R<RestoreResult> {
        // 先检查备份完整性，避免删到一半才发现表缺失。
        for table in CORE_RESTORE_TABLES {
            let exists: i64 = conn
                .query_row("SELECT COUNT(*) FROM bak.sqlite_master WHERE type='table' AND name=?", params![table], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            if exists == 0 {
                return Err(format!("备份不完整：缺少 {table} 表，可能是旧版本或文件已损坏。"));
            }
        }
        // 本机运行配置（AI Key、MCP 开关/端口/只读/Token）整组保留当前值，避免恢复后数据库开关与运行中的服务不一致。
        let kept_local: Vec<(&str, Option<String>)> = LOCAL_RUNTIME_SETTING_KEYS
            .iter()
            .map(|key| (*key, db::get_setting(conn, key)))
            .collect();
        conn.execute_batch("BEGIN IMMEDIATE").map_err(|e| e.to_string())?;
        for table in [
            "ai_runs", "mistake_events", "mistakes", "answers", "attempt_materials", "attempt_sections",
            "attempt_questions", "attempt_sets", "attempts", "questions", "sections", "materials",
            "import_batches", "sets", "tag_assignments", "tag_groups", "folders", "settings",
        ] {
            conn.execute(&format!("DELETE FROM main.{table}"), []).map_err(|e| format!("清空 {table} 失败：{e}"))?;
        }
        for (table, columns) in RESTORE_TABLES {
            let exists: i64 = conn
                .query_row("SELECT COUNT(*) FROM bak.sqlite_master WHERE type='table' AND name=?", params![table], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            if exists == 0 { continue; }
            let bak_cols = table_columns(conn, "bak", table)?;
            let main_cols = table_columns(conn, "main", table)?;
            let common: Vec<&str> = columns
                .split(',')
                .filter(|c| bak_cols.iter().any(|x| x == c) && main_cols.iter().any(|x| x == c))
                .collect();
            if common.is_empty() { continue; }
            let list = common.join(",");
            conn.execute(&format!("INSERT INTO main.{table}({list}) SELECT {list} FROM bak.{table}"), [])
                .map_err(|e| format!("恢复 {table} 失败：{e}"))?;
        }
        for (key, value) in &kept_local {
            match value {
                Some(v) => put_setting(conn, key, v),
                None => { let _ = conn.execute("DELETE FROM settings WHERE key=?", params![key]); }
            }
        }
        // 旧备份没有快照表：在同一个事务里补齐快照、裁剪缺失题并同步分值/总分；出错会随事务一起撤销。
        db::reconcile_attempts(conn)?;
        media_set.install_with(|idx, target| install_hook(idx, target))?;
        let restored_media = media_set.items.len() as i64;
        let refs = referenced_media(conn)?;
        let missing_media: Vec<String> = refs
            .into_iter()
            .filter(|rel| {
                let native = rel.replace('/', std::path::MAIN_SEPARATOR_STR);
                !data_dir.join("media").join(&native).is_file() && !data_dir.join(&native).is_file()
            })
            .collect();
        conn.execute_batch("COMMIT").map_err(|e| format!("提交恢复失败：{e}"))?;
        Ok(RestoreResult { missing_media, restored_media })
    })();
    match outcome {
        Ok(result) => {
            media_set.finish();
            if let Err(e) = conn.execute("DETACH DATABASE bak", []) {
                // 已经提交成功就不能再向界面报“恢复失败”；残留的备份连接不影响本次恢复结果。
                eprintln!("恢复完成，但分离备份数据库失败：{e}");
            }
            Ok(result)
        }
        Err(err) => {
            let _ = conn.execute_batch("ROLLBACK");
            let _ = conn.execute("DETACH DATABASE bak", []);
            media_set.rollback();
            Err(err)
        }
    }
}

#[derive(Debug)]
struct ImportMaterial { key: String, title: String, content: String }
#[derive(Debug)]
struct ImportSection { key: String, title: String, subtitle: String, kind: String, position: i64, material_key: Option<String>, audio_file: Option<String> }
#[derive(Debug)]
struct ImportQuestion {
    number: i64,
    label: String,
    qtype: String,
    stem: String,
    options: Vec<OptionItem>,
    answer: Value,
    explanation: String,
    points: i64,
    position: i64,
    source: String,
    tags: Vec<String>,
    section_key: String,
    material_key: Option<String>,
    section_id: i64,
    material_id: Option<i64>,
}
#[derive(Debug)]
struct ParsedImport {
    title: String,
    subtitle: String,
    year: String,
    duration_minutes: i64,
    source: String,
    audio_file: Option<String>,
    description: String,
    materials: Vec<ImportMaterial>,
    sections: Vec<ImportSection>,
    questions: Vec<ImportQuestion>,
    warnings: Vec<String>,
    tags: Vec<String>,
    folder: Option<String>,
}

fn json_text(v: &Value) -> String {
    match v {
        Value::String(s) => s.clone(),
        Value::Number(n) => n.to_string(),
        Value::Bool(b) => b.to_string(),
        _ => String::new(),
    }
}

fn option_letter(i: usize) -> String {
    if i < 26 { ((b'A' + i as u8) as char).to_string() } else { format!("O{}", i + 1) }
}

fn import_qtype(raw: &str) -> Option<&'static str> {
    match raw.trim().to_lowercase().as_str() {
        "choice_single" | "choice" | "single" | "单选" | "单项选择题" => Some("choice_single"),
        "choice_multi" | "multiple" | "multi" | "多选" | "多项选择题" => Some("choice_multi"),
        "fill_blank" | "fill" | "blank" | "填空" | "填空题" => Some("fill_blank"),
        "cloze" | "完形" | "完形填空" => Some("cloze"),
        "true_false" | "judge" | "判断" | "判断题" => Some("true_false"),
        "short_answer" | "short" | "answer" | "简答" | "解答" | "解答题" | "问答题" => Some("short_answer"),
        "writing" | "essay" | "composition" | "写作" | "作文" | "书面表达" => Some("writing"),
        "dictation" | "listen" | "listening" | "听力" | "听写" => Some("dictation"),
        "matching" | "match" | "匹配" | "连线题" => Some("matching"),
        _ => None,
    }
}

fn import_field<'a>(v: &'a Value, keys: &[&str]) -> Option<&'a Value> {
    keys.iter().find_map(|k| v.get(*k))
}

fn import_text(v: &Value, keys: &[&str]) -> String {
    import_field(v, keys).map(json_text).unwrap_or_default().trim().to_string()
}

fn import_i64(v: &Value, keys: &[&str], default: i64) -> i64 {
    match import_field(v, keys) {
        Some(Value::Number(n)) => n.as_i64().unwrap_or(default),
        Some(Value::String(s)) => s.trim().parse::<i64>().unwrap_or(default),
        _ => default,
    }
}

fn import_string_list(v: Option<&Value>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |s: String| {
        let s = s.trim().to_string();
        if !s.is_empty() && !out.iter().any(|x| x == &s) {
            out.push(s);
        }
    };
    match v {
        Some(Value::Array(items)) => {
            for item in items {
                match item {
                    Value::String(s) => push(s.clone()),
                    Value::Object(o) => {
                        let name = import_text(item, &["name", "tag", "label"]);
                        if !name.is_empty() {
                            push(name);
                        } else if let Some(Value::String(s)) = o.get("value") {
                            push(s.clone());
                        }
                    }
                    _ => push(json_text(item)),
                }
            }
        }
        Some(Value::String(s)) => {
            for part in s.split(|c| c == ',' || c == '，' || c == ';' || c == '；') {
                push(part.to_string());
            }
        }
        Some(other) => push(json_text(other)),
        None => {}
    }
    out
}

/// 选项题的答案统一存成数组，兼容 "ACD"、"A,C"、["ACD"] 这些写法；
/// 判断题把 对/错/√/×/true/false 统一成 T/F，避免本地判分和 AI 判分各读各的。
fn import_choice_tokens(value: &Value, qtype: &str) -> Vec<String> {
    let raw: Vec<String> = match value {
        Value::Array(items) => items
            .iter()
            .map(|item| match item {
                Value::String(s) => s.clone(),
                other => json_text(other),
            })
            .collect(),
        Value::String(s) => vec![s.clone()],
        other => vec![json_text(other)],
    };
    let mut out: Vec<String> = Vec::new();
    for item in raw {
        for token in grading::tokens_for_choice(&item, qtype) {
            let token = grading::normalize_choice_token(&token, qtype);
            if token.is_empty() { continue; }
            if qtype == "matching" {
                // 匹配题按空位顺序比较：保留重复选项与先后顺序，不能去重。
                out.push(token);
            } else if !out.iter().any(|x| x == &token) {
                out.push(token);
            }
        }
    }
    out
}

fn import_answer(raw: Option<&Value>, qtype: &str) -> Value {
    let choice = matches!(qtype, "choice_single" | "choice_multi" | "true_false" | "matching");
    match raw {
        Some(Value::Object(o)) => {
            if let Some(inner) = o.get("answer").or_else(|| o.get("value")) {
                if o.get("kind").is_none() && o.get("correct").is_none() && o.get("accept").is_none() {
                    return import_answer(Some(inner), qtype);
                }
            }
            let mut object = o.clone();
            if let Some(correct) = o.get("correct") {
                if choice {
                    let tokens = import_choice_tokens(correct, qtype);
                    if !tokens.is_empty() {
                        object.insert("correct".into(), Value::Array(tokens.into_iter().map(Value::String).collect()));
                    }
                }
            }
            Value::Object(object)
        }
        Some(Value::Array(items)) => {
            if choice {
                let tokens = import_choice_tokens(&Value::Array(items.clone()), qtype);
                serde_json::json!({ "kind": "choice", "correct": tokens })
            } else {
                serde_json::json!({ "kind": "text", "accept": items })
            }
        }
        Some(Value::String(s)) => {
            if s.trim().is_empty() {
                serde_json::json!({})
            } else if choice {
                let tokens = import_choice_tokens(&Value::String(s.clone()), qtype);
                serde_json::json!({ "kind": "choice", "correct": tokens })
            } else {
                serde_json::json!({ "kind": "text", "accept": [s.trim()] })
            }
        }
        Some(Value::Bool(b)) => {
            if choice {
                serde_json::json!({ "kind": "choice", "correct": [if *b { "T" } else { "F" }] })
            } else {
                serde_json::json!({ "kind": "text", "accept": [if *b { "true" } else { "false" }] })
            }
        }
        Some(other) => serde_json::json!({ "kind": "text", "accept": [json_text(other)] }),
        None => serde_json::json!({}),
    }
}

fn import_stem(q: &Value) -> String {
    let mut stem = import_text(q, &["stem", "question", "text", "title", "题干"]);
    if stem.is_empty() {
        if let Some(Value::Array(parts)) = q.get("content") {
            stem = parts.iter().map(json_text).collect::<Vec<_>>().join(" ");
        } else if let Some(v) = q.get("content") {
            stem = json_text(v);
        }
    }
    stem
}

fn import_options(q: &Value) -> Vec<OptionItem> {
    let mut out = Vec::new();
    if let Some(items) = q.get("options").and_then(Value::as_array) {
        for (i, item) in items.iter().enumerate() {
            let mut key = import_text(item, &["key", "label", "letter"]);
            if key.is_empty() {
                key = option_letter(i);
            }
            let text = match item {
                Value::String(s) => s.clone(),
                _ => import_text(item, &["text", "content", "value", "选项"]),
            };
            if !text.trim().is_empty() || !key.trim().is_empty() {
                out.push(OptionItem { key, text });
            }
        }
    }
    out
}
fn parse_import(text: &str, title_hint: Option<&str>) -> R<ParsedImport> {
    let cleaned = text.trim().trim_start_matches(char::from_u32(0xfeff).unwrap());
    let start = cleaned.find('{').ok_or("没有找到 JSON 对象：请先让 AI 按 Tokeru 规范生成 JSON。")?;
    let end = cleaned.rfind('}').ok_or("JSON 没有结束：请检查是否被截断。")?;
    if end < start {
        return Err("JSON 结构不完整：请重新生成。".into());
    }
    let root: Value = serde_json::from_str(&cleaned[start..=end])
        .map_err(|e| format!("JSON 解析失败：{e}"))?;
    if !root.is_object() {
        return Err("JSON 顶层必须是对象。".into());
    }
    let set = root.get("set").filter(|v| v.is_object()).unwrap_or(&root);

    let mut warnings: Vec<String> = Vec::new();
    let title = {
        let t = import_text(set, &["title", "name", "试卷标题"]);
        if t.is_empty() {
            title_hint.map(|s| s.trim().to_string()).filter(|s| !s.is_empty())
                .unwrap_or_else(|| "未命名试卷".to_string())
        } else { t }
    };
    let subtitle = import_text(set, &["subtitle", "subTitle", "副标题"]);
    let year = import_text(set, &["year", "年份"]);
    let duration_minutes = import_i64(set, &["duration_minutes", "durationMinutes", "duration", "建议分钟"], 0).max(0);
    let source = {
        let s = import_text(set, &["source", "来源"]);
        if s.is_empty() { "import".to_string() } else { s }
    };
    let audio_file = {
        let a = import_text(set, &["audio_file", "audioFile", "audio"]);
        if a.is_empty() { None } else { Some(a) }
    };
    let description = import_text(set, &["description", "desc", "简介"]);
    let tags = import_string_list(set.get("tags"));
    let folder = {
        let f = import_text(set, &["folder", "folder_name", "文件夹"]);
        if f.is_empty() { None } else { Some(f) }
    };

    let mut materials: Vec<ImportMaterial> = Vec::new();
    if let Some(items) = root.get("materials").and_then(Value::as_array) {
        for (i, item) in items.iter().enumerate() {
            let mut key = import_text(item, &["key", "id"]);
            if key.is_empty() { key = format!("m{}", i + 1); }
            let title = import_text(item, &["title", "name", "材料标题"]);
            let content = {
                let c = import_text(item, &["content", "text", "body", "材料"]);
                if c.is_empty() { json_text(item) } else { c }
            };
            if content.is_empty() && title.is_empty() {
                continue;
            }
            materials.push(ImportMaterial { key, title, content });
        }
    }
    // 材料 key 必须唯一：预览与写入都用同一份解析结果，杜绝「预览第一份、写入后覆盖成最后一份」。
    {
        let mut seen_material_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
        for m in &materials {
            if !seen_material_keys.insert(m.key.clone()) {
                return Err(format!("材料 key「{}」重复，请为每份材料使用唯一的 key。", m.key));
            }
        }
    }

    let mut sections: Vec<ImportSection> = Vec::new();
    if let Some(items) = root.get("sections").and_then(Value::as_array) {
        for (i, item) in items.iter().enumerate() {
            let mut key = import_text(item, &["key", "id"]);
            if key.is_empty() { key = format!("s{}", i + 1); }
            let title = import_text(item, &["title", "name", "分区标题"]);
            let subtitle = import_text(item, &["subtitle", "subTitle"]);
            let kind = import_text(item, &["kind", "type"]);
            let position = import_i64(item, &["position", "order"], i as i64);
            let material_key = {
                let m = import_text(item, &["material", "material_key", "materialKey"]);
                if m.is_empty() { None } else { Some(m) }
            };
            let section_audio = {
                let a = import_text(item, &["audio_file", "audioFile", "audio"]);
                if a.is_empty() { None } else { Some(a) }
            };
            let title = if title.is_empty() { format!("第 {} 部分", i + 1) } else { title };
            sections.push(ImportSection { key, title, subtitle, kind, position, material_key, audio_file: section_audio });
        }
    }
    if sections.is_empty() {
        let material_key = materials.first().map(|m| m.key.clone());
        sections.push(ImportSection {
            key: "all".into(),
            title: "全部题目".into(),
            subtitle: String::new(),
            kind: "mixed".into(),
            position: 0,
            material_key,
            audio_file: None,
        });
    }
    {
        let mut seen_section_keys: std::collections::HashSet<String> = std::collections::HashSet::new();
        for s in &sections {
            if !seen_section_keys.insert(s.key.clone()) {
                return Err(format!("分区 key「{}」重复，请为每个分区使用唯一的 key。", s.key));
            }
        }
    }
    // 先完成稳定排序并规范 position，再构造唯一的归属映射与预览 ID。
    sections.sort_by_key(|s| s.position);
    for (i, s) in sections.iter_mut().enumerate() {
        s.position = i as i64;
    }
    let section_by_key: std::collections::HashMap<String, (usize, Option<String>)> = sections
        .iter()
        .enumerate()
        .map(|(i, s)| (s.key.clone(), (i, s.material_key.clone())))
        .collect();
    let default_section = sections.first().map(|s| s.key.clone()).unwrap_or_else(|| "all".into());

    let mut questions: Vec<ImportQuestion> = Vec::new();
    let mut seen_numbers: std::collections::HashSet<i64> = std::collections::HashSet::new();
    if let Some(items) = root.get("questions").and_then(Value::as_array) {
        for (i, q) in items.iter().enumerate() {
            let raw_number = import_i64(q, &["number", "no", "题号"], i as i64 + 1);
            let mut label = import_text(q, &["label", "题号标签"]);
            if label.is_empty() { label = raw_number.to_string(); }
            let mut number = raw_number;
            if number <= 0 || seen_numbers.contains(&number) {
                // 全局题号必须唯一：重复/无效时确定性顺延，原卷展示号保留在 label 里。
                let mut candidate = seen_numbers.iter().copied().max().unwrap_or(0).max(0) + 1;
                while seen_numbers.contains(&candidate) { candidate += 1; }
                number = candidate;
                warnings.push(format!("题号 {} 重复或无效，内部题号已顺延为 {}，显示题号保持「{}」。", raw_number, number, label));
            }
            seen_numbers.insert(number);
            let qtype_raw = import_text(q, &["qtype", "type", "题型"]);
            let qtype = match import_qtype(&qtype_raw) {
                Some(t) => t.to_string(),
                None => {
                    if !qtype_raw.is_empty() {
                        warnings.push(format!("第 {number} 题的题型「{qtype_raw}」不认识，已按简答题导入。"));
                    }
                    "short_answer".to_string()
                }
            };
            let stem = import_stem(q);
            if stem.is_empty() {
                warnings.push(format!("第 {number} 题缺少题干，请在速查与整理里补全。"));
            }
            let options = import_options(q);
            let answer = import_answer(q.get("answer"), &qtype);
            if let Some(problem) = grading::answer_problem(&qtype, &options, &answer) {
                warnings.push(format!("第 {number} 题答案不完整（{problem}），交卷后会标为待评并需要手动评分。"));
            }
            if options.is_empty() && matches!(qtype.as_str(), "choice_single" | "choice_multi" | "matching") {
                warnings.push(format!("第 {number} 题是选项题但没有选项。"));
            }
            let explanation = import_text(q, &["explanation", "analysis", "解析", "答案解析"]);
            let raw_points = import_field(q, &["points", "score", "分值"]);
            let parsed_points = match raw_points {
                Some(Value::Number(n)) => n.as_f64().unwrap_or(1.0),
                Some(Value::String(s)) => s.trim().parse::<f64>().unwrap_or(1.0),
                _ => 1.0,
            };
            let mut points = if parsed_points.is_finite() { parsed_points.round() as i64 } else { 1 };
            if points <= 0 {
                warnings.push(format!("第 {number} 题分值必须大于 0，已改为 1。"));
                points = 1;
            }
            let position = import_i64(q, &["position", "order"], i as i64);
            let source = {
                let s = import_text(q, &["source", "来源"]);
                if s.is_empty() { "import".to_string() } else { s }
            };
            let qtags = import_string_list(q.get("tags"));
            let mut section_key = import_text(q, &["section", "section_key", "sectionKey"]);
            if section_key.is_empty() { section_key = default_section.clone(); }
            if !section_by_key.contains_key(&section_key) {
                warnings.push(format!("第 {number} 题引用了不存在的分区「{section_key}」，已放进第一个分区。"));
                section_key = default_section.clone();
            }
            let mut material_key = {
                let m = import_text(q, &["material", "material_key", "materialKey"]);
                if m.is_empty() { None } else { Some(m) }
            };
            if material_key.is_none() {
                material_key = section_by_key.get(&section_key).and_then(|(_, m)| m.clone());
            }
            if let Some(m) = &material_key {
                if !materials.iter().any(|x| &x.key == m) {
                    warnings.push(format!("第 {number} 题引用了不存在的材料「{m}」，已忽略。"));
                    material_key = None;
                }
            }
            let section_id = section_by_key.get(&section_key).map(|(i, _)| 2000 + *i as i64).unwrap_or(2000);
            let material_id = material_key.as_ref().and_then(|m| materials.iter().position(|x| &x.key == m)).map(|i| 1000 + i as i64);
            questions.push(ImportQuestion {
                number,
                label,
                qtype,
                stem,
                options,
                answer,
                explanation,
                points,
                position,
                source,
                tags: qtags,
                section_key,
                material_key,
                section_id,
                material_id,
            });
        }
    }
    if questions.is_empty() {
        return Err("没有解析到题目：请确认 JSON 里有 questions 数组。".into());
    }
    Ok(ParsedImport {
        title,
        subtitle,
        year,
        duration_minutes,
        source,
        audio_file,
        description,
        materials,
        sections,
        questions,
        warnings,
        tags,
        folder,
    })
}

fn preview_from_parsed(p: &ParsedImport) -> ImportPreview {
    let materials: Vec<Material> = p.materials.iter().enumerate().map(|(i, m)| Material {
        id: 1000 + i as i64,
        set_id: 0,
        key: m.key.clone(),
        title: m.title.clone(),
        content: m.content.clone(),
    }).collect();
    let sections: Vec<Section> = p.sections.iter().enumerate().map(|(i, s)| Section {
        id: 2000 + i as i64,
        set_id: 0,
        key: s.key.clone(),
        title: s.title.clone(),
        subtitle: s.subtitle.clone(),
        kind: s.kind.clone(),
        position: s.position,
        audio_file: s.audio_file.clone().or_else(|| p.audio_file.clone()),
        material_id: s.material_key.as_ref().and_then(|k| p.materials.iter().position(|m| &m.key == k)).map(|idx| 1000 + idx as i64),
    }).collect();
    let questions: Vec<Question> = p.questions.iter().enumerate().map(|(idx, q)| Question {
        id: 3000 + idx as i64,
        set_id: 0,
        section_id: q.section_id,
        material_id: q.material_id,
        number: q.number,
        label: q.label.clone(),
        qtype: q.qtype.clone(),
        stem: q.stem.clone(),
        options: q.options.clone(),
        answer: q.answer.clone(),
        explanation: q.explanation.clone(),
        points: q.points,
        position: q.position,
        source: q.source.clone(),
        tags: q.tags.clone(),
        archived: false,
    }).collect();
    ImportPreview {
        title: p.title.clone(),
        set_tags: p.tags.clone(),
        folder: p.folder.clone(),
        question_count: p.questions.len() as i64,
        questions,
        warnings: p.warnings.clone(),
        sections,
        materials,
    }
}

pub(crate) fn import_preview_text(text: &str, title: Option<&str>) -> R<ImportPreview> {
    let parsed = parse_import(text, title)?;
    Ok(preview_from_parsed(&parsed))
}

pub(crate) fn import_confirm_text(conn: &mut rusqlite::Connection, text: &str, title: Option<&str>) -> R<i64> {
    let parsed = parse_import(text, title)?;
    let final_title = title.map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).unwrap_or_else(|| parsed.title.clone());
    write_parsed(conn, &parsed, &final_title)
}

/// 撤销导入：与删卷一致，在一个事务里移除题库数据；已产生的练习记录与快照历史保留可查。
pub(crate) fn import_undo_db(conn: &mut rusqlite::Connection, batch_id: i64) -> R<()> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let set_id: Option<i64> = tx
        .query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch_id], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    let set_id = set_id.ok_or_else(|| "导入批次不存在。".to_string())?;
    delete_set_in_tx(&tx, set_id)?;
    tx.execute("DELETE FROM import_batches WHERE id=?", params![batch_id]).map_err(|e| e.to_string())?;
    tx.commit().map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn preview_import(state: State<'_, Db>, text: Option<String>, path: Option<String>, title: Option<String>, kind: Option<String>) -> R<ImportPreview> {
    let _ = kind;
    let source = if let Some(text) = text.filter(|t| !t.trim().is_empty()) {
        text
    } else if let Some(path) = path.filter(|p| !p.trim().is_empty()) {
        fs::read_to_string(&path).map_err(|e| format!("读取文件失败：{e}"))?
    } else {
        return Err("请先粘贴内容或选择文件。".into());
    };
    let _ = state;
    import_preview_text(&source, title.as_deref())
}

fn ensure_folder(conn: &rusqlite::Connection, name: &str) -> R<i64> {
    let existing: Option<i64> = conn
        .query_row("SELECT id FROM folders WHERE name=?", params![name], |r| r.get(0))
        .optional()
        .map_err(|e| e.to_string())?;
    if let Some(id) = existing {
        return Ok(id);
    }
    conn.execute("INSERT INTO folders(name,parent_id,sort,created_at) VALUES(?,NULL,0,?)", params![name, now()])
        .map_err(|e| e.to_string())?;
    Ok(conn.last_insert_rowid())
}

fn write_parsed(conn: &mut rusqlite::Connection, p: &ParsedImport, title: &str) -> R<i64> {
    let tx = conn.transaction().map_err(|e| e.to_string())?;
    let folder_id = match &p.folder {
        Some(name) if !name.trim().is_empty() => Some(ensure_folder(&tx, name)?),
        _ => None,
    };
    tx.execute(
        "INSERT INTO sets(title,subtitle,year,duration_minutes,source,audio_file,description,tags_json,created_at,folder_id)
         VALUES(?,?,?,?,?,?,?,?,?,?)",
        params![
            if title.trim().is_empty() { p.title.as_str() } else { title.trim() },
            p.subtitle, p.year, p.duration_minutes, p.source, p.audio_file, p.description,
            serde_json::to_string(&p.tags).map_err(|e| e.to_string())?, now(), folder_id
        ],
    ).map_err(|e| e.to_string())?;
    let set_id = tx.last_insert_rowid();

    let mut material_ids: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    for m in &p.materials {
        tx.execute(
            "INSERT INTO materials(set_id,key,title,content) VALUES(?,?,?,?)",
            params![set_id, m.key, m.title, m.content],
        ).map_err(|e| e.to_string())?;
        material_ids.insert(m.key.clone(), tx.last_insert_rowid());
    }

    let mut section_ids: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    for (i, s) in p.sections.iter().enumerate() {
        let material_id = s.material_key.as_ref().and_then(|k| material_ids.get(k)).copied();
        // 分区独立音频优先；分区没写时继承整卷音频。写入的是解析后的有效音频。
        let section_audio = s.audio_file.clone().or_else(|| p.audio_file.clone());
        tx.execute(
            "INSERT INTO sections(set_id,key,title,subtitle,kind,position,audio_file,material_id) VALUES(?,?,?,?,?,?,?,?)",
            params![set_id, s.key, s.title, s.subtitle, s.kind, i as i64, section_audio, material_id],
        ).map_err(|e| e.to_string())?;
        section_ids.insert(s.key.clone(), tx.last_insert_rowid());
    }
    let fallback_section = section_ids.values().next().copied().unwrap_or(0);
    for q in &p.questions {
        let section_id = section_ids.get(&q.section_key).copied().unwrap_or(fallback_section);
        let material_id = q.material_key.as_ref().and_then(|k| material_ids.get(k)).copied();
        tx.execute(
            "INSERT INTO questions(set_id,section_id,material_id,number,label,qtype,stem,options_json,answer_json,explanation,points,position,source,tags_json,archived,created_at)
             VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)",
            params![
                set_id, section_id, material_id, q.number, q.label, q.qtype, q.stem,
                serde_json::to_string(&q.options).map_err(|e| e.to_string())?,
                serde_json::to_string(&q.answer).map_err(|e| e.to_string())?,
                q.explanation, q.points, q.position, q.source,
                serde_json::to_string(&q.tags).map_err(|e| e.to_string())?,
                now()
            ],
        ).map_err(|e| e.to_string())?;
    }
    tx.execute(
        "INSERT INTO import_batches(set_id,title,created_at) VALUES(?,?,?)",
        params![set_id, p.title, now()],
    ).map_err(|e| e.to_string())?;
    let batch_id = tx.last_insert_rowid();
    tx.commit().map_err(|e| e.to_string())?;
    Ok(batch_id)
}

#[tauri::command]
pub fn confirm_import(state: State<'_, Db>, text: String, title: Option<String>) -> R<i64> {
    let mut conn = lock(&state);
    import_confirm_text(&mut conn, &text, title.as_deref())
}

#[tauri::command]
pub fn undo_import(state: State<'_, Db>, batch_id: i64) -> R<()> {
    let mut conn = lock(&state);
    import_undo_db(&mut conn, batch_id)
}

#[tauri::command]
pub fn get_import_batch(state: State<'_, Db>, batch_id: i64) -> R<ImportedBatch> {
    let conn = lock(&state);
    repo::get_import_batch(&conn, batch_id)
}

/// 解析媒体文件位置：规范要求音频放在数据目录的 media/ 下；同时兼容旧数据里直接写在数据目录根的文件。
#[tauri::command]
pub fn media_path(state: State<'_, Db>, file: String) -> R<String> {
    let clean = file.trim().trim_start_matches('/').replace('\\', "/");
    if clean.is_empty() || clean.split('/').any(|part| part == ".." || part == ".") {
        return Err("路径不合法。".into());
    }
    let rel = clean.strip_prefix("media/").unwrap_or(&clean);
    let media_path = state.data_dir.join("media").join(rel.replace('/', std::path::MAIN_SEPARATOR_STR));
    if media_path.exists() {
        return Ok(media_path.to_string_lossy().to_string());
    }
    let legacy = state.data_dir.join(clean.replace('/', std::path::MAIN_SEPARATOR_STR));
    if legacy.exists() {
        return Ok(legacy.to_string_lossy().to_string());
    }
    Ok(media_path.to_string_lossy().to_string())
}

#[cfg(test)]
mod import_tests {
    use super::*;

    fn sample() -> &'static str {
        r#"{
          "set": {"title": "测试卷", "tags": ["数学"], "folder": "单元测试"},
          "materials": [{"key": "m1", "title": "材料", "content": "一段材料"}],
          "sections": [{"key": "s1", "title": "第一部分", "material": "m1"}],
          "questions": [
            {"number": 1, "section": "s1", "qtype": "choice_single", "stem": "题干", "options": [{"key": "A", "text": "一"}, {"key": "B", "text": "二"}], "answer": {"kind": "choice", "correct": ["A"]}, "points": 5},
            {"number": 2, "section": "s1", "qtype": "fill_blank", "stem": "天空", "answer": "答案", "points": 2}
          ]
        }"#
    }

    #[test]
    fn parses_full_document() {
        let p = parse_import(sample(), None).unwrap();
        assert_eq!(p.title, "测试卷");
        assert_eq!(p.questions.len(), 2);
        assert_eq!(p.questions[0].section_id, 2000);
        assert_eq!(p.questions[0].material_id, Some(1000));
        assert_eq!(p.questions[1].qtype, "fill_blank");
        assert!(p.warnings.is_empty());
    }

    #[test]
    fn wraps_plain_text_tolerantly() {
        let text = format!("{}~~~json\n{{ \"questions\": [ {{ \"stem\": \"只有一题\" }} ] }}\n~~~", char::from_u32(0xfeff).unwrap());
        let p = parse_import(&text, Some("补标题")).unwrap();
        assert_eq!(p.title, "补标题");
        assert_eq!(p.questions[0].qtype, "short_answer");
        assert_eq!(p.sections.len(), 1);
    }

    #[test]
    fn rejects_plain_text() {
        assert!(parse_import("这不是 JSON", None).is_err());
    }

    #[test]
    fn writes_and_undoes_import() {
        let dir = std::env::current_dir().unwrap().join("target").join(format!("test-import-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        let db = Db::open(&dir).unwrap();
        let parsed = parse_import(sample(), None).unwrap();
        let batch = {
            let mut conn = db.conn.lock().unwrap();
            write_parsed(&mut conn, &parsed, "测试卷").unwrap()
        };
        {
            let conn = db.conn.lock().unwrap();
            let sets: i64 = conn.query_row("SELECT COUNT(*) FROM sets", [], |r| r.get(0)).unwrap();
            let qs: i64 = conn.query_row("SELECT COUNT(*) FROM questions", [], |r| r.get(0)).unwrap();
            assert_eq!(sets, 1);
            assert_eq!(qs, 2);
            conn.execute("DELETE FROM sets WHERE id=(SELECT set_id FROM import_batches WHERE id=?)", params![batch]).unwrap();
            conn.execute("DELETE FROM import_batches WHERE id=?", params![batch]).unwrap();
        }
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn normalizes_choice_and_true_false_answers() {
        let multi = import_answer(Some(&serde_json::json!("ACD")), "choice_multi");
        assert_eq!(multi["correct"], serde_json::json!(["A", "C", "D"]));
        let multi = import_answer(Some(&serde_json::json!("A,C")), "choice_multi");
        assert_eq!(multi["correct"], serde_json::json!(["A", "C"]));
        let tf = import_answer(Some(&serde_json::json!("对")), "true_false");
        assert_eq!(tf["correct"], serde_json::json!(["T"]));
        let tf = import_answer(Some(&serde_json::json!(false)), "true_false");
        assert_eq!(tf["correct"], serde_json::json!(["F"]));
    }

    #[test]
    fn parses_compact_choice_answer_into_tokens() {
        let text = r#"{"questions":[{"number":1,"qtype":"choice_multi","stem":"选","answer":{"kind":"choice","correct":"ACD"}}]}"#;
        let p = parse_import(text, None).unwrap();
        assert_eq!(p.questions[0].answer["correct"], serde_json::json!(["A", "C", "D"]));
    }
}

#[cfg(test)]
mod scoring_tests {
    use super::*;

    fn item(number: i64, points: i64) -> ScoreItem {
        ScoreItem { question_id: None, number, points, reason: String::new() }
    }

    #[test]
    fn extracts_json_from_fenced_text() {
        let value = ai_object("说明\n~~~json\n{\"items\":[{\"number\":1}]}\n~~~").unwrap();
        assert_eq!(value["items"][0]["number"], 1);
    }

    #[test]
    fn normalizes_zero_sum_to_exact_total() {
        let mut items = vec![item(1, 0), item(2, 0), item(3, 0)];
        normalize_score_plan(&mut items, 10).unwrap();
        assert_eq!(items.iter().map(|i| i.points).sum::<i64>(), 10);
        assert_eq!(items.iter().map(|i| i.points).collect::<Vec<_>>(), vec![4, 3, 3]);
    }

    #[test]
    fn normalizes_proportional_sum_to_exact_total() {
        let mut items = vec![item(1, 5), item(2, 3), item(3, 2)];
        normalize_score_plan(&mut items, 20).unwrap();
        assert_eq!(items.iter().map(|i| i.points).sum::<i64>(), 20);
    }
}

#[cfg(test)]
mod regression_tests {
    use super::*;
    use crate::db::Db;

    fn temp_db(label: &str) -> (Db, PathBuf) {
        let dir = std::env::temp_dir().join(format!("tokeru-{label}-{}", uuid::Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&dir);
        let db = Db::open(&dir).unwrap();
        (db, dir)
    }

    fn cleanup(db: Db, dir: PathBuf) {
        drop(db);
        let _ = fs::remove_dir_all(dir);
    }

    fn restore_leftovers(dir: &Path) -> Vec<PathBuf> {
        fn walk(dir: &Path, out: &mut Vec<PathBuf>) {
            let Ok(entries) = fs::read_dir(dir) else { return };
            for entry in entries.flatten() {
                let path = entry.path();
                let name = entry.file_name().to_string_lossy().to_string();
                if name.starts_with(".tokero-restore-") || name.starts_with(".partial-") { out.push(path.clone()); }
                if path.is_dir() { walk(&path, out); }
            }
        }
        let mut out = Vec::new();
        walk(dir, &mut out);
        out
    }

    fn import_two(db: &Db) -> (i64, Vec<Question>) {
        let text = r#"{
          "set": {"title": "回归卷"},
          "sections": [{"key": "s1", "title": "第一部分"}],
          "questions": [
            {"number": 1, "section": "s1", "qtype": "choice_single", "stem": "选 A", "options": [{"key":"A","text":"甲"},{"key":"B","text":"乙"}], "answer": {"kind":"choice","correct":["A"]}, "points": 2},
            {"number": 2, "section": "s1", "qtype": "fill_blank", "stem": "四加零", "answer": {"kind":"text","accept":["4"]}, "points": 2}
          ]
        }"#;
        let mut conn = db.conn.lock().unwrap();
        let batch = import_confirm_text(&mut conn, text, None).unwrap();
        let set_id: i64 = conn.query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch], |r| r.get(0)).unwrap();
        let detail = repo::get_set_detail(&conn, Some(set_id)).unwrap();
        (set_id, detail.questions)
    }

    #[test]
    fn deleting_set_keeps_snapshots_for_history_and_cross_set_attempts() {
        let (db, dir) = temp_db("delete");
        let (set_a, qa) = import_two(&db);
        let (set_b, qb) = import_two(&db);
        let (aid, custom) = {
            let mut conn = db.conn.lock().unwrap();
            let aid = create_attempt_db(&mut conn, Some(set_a), None, Some("exam".into()), None, None).unwrap();
            save_answer_db(&conn, aid, qa[0].id, "A".into(), Some(1)).unwrap();
            save_answer_db(&conn, aid, qa[1].id, "4".into(), Some(2)).unwrap();
            submit_attempt_db(&mut conn, aid).unwrap();
            let custom = create_attempt_db(&mut conn, None, Some(vec![qa[0].id, qb[0].id]), Some("custom".into()), Some("跨卷自选".into()), Some(0)).unwrap();
            save_answer_db(&conn, custom, qb[0].id, "A".into(), Some(1)).unwrap();
            submit_attempt_db(&mut conn, custom).unwrap();
            (aid, custom)
        };
        let mut conn = db.conn.lock().unwrap();
        let tx = conn.transaction().unwrap();
        delete_set_in_tx(&tx, set_a).unwrap();
        tx.commit().unwrap();
        assert!(repo::question_by_id(&conn, qa[0].id).is_err(), "题库题目应随试卷删除");
        let detail = repo::get_attempt_detail(&conn, aid).unwrap();
        assert_eq!(detail.questions.len(), 2);
        assert_eq!(detail.summary.total_score, 4);
        assert_eq!(detail.summary.max_score, 4);
        assert_eq!(detail.questions[0].answer_raw, "A");
        assert_eq!(detail.questions[1].question.answer["accept"], json!(["4"]));
        assert_eq!(detail.sections.len(), 1);
        let cross = repo::get_attempt_detail(&conn, custom).unwrap();
        assert_eq!(cross.questions.len(), 2, "跨卷自选不能缺题");
        assert_eq!(cross.questions[0].question.id, qa[0].id);
        assert_eq!(cross.questions[1].question.id, qb[0].id);
        assert_eq!(cross.questions[1].answer_raw, "A");
        assert_eq!(cross.summary.total_score, 2);
        assert_eq!(cross.summary.max_score, 4);
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn score_plan_syncs_all_in_progress_modes_but_freezes_submitted_history() {
        let (db, dir) = temp_db("score");
        let (set_id, qs) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        let submitted = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, None).unwrap();
        save_answer_db(&conn, submitted, qs[0].id, "A".into(), Some(1)).unwrap();
        save_answer_db(&conn, submitted, qs[1].id, "4".into(), Some(2)).unwrap();
        submit_attempt_db(&mut conn, submitted).unwrap();
        let exam = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, None).unwrap();
        let custom = create_attempt_db(&mut conn, None, Some(vec![qs[0].id]), Some("custom".into()), Some("自选".into()), Some(0)).unwrap();
        let review = create_attempt_db(&mut conn, None, Some(vec![qs[1].id]), Some("review".into()), Some("复习".into()), Some(0)).unwrap();
        let items = vec![
            ScoreItem { question_id: Some(qs[0].id), number: qs[0].number, points: 5, reason: String::new() },
            ScoreItem { question_id: Some(qs[1].id), number: qs[1].number, points: 3, reason: String::new() },
        ];
        apply_score_plan_db(&mut conn, set_id, items.clone()).unwrap();
        let old = repo::get_attempt_detail(&conn, submitted).unwrap();
        assert_eq!((old.summary.total_score, old.summary.max_score), (4, 4));
        assert_eq!(old.questions.iter().map(|q| q.question.points).collect::<Vec<_>>(), vec![2, 2]);
        let exam_d = repo::get_attempt_detail(&conn, exam).unwrap();
        assert_eq!(exam_d.summary.max_score, 8);
        assert_eq!(exam_d.questions.iter().map(|q| q.question.points).collect::<Vec<_>>(), vec![5, 3]);
        assert_eq!(repo::get_attempt_detail(&conn, custom).unwrap().summary.max_score, 5);
        assert_eq!(repo::get_attempt_detail(&conn, review).unwrap().summary.max_score, 3);
        // 分值上调后交卷：总分必须等于各题得分之和且不超过满分
        save_answer_db(&conn, exam, qs[0].id, "A".into(), Some(1)).unwrap();
        save_answer_db(&conn, exam, qs[1].id, "4".into(), Some(2)).unwrap();
        submit_attempt_db(&mut conn, exam).unwrap();
        let done = repo::get_attempt_detail(&conn, exam).unwrap();
        assert_eq!((done.summary.total_score, done.summary.max_score), (8, 8));
        assert_eq!(done.questions.iter().map(|q| q.score.unwrap_or(0)).collect::<Vec<_>>(), vec![5, 3]);
        // 下调到 1+1：进行中的自选同步变小，已交卷历史仍冻结
        let lower = vec![
            ScoreItem { question_id: Some(qs[0].id), number: qs[0].number, points: 1, reason: String::new() },
            ScoreItem { question_id: Some(qs[1].id), number: qs[1].number, points: 1, reason: String::new() },
        ];
        apply_score_plan_db(&mut conn, set_id, lower).unwrap();
        assert_eq!(repo::get_attempt_detail(&conn, custom).unwrap().summary.max_score, 1);
        assert_eq!(repo::get_attempt_detail(&conn, review).unwrap().summary.max_score, 1);
        let done2 = repo::get_attempt_detail(&conn, exam).unwrap();
        assert_eq!((done2.summary.total_score, done2.summary.max_score), (8, 8));
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn save_versions_ignore_stale_writes_and_submit_is_idempotent() {
        let (db, dir) = temp_db("save");
        let (set_id, qs) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        let aid = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some("版本".into()), Some(0)).unwrap();
        save_answer_db(&conn, aid, qs[0].id, "B".into(), Some(200)).unwrap();
        save_answer_db(&conn, aid, qs[0].id, "A".into(), Some(100)).unwrap(); // 晚到的旧版本应被忽略
        let d = repo::get_attempt_detail(&conn, aid).unwrap();
        assert_eq!(d.questions[0].answer_raw, "B");
        save_answer_db(&conn, aid, qs[0].id, "A".into(), Some(300)).unwrap();
        submit_attempt_db(&mut conn, aid).unwrap();
        let finished: String = conn.query_row("SELECT finished_at FROM attempts WHERE id=?", params![aid], |r| r.get(0)).unwrap();
        assert!(save_answer_db(&conn, aid, qs[0].id, "B".into(), Some(400)).is_err(), "已交卷必须拒绝写入");
        submit_attempt_db(&mut conn, aid).unwrap(); // 重复交卷幂等
        let finished2: String = conn.query_row("SELECT finished_at FROM attempts WHERE id=?", params![aid], |r| r.get(0)).unwrap();
        assert_eq!(finished, finished2);
        let done = repo::get_attempt_detail(&conn, aid).unwrap();
        assert_eq!((done.summary.total_score, done.summary.max_score), (2, 4));
        assert_eq!(done.questions[0].answer_raw, "A");
        assert_eq!(done.questions[0].score, Some(2));
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn timer_default_and_persisted_deadline() {
        let (db, dir) = temp_db("timer");
        let (set_id, _qs) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        crate::db::put_setting(&conn, "default_timer", "30");
        let exam = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, None).unwrap();
        let d = repo::get_attempt_detail(&conn, exam).unwrap();
        assert_eq!(d.time_limit, 30);
        let deadline = d.timer_deadline_ms.expect("默认 30 分钟应生成持久化截止时刻");
        let now = chrono::Utc::now().timestamp_millis();
        assert!(deadline > now + 29 * 60_000 && deadline <= now + 30 * 60_000 + 5000);
        let custom = create_attempt_db(&mut conn, None, Some(vec![_qs[0].id]), Some("custom".into()), Some("自选".into()), None).unwrap();
        assert_eq!(repo::get_attempt_detail(&conn, custom).unwrap().time_limit, 0);
        let t = set_attempt_timer_db(&conn, exam, Some(10)).unwrap();
        assert!(t.timer_deadline_ms.unwrap() > now + 9 * 60_000);
        let d = repo::get_attempt_detail(&conn, exam).unwrap();
        assert_eq!(d.time_limit, 10);
        let t = set_attempt_timer_db(&conn, exam, Some(0)).unwrap();
        assert_eq!(t.timer_deadline_ms, None);
        assert_eq!(repo::get_attempt_detail(&conn, exam).unwrap().timer_deadline_ms, None);
        assert!(set_attempt_timer_db(&conn, exam, Some(99999)).is_err());
        submit_attempt_db(&mut conn, exam).unwrap();
        assert!(set_attempt_timer_db(&conn, exam, Some(5)).is_err(), "已交卷不能再改计时");
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn mistake_collect_is_per_attempt_idempotent_and_relearn_resets_streak() {
        let (db, dir) = temp_db("mistake");
        let (set_id, qs) = import_two(&db);
        let qid = qs[0].id;
        let mut conn = db.conn.lock().unwrap();
        let a1 = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        let a2 = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        let a3 = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        collect_mistakes_db(&mut conn, vec![qid], Some("result".into()), Some(a1)).unwrap();
        collect_mistakes_db(&mut conn, vec![qid], Some("result".into()), Some(a1)).unwrap();
        let (mid, count, streak, status): (i64, i64, i64, String) = conn.query_row("SELECT id,wrong_count,correct_streak,status FROM mistakes WHERE question_id=?", params![qid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?))).unwrap();
        assert_eq!(count, 1, "同一次练习重复收录不能累加");
        collect_mistakes_db(&mut conn, vec![qid], Some("result".into()), Some(a2)).unwrap();
        let count2: i64 = conn.query_row("SELECT wrong_count FROM mistakes WHERE id=?", params![mid], |r| r.get(0)).unwrap();
        assert_eq!(count2, 2, "不同练习再次做错要累加");
        set_mistake_status_db(&conn, mid, "mastered").unwrap();
        let (s1, c1): (String, i64) = conn.query_row("SELECT status,correct_streak FROM mistakes WHERE id=?", params![mid], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((s1.as_str(), c1), ("mastered", 2));
        collect_mistakes_db(&mut conn, vec![qid], Some("result".into()), Some(a3)).unwrap();
        let (s2, c2, n2): (String, i64, i64) = conn.query_row("SELECT status,correct_streak,wrong_count FROM mistakes WHERE id=?", params![mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((s2.as_str(), c2, n2), ("learning", 0, 3), "掌握后再错应恢复待复习并清零连对");
        set_mistake_status_db(&conn, mid, "mastered").unwrap();
        set_mistake_status_db(&conn, mid, "learning").unwrap();
        let c3: i64 = conn.query_row("SELECT correct_streak FROM mistakes WHERE id=?", params![mid], |r| r.get(0)).unwrap();
        assert_eq!(c3, 0, "手动恢复待复习不能保留连对次数");
        set_mistake_status_db(&conn, mid, "mastered").unwrap();
        collect_mistakes_db(&mut conn, vec![qid], None, None).unwrap();
        let (s4, c4, n4): (String, i64, i64) = conn.query_row("SELECT status,correct_streak,wrong_count FROM mistakes WHERE id=?", params![mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
        assert_eq!((s4.as_str(), c4, n4), ("learning", 0, 3), "重复手动收录不累加次数，但要恢复待复习");
        let _ = (streak, status);
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn manual_collect_never_counts_as_wrong_and_real_wrong_keeps_manual_flag() {
        let (db, dir) = temp_db("mistake-manual");
        let (set_id, qs) = import_two(&db);
        let qid = qs[0].id;
        let mut conn = db.conn.lock().unwrap();
        collect_mistakes_db(&mut conn, vec![qid], None, None).unwrap();
        let (mid, wrong, manual, due, status): (i64, i64, i64, String, String) = conn
            .query_row("SELECT id,wrong_count,manual_added,due_at,status FROM mistakes WHERE question_id=?", params![qid], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
            })
            .unwrap();
        assert_eq!((wrong, manual, status.as_str()), (0, 1, "learning"), "手动收录新记录不计做错次数");
        assert_eq!(due, "", "新记录不写复习排期");
        collect_mistakes_db(&mut conn, vec![qid], None, None).unwrap();
        let wrong2: i64 = conn.query_row("SELECT wrong_count FROM mistakes WHERE id=?", params![mid], |r| r.get(0)).unwrap();
        assert_eq!(wrong2, 0, "重复手动收录幂等");
        set_mistake_status_db(&conn, mid, "mastered").unwrap();
        let (st, streak, last_correct): (String, i64, Option<String>) = conn
            .query_row("SELECT status,correct_streak,last_correct_at FROM mistakes WHERE id=?", params![mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!((st.as_str(), streak), ("mastered", 2));
        assert!(last_correct.is_some(), "标已掌握要写 last_correct_at");
        collect_mistakes_db(&mut conn, vec![qid], None, None).unwrap();
        let (st2, streak2, wrong3, manual3): (String, i64, i64, i64) = conn
            .query_row("SELECT status,correct_streak,wrong_count,manual_added FROM mistakes WHERE id=?", params![mid], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .unwrap();
        assert_eq!((st2.as_str(), streak2, wrong3, manual3), ("learning", 0, 0, 1), "已掌握后手动收录恢复待学习且不累加次数");
        let a1 = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        let a2 = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        collect_mistakes_db(&mut conn, vec![qid], Some("result".into()), Some(a1)).unwrap();
        collect_mistakes_db(&mut conn, vec![qid], Some("result".into()), Some(a1)).unwrap();
        let (wrong4, manual4): (i64, i64) = conn.query_row("SELECT wrong_count,manual_added FROM mistakes WHERE id=?", params![mid], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((wrong4, manual4), (1, 1), "真实做错才累加，且保留手动收录标记");
        collect_mistakes_db(&mut conn, vec![qid], Some("result".into()), Some(a2)).unwrap();
        let (wrong5, manual5): (i64, i64) = conn.query_row("SELECT wrong_count,manual_added FROM mistakes WHERE id=?", params![mid], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
        assert_eq!((wrong5, manual5), (2, 1));
        let listed = repo::list_mistakes(&conn).unwrap();
        assert_eq!(listed.len(), 1);
        assert!(listed[0].manual_added);
        let qid2 = qs[1].id;
        let a3 = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        collect_mistakes_db(&mut conn, vec![qid2], Some("result".into()), Some(a3)).unwrap();
        let (wrong6, manual6, due6): (i64, i64, String) = conn
            .query_row("SELECT wrong_count,manual_added,due_at FROM mistakes WHERE question_id=?", params![qid2], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
            .unwrap();
        assert_eq!((wrong6, manual6, due6.as_str()), (1, 0, ""));
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn pending_count_covers_only_answered_ungraded_questions() {
        let (db, dir) = temp_db("pending");
        let text = r#"{
          "set": {"title": "待评卷"},
          "sections": [{"key": "s1", "title": "第一部分"}],
          "questions": [
            {"number": 1, "section": "s1", "qtype": "choice_single", "stem": "选 A", "options": [{"key":"A","text":"甲"},{"key":"B","text":"乙"}], "answer": {"kind":"choice","correct":["A"]}, "points": 2},
            {"number": 2, "section": "s1", "qtype": "short_answer", "stem": "简答一", "answer": {"kind":"reference","reference":"参考一"}, "points": 3},
            {"number": 3, "section": "s1", "qtype": "short_answer", "stem": "简答二", "answer": {"kind":"reference","reference":"参考二"}, "points": 3},
            {"number": 4, "section": "s1", "qtype": "fill_blank", "stem": "填空", "answer": {"kind":"text","accept":["4"]}, "points": 2}
          ]
        }"#;
        let mut conn = db.conn.lock().unwrap();
        let batch = import_confirm_text(&mut conn, text, None).unwrap();
        let set_id: i64 = conn.query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch], |r| r.get(0)).unwrap();
        let qs = repo::get_set_detail(&conn, Some(set_id)).unwrap().questions;
        let aid = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        save_answer_db(&conn, aid, qs[0].id, "A".into(), None).unwrap();
        save_answer_db(&conn, aid, qs[1].id, "我的简答".into(), None).unwrap();
        save_answer_db(&conn, aid, qs[3].id, "5".into(), None).unwrap();
        submit_attempt_db(&mut conn, aid).unwrap();
        let summary = repo::attempt_summary(&conn, aid).unwrap();
        assert_eq!(summary.answered_count, 3);
        assert_eq!(summary.pending_count, 1, "只统计已作答且未判分的题，未作答空答案不算待评");
        let (records, _) = repo::list_records(&conn, None, None, None, None, None).unwrap();
        assert_eq!(records[0].pending_count, 1);
        self_grade_db(&mut conn, aid, qs[1].id, 2).unwrap();
        let after = repo::attempt_summary(&conn, aid).unwrap();
        assert_eq!(after.pending_count, 0, "自评后不再待评");
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn summaries_expose_timer_zeros_and_status_filters() {
        let (db, dir) = temp_db("summary_extra_fields");
        let text = r#"{ "set": {"title": "摘要卷"}, "sections": [{"key":"s1","title":"一"}], "questions": [
            {"number":1,"section":"s1","qtype":"choice_single","stem":"选","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}],"answer":{"kind":"choice","correct":["A"]}},
            {"number":2,"section":"s1","qtype":"fill_blank","stem":"填","answer":{"kind":"text","accept":["1"]}},
            {"number":3,"section":"s1","qtype":"short_answer","stem":"答","answer":{"kind":"reference","reference":"参考"}}
        ]}"#;
        let mut conn = db.conn.lock().unwrap();
        let batch = import_confirm_text(&mut conn, text, None).unwrap();
        let set_id: i64 = conn.query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch], |r| r.get(0)).unwrap();
        let qs = repo::get_set_detail(&conn, Some(set_id)).unwrap().questions;
        let aid = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(10)).unwrap();
        let created = repo::attempt_summary(&conn, aid).unwrap();
        assert_eq!(created.time_limit, 10);
        assert!(created.timer_deadline_ms.is_some(), "摘要应与详情共用同一个持久截止值");
        assert_eq!(created.zero_count, 0);
        save_answer_db(&conn, aid, qs[0].id, "A".into(), None).unwrap();
        save_answer_db(&conn, aid, qs[1].id, "9".into(), None).unwrap();
        save_answer_db(&conn, aid, qs[2].id, "我的简答".into(), None).unwrap();
        submit_attempt_db(&mut conn, aid).unwrap();
        let pending = repo::attempt_summary(&conn, aid).unwrap();
        assert_eq!(pending.pending_count, 1);
        assert_eq!(pending.zero_count, 1);
        assert_eq!(pending.total_score, 1);
        assert_eq!(repo::list_records(&conn, None, None, Some("pending".into()), Some(50), Some(0)).unwrap().0.len(), 1);
        assert_eq!(repo::list_records(&conn, None, None, Some("done".into()), Some(50), Some(0)).unwrap().0.len(), 0);
        assert_eq!(repo::list_record_ids(&conn, None, None, Some("pending".into())).unwrap(), vec![aid]);
        self_grade_db(&mut conn, aid, qs[2].id, 1).unwrap();
        let done = repo::attempt_summary(&conn, aid).unwrap();
        assert_eq!(done.pending_count, 0);
        assert_eq!(done.zero_count, 1);
        assert_eq!(done.total_score, 2);
        assert_eq!(repo::list_records(&conn, None, None, Some("pending".into()), Some(50), Some(0)).unwrap().0.len(), 0);
        assert_eq!(repo::list_records(&conn, None, None, Some("done".into()), Some(50), Some(0)).unwrap().0.len(), 1);
        let in_progress = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        assert_eq!(repo::list_record_ids(&conn, None, None, Some("in_progress".into())).unwrap(), vec![in_progress]);
        repo::add_mistake(&conn, qs[1].id, "result", Some(aid)).unwrap();
        repo::add_mistake(&conn, qs[1].id, "result", Some(aid)).unwrap();
        assert_eq!(repo::get_attempt_detail(&conn, aid).unwrap().registered_mistake_ids, vec![qs[1].id], "同一次练习重复登记不重复出现");
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn qtypes_filter_and_list_qtypes_cover_only_active_questions() {
        let (db, dir) = temp_db("qtypes");
        let text = r#"{
          "set": {"title": "题型卷"},
          "sections": [{"key": "s1", "title": "第一部分"}],
          "questions": [
            {"number": 1, "section": "s1", "qtype": "choice_single", "stem": "选", "options": [{"key":"A","text":"甲"},{"key":"B","text":"乙"}], "answer": {"kind":"choice","correct":["A"]}},
            {"number": 2, "section": "s1", "qtype": "fill_blank", "stem": "填一", "answer": {"kind":"text","accept":["1"]}},
            {"number": 3, "section": "s1", "qtype": "fill_blank", "stem": "填二", "answer": {"kind":"text","accept":["2"]}},
            {"number": 4, "section": "s1", "qtype": "short_answer", "stem": "简答", "answer": {"kind":"reference","reference":"参考"}}
          ]
        }"#;
        let mut conn = db.conn.lock().unwrap();
        let batch = import_confirm_text(&mut conn, text, None).unwrap();
        let set_id: i64 = conn.query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch], |r| r.get(0)).unwrap();
        let qs = repo::get_set_detail(&conn, Some(set_id)).unwrap().questions;
        let stats = repo::list_qtypes(&conn).unwrap();
        let pairs: Vec<(&str, i64)> = stats.iter().map(|s| (s.qtype.as_str(), s.count)).collect();
        assert_eq!(pairs, vec![("fill_blank", 2), ("choice_single", 1), ("short_answer", 1)], "按数量降序，同数量按 qtype 升序");
        let multi = repo::list_bank(&conn, &BankFilters { qtypes: Some(vec!["choice_single".into(), "short_answer".into()]), limit: Some(10), archived: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(multi.total, 2);
        assert!(multi.questions.iter().all(|q| q.qtype == "choice_single" || q.qtype == "short_answer"));
        assert_eq!(multi.matched_set_ids, vec![set_id]);
        let ids = repo::list_bank_ids(&conn, &BankFilters { qtypes: Some(vec!["fill_blank".into()]), archived: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(ids.len(), 2);
        let single = repo::list_bank(&conn, &BankFilters { qtype: Some("fill_blank".into()), qtypes: Some(vec!["fill_blank".into()]), archived: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(single.total, 2, "单值 qtype 保留");
        let conflict = repo::list_bank(&conn, &BankFilters { qtype: Some("choice_single".into()), qtypes: Some(vec!["fill_blank".into()]), archived: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(conflict.total, 0, "qtype 与 qtypes 同时存在时共同约束");
        let empty = repo::list_bank(&conn, &BankFilters { qtypes: Some(vec![]), archived: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(empty.total, 4, "空 qtypes 不筛选");
        conn.execute("UPDATE questions SET archived=1 WHERE id=?", params![qs[3].id]).unwrap();
        let stats2 = repo::list_qtypes(&conn).unwrap();
        let pairs2: Vec<(&str, i64)> = stats2.iter().map(|s| (s.qtype.as_str(), s.count)).collect();
        assert_eq!(pairs2, vec![("fill_blank", 2), ("choice_single", 1)], "已归档题不进入题型统计");
        let archived_only = repo::list_bank(&conn, &BankFilters { qtypes: Some(vec!["short_answer".into()]), archived: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(archived_only.total, 0);
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn import_batch_lookup_returns_batch_and_rejects_missing() {
        let (db, dir) = temp_db("batch");
        let mut conn = db.conn.lock().unwrap();
        let batch = import_confirm_text(&mut conn, r#"{"set":{"title":"批次卷"},"questions":[{"number":1,"qtype":"short_answer","stem":"问","answer":{"reference":"答"}}]}"#, None).unwrap();
        let got = repo::get_import_batch(&conn, batch).unwrap();
        assert_eq!(got.batch_id, batch);
        assert_eq!(got.title, "批次卷");
        let set_title: String = conn.query_row("SELECT title FROM sets WHERE id=?", params![got.set_id], |r| r.get(0)).unwrap();
        assert_eq!(set_title, "批次卷");
        assert!(repo::get_import_batch(&conn, batch + 999).is_err(), "找不到批次要报错");
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn mistakes_manual_added_migration_runs_once_and_leaves_other_rows() {
        let dir = std::env::temp_dir().join(format!("tokeru-mistake-migrate-{}", uuid::Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        {
            let legacy = rusqlite::Connection::open(dir.join("tokero.db")).unwrap();
            legacy.execute_batch(
                "CREATE TABLE mistakes (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    question_id INTEGER NOT NULL UNIQUE,
                    origin TEXT NOT NULL DEFAULT 'wrong',
                    wrong_count INTEGER NOT NULL DEFAULT 1,
                    correct_streak INTEGER NOT NULL DEFAULT 0,
                    last_wrong_at TEXT,
                    last_correct_at TEXT,
                    status TEXT NOT NULL DEFAULT 'learning',
                    due_at TEXT NOT NULL,
                    note TEXT NOT NULL DEFAULT ''
                );
                INSERT INTO mistakes(question_id,origin,wrong_count,status,due_at) VALUES(1,'manual',1,'learning','2026-01-01'),(2,'wrong',3,'learning','2026-01-02');",
            ).unwrap();
        }
        let db = Db::open(&dir).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            let manual: (i64, i64, String) = conn.query_row("SELECT wrong_count,manual_added,due_at FROM mistakes WHERE question_id=1", [], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?))).unwrap();
            assert_eq!((manual.0, manual.1, manual.2.as_str()), (0, 1, "2026-01-01"), "旧手动收录行只改次数与标记");
            let wrong: (i64, i64) = conn.query_row("SELECT wrong_count,manual_added FROM mistakes WHERE question_id=2", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
            assert_eq!(wrong, (3, 0), "真实做错行保持不变");
            conn.execute("UPDATE mistakes SET origin='manual', wrong_count=5 WHERE question_id=2", []).unwrap();
        }
        drop(db);
        let reopened = Db::open(&dir).unwrap();
        {
            let conn = reopened.conn.lock().unwrap();
            let row: (i64, i64) = conn.query_row("SELECT wrong_count,manual_added FROM mistakes WHERE question_id=2", [], |r| Ok((r.get(0)?, r.get(1)?))).unwrap();
            assert_eq!(row, (5, 0), "迁移只执行一次，不覆盖后续数据");
        }
        drop(reopened);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn fresh_db_seeds_only_subject_and_difficulty_groups() {
        let (db, dir) = temp_db("seed-groups");
        {
            let conn = db.conn.lock().unwrap();
            let names: Vec<String> = {
                let mut stmt = conn.prepare("SELECT name FROM tag_groups ORDER BY position,id").unwrap();
                let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
                rows.collect::<Result<Vec<_>, _>>().unwrap()
            };
            assert_eq!(names, vec!["学科".to_string(), "难度".to_string()]);
            let other_assignments: i64 = conn
                .query_row("SELECT COUNT(*) FROM tag_assignments WHERE group_id NOT IN (SELECT id FROM tag_groups WHERE name IN ('学科','难度'))", [], |r| r.get(0))
                .unwrap();
            assert_eq!(other_assignments, 0);
        }
        cleanup(db, dir);
    }

    #[test]
    fn existing_old_tag_groups_are_left_untouched() {
        let dir = std::env::temp_dir().join(format!("tokeru-old-groups-{}", uuid::Uuid::new_v4().simple()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).unwrap();
        {
            let legacy = rusqlite::Connection::open(dir.join("tokero.db")).unwrap();
            legacy.execute_batch(
                "CREATE TABLE tag_groups (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, color TEXT NOT NULL DEFAULT 'violet', position INTEGER NOT NULL DEFAULT 0, created_at TEXT NOT NULL);
                 CREATE TABLE tag_assignments (tag TEXT PRIMARY KEY, group_id INTEGER REFERENCES tag_groups(id) ON DELETE SET NULL);
                 CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
                 INSERT INTO tag_groups(id,name,color,position,created_at) VALUES(1,'学科','violet',0,'2026-01-01'),(2,'题型','teal',1,'2026-01-01'),(3,'难度','amber',2,'2026-01-01');
                 INSERT INTO tag_assignments(tag,group_id) VALUES('单项选择',2);
                 INSERT INTO settings(key,value) VALUES('tag_groups_seeded','1');",
            ).unwrap();
        }
        let db = Db::open(&dir).unwrap();
        {
            let conn = db.conn.lock().unwrap();
            let names: Vec<String> = {
                let mut stmt = conn.prepare("SELECT name FROM tag_groups ORDER BY position,id").unwrap();
                let rows = stmt.query_map([], |r| r.get::<_, String>(0)).unwrap();
                rows.collect::<Result<Vec<_>, _>>().unwrap()
            };
            assert_eq!(names, vec!["学科".to_string(), "题型".to_string(), "难度".to_string()]);
            let assigned: Option<i64> = conn.query_row("SELECT group_id FROM tag_assignments WHERE tag='单项选择'", [], |r| r.get(0)).optional().unwrap();
            assert_eq!(assigned, Some(2));
        }
        drop(db);
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn import_validates_keys_numbers_answers_audio_and_writes_like_preview() {
        // 重复 key 必须直接拒绝，预览与确认都不能各取一份
        let dup_material = r#"{"materials":[{"key":"m","content":"First passage"},{"key":"m","content":"Second passage"}],"questions":[{"number":1,"qtype":"short_answer","stem":"x","material":"m","answer":{"reference":"r"}}]}"#;
        assert!(parse_import(dup_material, None).unwrap_err().contains("材料 key"));
        let dup_section = r#"{"sections":[{"key":"s","title":"一"},{"key":"s","title":"二"}],"questions":[{"number":1,"section":"s","qtype":"short_answer","stem":"x","answer":{"reference":"r"}}]}"#;
        assert!(parse_import(dup_section, None).unwrap_err().contains("分区 key"));

        // 乱序分区：先排序再分配归属，预览与写库逐题一致
        let shuffled = r#"{
          "set":{"title":"乱序卷"},
          "materials":[{"key":"m1","title":"甲","content":"首选材料"},{"key":"m2","title":"乙","content":"次选材料"}],
          "sections":[{"key":"late","title":"后区","position":20,"material":"m2","audio_file":"late.wav"},{"key":"early","title":"前区","position":10,"material":"m1","audio_file":"early.wav"}],
          "questions":[
            {"number":1,"section":"late","qtype":"short_answer","stem":"后区题","answer":{"reference":"参考一"}},
            {"number":1,"section":"early","qtype":"fill_blank","stem":"前区题","answer":{"accept":["4"]},"points":0},
            {"number":2,"section":"early","qtype":"matching","stem":"连三空","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"},{"key":"C","text":"丙"}],"answer":{"kind":"choice","correct":["A","A","B"]},"points":3}
          ]
        }"#;
        let parsed = parse_import(shuffled, None).unwrap();
        assert_eq!(parsed.sections.iter().map(|s| s.key.as_str()).collect::<Vec<_>>(), vec!["early", "late"]);
        assert_eq!(parsed.sections.iter().map(|s| s.audio_file.as_deref()).collect::<Vec<_>>(), vec![Some("early.wav"), Some("late.wav")]);
        assert_eq!(parsed.questions.iter().map(|q| q.number).collect::<Vec<_>>(), vec![1, 2, 3], "重复题号应顺延");
        assert_eq!(parsed.questions[0].label, "1");
        assert_eq!(parsed.questions[1].label, "1", "原显示题号保留");
        assert!(parsed.warnings.iter().any(|w| w.contains("顺延")));
        assert_eq!(parsed.questions[1].points, 1, "0 分题改为 1 分并警告");
        assert!(parsed.warnings.iter().any(|w| w.contains("分值必须大于 0")));
        assert_eq!(parsed.questions[2].answer["correct"], json!(["A", "A", "B"]), "匹配题重复选项必须保留");
        // 预览的分区/材料 ID 与题目归属
        let preview = preview_from_parsed(&parsed);
        assert_eq!(preview.sections.iter().map(|s| s.id).collect::<Vec<_>>(), vec![2000, 2001]);
        assert_eq!(preview.sections[0].audio_file.as_deref(), Some("early.wav"));
        assert_eq!(preview.questions[0].section_id, 2001);
        assert_eq!(preview.questions[0].material_id, Some(1001));
        assert_eq!(preview.questions[1].section_id, 2000);
        assert_eq!(preview.questions[1].material_id, Some(1000));

        let (db, dir) = temp_db("import");
        let (set_id, db_questions) = {
            let mut conn = db.conn.lock().unwrap();
            let batch = import_confirm_text(&mut conn, shuffled, None).unwrap();
            let set_id: i64 = conn.query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch], |r| r.get(0)).unwrap();
            let detail = repo::get_set_detail(&conn, Some(set_id)).unwrap();
            (set_id, detail)
        };
        let (set_id2, detail) = (set_id, db_questions.clone());
        let _ = set_id2;
        assert_eq!(detail.questions.iter().map(|q| q.number).collect::<Vec<_>>(), vec![1, 2, 3]);
        for (pv, dbq) in preview.questions.iter().zip(detail.questions.iter()) {
            let pv_sec_key = preview.sections.iter().find(|s| s.id == pv.section_id).map(|s| s.key.clone());
            let db_sec_key = detail.sections.iter().find(|s| s.id == dbq.section_id).map(|s| s.key.clone());
            assert_eq!(pv_sec_key, db_sec_key, "预览与写库分区归属必须一致");
            let pv_mat_key = preview.materials.iter().find(|m| Some(m.id) == pv.material_id).map(|m| m.key.clone());
            let db_mat_key = detail.materials.iter().find(|m| Some(m.id) == dbq.material_id).map(|m| m.key.clone());
            assert_eq!(pv_mat_key, db_mat_key, "预览与写库材料归属必须一致");
        }
        let mut db_sections = detail.sections.clone();
        db_sections.sort_by_key(|s| s.position);
        assert_eq!(db_sections.iter().map(|s| s.audio_file.as_deref()).collect::<Vec<_>>(), vec![Some("early.wav"), Some("late.wav")]);

        // 按题目 ID 改分：两道旧库里同号题可以独立分配
        let ids: Vec<i64> = detail.questions.iter().map(|q| q.id).collect();
        let mut conn = db.conn.lock().unwrap();
        // 模拟旧库遗留重号：两道不同题都叫 number=1；按 ID 仍要能独立分配，而旧式按 number 必须拒绝。
        conn.execute("UPDATE questions SET number=1 WHERE id IN (?,?)", params![ids[0], ids[1]]).unwrap();
        let plan = vec![
            ScoreItem { question_id: Some(ids[0]), number: 1, points: 6, reason: String::new() },
            ScoreItem { question_id: Some(ids[1]), number: 1, points: 2, reason: String::new() },
            ScoreItem { question_id: Some(ids[2]), number: 3, points: 2, reason: String::new() },
        ];
        apply_score_plan_db(&mut conn, set_id, plan).unwrap();
        let p1: i64 = conn.query_row("SELECT points FROM questions WHERE id=?", params![ids[0]], |r| r.get(0)).unwrap();
        let p2: i64 = conn.query_row("SELECT points FROM questions WHERE id=?", params![ids[1]], |r| r.get(0)).unwrap();
        assert_eq!((p1, p2), (6, 2), "同号题必须按 ID 独立改分");
        // 未带 ID 的旧式调用在重号时必须拒绝，不能一次改多题
        let legacy_plan = vec![ScoreItem { question_id: None, number: 1, points: 9, reason: String::new() }];
        assert!(apply_score_plan_db(&mut conn, set_id, legacy_plan).is_err());
        drop(conn);

        // 缺答案/空答案/未知选项/缺参考答案都要警告，并标成待评而不是判错
        let invalid = r#"{"questions":[
          {"number":1,"qtype":"choice_single","stem":"缺答案","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}]},
          {"number":2,"qtype":"choice_multi","stem":"空答案","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}],"answer":{"kind":"choice","correct":[]}},
          {"number":3,"qtype":"choice_single","stem":"未知选项","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}],"answer":{"kind":"choice","correct":["Z"]}},
          {"number":4,"qtype":"short_answer","stem":"缺参考"}
        ]}"#;
        let bad = parse_import(invalid, None).unwrap();
        assert_eq!(bad.warnings.iter().filter(|w| w.contains("待评")).count(), 4, "四道无效答案都要给出待评警告: {:?}", bad.warnings);
        cleanup(db, dir);
    }

    #[test]
    fn section_audio_falls_back_to_whole_paper() {
        let whole = r#"{"set":{"title":"整卷音频","audio_file":"whole.mp3"},"sections":[{"key":"s1","title":"一"}],"questions":[{"number":1,"section":"s1","qtype":"short_answer","stem":"x","answer":{"reference":"r"}}]}"#;
        let p = parse_import(whole, None).unwrap();
        let preview = preview_from_parsed(&p);
        assert_eq!(preview.sections[0].audio_file.as_deref(), Some("whole.mp3"));
        let (db, dir) = temp_db("audio");
        {
            let mut conn = db.conn.lock().unwrap();
            let batch = import_confirm_text(&mut conn, whole, None).unwrap();
            let set_id: i64 = conn.query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch], |r| r.get(0)).unwrap();
            let detail = repo::get_set_detail(&conn, Some(set_id)).unwrap();
            assert_eq!(detail.sections[0].audio_file.as_deref(), Some("whole.mp3"));
        }
        cleanup(db, dir);
    }

    #[test]
    fn backup_package_is_unique_with_media_and_restores_local_runtime_settings() {
        let (db, dir) = temp_db("backup");
        let text = r#"{"set":{"title":"带音频卷","audio_file":"a.wav"},"sections":[{"key":"s1","title":"听力","audio_file":"b.wav"}],"questions":[{"number":1,"section":"s1","qtype":"short_answer","stem":"听写","answer":{"reference":"参考"}}]}"#;
        fs::write(dir.join("media").join("a.wav"), b"AAAA").unwrap();
        fs::write(dir.join("media").join("b.wav"), b"BBBB").unwrap();
        let cdir = temp_db("backup2").1;
        {
            let mut conn = db.conn.lock().unwrap();
            let _ = import_confirm_text(&mut conn, text, None).unwrap();
            crate::db::put_setting(&conn, "api_key", "sk-secret");
            let set_id: i64 = conn.query_row("SELECT id FROM sets LIMIT 1", [], |r| r.get(0)).unwrap();
            let aid = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
            save_answer_db(&conn, aid, 1, "我的听写".into(), Some(1)).unwrap();
            submit_attempt_db(&mut conn, aid).unwrap();
            let n1 = backup_now_db(&dir, &conn).unwrap();
            let n2 = backup_now_db(&dir, &conn).unwrap();
            assert_ne!(n1, n2, "同秒连续备份必须生成不同目标");
            let listed = list_backups_db(&dir).unwrap();
            assert!(listed.contains(&n1) && listed.contains(&n2));
            let pkg = dir.join("backups").join(&n1);
            assert!(pkg.join("manifest.json").is_file());
            assert!(pkg.join("tokero.db").is_file());
            assert_eq!(fs::read(pkg.join("media").join("a.wav")).unwrap(), b"AAAA");
            assert_eq!(fs::read(pkg.join("media").join("b.wav")).unwrap(), b"BBBB");
            let manifest: Value = serde_json::from_str(&fs::read_to_string(pkg.join("manifest.json")).unwrap()).unwrap();
            assert_eq!(manifest["media"], json!(["a.wav", "b.wav"]));
            // 备份副本不能留密钥
            let bak = Connection::open(pkg.join("tokero.db")).unwrap();
            let leaked: i64 = bak.query_row("SELECT COUNT(*) FROM settings WHERE key='api_key'", [], |r| r.get(0)).unwrap();
            assert_eq!(leaked, 0);
            drop(bak);
            drop(conn);
        }
        // 把迁移包复制到全新的数据目录（空目录）再恢复
        let (db2, dir2) = temp_db("restore");
        let src_pkg = dir.join("backups").join(list_backups_db(&dir).unwrap().first().unwrap());
        let name = src_pkg.file_name().unwrap().to_string_lossy().to_string();
        let dst_pkg = dir2.join("backups").join(&name);
        fs::create_dir_all(&dst_pkg).unwrap();
        fs::copy(src_pkg.join("tokero.db"), dst_pkg.join("tokero.db")).unwrap();
        fs::copy(src_pkg.join("manifest.json"), dst_pkg.join("manifest.json")).unwrap();
        fs::create_dir_all(dst_pkg.join("media")).unwrap();
        for f in ["a.wav", "b.wav"] {
            fs::copy(src_pkg.join("media").join(f), dst_pkg.join("media").join(f)).unwrap();
        }
        {
            let conn2 = db2.conn.lock().unwrap();
            // 当前启用的本机 MCP 配置与密钥在恢复后必须整组保留，不能被备份里的关闭状态覆盖
            crate::db::put_setting(&conn2, "mcp_enabled", "1");
            crate::db::put_setting(&conn2, "mcp_port", "12345");
            crate::db::put_setting(&conn2, "mcp_readonly", "0");
            crate::db::put_setting(&conn2, "mcp_token", "tk_local");
            crate::db::put_setting(&conn2, "api_key", "sk-local");
            let result = restore_backup_db(&dir2, &conn2, &name).unwrap();
            assert_eq!(result.restored_media, 2);
            assert!(result.missing_media.is_empty());
            assert_eq!(dir2.join("media").join("a.wav").exists(), true);
            assert_eq!(fs::read(dir2.join("media").join("b.wav")).unwrap(), b"BBBB");
            assert_eq!(crate::db::get_setting(&conn2, "mcp_enabled").as_deref(), Some("1"));
            assert_eq!(crate::db::get_setting(&conn2, "mcp_port").as_deref(), Some("12345"));
            assert_eq!(crate::db::get_setting(&conn2, "mcp_readonly").as_deref(), Some("0"));
            assert_eq!(crate::db::get_setting(&conn2, "mcp_token").as_deref(), Some("tk_local"));
            assert_eq!(crate::db::get_setting(&conn2, "api_key").as_deref(), Some("sk-local"));
            let sets: i64 = conn2.query_row("SELECT COUNT(*) FROM sets", [], |r| r.get(0)).unwrap();
            assert_eq!(sets, 1);
            let detail = repo::get_attempt_detail(&conn2, 1).unwrap();
            assert_eq!(detail.summary.total_score, 0);
            assert_eq!(detail.questions[0].answer_raw, "我的听写");
            let sec_audio: Option<String> = conn2.query_row("SELECT audio_file FROM sections LIMIT 1", [], |r| r.get(0)).unwrap();
            assert_eq!(sec_audio.as_deref(), Some("b.wav"));
        }
        cleanup(db2, dir2);
        let _ = cdir;
        cleanup(db, dir);
    }

    #[test]
    fn legacy_incomplete_attempts_are_reconciled() {
        let (db, dir) = temp_db("legacy");
        let (set_id, qs) = import_two(&db);
        let conn = db.conn.lock().unwrap();
        // 模拟旧版本的残缺记录：没有快照、题单里含有已经删掉的题、总分开销不对
        conn.execute(
            "INSERT INTO attempts(id,set_id,title,mode,status,started_at,finished_at,time_limit,total_score,max_score,question_ids_json,paper_answers_json) VALUES(900,?,'旧记录','custom','submitted','2026-01-01 10:00:00','2026-01-01 10:10:00',0,99,99,?,'{}')",
            params![set_id, json!([qs[0].id, qs[1].id, 999999]).to_string()],
        ).unwrap();
        conn.execute("INSERT INTO answers(attempt_id,question_id,raw,is_correct,score,max_score,graded_by,updated_at) VALUES(900,?,'A',1,2,2,'auto','2026-01-01 10:05:00')", params![qs[0].id]).unwrap();
        conn.execute("INSERT INTO answers(attempt_id,question_id,raw,is_correct,score,max_score,graded_by,updated_at) VALUES(900,?,'4',1,2,2,'auto','2026-01-01 10:05:00')", params![qs[1].id]).unwrap();
        // 模拟旧版删卷级联删题：没有外键保护的历史答会留下，题不存在了
        conn.execute("DELETE FROM questions WHERE id=?", params![qs[1].id]).unwrap();
        conn.execute("INSERT INTO attempts(id,set_id,title,mode,status,started_at,total_score,max_score,question_ids_json,paper_answers_json) VALUES(901,NULL,'全残记录','custom','submitted','2026-01-01 10:00:00',5,5,'[888888]','{}')", []).unwrap();
        db::reconcile_attempts(&conn).unwrap();
        let detail = repo::get_attempt_detail(&conn, 900).unwrap();
        assert_eq!(detail.questions.len(), 1, "不存在的题从旧记录里裁掉");
        assert_eq!(detail.summary.question_count, 1);
        assert_eq!(detail.summary.max_score, 2, "满分按保留的题重新计算");
        assert_eq!(detail.summary.total_score, 2, "总分等于保留作答得分之和");
        let gone: i64 = conn.query_row("SELECT COUNT(*) FROM attempts WHERE id=901", [], |r| r.get(0)).unwrap();
        assert_eq!(gone, 0, "没有任何可展示题目的残缺记录应清理");
        let orphan_answer: i64 = conn.query_row("SELECT COUNT(*) FROM answers WHERE attempt_id=900 AND question_id=?", params![qs[1].id], |r| r.get(0)).unwrap();
        assert_eq!(orphan_answer, 0);
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn bank_and_record_pagination_report_true_totals_beyond_old_limits() {
        let (db, dir) = temp_db("page");
        let (_set, _qs) = import_two(&db);
        let conn = db.conn.lock().unwrap();
        for i in 0..305 {
            let stamp = if i < 300 { "2026-12-15 10:00:00" } else { "2026-01-01 10:00:00" };
            conn.execute(
                "INSERT INTO attempts(set_id,title,mode,status,started_at,finished_at,total_score,max_score,question_ids_json,paper_answers_json) VALUES(NULL,?,'exam','submitted',?,?,0,0,'[]','{}')",
                params![format!("旧记录{i}"), stamp, stamp],
            ).unwrap();
        }
        let (page, total) = repo::list_records(&conn, None, None, None, Some(50), Some(0)).unwrap();
        assert_eq!(total, 305, "记录总数应返回真实总数而不是固定上限");
        assert_eq!(page.len(), 50);
        let (tail, total2) = repo::list_records(&conn, None, None, None, Some(50), Some(300)).unwrap();
        assert_eq!(total2, 305);
        assert_eq!(tail.len(), 5, "第二页之后仍能翻到最早的数据");
        let (old, old_total) = repo::list_records(&conn, Some("2026-01-01".into()), Some("2026-01-02".into()), None, Some(50), Some(0)).unwrap();
        assert_eq!((old.len() as i64, old_total), (5, 5), "日期区间应下推到后端并在筛选结果上计数");
        assert_eq!(repo::list_record_ids(&conn, Some("2026-01-01".into()), Some("2026-01-02".into()), None).unwrap().len(), 5);
        let first = repo::list_bank(&conn, &BankFilters { limit: Some(1), offset: Some(1), sort: Some("number_asc".into()), archived: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(first.total, 2);
        assert_eq!(first.questions.len(), 1);
        assert_eq!(first.questions[0].number, 2);
        conn.execute("UPDATE questions SET tags_json='[\"数学\"]' WHERE number=1", []).unwrap();
        let by_tag = repo::list_bank(&conn, &BankFilters { tags: Some(vec!["数学".into()]), limit: Some(10), archived: Some("active".into()), ..Default::default() }).unwrap();
        assert_eq!(by_tag.total, 1, "标签筛选必须在分页计数前执行");
        assert_eq!(by_tag.matched_set_ids.len(), 1);
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn failed_restore_after_first_media_write_rolls_back_database_and_files() {
        let (src_db, src_dir) = temp_db("restore-atomic-src");
        let backup_text = r#"{"set":{"title":"备份卷","audio_file":"a.wav"},"sections":[{"key":"s1","title":"听力","audio_file":"b.wav"}],"questions":[{"number":1,"section":"s1","qtype":"short_answer","stem":"背诵","answer":{"reference":"参考"}}]}"#;
        fs::write(src_dir.join("media").join("a.wav"), b"PACKAGE-A").unwrap();
        fs::write(src_dir.join("media").join("b.wav"), b"PACKAGE-B").unwrap();
        let (name, src_pkg) = {
            let mut conn = src_db.conn.lock().unwrap();
            import_confirm_text(&mut conn, backup_text, None).unwrap();
            let name = backup_now_db(&src_dir, &conn).unwrap();
            let pkg = src_dir.join("backups").join(&name);
            (name, pkg)
        };
        let (dst_db, dst_dir) = temp_db("restore-atomic-dst");
        let dst_pkg = dst_dir.join("backups").join(&name);
        let mut copied = 0;
        copy_media_tree(&src_pkg, &dst_pkg, &mut copied).unwrap();
        let local_text = r#"{"set":{"title":"本机新卷"},"sections":[{"key":"t1","title":"本机分区"}],"questions":[{"number":1,"section":"t1","qtype":"fill_blank","stem":"本机题","answer":{"kind":"text","accept":["1"]}}]}"#;
        let (mut conn, name) = {
            let mut conn = dst_db.conn.lock().unwrap();
            import_confirm_text(&mut conn, local_text, None).unwrap();
            put_setting(&conn, "api_key", "sk-local");
            (conn, name)
        };
        fs::write(dst_dir.join("media").join("a.wav"), b"LOCAL-A").unwrap();
        fs::write(dst_dir.join("media").join("b.wav"), b"LOCAL-B").unwrap();
        fs::write(dst_dir.join("media").join("untouched.wav"), b"KEEP").unwrap();
        let mut calls = Vec::new();
        let err = restore_backup_db_with(&dst_dir, &conn, &name, &mut |idx, _target| {
            calls.push(idx);
            if idx == 1 {
                assert_eq!(fs::read(dst_dir.join("media").join("a.wav")).unwrap(), b"PACKAGE-A", "第一个音频应已真实替换后才模拟第二个失败");
                return Err("模拟第二个音频写入失败".into());
            }
            Ok(())
        }).unwrap_err();
        assert!(err.contains("模拟第二个音频写入失败"), "应返回真实失败原因：{err}");
        assert_eq!(calls, vec![0, 1], "失败应发生在第二个音频写入时");
        let titles: Vec<String> = {
            let mut stmt = conn.prepare("SELECT title FROM sets").unwrap();
            let rows = stmt.query_map([], |r| r.get(0)).unwrap();
            rows.map(|r| r.unwrap()).collect()
        };
        assert_eq!(titles, vec!["本机新卷"], "恢复失败后题库必须保持恢复前状态");
        let questions: i64 = conn.query_row("SELECT COUNT(*) FROM questions WHERE stem='本机题'", [], |r| r.get(0)).unwrap();
        assert_eq!(questions, 1);
        assert_eq!(db::get_setting(&conn, "api_key").as_deref(), Some("sk-local"));
        assert_eq!(fs::read(dst_dir.join("media").join("a.wav")).unwrap(), b"LOCAL-A", "第一个已替换的音频必须还原");
        assert_eq!(fs::read(dst_dir.join("media").join("b.wav")).unwrap(), b"LOCAL-B", "第二个原音频必须保留");
        assert_eq!(fs::read(dst_dir.join("media").join("untouched.wav")).unwrap(), b"KEEP", "不在迁移包里的本机音频不能被碰");
        assert!(restore_leftovers(&dst_dir).is_empty(), "回滚后不能遗留暂存/备份文件");
        // 故障排除后正常恢复仍可成功，且包内音频生效。
        let result = restore_backup_db(&dst_dir, &conn, &name).unwrap();
        assert_eq!(result.restored_media, 2);
        assert!(result.missing_media.is_empty());
        let title: String = conn.query_row("SELECT title FROM sets", [], |r| r.get(0)).unwrap();
        assert_eq!(title, "备份卷");
        assert_eq!(fs::read(dst_dir.join("media").join("a.wav")).unwrap(), b"PACKAGE-A");
        assert_eq!(fs::read(dst_dir.join("media").join("b.wav")).unwrap(), b"PACKAGE-B");
        assert!(restore_leftovers(&dst_dir).is_empty(), "成功恢复后也要清理暂存文件");
        drop(conn);
        cleanup(dst_db, dst_dir);
        cleanup(src_db, src_dir);
    }

    #[test]
    fn restore_preflight_rejects_blocked_second_audio_target_without_touching_state() {
        let (src_db, src_dir) = temp_db("restore-blocked-src");
        let backup_text = r#"{"set":{"title":"另一个备份","audio_file":"a.wav"},"sections":[{"key":"s1","title":"听力","audio_file":"b.wav"}],"questions":[{"number":1,"section":"s1","qtype":"short_answer","stem":"听写","answer":{"reference":"参考"}}]}"#;
        fs::write(src_dir.join("media").join("a.wav"), b"PACKAGE-A").unwrap();
        fs::write(src_dir.join("media").join("b.wav"), b"PACKAGE-B").unwrap();
        let name = {
            let mut src_conn = src_db.conn.lock().unwrap();
            import_confirm_text(&mut src_conn, backup_text, None).unwrap();
            backup_now_db(&src_dir, &src_conn).unwrap()
        };
        let (dst_db, dst_dir) = temp_db("restore-blocked-dst");
        let src_pkg = src_dir.join("backups").join(&name);
        let mut copied = 0;
        copy_media_tree(&src_pkg, &dst_dir.join("backups").join(&name), &mut copied).unwrap();
        let local_text = r#"{"set":{"title":"当前最新卷"},"sections":[{"key":"t1","title":"本机分区"}],"questions":[{"number":1,"section":"t1","qtype":"fill_blank","stem":"最新题","answer":{"kind":"text","accept":["1"]}}]}"#;
        let mut conn = dst_db.conn.lock().unwrap();
        import_confirm_text(&mut conn, local_text, None).unwrap();
        fs::write(dst_dir.join("media").join("a.wav"), b"LOCAL-A").unwrap();
        fs::create_dir_all(dst_dir.join("media").join("b.wav")).unwrap();
        fs::write(dst_dir.join("media").join("b.wav").join("occupied.txt"), b"BLOCK").unwrap();
        let err = restore_backup_db(&dst_dir, &conn, &name).unwrap_err();
        assert!(err.contains("同名文件夹") && err.contains("b.wav"), "应提前指出被占用的目标：{err}");
        let title: String = conn.query_row("SELECT title FROM sets", [], |r| r.get(0)).unwrap();
        assert_eq!(title, "当前最新卷", "预检失败不能替换数据库");
        assert_eq!(fs::read(dst_dir.join("media").join("a.wav")).unwrap(), b"LOCAL-A", "预检失败也不能先动第一个音频");
        assert!(dst_dir.join("media").join("b.wav").join("occupied.txt").is_file(), "用户原有目录内容必须保留");
        assert!(restore_leftovers(&dst_dir).is_empty(), "预检失败不能留下暂存文件或空目录");
        drop(conn);
        cleanup(dst_db, dst_dir);
        cleanup(src_db, src_dir);
    }

    #[test]
    fn backup_and_missing_check_include_snapshot_only_audio_after_original_set_is_deleted() {
        let (db, dir) = temp_db("archive-backup-src");
        let text = r#"{"set":{"title":"会删掉的听力卷","audio_file":"archive-set.wav"},"sections":[{"key":"listen","title":"听力","audio_file":"archive-only.wav"}],"questions":[{"number":1,"section":"listen","qtype":"short_answer","stem":"听写","answer":{"reference":"参考"}}]}"#;
        fs::write(dir.join("media").join("archive-set.wav"), b"SET-AUDIO").unwrap();
        fs::write(dir.join("media").join("archive-only.wav"), b"SECTION-AUDIO").unwrap();
        let (name, aid) = {
            let mut conn = db.conn.lock().unwrap();
            let batch = import_confirm_text(&mut conn, text, None).unwrap();
            let set_id: i64 = conn.query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch], |r| r.get(0)).unwrap();
            let aid = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
            save_answer_db(&conn, aid, 1, "我的听写".into(), Some(1)).unwrap();
            submit_attempt_db(&mut conn, aid).unwrap();
            let tx = conn.transaction().unwrap();
            delete_set_in_tx(&tx, set_id).unwrap();
            tx.commit().unwrap();
            assert_eq!(conn.query_row::<i64, _, _>("SELECT COUNT(*) FROM sets", [], |r| r.get(0)).unwrap(), 0);
            let detail = repo::get_attempt_detail(&conn, aid).unwrap();
            assert_eq!(detail.sections[0].audio_file.as_deref(), Some("archive-only.wav"));
            assert_eq!(detail.set.as_ref().and_then(|s| s.audio_file.as_deref()), Some("archive-set.wav"));
            // 原卷与分区已删，只剩练习快照引用这两份音频。
            let name = backup_now_db(&dir, &conn).unwrap();
            let manifest: Value = serde_json::from_str(&fs::read_to_string(dir.join("backups").join(&name).join("manifest.json")).unwrap()).unwrap();
            assert_eq!(manifest["media"], json!(["archive-only.wav", "archive-set.wav"]), "快照独占音频必须进入迁移包");
            (name, aid)
        };
        let src_pkg = dir.join("backups").join(&name);
        // 换到空白数据目录恢复，验证快照、音频和缺音频提示。
        let (db2, dir2) = temp_db("archive-backup-dst");
        let mut copied = 0;
        copy_media_tree(&src_pkg, &dir2.join("backups").join(&name), &mut copied).unwrap();
        {
            let conn2 = db2.conn.lock().unwrap();
            let result = restore_backup_db(&dir2, &conn2, &name).unwrap();
            assert_eq!(result.restored_media, 2);
            assert!(result.missing_media.is_empty(), "快照音频都应带回：{:?}", result.missing_media);
            assert_eq!(fs::read(dir2.join("media").join("archive-only.wav")).unwrap(), b"SECTION-AUDIO");
            assert_eq!(fs::read(dir2.join("media").join("archive-set.wav")).unwrap(), b"SET-AUDIO");
            let detail = repo::get_attempt_detail(&conn2, aid).unwrap();
            assert_eq!(detail.summary.title, "会删掉的听力卷");
            assert_eq!(detail.questions[0].answer_raw, "我的听写");
            assert_eq!(detail.sections[0].audio_file.as_deref(), Some("archive-only.wav"));
            assert_eq!(detail.set.as_ref().and_then(|s| s.audio_file.as_deref()), Some("archive-set.wav"));
            assert!(dir2.join("media").join("archive-only.wav").is_file(), "恢复后的数据目录中已有快照独占音频，播放器可按数据目录/media 规则定位");
        }
        // 包内缺少快照独占音频时，恢复结果必须明确列出缺失项。
        let (db3, dir3) = temp_db("archive-backup-missing");
        let target_pkg = dir3.join("backups").join(&name);
        copy_media_tree(&src_pkg, &target_pkg, &mut copied).unwrap();
        fs::remove_file(target_pkg.join("media").join("archive-only.wav")).unwrap();
        {
            let conn3 = db3.conn.lock().unwrap();
            let result = restore_backup_db(&dir3, &conn3, &name).unwrap();
            assert_eq!(result.restored_media, 1);
            assert_eq!(result.missing_media, vec!["archive-only.wav".to_string()], "缺失提示必须包含仅由快照引用的音频");
        }
        cleanup(db3, dir3);
        cleanup(db2, dir2);
        cleanup(db, dir);
    }

    #[test]
    fn ai_pending_grade_keeps_manual_score_changed_while_request_was_in_flight() {
        let (db, dir) = temp_db("ai-concurrency");
        let text = r#"{"set":{"title":"主观题并发卷"},"sections":[{"key":"s1","title":"主观题"}],"questions":[{"number":1,"section":"s1","qtype":"short_answer","stem":"需要评分一","answer":{"reference":"参考一"},"points":3},{"number":2,"section":"s1","qtype":"short_answer","stem":"需要评分二","answer":{"reference":"参考二"},"points":4}]}"#;
        let (aid, qids) = {
            let mut conn = db.conn.lock().unwrap();
            import_confirm_text(&mut conn, text, None).unwrap();
            let ids: Vec<i64> = {
                let mut stmt = conn.prepare("SELECT id FROM questions ORDER BY number").unwrap();
                let rows = stmt.query_map([], |r| r.get(0)).unwrap();
                rows.map(|r| r.unwrap()).collect()
            };
            let aid = create_attempt_db(&mut conn, None, Some(ids.clone()), Some("custom".into()), Some("AI 并发".into()), Some(0)).unwrap();
            save_answer_db(&conn, aid, ids[0], "我的第一题作答".into(), Some(1)).unwrap();
            save_answer_db(&conn, aid, ids[1], "我的第二题作答".into(), Some(2)).unwrap();
            submit_attempt_db(&mut conn, aid).unwrap();
            (aid, ids)
        };
        let mut conn = db.conn.lock().unwrap();
        let v1 = answer_grade_state(&conn, aid, qids[0]).unwrap().unwrap().version;
        let v2 = answer_grade_state(&conn, aid, qids[1]).unwrap().unwrap().version;
        // 模型请求已发出但尚未回来时，用户给第 1 题自评 1 / 3 分。
        self_grade_db(&mut conn, aid, qids[0], 1).unwrap();
        let writes = vec![
            AiGradeWrite { question_id: qids[0], number: 1, label: "1".into(), max_score: 3, expected_version: v1, raw_score: 2, comment: "AI 认为应得 2 分".into() },
            AiGradeWrite { question_id: qids[1], number: 2, label: "2".into(), max_score: 4, expected_version: v2, raw_score: 3, comment: "AI 给 3 分".into() },
        ];
        let committed = commit_ai_grades(&mut conn, aid, true, writes).unwrap();
        assert_eq!(committed.items.len(), 1, "仍在待评的第 2 题应写入");
        assert_eq!(committed.items[0].question_id, qids[1]);
        assert_eq!(committed.skipped.len(), 1, "期间已手动评分的第 1 题应跳过并反馈");
        assert_eq!(committed.skipped[0].question_id, qids[0]);
        assert!(committed.skipped[0].reason.contains("手动评分") && committed.skipped[0].reason.contains("保留"));
        assert_eq!((committed.total_score, committed.max_score), (4, 7), "总分应为人工 1 分 + AI 3 分，满分按快照 7 分");
        let detail = repo::get_attempt_detail(&conn, aid).unwrap();
        assert_eq!(detail.questions[0].score, Some(1));
        assert_eq!(detail.questions[0].graded_by.as_deref(), Some("self"), "自评分不能变成 AI 评分");
        assert_eq!(detail.questions[0].comment, "", "AI 评语不能污染已保留的自评");
        assert_eq!(detail.questions[1].score, Some(3));
        assert_eq!(detail.questions[1].graded_by.as_deref(), Some("ai"));
        assert_eq!((detail.summary.total_score, detail.summary.max_score), (4, 7));
        // 显式重判（only_pending=false）：可以覆盖请求开始时已有的自评，这是独立行为。
        let v_self = answer_grade_state(&conn, aid, qids[0]).unwrap().unwrap().version;
        let explicit = commit_ai_grades(&mut conn, aid, false, vec![
            AiGradeWrite { question_id: qids[0], number: 1, label: "1".into(), max_score: 3, expected_version: v_self, raw_score: 2, comment: "显式重判给 2 分".into() },
        ]).unwrap();
        assert_eq!((explicit.items.len(), explicit.skipped.len()), (1, 0));
        let after_explicit = repo::get_attempt_detail(&conn, aid).unwrap();
        assert_eq!(after_explicit.questions[0].score, Some(2));
        assert_eq!(after_explicit.questions[0].graded_by.as_deref(), Some("ai"));
        assert_eq!((after_explicit.summary.total_score, after_explicit.summary.max_score), (5, 7));
        // 即使显式重判，请求期间又被手动改过的评分也不能被晚到回包覆盖。
        let v_before_manual = answer_grade_state(&conn, aid, qids[0]).unwrap().unwrap().version;
        self_grade_db(&mut conn, aid, qids[0], 0).unwrap();
        let late = commit_ai_grades(&mut conn, aid, false, vec![
            AiGradeWrite { question_id: qids[0], number: 1, label: "1".into(), max_score: 3, expected_version: v_before_manual, raw_score: 3, comment: "晚到的 3 分".into() },
        ]).unwrap();
        assert_eq!(late.items.len(), 0);
        assert_eq!(late.skipped.len(), 1);
        assert!(late.skipped[0].reason.contains("评分已更新") || late.skipped[0].reason.contains("手动评分"));
        assert_eq!(late.total_score, 3, "较新的手动 0 分必须保留，加上第 2 题 AI 3 分");
        let final_detail = repo::get_attempt_detail(&conn, aid).unwrap();
        assert_eq!(final_detail.questions[0].score, Some(0));
        assert_eq!(final_detail.questions[0].graded_by.as_deref(), Some("self"));
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn question_update_fields_accepts_answer_only_and_options_only_through_shared_validation() {
        let (db, dir) = temp_db("edit-fields");
        let (_set, qs) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        let choice = &qs[0];
        let fill = &qs[1];
        // 只改答案：与 edit.update_question / 独立 update_question 共用同一入口。
        update_question_fields(&mut conn, choice.id, None, None, None, Some(json!({"kind":"choice","correct":["B"]})), None).unwrap();
        let updated = repo::question_by_id(&conn, choice.id).unwrap();
        assert_eq!(updated.answer["correct"], json!(["B"]));
        assert_eq!(updated.stem, choice.stem);
        assert_eq!(updated.options.len(), 2);
        // 只改选项：答案合法时允许，不应要求选择题型或重填答案。
        let new_options = vec![
            OptionItem { key: "A".into(), text: "甲（修订）".into() },
            OptionItem { key: "B".into(), text: "乙（修订）".into() },
        ];
        update_question_fields(&mut conn, choice.id, None, None, None, None, Some(new_options.clone())).unwrap();
        let updated = repo::question_by_id(&conn, choice.id).unwrap();
        assert_eq!(updated.options.iter().map(|o| o.text.as_str()).collect::<Vec<_>>(), vec!["甲（修订）", "乙（修订）"]);
        assert_eq!(updated.answer["correct"], json!(["B"]), "只改选项不能动已有答案");
        // 完全没字段：两个入口共用此校验，必须明确拒绝。
        let err = update_question_fields(&mut conn, fill.id, None, None, None, None, None).unwrap_err();
        assert!(err.contains("没有要修改的字段"));
        // 非法答案格式：也要先拒绝，不能写入半截修改。
        let err = update_question_fields(&mut conn, choice.id, None, None, None, Some(json!({"kind":"choice","correct":["Z"]})), None).unwrap_err();
        assert!(err.contains("答案不符合"), "应说明答案格式不合法：{err}");
        let unchanged = repo::question_by_id(&conn, choice.id).unwrap();
        assert_eq!(unchanged.answer["correct"], json!(["B"]));
        let err = update_question_fields(&mut conn, fill.id, None, None, Some("  ".into()), None, None).unwrap_err();
        assert!(err.contains("题干不能为空"));
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn restart_attempt_checks_owner_and_is_atomic_around_new_attempt_and_cleanup() {
        let (db, dir) = temp_db("restart-atomic");
        let (set_id, qs) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        let old = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some("旧草稿".into()), Some(600)).unwrap();
        save_answer_db(&conn, old, qs[0].id, "A".into(), Some(1)).unwrap();
        // 不属于这份试卷的草稿不能被清除，也不能创建新练习。
        let err = restart_attempt_db(&mut conn, old, set_id + 999, None, Some(900)).unwrap_err();
        assert!(err.contains("不属于当前试卷"), "{err}");
        assert_eq!(repo::attempt_summary(&conn, old).unwrap().status, "in_progress");
        assert_eq!(repo::get_attempt_detail(&conn, old).unwrap().questions[0].answer_raw, "A");
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM attempts", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        // 让删除旧练习的最后一步失败：新练习与已清子表必须一起回滚，旧答案原样保留。
        conn.execute_batch(&format!("CREATE TRIGGER fail_restart_attempt BEFORE DELETE ON attempts WHEN OLD.id = {old} BEGIN SELECT RAISE(ABORT, 'restart delete failed'); END;")).unwrap();
        let err = restart_attempt_db(&mut conn, old, set_id, Some("新卷".into()), Some(900)).unwrap_err();
        assert!(err.contains("restart delete failed"), "{err}");
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM attempts", [], |r| r.get::<_, i64>(0)).unwrap(), 1, "失败不能留下新练习或删掉旧练习");
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM attempt_questions", [], |r| r.get::<_, i64>(0)).unwrap(), 2, "失败不能删掉旧快照");
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM answers", [], |r| r.get::<_, i64>(0)).unwrap(), 1, "失败不能删掉旧作答");
        let kept = repo::get_attempt_detail(&conn, old).unwrap();
        assert_eq!(kept.summary.status, "in_progress");
        assert_eq!(kept.questions[0].answer_raw, "A");
        conn.execute_batch("DROP TRIGGER fail_restart_attempt;").unwrap();
        let next = restart_attempt_db(&mut conn, old, set_id, Some("新卷".into()), Some(900)).unwrap();
        assert_ne!(next, old);
        assert!(repo::get_attempt_detail(&conn, old).is_err(), "成功后旧草稿应清除");
        let detail = repo::get_attempt_detail(&conn, next).unwrap();
        assert_eq!(detail.summary.status, "in_progress");
        assert_eq!(detail.summary.title, "新卷");
        assert_eq!(detail.time_limit, 900);
        assert!(detail.timer_deadline_ms.is_some());
        assert_eq!(detail.summary.answered_count, 0);
        assert_eq!(detail.questions.len(), 2);
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM answers", [], |r| r.get::<_, i64>(0)).unwrap(), 0, "旧答案已清除");
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM attempts", [], |r| r.get::<_, i64>(0)).unwrap(), 1);
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn delete_attempt_rolls_back_answers_when_attempt_delete_fails() {
        let (db, dir) = temp_db("delete-tx");
        let (set_id, qs) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        let old = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        save_answer_db(&conn, old, qs[0].id, "A".into(), Some(1)).unwrap();
        conn.execute_batch(&format!("CREATE TRIGGER fail_delete_attempt BEFORE DELETE ON attempts WHEN OLD.id = {old} BEGIN SELECT RAISE(ABORT, 'delete attempt failed'); END;")).unwrap();
        let err = delete_attempt_db(&mut conn, old).unwrap_err();
        assert!(err.contains("delete attempt failed"), "{err}");
        assert_eq!(repo::get_attempt_detail(&conn, old).unwrap().questions[0].answer_raw, "A", "删除失败必须回滚答案");
        conn.execute_batch("DROP TRIGGER fail_delete_attempt;").unwrap();
        delete_attempt_db(&mut conn, old).unwrap();
        assert!(repo::get_attempt_detail(&conn, old).is_err());
        assert_eq!(conn.query_row("SELECT COUNT(*) FROM answers", [], |r| r.get::<_, i64>(0)).unwrap(), 0);
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn home_overview_and_set_drafts_keep_old_todos_beyond_recent_200_records() {
        let (db, dir) = temp_db("todo-window");
        let text = r#"{"set":{"title":"跨页待办卷"},"sections":[{"key":"s1","title":"一"}],"questions":[
            {"number":1,"section":"s1","qtype":"choice_single","stem":"选 A","options":[{"key":"A","text":"甲"},{"key":"B","text":"乙"}],"answer":{"kind":"choice","correct":["A"]},"points":2},
            {"number":2,"section":"s1","qtype":"short_answer","stem":"简答","answer":{"kind":"reference","reference":"参考"},"points":3}
        ]}"#;
        let mut conn = db.conn.lock().unwrap();
        let batch = import_confirm_text(&mut conn, text, None).unwrap();
        let set_id: i64 = conn.query_row("SELECT set_id FROM import_batches WHERE id=?", params![batch], |r| r.get(0)).unwrap();
        let qs = repo::get_set_detail(&conn, Some(set_id)).unwrap().questions;
        let old_draft = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some("旧草稿".into()), Some(900)).unwrap();
        save_answer_db(&conn, old_draft, qs[0].id, "A".into(), Some(1)).unwrap();
        let old_pending = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some("旧待评".into()), Some(0)).unwrap();
        save_answer_db(&conn, old_pending, qs[1].id, "我的待评作答".into(), Some(1)).unwrap();
        submit_attempt_db(&mut conn, old_pending).unwrap();
        for i in 0..200 {
            let a = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some(format!("较新的练习 {i}")), Some(0)).unwrap();
            save_answer_db(&conn, a, qs[0].id, "A".into(), Some(1)).unwrap();
            submit_attempt_db(&mut conn, a).unwrap();
        }
        let (recent, total) = repo::list_records(&conn, None, None, None, Some(200), None).unwrap();
        assert_eq!(total, 202);
        assert_eq!(recent.len(), 200);
        assert!(recent.iter().all(|r| r.id != old_draft && r.id != old_pending), "旧草稿和旧待评应落在最近 200 条之外");
        let overview = repo::home_overview(&conn).unwrap();
        assert_eq!(overview.in_progress_count, 1, "旧草稿仍被计入");
        assert_eq!(overview.pending_attempt_count, 1);
        assert_eq!(overview.pending_question_count, 1);
        assert_eq!(overview.drafts.len(), 1);
        assert_eq!(overview.drafts[0].id, old_draft);
        assert_eq!(overview.drafts[0].answered_count, 1);
        assert_eq!(overview.pending_attempts[0].id, old_pending);
        assert_eq!(overview.pending_attempts[0].pending_count, 1);
        assert_eq!(overview.recent_done.len(), 6, "最近完成仍独立取 6 条");
        assert_eq!(overview.recent_done[0].title, "较新的练习 199");
        let drafts = repo::list_drafts(&conn, Some(set_id), Some("exam".into())).unwrap();
        assert_eq!(drafts.iter().map(|d| d.id).collect::<Vec<_>>(), vec![old_draft]);
        assert!(repo::list_drafts(&conn, Some(set_id + 999), Some("exam".into())).unwrap().is_empty());
        assert!(repo::list_drafts(&conn, Some(set_id), Some("custom".into())).unwrap().is_empty());
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn home_overview_prioritizes_overdue_and_earliest_deadline_beyond_twenty_drafts() {
        let (db, dir) = temp_db("home-urgent-drafts");
        let (set_id, _) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        let overdue = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some("已到时".into()), Some(30)).unwrap();
        let soon = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some("最早截止".into()), Some(30)).unwrap();
        let later = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some("较晚截止".into()), Some(60)).unwrap();
        let now_ms = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as i64;
        conn.execute("UPDATE attempts SET timer_deadline_ms=? WHERE id=?", params![now_ms - 60_000, overdue]).unwrap();
        conn.execute("UPDATE attempts SET timer_deadline_ms=? WHERE id=?", params![now_ms + 5 * 60_000, soon]).unwrap();
        conn.execute("UPDATE attempts SET timer_deadline_ms=? WHERE id=?", params![now_ms + 15 * 60_000, later]).unwrap();
        // 之后新建 22 份不限时的较新草稿；旧实现按最近记录截取会把已到时和最早截止的草稿挤出首页。
        let mut newest_unlimited = 0;
        for i in 0..22 {
            newest_unlimited = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), Some(format!("较新不限时 {i}")), Some(0)).unwrap();
        }
        let overview = repo::home_overview(&conn).unwrap();
        assert_eq!(overview.in_progress_count, 25, "数量仍按全库统计");
        let ids: Vec<i64> = overview.drafts.iter().map(|d| d.id).collect();
        assert_eq!(ids.len(), 20, "列表仍只取最紧急的 20 条");
        assert_eq!(ids[0], overdue, "已到时草稿必须排在第一位");
        assert_eq!(ids[1], soon, "最早的未到期限时草稿紧随其后");
        assert_eq!(ids[2], later, "较晚截止的限时草稿仍优先于不限时草稿");
        assert_eq!(ids[3], newest_unlimited, "余下按最近保存排序");
        assert!(ids.contains(&overdue) && ids.contains(&soon), "大量较新草稿不能挤掉紧急任务");
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn explain_uses_attempt_snapshot_for_general_and_personal_actions() {
        let (db, dir) = temp_db("ai-snapshot");
        let (set_id, qs) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        let aid = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(0)).unwrap();
        save_answer_db(&conn, aid, qs[0].id, "A".into(), Some(1)).unwrap();
        submit_attempt_db(&mut conn, aid).unwrap();
        update_question_fields(&mut conn, qs[0].id, None, Some(vec!["新标签".into()]), Some("改后的题干".into()), Some(json!({"kind":"choice","correct":["B"]})), None).unwrap();
        let original = &qs[0];
        let (snap_brief, ctx_brief) = explain_subject(&conn, original.id, "brief", Some(aid)).unwrap();
        let (snap_full, ctx_full) = explain_subject(&conn, original.id, "full", Some(aid)).unwrap();
        let (snap_analyze, ctx_analyze) = explain_subject(&conn, original.id, "analyze", Some(aid)).unwrap();
        let (snap_rubric, ctx_rubric) = explain_subject(&conn, original.id, "rubric", Some(aid)).unwrap();
        for snap in [&snap_brief, &snap_full, &snap_analyze, &snap_rubric] {
            assert_eq!(snap.stem, original.stem, "历史结果卡的讲解必须仍针对原题面");
            assert_eq!(snap.answer, original.answer);
            assert_eq!(snap.explanation, original.explanation);
        }
        assert!(ctx_brief.is_none() && ctx_full.is_none(), "通用解释不附本次作答");
        let ctx_a = ctx_analyze.expect("分析我的作答应带本次作答");
        assert!(ctx_a.contains("学生本次作答：A") && ctx_a.contains("本题得分：2（满分 2）"), "{ctx_a}");
        assert_eq!(ctx_rubric.as_deref(), Some(ctx_a.as_str()));
        let (bank_q, bank_ctx) = explain_subject(&conn, original.id, "brief", None).unwrap();
        assert_eq!(bank_q.stem, "改后的题干", "不传 attempt_id 的通用入口仍取题库当前版本");
        assert!(bank_ctx.is_none());
        assert!(explain_subject(&conn, original.id, "analyze", Some(aid + 999)).is_err());
        drop(conn);
        cleanup(db, dir);
    }

    #[test]
    fn timer_range_is_consistent_from_creation_through_exam_updates() {
        let (db, dir) = temp_db("timer-range");
        let (set_id, qs) = import_two(&db);
        let mut conn = db.conn.lock().unwrap();
        for m in [600, 601, 900, 1440] {
            let aid = create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(m)).unwrap();
            assert_eq!(repo::get_attempt_detail(&conn, aid).unwrap().time_limit, m);
            let t = set_attempt_timer_db(&conn, aid, Some(m)).unwrap();
            assert_eq!(t.time_limit, m);
            assert!(t.timer_deadline_ms.is_some());
        }
        for bad in [-1, 1441] {
            assert!(create_attempt_db(&mut conn, Some(set_id), None, Some("exam".into()), None, Some(bad)).is_err(), "创建应拒绝 {bad} 分钟");
        }
        let aid = create_attempt_db(&mut conn, Some(set_id), None, Some("custom".into()), Some("自选".into()), Some(0)).unwrap();
        for m in [600, 601, 900, 1440] {
            assert_eq!(set_attempt_timer_db(&conn, aid, Some(m)).unwrap().time_limit, m);
        }
        assert!(set_attempt_timer_db(&conn, aid, Some(-1)).is_err());
        assert!(set_attempt_timer_db(&conn, aid, Some(1441)).is_err());
        assert_eq!(set_attempt_timer_db(&conn, aid, Some(0)).unwrap().timer_deadline_ms, None);
        let _ = qs;
        drop(conn);
        cleanup(db, dir);
    }
}
