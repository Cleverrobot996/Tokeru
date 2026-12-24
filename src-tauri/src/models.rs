use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use serde_json::Value;

#[derive(Serialize, Clone)]
pub struct SetSummary {
    pub id: i64,
    pub title: String,
    pub subtitle: String,
    pub year: String,
    pub duration_minutes: i64,
    pub source: String,
    pub audio_file: Option<String>,
    pub description: String,
    pub question_count: i64,
    pub section_count: i64,
    pub total_points: i64,
    pub last_attempt_at: Option<String>,
    pub tags: Vec<String>,
    pub folder_id: Option<i64>,
}

#[derive(Serialize, Clone)]
pub struct TagInfo {
    pub name: String,
    pub set_count: i64,
    pub question_count: i64,
    /// 标签栏（学科/难度或自定义栏）；未归类时为空。
    pub group_id: Option<i64>,
    pub group_name: String,
    pub group_color: String,
}

#[derive(Serialize, Clone)]
pub struct QTypeInfo {
    pub qtype: String,
    pub count: i64,
}

#[derive(Serialize, Clone)]
pub struct TagGroup {
    pub id: i64,
    pub name: String,
    pub color: String,
    pub position: i64,
    pub tag_count: i64,
}

/// 一条「标签 → 标签栏」的整理建议；group 为空表示未归类。
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct TagSuggestion {
    pub tag: String,
    pub group: String,
}

#[derive(Serialize, Clone)]
pub struct Section {
    pub id: i64,
    pub set_id: i64,
    pub key: String,
    pub title: String,
    pub subtitle: String,
    pub kind: String,
    pub position: i64,
    pub audio_file: Option<String>,
    pub material_id: Option<i64>,
}

#[derive(Serialize, Clone)]
pub struct Material {
    pub id: i64,
    pub set_id: i64,
    pub key: String,
    pub title: String,
    pub content: String,
}

#[derive(Serialize, Deserialize, Clone, JsonSchema, Debug)]
pub struct OptionItem {
    pub key: String,
    pub text: String,
}

#[derive(Serialize, Clone)]
pub struct Question {
    pub id: i64,
    pub set_id: i64,
    pub section_id: i64,
    pub material_id: Option<i64>,
    pub number: i64,
    pub label: String,
    pub qtype: String,
    pub stem: String,
    pub options: Vec<OptionItem>,
    pub answer: Value,
    pub explanation: String,
    pub points: i64,
    pub position: i64,
    pub source: String,
    pub tags: Vec<String>,
    pub archived: bool,
}

#[derive(Serialize, Clone)]
pub struct AttemptQuestion {
    #[serde(flatten)]
    pub question: Question,
    pub answer_raw: String,
    pub is_correct: Option<i64>,
    pub score: Option<i64>,
    pub graded_by: Option<String>,
    /// AI 或自评留下的评语；自动判分时为空。
    pub comment: String,
}

#[derive(Serialize, Clone)]
pub struct SetDetail {
    #[serde(flatten)]
    pub summary: SetSummary,
    pub sections: Vec<Section>,
    pub materials: Vec<Material>,
    pub questions: Vec<Question>,
}

#[derive(Serialize, Clone)]
pub struct AttemptSummary {
    pub id: i64,
    pub set_id: Option<i64>,
    pub title: String,
    pub mode: String,
    pub status: String,
    pub started_at: String,
    pub finished_at: Option<String>,
    pub total_score: i64,
    pub max_score: i64,
    pub question_count: i64,
    pub answered_count: i64,
    /// 已作答但尚未判分的题数。
    pub pending_count: i64,
    /// 最近一次保存作答的时间（进行中练习用于排序与「续做」入口）。
    pub last_saved_at: Option<String>,
    /// 下单时写入的限时分钟数（0 表示不限时）。
    pub time_limit: i64,
    /// 持久化的倒计时截止时刻（Unix 毫秒，UTC）；不限时为 None。
    pub timer_deadline_ms: Option<i64>,
    /// 已作答且被判定为 0 分的题数，用于首页与记录摘要。
    pub zero_count: i64,
}

