import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Analytics } from "@vercel/analytics/react";
import "./App.css";

declare global {
  interface Window {
    __TAURI_INTERNALS__?: {
      invoke?: unknown;
    };
  }
}

type StructuredPrompt = {
  subject: string;
  scene: string;
  style: string;
  lighting: string;
  composition: string;
  camera: string;
  quality: string;
  negative: string;
};

type PromptResult = {
  zh: StructuredPrompt;
  en: StructuredPrompt;
  natural_en: string;
  natural_zh: string;
};

type AppConfig = {
  baseUrl: string;
  apiKey: string;
  model: string;
};

type ConnectionResult = {
  ok: boolean;
  message: string;
};

type ProxyPayload = {
  schema: "chat_completions" | "responses";
  rawText: string;
};

const DEFAULT_CONFIG: AppConfig = {
  baseUrl: "https://api.openai.com/v1",
  apiKey: "",
  model: "gpt-4.1-mini",
};

const ACCEPTED_IMAGE_TYPES = ["image/png", "image/jpeg", "image/webp"];
const WEB_CONFIG_STORAGE_KEY = "image_prompt_extractor_config";

const FIELD_LABELS: Array<{ key: keyof StructuredPrompt; label: string }> = [
  { key: "subject", label: "主体 / Subject" },
  { key: "scene", label: "场景 / Scene" },
  { key: "style", label: "风格 / Style" },
  { key: "lighting", label: "光线 / Lighting" },
  { key: "composition", label: "构图 / Composition" },
  { key: "camera", label: "镜头 / Camera" },
  { key: "quality", label: "质量 / Quality" },
  { key: "negative", label: "负面词 / Negative" },
];

async function imageFileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.readAsDataURL(file);
  });
}

async function compressDataUrl(dataUrl: string, maxSide = 2048): Promise<string> {
  return new Promise((resolve, reject) => {
    const image = new Image();
    image.onload = () => {
      const width = image.width;
      const height = image.height;
      const largest = Math.max(width, height);
      if (largest <= maxSide) {
        resolve(dataUrl);
        return;
      }

      const scale = maxSide / largest;
      const targetWidth = Math.round(width * scale);
      const targetHeight = Math.round(height * scale);
      const canvas = document.createElement("canvas");
      canvas.width = targetWidth;
      canvas.height = targetHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        reject(new Error("无法初始化图片压缩画布"));
        return;
      }

      ctx.drawImage(image, 0, 0, targetWidth, targetHeight);
      resolve(canvas.toDataURL("image/jpeg", 0.92));
    };
    image.onerror = () => reject(new Error("图片解码失败"));
    image.src = dataUrl;
  });
}

function buildStructuredText(title: string, prompt: StructuredPrompt): string {
  return [`[${title}]`, ...FIELD_LABELS.map((f) => `${f.label}: ${prompt[f.key]}`)].join("\n");
}

function buildNaturalText(result: PromptResult): string {
  return [
    "[Natural Prompt - English]",
    result.natural_en,
    "",
    "[中文说明]",
    result.natural_zh,
  ].join("\n");
}

function isTauriRuntime(): boolean {
  return typeof window !== "undefined" && Boolean(window.__TAURI_INTERNALS__?.invoke);
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.trim().replace(/\/+$/, "");
}

function stripMarkdownFence(input: string): string {
  const trimmed = input.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  const lines = trimmed.split("\n");
  if (lines.length < 3) return trimmed;
  const start = 1;
  const end = lines[lines.length - 1].trimStart().startsWith("```") ? lines.length - 1 : lines.length;
  return lines.slice(start, end).join("\n").trim();
}

function extractJsonLike(input: string): string | null {
  const start = input.indexOf("{");
  const end = input.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  return input.slice(start, end + 1);
}

function parsePromptResult(raw: string): PromptResult {
  const cleaned = stripMarkdownFence(raw);
  try {
    return JSON.parse(cleaned) as PromptResult;
  } catch {
    const candidate = extractJsonLike(cleaned);
    if (candidate) {
      return JSON.parse(candidate) as PromptResult;
    }
    throw new Error("模型返回格式不符合预期 JSON");
  }
}

