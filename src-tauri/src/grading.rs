use crate::models::{OptionItem, Question};
use serde_json::{json, Value};
use std::collections::HashSet;

pub struct Grade {
    pub is_correct: Option<i64>,
    pub score: i64,
    pub graded_by: String,
}

pub const QTYPE_LIST: [&str; 9] = [
    "choice_single", "choice_multi", "fill_blank", "cloze", "true_false",
    "short_answer", "writing", "dictation", "matching",
];

pub fn is_known_qtype(qtype: &str) -> bool {
    QTYPE_LIST.contains(&qtype)
}

pub fn is_subjective(qtype: &str) -> bool {
    matches!(qtype, "short_answer" | "writing" | "dictation")
}

pub fn is_choice_like(qtype: &str) -> bool {
    matches!(qtype, "choice_single" | "choice_multi" | "true_false" | "matching")
}

fn natural_norm(s: &str) -> String {
    s.to_lowercase()
        .chars()
        .map(|c| if c.is_alphanumeric() { c } else { ' ' })
        .collect::<String>()
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

/// 数学符号统一：全角标点、Unicode 减号/近似号/不等号/乘除号都换成同一种写法。
/// 这里只做字形归一，不删减号；大小写、空白和减号是否属于数学语义，由表达式判断与量值解析决定。
/// 普通英文复合词的连字符由 natural_norm 当作可忽略标点，数学路径不会再提前删掉它。
fn normalize_math_chars(s: &str) -> String {
    // 常见自然语言关系词先换成对应符号；只做同义替换，不把约等于、不等于、不约等于混为一谈。
    let spelled = s
        .replace("不约等于", "≉")
        .replace("大于或等于", "≥")
        .replace("小于或等于", "≤")
        .replace("大于等于", "≥")
        .replace("小于等于", "≤")
        .replace("约等于", "≈")
        .replace("不等于", "≠")
        .replace("不大于", "≤")
        .replace("不小于", "≥")
        .replace("大于", ">")
        .replace("小于", "<")
        .replace("等于", "=");
    let mut out = String::with_capacity(s.len());
    for original in spelled.chars() {
        let c = if ('！'..='～').contains(&original) { char::from_u32(original as u32 - 0xFEE0).unwrap_or(original) } else { original };
        let mapped = match c {
            '-' | '−' | '–' | '—' | '－' | '﹣' | '‒' | '‐' | '‑' | '⁃' => '-',
            '×' | '·' | '⋅' | '∙' | '∗' | '✕' | '✖' => '*',
            '÷' | '∕' | '⁄' => '/',
            '≤' | '≦' | '⩽' => {
                out.push_str("<=");
                continue;
            }
            '≥' | '≧' | '⩾' => {
                out.push_str(">=");
                continue;
            }
            // 只把真正等价的 ≠ 与 ASCII != 归一。≉（不约等于）、≢（不全等）保留各自语义。
            '≠' => {
                out.push_str("!=");
                continue;
            }
            '≈' | '≃' | '≅' | '∼' | '≒' | '≓' | '~' => {
                out.push_str("≈");
                continue;
            }
            '，' | '、' => ',',
            '。' => '.',
            other => other,
        };
        out.push(mapped);
    }
    out
}

/// 希腊字母也是数学变量；普通中文感叹句不因此被当成阶乘。
fn is_greek_letter(c: char) -> bool {
    matches!(c, '\u{0370}'..='\u{03FF}' | '\u{1F00}'..='\u{1FFF}')
}

fn is_math_variable_letter(c: char) -> bool {
    c.is_ascii_alphabetic() || is_greek_letter(c)
}

fn is_math_identifier_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || is_greek_letter(c)
}

/// 判断紧贴末尾的感叹号串是否是阶乘，而不是普通句子的感叹号。
/// 数字、拉丁/希腊变量、带数字或下标的变量和闭括号后的 `!`、`!!` 等全部属于数学语义；
/// 多字母英文单词（success!、Hello!!）后的感叹号仍视为句末标点。
fn trailing_exclamation_is_factorial(normalized: &str) -> bool {
    let trimmed = normalized.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, '.' | ',' | ';' | ':' | '?' | '"' | '“' | '”')
    });
    let Some(before_last_bang) = trimmed.strip_suffix('!') else {
        return false;
    };
    let before = before_last_bang.trim_end_matches('!').trim_end();
    let Some(prev) = before.chars().next_back() else {
        return false;
    };
    if prev.is_numeric() || matches!(prev, ')' | ']' | '}') {
        return true;
    }
    if !is_math_variable_letter(prev) {
        return false;
    }
    // 用归一化后的空白划词，不能跨过 "There are 2 cats!" 里的其他单词误认阶乘。
    let token: Vec<char> = before.chars().rev().take_while(|c| is_math_identifier_char(*c)).collect();
    token.len() == 1 || token.iter().any(|c| c.is_ascii_digit() || *c == '_')
}

/// 去掉空格并仅裁掉句尾标点。数字中间的小数点、负号、分数线和关系符全部保留。
fn strip_math_compact(s: &str) -> String {
    let normalized = normalize_math_chars(s);
    let factorial_tail = trailing_exclamation_is_factorial(&normalized);
    let mut t: Vec<char> = normalized.chars().filter(|c| !c.is_whitespace()).collect();
    while let Some(&last) = t.last() {
        let pop = match last {
            '.' | ',' | ';' | ':' | '?' | '，' | '、' | '。' => true,
            // 数字、变量和括号后的感叹号是阶乘；普通句子的感叹号仍按标点裁掉。
            '!' => !factorial_tail,
            '"' | '“' | '”' => true,
            _ => false,
        };
        if pop { t.pop(); } else { break; }
    }
    while let Some(&first) = t.first() {
        if matches!(first, '"' | '“' | '”') { t.remove(0); } else { break; }
    }
    t.into_iter().collect()
}