#[derive(Serialize, Clone)]
pub struct AttemptDetail {
    #[serde(flatten)]
    pub summary: AttemptSummary,
    pub question_ids: Vec<i64>,
    pub questions: Vec<AttemptQuestion>,
    pub sections: Vec<Section>,
    pub materials: Vec<Material>,
    pub time_limit: i64,
    /// 持久化的倒计时截止时刻（Unix 毫秒，UTC）；不限时为 None。
    pub timer_deadline_ms: Option<i64>,
    /// 本次练习里已经登记过错因的题目；用于区分「本次已登记」与「已在复练清单」。
    pub registered_mistake_ids: Vec<i64>,
    pub set: Option<SetSummary>,
}

#[derive(Serialize, Clone)]
pub struct AttemptTimer {
    pub time_limit: i64,
    pub timer_deadline_ms: Option<i64>,
}

#[derive(Serialize, Clone)]
pub struct RecordPage {
    pub total: i64,
    pub records: Vec<AttemptSummary>,
}

/// 首页待办概览：数量按全库状态统计，列表只带最近的条目，不受记录分页窗口影响。
#[derive(Serialize, Clone)]
pub struct HomeOverview {
    pub in_progress_count: i64,
    pub pending_attempt_count: i64,
    pub pending_question_count: i64,
    pub drafts: Vec<AttemptSummary>,
    pub pending_attempts: Vec<AttemptSummary>,
    pub recent_done: Vec<AttemptSummary>,
}

#[derive(Debug, Serialize, Clone)]
pub struct RestoreResult {
    pub missing_media: Vec<String>,
    pub restored_media: i64,
}

#[derive(Serialize, Clone)]
pub struct Mistake {
    pub id: i64,
    pub question_id: i64,
    pub question: Question,
    pub set_title: String,
    pub section_title: String,
    pub wrong_count: i64,
    pub correct_streak: i64,
    pub last_wrong_at: Option<String>,
    pub last_correct_at: Option<String>,
    pub status: String,
    pub origin: String,
    pub manual_added: bool,
    pub due_at: String,
    pub note: String,
}

#[derive(Deserialize, Default, Clone)]
pub struct BankFilters {
    pub set_id: Option<i64>,
    pub section_id: Option<i64>,
    pub qtype: Option<String>,
    pub qtypes: Option<Vec<String>>,
    pub tag: Option<String>,
    pub q: Option<String>,
    pub sort: Option<String>,
    pub archived: Option<String>,
    pub folder_id: Option<i64>,
    pub set_ids: Option<Vec<i64>>,
    pub tags: Option<Vec<String>>,
    pub limit: Option<i64>,
    pub offset: Option<i64>,
    /// 只取归属未分类（试卷未归档到文件夹）的题目。
    pub unfiled: Option<bool>,
    /// 只取指定题目 ID（用于跨页批量选中后的详情补全）。
    pub ids: Option<Vec<i64>>,
}

#[derive(Serialize, Clone)]
pub struct BankResult {
    pub total: i64,
    pub questions: Vec<Question>,
    /// 当前筛选条件命中的全部题目所属试卷（不受分页影响）。
    pub matched_set_ids: Vec<i64>,
}

#[derive(Serialize, Clone)]
pub struct Folder {
    pub id: i64,
    pub name: String,
    pub parent_id: Option<i64>,
    pub sort: i64,
    pub set_count: i64,
    pub question_count: i64,
    pub children: Vec<Folder>,
}