function extractTextFromResponses(root: unknown): string {
  const obj = root as Record<string, unknown>;
  if (typeof obj.output_text === "string" && obj.output_text.trim()) {
    return obj.output_text;
  }

  const output = obj.output;
  if (Array.isArray(output)) {
    const parts: string[] = [];
    for (const item of output) {
      const content = (item as { content?: unknown }).content;
      if (Array.isArray(content)) {
        for (const block of content) {
          const b = block as { text?: unknown; type?: unknown };
          if (typeof b.text === "string" && b.text.trim()) {
            parts.push(b.text);
          }
        }
      }
    }
    const merged = parts.join("").trim();
    if (merged) return merged;
  }

  throw new Error("Responses API 返回中未找到可用文本");
}

function extractTextFromChatCompletions(root: unknown): string {
  const obj = root as {
    choices?: Array<{ message?: { content?: string | Array<{ text?: string }> } }>;
  };
  const message = obj.choices?.[0]?.message;
  if (!message) {
    throw new Error("Chat Completions 响应缺少 choices[0].message");
  }
  if (typeof message.content === "string") {
    return message.content;
  }
  if (Array.isArray(message.content)) {
    const merged = message.content.map((b) => b.text ?? "").join("").trim();
    if (merged) return merged;
  }
  throw new Error("Chat Completions 响应缺少可用 content");
}

async function postTextWithAutoSchema(config: AppConfig, messages: unknown): Promise<string> {
  if (isTauriRuntime()) {
    const raw = await invoke<string>("post_text_auto", { config, messages });
    return raw;
  }

  const response = await fetch("/__proxy/ai", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      baseUrl: normalizeBaseUrl(config.baseUrl),
      apiKey: config.apiKey,
      model: config.model,
      messages,
    }),
  });

  const rawText = await response.text();
  if (!response.ok) {
    throw new Error(rawText || `请求失败: ${response.status}`);
  }

  let payload: ProxyPayload;
  try {
    payload = JSON.parse(rawText) as ProxyPayload;
  } catch {
    throw new Error(`代理返回了非 JSON 内容: ${rawText.slice(0, 180)}`);
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(payload.rawText);
  } catch {
    throw new Error(`上游返回了非 JSON 内容: ${payload.rawText.slice(0, 180)}`);
  }

  if (payload.schema === "responses") {
    return extractTextFromResponses(parsed);
  }
  return extractTextFromChatCompletions(parsed);
}

async function analyzeImageInWebMode(imageDataUrl: string, config: AppConfig): Promise<PromptResult> {
  const systemPrompt =
    'You are an expert prompt engineer for image generation. Return only valid JSON with schema: {"zh":{"subject":"","scene":"","style":"","lighting":"","composition":"","camera":"","quality":"","negative":""},"en":{"subject":"","scene":"","style":"","lighting":"","composition":"","camera":"","quality":"","negative":""},"natural_en":"","natural_zh":""}.';

  const messages = [
    { role: "system", content: systemPrompt },
    {
      role: "user",
      content: [
        { type: "text", text: "Analyze this image and output bilingual prompts in required JSON schema." },
        { type: "image_url", image_url: { url: imageDataUrl } },
      ],
    },
  ];

  const first = await postTextWithAutoSchema(config, messages);
  try {
    return parsePromptResult(first);
  } catch {
    const repairMessages = [
      {
        role: "system",
        content: "You fix malformed JSON. Return valid JSON only with keys zh,en,natural_en,natural_zh.",
      },
      {
        role: "user",
        content:
          "Fix this into valid JSON. zh/en fields must contain subject,scene,style,lighting,composition,camera,quality,negative:\n" +
          first,
      },
    ];
    const repaired = await postTextWithAutoSchema(config, repairMessages);
    return parsePromptResult(repaired);
  }
}

