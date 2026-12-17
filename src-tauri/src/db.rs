use rusqlite::{params, Connection, OptionalExtension};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

pub struct Db {
    pub conn: Mutex<Connection>,
    pub data_dir: PathBuf,
}

impl Db {
    pub fn open(app_data: &Path) -> Result<Self, String> {
        fs::create_dir_all(app_data).map_err(|e| format!("create data dir: {e}"))?;
        fs::create_dir_all(app_data.join("media")).map_err(|e| format!("create media: {e}"))?;
        fs::create_dir_all(app_data.join("backups")).map_err(|e| format!("create backups ({}): {e}", app_data.display()))?;
        let conn = Connection::open(app_data.join("tokero.db")).map_err(|e| format!("open sqlite: {e}"))?;
        init_schema(&conn).map_err(|e| format!("init schema: {e}"))?;
        Ok(Self { conn: Mutex::new(conn), data_dir: app_data.to_path_buf() })
    }
}

pub fn now() -> String {
    chrono::Local::now().format("%Y-%m-%d %H:%M:%S").to_string()
}

fn init_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(
        r#"
        PRAGMA journal_mode=WAL;
        PRAGMA foreign_keys=ON;
        CREATE TABLE IF NOT EXISTS sets (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            title TEXT NOT NULL,
            subtitle TEXT NOT NULL DEFAULT '',
            year TEXT NOT NULL DEFAULT '',
            duration_minutes INTEGER NOT NULL DEFAULT 0,
            source TEXT NOT NULL DEFAULT 'original',
            audio_file TEXT,
            description TEXT NOT NULL DEFAULT '',
            tags_json TEXT NOT NULL DEFAULT '[]',
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS folders (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL,
            parent_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
            sort INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sections (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            set_id INTEGER NOT NULL REFERENCES sets(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            title TEXT NOT NULL,
            subtitle TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL DEFAULT '',
            position INTEGER NOT NULL DEFAULT 0,
            audio_file TEXT,
            material_id INTEGER
        );
        CREATE TABLE IF NOT EXISTS materials (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            set_id INTEGER NOT NULL REFERENCES sets(id) ON DELETE CASCADE,
            key TEXT NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL DEFAULT ''
        );
        CREATE TABLE IF NOT EXISTS questions (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            set_id INTEGER NOT NULL REFERENCES sets(id) ON DELETE CASCADE,
            section_id INTEGER NOT NULL REFERENCES sections(id) ON DELETE CASCADE,
            material_id INTEGER,
            number INTEGER NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            qtype TEXT NOT NULL,
            stem TEXT NOT NULL DEFAULT '',
            options_json TEXT NOT NULL DEFAULT '[]',
            answer_json TEXT NOT NULL DEFAULT '{}',
            explanation TEXT NOT NULL DEFAULT '',
            points INTEGER NOT NULL DEFAULT 1,
            position INTEGER NOT NULL DEFAULT 0,
            source TEXT NOT NULL DEFAULT 'original',
            tags_json TEXT NOT NULL DEFAULT '[]',
            archived INTEGER NOT NULL DEFAULT 0,
            folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS attempts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            set_id INTEGER REFERENCES sets(id) ON DELETE SET NULL,
            title TEXT NOT NULL,
            mode TEXT NOT NULL DEFAULT 'custom',
            status TEXT NOT NULL DEFAULT 'in_progress',
            started_at TEXT NOT NULL,
            finished_at TEXT,
            time_limit INTEGER NOT NULL DEFAULT 0,
            total_score INTEGER NOT NULL DEFAULT 0,
            max_score INTEGER NOT NULL DEFAULT 0,
            question_ids_json TEXT NOT NULL DEFAULT '[]',
            paper_answers_json TEXT NOT NULL DEFAULT '{}'
        );
        CREATE TABLE IF NOT EXISTS answers (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
            question_id INTEGER NOT NULL,
            raw TEXT NOT NULL DEFAULT '',
            is_correct INTEGER,
            score INTEGER NOT NULL DEFAULT 0,
            max_score INTEGER NOT NULL DEFAULT 1,
            graded_by TEXT NOT NULL DEFAULT 'auto',
            comment TEXT NOT NULL DEFAULT '',
            updated_at TEXT NOT NULL,
            version INTEGER NOT NULL DEFAULT 0,
            UNIQUE(attempt_id, question_id)
        );
        /* 练习快照：题目、分区、材料与整卷信息在开始练习时复制一份，之后删卷、改题、改分值都不回溯历史。 */
        CREATE TABLE IF NOT EXISTS attempt_questions (
            attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
            question_id INTEGER NOT NULL,
            slot INTEGER NOT NULL DEFAULT 0,
            position INTEGER NOT NULL DEFAULT 0,
            number INTEGER NOT NULL,
            label TEXT NOT NULL DEFAULT '',
            set_id INTEGER NOT NULL DEFAULT 0,
            section_id INTEGER NOT NULL DEFAULT 0,
            material_id INTEGER,
            qtype TEXT NOT NULL,
            stem TEXT NOT NULL DEFAULT '',
            options_json TEXT NOT NULL DEFAULT '[]',
            answer_json TEXT NOT NULL DEFAULT '{}',
            explanation TEXT NOT NULL DEFAULT '',
            points INTEGER NOT NULL DEFAULT 1,
            source TEXT NOT NULL DEFAULT '',
            tags_json TEXT NOT NULL DEFAULT '[]',
            archived INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (attempt_id, question_id)
        );
        CREATE TABLE IF NOT EXISTS attempt_sections (
            attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
            section_id INTEGER NOT NULL,
            set_id INTEGER NOT NULL DEFAULT 0,
            key TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            subtitle TEXT NOT NULL DEFAULT '',
            kind TEXT NOT NULL DEFAULT '',
            position INTEGER NOT NULL DEFAULT 0,
            audio_file TEXT,
            material_id INTEGER,
            PRIMARY KEY (attempt_id, section_id)
        );
        CREATE TABLE IF NOT EXISTS attempt_materials (
            attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
            material_id INTEGER NOT NULL,
            set_id INTEGER NOT NULL DEFAULT 0,
            key TEXT NOT NULL DEFAULT '',
            title TEXT NOT NULL DEFAULT '',
            content TEXT NOT NULL DEFAULT '',
            PRIMARY KEY (attempt_id, material_id)
        );
        CREATE TABLE IF NOT EXISTS attempt_sets (
            attempt_id INTEGER PRIMARY KEY REFERENCES attempts(id) ON DELETE CASCADE,
            set_id INTEGER NOT NULL,
            title TEXT NOT NULL DEFAULT '',
            subtitle TEXT NOT NULL DEFAULT '',
            year TEXT NOT NULL DEFAULT '',
            duration_minutes INTEGER NOT NULL DEFAULT 0,
            source TEXT NOT NULL DEFAULT '',
            audio_file TEXT,
            description TEXT NOT NULL DEFAULT '',
            tags_json TEXT NOT NULL DEFAULT '[]',
            folder_id INTEGER
        );
        /* 同一次练习里的同一道题只记一次错误事件，重复点「收错题」不会累加错误次数。 */
        CREATE TABLE IF NOT EXISTS mistake_events (
            attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
            question_id INTEGER NOT NULL,
            created_at TEXT NOT NULL,
            PRIMARY KEY (attempt_id, question_id)
        );
        CREATE TABLE IF NOT EXISTS mistakes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            question_id INTEGER NOT NULL UNIQUE REFERENCES questions(id) ON DELETE CASCADE,
            origin TEXT NOT NULL DEFAULT 'wrong',
            wrong_count INTEGER NOT NULL DEFAULT 1,
            correct_streak INTEGER NOT NULL DEFAULT 0,
            last_wrong_at TEXT,
            last_correct_at TEXT,
            status TEXT NOT NULL DEFAULT 'learning',
            due_at TEXT NOT NULL,
            note TEXT NOT NULL DEFAULT '',
            manual_added INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ai_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            question_id INTEGER,
            mode TEXT NOT NULL,
            model TEXT NOT NULL,
            custom_prompt TEXT NOT NULL DEFAULT '',
            prompt_summary TEXT NOT NULL DEFAULT '',
            response_html TEXT NOT NULL DEFAULT '',
            reasoning_html TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS settings (
            key TEXT PRIMARY KEY,
            value TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS import_batches (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            set_id INTEGER NOT NULL REFERENCES sets(id) ON DELETE CASCADE,
            title TEXT NOT NULL DEFAULT '',
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tag_groups (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            name TEXT NOT NULL UNIQUE,
            color TEXT NOT NULL DEFAULT 'violet',
            position INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS tag_assignments (
            tag TEXT PRIMARY KEY,
            group_id INTEGER REFERENCES tag_groups(id) ON DELETE SET NULL
        );
        CREATE INDEX IF NOT EXISTS idx_questions_set ON questions(set_id);
        CREATE INDEX IF NOT EXISTS idx_answers_attempt ON answers(attempt_id);
        CREATE INDEX IF NOT EXISTS idx_attempts_status ON attempts(status);
        "#,
    )
    .map_err(|e| e.to_string())?;

    let _ = conn.execute("ALTER TABLE sets ADD COLUMN folder_id INTEGER", []);
    let _ = conn.execute("ALTER TABLE sets ADD COLUMN tags_json TEXT NOT NULL DEFAULT '[]'", []);
    let _ = conn.execute("ALTER TABLE questions ADD COLUMN folder_id INTEGER", []);
    let _ = conn.execute("ALTER TABLE mistakes ADD COLUMN origin TEXT NOT NULL DEFAULT 'wrong'", []);
    let _ = conn.execute("ALTER TABLE ai_runs ADD COLUMN reasoning_html TEXT NOT NULL DEFAULT ''", []);
    let _ = conn.execute("ALTER TABLE answers ADD COLUMN comment TEXT NOT NULL DEFAULT ''", []);
    let _ = conn.execute("ALTER TABLE attempts ADD COLUMN timer_deadline_ms INTEGER", []);
    let _ = conn.execute("ALTER TABLE answers ADD COLUMN version INTEGER NOT NULL DEFAULT 0", []);
    migrate_mistakes_manual_added(conn)?;
    migrate_answers_fk(conn)?;
    reconcile_attempts(conn)?;
    seed_tag_groups(conn).map_err(|e| format!("seed tag groups: {e}"))?;
    Ok(())
}

const CREATE_ANSWERS_SQL: &str = r#"
CREATE TABLE answers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    attempt_id INTEGER NOT NULL REFERENCES attempts(id) ON DELETE CASCADE,
    question_id INTEGER NOT NULL,
    raw TEXT NOT NULL DEFAULT '',
    is_correct INTEGER,
    score INTEGER NOT NULL DEFAULT 0,
    max_score INTEGER NOT NULL DEFAULT 1,
    graded_by TEXT NOT NULL DEFAULT 'auto',
    comment TEXT NOT NULL DEFAULT '',
    updated_at TEXT NOT NULL,
    version INTEGER NOT NULL DEFAULT 0,
    UNIQUE(attempt_id, question_id)
);
"#;

/// 旧库升级：新增 manual_added，并把历史上手动收录的行改为不计做错次数。列存在即视为已迁移，只执行一次。
fn migrate_mistakes_manual_added(conn: &Connection) -> Result<(), String> {
    let has_column: bool = {
        let mut stmt = conn.prepare("PRAGMA table_info(mistakes)").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(1)).map_err(|e| e.to_string())?;
        let mut found = false;
        for name in rows {
            if name.map_err(|e| e.to_string())? == "manual_added" {
                found = true;
            }
        }
        found
    };
    if has_column {
        return Ok(());
    }
    conn.execute_batch("BEGIN IMMEDIATE;").map_err(|e| e.to_string())?;
    let step = (|| -> Result<(), String> {
        conn.execute("ALTER TABLE mistakes ADD COLUMN manual_added INTEGER NOT NULL DEFAULT 0", []).map_err(|e| e.to_string())?;
        conn.execute("UPDATE mistakes SET manual_added=1, wrong_count=0 WHERE origin='manual'", []).map_err(|e| e.to_string())?;
        Ok(())
    })();
    match step {
        Ok(()) => conn.execute_batch("COMMIT;").map_err(|e| e.to_string()),
        Err(e) => {
            let _ = conn.execute_batch("ROLLBACK;");
            Err(e)
        }
    }
}

/// 旧版 answers.question_id 外键会随题库删题级联清掉历史作答；改为只依赖 attempt 级联。
fn migrate_answers_fk(conn: &Connection) -> Result<(), String> {
    let has_question_fk: bool = {
        let mut stmt = conn.prepare("PRAGMA foreign_key_list(answers)").map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| Ok((r.get::<_, String>(2)?, r.get::<_, String>(3)?)))
            .map_err(|e| e.to_string())?;
        let mut found = false;
        for row in rows {
            let (table, from) = row.map_err(|e| e.to_string())?;
            if table == "questions" && from == "question_id" {
                found = true;
            }
        }
        found
    };
    if !has_question_fk {
        return Ok(());
    }
    conn.execute_batch("PRAGMA foreign_keys=OFF;").map_err(|e| e.to_string())?;
    let migrated = (|| -> Result<(), String> {
        conn.execute_batch("BEGIN IMMEDIATE;").map_err(|e| e.to_string())?;
        let step = (|| -> Result<(), String> {
            conn.execute_batch("ALTER TABLE answers RENAME TO answers_legacy;").map_err(|e| e.to_string())?;
            conn.execute_batch(CREATE_ANSWERS_SQL).map_err(|e| e.to_string())?;
            conn.execute_batch(
                "INSERT INTO answers(id,attempt_id,question_id,raw,is_correct,score,max_score,graded_by,comment,updated_at,version)
                 SELECT id,attempt_id,question_id,raw,is_correct,score,max_score,graded_by,COALESCE(comment,''),updated_at,0 FROM answers_legacy;",
            ).map_err(|e| e.to_string())?;
            conn.execute_batch("DROP TABLE answers_legacy;").map_err(|e| e.to_string())?;
            conn.execute_batch("CREATE INDEX IF NOT EXISTS idx_answers_attempt ON answers(attempt_id);").map_err(|e| e.to_string())?;
            Ok(())
        })();
        match step {
            Ok(()) => conn.execute_batch("COMMIT;").map_err(|e| e.to_string()),
            Err(e) => {
                let _ = conn.execute_batch("ROLLBACK;");
                Err(e)
            }
        }
    })();
    let _ = conn.execute_batch("PRAGMA foreign_keys=ON;");
    migrated
}

/// 启动或恢复旧备份后调用：
/// 1) 为没有快照的旧练习按当前题库补齐快照；已不存在的题从出题清单里裁掉；
/// 2) 同步答案满分与练习总分/满分；没有任何可展示题目的残缺记录整条清理。
pub fn reconcile_attempts(conn: &Connection) -> Result<(), String> {
    let attempt_ids: Vec<i64> = {
        let mut stmt = conn.prepare("SELECT id FROM attempts ORDER BY id").map_err(|e| e.to_string())?;
        let rows = stmt.query_map([], |r| r.get::<_, i64>(0)).map_err(|e| e.to_string())?;
        rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
    };
    for attempt_id in attempt_ids {
        let snap_count: i64 = conn
            .query_row("SELECT COUNT(*) FROM attempt_questions WHERE attempt_id=?", params![attempt_id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if snap_count == 0 {
            let ids_raw: String = conn
                .query_row("SELECT question_ids_json FROM attempts WHERE id=?", params![attempt_id], |r| r.get(0))
                .map_err(|e| e.to_string())?;
            let ids: Vec<i64> = serde_json::from_str(&ids_raw).unwrap_or_default();
            for (slot, qid) in ids.iter().enumerate() {
                let Ok(q) = crate::repo::question_by_id(conn, *qid) else { continue };
                // 旧记录在答案行里保留了当时的满分：优先用它作为快照分值，避免题库后来改分值改写历史。
                let recorded_max: Option<i64> = conn
                    .query_row("SELECT max_score FROM answers WHERE attempt_id=? AND question_id=?", params![attempt_id, q.id], |r| r.get(0))
                    .optional()
                    .map_err(|e| e.to_string())?;
                let snap_points = recorded_max.filter(|v| *v >= 0).unwrap_or(q.points);
                conn.execute(
                    "INSERT OR IGNORE INTO attempt_questions(attempt_id,question_id,slot,position,number,label,set_id,section_id,material_id,qtype,stem,options_json,answer_json,explanation,points,source,tags_json,archived)
                     VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
                    params![
                        attempt_id, q.id, slot as i64, q.position, q.number, q.label, q.set_id, q.section_id, q.material_id,
                        q.qtype, q.stem, serde_json::to_string(&q.options).unwrap_or_else(|_| "[]".into()),
                        serde_json::to_string(&q.answer).unwrap_or_else(|_| "{}".into()),
                        q.explanation, snap_points, q.source,
                        serde_json::to_string(&q.tags).unwrap_or_else(|_| "[]".into()), if q.archived { 1 } else { 0 }
                    ],
                ).map_err(|e| e.to_string())?;
                if let Ok(s) = crate::repo::section_by_id(conn, q.section_id) {
                    conn.execute(
                        "INSERT OR IGNORE INTO attempt_sections(attempt_id,section_id,set_id,key,title,subtitle,kind,position,audio_file,material_id) VALUES(?,?,?,?,?,?,?,?,?,?)",
                        params![attempt_id, s.id, s.set_id, s.key, s.title, s.subtitle, s.kind, s.position, s.audio_file, s.material_id],
                    ).map_err(|e| e.to_string())?;
                }
                if let Some(mid) = q.material_id {
                    if let Ok(m) = crate::repo::material_by_id(conn, mid) {
                        conn.execute(
                            "INSERT OR IGNORE INTO attempt_materials(attempt_id,material_id,set_id,key,title,content) VALUES(?,?,?,?,?,?)",
                            params![attempt_id, m.id, m.set_id, m.key, m.title, m.content],
                        ).map_err(|e| e.to_string())?;
                    }
                }
                if let Ok(s) = crate::repo::set_summary(conn, Some(q.set_id)) {
                    conn.execute(
                        "INSERT OR IGNORE INTO attempt_sets(attempt_id,set_id,title,subtitle,year,duration_minutes,source,audio_file,description,tags_json,folder_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
                        params![attempt_id, s.id, s.title, s.subtitle, s.year, s.duration_minutes, s.source, s.audio_file, s.description, serde_json::to_string(&s.tags).unwrap_or_else(|_| "[]".into()), s.folder_id],
                    ).map_err(|e| e.to_string())?;
                }
            }
            // 页面上显示的是失败/待评旧题，但题库已没有这道题：无法恢复内容，裁掉。
            conn.execute(
                "DELETE FROM answers WHERE attempt_id=? AND question_id NOT IN (SELECT question_id FROM attempt_questions WHERE attempt_id=?)",
                params![attempt_id, attempt_id],
            ).map_err(|e| e.to_string())?;
        }
        let remaining: i64 = conn
            .query_row("SELECT COUNT(*) FROM attempt_questions WHERE attempt_id=?", params![attempt_id], |r| r.get(0))
            .map_err(|e| e.to_string())?;
        if remaining == 0 {
            conn.execute("DELETE FROM attempts WHERE id=?", params![attempt_id]).map_err(|e| e.to_string())?;
            continue;
        }
        let ordered: Vec<i64> = {
            let mut stmt = conn.prepare("SELECT question_id FROM attempt_questions WHERE attempt_id=? ORDER BY slot, question_id").map_err(|e| e.to_string())?;
            let rows = stmt.query_map(params![attempt_id], |r| r.get::<_, i64>(0)).map_err(|e| e.to_string())?;
            rows.collect::<Result<Vec<_>, _>>().map_err(|e| e.to_string())?
        };
        conn.execute(
            "UPDATE attempts SET question_ids_json=? WHERE id=?",
            params![serde_json::to_string(&ordered).unwrap_or_else(|_| "[]".into()), attempt_id],
        ).map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE answers SET max_score=COALESCE((SELECT aq.points FROM attempt_questions aq WHERE aq.attempt_id=answers.attempt_id AND aq.question_id=answers.question_id), max_score),
                    score=MIN(score, COALESCE((SELECT aq.points FROM attempt_questions aq WHERE aq.attempt_id=answers.attempt_id AND aq.question_id=answers.question_id), max_score))
             WHERE attempt_id=?",
            params![attempt_id],
        ).map_err(|e| e.to_string())?;
        let (total, max): (i64, i64) = conn
            .query_row(
                "SELECT
                   (SELECT COALESCE(SUM(a.score),0) FROM answers a JOIN attempt_questions aq ON aq.attempt_id=a.attempt_id AND aq.question_id=a.question_id WHERE a.attempt_id=?1),
                   (SELECT COALESCE(SUM(points),0) FROM attempt_questions WHERE attempt_id=?1)",
                params![attempt_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .map_err(|e| e.to_string())?;
        conn.execute("UPDATE attempts SET total_score=?, max_score=? WHERE id=?", params![total, max, attempt_id]).map_err(|e| e.to_string())?;
    }
    // 旧库/旧备份里已在进行中的限时练习：没有截止时刻的按当前时间补上，避免恢复后变成不限时。
    let now_ms = chrono::Utc::now().timestamp_millis();
    conn.execute(
        "UPDATE attempts SET timer_deadline_ms=? + time_limit*60000 WHERE status='in_progress' AND timer_deadline_ms IS NULL AND time_limit>0",
        params![now_ms],
    ).map_err(|e| e.to_string())?;
    Ok(())
}

/// 首次创建标签栏时写入「学科 / 难度」并归类常见旧标签。
/// 用 settings 里的标记保证只执行一次：用户删掉分组后不会在下次启动时又冒出来。
fn seed_tag_groups(conn: &Connection) -> Result<(), String> {
    if get_setting(conn, "tag_groups_seeded").is_some() {
        return Ok(());
    }
    let groups = [
        ("学科", "violet"),
        ("难度", "amber"),
    ];
    for (index, (name, color)) in groups.iter().enumerate() {
        conn.execute(
            "INSERT OR IGNORE INTO tag_groups(name,color,position,created_at) VALUES(?,?,?,?)",
            params![name, color, index as i64, now()],
        )
        .map_err(|e| e.to_string())?;
    }
    let subjects = ["英语", "数学", "语文", "物理", "化学", "生物", "政治", "历史", "地理"];
    let levels = ["易", "中", "难"];
    let assign = |tag: &str, group: &str| -> Result<(), String> {
        let gid: Option<i64> = conn
            .query_row("SELECT id FROM tag_groups WHERE name=?", params![group], |r| r.get(0))
            .optional()
            .map_err(|e| e.to_string())?;
        if let Some(gid) = gid {
            conn.execute(
                "INSERT OR IGNORE INTO tag_assignments(tag,group_id) VALUES(?,?)",
                params![tag, gid],
            )
            .map_err(|e| e.to_string())?;
        }
        Ok(())
    };
    for tag in subjects { assign(tag, "学科")?; }
    for tag in levels { assign(tag, "难度")?; }
    put_setting(conn, "tag_groups_seeded", "1");
    Ok(())
}

pub fn seed_if_empty(conn: &Connection, data_dir: &Path, seed_json: &str, audio_source: Option<&Path>) -> Result<(), String> {
    let count: i64 = conn.query_row("SELECT COUNT(*) FROM questions", [], |r| r.get(0)).map_err(|e| e.to_string())?;
    if count > 0 {
        return Ok(());
    }
    let root: serde_json::Value = serde_json::from_str(seed_json).map_err(|e| e.to_string())?;
    let set = &root["set"];
    conn.execute(
        "INSERT INTO sets(title,subtitle,year,duration_minutes,source,audio_file,description,tags_json,created_at) VALUES(?,?,?,?,?,?,?,?,?)",
        params![
            set["title"].as_str().unwrap_or("未命名题集"),
            set["subtitle"].as_str().unwrap_or(""),
            set["year"].as_i64().map(|n| n.to_string()).or_else(|| set["year"].as_str().map(str::to_string)).unwrap_or_default(),
            set["duration_minutes"].as_i64().unwrap_or(130),
            set["source"].as_str().unwrap_or("original"),
            set["audio_file"].as_str(),
            set["description"].as_str().unwrap_or(""),
            serde_json::to_string(&set["tags"]).unwrap_or_else(|_| "[]".into()),
            now()
        ],
    )
    .map_err(|e| e.to_string())?;
    let set_id = conn.last_insert_rowid();

    let mut material_ids: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    if let Some(materials) = root["materials"].as_array() {
        for m in materials {
            let key = m["key"].as_str().unwrap_or("").to_string();
            conn.execute(
                "INSERT INTO materials(set_id,key,title,content) VALUES(?,?,?,?)",
                params![set_id, key, m["title"].as_str().unwrap_or(""), m["content"].as_str().unwrap_or("")],
            )
            .map_err(|e| e.to_string())?;
            material_ids.insert(key, conn.last_insert_rowid());
        }
    }

    let mut section_ids: std::collections::HashMap<String, i64> = std::collections::HashMap::new();
    if let Some(sections) = root["sections"].as_array() {
        for (i, s) in sections.iter().enumerate() {
            let key = s["key"].as_str().unwrap_or("").to_string();
            let mid = s["material"].as_str().and_then(|k| material_ids.get(k).copied());
            conn.execute(
                "INSERT INTO sections(set_id,key,title,subtitle,kind,position,audio_file,material_id) VALUES(?,?,?,?,?,?,?,?)",
                params![
                    set_id,
                    key,
                    s["title"].as_str().unwrap_or(""),
                    s["subtitle"].as_str().unwrap_or(""),
                    s["kind"].as_str().unwrap_or(""),
                    i as i64,
                    s["audio_file"].as_str(),
                    mid
                ],
            )
            .map_err(|e| e.to_string())?;
            section_ids.insert(key, conn.last_insert_rowid());
        }
    }

    if let Some(questions) = root["questions"].as_array() {
        for (i, q) in questions.iter().enumerate() {
            let key = q["section"].as_str().unwrap_or("");
            let section_id = *section_ids.get(key).ok_or_else(|| format!("unknown section {key}"))?;
            let material_id = q["material"].as_str().and_then(|k| material_ids.get(k).copied());
            conn.execute(
                "INSERT INTO questions(set_id,section_id,material_id,number,label,qtype,stem,options_json,answer_json,explanation,points,position,source,tags_json,archived,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,0,?)",
                params![
                    set_id,
                    section_id,
                    material_id,
                    q["number"].as_i64().unwrap_or((i + 1) as i64),
                    q["label"].as_str().unwrap_or(""),
                    q["qtype"].as_str().unwrap_or("fill_blank"),
                    q["stem"].as_str().unwrap_or(""),
                    serde_json::to_string(&q["options"]).unwrap_or_else(|_| "[]".into()),
                    serde_json::to_string(&q["answer"]).unwrap_or_else(|_| "{}".into()),
                    q["explanation"].as_str().unwrap_or(""),
                    q["points"].as_i64().unwrap_or(1),
                    i as i64,
                    q["source"].as_str().unwrap_or("original"),
                    serde_json::to_string(&q["tags"]).unwrap_or_else(|_| "[]".into()),
                    now()
                ],
            )
            .map_err(|e| e.to_string())?;
        }
    }

    if let Some(af) = set["audio_file"].as_str() {
        if let Some(src) = audio_source {
            if src.exists() {
                let _ = fs::copy(src, data_dir.join("media").join(af));
            }
        }
    }
    Ok(())
}

pub fn get_setting(conn: &Connection, key: &str) -> Option<String> {
    conn.query_row("SELECT value FROM settings WHERE key=?", params![key], |r| r.get(0)).optional().ok().flatten()
}

pub fn put_setting(conn: &Connection, key: &str, value: &str) {
    let _ = conn.execute("INSERT INTO settings(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value", params![key, value]);
}