fn gcd(mut a: i128, mut b: i128) -> i128 {
    a = a.abs();
    b = b.abs();
    while b != 0 {
        let t = a % b;
        a = b;
        b = t;
    }
    if a == 0 { 1 } else { a }
}

fn reduce(num: i128, den: i128) -> Option<(i128, i128)> {
    if den == 0 {
        return None;
    }
    let sign = if den < 0 { -1 } else { 1 };
    let g = gcd(num, den);
    Some((num / g * sign, den / g * sign))
}

fn parse_decimal(s: &str) -> Option<(i128, i128)> {
    let t = s.trim();
    if t.is_empty() {
        return None;
    }
    let (neg, rest) = if let Some(r) = t.strip_prefix('-') {
        (true, r)
    } else if let Some(r) = t.strip_prefix('+') {
        (false, r)
    } else {
        (false, t)
    };
    if rest.is_empty() || rest == "." {
        return None;
    }
    let mut seen_dot = false;
    let mut digits = String::new();
    let mut frac = 0i32;
    for c in rest.chars() {
        if c == '.' {
            if seen_dot {
                return None;
            }
            seen_dot = true;
        } else if c.is_ascii_digit() {
            digits.push(c);
            if seen_dot {
                frac += 1;
            }
        } else {
            return None;
        }
    }
    if digits.is_empty() {
        return None;
    }
    let mut num: i128 = 0;
    for c in digits.chars() {
        num = num.checked_mul(10)?.checked_add((c as u8 - b'0') as i128)?;
    }
    let mut den: i128 = 1;
    for _ in 0..frac {
        den = den.checked_mul(10)?;
    }
    if neg {
        num = -num;
    }
    reduce(num, den)
}

/// 解析整数、小数、分数与百分比为精确有理数。1/2、0.5、50% 的值相同。
fn parse_rational(raw: &str) -> Option<(i128, i128)> {
    parse_rational_compact(&strip_math_compact(raw))
}

fn parse_rational_compact(t: &str) -> Option<(i128, i128)> {
    if t.is_empty() {
        return None;
    }
    let (body, percent) = if let Some(b) = t.strip_suffix('%') { (b, true) } else { (t, false) };
    if body.is_empty() {
        return None;
    }
    let value = if let Some((a, b)) = body.split_once('/') {
        if b.contains('/') {
            return None;
        }
        let (n, d) = parse_decimal(a)?;
        let (dn, dd) = parse_decimal(b)?;
        if dn == 0 {
            return None;
        }
        reduce(n.checked_mul(dd)?, d.checked_mul(dn)?)?
    } else {
        parse_decimal(body)?
    };
    if percent {
        reduce(value.0, value.1.checked_mul(100)?)
    } else {
        Some(value)
    }
}

/// 规范组合单位的边界：数值与单位之间的可选空格由 parse_quantity 丢弃；
/// 单位内部空白表示相乘，统一成 *，显式乘除幂号周围的空白则无意义。因此 m s → m*s，而 ms 仍是 ms。
fn canonical_unit(unit: &str) -> String {
    let mut out = String::new();
    let mut pending_space = false;
    for c in unit.trim().chars() {
        if c.is_whitespace() {
            pending_space = true;
            continue;
        }
        if matches!(c, '*' | '/' | '^') {
            out.push(c);
            pending_space = false;
            continue;
        }
        if pending_space {
            if let Some(last) = out.chars().next_back() {
                if !matches!(last, '*' | '/' | '^') {
                    out.push('*');
                }
            }
        }
        out.push(c);
        pending_space = false;
    }
    out
}

/// 解析“数值 + 单位”（-2 千克、0.5kg、1/2 米、50% 等）为精确有理数与规范化单位。
/// 只有纯数值才返回 None，由 parse_rational 负责；含运算符的算式不会被误拆成单位。
/// 保留归一后字符串的空白，避免把组合单位 1 m s 拼成 1 ms。
fn parse_quantity(raw: &str) -> Option<((i128, i128), String)> {
    let normalized = normalize_math_chars(raw);
    let trimmed = normalized.trim_end_matches(|c: char| {
        c.is_whitespace() || matches!(c, '.' | ',' | ';' | ':' | '?' | '"' | '“' | '”')
    });
    let compact_all: String = trimmed.chars().filter(|c| !c.is_whitespace()).collect();
    if compact_all.is_empty() || parse_rational_compact(&compact_all).is_some() {
        return None;
    }
    let bytes = trimmed.as_bytes();
    for end in (1..bytes.len()).rev() {
        if !trimmed.is_char_boundary(end) {
            continue;
        }
        let compact_prefix: String = trimmed[..end].chars().filter(|c| !c.is_whitespace()).collect();
        let Some(value) = parse_rational_compact(&compact_prefix) else { continue };
        let unit_raw = trimmed[end..].trim();
        let Some(first) = unit_raw.chars().next() else { continue };
        if first.is_numeric() || "+-*/^=<>%!,".contains(first) || matches!(first, '.' | ')' | ']' | '}' | ':' | ';') {
            continue;
        }
        if is_strong_math_symbol(first) {
            continue;
        }
        let unit = canonical_unit(unit_raw);
        if unit.is_empty() {
            continue;
        }
        return Some((value, unit));
    }
    None
}

fn is_strong_math_symbol(c: char) -> bool {
    "+*/^=<>%≈≠≤≥±∓√∞∝∈∉⊂⊃⊆⊇∪∩∑∏∫∂∇∠△⊥∥→⇒⇔≉≢≃≅∼≒≓".contains(c)
}