function App() {
  const [config, setConfig] = useState<AppConfig>(DEFAULT_CONFIG);
  const [status, setStatus] = useState("就绪");
  const [imageDataUrl, setImageDataUrl] = useState("");
  const [imageName, setImageName] = useState("");
  const [dragging, setDragging] = useState(false);
  const [loadingAnalyze, setLoadingAnalyze] = useState(false);
  const [loadingTest, setLoadingTest] = useState(false);
  const [result, setResult] = useState<PromptResult | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    const bootstrap = async () => {
      try {
        let loaded: AppConfig | null = null;
        if (isTauriRuntime()) {
          loaded = await invoke<AppConfig | null>("load_config");
        } else {
          const raw = localStorage.getItem(WEB_CONFIG_STORAGE_KEY);
          loaded = raw ? (JSON.parse(raw) as AppConfig) : null;
        }
        if (loaded) {
          setConfig(loaded);
          setStatus(isTauriRuntime() ? "已加载本地配置" : "已加载浏览器本地配置");
        }
      } catch (error) {
        setStatus(`加载配置失败: ${String(error)}`);
      }
    };
    void bootstrap();
  }, []);

  useEffect(() => {
    const onPaste = async (event: ClipboardEvent) => {
      const items = event.clipboardData?.items;
      if (!items || items.length === 0) return;

      const imageItem = Array.from(items).find((item) =>
        ACCEPTED_IMAGE_TYPES.includes(item.type),
      );
      if (!imageItem) {
        setStatus("剪贴板里没有可用图片（支持 png/jpg/webp）");
        return;
      }

      const file = imageItem.getAsFile();
      if (!file) {
        setStatus("无法读取剪贴板图片");
        return;
      }

      event.preventDefault();
      await handleFileImport(file, "clipboard-image");
    };

    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, []);

  const hasImage = useMemo(() => Boolean(imageDataUrl), [imageDataUrl]);

  async function handleFileImport(file: File, fallbackName: string) {
    if (!ACCEPTED_IMAGE_TYPES.includes(file.type)) {
      setStatus("仅支持 png / jpg / webp 图片");
      return;
    }
    try {
      setStatus("正在处理图片...");
      const rawData = await imageFileToDataUrl(file);
      const compressed = await compressDataUrl(rawData, 2048);
      setImageDataUrl(compressed);
      setImageName(file.name || fallbackName);
      setResult(null);
      setStatus("图片已导入，可开始分析");
    } catch (error) {
      setStatus(`图片导入失败: ${String(error)}`);
    }
  }

  async function onPickImage(event: React.ChangeEvent<HTMLInputElement>) {
    const file = event.target.files?.[0];
    if (!file) return;
    await handleFileImport(file, "uploaded-image");
    event.currentTarget.value = "";
  }

  async function onDrop(event: React.DragEvent<HTMLDivElement>) {
    event.preventDefault();
    setDragging(false);
    const file = event.dataTransfer.files?.[0];
    if (!file) {
      setStatus("未检测到拖入文件");
      return;
    }
    await handleFileImport(file, "dropped-image");
  }

  async function onSaveConfig() {
    try {
      if (isTauriRuntime()) {
        await invoke("save_config", { config });
        setStatus("配置已保存");
      } else {
        localStorage.setItem(WEB_CONFIG_STORAGE_KEY, JSON.stringify(config));
        setStatus("配置已保存到浏览器 localStorage");
      }
    } catch (error) {
      setStatus(`保存配置失败: ${String(error)}`);
    }
  }

  async function onTestConnection() {
    setLoadingTest(true);
    try {
      let response: ConnectionResult;
      if (isTauriRuntime()) {
        response = await invoke<ConnectionResult>("test_connection", { config });
      } else {
        const content = await postTextWithAutoSchema(config, [
          { role: "system", content: "You are a concise assistant." },
          { role: "user", content: "Return exactly: ok" },
        ]);
        const ok = content.toLowerCase().includes("ok");
        response = { ok, message: ok ? "连接成功" : `连接已建立，但返回异常: ${content}` };
      }
      setStatus(response.message);
    } catch (error) {
      setStatus(`连接测试失败: ${String(error)}`);
    } finally {
      setLoadingTest(false);
    }
  }

  async function onAnalyze() {
    if (!hasImage) {
      setStatus("请先上传、拖拽或 Ctrl+V 粘贴图片");
      return;
    }

    setLoadingAnalyze(true);
    setStatus("AI 分析中...");
    try {
      const response = isTauriRuntime()
        ? await invoke<PromptResult>("analyze_image", { input: { imageDataUrl, config } })
        : await analyzeImageInWebMode(imageDataUrl, config);
      setResult(response);
      setStatus("分析完成");
    } catch (error) {
      setStatus(`分析失败: ${String(error)}`);
    } finally {
      setLoadingAnalyze(false);
    }
  }

  async function copyText(text: string, label: string) {
    try {
      await navigator.clipboard.writeText(text);
      setStatus(`${label} 已复制`);
    } catch {
      setStatus(`复制失败，请手动复制 ${label}`);
    }
  }

  return (
    <>
    <main className="app-shell">
      <header className="app-header">
        <h1>Image Prompt Extractor</h1>
        <p>上传 / 拖拽 / Ctrl+V 粘贴截图，自动生成中英双语提示词</p>
      </header>

      <section className="app-grid">
        <article className="panel input-panel">
          <h2>图片输入</h2>
          <div
            className={`dropzone ${dragging ? "dragging" : ""}`}
            onDragOver={(e) => {
              e.preventDefault();
              setDragging(true);
            }}
            onDragLeave={() => setDragging(false)}
            onDrop={onDrop}
          >
            {imageDataUrl ? (
              <img src={imageDataUrl} alt="preview" className="preview-image" />
            ) : (
              <div className="placeholder">
                <span>拖拽图片到这里，或使用 Ctrl+V 粘贴截图</span>
              </div>
            )}
          </div>

          <div className="row-actions">
            <button type="button" onClick={() => fileInputRef.current?.click()} className="btn">
              选择图片
            </button>
            <button
              type="button"
              onClick={onAnalyze}
              className="btn primary"
              disabled={loadingAnalyze}
            >
              {loadingAnalyze ? "分析中..." : "开始分析"}
            </button>
          </div>

          <input
            ref={fileInputRef}
            type="file"
            accept=".png,.jpg,.jpeg,.webp,image/png,image/jpeg,image/webp"
            onChange={onPickImage}
            className="hidden-input"
          />

          <p className="meta">当前图片: {imageName || "未选择"}</p>
          <p className="status">{status}</p>
        </article>

        <article className="panel result-panel">
          <div className="result-head">
            <h2>分析结果</h2>
            {result && (
              <div className="row-actions">
                <button
                  type="button"
                  className="btn"
                  onClick={() => {
                    const text = [
                      buildStructuredText("中文结构化", result.zh),
                      "",
                      buildStructuredText("English Structured", result.en),
                    ].join("\n");
                    void copyText(text, "结构化提示词");
                  }}
                >
                  复制结构化
                </button>
                <button
                  type="button"
                  className="btn"
                  onClick={() => void copyText(buildNaturalText(result), "自然语言提示词")}
                >
                  复制自然语言
                </button>
              </div>
            )}
          </div>

          {!result && <p className="empty">分析结果会显示在这里。</p>}
          {result && (
            <div className="result-content">
              <div className="result-card">
                <h3>中文结构化</h3>
                {FIELD_LABELS.map((field) => (
                  <p key={`zh-${field.key}`}>
                    <strong>{field.label}:</strong> {result.zh[field.key]}
                  </p>
                ))}
              </div>

              <div className="result-card">
                <h3>English Structured</h3>
                {FIELD_LABELS.map((field) => (
                  <p key={`en-${field.key}`}>
                    <strong>{field.label}:</strong> {result.en[field.key]}
                  </p>
                ))}
              </div>

              <div className="result-card">
                <h3>Natural Prompt (EN)</h3>
                <p>{result.natural_en}</p>
              </div>

              <div className="result-card">
                <h3>中文说明</h3>
                <p>{result.natural_zh}</p>
              </div>
            </div>
          )}
        </article>

        <article className="panel config-panel">
          <h2>AI 配置</h2>

          <label className="field">
            <span>Base URL</span>
            <input
              value={config.baseUrl}
              onChange={(e) => {
                const value = e.target.value;
                setConfig((prev) => ({ ...prev, baseUrl: value }));
              }}
              placeholder="https://api.openai.com/v1"
            />
          </label>

          <label className="field">
            <span>API Key</span>
            <input
              value={config.apiKey}
              onChange={(e) => {
                const value = e.target.value;
                setConfig((prev) => ({ ...prev, apiKey: value }));
              }}
              placeholder="sk-..."
              type="password"
            />
          </label>

          <label className="field">
            <span>Model</span>
            <input
              value={config.model}
              onChange={(e) => {
                const value = e.target.value;
                setConfig((prev) => ({ ...prev, model: value }));
              }}
              placeholder="gpt-4.1-mini"
            />
          </label>

          <div className="col-actions">
            <button type="button" className="btn" onClick={onSaveConfig}>
              保存配置
            </button>
            <button
              type="button"
              className="btn"
              onClick={onTestConnection}
              disabled={loadingTest}
            >
              {loadingTest ? "测试中..." : "连接测试"}
            </button>
          </div>
        </article>
      </section>
    </main>
    <Analytics />
    </>
  );
}

export default App;