#[derive(Serialize, Clone)]
pub struct AppSettings {
    pub provider: String,
    pub model: String,
    pub base_url: String,
    pub thinking: bool,
    pub thinking_organize: bool,
    pub thinking_vision: bool,
    pub thinking_explain: bool,
    pub has_api_key: bool,
    pub custom_prompt: String,
    pub timer_presets: Vec<i64>,
    pub default_timer: i64,
    pub accent: String,
    pub theme: String,
    /// 多模态模型（自动分图）；留空时沿用 model。
    pub vision_model: String,
    /// 视觉模型端点；留空时沿用 base_url。
    pub vision_base_url: String,
}

#[derive(Serialize, Clone)]
pub struct AiResult {
    pub content: String,
    pub reasoning: String,
    pub model: String,
    pub cached: bool,
}

#[derive(Serialize, Clone)]
pub struct AiTestResult {
    pub ok: bool,
    pub model: String,
    pub elapsed_ms: i64,
    pub message: String,
}

/// 设置页「测试连接」和通用 AI 调用使用的临时配置。
/// 字段留空时回退到已保存设置；api_key 只在本次请求内使用，不落库。
#[derive(Deserialize, Clone, Default)]
#[serde(rename_all = "camelCase")]
pub struct AiConfigInput {
    pub base_url: String,
    pub model: String,
    pub api_key: Option<String>,
    pub provider: Option<String>,
    pub thinking: Option<bool>,
}

/// 一题的分值分配。question_id 是内部编辑定位题目的唯一依据；number 仅用于显示与旧调用兼容。
#[derive(Serialize, Deserialize, Clone)]
pub struct ScoreItem {
    #[serde(default)]
    pub question_id: Option<i64>,
    pub number: i64,
    pub points: i64,
    #[serde(default)]
    pub reason: String,
}

#[derive(Serialize, Clone)]
pub struct ScorePlanResult {
    pub total: i64,
    pub allocated: i64,
    pub items: Vec<ScoreItem>,
    pub model: String,
    pub note: String,
}

/// AI 对一道主观题的判分结果。
#[derive(Serialize, Clone)]
pub struct GradeItemResult {
    pub question_id: i64,
    pub number: i64,
    pub label: String,
    pub score: i64,
    pub max_score: i64,
    pub comment: String,
}

#[derive(Serialize, Clone)]
pub struct GradeAttemptResult {
    pub attempt_id: i64,
    pub graded: i64,
    pub total_score: i64,
    pub max_score: i64,
    pub model: String,
    pub items: Vec<GradeItemResult>,
    /// AI 未返回结果的题号；这些题保持原状态，可再次点判卷。
    pub missing: Vec<i64>,
    /// AI 已返回、但写入前发现已被手工评分或评分版本变化的题；保留现有评分。
    pub skipped: Vec<GradeSkippedItem>,
}

/// AI 判卷中因并发修改而跳过的题目，用于批次反馈。
#[derive(Serialize, Clone)]
pub struct GradeSkippedItem {
    pub question_id: i64,
    pub number: i64,
    pub label: String,
    pub reason: String,
}

/// 自动分图时发给视觉模型的题目概要。
#[derive(Deserialize, Clone)]
pub struct VisionQuestion {
    pub label: String,
    pub stem: String,
}

#[derive(Serialize, Clone)]
pub struct ClassifyItem {
    pub question_id: i64,
    pub number: i64,
    pub stem: String,
    pub current_type: String,
    pub proposed_type: String,
    pub proposed_tags: Vec<String>,
    pub duplicate_group: Option<String>,
    pub reason: String,
}

#[derive(Serialize, Clone)]
pub struct ImportPreview {
    pub title: String,
    pub set_tags: Vec<String>,
    pub folder: Option<String>,
    pub question_count: i64,
    pub questions: Vec<Question>,
    pub warnings: Vec<String>,
    /// 预览用的规范分区（id 为占位序号，set_id=0），供导入页展示分区结构。
    pub sections: Vec<Section>,
    /// 预览用的规范材料（同上）。
    pub materials: Vec<Material>,
}

#[derive(Serialize, Clone)]
pub struct ImportedBatch {
    pub batch_id: i64,
    pub set_id: i64,
    pub title: String,
}