fn left_is_math_operand(chars: &[char], end: usize) -> bool {
    if end == 0 {
        return false;
    }
    let last = chars[end - 1];
    if last.is_numeric() || matches!(last, ')' | ']' | '}') {
        return true;
    }
    if !is_math_variable_letter(last) {
        return false;
    }
    let mut start = end - 1;
    while start > 0 && is_math_identifier_char(chars[start - 1]) {
        start -= 1;
    }
    let token = &chars[start..end];
    token.len() == 1 || token.iter().any(|c| c.is_ascii_digit() || *c == '_')
}

fn right_is_math_operand(chars: &[char], start: usize) -> bool {
    if start >= chars.len() {
        return false;
    }
    let first = chars[start];
    if first.is_numeric() || matches!(first, '(' | '[' | '{') {
        return true;
    }
    if !is_math_variable_letter(first) {
        return false;
    }
    let mut end = start + 1;
    while end < chars.len() && is_math_identifier_char(chars[end]) {
        end += 1;
    }
    let token = &chars[start..end];
    token.len() == 1 || token.iter().any(|c| c.is_ascii_digit() || *c == '_')
}

/// 判断减号是否属于数学运算，而非英文复合词里的普通连字符。
/// 单个变量/数字/括号作两侧操作数时按减法保留（x-y、α−β）；well-known、e-mail 仍是普通文字。
fn has_meaningful_minus(normalized: &str) -> bool {
    let chars: Vec<char> = normalized.chars().collect();
    for (i, &c) in chars.iter().enumerate() {
        if c != '-' {
            continue;
        }
        let mut left_end = i;
        while left_end > 0 && chars[left_end - 1].is_whitespace() {
            left_end -= 1;
        }
        let mut right_start = i + 1;
        while right_start < chars.len() && chars[right_start].is_whitespace() {
            right_start += 1;
        }
        if right_start >= chars.len() {
            continue;
        }
        // 行首一元负号（-x）与左括号后的负号。
        if left_end == 0 {
            if right_is_math_operand(&chars, right_start) {
                return true;
            }
            continue;
        }
        let left = chars[left_end - 1];
        if matches!(left, '(' | '[' | '{' | ',') {
            if right_is_math_operand(&chars, right_start) {
                return true;
            }
            continue;
        }
        if left_is_math_operand(&chars, left_end) && right_is_math_operand(&chars, right_start) {
            return true;
        }
    }
    false
}

/// 是否是需要保留数学语义的表达式。先判断表达式再比较，避免把 x=ab-cd 里的减号
/// 当成英文复合词连字符删掉；“1 千克”这类纯量值由 parse_quantity 单独处理。
fn is_math_expression(s: &str) -> bool {
    let t = normalize_math_chars(s);
    t.chars().any(is_strong_math_symbol) || trailing_exclamation_is_factorial(&t) || has_meaningful_minus(&t)
}

/// 填空 / 完形答案比较：
/// - 两边都是纯数字或百分比时按精确有理数值比较（1/2 = 0.5 = 50%，但 1/2 ≠ 1.2，2 ≠ -2）；
/// - 两边都是同单位数值时，数值按精确有理数比较，单位必须相同且保留组合单位边界（-2 千克 ≠ 2 千克，1 m s ≠ 1 ms）；
/// - 任一边是数学表达式时，保留正负号、等号/不等号/近似号/小数点、分数线、阶乘、大小写和希腊变量等语义，
///   只统一空格、全角与真正等价的 Unicode 写法；减号不按英文连字符折叠；
/// - 其他普通文字仍忽略大小写、标点与多余空白，但保留词内字符。
pub fn answers_match(expected: &str, actual: &str) -> bool {
    if let (Some(a), Some(b)) = (parse_rational(expected), parse_rational(actual)) {
        return a == b;
    }
    if let (Some((a, unit_a)), Some((b, unit_b))) = (parse_quantity(expected), parse_quantity(actual)) {
        return a == b && unit_a == unit_b;
    }
    if is_math_expression(expected) || is_math_expression(actual) {
        return strip_math_compact(expected) == strip_math_compact(actual);
    }
    // 只有双方都是普通文字时才宽松比较标点，避免把 "-2 千克" 与 "2 千克"、"x=1" 与 "x≈1" 折叠成同一个字符串。
    natural_norm(expected) == natural_norm(actual)
}

fn tf_token(raw: &str) -> Option<&'static str> {
    match raw.trim().to_lowercase().as_str() {
        "对" | "正确" | "√" | "✓" | "true" | "t" | "yes" | "是" | "1" => Some("T"),
        "错" | "错误" | "×" | "✗" | "false" | "f" | "no" | "否" | "0" => Some("F"),
        _ => None,
    }
}

/// 选项/判断题的单个答案归一化：判断题把中英文对错统一成 T/F，其余转大写。
pub fn normalize_choice_token(raw: &str, qtype: &str) -> String {
    if qtype == "true_false" {
        if let Some(v) = tf_token(raw) {
            return v.to_string();
        }
    }
    raw.trim().to_uppercase()
}

fn split_choice_ordered(raw: &str) -> Vec<String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Vec::new();
    }
    let mut out: Vec<String> = Vec::new();
    let mut push = |token: &str| {
        let token = token.trim_matches(|c: char| {
            matches!(c, '.' | '。' | '、' | ',' | '，' | ';' | '；' | ':' | '：' | '(' | ')' | '（' | '）')
        });
        if token.is_empty() {
            return;
        }
        if token.chars().all(|c| c.is_ascii_alphabetic()) && token.chars().count() > 1 {
            for ch in token.chars() {
                out.push(ch.to_ascii_uppercase().to_string());
            }
        } else {
            out.push(token.to_uppercase());
        }
    };
    if trimmed.chars().all(|c| c.is_ascii_alphabetic()) && trimmed.chars().count() > 1 {
        push(trimmed);
    } else {
        for part in trimmed.split(|c: char| matches!(c, ',' | '，' | ';' | '；' | '、') || c.is_whitespace()) {
            push(part);
        }
    }
    out
}

