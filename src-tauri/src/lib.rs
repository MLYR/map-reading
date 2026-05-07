use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::fs;
use std::time::Duration;
use tauri::{AppHandle, Manager};

const CONFIG_FILE_NAME: &str = "config.json";
const REQUEST_TIMEOUT_SECONDS: u64 = 60;

const SYSTEM_PROMPT: &str = r#"You are an expert prompt engineer for image generation.
Analyze the input image and return ONLY valid JSON with this exact schema:
{
  "zh": {
    "subject": "string",
    "scene": "string",
    "style": "string",
    "lighting": "string",
    "composition": "string",
    "camera": "string",
    "quality": "string",
    "negative": "string"
  },
  "en": {
    "subject": "string",
    "scene": "string",
    "style": "string",
    "lighting": "string",
    "composition": "string",
    "camera": "string",
    "quality": "string",
    "negative": "string"
  },
  "natural_en": "string",
  "natural_zh": "string"
}
Rules:
1) Output JSON only. No markdown, no comments.
2) Keep each field concise but useful.
3) "natural_en" must be directly usable as an image-generation prompt.
4) "negative" should include practical negative prompt terms.
"#;

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AppConfig {
    base_url: String,
    api_key: String,
    model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct AnalyzeImageInput {
    image_data_url: String,
    config: AppConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct StructuredPrompt {
    subject: String,
    scene: String,
    style: String,
    lighting: String,
    composition: String,
    camera: String,
    quality: String,
    negative: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
struct PromptResult {
    zh: StructuredPrompt,
    en: StructuredPrompt,
    natural_en: String,
    natural_zh: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
struct ConnectionResult {
    ok: bool,
    message: String,
}

#[derive(Debug, Clone, Copy)]
enum SchemaKind {
    ChatCompletions,
    Responses,
}

fn normalize_base_url(base_url: &str) -> String {
    base_url.trim().trim_end_matches('/').to_string()
}

fn build_base_candidates(base_url: &str) -> Vec<String> {
    let normalized = normalize_base_url(base_url);
    if normalized.is_empty() {
        return vec![];
    }
    if normalized.to_ascii_lowercase().ends_with("/v1") {
        vec![normalized]
    } else {
        vec![normalized.clone(), format!("{normalized}/v1")]
    }
}

fn looks_like_html(content_type: Option<&str>, body: &str) -> bool {
    if let Some(ct) = content_type {
        if ct.to_ascii_lowercase().contains("text/html") {
            return true;
        }
    }
    let trimmed = body.trim_start().to_ascii_lowercase();
    trimmed.starts_with("<!doctype html") || trimmed.starts_with("<html")
}

fn ensure_config_path(app: &AppHandle) -> Result<std::path::PathBuf, String> {
    let config_dir = app
        .path()
        .app_config_dir()
        .map_err(|e| format!("无法解析应用配置目录: {e}"))?;
    fs::create_dir_all(&config_dir).map_err(|e| format!("无法创建配置目录: {e}"))?;
    Ok(config_dir.join(CONFIG_FILE_NAME))
}

fn validate_config(config: &AppConfig) -> Result<(), String> {
    if config.base_url.trim().is_empty() {
        return Err("Base URL 不能为空。".to_string());
    }
    if config.api_key.trim().is_empty() {
        return Err("API Key 不能为空。".to_string());
    }
    if config.model.trim().is_empty() {
        return Err("Model 不能为空。".to_string());
    }
    Ok(())
}

fn reqwest_client() -> Result<reqwest::Client, String> {
    reqwest::Client::builder()
        .timeout(Duration::from_secs(REQUEST_TIMEOUT_SECONDS))
        .build()
        .map_err(|e| format!("创建 HTTP 客户端失败: {e}"))
}

async fn try_chat_completions(
    client: &reqwest::Client,
    base_url: &str,
    config: &AppConfig,
    messages: &Value,
) -> Result<(reqwest::StatusCode, String, Option<String>, String), String> {
    let url = format!("{base_url}/chat/completions");
    let body = json!({
        "model": config.model,
        "messages": messages,
        "temperature": 0.35,
        "response_format": { "type": "json_object" }
    });

    let response = client
        .post(&url)
        .bearer_auth(config.api_key.trim())
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("请求失败，请检查网络或 Base URL: {e}"))?;

    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let raw_text = response
        .text()
        .await
        .map_err(|e| format!("读取 AI 响应失败: {e}"))?;
    Ok((status, raw_text, content_type, url))
}

async fn try_responses(
    client: &reqwest::Client,
    base_url: &str,
    config: &AppConfig,
    messages: &Value,
) -> Result<(reqwest::StatusCode, String, Option<String>, String), String> {
    let url = format!("{base_url}/responses");
    let body = json!({
        "model": config.model,
        "input": messages,
        "text": {
            "format": {
                "type": "json_object"
            }
        },
        "temperature": 0.35
    });

    let response = client
        .post(&url)
        .bearer_auth(config.api_key.trim())
        .json(&body)
        .send()
        .await
        .map_err(|e| format!("请求失败，请检查网络或 Base URL: {e}"))?;

    let status = response.status();
    let content_type = response
        .headers()
        .get(reqwest::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .map(|s| s.to_string());
    let raw_text = response
        .text()
        .await
        .map_err(|e| format!("读取 AI 响应失败: {e}"))?;
    Ok((status, raw_text, content_type, url))
}

fn extract_message_content_chat(root: &Value) -> Result<String, String> {
    let message = root
        .get("choices")
        .and_then(Value::as_array)
        .and_then(|choices| choices.first())
        .and_then(|item| item.get("message"))
        .ok_or_else(|| "Chat Completions 响应缺少 choices[0].message".to_string())?;

    if let Some(content) = message.get("content").and_then(Value::as_str) {
        return Ok(content.to_string());
    }

    if let Some(content_arr) = message.get("content").and_then(Value::as_array) {
        let mut merged = String::new();
        for block in content_arr {
            if let Some(text) = block.get("text").and_then(Value::as_str) {
                merged.push_str(text);
            }
        }
        if !merged.trim().is_empty() {
            return Ok(merged);
        }
    }

    Err("Chat Completions 响应缺少可用 content".to_string())
}

fn extract_message_content_responses(root: &Value) -> Result<String, String> {
    if let Some(output_text) = root.get("output_text").and_then(Value::as_str) {
        if !output_text.trim().is_empty() {
            return Ok(output_text.to_string());
        }
    }

    if let Some(output) = root.get("output").and_then(Value::as_array) {
        let mut merged = String::new();
        for item in output {
            if let Some(content) = item.get("content").and_then(Value::as_array) {
                for block in content {
                    if let Some(text) = block.get("text").and_then(Value::as_str) {
                        merged.push_str(text);
                    }
                }
            }
        }
        if !merged.trim().is_empty() {
            return Ok(merged);
        }
    }

    Err("Responses API 返回中未找到可用文本".to_string())
}

async fn post_text_auto_inner(config: &AppConfig, messages: Value) -> Result<String, String> {
    let client = reqwest_client()?;
    let base_candidates = build_base_candidates(&config.base_url);
    if base_candidates.is_empty() {
        return Err("Base URL 不能为空。".to_string());
    }

    let mut tried_urls: Vec<String> = Vec::new();
    let mut last_error = String::new();

    for base in base_candidates {
        for schema in [SchemaKind::Responses, SchemaKind::ChatCompletions] {
            let (status, raw_text, content_type, url) = match schema {
                SchemaKind::Responses => try_responses(&client, &base, config, &messages).await?,
                SchemaKind::ChatCompletions => {
                    try_chat_completions(&client, &base, config, &messages).await?
                }
            };
            tried_urls.push(url.clone());

            if looks_like_html(content_type.as_deref(), &raw_text) {
                return Err(format!(
                    "当前 Base URL 返回的是网页，不是 OpenAI 接口。请填写 API 网关地址（通常含 /v1）。已尝试: {}",
                    tried_urls.join(", ")
                ));
            }

            if !status.is_success() {
                last_error = format!(
                    "接口返回错误 {status}，URL: {url}，响应片段: {}",
                    raw_text.chars().take(220).collect::<String>()
                );
                continue;
            }

            let response_json: Value = serde_json::from_str(&raw_text)
                .map_err(|e| format!("AI 响应不是合法 JSON: {e}"))?;

            let content = match schema {
                SchemaKind::Responses => extract_message_content_responses(&response_json)?,
                SchemaKind::ChatCompletions => extract_message_content_chat(&response_json)?,
            };

            return Ok(content);
        }
    }

    if last_error.is_empty() {
        Err("上游接口调用失败，请检查 Base URL / API Key / Model。".to_string())
    } else {
        Err(format!(
            "上游接口调用失败，请检查 Base URL / API Key / Model。详情: {last_error}"
        ))
    }
}

fn strip_markdown_fence(input: &str) -> String {
    let trimmed = input.trim();
    if !trimmed.starts_with("```") {
        return trimmed.to_string();
    }

    let lines: Vec<&str> = trimmed.lines().collect();
    if lines.len() < 3 {
        return trimmed.to_string();
    }

    let start = 1;
    let mut end = lines.len();
    if lines
        .last()
        .is_some_and(|last| last.trim_start().starts_with("```"))
    {
        end -= 1;
    }
    lines[start..end].join("\n").trim().to_string()
}

fn extract_json_like(input: &str) -> Option<String> {
    let start = input.find('{')?;
    let end = input.rfind('}')?;
    if end <= start {
        return None;
    }
    Some(input[start..=end].to_string())
}

fn parse_prompt_result(raw: &str) -> Result<PromptResult, String> {
    let unwrapped = strip_markdown_fence(raw);
    if let Ok(parsed) = serde_json::from_str::<PromptResult>(&unwrapped) {
        return Ok(parsed);
    }

    if let Some(candidate) = extract_json_like(&unwrapped) {
        if let Ok(parsed) = serde_json::from_str::<PromptResult>(&candidate) {
            return Ok(parsed);
        }
    }

    Err("模型返回格式不符合预期 JSON schema。".to_string())
}

async fn repair_prompt_json(config: &AppConfig, invalid_content: &str) -> Result<PromptResult, String> {
    let repair_messages = json!([
        {
            "role": "system",
            "content": "You fix malformed JSON. Return only valid JSON that exactly follows the target schema."
        },
        {
            "role": "user",
            "content": format!(
                "Fix this output into valid JSON with exact schema keys zh/en/natural_en/natural_zh and zh/en each containing subject,scene,style,lighting,composition,camera,quality,negative:\n{}",
                invalid_content
            )
        }
    ]);

    let repaired = post_text_auto_inner(config, repair_messages).await?;
    parse_prompt_result(&repaired)
}

#[tauri::command]
fn load_config(app: AppHandle) -> Result<Option<AppConfig>, String> {
    let path = ensure_config_path(&app)?;
    if !path.exists() {
        return Ok(None);
    }

    let raw = fs::read_to_string(path).map_err(|e| format!("读取配置失败: {e}"))?;
    let config = serde_json::from_str::<AppConfig>(&raw)
        .map_err(|e| format!("配置文件格式错误: {e}"))?;
    Ok(Some(config))
}

#[tauri::command]
fn save_config(app: AppHandle, config: AppConfig) -> Result<(), String> {
    validate_config(&config)?;
    let path = ensure_config_path(&app)?;
    let raw =
        serde_json::to_string_pretty(&config).map_err(|e| format!("配置序列化失败: {e}"))?;
    fs::write(path, raw).map_err(|e| format!("写入配置失败: {e}"))?;
    Ok(())
}

#[tauri::command]
async fn post_text_auto(config: AppConfig, messages: Value) -> Result<String, String> {
    validate_config(&config)?;
    post_text_auto_inner(&config, messages).await
}

#[tauri::command]
async fn test_connection(config: AppConfig) -> Result<ConnectionResult, String> {
    validate_config(&config)?;
    let messages = json!([
        { "role": "system", "content": "You are a concise assistant." },
        { "role": "user", "content": "Return exactly: ok" }
    ]);

    let content = post_text_auto_inner(&config, messages).await?;
    let ok = content.to_lowercase().contains("ok");

    Ok(ConnectionResult {
        ok,
        message: if ok {
            "连接成功".to_string()
        } else {
            format!("连接已建立，但返回内容异常: {content}")
        },
    })
}

#[tauri::command]
async fn analyze_image(input: AnalyzeImageInput) -> Result<PromptResult, String> {
    validate_config(&input.config)?;
    if !input.image_data_url.starts_with("data:image/") {
        return Err("图片数据无效，请重新粘贴或上传。".to_string());
    }

    let messages = json!([
        { "role": "system", "content": SYSTEM_PROMPT },
        {
            "role": "user",
            "content": [
                { "type": "text", "text": "Please analyze this image and produce bilingual prompt output in the required JSON schema." },
                { "type": "image_url", "image_url": { "url": input.image_data_url } }
            ]
        }
    ]);

    let raw = post_text_auto_inner(&input.config, messages).await?;
    match parse_prompt_result(&raw) {
        Ok(parsed) => Ok(parsed),
        Err(_) => repair_prompt_json(&input.config, &raw).await,
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .invoke_handler(tauri::generate_handler![
            load_config,
            save_config,
            post_text_auto,
            test_connection,
            analyze_image
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}