/// 把 "ACD"、"A,C"、"A、C"、"A C" 拆成独立选项；判断题保持单个 token。
/// 匹配题需要保留重复选项与先后顺序，请使用 tokens_for_choice / ordered_choice_tokens。
pub fn split_choice_tokens(raw: &str) -> Vec<String> {
    let mut out = split_choice_ordered(raw);
    let mut seen = HashSet::new();
    out.retain(|token| seen.insert(token.clone()));
    out
}

/// 保留顺序与重复项的分词；判断题必须整串归一化，不能按字母拆："true" 拆开会变成 T/R/U/E。
pub fn tokens_for_choice(raw: &str, qtype: &str) -> Vec<String> {
    if qtype == "true_false" {
        let token = normalize_choice_token(raw, qtype);
        return if token.is_empty() { Vec::new() } else { vec![token] };
    }
    split_choice_ordered(raw)
}

fn raw_answer_items(value: &Value) -> Vec<String> {
    match value {
        Value::Array(items) => items
            .iter()
            .map(|v| match v {
                Value::String(s) => s.clone(),
                Value::Bool(b) => if *b { "true".into() } else { "false".into() },
                Value::Number(n) => n.to_string(),
                other => other.to_string(),
            })
            .collect(),
        Value::String(s) => vec![s.clone()],
        Value::Bool(b) => vec![if *b { "true".into() } else { "false".into() }],
        Value::Number(n) => vec![n.to_string()],
        _ => Vec::new(),
    }
}

/// 按数组/分隔符顺序取答案 token（匹配题用；保留重复项）。
pub fn ordered_correct_tokens(value: &Value, qtype: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for item in raw_answer_items(value) {
        for token in tokens_for_choice(&item, qtype) {
            let normalized = normalize_choice_token(&token, qtype);
            if !normalized.is_empty() {
                out.push(normalized);
            }
        }
    }
    out
}

fn unique_sorted(mut tokens: Vec<String>) -> Vec<String> {
    tokens.sort();
    tokens.dedup();
    tokens
}

pub fn option_keys(qtype: &str, options: &[OptionItem]) -> Vec<String> {
    let mut keys: Vec<String> = options
        .iter()
        .map(|o| normalize_choice_token(&o.key, qtype))
        .filter(|k| !k.is_empty())
        .collect();
    if keys.is_empty() && qtype == "true_false" {
        keys = vec!["T".into(), "F".into()];
    }
    unique_sorted(keys)
}

fn accept_values(o: &serde_json::Map<String, Value>) -> Vec<String> {
    let list = o.get("accept").or_else(|| o.get("accepted")).or_else(|| o.get("correct"));
    match list {
        Some(Value::Array(a)) => a
            .iter()
            .filter_map(|v| match v {
                Value::String(s) => Some(s.clone()),
                Value::Number(n) => Some(n.to_string()),
                _ => None,
            })
            .collect(),
        Some(Value::String(s)) => vec![s.clone()],
        _ => vec![],
    }
}

/// 返回这道题答案定义的问题；None 表示有效。预览与判分共用这一套规则。
pub fn answer_problem(qtype: &str, options: &[OptionItem], answer: &Value) -> Option<String> {
    let Some(o) = answer.as_object() else {
        return Some("答案不是对象".into());
    };
    if is_choice_like(qtype) {
        let Some(correct) = o.get("correct") else {
            return Some("缺少 correct 字段".into());
        };
        let tokens = unique_sorted(ordered_correct_tokens(correct, qtype));
        if tokens.is_empty() {
            return Some("correct 为空或没有有效选项".into());
        }
        if qtype == "true_false" {
            if tokens.len() != 1 || !tokens.iter().all(|t| t == "T" || t == "F") {
                return Some("判断题答案必须恰好是 T 或 F".into());
            }
            return None;
        }
        let keys = option_keys(qtype, options);
        if keys.is_empty() {
            return Some("题目缺少选项".into());
        }
        if let Some(bad) = tokens.iter().find(|t| !keys.contains(t)) {
            return Some(format!("答案 {bad} 不在选项里"));
        }
        if qtype == "choice_single" && tokens.len() != 1 {
            return Some("单选题需要恰好 1 个正确选项".into());
        }
        None
    } else if matches!(qtype, "fill_blank" | "cloze") {
        let values = accept_values(o);
        if values.iter().all(|s| s.trim().is_empty()) {
            return Some("缺少可接受的答案（accept）".into());
        }
        None
    } else if is_subjective(qtype) {
        let has_ref = o.get("reference").and_then(Value::as_str).map(|s| !s.trim().is_empty()).unwrap_or(false);
        if !has_ref {
            return Some("缺少参考答案（reference）".into());
        }
        None
    } else {
        Some("未知识别题型".into())
    }
}

/// 选项题正确 token 列表：匹配题保留顺序和重复项；其余去重排序。
fn wanted_tokens(q: &Question) -> Vec<String> {
    let Some(o) = q.answer.as_object() else { return vec![] };
    let Some(correct) = o.get("correct") else { return vec![] };
    let tokens = ordered_correct_tokens(correct, &q.qtype);
    if q.qtype == "matching" {
        tokens
    } else {
        unique_sorted(tokens)
    }
}

pub fn grade_one(q: &Question, raw: &str) -> Grade {
    let text = raw.trim();
    if text.is_empty() {
        return Grade { is_correct: None, score: 0, graded_by: "unanswered".into() };
    }
    if is_choice_like(&q.qtype) {
        if answer_problem(&q.qtype, &q.options, &q.answer).is_some() {
            return Grade { is_correct: None, score: 0, graded_by: "pending".into() };
        }
        let wanted = wanted_tokens(q);
        let got_all: Vec<String> = tokens_for_choice(text, &q.qtype)
            .into_iter()
            .map(|t| normalize_choice_token(&t, &q.qtype))
            .filter(|t| !t.is_empty())
            .collect();
        let ok = if q.qtype == "matching" {
            // 逐空比较：多空匹配必须按空位顺序作答，重复选项也要保留。
            !wanted.is_empty() && wanted == got_all
        } else {
            let got = unique_sorted(got_all);
            !wanted.is_empty() && wanted == got
        };
        return Grade {
            is_correct: Some(if ok { 1 } else { 0 }),
            score: if ok { q.points } else { 0 },
            graded_by: if ok { "auto".into() } else { "wrong".into() },
        };
    }
    if matches!(q.qtype.as_str(), "fill_blank" | "cloze") {
        if answer_problem(&q.qtype, &q.options, &q.answer).is_some() {
            return Grade { is_correct: None, score: 0, graded_by: "pending".into() };
        }
        let wanted: Vec<String> = match q.answer.as_object() {
            Some(o) => accept_values(o).into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect(),
            None => vec![],
        };
        let ok = wanted.iter().any(|w| answers_match(w, text));
        return Grade {
            is_correct: Some(if ok { 1 } else { 0 }),
            score: if ok { q.points } else { 0 },
            graded_by: if ok { "auto".into() } else { "wrong".into() },
        };
    }
    if is_subjective(&q.qtype) {
        return Grade { is_correct: None, score: 0, graded_by: "pending".into() };
    }
    Grade { is_correct: None, score: 0, graded_by: "pending".into() }
}

fn join_tokens(tokens: &[String]) -> String {
    tokens.join(" / ")
}

/// 修改题型时把旧答案显式迁移到新题型的结构；有歧义时返回可读错误，绝不留下不可判的旧结构。
pub fn migrate_answer(old_qtype: &str, new_qtype: &str, options: &[OptionItem], answer: &Value) -> Result<Value, String> {
    if old_qtype == new_qtype {
        return Ok(answer.clone());
    }
    let o = answer.as_object().cloned().unwrap_or_default();
    let old_choice = if old_qtype == "true_false" || is_choice_like(old_qtype) {
        o.get("correct").map(|c| ordered_correct_tokens(c, old_qtype)).unwrap_or_default()
    } else {
        Vec::new()
    };
    let old_accepts: Vec<String> = if matches!(old_qtype, "fill_blank" | "cloze") {
        accept_values(&o).into_iter().map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
    } else {
        Vec::new()
    };
    let old_reference = o.get("reference").and_then(Value::as_str).map(str::trim).unwrap_or("").to_string();

    if is_choice_like(new_qtype) {
        let mut tokens: Vec<String> = if is_choice_like(old_qtype) {
            old_choice.clone()
        } else if matches!(old_qtype, "fill_blank" | "cloze") {
            if old_accepts.len() > 1 {
                return Err(format!(
                    "把填空/完形改为{}时，原题有 {} 种可接受答案，无法确定正确选项；请先编辑答案只保留正确选项。",
                    qtype_cn(new_qtype), old_accepts.len()
                ));
            }
            old_accepts.clone()
        } else if !old_reference.is_empty() {
            vec![old_reference.clone()]
        } else {
            return Err(format!("原题没有可用于转换为{}的答案，请先编辑答案。", qtype_cn(new_qtype)));
        };
        tokens = tokens.into_iter().map(|t| normalize_choice_token(&t, new_qtype)).filter(|t| !t.is_empty()).collect();
        tokens = unique_sorted(tokens);
        if new_qtype == "choice_single" && tokens.len() != 1 {
            return Err(format!(
                "改为单项选择需要恰好 1 个正确选项，原答案有 {} 个（{}）；请先编辑答案。",
                tokens.len(),
                join_tokens(&tokens)
            ));
        }
        if tokens.is_empty() {
            return Err(format!("改为{}后没有有效选项答案，请先编辑答案。", qtype_cn(new_qtype)));
        }
        let keys = option_keys(new_qtype, options);
        if new_qtype != "true_false" {
            if keys.is_empty() {
                return Err(format!("改为{}需要先为题目准备选项。", qtype_cn(new_qtype)));
            }
            if let Some(bad) = tokens.iter().find(|t| !keys.contains(t)) {
                return Err(format!(
                    "原答案 {} 不在新题型的选项里；请先编辑答案或选项后再改题型。",
                    bad
                ));
            }
        }
        let result = json!({ "kind": "choice", "correct": tokens });
        if let Some(p) = answer_problem(new_qtype, options, &result) {
            return Err(format!("迁移后的答案仍不合格：{p}"));
        }
        return Ok(result);
    } else if matches!(new_qtype, "fill_blank" | "cloze") {
        let accepts: Vec<String> = if matches!(old_qtype, "fill_blank" | "cloze") {
            old_accepts.clone()
        } else if is_choice_like(old_qtype) {
            old_choice.clone()
        } else if !old_reference.is_empty() {
            vec![old_reference.clone()]
        } else {
            return Err(format!("原题没有参考答案，无法改为{}；请先编辑答案填写可接受的答案。", qtype_cn(new_qtype)));
        };
        if accepts.is_empty() {
            return Err(format!("改为{}至少需要一个可接受的答案；请先编辑答案。", qtype_cn(new_qtype)));
        }
        let result = json!({ "kind": "text", "accept": accepts });
        if let Some(p) = answer_problem(new_qtype, options, &result) {
            return Err(format!("迁移后的答案仍不合格：{p}"));
        }
        return Ok(result);
    } else if is_subjective(new_qtype) {
        let reference = if is_subjective(old_qtype) {
            old_reference.clone()
        } else if is_choice_like(old_qtype) {
            join_tokens(&old_choice)
        } else {
            old_accepts.first().cloned().unwrap_or_default()
        };
        if reference.trim().is_empty() {
            return Err(format!("改为{}需要参考答案；请先编辑答案。", qtype_cn(new_qtype)));
        }
        let mut result = json!({ "kind": "reference", "reference": reference });
        if let Some(rubric) = o.get("rubric") {
            if let Some(obj) = result.as_object_mut() {
                obj.insert("rubric".into(), rubric.clone());
            }
        }
        if let Some(p) = answer_problem(new_qtype, options, &result) {
            return Err(format!("迁移后的答案仍不合格：{p}"));
        }
        return Ok(result);
    } else {
        return Err(format!("不支持的题型：{new_qtype}"));
    }
}

fn qtype_cn(qtype: &str) -> &'static str {
    match qtype {
        "choice_single" => "单项选择",
        "choice_multi" => "多项选择",
        "true_false" => "判断题",
        "matching" => "匹配题",
        "fill_blank" => "填空题",
        "cloze" => "完形填空",
        "short_answer" => "简答题",
        "writing" => "写作",
        "dictation" => "听写",
        _ => "该题型",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn question(qtype: &str, answer: Value) -> Question {
        Question {
            id: 1, set_id: 1, section_id: 1, material_id: None, number: 1, label: "1".into(),
            qtype: qtype.into(), stem: "stem".into(), options: Vec::new(), answer,
            explanation: String::new(), points: 5, position: 1, source: String::new(),
            tags: Vec::new(), archived: false,
        }
    }
    fn question_with_options(qtype: &str, answer: Value, keys: &[&str]) -> Question {
        let mut q = question(qtype, answer);
        q.options = keys.iter().map(|k| OptionItem { key: (*k).into(), text: (*k).into() }).collect();
        q
    }
    fn graded(answer: Value, raw: &str) -> Grade {
        graded_with(&["A", "B", "C", "D", "E"], answer, raw)
    }
    fn graded_with(keys: &[&str], answer: Value, raw: &str) -> Grade {
        let mut q = question("choice_multi", answer);
        q.options = keys.iter().map(|k| OptionItem { key: (*k).into(), text: (*k).into() }).collect();
        grade_one(&q, raw)
    }

    #[test]
    fn choice_multi_accepts_compact_and_split_answers() {
        assert_eq!(graded(json!({"kind":"choice","correct":["A","C","D"]}), "ACD").is_correct, Some(1));
        assert_eq!(graded(json!({"kind":"choice","correct":"ACD"}), "A,C,D").is_correct, Some(1));
        assert_eq!(graded(json!({"kind":"choice","correct":"A,C,D"}), "D、C、A").is_correct, Some(1));
        assert_eq!(graded(json!({"kind":"choice","correct":["A","C","D"]}), "ABD").is_correct, Some(0));
    }

    #[test]
    fn true_false_accepts_chinese_and_english() {
        for answer in ["对", "正确", "√", "true", "T", "YES"] {
            assert_eq!(grade_one(&question("true_false", json!({"correct":["T"]})), answer).is_correct, Some(1), "{answer} should be true");
        }
        for answer in ["错", "错误", "×", "false", "F", "no"] {
            assert_eq!(grade_one(&question("true_false", json!({"correct":"F"})), answer).is_correct, Some(1), "{answer} should be false");
        }
        assert_eq!(grade_one(&question("true_false", json!({"correct":["T"]})), "错").is_correct, Some(0));
    }

    #[test]
    fn matching_is_ordered_and_keeps_duplicates() {
        let mut q = question_with_options("matching", json!({"kind":"choice","correct":["B","D","A"]}), &["A","B","C","D"]);
        assert_eq!(grade_one(&q, "B,D,A").is_correct, Some(1));
        assert_eq!(grade_one(&q, "B D A").is_correct, Some(1));
        assert_eq!(grade_one(&q, "BDA").is_correct, Some(1));
        assert_eq!(grade_one(&q, "A,D,B").is_correct, Some(0));
        assert_eq!(grade_one(&q, "B,D").is_correct, Some(0));
        // 同一个选项可以填两次，重复项不能被去重吃掉
        q.answer = json!({"kind":"choice","correct":["A","A","B"]});
        assert_eq!(grade_one(&q, "A,A,B").is_correct, Some(1));
        assert_eq!(grade_one(&q, "A,B").is_correct, Some(0));
        assert_eq!(grade_one(&q, "A,B,A").is_correct, Some(0));
    }

    #[test]
    fn fill_blank_math_is_not_collapsed_by_punctuation() {
        let fill = |wanted: &str, got: &str| answers_match(wanted, got);
        assert!(!fill("-2", "2"));
        assert!(fill("-2", "－2"));
        assert!(fill("-2", "-2.0"));
        assert!(!fill("1/2", "1.2"));
        assert!(fill("1/2", "0.5"));
        assert!(fill("1/2", " 1 / 2 "));
        assert!(fill("50%", "0.5"));
        assert!(!fill("50%", "50"));
        assert!(!fill("2", "-2"));
        assert!(fill("2", "+2"));
        assert!(fill("x≥1", "x >= 1"));
        assert!(!fill("x>1", "X > 1"));
        assert!(!fill("x>1", "x<1"));
        assert!(fill("a success", "A success!"));
        assert!(fill("成功", "成功。"));
        assert!(!fill("success", "successful"));
        assert!(!fill("x+1", "x+2"));
    }

    #[test]
    fn fill_blank_math_with_units_and_relations_keeps_symbols() {
        let fill = |wanted: &str, got: &str| answers_match(wanted, got);
        // 同单位正负数：不能因为单位是中文或带了空格就抹掉负号。
        assert!(!fill("-2 千克", "2 千克"));
        assert!(!fill("2千克", "-2千克"));
        assert!(fill("-2 千克", "−2 千克"));
        assert!(fill("-2千克", "－2 千克"));
        assert!(fill("-2 千克", "-2.0千克"));
        assert!(fill("1/2 千克", "0.5 千克"));
        assert!(!fill("1/2 千克", "1.2 千克"));
        assert!(!fill("2 千克", "2 克"));
        assert!(fill("2 m³", "2m³"));
        assert!(fill("2 千克。", "2千克"));
        // 等号、近似号、不等号、不等关系必须是不同的语义。
        assert!(!fill("x=1", "x≈1"));
        assert!(!fill("x≈1", "x=1"));
        assert!(!fill("x=1", "X = 1"));
        assert!(!fill("x=1", "x=−1"));
        assert!(!fill("x≈1", "X ≃ 1"));
        assert!(fill("x≈1", "x ≈ 1"));
        assert!(fill("x≈1", "x~1"));
        assert!(fill("x≈1", "x约等于1"), "约等于是近似号的同义自然语言写法");
        assert!(fill("x约等于1", "x ≈ 1"));
        assert!(fill("x≠1", "x不等于1"));
        assert!(fill("x≥1", "x大于等于1"));
        assert!(fill("x≤1", "x不大于1"));
        assert!(fill("x≤1", "x小于或等于1"));
        assert!(!fill("x≈1", "x不等于1"));
        assert!(!fill("x≈1", "x大于1"));
        assert!(fill("x≠1", "x != 1"));
        assert!(!fill("x≠1", "x=1"));
        assert!(fill("x≤1", "x <= 1"));
        assert!(fill("x≤1", "x≦1"));
        assert!(fill("x≥1", "x⩾1"));
        assert!(!fill("x≥1", "x≤1"));
        assert!(!fill("x>1", "x≥1"));
        assert!(fill("2×3", "2*3"));
        assert!(fill("2÷4", "0.5"));
        assert!(!fill("2!","2"));
        // 普通文字仍宽松：大小写、句末标点、英文复合词连字符都不应被破坏。
        assert!(fill("A success!", "a success"));
        assert!(fill("There are 2 cats.", "there are 2 cats"));
        assert!(fill("well-known", "well known"));
        assert!(fill("e-mail", "e mail"));
        assert!(fill("x-y", "x - y"));
        assert!(!fill("x-y", "x y"));
        assert!(fill("你好—世界", "你好 世界"));
    }

    #[test]
    fn fill_blank_math_preserves_case_and_variable_factorial() {
        let fill = |wanted: &str, got: &str| answers_match(wanted, got);
        // 单位符号区分大小写：MPa（兆帕）与 mPa（毫帕）不能混为同一个答案。
        assert!(!fill("1 MPa", "1 mPa"));
        assert!(!fill("1 mPa", "1 MPa"));
        assert!(fill("1 MPa", "1.0 MPa"));
        assert!(fill("1 MPa", "１ MPa"));
        assert!(fill("1 mPa", "1.0mPa"));
        assert!(!fill("1 m", "1 M"));
        // 数学式和变量区分大小写，空白与全角/半角符号仍等价。
        assert!(fill("x=1", "x = 1"));
        assert!(!fill("x=1", "X=1"));
        assert!(!fill("x>1", "X>1"));
        assert!(!fill("x≈1", "X≈1"));
        // 数字、变量、带下标/数字变量和括号后的阶乘号必须保留。
        assert!(!fill("x!", "x"));
        assert!(!fill("x", "x!"));
        assert!(fill("x!", "x！"));
        assert!(fill("x!", "x !"));
        assert!(!fill("x!", "X!"));
        assert!(!fill("n!", "n"));
        assert!(fill("x_1!", "x_1！"));
        assert!(fill("x₂!", "x₂！"));
        assert!(fill("2!", "2！"));
        assert!(!fill("2!", "2"));
        assert!(fill("(x+1)!", "(x+1)！"));
        assert!(!fill("(x+1)!", "(x+1)"));
        assert!(fill("x!+1", "x! + 1"));
        // 普通英文句子的感叹号仍是末尾标点，大小写仍按原规则忽略。
        assert!(fill("A success!", "a success"));
        assert!(fill("Hello!", "hello"));
        assert!(fill("There are 2 cats!", "there are 2 cats"));
        assert!(fill("Version 2 works!", "version 2 works"));
        assert!(fill("好！", "好"));
    }

    #[test]
    fn fill_blank_math_preserves_subtraction_greek_double_factorial_relations_and_unit_boundaries() {
        let fill = |wanted: &str, got: &str| answers_match(wanted, got);
        // 数学式里的减号不能被英文复合词规则删掉；空白、全角/Unicode 减号写法仍等价。
        assert!(!fill("x=ab-cd", "x=abcd"));
        assert!(!fill("x=abcd", "x=ab-cd"));
        assert!(fill("x=ab-cd", "x = ab - cd"));
        assert!(fill("x=ab−cd", "x = ab - cd"));
        assert!(!fill("x=ab-cd", "x=ab*cd"));
        assert!(!fill("x=α−β", "x=αβ"));
        assert!(fill("x = α − β", "x=α−β"));
        assert!(fill("x=α−β", "x=α - β"));
        assert!(!fill("x=α−β", "x=α+β"));
        // 普通英文复合词仍宽松忽略连字符。
        assert!(fill("well-known", "well known"));
        assert!(fill("e-mail", "e mail"));
        assert!(fill("state-of-the-art", "state of the art"));
        // 希腊字母变量的阶乘及其等价全角写法。
        assert!(!fill("α!", "α"));
        assert!(!fill("α", "α!"));
        assert!(fill("α!", "α！"));
        assert!(fill("α !", "α!"));
        assert!(!fill("α!", "Α!"));
        assert!(!fill("α!", "α!!"));
        // 数字、变量、括号后的双阶乘不能再被当成句末感叹号整体裁掉。
        assert!(!fill("5!!", "5"));
        assert!(!fill("5", "5!!"));
        assert!(fill("5!!", "5！！"));
        assert!(fill("5！！", "5!!"));
        assert!(fill("5!!", "5 !!"));
        assert!(!fill("5!!", "5!"));
        assert!(!fill("x!!", "x"));
        assert!(fill("x!!", "x！！"));
        assert!(fill("(x+1)!!", "(x+1)！！"));
        // 不约等于 ≉ 与不等于 ≠ 是不同关系；≉ 的等价符号/文字写法仍匹配。
        assert!(!fill("x≉1", "x≠1"));
        assert!(!fill("x≠1", "x≉1"));
        assert!(fill("x≉1", "x ≉ 1"));
        assert!(fill("x≉1", "x不约等于1"));
        assert!(fill("x不约等于1", "x ≉ 1"));
        assert!(!fill("x≈1", "x≉1"));
        assert!(!fill("x≠1", "x≢1"));
        assert!(fill("x≠1", "x != 1"));
        // 组合单位的单位内空白表示相乘，不能和单个复合单位 ms 混同；数值与单位间空格仍可选。
        assert!(!fill("1 m s", "1 ms"));
        assert!(!fill("1 ms", "1 m s"));
        assert!(fill("1 m s", "1m s"));
        assert!(fill("1 m s", "1 m  s"));
        assert!(fill("1 m s", "1 m·s"));
        assert!(fill("1 m·s", "1 m s"));
        assert!(fill("1 m/s", "1 m / s"));
        assert!(fill("1 m s", "1 m s。"));
        assert!(!fill("1 m s", "2 m s"));
        assert!(!fill("1 m s", "1 m"));
        // 普通句末感叹号仍宽松忽略，包括多感叹号、含数字与中文句子。
        assert!(fill("A success!", "a success"));
        assert!(fill("Hello!!", "hello"));
        assert!(fill("There are 2 cats!!", "there are 2 cats"));
        assert!(fill("好！！", "好"));
    }

    #[test]
    fn cloze_uses_the_same_math_symbol_rules() {
        let q = question("cloze", json!({"kind":"text","accept":["x=ab-cd"]}));
        assert_eq!(grade_one(&q, "x=abcd").is_correct, Some(0));
        assert_eq!(grade_one(&q, "x = ab - cd").is_correct, Some(1));
        let q = question("cloze", json!({"kind":"text","accept":["1 m s"]}));
        assert_eq!(grade_one(&q, "1 ms").is_correct, Some(0));
        assert_eq!(grade_one(&q, "1 m·s").is_correct, Some(1));
    }

    #[test]
    fn missing_or_invalid_objective_answer_becomes_pending_not_wrong() {
        let q = question_with_options("choice_single", json!({}), &["A", "B"]);
        let g = grade_one(&q, "A");
        assert_eq!(g.is_correct, None);
        assert_eq!(g.graded_by, "pending");
        let q = question_with_options("choice_single", json!({"kind":"choice","correct":["Z"]}), &["A", "B"]);
        assert_eq!(grade_one(&q, "A").graded_by, "pending");
        let q = question_with_options("matching", json!({"kind":"choice","correct":[]}), &["A", "B"]);
        assert_eq!(grade_one(&q, "A").is_correct, None);
        let q = question("@bad", json!({}));
        assert_eq!(grade_one(&q, "x").graded_by, "pending");
    }

    #[test]
    fn unanswered_subjective_is_unanswered_not_pending() {
        let q = question("short_answer", json!({"kind":"reference","reference":"参考"}));
        let g = grade_one(&q, "   ");
        assert_eq!(g.is_correct, None);
        assert_eq!(g.graded_by, "unanswered");
        let g = grade_one(&q, "我的作答");
        assert_eq!(g.graded_by, "pending");
    }

    #[test]
    fn changing_type_migrates_or_refuses_ambiguity() {
        let opts = vec![
            OptionItem { key: "A".into(), text: "4".into() },
            OptionItem { key: "B".into(), text: "5".into() },
        ];
        let migrated = migrate_answer("short_answer", "fill_blank", &[], &json!({"kind":"reference","reference":"4"})).unwrap();
        assert_eq!(migrated["accept"], json!(["4"]));
        let q = question("fill_blank", migrated);
        assert_eq!(grade_one(&q, "4").is_correct, Some(1));
        assert_eq!(grade_one(&q, "5").is_correct, Some(0));

        // 多选 -> 单选：多个正确项有歧义，必须拒绝而不是留下错误结构
        let err = migrate_answer("choice_multi", "choice_single", &opts, &json!({"kind":"choice","correct":["A","B"]})).unwrap_err();
        assert!(err.contains("单项选择"));
        // 单选 -> 填空：确定可迁移
        let migrated = migrate_answer("choice_single", "fill_blank", &opts, &json!({"kind":"choice","correct":["A"]})).unwrap();
        assert_eq!(migrated["accept"], json!(["A"]));
        // 填空有多个可接受写法 -> 选择：有歧义，必须拒绝
        let err = migrate_answer("fill_blank", "choice_single", &opts, &json!({"kind":"text","accept":["A","a"]})).unwrap_err();
        assert!(err.contains("无法确定"));
        // 填空 -> 简答：保留参考答案
        let migrated = migrate_answer("fill_blank", "short_answer", &opts, &json!({"kind":"text","accept":["A","B"]})).unwrap();
        assert_eq!(migrated["reference"], "A");
    }
}
